# ┌─────────────────────────────────────────────────────────────────────────────
# │ [yxspec 副本] 复制自源技能 skills/yxspec/yxspec-swe-coding-verify/scripts/skills/设备日志采集技能/scripts/verify_sequence.py
# │ 原型：旧仓 .claude/scripts/ 多命令共享脚本（plan/do/verify/verify-pc 共用）——主会话统一
# │ 归位 core/scripts/ops/ 后本副本退役。除头部溯源注释、日志目录候选适配与 [本仓修复] 正则强校验外逐字同源，见同目录 README.md。
# └─────────────────────────────────────────────────────────────────────────────
# │ [本仓适配] find_log 日志目录候选增补：YXSPEC_DEVICE_LOG_DIR（env，log-verify config.device_log_dir）
# │ 与宿主 设备日志采集技能 技能库布局（旧单包名，已拆为 设备日志采集技能 / 设备日志采集技能，声明不搬）。
# │ [本仓修复] 规约正则在消费侧强校验（非法正则 → verdict=broken / rc=2）：源版 safe_compile 静默吞掉非法
# │ pattern，regression_patterns / repeat_limit_patterns 里的坏正则会整条被跳过，C4 可能在握手实际倒退/
# │ 死循环时仍判 pass（假通过）；role prompt 契约明写「完整正则合法性由 verify_sequence.py 消费 spec 时
# │ re.compile 强校验」，故按消费侧职责前置拦截。
#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""verify_sequence.py — C4 协议握手序列验证器（swe-coding-verify-run 步骤4 消费）

消费 protocol-handshake-worker 产出的 handshake-sequence/v1 规约 JSON，在设备 trace 日志中
按 required_sequence 顺序 + 时间窗验证协议握手必经路径，并检测 regression（倒退/失败）与
repeat_limit（死循环）。

退出码（对齐 run skill 步骤4 C4 表）：
  0 - pass        全 sequence 步骤命中，无 regression / 无 stuck_loop
  1 - partial     S1_init 已命中但后续部分步骤超时（根因待查：窗口不够/环境阻塞）
  2 - broken      S1_init 等关键入口步骤缺失（模块未启动握手）
  3 - regression/stuck_loop  命中 regression_patterns 或 repeat_limit 超限

用法:
  python3 verify_sequence.py --latest --spec sequence/{module}_handshake.json --json
  python3 verify_sequence.py --file path/trace.txt --spec spec.json
"""
import argparse
import glob
import json
import os
import re
import sys
from pathlib import Path

if hasattr(sys.stdout, "reconfigure"):
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass

# LogviewCmd 行内真实时间戳：[序号][tick][uptime][YYYY-MM-DD HH:MM:SS.mmm][级别码]...
# 日期锚定避免误匹配；uptime 冒号分毫秒（:695）不撞此正则
TS_RE = re.compile(r"\d{4}-\d{2}-\d{2}\s+(\d{2}):(\d{2}):(\d{2})\.(\d{3})")


def find_log(file_arg, latest, cwd):
    if file_arg:
        return file_arg
    candidates = []
    # 本脚本随包同族：设备日志采集技能/logs（cat_log.py 写入 logs/trace.txt 处）
    _log_dir = Path(__file__).resolve().parent.parent / "logs"
    # [本仓适配] 另两处候选：宿主 设备日志采集技能 技能库布局（声明不搬）与 env 覆盖（log-verify 步按轨设 YXSPEC_DEVICE_LOG_DIR，MCU 轨须经 env 指向 设备日志采集技能/logs）
    for d in [
        str(_log_dir),
        os.environ.get("YXSPEC_DEVICE_LOG_DIR", ""),
        os.path.join(cwd, ".claude", "skills", "设备日志采集技能", "logs"),
        os.path.join(cwd, "tools/logs"),
    ]:
        if d and os.path.isdir(d):
            candidates += glob.glob(os.path.join(d, "*trace.txt"))
    if not candidates:
        return None
    return max(candidates, key=os.path.getmtime)


def parse_log(path):
    """返回 [(time_sec, text), ...]，跳过无时间戳行与 null 字节。"""
    entries = []
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.replace("\0", "").rstrip("\n")
            m = TS_RE.search(line)
            if m:
                h, mi, s, ms = (int(x) for x in m.groups())
                t = h * 3600 + mi * 60 + s + ms / 1000.0
                entries.append((t, line[m.end():]))
    return entries


def t2str(t):
    if t is None:
        return None
    h = int(t // 3600); t -= h * 3600
    mi = int(t // 60); t -= mi * 60
    s = int(t); ms = int(round((t - s) * 1000))
    return "%02d:%02d:%02d.%03d" % (h, mi, s, ms)


def safe_compile(p):
    try:
        return re.compile(p)
    except re.error:
        return None


def main():
    ap = argparse.ArgumentParser(description="C4 protocol handshake sequence verifier")
    ap.add_argument("--spec", required=True, help="handshake-sequence/v1 JSON spec path")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--latest", action="store_true", help="auto-select newest trace.txt")
    g.add_argument("--file", help="explicit log file path")
    ap.add_argument("--json", action="store_true", help="emit JSON to stdout")
    args = ap.parse_args()

    cwd = os.getcwd()
    with open(args.spec, "r", encoding="utf-8") as f:
        spec = json.load(f)

    # [本仓修复] 规约正则消费侧强校验（role prompt 契约：完整正则合法性由本脚本消费 spec 时
    # re.compile 强校验）。源版此处无校验，坏正则被 safe_compile 静默转 None：regression_patterns /
    # repeat_limit_patterns 里的坏正则整条跳过 → 可能假通过；required_sequence 里的坏正则则误报 timeout。
    # 一律前置拦截为 verdict=broken / rc=2（复用本文件已有错误分支的 rc 语义，不引入 C4 表外的退出码）。
    bad_patterns = []

    def _check_pattern(section, ident, pattern):
        try:
            re.compile(pattern)
        except (re.error, TypeError) as e:
            bad_patterns.append((section, str(ident), str(e)))

    for _step in (spec.get("required_sequence") or []):
        _check_pattern("required_sequence", _step.get("id", "?"), _step.get("pattern", ""))
    for _rp in (spec.get("regression_patterns") or []):
        _check_pattern("regression_patterns", _rp, _rp)
    for _rl in (spec.get("repeat_limit_patterns") or []):
        _check_pattern("repeat_limit_patterns", _rl.get("pattern", "?"), _rl.get("pattern", ""))
    if bad_patterns:
        result = {
            "module_id": spec.get("module_id"),
            "spec_file": args.spec,
            "verdict": "broken",
            "reason": "invalid_spec: 规约含非法正则 pattern",
            "invalid_patterns": [
                {"section": s, "id": i, "error": e} for s, i, e in bad_patterns
            ],
        }
        for s, i, e in bad_patterns:
            print(f"[ERR] spec 非法正则 [{s}] {i}: {e}", file=sys.stderr)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(2)

    logpath = find_log(args.file, args.latest, cwd)
    if not logpath or not os.path.isfile(logpath):
        result = {
            "module_id": spec.get("module_id"),
            "spec_file": args.spec,
            "verdict": "broken",
            "reason": "log file not found",
            "log_file": logpath,
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(2)

    entries = parse_log(logpath)
    if not entries:
        result = {
            "module_id": spec.get("module_id"),
            "spec_file": args.spec,
            "log_file": logpath,
            "verdict": "broken",
            "reason": "no timestamped log entries",
        }
        print(json.dumps(result, ensure_ascii=False, indent=2))
        sys.exit(2)

    # boot anchor
    boot_re = safe_compile(spec.get("device_boot_anchor", "main_start|booting|sysrun:0") or "main_start|booting|sysrun:0")
    boot_time = entries[0][0]
    if boot_re:
        for t, txt in entries:
            if boot_re.search(txt):
                boot_time = t
                break

    # 序列起点：优先用 required_sequence 第一步（S1_init）的实际出现时间，
    # 避免 modem 注网等设备级延迟导致模块入口步骤误 timeout（相对窗口语义）。
    req_seq = spec.get("required_sequence", [])
    seq_start = boot_time
    if req_seq:
        pat0 = safe_compile(req_seq[0].get("pattern", ""))
        if pat0:
            for t, txt in entries:
                if pat0.search(txt):
                    seq_start = t
                    break

    # required_sequence 验证：每个 step 独立在 [seq_start, seq_start+max_wait] 内查找。
    # 不强制严格 prev_time 顺序——设备日志各事件异步打印，step pattern 匹配的行序
    # 可能与 step 顺序不一致（如 link installed 可能在 start 之前打印），严格顺序会误 timeout。
    seq_results = []
    all_pass = True
    for step in req_seq:
        pat = safe_compile(step.get("pattern", ""))
        max_wait = step.get("max_wait_ms", 60000) / 1000.0
        deadline = seq_start + max_wait
        matched = None
        if pat:
            for t, txt in entries:
                if t >= seq_start - 0.001 and t <= deadline + 0.001 and pat.search(txt):
                    matched = (t, txt.strip())
                    break
        if matched:
            seq_results.append({
                "id": step["id"], "status": "pass",
                "matched_time": t2str(matched[0]),
                "matched_line": matched[1][:140],
            })
        else:
            seq_results.append({
                "id": step["id"], "status": "timeout",
                "deadline": t2str(deadline),
                "search_from": t2str(seq_start),
            })
            all_pass = False

    # regression 检测：区分 hard fail（握手被拒/绝对失败）与 transient（可恢复瞬时状态）。
    # transient（subscribe no active link / disconnect reconnect / install retry）在握手最终
    # 成功时属正常过程，不计入 verdict；仅 hard fail（reject/denied/invalid/broker/abort）才判 regression。
    HARD_FAIL = re.compile(r"reject|denied|invalid|broker|abort|panic|assert", re.I)
    reg_hard = []
    reg_transient = []
    for rp in spec.get("regression_patterns", []):
        r = safe_compile(rp)
        if not r:
            continue
        for t, txt in entries:
            if t >= boot_time - 0.001 and r.search(txt):
                entry = {"pattern": rp, "time": t2str(t), "line": txt.strip()[:140]}
                if HARD_FAIL.search(rp):
                    reg_hard.append(entry)
                else:
                    reg_transient.append(entry)
                break

    # repeat_limit 检测
    stuck_hits = []
    for rl in spec.get("repeat_limit_patterns", []):
        r = safe_compile(rl.get("pattern", ""))
        if not r:
            continue
        cnt = sum(1 for t, txt in entries if t >= boot_time - 0.001 and r.search(txt))
        if cnt > rl.get("limit", 999):
            stuck_hits.append({"pattern": rl["pattern"], "count": cnt, "limit": rl.get("limit")})

    # 判定：stuck > hard regression > sequence pass > partial/broken
    # transient regression 在 sequence 成功时不影响 verdict（握手过程的瞬时状态）。
    s1_ok = any(s.get("id") in ("S1_init", "S2_start") and s.get("status") == "pass" for s in seq_results)
    if stuck_hits:
        verdict, exitc = "stuck_loop", 3
    elif reg_hard:
        verdict, exitc = "regression", 3
    elif all_pass:
        verdict, exitc = "pass", 0
    else:
        verdict, exitc = ("partial", 1) if s1_ok else ("broken", 2)

    result = {
        "module_id": spec.get("module_id"),
        "module_log_tag": spec.get("module_log_tag"),
        "spec_file": args.spec,
        "log_file": logpath,
        "boot_time": t2str(boot_time),
        "seq_start": t2str(seq_start),
        "log_entries": len(entries),
        "verdict": verdict,
        "sequence": seq_results,
        "sequence_pass": sum(1 for s in seq_results if s["status"] == "pass"),
        "sequence_total": len(seq_results),
        "regression_hard": reg_hard,
        "regression_transient": reg_transient,
        "repeat_limit_hits": stuck_hits,
    }
    print(json.dumps(result, ensure_ascii=False, indent=2))
    sys.exit(exitc)


if __name__ == "__main__":
    main()
