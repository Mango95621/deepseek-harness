"""mqtt-check skill 专用 pytest 配置（自包含，不依赖 auto_test）。

注册命令行选项并在 session 结束后汇总各测试模块的 _REPORTS 写出 Markdown 报告。
"""
from __future__ import annotations

from datetime import datetime

import pytest

DEFAULT_BASE_URL = "http://127.0.0.1:8080"
DEFAULT_REPORT = "/tmp/mqtt-check-report.md"
DEFAULT_IMEI = "860000000001076"
DEFAULT_PRODUCT_KEY = "C25"

# 每个用例的执行结果（nodeid / 函数名 / outcome），由 pytest_runtest_makereport 采集，
# 供 --json 输出。机读消费方（mqtt_classify.py）据 outcome==failed 生成 retest_k，
# 据 outcome==skipped 判 env_blocked。
_OUTCOMES: list = []


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    outcome = yield
    rep = outcome.get_result()
    # call 阶段记 passed/failed；setup 阶段记 skipped（fixture/skip 标记导致的跳过）
    if rep.when == "call" or (rep.when == "setup" and rep.outcome == "skipped"):
        _OUTCOMES.append({
            "nodeid": rep.nodeid,
            "name": getattr(item, "originalname", None) or item.name,
            "outcome": rep.outcome,
        })


def pytest_addoption(parser):
    parser.addoption("--base-url", default=DEFAULT_BASE_URL,
                     help="Web 服务地址，例：http://127.0.0.1:8080")
    parser.addoption("--report", default=DEFAULT_REPORT,
                     help="测试报告输出路径（Markdown）")
    parser.addoption("--json", default="",
                     help="机读 JSON 报告输出路径（默认空=不写）。供 mqtt_classify.py / "
                          "swe-coding-verify-pc fix loop 消费字段级结果。")
    parser.addoption("--imei", default=DEFAULT_IMEI,
                     help="目标设备 IMEI，默认 860000000001076（86*1076）")
    parser.addoption("--product-key", default=DEFAULT_PRODUCT_KEY,
                     help="产品型号 product_key，默认 C25")
    # ---- TC-TSK-008 上报周期设置闭环（侵入式，默认关闭）----
    parser.addoption("--period-set-test", action="store_true", default=False,
                     help="开启 TC-TSK-008：N_SET_GET 设置 GPS/STATUS 上报周期后观测实际周期"
                          "（会改设备配置，测试后自动恢复原值）")
    parser.addoption("--period-target-s", default="30",
                     help="TC-TSK-008 设置的目标上报周期（秒），默认 30")
    parser.addoption("--period-observe-s", default="0",
                     help="TC-TSK-008 观测窗口（秒），0=自动按 目标×(min样本+3) 计算，上限 900")
    parser.addoption("--period-tol-pct", default="0.35",
                     help="TC-TSK-008 实测周期相对目标的容差，默认 0.35（±35%）")
    parser.addoption("--period-min-samples", default="3",
                     help="TC-TSK-008 观测窗口内有效间隔样本下限，默认 3")
    parser.addoption("--sgp-timeout", default="90",
                     help="set_get_params 参数回包(TL_A/N_SET_GETINFO)等待超时秒数，默认 90"
                          "（N_SET_GET 回包时延远大于 CMD，且设备可能节流）")


def pytest_sessionfinish(session, exitstatus):
    """Session 结束后写入合规报告 Markdown。"""
    import sys

    all_reports = []
    for mod in list(sys.modules.values()):
        if mod is None:
            continue
        name = getattr(mod, "__name__", "")
        if not (name.startswith("test_") or name.endswith("_test")):
            continue
        reports = getattr(mod, "_REPORTS", None)
        if isinstance(reports, list):
            all_reports.extend(reports)

    if not all_reports:
        # 无字段级报告（如服务不可达导致全部 skip）：仍写机读 JSON（含 tests/skipped），
        # 让下游区分"跑了但全 env_blocked"与"崩溃/未运行"。md 无内容则不写。
        json_path = session.config.getoption("--json")
        if json_path:
            terminalreporter = session.config.pluginmanager.get_plugin("terminalreporter")
            _dump_json(session, json_path, [], [], terminalreporter)
            if terminalreporter:
                terminalreporter.write_line(f"\n[mqtt-check] JSON 已写入（无字段报告）：{json_path}")
        return
    report_path = session.config.getoption("--report")
    targets = sorted({r.target for r in all_reports})
    lines = ["# 设备协议合规测试报告（mqtt-check）",
             "",
             f"- 生成时间：{datetime.now().isoformat(timespec='seconds')}",
             f"- 目标设备 IMEI：{', '.join(f'`{t}`' for t in targets)}",
             f"- 服务器：{session.config.getoption('--base-url')}",
             ""]
    total = sum(r.summary.get("total", 0) for r in all_reports)
    passed = sum(r.summary.get("pass", 0) for r in all_reports)
    failed = sum(r.summary.get("fail", 0) for r in all_reports)
    lines.append(f"## 总览\n\n用例数：{len(all_reports)}，"
                 f"字段合计：{total}，通过：{passed}，失败：{failed}\n")

    for target in targets:
        lines.append(f"---\n\n# 设备 `{target}`\n")
        for r in all_reports:
            if r.target == target:
                lines.append(r.to_markdown())
    with open(report_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(lines))
    terminalreporter = session.config.pluginmanager.get_plugin("terminalreporter")
    if terminalreporter:
        terminalreporter.write_line(f"\n[mqtt-check] 报告已写入：{report_path}")

    # ---- 机读 JSON 输出（--json，供 mqtt_classify.py / verify-pc fix loop 消费）----
    json_path = session.config.getoption("--json")
    if json_path:
        _dump_json(session, json_path, all_reports, targets, terminalreporter)
        if terminalreporter:
            terminalreporter.write_line(f"[mqtt-check] JSON 已写入：{json_path}")


def _dump_json(session, json_path, all_reports, targets, terminalreporter):
    """把 _REPORTS 字段级结果 + 跳过用例序列化为机读 JSON。"""
    import json

    def _jsonable(value):
        # FieldCheck.decoded 可能是 bytes / float / 自定义对象，统一转可序列化形式
        if isinstance(value, (str, int, float, bool)) or value is None:
            return value
        if isinstance(value, bytes):
            return value.hex()
        return repr(value)

    reports = []
    for r in all_reports:
        reports.append({
            "title": r.title,
            "target": r.target,
            "topic": r.topic,
            "payload_info": r.payload_info,
            "summary": r.summary,
            "extra_notes": list(r.extra_notes),
            "fields": [
                {
                    "name": c.name,
                    "raw_hex": c.raw_hex,
                    "decoded": _jsonable(c.decoded),
                    "expected": c.expected,
                    "passed": c.passed,
                    "error": c.error,
                }
                for c in r.checks
            ],
        })

    # 跳过用例 nodeid（env_blocked 判据：服务不可达 / 无样本 → verdict==skip）
    skipped = [o["nodeid"] for o in _OUTCOMES if o["outcome"] == "skipped"]
    if not skipped and terminalreporter is not None:
        # 兜底：makereport 未采到时回退 terminalreporter 统计
        for rep in terminalreporter.stats.get("skipped", []):
            nodeid = getattr(rep, "nodeid", None)
            if nodeid:
                skipped.append(nodeid)

    total = sum(r.summary.get("total", 0) for r in all_reports)
    passed = sum(r.summary.get("pass", 0) for r in all_reports)
    failed = sum(r.summary.get("fail", 0) for r in all_reports)

    payload = {
        "target": targets[0] if len(targets) == 1 else targets,
        "base_url": session.config.getoption("--base-url"),
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "summary": {
            "total": total, "pass": passed, "fail": failed, "skip": len(skipped),
        },
        "reports": reports,
        "tests": list(_OUTCOMES),
        "skipped": skipped,
    }
    with open(json_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
