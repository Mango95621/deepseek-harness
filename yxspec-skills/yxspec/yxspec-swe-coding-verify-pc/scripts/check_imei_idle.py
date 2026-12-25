#!/usr/bin/env python3
"""check_imei_idle.py — M1 MQTT 前置门禁：判定目标 IMEI 当前是否被他人活跃占用

本副本自包含仅 stdlib（argparse/json/sys/urllib/datetime），随 pc-plan 策略 cell scripts/ops 走。
归属：swe-coding-verify-pc 专属（PC plan 阶段 M1 前置门禁）；嵌入式 verify 不使用本件。

仅 PC 编码验证（swe-coding-verify-pc）在 --mqtt-check 开启时由 plan 阶段
M1 前置门禁调用，避免与 win-sim/真机抢同一 cid 踢线：

  python3 check_imei_idle.py --base-url <web> --imei <IMEI> [--threshold 120] [--timeout 10]
  rc=0 → idle 放行（无历史报文，或最近报文早于 threshold 秒）
  rc=1 → busy 停止（最近报文在 threshold 秒内 = 他人当前在线，提示换 --mqtt-imei）
  rc=2 → 请求/解析异常，保守按 idle 放行，但编排层应在报告中标注请求异常

判定口径（与 mqtt-check 默认测试 IMEI 对齐）：
  - 默认测试 IMEI 必有历史 LOGIN，故「有无历史」不构成占用；只有「当前活跃」才占 cid。
  - 服务器 created_at 为本地时间字符串，按本机时区比对。
  - 时间戳可能带时区偏移（aware）或不带（naive）：统一用与时间戳同 tzinfo 的 now() 相减，
    避免 aware 与 naive 相减抛 TypeError。
"""
import argparse
import json
import sys
import urllib.request
from datetime import datetime


def check(base_url: str, imei: str, threshold: int, timeout: int) -> int:
    url = f"{base_url.rstrip('/')}/api/logs/{imei}?limit=1"
    try:
        req = urllib.request.Request(url, headers={"Accept": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
        data = json.loads(raw.decode("utf-8", errors="replace"))
    except Exception as exc:
        # 网络/解析/任意异常：保守放行 idle，但 rc=2 区分，编排层可标注请求异常（绝不崩溃阻断流程）
        print(f"idle (request_error: {exc})")
        return 2

    logs = data.get("logs") if isinstance(data, dict) else None
    if not logs:
        print("idle (no_history)")
        return 0

    latest = logs[0] if isinstance(logs, list) else {}
    ts = (latest.get("created_at") or "").strip() if isinstance(latest, dict) else ""
    if not ts:
        print("idle (no_timestamp_field)")
        return 0

    dt = _parse_ts(ts)
    if dt is None:
        print(f"idle (parse_failed: {ts})")
        return 0  # 解析失败保守放行

    # 与时间戳同 tzinfo 的 now()，规避 aware/naive 相减 TypeError
    now = datetime.now(dt.tzinfo) if dt.tzinfo is not None else datetime.now()
    age = (now - dt).total_seconds()

    if 0 <= age < threshold:
        print(f"busy (age={int(age)}s < threshold={threshold}s, ts={ts})")
        return 1
    print(f"idle (age={int(age)}s >= threshold={threshold}s, ts={ts})")
    return 0


def _parse_ts(ts: str):
    """解析时间戳，兼容 ISO 8601（含/不含时区）与 'YYYY-MM-DD HH:MM:SS' 空格格式。

    返回 datetime 或 None（解析失败）。
    """
    try:
        return datetime.fromisoformat(ts)
    except ValueError:
        pass
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y/%m/%d %H:%M:%S"):
        try:
            return datetime.strptime(ts, fmt)
        except ValueError:
            continue
    return None


def main() -> int:
    ap = argparse.ArgumentParser(description="M1 MQTT 前置门禁：IMEI 活跃占用判定")
    ap.add_argument("--base-url", required=True, help="mqtt-check Web 服务地址（HTTP 前置 MQTT broker）")
    ap.add_argument("--imei", required=True, help="目标设备 IMEI")
    ap.add_argument("--threshold", type=int, default=120,
                    help="判定 busy 的最近报文秒数阈值（默认 120）")
    ap.add_argument("--timeout", type=int, default=10, help="HTTP 请求超时秒数（默认 10）")
    args = ap.parse_args()
    return check(args.base_url, args.imei, args.threshold, args.timeout)


if __name__ == "__main__":
    sys.exit(main())
