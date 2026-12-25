#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
端口自动检测模块
用途：为 设备烧录技能 和 设备日志采集技能 提供三级优先级 COM 口自动检测
三级优先级：USB 注册表缓存 → AT 命令探测 → 配置文件兜底
依赖：Python 标准库（winreg）；AT 探测额外依赖 pyserial（可选）
"""

import json
import os
import subprocess
import sys

_PYPI_MIRROR = "https://pypi.tuna.tsinghua.edu.cn/simple"


def _ensure_pyserial():
    """检查 pyserial 是否已安装，未安装则自动从清华镜像安装"""
    try:
        import serial  # noqa: F401
        return True
    except ImportError:
        print("[INFO] 未检测到 pyserial，正在从清华镜像自动安装...")
        try:
            subprocess.check_call(
                [sys.executable, "-m", "pip", "install", "pyserial",
                 "-i", _PYPI_MIRROR, "--quiet"],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
            )
            import serial  # noqa: F401
            print("[INFO] pyserial 安装成功")
            return True
        except Exception as e:
            print(f"[WARN] pyserial 自动安装失败: {e}")
            print(f"[HINT] 请手动执行: pip install pyserial -i {_PYPI_MIRROR}")
            return False


def query_usb_port_info():
    """
    扫描注册表 HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Enum\\USB
    返回: {"COM72": {"vid": "1286", "pid": "4E3D", "mi": 0, "serial": "xxx", "friendly": "XY USB Serial LOG (COM72)"}, ...}
    键为大写 COM 口名，值包含 VID/PID/MI 信息；friendly 为设备显示名称（含角色关键字，如 Serial AT / Serial LOG），
    供按名称快速定位 LOG/AT/MODEM 口（同一 VID_PID 设备的多个 MI 在名称上标注角色，比 MI 号更可靠）。
    """
    import re

    result = {}
    # 匹配 VID_XXXX&PID_XXXX&MI_XX 格式
    pat = re.compile(
        r"VID_([0-9A-Fa-f]{4})&PID_([0-9A-Fa-f]{4})&MI_([0-9A-Fa-f]{2})",
        re.IGNORECASE,
    )

    try:
        import winreg

        base_key = winreg.OpenKey(
            winreg.HKEY_LOCAL_MACHINE,
            r"SYSTEM\CurrentControlSet\Enum\USB",
        )
    except Exception as e:
        print(f"[WARN] USB注册表查询失败（非Windows环境？）: {e}")
        return result

    try:
        # 枚举 VID&PID&MI 子键
        i = 0
        while True:
            try:
                vid_pid_mi_name = winreg.EnumKey(base_key, i)
                i += 1
            except OSError:
                break

            m = pat.match(vid_pid_mi_name)
            if not m:
                continue

            vid = m.group(1).upper()
            pid = m.group(2).upper()
            mi = int(m.group(3), 16)

            try:
                vid_pid_mi_key = winreg.OpenKey(base_key, vid_pid_mi_name)
            except OSError:
                continue

            try:
                # 枚举序列号子键
                j = 0
                while True:
                    try:
                        serial_name = winreg.EnumKey(vid_pid_mi_key, j)
                        j += 1
                    except OSError:
                        break

                    try:
                        dev_params_key = winreg.OpenKey(
                            vid_pid_mi_key,
                            f"{serial_name}\\Device Parameters",
                        )
                        port_name, _ = winreg.QueryValueEx(dev_params_key, "PortName")
                        winreg.CloseKey(dev_params_key)

                        # port_name 形如 "COM72"
                        com_upper = port_name.upper()
                        # 设备显示名称（同一 VID_PID 设备的多个 MI 由名称区分角色）
                        friendly = ""
                        try:
                            ser_key = winreg.OpenKey(vid_pid_mi_key, serial_name)
                            friendly, _ = winreg.QueryValueEx(ser_key, "FriendlyName")
                            winreg.CloseKey(ser_key)
                        except OSError:
                            pass
                        result[com_upper] = {
                            "vid": vid,
                            "pid": pid,
                            "mi": mi,
                            "serial": serial_name,
                            "friendly": friendly,
                        }
                    except (OSError, ValueError):
                        pass
            finally:
                winreg.CloseKey(vid_pid_mi_key)
    finally:
        winreg.CloseKey(base_key)

    return result


def _live_com_ports():
    """读取当前存活的 COM 口集合（大写，如 {'COM1','COM12'}），来自注册表 SERIALCOMM。"""
    try:
        import winreg

        ports = set()
        key = winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                             r"HARDWARE\DEVICEMAP\SERIALCOMM")
        try:
            i = 0
            while True:
                try:
                    _, data, _ = winreg.EnumValue(key, i)
                    ports.add(data.upper())
                    i += 1
                except OSError:
                    break
        finally:
            winreg.CloseKey(key)
        return ports
    except Exception:
        return set()


def detect_download_port(config):
    """
    检测处于「下载/强刷模式」的设备并返回其下载口 COM 编号(int)，未检测到返回 None。

    下载模式设备特征：单 USB 接口（注册表键名无 MI_XX 后缀），形如
    VID_2C91&PID_0001\\<serial>，其 Device Parameters\\PortName 指向一个当前存活的 COM 口；
    区别于正常模式 VID_2C91&PID_0003&MI_xx 多接口复合设备。
    芯片 VID 优先从 USB_PORT_MAP 缓存键推导，兜底 2C91（XYSEMI）。

    说明：DownloadShell.exe(CLI) 一律对给定端口先发 AT+FORCEDL 握手，对已在下载模式的
    设备必然失败；故检测到下载模式时应移交 GUI(RDDownload.exe) 走直刷二进制握手。
    """
    import re
    try:
        import winreg
    except ImportError:
        return None

    # 芯片 VID：从 USB_PORT_MAP 缓存键（如 "2C91_0003"）推导，兜底 2C91
    port_map = config.get("USB_PORT_MAP", {}) or {}
    vid = None
    for k in port_map:
        if "_" in k:
            vid = k.split("_")[0].upper()
            break
    if not vid:
        vid = "2C91"

    live = _live_com_ports()
    # 无 MI_XX = 单接口 = 下载模式设备
    pat = re.compile(rf"^VID_{vid}&PID_([0-9A-Fa-f]{{4}})$")

    try:
        base = winreg.OpenKey(
            winreg.HKEY_LOCAL_MACHINE, r"SYSTEM\CurrentControlSet\Enum\USB")
    except OSError:
        return None

    found = []  # [(pid, com), ...]
    try:
        i = 0
        while True:
            try:
                name = winreg.EnumKey(base, i)
                i += 1
            except OSError:
                break
            m = pat.match(name)
            if not m:
                continue
            pid = m.group(1).upper()
            try:
                sub = winreg.OpenKey(base, name)
            except OSError:
                continue
            try:
                j = 0
                while True:
                    try:
                        serial = winreg.EnumKey(sub, j)
                        j += 1
                    except OSError:
                        break
                    try:
                        dp = winreg.OpenKey(sub, f"{serial}\\Device Parameters")
                        portname, _ = winreg.QueryValueEx(dp, "PortName")
                        winreg.CloseKey(dp)
                        com = portname.upper()
                        if com in live:
                            found.append((pid, com))
                    except OSError:
                        pass
            finally:
                winreg.CloseKey(sub)
    finally:
        winreg.CloseKey(base)

    if not found:
        return None

    # 优先 PID_0001（C 工程 系列已知下载模式 PID），否则取第一个存活口
    for pid, com in found:
        if pid == "0001":
            print(f"[INFO] 检测到下载模式设备 VID_{vid}&PID_{pid} -> {com}")
            return int(com.replace("COM", ""))
    pid, com = found[0]
    print(f"[INFO] 检测到下载模式设备 VID_{vid}&PID_{pid} -> {com}")
    return int(com.replace("COM", ""))


def probe_at_port(com_num, baud=115200, timeout=1.5):
    """
    向 COMx 发送 AT\\r\\n，等待 OK 响应
    返回 True（是AT口）/ False（无响应）/ None（无法探测：pyserial安装失败或端口占用）
    """
    if not _ensure_pyserial():
        return None

    import serial
    port = f"COM{com_num}"
    try:
        ser = serial.Serial(port, baudrate=baud, timeout=timeout)
        ser.reset_input_buffer()
        ser.write(b"AT\r\n")
        resp = ser.read(64)
        ser.close()
        return b"OK" in resp
    except Exception:
        return None  # 端口占用或不存在


def _probe_has_data(com_num, baud=115200, timeout=0.5):
    """
    尝试读取 COMx 0.5s，判断是否有数据输出（LOG 口特征）
    返回 True（有数据）/ False（无数据）/ None（无法访问）
    """
    if not _ensure_pyserial():
        return None

    import serial
    port = f"COM{com_num}"
    try:
        ser = serial.Serial(port, baudrate=baud, timeout=timeout)
        data = ser.read(256)
        ser.close()
        return len(data) > 0
    except Exception:
        return None


def _classify_friendly_role(friendly):
    """按设备显示名称（FriendlyName）推断端口角色。

    同一 VID_PID 复合设备的多个 MI 口在名称上标注角色关键字（XY 平台）：
      "XY USB Serial AT (COM25)"   -> "at"
      "XY USB Serial LOG (COM26)"  -> "log"
      "XY USB Modem #2"            -> "modem"
    优先于 MI 号（MI 号跨平台/跨设备不可靠，曾误将 Modem 口当 LOG 口）。
    返回 "at"/"log"/"modem" 或 ""（无法识别）。"""
    if not friendly:
        return ""
    f = friendly.upper()
    if "SERIAL LOG" in f:
        return "log"
    if "SERIAL AT" in f:
        return "at"
    if "MODEM" in f:
        return "modem"
    return ""


def detect_ports(config, config_path):
    """
    三级优先级端口检测，返回: {"at": 74, "log": 72, "modem": 73}
    检测成功后自动将结果写回 config 的 AT_PORT/LOG_PORT/USB_PORT_MAP

    优先级 1: USB 注册表 + 缓存映射（~0ms）
    优先级 2: AT 命令探测 + 自动缓存（首次约 3-5s）
    优先级 3: 配置文件直接读取（兜底）
    """

    def save_config():
        with open(config_path, "w", encoding="utf-8") as f:
            json.dump(config, f, ensure_ascii=False, indent=2)

    port_map = config.get("USB_PORT_MAP", {})

    # ─────────────────────────────────────────
    # 优先级 1: USB 注册表 + 缓存映射
    # ─────────────────────────────────────────
    usb_info = {}
    try:
        usb_info = query_usb_port_info()
    except Exception as e:
        print(f"[WARN] USB注册表扫描异常: {e}")

    if usb_info:
        # 过滤注册表历史残留的死 COM 口：设备重启/重新枚举后注册表保留旧口，
        # 同角色多口相互覆盖曾把死口当 LOG 口（残留 COM30 覆盖活口 COM32，采集无数据）。
        # 注意类型：_live_com_ports() 返回 {"COM32",...} 带 COM 前缀字符串集合，键须同型比较
        try:
            live_coms = set(_live_com_ports())
            if live_coms:
                usb_info = {c: d for c, d in usb_info.items()
                            if c.upper() in live_coms}
        except Exception as e:
            print(f"[WARN] 存活 COM 口过滤失败，回退注册表全集: {e}")

        # 按 VID+PID 分组（同一物理设备的多个接口）
        devices = {}  # "VID_PID" -> [{"mi": x, "com": y, "friendly": "..."}, ...]
        for com_port, info in usb_info.items():
            key = f"{info['vid']}_{info['pid']}"
            if key not in devices:
                devices[key] = []
            try:
                com_num = int(com_port.replace("COM", ""))
            except ValueError:
                continue
            devices[key].append({
                "mi": info["mi"],
                "com": com_num,
                "friendly": info.get("friendly", ""),
            })

        # 记录所有有缓存映射的设备（可能有多个相同 VID_PID 的设备）
        cached_candidates = []  # [(vid_pid, ports), ...]

        for vid_pid, ports in devices.items():
            print(
                f"[INFO] USB注册表: 检测到设备 VID_{vid_pid.replace('_', '&PID_')}, "
                f"{len(ports)} 个接口"
            )

            # 优先级 1：有缓存映射，记录候选设备
            if vid_pid in port_map:
                cached_candidates.append((vid_pid, ports))

        # 对有缓存映射的设备进行 AT 探测验证
        for vid_pid, ports in cached_candidates:
            mapping = port_map[vid_pid]
            mi_at = mapping.get("mi_at")
            mi_log = mapping.get("mi_log")
            mi_modem = mapping.get("mi_modem")

            # 找出所有匹配 MI 的候选端口（可能有多个相同 VID_PID 的设备）
            mi_at_candidates = [p["com"] for p in ports if p["mi"] == mi_at]
            mi_log_candidates = [p["com"] for p in ports if p["mi"] == mi_log]
            mi_modem_candidates = [p["com"] for p in ports if p["mi"] == mi_modem]

            if not mi_at_candidates:
                continue

            # 对所有 AT 候选端口进行探测验证
            print(
                f"[INFO] 缓存映射 {vid_pid}: AT 候选端口 {[f'COM{c}' for c in mi_at_candidates]}"
            )

            for at_port in mi_at_candidates:
                result = probe_at_port(at_port)
                if result is True:
                    # 找到响应 AT 命令的端口
                    print(f"[INFO] 缓存映射验证: COM{at_port} 响应 AT 命令 -> AT 口")

                    # 找对应的 LOG 口（同设备内优先按显示名称角色，其次按编号接近）
                    log_port = None
                    modem_port = None

                    # 按 FriendlyName 角色分类（XY 平台名称含 Serial AT/Serial LOG/Modem 关键字，
                    # 比 MI 号可靠：曾出现缓存 MI 号与实际角色错位，误把 Modem 口当 LOG 口抓不到日志）
                    role_to_com = {}
                    for p in ports:
                        role = _classify_friendly_role(p.get("friendly", ""))
                        if role:
                            role_to_com[role] = p["com"]

                    named_log = role_to_com.get("log")
                    named_modem = role_to_com.get("modem")

                    # 名称角色优先；名称无角色信息时回退 MI 号 + 编号接近策略
                    if named_log is not None:
                        log_port = named_log
                        print(f"[INFO] 按名称定位: COM{log_port} 为 LOG 口")
                    elif mi_log_candidates:
                        log_port = min(mi_log_candidates, key=lambda x: abs(x - at_port))
                        print(f"[INFO] 按MI定位: COM{log_port} 为 LOG 口（无名称角色）")
                    if named_modem is not None:
                        modem_port = named_modem
                    elif mi_modem_candidates:
                        modem_port = min(mi_modem_candidates, key=lambda x: abs(x - at_port))

                    # 同步更新配置文件
                    changed = False
                    if config.get("AT_PORT") != at_port:
                        config["AT_PORT"] = at_port
                        changed = True
                    if log_port is not None and config.get("LOG_PORT") != log_port:
                        config["LOG_PORT"] = log_port
                        changed = True
                    if modem_port is not None and config.get("MODEM_PORT") != modem_port:
                        config["MODEM_PORT"] = modem_port
                        changed = True
                    if changed:
                        save_config()
                        print("[INFO] 端口号已同步写回配置文件")

                    return {
                        "at": at_port,
                        "log": log_port,
                        "modem": modem_port,
                    }
                elif result is None:
                    print(f"[INFO] 缓存映射验证: COM{at_port} 无法访问，跳过")
                else:
                    print(f"[INFO] 缓存映射验证: COM{at_port} 不响应 AT 命令，跳过")

            # 此 VID_PID 的所有候选端口都不响应，继续尝试下一个缓存设备
            print(f"[INFO] 缓存映射 {vid_pid}: 所有 AT 候选端口均未响应，继续探测其他设备")

        # ─────────────────────────────────────────
        # 优先级 2: AT 命令探测 + 自动缓存
        # ─────────────────────────────────────────
        # 遍历所有未缓存的设备进行 AT 探测，直到找到响应 AT 命令的端口
        at_com = None
        log_com = None
        modem_com = None
        found_vid_pid = None
        found_ports = None
        pyserial_unavailable = False

        for vid_pid, ports in devices.items():
            if vid_pid in port_map:
                continue  # 已缓存，跳过

            candidate_coms = sorted([p["com"] for p in ports])
            print(
                f"[INFO] AT探测: 对设备 {vid_pid} 的 {len(candidate_coms)} 个端口 "
                f"{['COM'+str(c) for c in candidate_coms]} 进行探测..."
            )

            pyserial_available = True
            for com_num in candidate_coms:
                result = probe_at_port(com_num)
                if result is None:
                    # pyserial 未安装或端口不可访问，继续探测下一个端口
                    pyserial_available = False
                    continue

                if result:
                    at_com = com_num
                    print(f"[INFO] AT探测: COM{com_num} 响应 AT 命令 -> AT 口")
                    break  # 找到 AT 口，退出端口循环

            if not pyserial_available and at_com is None:
                print(f"[INFO] AT探测: 设备 {vid_pid} 无可用端口或 pyserial 不可用，继续下一设备...")
                pyserial_unavailable = True
                continue

            if at_com is not None:
                found_vid_pid = vid_pid
                found_ports = ports
                break  # 找到目标设备，退出设备循环

        # 如果找到 AT 口，进行后续处理
        if at_com is not None and found_ports is not None:
            candidate_coms = sorted([p["com"] for p in found_ports])
            remaining = [c for c in candidate_coms if c != at_com]

            # 按 FriendlyName 角色优先识别（XY 平台名称含 Serial AT/Serial LOG/Modem 关键字）
            com_role = {}
            for p in found_ports:
                role = _classify_friendly_role(p.get("friendly", ""))
                if role:
                    com_role[p["com"]] = role
            named_log = next((c for c, r in com_role.items() if r == "log"), None)
            named_modem = next((c for c, r in com_role.items() if r == "modem"), None)

            log_com = None
            if named_log is not None and named_log != at_com:
                log_com = named_log
                print(f"[INFO] AT探测: 按名称定位 COM{log_com} 为 LOG 口")
            else:
                # 检测 LOG 口：对剩余口尝试读数据
                for com_num in remaining:
                    has_data = _probe_has_data(com_num)
                    if has_data:
                        log_com = com_num
                        print(f"[INFO] AT探测: COM{com_num} 有数据输出 -> LOG 口")
                        break

            if log_com is None and remaining:
                # 兜底：按编号升序取最低的为 LOG 口
                log_com = min(remaining)
                print(f"[INFO] AT探测: 无数据端口，按编号取最低 COM{log_com} -> LOG 口")

            # 推断 MODEM 口：名称优先，其次剩余的那个
            modem_com = None
            if named_modem is not None and named_modem != at_com and named_modem != log_com:
                modem_com = named_modem
            else:
                others = [c for c in candidate_coms if c != at_com and c != log_com]
                if others:
                    modem_com = others[0]

            # 将 MI 映射缓存到 USB_PORT_MAP
            com_to_mi = {p["com"]: p["mi"] for p in found_ports}
            mi_at = com_to_mi.get(at_com)
            mi_log = com_to_mi.get(log_com)
            mi_modem = com_to_mi.get(modem_com)

            port_map[found_vid_pid] = {
                "mi_at": mi_at,
                "mi_log": mi_log,
                "mi_modem": mi_modem,
            }
            config["USB_PORT_MAP"] = port_map
            print(
                f"[INFO] AT探测: 已缓存 MI 映射 {found_vid_pid} -> "
                f"AT:MI{mi_at}/LOG:MI{mi_log}/MODEM:MI{mi_modem}"
            )

            # 同步更新端口配置
            config["AT_PORT"] = at_com
            config["LOG_PORT"] = log_com
            if modem_com is not None:
                config["MODEM_PORT"] = modem_com
            save_config()

            return {
                "at": at_com,
                "log": log_com,
                "modem": modem_com,
            }

        if pyserial_unavailable:
            print("[WARN] pyserial 未安装，跳过 AT 命令探测（pip install pyserial）")

    # ─────────────────────────────────────────
    # 优先级 3: 配置文件直接读取（兜底）
    # ─────────────────────────────────────────
    at_port = config.get("AT_PORT")
    log_port = config.get("LOG_PORT")
    modem_port = config.get("MODEM_PORT")

    if not at_port and not log_port:
        print("[ERROR] 端口自动检测失败，且配置文件中 AT_PORT/LOG_PORT 均未设置")
        print("[HINT] 请检查设备是否已连接，或手动在 tools/device_config.json 中设置端口号")
        sys.exit(1)

    if not at_port or not log_port:
        print(
            f"[WARN] 端口自动检测失败，使用配置文件: "
            f"AT_PORT={at_port}, LOG_PORT={log_port}"
        )
        print("[HINT] 建议连接设备后重新运行，以启用端口自动检测")
    else:
        print(
            f"[INFO] 使用配置文件端口（兜底）: AT=COM{at_port}, LOG=COM{log_port}"
        )

    return {
        "at": at_port,
        "log": log_port,
        "modem": modem_port,
    }
