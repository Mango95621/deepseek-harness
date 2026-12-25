#!/usr/bin/env python3
"""mqtt_classify.py — mqtt-check result.json 失败分流器（verify-pc M1 闭环 P2）。

读 mqtt-check `--json` 产出的 result.json，把每条字段级失败/跳过分流为两态：

  - fixable      ：组包/解析/状态机/配置逻辑错 → 进 Step 9 fix loop，映射 tsp_cloud_*.c 锚点
  - env_blocked  ：用例 skip（服务不可达/无样本）；PC Twins 上的时钟漂移（宿主 PC 时钟，改固件无效）

设计依据：mqtt-check-verify-pc-design-v2.md V2.2 §6。
  - out_of_pc_scope（外设依赖类）由命令侧 `-k` 运行时排除，正常不进 result.json，故本分类器不处理。
  - 守卫：禁止把共享基础设施 store_mgr.c 写进 candidate_modules（高 blast radius）。

输出：
  - stdout 人读摘要
  - --fix-context <path>：机读 fix_context.yaml（供命令注入 Step 9）
  - 退出码：0=无 fixable（全 pass 或全 env_blocked）；1=有 fixable；2=输入错误（命令按 env_blocked 处理）

零三方依赖（仅标准库），与 mqtt-check skill 自包含原则一致。
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from typing import Any, Dict, List

# 共享基础设施守卫：这些文件禁止自动进 fix loop（需人工 + gitnexus impact 评估）
SHARED_INFRA_GUARD = {"store_mgr.c"}

# MQTT 业务模块组包/回包/鉴权锚点（tsp_cloud）
MOD_REPORT = "tsp_cloud_report.c"      # LOGIN/GPS/STATUS/BMS 组包
MOD_DOWNLINK = "tsp_cloud_downlink.c"  # CMD 分发回包 / set_get 参数读写
MOD_MQTT = "tsp_cloud_mqtt.c"          # 鉴权/连接/client_id/topic

# ble_mac 用例：Twins 无 BLE 物理不可验，若它意外跑了且失败，归 out_of_pc_scope（不修）
BLE_MAC_TEST = "test_login_ble_mac"

# 测试函数名 → TC 标识（用于 fallback：直接 assert 失败、无 _register 字段检查的用例，
# 仅出现在 tests[] 而不在 reports[] 里，需据此补一条 test-level mismatch 给 fix worker 锚点）。
TEST_TC = {
    "test_login_compliance": "TC-TSK-001",
    "test_login_ble_mac": "TC-TSK-001",
    "test_gps_compliance": "TC-TSK-004",
    "test_gb_alarm_compliance": "TC-TSK-004B",
    "test_report_interval": "TC-TSK-002",
    "test_clock_sync": "TC-TSK-006",
    "test_cmd_response": "TC-TSK-005",
    "test_set_get_param_query_and_safe_set": "TC-TSK-007",
    "test_set_get_param_multi_query": "TC-TSK-007",
    "test_report_period_set": "TC-TSK-008",
}


def _tc_id(title: str) -> str:
    """从 report.title 提取 TC 标识，如 'TC-TSK-001'；取不到则返回 title 首段。"""
    m = re.search(r"TC-TSK-\d+[A-Z]?", title)
    if m:
        return m.group(0)
    return title.split()[0] if title else "UNKNOWN"


def _is_clock_drift(title: str) -> bool:
    """时钟漂移类（TC-TSK-006 / 标题含时钟/clock/drift）。PC 上属环境问题。"""
    t = title.lower()
    return ("tc-tsk-006" in t) or ("时钟" in title) or ("clock" in t) or ("drift" in t)


def _anchor_for(title: str, field_name: str) -> str:
    """按 TC/字段语义映射候选修复模块。"""
    t = title.lower()
    fn = (field_name or "").lower()
    # 鉴权/连接/client_id/topic 身份类
    if any(k in fn for k in ("client", "topic")) or any(
            k in t for k in ("鉴权", "连接", "login topic", "auth")):
        # topic/身份错既可能在 mqtt 层也可能在组包层；身份装配优先 mqtt 层
        if "client" in fn or "鉴权" in t or "auth" in t:
            return MOD_MQTT
    # CMD 回包 / set_get 参数读写
    if any(k in t for k in ("cmd", "回包", "set_get", "set get", "参数", "n_set")):
        return MOD_DOWNLINK
    # 其余（LOGIN/GPS/STATUS/BMS/GB_ALARM/interval/周期 等组包字段）
    return MOD_REPORT


def classify(data: Dict[str, Any]) -> Dict[str, Any]:
    """返回 {fixable_mismatches, env_blocked, out_of_pc_scope, candidate_modules,
            failed_tests, dropped_shared, notes}。"""
    reports = data.get("reports") or []
    tests = data.get("tests") or []
    skipped = data.get("skipped") or []

    fixable: List[Dict[str, Any]] = []
    env_blocked: List[Dict[str, Any]] = []
    out_of_scope: List[Dict[str, Any]] = []
    candidate_modules: List[str] = []
    dropped_shared: List[str] = []
    notes: List[str] = []

    for rep in reports:
        title = rep.get("title", "")
        tc = _tc_id(title)
        topic = rep.get("topic", "")
        failed_fields = [f for f in (rep.get("fields") or []) if not f.get("passed", True)]
        if not failed_fields:
            continue

        # 时钟漂移：PC Twins 宿主时钟问题，整条判 env_blocked，不修固件
        if _is_clock_drift(title):
            env_blocked.append({
                "tc": tc, "title": title,
                "reason": "PC Twins 设备时钟=宿主 PC 时钟，漂移为环境（PC 未对时），改固件无效",
            })
            continue

        for f in failed_fields:
            mismatch = {
                "tc": tc,
                "field": f.get("name", ""),
                "expect": f.get("expected", ""),
                "actual": _actual_of(f),
                "evidence": f"topic={topic} raw={f.get('raw_hex','')}",
            }
            anchor = _anchor_for(title, f.get("name", ""))
            if anchor in SHARED_INFRA_GUARD:
                dropped_shared.append(anchor)
                mismatch["anchor_blocked"] = anchor
                notes.append(
                    f"{tc}/{f.get('name','')} 根因疑似落到共享 {anchor}，已守卫拦截："
                    "不自动改，需人工 + gitnexus impact 评估")
                # 仍列为 fixable 供报告展示，但不进 candidate_modules
                fixable.append(mismatch)
                continue
            mismatch["anchor"] = anchor
            fixable.append(mismatch)
            if anchor not in candidate_modules:
                candidate_modules.append(anchor)

    # 跳过用例 → env_blocked（服务不可达/无样本）
    for nodeid in skipped:
        env_blocked.append({"tc": _node_name(nodeid), "title": nodeid,
                            "reason": "用例 skip：服务不可达 / 无样本"})

    # 失败的测试函数名（去重）；ble_mac 归 out_of_pc_scope，不进 retest
    failed_tests: List[str] = []
    covered_tcs = {m["tc"] for m in fixable if "anchor" in m}  # 已有字段级 mismatch 的 TC
    for t in tests:
        if t.get("outcome") != "failed":
            continue
        name = t.get("name", "")
        nodeid = t.get("nodeid", "")
        if name == BLE_MAC_TEST:
            out_of_scope.append({"tc": "TC-TSK-001(ble_mac)", "test": name,
                                "reason": "Twins 无 BLE 硬件，ble_mac 物理不可验"})
            continue
        if name and name not in failed_tests:
            failed_tests.append(name)

        # fallback：直接 assert 失败、无 _register 字段检查的用例（如 set_get），
        # reports[] 里没有它的 mismatch，补一条 test-level mismatch 给 fix worker 锚点。
        tc = TEST_TC.get(name, _node_name(nodeid))
        if tc in covered_tcs:
            continue  # 已有字段级详情，无需 fallback
        if _is_clock_drift(tc) or "clock" in name.lower():
            env_blocked.append({
                "tc": tc, "title": name,
                "reason": "PC Twins 设备时钟=宿主 PC 时钟，漂移为环境（PC 未对时），改固件无效",
            })
            continue
        anchor = _anchor_for(name, "")
        fb = {
            "tc": tc,
            "field": "(用例级断言失败，无字段级详情)",
            "expect": f"见 mqtt-check 用例 {name} 的 assert",
            "actual": "见 result.json / mqtt-check md 报告",
            "evidence": nodeid or name,
            "source": "test_level",
        }
        if anchor in SHARED_INFRA_GUARD:
            dropped_shared.append(anchor)
            fb["anchor_blocked"] = anchor
            notes.append(f"{tc}/{name} 根因疑似落到共享 {anchor}，已守卫拦截：需人工 + gitnexus impact")
            fixable.append(fb)
        else:
            fb["anchor"] = anchor
            fixable.append(fb)
            if anchor not in candidate_modules:
                candidate_modules.append(anchor)
        covered_tcs.add(tc)  # 防同一 TC 多个失败用例重复补

    return {
        "fixable_mismatches": fixable,
        "env_blocked": env_blocked,
        "out_of_pc_scope": out_of_scope,
        "candidate_modules": candidate_modules,
        "failed_tests": failed_tests,
        "dropped_shared": sorted(set(dropped_shared)),
        "notes": notes,
    }


def _actual_of(field: Dict[str, Any]) -> str:
    err = field.get("error")
    if err:
        return str(err)
    dec = field.get("decoded")
    return "" if dec is None else str(dec)


def _node_name(nodeid: str) -> str:
    # "path::test_func[param]" → "test_func"
    tail = nodeid.split("::")[-1] if nodeid else nodeid
    return tail.split("[")[0]


def _has_real_fixable(result: Dict[str, Any]) -> bool:
    """真正可进 fix loop 的 fixable（剔除被守卫拦截的共享基础设施项）。"""
    return any("anchor" in m for m in result["fixable_mismatches"])


def _yaml_escape(s: str) -> str:
    s = str(s)
    return '"' + s.replace("\\", "\\\\").replace('"', '\\"') + '"'


def render_fix_context(result: Dict[str, Any]) -> str:
    """手写 YAML（固定结构，零 pyyaml 依赖），对齐设计 V2.2 §7 fix_context 模板。"""
    lines: List[str] = []
    lines.append("stage: M1_mqtt_compliance")
    lines.append("confidence: high")
    fixable = [m for m in result["fixable_mismatches"] if "anchor" in m]
    cases = sorted({m["tc"] for m in fixable})
    lines.append("failed_cases: [" + ", ".join(cases) + "]")

    lines.append("mismatches:")
    for m in fixable:
        lines.append(f"  - tc: {m['tc']}")
        lines.append(f"    field: {_yaml_escape(m['field'])}")
        lines.append(f"    expect: {_yaml_escape(m['expect'])}")
        lines.append(f"    actual: {_yaml_escape(m['actual'])}")
        lines.append(f"    evidence: {_yaml_escape(m['evidence'])}")
        lines.append(f"    anchor: {m['anchor']}")

    mods = result["candidate_modules"]
    lines.append("candidate_modules: [" + ", ".join(mods) + "]")

    retest = result["failed_tests"]
    retest_k = " or ".join(retest) if retest else ""
    lines.append(f"retest_k: {_yaml_escape(retest_k)}")

    if result["env_blocked"]:
        lines.append("env_blocked:")
        for e in result["env_blocked"]:
            lines.append(f"  - tc: {e['tc']}")
            lines.append(f"    reason: {_yaml_escape(e['reason'])}")
    if result["notes"]:
        lines.append("notes:")
        for n in result["notes"]:
            lines.append(f"  - {_yaml_escape(n)}")
    return "\n".join(lines) + "\n"


def main(argv: List[str]) -> int:
    ap = argparse.ArgumentParser(description="mqtt-check result.json 失败分流器")
    ap.add_argument("--result", required=True, help="mqtt-check --json 产出的 result.json")
    ap.add_argument("--fix-context", default="", help="fix_context.yaml 输出路径（可选）")
    args = ap.parse_args(argv)

    try:
        with open(args.result, encoding="utf-8") as fh:
            data = json.load(fh)
    except FileNotFoundError:
        print(f"[mqtt_classify] result.json 不存在：{args.result}（视作 env_blocked）", file=sys.stderr)
        return 2
    except (json.JSONDecodeError, OSError) as exc:
        print(f"[mqtt_classify] result.json 读取失败：{exc}（视作 env_blocked）", file=sys.stderr)
        return 2

    result = classify(data)

    # 人读摘要
    real_fixable = [m for m in result["fixable_mismatches"] if "anchor" in m]
    print("=== mqtt_classify 分流结果 ===")
    print(f"fixable（进 fix loop）: {len(real_fixable)} 处字段失配")
    for m in real_fixable:
        print(f"  - {m['tc']} {m['field']}: expect={m['expect']} actual={m['actual']} → {m['anchor']}")
    print(f"env_blocked（不修，报告）: {len(result['env_blocked'])}")
    for e in result["env_blocked"]:
        print(f"  - {e['tc']}: {e['reason']}")
    if result["out_of_pc_scope"]:
        print(f"out_of_pc_scope（外设缺失，不修）: {len(result['out_of_pc_scope'])}")
    if result["dropped_shared"]:
        print(f"⚠️ 共享基础设施守卫拦截: {', '.join(result['dropped_shared'])}（不自动改）")
    print(f"candidate_modules: {result['candidate_modules']}")
    print(f"retest_k: {' or '.join(result['failed_tests'])}")

    if args.fix_context:
        with open(args.fix_context, "w", encoding="utf-8") as fh:
            fh.write(render_fix_context(result))
        print(f"[mqtt_classify] fix_context 已写入：{args.fix_context}")

    return 1 if _has_real_fixable(result) else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
