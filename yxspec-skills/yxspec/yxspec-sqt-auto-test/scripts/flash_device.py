#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
自动固件刷写脚本
用途：读取设备配置，自动启动 DownloadShell.exe 完成固件刷写
依赖：仅 Python 标准库（winreg、subprocess、threading、os、json）
"""

import os
import re
import sys
import json
import time
import queue
import threading
import subprocess
import shutil

# 强制 stdout/stderr 使用 UTF-8，避免 Windows GBK 环境乱码
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
if hasattr(sys.stderr, "reconfigure"):
    sys.stderr.reconfigure(encoding="utf-8", errors="replace")


def load_config(project_root):
    """
    读取设备运行时配置（skill 自包含）。
    模板位于 skill 内 config/device_config.json（只读、随 skill 入库、无硬编码）；
    运行时配置落项目 tools/device_config.json，首次运行自动从模板拷贝初始化。
    端口/工具路径等机器相关状态由 detect_ports/resolve_tool 写回运行时文件，不污染 skill 模板。
    """
    skill_dir = os.path.dirname(os.path.abspath(__file__))  # skill scripts/
    template_path = os.path.normpath(os.path.join(skill_dir, "..", "config", "device_config.json"))
    config_path = os.path.join(project_root, "tools", "device_config.json")

    if not os.path.isfile(config_path):
        if not os.path.isfile(template_path):
            print(f"[ERROR] skill 配置模板不存在: {template_path}")
            sys.exit(1)
        os.makedirs(os.path.dirname(config_path), exist_ok=True)
        shutil.copyfile(template_path, config_path)
        print(f"[INFO] 首次运行，已从 skill 模板初始化运行时配置: {config_path}")

    with open(config_path, "r", encoding="utf-8") as f:
        return json.load(f), config_path


def save_config(config, config_path):
    """保存配置文件（写回工具路径）"""
    with open(config_path, "w", encoding="utf-8") as f:
        json.dump(config, f, ensure_ascii=False, indent=2)


def resolve_tool(config, config_path, key, search_name, project_root):
    """
    解析工具路径：
    1. 若配置中路径有效，直接返回
    2. 否则在项目目录下搜索，找到后写回配置
    """
    cached = config.get(key, "")
    if cached and os.path.isfile(cached):
        return cached

    print(f"[INFO] 在项目目录下搜索 {search_name}...")
    for root, dirs, files in os.walk(project_root):
        for fname in files:
            if fname == search_name:
                found = os.path.abspath(os.path.join(root, fname))
                print(f"[INFO] 找到 {search_name}: {found}")
                config[key] = found
                save_config(config, config_path)
                print(f"[INFO] 路径已写回配置文件")
                return found

    print(f"[ERROR] 未找到 {search_name}，请检查工具是否已安装")
    sys.exit(1)


def resolve_firmware(project_root):
    """
    搜索固件文件 all.mimgx
    优先返回路径中含 _build 的文件
    """
    candidates = []
    for root, dirs, files in os.walk(project_root):
        for fname in files:
            if fname == "all.mimgx":
                full_path = os.path.abspath(os.path.join(root, fname))
                candidates.append(full_path)

    if not candidates:
        print("[ERROR] 未找到固件文件 all.mimgx，请先编译项目")
        sys.exit(1)

    # 优先选含 _build 的路径
    build_candidates = [p for p in candidates if "_build" in p]
    chosen = build_candidates[0] if build_candidates else candidates[0]
    print(f"[INFO] 固件文件: {chosen}")
    return chosen


def ensure_rd_download_mode(tool_dir):
    """检查并修正 RD_Download.ini 中的 DownloadMode=2"""
    ini_path = os.path.join(tool_dir, "RD_Download.ini")
    if not os.path.isfile(ini_path):
        print(f"[WARN] 未找到 RD_Download.ini: {ini_path}")
        return
    with open(ini_path, "r", encoding="utf-8") as f:
        content = f.read()
    match = re.search(r'(?m)^DownloadMode\s*=\s*(\d+)', content)
    if match:
        val = match.group(1)
        if val != "2":
            print(f"[INFO] RD_Download.ini DownloadMode={val}，修改为 2")
            content = re.sub(r'(?m)^DownloadMode\s*=\s*\d+', 'DownloadMode=2', content)
            with open(ini_path, "w", encoding="utf-8") as f:
                f.write(content)
            print(f"[INFO] RD_Download.ini 已更新")
        else:
            print(f"[INFO] RD_Download.ini DownloadMode=2 (正确)")
    else:
        print(f"[WARN] RD_Download.ini 中未找到 DownloadMode，请手动检查")


def get_com_ports():
    """通过 Windows 注册表读取当前 COM 口列表"""
    try:
        import winreg
        ports = set()
        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                             r"HARDWARE\DEVICEMAP\SERIALCOMM")
        i = 0
        while True:
            try:
                _, data, _ = winreg.EnumValue(key, i)
                ports.add(data.upper())  # 例如 "COM72"
                i += 1
            except OSError:
                break
        winreg.CloseKey(key)
        return ports
    except Exception as e:
        print(f"[WARN] 读取注册表失败: {e}")
        return set()


def monitor_ports(before_ports, new_port_event, new_port_holder, stop_event):
    """
    后台线程：每 0.5s 轮询注册表，检测新增 COM 口
    找到后设置事件，将新端口号存入 new_port_holder
    """
    while not stop_event.is_set():
        current = get_com_ports()
        added = current - before_ports
        if added:
            port_str = list(added)[0]  # 例如 "COM75"
            port_num = port_str.replace("COM", "").replace("com", "")
            new_port_holder.append(port_num)
            new_port_event.set()
            print(f"[INFO] 检测到新 COM 口: {port_str}")
            return
        time.sleep(0.5)


# --- 输出过滤规则（减少发送给 Claude 的 token 消耗）---
_RE_RSA_HEX = re.compile(r'^\s{4}[0-9a-f]{2}(?::[0-9a-f]{2})+')   # RSA hex dump 行
_RE_STEP    = re.compile(r'^\[(\d+)/(\d+)\]')                        # [步骤/总数] 行
_RE_PCT     = re.compile(r'^\s*\d+\.\d+%')                          # 进度百分比行（含前导空格）
_SUPPRESS_STARTSWITH = (
    "Modulus:", "Exponent:", "RSA Public-Key:", "RSA Private-Key:",  # RSA 公钥标题
    "modulus:", "publicExponent:", "privateExponent:",               # RSA 私钥字段（小写）
    "prime1:", "prime2:", "exponent1:", "exponent2:", "coefficient:",
    "7-Zip ", "Scanning the drive:", "Creating archive:",            # 7-Zip 详情
    "Add new data to archive:", "Files read from disk:", "Archive size:",
)
_RE_FOLDER_FILE   = re.compile(r'^\d+ folder|\d+ file,')            # 7-Zip 文件统计
_RE_RSA_SINGLE    = re.compile(r'^\s{4}[0-9a-f]{2,}$')             # RSA 单字节/多字节 hex 行


def _should_suppress(line):
    """判断该行是否应被过滤掉。返回 True 表示抑制不打印。"""
    if not line:  # 空行
        return True
    if _RE_RSA_HEX.match(line):
        return True
    if _RE_RSA_SINGLE.match(line):
        return True
    for prefix in _SUPPRESS_STARTSWITH:
        if line.startswith(prefix):
            return True
    if _RE_FOLDER_FILE.search(line):
        return True
    # 百分比行：全部过滤（纯进度条，对 Claude 无意义）
    if _RE_PCT.match(line):
        return True
    # [步骤/总数] 行：只保留最后一步
    m = _RE_STEP.match(line)
    if m and int(m.group(1)) < int(m.group(2)):
        return True
    return False


def send_text_via_console_input(text):
    """通过 WriteConsoleInput 向共享控制台输入缓冲区注入按键事件

    适用于使用 ReadConsole/ReadConsoleInput 的控制台程序。
    不依赖窗口焦点，直接写入父子进程共享的 CONIN$ 缓冲区。
    """
    import ctypes

    KEY_EVENT = 0x0001

    class _CHAR_UNION(ctypes.Union):
        _fields_ = [
            ("UnicodeChar", ctypes.c_wchar),
            ("AsciiChar",   ctypes.c_char),
        ]

    class KEY_EVENT_RECORD(ctypes.Structure):
        _fields_ = [
            ("bKeyDown",          ctypes.c_long),    # 4
            ("wRepeatCount",      ctypes.c_ushort),  # 2
            ("wVirtualKeyCode",   ctypes.c_ushort),  # 2
            ("wVirtualScanCode",  ctypes.c_ushort),  # 2
            ("uChar",             _CHAR_UNION),       # 2
            ("dwControlKeyState", ctypes.c_ulong),   # 4
        ]

    class _EVENT_UNION(ctypes.Union):
        _fields_ = [("KeyEvent", KEY_EVENT_RECORD)]

    class INPUT_RECORD(ctypes.Structure):
        _fields_ = [
            ("EventType", ctypes.c_ushort),
            ("Event",     _EVENT_UNION),
        ]

    GENERIC_READ_WRITE = 0xC0000000
    FILE_SHARE_READ    = 0x00000001
    OPEN_EXISTING      = 3
    INVALID_HANDLE     = ctypes.c_void_p(-1).value

    hin = ctypes.windll.kernel32.CreateFileW(
        "CONIN$", GENERIC_READ_WRITE, FILE_SHARE_READ,
        None, OPEN_EXISTING, 0, None
    )
    if hin == INVALID_HANDLE:
        raise OSError(f"无法打开 CONIN$，错误码: {ctypes.GetLastError()}")

    try:
        records = []
        for ch in text + "\r":
            for key_down in (1, 0):          # 先按下，再抬起
                rec = INPUT_RECORD()
                rec.EventType = KEY_EVENT
                rec.Event.KeyEvent.bKeyDown          = key_down
                rec.Event.KeyEvent.wRepeatCount      = 1
                rec.Event.KeyEvent.wVirtualKeyCode   = 0
                rec.Event.KeyEvent.wVirtualScanCode  = 0
                rec.Event.KeyEvent.uChar.UnicodeChar = ch
                rec.Event.KeyEvent.dwControlKeyState = 0
                records.append(rec)

        arr     = (INPUT_RECORD * len(records))(*records)
        written = ctypes.c_ulong(0)
        ok = ctypes.windll.kernel32.WriteConsoleInputW(
            hin, arr, len(records), ctypes.byref(written)
        )
        if not ok:
            raise OSError(f"WriteConsoleInputW 失败，错误码: {ctypes.GetLastError()}")
    finally:
        ctypes.windll.kernel32.CloseHandle(hin)


def _handoff_to_gui(download_port, download_tool_path, tool_dir, firmware_path):
    """
    强刷/下载模式 handoff：设备已在下载模式(PID_0001)，DownloadShell.exe(CLI) 必先发
    AT+FORCEDL 握手、对引导加载器必然失败。改为拉起 GUI(RDDownload.exe) 由用户手动刷写
    （GUI 靠 SetupAPI 发现 PID_0001，直接发 02FD 二进制握手，跳过 AT+FORCEDL）。
    """
    gui_exe = os.path.join(tool_dir, "RDDownload.exe")
    print(f"\n[HANDOFF] 设备处于下载/强刷模式（PID_0001），下载口: COM{download_port}")
    print("[HANDOFF] DownloadShell.exe(CLI) 会先发 AT+FORCEDL，对已在下载模式的设备必然失败（10 次重试后 Download end）。")
    print("[HANDOFF] 已改为移交 GUI 工具手动刷写，请在弹出的 RDDownload.exe 窗口中操作：")
    print(f'            1) "Image File" 选择: {firmware_path}')
    print(f'            2) "Download Port" 选择: COM{download_port}')
    print(f'            3) 保持 Type 及下方选项默认，点击 "Download" 开始刷写')
    print(f"          GUI 工具路径: {gui_exe}")

    if os.path.isfile(gui_exe):
        try:
            subprocess.Popen([gui_exe], cwd=tool_dir, close_fds=True)
            print("[HANDOFF] 已自动启动 RDDownload.exe，请在窗口中完成上述手动操作。")
        except Exception as e:
            print(f"[HANDOFF] 自动启动 GUI 失败: {e}（请手动双击运行上述 GUI 工具）")
    else:
        print("[HANDOFF] 未在该目录找到 RDDownload.exe，请手动运行你的下载 GUI 工具。")
    print("[HANDOFF] 本脚本退出（未执行 CLI 刷写）。刷写完成后可用 设备日志采集技能 验证设备行为。\n")


def main():
    if len(sys.argv) < 2:
        print("用法: flash_device.py <project_root>")
        print("示例: flash_device.py /path/to/your/project")
        print("说明: project_root 为项目根目录；运行时配置首次从 skill 模板自动初始化到 <project_root>/tools/device_config.json")
        sys.exit(1)

    project_root = os.path.abspath(sys.argv[1])
    print(f"[INFO] 项目根目录: {project_root}")

    # 1. 读取配置
    config, config_path = load_config(project_root)
    print(f"[INFO] 读取配置: {config_path}")

    # port_detector.py 与本脚本同目录（skill 自包含）
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from port_detector import detect_ports, detect_download_port

    # 2. 解析工具路径 + 固件（强刷 handoff 与正常流程都需要）
    tool_path = resolve_tool(config, config_path,
                             "DOWNLOAD_TOOL", "DownloadShell.exe", project_root)
    print(f"[INFO] 刷写工具: {tool_path}")
    tool_dir = os.path.dirname(tool_path)
    firmware_path = resolve_firmware(project_root)

    # 3. 强刷/下载模式检测：设备已在下载模式(PID_0001)则 CLI(DownloadShell.exe)无法跳过
    #    AT+FORCEDL 握手（10 次重试必败）→ 移交 GUI(RDDownload.exe) 手动刷写
    download_port = detect_download_port(config)
    if download_port is not None:
        _handoff_to_gui(download_port, tool_path, tool_dir, firmware_path)
        sys.exit(2)  # 退出码 2 = 检测到下载模式，已移交 GUI（区别于 0 成功 / 1 失败）

    # 4. 正常流程：AT 口检测 + RD_Download.ini 校正
    ensure_rd_download_mode(tool_dir)
    detected = detect_ports(config, config_path)
    at_port = detected["at"]
    print(f"[INFO] AT 口: COM{at_port}")

    # 5. 记录当前 COM 口快照
    before_ports = get_com_ports()
    print(f"[INFO] 当前 COM 口快照: {before_ports}")

    # 5. 切换到工具目录并启动刷写工具（用相对路径 .\DownloadShell.exe 执行）
    # subprocess 列表调用时 Python 自动处理路径中的空格，不需手动加引号
    cmd = [r".\DownloadShell.exe", "-dl", str(at_port), firmware_path]
    orig_dir = os.getcwd()
    print(f"[INFO] 切换到工具目录: {tool_dir}")
    print(f"[INFO] 执行命令: {' '.join(cmd)}")
    print("[INFO] 启动刷写工具...\n")

    try:
        os.chdir(tool_dir)
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=0
        )
    except Exception as e:
        os.chdir(orig_dir)
        print(f"[ERROR] 启动刷写工具失败: {e}")
        sys.exit(1)

    # 6. 启动 COM 口监控线程
    new_port_event = threading.Event()
    new_port_holder = []
    stop_event = threading.Event()
    monitor_thread = threading.Thread(
        target=monitor_ports,
        args=(before_ports, new_port_event, new_port_holder, stop_event),
        daemon=True
    )
    monitor_thread.start()

    # 7. 后台线程：读取 stdout → Queue（避免 readline() 阻塞主循环）
    SUCCESS_KEYWORDS = [
        "Download image success",
        "Everything is Ok",
        "Download end"
    ]
    matched_keywords = set()
    output_queue = queue.Queue()

    def _read_stdout():
        """后台线程：持续读取 proc.stdout，按行放入队列，进程结束后放 None 哨兵"""
        try:
            for line_bytes in iter(proc.stdout.readline, b""):
                output_queue.put(line_bytes)
        except Exception:
            pass
        output_queue.put(None)  # 哨兵：通知主循环 stdout 已耗尽

    stdout_thread = threading.Thread(target=_read_stdout, daemon=True)
    stdout_thread.start()

    # 8. 后台线程：等到新 COM 口出现后立即发送端口号（不依赖主循环进度）
    def _send_port_when_ready():
        """
        独立于 stdout 读取的端口发送线程。
        new_port_event 触发后立即执行双通道发送，彻底解除 readline() 阻塞的影响。
        """
        if not new_port_event.wait(timeout=120):
            print("[WARN] 等待新 COM 口超时（120s），跳过自动输入")
            return
        if not new_port_holder:
            return

        port_num = new_port_holder[0]
        time.sleep(0.3)  # 等待 DownloadShell 进入读取等待状态

        # 通道 1：stdin pipe 写入（适用于使用 ReadFile(stdin) 的工具）
        try:
            proc.stdin.write((port_num + "\r\n").encode("utf-8"))
            proc.stdin.flush()
            print(f"[INFO] 已通过 stdin 发送端口号: {port_num}")
        except Exception as e:
            print(f"[WARN] stdin 写入失败: {e}")

        # 通道 2：WriteConsoleInput（适用于直接读 CONIN$ 的工具）
        # 注：子进程以 subprocess.PIPE 启动时 STD_INPUT_HANDLE 指向管道，
        # 若工具通过 GetStdHandle 读 stdin 则管道通道有效；
        # 若工具显式 CreateFile("CONIN$") 则此通道有效。
        try:
            send_text_via_console_input(port_num)
            print(f"[INFO] 已通过 WriteConsoleInput 发送端口号: {port_num}")
        except Exception as e:
            print(f"[WARN] WriteConsoleInput 发送失败: {e}")
            print(f"[HINT] 请在工具界面手动输入端口号: {port_num}")

    port_sender_thread = threading.Thread(target=_send_port_when_ready, daemon=True)
    port_sender_thread.start()

    timeout = 300
    start_time = time.time()
    suppressed_count = 0

    try:
        stdout_done = False
        while True:
            # 超时检查
            if time.time() - start_time > timeout:
                print(f"\n[ERROR] 刷写超时（{timeout}s），请检查设备连接和 COM 口配置")
                proc.terminate()
                sys.exit(1)

            # 从队列读一行（最多等 0.1s，不阻塞主循环）
            try:
                item = output_queue.get(timeout=0.1)
            except queue.Empty:
                # 队列暂时为空：检查进程是否已退出
                if proc.poll() is not None and stdout_done:
                    break
                continue

            if item is None:
                # 哨兵：stdout 线程已结束
                stdout_done = True
                if proc.poll() is not None:
                    break
                continue

            line = item.decode("utf-8", errors="replace").rstrip()

            # 过滤无用输出（RSA 证书、逐步进度、7-Zip 详情等）
            if _should_suppress(line):
                suppressed_count += 1
                continue

            print(line)

            # 检查成功关键字
            for kw in SUCCESS_KEYWORDS:
                if kw in line:
                    matched_keywords.add(kw)
                    print(f"[INFO] 匹配成功标志: '{kw}'")

            # 若已匹配足够关键字，等待进程结束
            if len(matched_keywords) >= 2:
                print(f"\n[INFO] 已匹配 {len(matched_keywords)} 个成功标志，等待工具退出...")
                try:
                    proc.wait(timeout=30)
                except subprocess.TimeoutExpired:
                    proc.terminate()
                break

    except KeyboardInterrupt:
        print("\n[WARN] 用户中断")
        proc.terminate()
        os.chdir(orig_dir)
        sys.exit(1)
    finally:
        stop_event.set()
        os.chdir(orig_dir)
        print(f"[INFO] 已恢复工作目录: {orig_dir}")

    # 9. 判断结果
    elapsed = time.time() - start_time
    if suppressed_count:
        print(f"[INFO] 已过滤噪声行: {suppressed_count} 行（RSA/进度/7-Zip 详情）")
    if len(matched_keywords) >= 2:
        print(f"\n[OK] 刷写成功（耗时 {elapsed:.1f}s）")
        print(f"   匹配标志: {matched_keywords}")
        sys.exit(0)
    else:
        rc = proc.returncode if proc.returncode is not None else -1
        print(f"\n[FAIL] 刷写失败（退出码: {rc}，耗时 {elapsed:.1f}s）")
        print(f"   匹配标志: {matched_keywords}（需 ≥2 个）")
        print("[HINT] 请检查：1) COM 口是否正确  2) 设备是否已连接  3) 固件文件是否完整")
        sys.exit(1)


if __name__ == "__main__":
    main()
