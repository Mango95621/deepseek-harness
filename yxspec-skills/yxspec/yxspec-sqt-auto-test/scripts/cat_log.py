#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""
cat_log.py — 启动/停止 LogviewCmd.exe（默认平台），将日志全量持续写入固定文件

底层采集器为 LogviewCmd（CAT1 解码），芯片型号 CHIP_MODEL / 日志口 LOG_PORT 从
device_config.json 读取（与 设备烧录技能 共享 <project_root>/tools/device_config.json；
首次运行从 设备烧录技能 模板初始化，LOG_PORT 由 port_detector 自动探测写回）。
日志固定写入 logs/trace.txt；超过 10MB 自动备份为 logs/trace-YYMMDD-HHMMSS.txt 并清空继续。

用法：
  python cat_log.py --start    后台启动（watchdog + LogviewCmd.exe）
  python cat_log.py --stop     停止所有进程，释放 COM 口
  python cat_log.py --status   查看运行状态（含重连次数）
  python cat_log.py --start --project-root <DIR>   指定项目根（缺省取 cwd）
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

# Windows 控制台强制 UTF-8 输出，避免中文乱码
if hasattr(sys.stdout, 'reconfigure'):
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')

SCRIPT_DIR = Path(__file__).parent.resolve()
SKILL_DIR  = SCRIPT_DIR.parent
TOOLS_DIR  = SKILL_DIR / 'tools'
LOG_DIR    = SKILL_DIR / 'logs'
TOOL_EXE   = TOOLS_DIR / 'LogviewCmd' / 'LogviewCmd.exe'            # 采集器（平台随 Decode/<CHIP_MODEL>/ 目录配置）
TOOL_CWD   = TOOLS_DIR / 'LogviewCmd'                               # 工作目录（让其定位 dll / Decode/<CHIP>/）
# 设备烧录技能 依赖件（port_detector / 配置模板）三级候选：兄弟包 → 包内 vendor 副本（LD-037 自包含）→ 缺件降级
_SIBLING_FLASH = SKILL_DIR.parent / '设备烧录技能'
_VENDOR_FLASH = SKILL_DIR / 'vendor' / '设备烧录技能'
DEVICE_FLASH_DIR     = _SIBLING_FLASH if (_SIBLING_FLASH / 'scripts' / 'port_detector.py').is_file() else _VENDOR_FLASH
DEVICE_FLASH_SCRIPTS = DEVICE_FLASH_DIR / 'scripts'                 # port_detector.py 所在
DEVICE_FLASH_CONFIG  = DEVICE_FLASH_DIR / 'config' / 'device_config.json'  # 配置模板
PID_FILE   = LOG_DIR / '.cat_log.pid'
LOG_FILE   = LOG_DIR / 'trace.txt'          # 固定文件名

CREATE_NO_WINDOW = 0x08000000
FSYNC_INTERVAL   = 1.0    # 每秒 fsync 一次，确保数据实时落盘
RECONNECT_WAIT   = 6.0    # 重启前等待 COM 口释放的秒数（设备 dump 重启枚举需要时间）
ROTATE_BYTES     = 10 * 1024 * 1024   # 10MB 触发备份
# 设备日志为「突发式」：静默约 30~60s 后一次性 dump（LTE 基带活动触发），
# 实测 T+90s 瞬间 218KB。STALE_TIMEOUT 须覆盖最长静默期 + 余量，
# 过短（如 20s）会把静默误判为「设备 dump 卡住」而反复 kill，永远等不到突发。
STALE_TIMEOUT    = 120.0  # 超过此秒数无新日志，主动 kill LogviewCmd 触发重连


def parse_args():
    p = argparse.ArgumentParser(description='cat_log — LogviewCmd.exe lifecycle manager with watchdog')
    g = p.add_mutually_exclusive_group(required=True)
    g.add_argument('--start',  action='store_true', help='Start background collector with auto-reconnect watchdog')
    g.add_argument('--stop',   action='store_true', help='Stop collector and release COM port')
    g.add_argument('--status', action='store_true', help='Show status (watchdog, LogviewCmd, reconnect count)')
    g.add_argument('--daemon', metavar='LOG_FILE', help=argparse.SUPPRESS)  # 内部使用，不暴露
    p.add_argument('--project-root', metavar='DIR', default=None,
                   help='项目根目录（含 tools/device_config.json）；缺省取 cwd')
    return p.parse_args()


# ─── 设备配置（device_config.json，与 设备烧录技能 共享）────────

def load_device_config(project_root):
    """读取 <project_root>/tools/device_config.json；不存在则从 设备烧录技能 模板初始化。
    返回 (config_dict, config_path)；模板缺失时返回 (None, None)。"""
    config_path = Path(project_root) / 'tools' / 'device_config.json'
    if not config_path.is_file():
        if not DEVICE_FLASH_CONFIG.is_file():
            print(f'[ERROR] 设备烧录技能 配置模板不存在: {DEVICE_FLASH_CONFIG}')
            return None, None
        config_path.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(DEVICE_FLASH_CONFIG, config_path)
        print(f'[INFO] 首次运行，已从 设备烧录技能 模板初始化: {config_path}')
    with open(config_path, 'r', encoding='utf-8') as f:
        return json.load(f), config_path


def save_device_config(config, config_path):
    with open(config_path, 'w', encoding='utf-8') as f:
        json.dump(config, f, ensure_ascii=False, indent=2)


def resolve_log_port(config, config_path):
    """调 设备烧录技能 的 port_detector 探测 LOG 口（结果写回 device_config.json）。
    port_detector 自行扫描 USB 设备，仅需 config 提供可空的 USB_PORT_MAP/LOG_PORT 字段。
    返回 log_port 或 None。"""
    sys.path.insert(0, str(DEVICE_FLASH_SCRIPTS))
    try:
        from port_detector import detect_ports
    except ImportError as e:
        print(f'[WARN] 无法导入 port_detector（{e}），回退 config.LOG_PORT')
        return config.get('LOG_PORT')
    detected = detect_ports(config, str(config_path))
    return detected.get('log') or config.get('LOG_PORT')


# ─── 解码符号文件同步 ─────────────────────────────
# LogCatcher.dll 在线解码需要 Decode/<CHIP>/ 下的符号文件：
#   loginfo.info    协议/底层符号（源码在 SDK 打包目录 allbins/）
#   ap_loginfo.info 应用层符号（源码在 SDK build 产物，app/ appbin/ bin/ 等）
# 固件每编一次符号就变；若符号与设备固件不匹配，解码会出现大量空白/未识别日志。
# 每次采集前同步最新符号，避免误用旧符号。

def _symbol_sources(chip_firmware_dir):
    """符号源候选表：固件子路径段按芯片派生（Decode token ↔ 固件目录），
    可经环境变量 DEVICE_CHIP_FIRMWARE 覆盖；不再写死单一平台子路径。"""
    fw = f'project/source/sdk/osdrv/firmware/{chip_firmware_dir}/build'
    return {
        'ap_loginfo.info': [
            f'{fw}/app/ap_loginfo.info',
            f'{fw}/appbin/ap_loginfo.info',
            f'{fw}/bin/ap_loginfo.info',
            f'{fw}/loginfo/ap_loginfo.info',
            'project/source/app_src/_build/ap_loginfo.info',
        ],
        'loginfo.info': [
            'project/source/sdk/osdrv/firmware/makepkg/allbins/loginfo.info',
            'project/source/sdk/osdrv/firmware/makepkg/XY_Develop_Download_Tool/Bin/loginfo.info',
        ],
    }


def _chip_firmware_dir(chip_model):
    env = os.environ.get('DEVICE_CHIP_FIRMWARE')
    if env:
        return env
    cm = str(chip_model)
    return cm  # 解码 token → 固件目录


def sync_decode_symbols(project_root, chip_model):
    """将 SDK/应用编译产物的最新符号文件复制到 Decode/<chip>/，供 LogCatcher 在线解码。

    返回 (copied, missing)：copied 为成功复制数，missing 为缺源符号名列表。
    源文件不存在时仅 WARN 不阻断（设备可能只用裸机符号、或无应用层符号）。
    """
    decode_dir = TOOL_CWD / 'Decode' / str(chip_model)
    if not decode_dir.is_dir():
        return 0, list(_SYMBOL_SOURCES.keys())

    root = Path(project_root)
    copied = 0
    missing = []
    for sym, sources in _symbol_sources(_chip_firmware_dir(chip_model)).items():
        src = None
        for rel in sources:
            cand = root / rel
            if cand.is_file():
                src = cand
                break
        if src is None:
            missing.append(sym)
            print(f'[WARN] 符号源未找到: {sym}（将沿用 Decode/<chip>/ 现有符号）')
            continue
        try:
            dst = decode_dir / sym
            # 仅当源更新时复制，避免无谓 IO
            if not dst.exists() or src.stat().st_mtime > dst.stat().st_mtime:
                shutil.copy2(src, dst)
                print(f'[INFO] 符号已同步: {sym} <- {src}')
            copied += 1
        except OSError as e:
            print(f'[WARN] 符号同步失败 {sym}: {e}')
            missing.append(sym)
    return copied, missing


# ─── PID 文件 ────────────────────────────────────

def read_pid_file():
    try:
        return json.loads(PID_FILE.read_text(encoding='utf-8'))
    except Exception:
        return None


def write_pid_file(info):
    try:
        PID_FILE.write_text(json.dumps(info, ensure_ascii=False), encoding='utf-8')
    except Exception:
        pass


# ─── 进程管理 ────────────────────────────────────

def is_pid_alive(pid):
    if not pid:
        return False
    try:
        if sys.platform == 'win32':
            r = subprocess.run(
                ['tasklist', '/FI', f'PID eq {pid}', '/NH'],
                capture_output=True, text=True, encoding='utf-8', errors='replace', timeout=5
            )
            return str(pid) in r.stdout
        else:
            import signal
            os.kill(pid, 0)
            return True
    except Exception:
        return False


def kill_pid(pid):
    if not pid:
        return
    try:
        if sys.platform == 'win32':
            subprocess.run(['taskkill', '/F', '/PID', str(pid)],
                           capture_output=True, timeout=10)
        else:
            import signal
            os.kill(pid, signal.SIGTERM)
    except Exception as e:
        print(f'[WARN] kill PID {pid}: {e}')


def popen_hidden(cmd):
    """在隐藏窗口启动子进程"""
    if sys.platform == 'win32':
        return subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                creationflags=CREATE_NO_WINDOW)
    else:
        return subprocess.Popen(cmd, stdin=subprocess.DEVNULL,
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                start_new_session=True)


# ─── 日志轮转 ────────────────────────────────────

def rotate_if_needed(log_file: Path) -> bool:
    """文件超过 ROTATE_BYTES 则备份并返回 True，调用方负责重新创建文件"""
    if log_file.exists() and log_file.stat().st_size >= ROTATE_BYTES:
        ts = datetime.now().strftime('%y%m%d-%H%M%S')
        backup = log_file.parent / f'trace-{ts}.txt'
        log_file.rename(backup)
        return True
    return False


# ─── MessageBox 自动关闭（LogviewCmd 阻塞弹窗治理）───
def make_msgbox_closer():
    """构造 auto_close_msgbox(pid) — 自动关闭 LogviewCmd 弹出的阻塞式 MessageBox。

    LogCatcher.dll 启动时按序加载 Decode/<chip>/ 下资源（xydecode / gnss_loginfo.info /
    ble_loginfo.info 等），缺项即弹 "<chip> open fail" MessageBox 并阻塞抓取；人工点掉后
    可降级继续（现有 loginfo.info + ap_loginfo.info 足以解码）。无 UI 的 WSL 互操作环境
    无人可点，须自动关闭：EnumWindows 找属于目标 pid 的 #32770 对话框 → PostMessage
    WM_CLOSE（等价点"确定"）。非 Windows / user32 不可用时返回 no-op。
    """
    if sys.platform != 'win32':
        return lambda pid: 0
    try:
        import ctypes
        import ctypes.wintypes as wt
        user32 = ctypes.windll.user32
        WM_CLOSE = 0x0010

        def auto_close_msgbox(pid):
            found = []

            @ctypes.WINFUNCTYPE(ctypes.c_bool, wt.HWND, wt.LPARAM)
            def cb(hwnd, lparam):
                wpid = wt.DWORD()
                user32.GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))
                if wpid.value == pid:
                    cls = ctypes.create_unicode_buffer(64)
                    user32.GetClassNameW(hwnd, cls, 64)
                    if cls.value == '#32770':   # 标准对话框类（MessageBox）
                        found.append(hwnd)
                return True

            user32.EnumWindows(cb, 0)
            for hwnd in found:
                user32.PostMessageW(hwnd, WM_CLOSE, 0, 0)
            return len(found)

        return auto_close_msgbox
    except Exception:
        return lambda pid: 0


# ─── watchdog 主循环（--daemon 模式）────────────

def run_daemon(log_file: Path, project_root: str):
    """
    watchdog 主循环，持续运行直到被外部 kill：
    1. 读 device_config.json 取 CHIP_MODEL/LOG_PORT（cmd_start 已通过 port_detector 探测写回）
    2. 启动时若 trace.txt 超 10MB 先备份，再清空开始新会话
    3. 启动 LogviewCmd.exe，stdout/stderr 直接绑定文件句柄（非 PIPE）
       → 避免 C stdio 全缓冲，LogviewCmd 写入即进入 OS page cache
    4. 主循环每秒 os.fsync 强制 OS page cache 写磁盘，search_log.py 可实时读到
    5. LogviewCmd 意外退出时：
       - 关闭文件句柄（释放 Windows 文件锁）
       - 若当前 trace.txt 超 10MB 则先备份
       - 写断点标记（追加到当前 trace.txt）
       - 等 COM 口释放后重启
    6. PID 文件中的 trace_pid 实时更新，供 --stop 精确 kill
    """
    LOG_DIR.mkdir(parents=True, exist_ok=True)

    # 读配置：CHIP_MODEL + LOG_PORT（cmd_start 已通过 port_detector 探测写回）
    config, config_path = load_device_config(project_root)
    if config is None:
        print('[ERROR] 无法加载 device_config.json，daemon 退出')
        return 3
    chip_model = config.get('CHIP_MODEL') or ''
    log_port = config.get('LOG_PORT')
    if not log_port:
        print('[ERROR] device_config.json 未配置 LOG_PORT（port_detector 未探测到日志口），daemon 退出')
        print('[HINT] 请确认设备已连接，或手动在 tools/device_config.json 设置 LOG_PORT')
        return 3
    print(f'[INFO] CHIP_MODEL={chip_model}  LOG_PORT=COM{log_port}')

    # 采集前同步最新解码符号（固件每次编译符号都会变，必须保证与设备固件一致）
    try:
        sync_decode_symbols(project_root, chip_model)
    except Exception as e:
        print(f'[WARN] 符号同步异常（不阻断采集）: {e}')

    # 启动时：超 10MB 先备份，然后清空开始新会话
    rotate_if_needed(log_file)
    log_file.write_bytes(b'')

    restart_count = 0
    proc = None
    log_fh = None

    def start_trace():
        nonlocal log_fh
        if log_fh:
            try:
                log_fh.close()
            except Exception:
                pass
        # 二进制追加模式，子进程直接写 fd，无 Python 层编码缓冲
        log_fh = open(log_file, 'ab')
        kw = ({'creationflags': CREATE_NO_WINDOW}
              if sys.platform == 'win32' else {})
        # LogviewCmd 调用：LogviewCmd.exe <CHIP_MODEL> 0 <LOG_PORT>
        # cwd 设为 LogviewCmd 目录，使其定位同目录 dll 与 Decode/<CHIP_MODEL>/
        p = subprocess.Popen(
            [str(TOOL_EXE), str(chip_model), '0', str(log_port)],
            cwd=str(TOOL_CWD),
            stdout=log_fh,   # 直接写文件句柄，非 PIPE
            stderr=log_fh,   # stderr 也写入（含 Scanning/Error 状态行）
            stdin=subprocess.DEVNULL,
            **kw
        )
        info = read_pid_file() or {}
        info['trace_pid'] = p.pid
        write_pid_file(info)
        return p

    try:
        auto_close_msgbox = make_msgbox_closer()
        while True:
            proc = start_trace()

            # 主循环：每秒检查进程存活 + fsync 强制落盘
            # 额外检测：若 STALE_TIMEOUT 秒内无新数据（设备 dump 后进程卡住），主动 kill 触发重连
            last_size = log_file.stat().st_size if log_file.exists() else 0
            last_activity = time.time()

            while proc.poll() is None:
                time.sleep(FSYNC_INTERVAL)

                # 自动关闭 LogviewCmd 资源加载失败的阻塞弹窗（打开失败弹窗），
                # 点掉后 LogCatcher 降级继续解码；不关则无 UI 环境永久卡死
                closed_boxes = auto_close_msgbox(proc.pid)
                if closed_boxes:
                    ts_mb = datetime.now().strftime('%H:%M:%S')
                    try:
                        with open(log_file, 'ab') as f:
                            f.write(f'\n[{ts_mb}.000] [CAT_LOG][MSGBOX] auto-closed {closed_boxes} dialog(s) of LogviewCmd\n'.encode('utf-8'))
                            f.flush()
                    except Exception:
                        pass

                try:
                    os.fsync(log_fh.fileno())
                except Exception:
                    pass

                # 检测日志新鲜度：文件有新数据则重置计时器
                cur_size = log_file.stat().st_size if log_file.exists() else 0
                if cur_size > last_size:
                    last_size = cur_size
                    last_activity = time.time()
                elif time.time() - last_activity > STALE_TIMEOUT:
                    # 进程还活着但长时间无输出，设备可能已 dump —— 主动 kill
                    ts_stale = datetime.now().strftime('%H:%M:%S')
                    with open(log_file, 'ab') as f:
                        f.write(f'\n[{ts_stale}.000] [CAT_LOG][STALE] no new data for {STALE_TIMEOUT:.0f}s, killing LogviewCmd to force reconnect\n'.encode('utf-8'))
                        f.flush()
                    proc.terminate()
                    break

            # LogviewCmd 意外退出：先关闭文件句柄，释放 Windows 文件锁
            try:
                log_fh.close()
                log_fh = None
            except Exception:
                pass

            restart_count += 1
            ts = datetime.now().strftime('%H:%M:%S')

            # 超 10MB 则先备份（rename），再在同名文件中继续写入
            rotate_if_needed(log_file)

            marker = (f'\n[{ts}.000] [CAT_LOG][RECONNECT]'
                      f' LogviewCmd exited (code {proc.returncode}),'
                      f' restart #{restart_count}\n')
            with open(log_file, 'ab') as f:
                f.write(marker.encode('utf-8'))
                f.flush()

            time.sleep(RECONNECT_WAIT)

    finally:
        if log_fh:
            try:
                log_fh.close()
            except Exception:
                pass
        if proc and proc.poll() is None:
            try:
                proc.terminate()
            except Exception:
                pass


# ─── 命令实现 ────────────────────────────────────

def cmd_start(project_root):
    if not TOOL_EXE.exists():
        print(f'[ERROR] Not found: {TOOL_EXE}')
        return 3

    LOG_DIR.mkdir(parents=True, exist_ok=True)

    # 读配置 + 探测 LOG_PORT（首次写回 device_config.json）
    config, config_path = load_device_config(project_root)
    if config is None:
        return 3
    log_port = resolve_log_port(config, config_path)
    if not log_port:
        print('[ERROR] 未探测到 LOG 口，无法启动采集')
        print('[HINT] 请确认设备已连接，或手动在 tools/device_config.json 设置 LOG_PORT')
        return 3
    chip_model = config.get('CHIP_MODEL') or ''
    # 校验 CHIP_MODEL 对应的 Decode 目录存在（防运行时配置遗留错误 token，如芯片型号与目录名不一致）
    decode_dir = TOOL_CWD / 'Decode' / str(chip_model)
    if not decode_dir.is_dir():
        print(f'[ERROR] LogviewCmd 解码目录不存在: {decode_dir}')
        decode_root = TOOL_CWD / 'Decode'
        avail = [d.name for d in decode_root.iterdir() if d.is_dir()] if decode_root.is_dir() else []
        print(f'[HINT] CHIP_MODEL="{chip_model}" 不匹配 Decode/ 目录。可用: {avail}')
        print(f'[HINT] 请把 <project_root>/tools/device_config.json 的 CHIP_MODEL 改为上述之一')
        return 3
    print(f'[INFO] CHIP_MODEL={chip_model}  LOG_PORT=COM{log_port}')

    if PID_FILE.exists():
        info = read_pid_file()
        if info and is_pid_alive(info.get('watchdog_pid')):
            print(f'[INFO] Already running (watchdog PID {info["watchdog_pid"]})')
            print(f'[INFO] Log: {LOG_FILE}')
            return 0
        PID_FILE.unlink(missing_ok=True)

    # daemon 固定写入 LOG_FILE（trace.txt）；传 project-root 让 daemon 读 device_config.json
    daemon_cmd = [sys.executable, str(Path(__file__).resolve()),
                  '--daemon', str(LOG_FILE), '--project-root', str(project_root)]
    try:
        watchdog = popen_hidden(daemon_cmd)
    except Exception as e:
        print(f'[ERROR] Failed to start watchdog: {e}')
        return 4

    write_pid_file({
        'watchdog_pid': watchdog.pid,
        'trace_pid':    None,
        'log_file':     str(LOG_FILE),
    })

    time.sleep(1.5)
    if watchdog.poll() is not None:
        print(f'[ERROR] Watchdog exited immediately (code {watchdog.returncode})')
        PID_FILE.unlink(missing_ok=True)
        return 4

    info = read_pid_file() or {}
    trace_pid = info.get('trace_pid')

    print(f'[OK] Started')
    print(f'[INFO] Watchdog PID:   {watchdog.pid}')
    print(f'[INFO] LogviewCmd PID: {trace_pid}')
    print(f'[INFO] Log: {LOG_FILE}')
    print(f'[INFO] fsync interval: {FSYNC_INTERVAL}s  Auto-reconnect: enabled  Rotate: {ROTATE_BYTES // 1024 // 1024}MB')
    return 0


def cmd_stop():
    if not PID_FILE.exists():
        print('[INFO] Not running (no PID file)')
        return 0

    info = read_pid_file()
    if not info:
        PID_FILE.unlink(missing_ok=True)
        return 0

    watchdog_pid = info.get('watchdog_pid')
    trace_pid    = info.get('trace_pid')

    # 先 kill watchdog（防止它在 LogviewCmd 被 kill 后重启）
    if watchdog_pid and is_pid_alive(watchdog_pid):
        kill_pid(watchdog_pid)
        print(f'[OK] Watchdog stopped (PID {watchdog_pid})')
    else:
        print('[INFO] Watchdog already stopped')

    # 再 kill LogviewCmd.exe（兜底）
    if trace_pid and is_pid_alive(trace_pid):
        kill_pid(trace_pid)
        print(f'[OK] LogviewCmd.exe stopped (PID {trace_pid})')

    PID_FILE.unlink(missing_ok=True)
    return 0


def cmd_status():
    if not PID_FILE.exists():
        print('[INFO] Collector: STOPPED (no PID file)')
        _list_traces()
        return 0

    info = read_pid_file() or {}
    watchdog_pid = info.get('watchdog_pid')
    trace_pid    = info.get('trace_pid')

    watchdog_alive = is_pid_alive(watchdog_pid)
    trace_alive    = is_pid_alive(trace_pid)

    print(f'[INFO] Watchdog:  {"RUNNING (PID " + str(watchdog_pid) + ")" if watchdog_alive else "STOPPED"}')
    print(f'[INFO] LogviewCmd: {"RUNNING (PID " + str(trace_pid) + ")" if trace_alive else "STOPPED/RESTARTING"}')

    if LOG_FILE.exists():
        size  = LOG_FILE.stat().st_size
        age   = time.time() - LOG_FILE.stat().st_mtime
        age_s = f'{age:.0f}s ago' if age < 60 else f'{age/60:.0f}m ago'
        reconnects = 0
        stales     = 0
        lines      = 0
        try:
            with open(LOG_FILE, 'r', encoding='utf-8', errors='replace') as f:
                for line in f:
                    lines += 1
                    if '[CAT_LOG][RECONNECT]' in line:
                        reconnects += 1
                    if '[CAT_LOG][STALE]' in line:
                        stales += 1
        except Exception:
            pass
        print(f'[INFO] Log:     {LOG_FILE}')
        print(f'[INFO] Size:    {size:,}B  Lines: {lines}  Updated: {age_s}')
        if reconnects or stales:
            print(f'[WARN] Auto-reconnect events: {reconnects}  Stale-kill events: {stales}')
        else:
            print(f'[INFO] Auto-reconnect events: 0  Stale-kill events: 0  (stable)')

    _list_traces()
    return 0


def _list_traces():
    if not LOG_DIR.exists():
        return
    backups = sorted(LOG_DIR.glob('trace-*.txt'),
                     key=lambda f: f.stat().st_mtime, reverse=True)
    active_size = f'{LOG_FILE.stat().st_size:,}B' if LOG_FILE.exists() else 'N/A'
    print(f'[INFO] trace.txt  {active_size}  [active]')
    if backups:
        print(f'[INFO] Backups ({len(backups)}):')
        for t in backups[:5]:
            print(f'       {t.name}  ({t.stat().st_size:,}B)')
        if len(backups) > 5:
            print(f'       ... and {len(backups) - 5} more')


def find_project_root(explicit=None):
    """定位项目根（含 tools/ 目录，device_config.json 落地处）：
    1. 显式参数；2. cwd；3. 从 SKILL_DIR 向上找含 project/ 的主仓（兜底，兼容 WSL 互操作 cwd 异常）。"""
    candidates = []
    if explicit:
        candidates.append(Path(explicit))
    candidates.append(Path.cwd())
    p = SKILL_DIR
    for _ in range(6):
        if (p / 'project').is_dir():
            candidates.append(p)
            break
        if p.parent == p:
            break
        p = p.parent
    for c in candidates:
        cr = c.resolve()
        if (cr / 'tools').is_dir():
            return str(cr)
    return str(Path.cwd().resolve())


def main():
    args = parse_args()
    project_root = find_project_root(args.project_root)
    if args.daemon:
        return run_daemon(Path(args.daemon), project_root)
    if args.start:
        return cmd_start(project_root)
    if args.stop:
        return cmd_stop()
    if args.status:
        return cmd_status()


if __name__ == '__main__':
    sys.exit(main())
