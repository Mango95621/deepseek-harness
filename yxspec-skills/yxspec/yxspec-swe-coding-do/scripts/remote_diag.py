#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
remote_diag.py — 远程工装设备实机诊断辅助（查 BUG worker 用）

弥补远程工装台 USB DIAG 直连不可用（设备日志采集技能 受限）的场景，
通过 MCP HTTP 接口诊断设备在网行为。**核心原则：只信 broker 收发硬证据，
不信日志缺失**（设备代码大量成功路径成功时不打日志）。

工装地址与设备 IMEI 不随包分发默认值（基线不绑定具体部署）：
经环境变量 REMOTE_DIAG_HOST / REMOTE_DIAG_BROKER / REMOTE_DIAG_IMEI
或对应命令行参数提供，缺失时直接报错退出。

详见 app-coding SKILL.md §1.5「远程实机诊断（MCP）辅助」。

依赖：系统 python3，仅标准库 urllib（零三方）。

用法示例：
  # 1. 确认 MCP 在线 + capabilities
  python3 remote_diag.py --health
  # 2. AUTH 链路金标准：下发 0A15 → broker 收到 LOGIN = 设备已 AUTH
  python3 remote_diag.py --send-0a15 --login-after 8
  # 3. 设备上行硬证据（broker 侧历史）
  python3 remote_diag.py --msg-history LOGIN 5
  python3 remote_diag.py --msg-history N_SET_GETINFO 5
  # 4. 设备应用日志（keyword 过滤）
  python3 remote_diag.py --device-log reactivat 5
  python3 remote_diag.py --device-log "SYNC SUBACK" 5
  # 5. ASR 网络层（排除网络问题）
  python3 remote_diag.py --asr-net
  # 6. 下行测应答（param_set → N_SET_GETINFO）
  python3 remote_diag.py --send-param Gps_run 10
"""
import argparse
import json
import os
import sys
import time
import urllib.request
import urllib.error


def _from_env(name):
    v = os.environ.get(name, "").strip()
    return v or None


def _http(method, url, body=None, timeout=15):
    data = json.dumps(body).encode("utf-8") if body is not None else None
    headers = {"Content-Type": "application/json"} if body is not None else {}
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as e:
        return {"_http_error": e.code, "_body": e.read().decode("utf-8", "replace")[:200]}
    except Exception as e:
        return {"_error": str(e)[:200]}


def _post(host, path, body=None, timeout=15):
    return _http("POST", f"http://{host}:10000{path}", body, timeout)


def _get(url, timeout=15):
    return _http("GET", url, None, timeout)


def cmd_health(args):
    d = _get(f"http://{args.host}:10000/health")
    if "_error" in d or "_http_error" in d:
        print(f"❌ MCP {args.host} 不可达: {d}")
        return 1
    caps = d.get("capabilities", [])
    print(f"✅ MCP {args.host} 在线，{len(caps)} capabilities:")
    for c in caps:
        print(f"  - {c.get('name','?')} ({c.get('type','?')})")
    return 0


def cmd_msg_history(args):
    """broker 侧设备上行历史（硬证据）。"""
    url = f"http://{args.broker}/api/logs/{args.imei}?msg_type={args.msg_type}&limit={args.limit}"
    d = _get(url)
    logs = d.get("logs") or d.get("data", {}).get("logs", []) if isinstance(d.get("data"), dict) else d.get("logs", [])
    if not logs and isinstance(d.get("data"), list):
        logs = d["data"]
    print(f"=== broker {args.msg_type} 历史（{args.imei}）返回 {len(logs)} 条 ===")
    for m in logs[:args.limit]:
        ts = m.get("created_at") or m.get("datetime") or "?"
        print(f"  {ts}  id={m.get('id','?')}")
    if not logs:
        print("  （无记录 — 设备确实没发该 msg_type，硬证据）")
    return 0


def cmd_send_0a15(args):
    """下发 0A15（查登录信息），测设备是否应答 LOGIN（AUTH 链路金标准）。"""
    before = _get(f"http://{args.broker}/api/logs/{args.imei}?msg_type=LOGIN&limit=1")
    before_id = (before.get("logs") or [{}])[0].get("id", 0) if before.get("logs") else 0
    r = _post(args.host, "/api/tl_mqtt/cmd",
              {"cmd_hex": "0A15", "wait_reply": True, "timeout": 20, "require_data": True}, timeout=30)
    sent = r.get("data", {}).get("downlink_result", {}).get("success")
    print(f"0A15 下发: downlink_sent={r.get('data',{}).get('downlink_sent')} success={sent}")
    print(f"  reply_msg_type={r.get('data',{}).get('reply_msg_type')}（设备直接回包；LOGIN 应答可能走 broker）")
    time.sleep(args.login_after)
    after = _get(f"http://{args.broker}/api/logs/{args.imei}?msg_type=LOGIN&limit={args.login_after}")
    logs = after.get("logs") or []
    new = [m for m in logs if (m.get("id") or 0) > before_id]
    print(f"  下发后 broker 新增 LOGIN: {len(new)} 条")
    for m in new:
        print(f"    {m.get('created_at')}  id={m.get('id')}")
    if new:
        print("✅ 0A15→LOGIN 通：设备已 AUTH + CMD topic 订阅 + LOGIN 回包链路全通")
    else:
        print("❌ 0A15 无 LOGIN 应答：可能 not-authed 或 CMD 链路断（再用 terminal_log 看 'CMD recv cmd=0x0A15' 是否到设备）")
    return 0


def cmd_send_param(args):
    """下发 param_set，测 N_SET_GETINFO 回包（N_SET_GET 链路）。"""
    before = _get(f"http://{args.broker}/api/logs/{args.imei}?msg_type=N_SET_GETINFO&limit=1")
    before_id = (before.get("logs") or [{}])[0].get("id", 0) if before.get("logs") else 0
    r = _post(args.host, "/api/tl_mqtt/param_set",
              {"params": [{"name": args.param_name, "value": str(args.value)}],
               "wait_reply": True, "timeout": 20, "require_data": True}, timeout=30)
    print(f"param_set {args.param_name}={args.value}: "
          f"downlink={r.get('data',{}).get('downlink_sent')} reply={r.get('data',{}).get('reply_msg_type')}")
    time.sleep(args.login_after)
    after = _get(f"http://{args.broker}/api/logs/{args.imei}?msg_type=N_SET_GETINFO&limit={args.login_after}")
    logs = after.get("logs") or []
    new = [m for m in logs if (m.get("id") or 0) > before_id]
    print(f"  下发后 broker 新增 N_SET_GETINFO: {len(new)} 条")
    if new:
        print("✅ N_SET_GET 链路通：设备收到 param_set 并回包")
    else:
        print("❌ 无 N_SET_GETINFO 回包：N_SET_GET topic 未到设备（订阅问题）或收到没回（publish 问题）")
        print("   下一步：terminal_log 看 'N_SET_GET' 关键字，或加 LOG_INFO 在 handle_n_set_get 入口 + flash 复测")
    return 0


def cmd_device_log(args):
    """设备应用日志 keyword 过滤（cmlog [OPENCPU]）。注意：成功路径常不打日志，'无日志'≠'未执行'。"""
    d = _post(args.host, "/api/terminal_log/read_logs",
              {"keyword": args.keyword, "limit": args.limit}, timeout=15)
    logs = d.get("data", {}).get("logs", [])
    total = d.get("data", {}).get("total", 0)
    print(f"=== terminal_log keyword='{args.keyword}' total={total} 返回 {len(logs)} ===")
    for l in logs[:args.limit]:
        print(f"  {l.get('datetime','?')[:19]}  {l.get('line','')[:160]}")
    if not logs:
        print("  （无匹配；注意：代码成功路径常不打 LOG_INFO，不能据此判断'没收到/没执行'）")
    return 0


def cmd_asr_net(args):
    """ASR 4G 模组网络层诊断（+CSQ/+CEREG/+CPIN）。"""
    c = _post(args.host, "/api/log_serial/connect", {}, timeout=10)
    print(f"log_serial connect: {c.get('data',{}).get('port','?')} {c.get('data',{}).get('baudrate','?')}")
    time.sleep(1)
    chunks = []
    for _ in range(8):
        r = _post(args.host, "/api/log_serial/read", {}, timeout=5)
        s = r.get("data", {}).get("result", "")
        if s:
            chunks.append(s)
        time.sleep(0.5)
    raw = "".join(chunks)
    # 尝试 hex decode
    try:
        cleaned = raw.replace(" ", "").replace("\n", "").replace("\r", "")
        if all(ch in "0123456789abcdefABCDEF" for ch in cleaned[:40]) and len(cleaned) > 40:
            raw = bytes.fromhex(cleaned).decode("utf-8", "replace")
    except Exception:
        pass
    print("=== ASR AT 响应（网络层）===")
    for kw in ["+CSQ", "+CEREG", "+CPIN", "+CGATT"]:
        for line in raw.splitlines():
            if kw in line:
                print(f"  {line.strip()[:100]}")
                break
    print("（+CSQ rssi≥20=良好，+CEREG: 5,1=LTE 注册成功，+CPIN: READY=SIM OK；网络正常时重连是应用层问题）")
    return 0


def main():
    ap = argparse.ArgumentParser(description="远程工装设备实机诊断辅助（详见 app-coding SKILL.md §1.5）")
    ap.add_argument("--host", default=_from_env("REMOTE_DIAG_HOST"), help="MCP host（必填，或经环境变量 REMOTE_DIAG_HOST 提供）")
    ap.add_argument("--broker", default=_from_env("REMOTE_DIAG_BROKER"), help="broker web host:port（必填，或经环境变量 REMOTE_DIAG_BROKER 提供）")
    ap.add_argument("--imei", default=_from_env("REMOTE_DIAG_IMEI"), help="设备 IMEI（必填，或经环境变量 REMOTE_DIAG_IMEI 提供；禁止默认值）")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--health", action="store_true", help="MCP 在线 + capabilities")
    g.add_argument("--send-0a15", action="store_true", help="下发 0A15 测 LOGIN 应答（AUTH 金标准）")
    g.add_argument("--send-param", nargs=2, metavar=("NAME", "VALUE"), help="下发 param_set 测 N_SET_GETINFO 回包")
    g.add_argument("--msg-history", metavar="MSG_TYPE", help="broker 侧某 msg_type 上行历史（硬证据）")
    g.add_argument("--device-log", metavar="KEYWORD", help="设备应用日志 keyword 过滤")
    g.add_argument("--asr-net", action="store_true", help="ASR 4G 网络层诊断")
    ap.add_argument("--limit", type=int, default=5, help="返回条数（默认 5）")
    ap.add_argument("--login-after", type=int, default=5, help="下发后等 N 秒查 broker 新增（默认 5）")
    args = ap.parse_args()

    for opt, env in (("--host", "REMOTE_DIAG_HOST"), ("--broker", "REMOTE_DIAG_BROKER"), ("--imei", "REMOTE_DIAG_IMEI")):
        if getattr(args, opt.lstrip("-")) is None:
            ap.error(f"{opt} 未提供：工装地址/设备标识不随包分发默认值，请传参或设置环境变量 {env}")

    if args.health:
        return cmd_health(args)
    if args.send_0a15:
        return cmd_send_0a15(args)
    if args.send_param:
        args.param_name, args.value = args.send_param
        return cmd_send_param(args)
    if args.msg_history:
        args.msg_type = args.msg_history
        return cmd_msg_history(args)
    if args.device_log:
        args.keyword = args.device_log
        return cmd_device_log(args)
    if args.asr_net:
        return cmd_asr_net(args)
    return 0


if __name__ == "__main__":
    sys.exit(main())
