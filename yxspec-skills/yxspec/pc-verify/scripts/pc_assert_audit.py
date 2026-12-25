#!/usr/bin/env python3
"""用例断言强度静态审计 — 识别「零断言假通过」与「只验数据层」的用例。

为什么需要（实测依据）：
  往被测业务代码注入真 bug 后跑全量用例集，出现过两次完整漏检——
    - `_hmi_top_ready_fn_` 改为空操作（READY 指示灯永不点亮）→ 63/63 全过
    - 车速换算 `(raw+5)/10` → `raw/10`（丢四舍五入）      → 63/63 全过
  根因是用例断言强度分化，而运行时只打印 PASS/FAIL，看不出一条用例
  究竟断言了什么、甚至有没有断言。于是「63/63 PASS」被误读为功能正确。

  ASSERT 宏只在失败时输出（`if (!(cond)) { set_fail_msg; return SMOKE_FAIL; }`），
  运行时无从统计断言条数，因此本模块走**静态扫描用例源码**，再按用例名与
  运行时结果对齐。

分级（与人工审计口径一致）：
  A strong  数据层 + 表现层双验（对象树文本 / 可见性 / 控件值 / 出站字节 / 协议应答码）
  B data    仅数据层（cache / 结构体 / 协议解析结果），UI 仅截图
  D none    函数体内**零断言** → 无论被测代码怎么坏都返回 SMOKE_PASS

本模块只做「标注与提示」，默认不改变 G2/G3 判定；`--fail-on-noassert`
可把 D 级用例提升为硬失败（配合 CI 收敛存量）。
"""

import os
import re

# 表现层断言标志：断言穿透到 UI/协议出站，而非停在 cache
_PRESENTATION_MARKERS = (
    "sim_smoke_find_label_text",   # 遍历 LVGL 对象树找文本
    "sim_smoke_find_label_exact",  # 整 label 精确匹配 + 可见性
    "sim_smoke_is_visible",        # 显隐 flag
    "sim_smoke_get_speed_display", # 控件实际值
    "sim_smoke_get_battery_display",
    "sim_smoke_indicator_on",
    "sim_smoke_icon_lit",          # 顶栏图标渲染层亮起（非 HIDDEN）
    "sim_smoke_icon_opa",          # 顶栏图标不透明度
    "sim_smoke_top_icon",          # 顶栏图标对象访问
    "lv_obj_get_style",            # 视觉属性（opa/color）
    "lv_label_get_text",
    "tx[", "frame_count",          # 出站抓包字节断言
)

_ASSERT_RE = re.compile(r"\bASSERT(?:_PAGE|_MENU)?\s*\(")
_CASE_FN_RE = re.compile(
    r"^static\s+smoke_step_t\s+(\w+)\s*\([^)]*\)\s*$", re.MULTILINE)
# { "[FC16] ABS三态(cache)", case_f16_abs },
_CASE_TABLE_RE = re.compile(r'\{\s*"([^"]+)"\s*,\s*(\w+)\s*\}')


def _split_functions(src):
    """按 `static smoke_step_t <fn>(...)` 切出每个用例函数体。

    用例文件是规整的平铺函数定义，不做完整 C 解析——以下一个函数定义的
    起始位置作为上一个函数体的终点即可。
    """
    starts = [(m.group(1), m.start()) for m in _CASE_FN_RE.finditer(src)]
    bodies = {}
    for i, (name, pos) in enumerate(starts):
        end = starts[i + 1][1] if i + 1 < len(starts) else len(src)
        bodies[name] = src[pos:end]
    return bodies


def _strip_comments_and_strings(code):
    """去注释与字符串字面量，避免把 fail_msg 文案里的词误计为断言标志。"""
    code = re.sub(r"/\*.*?\*/", " ", code, flags=re.S)
    code = re.sub(r"//[^\n]*", " ", code)
    return re.sub(r'"(?:[^"\\]|\\.)*"', '""', code)


def _classify(body):
    clean = _strip_comments_and_strings(body)
    n_assert = len(_ASSERT_RE.findall(clean))
    if n_assert == 0:
        return "D", 0, False
    # 只在 ASSERT(...) 参数内出现的表现层调用才算表现层断言——
    # 函数体里裸调 find_label_text 仅作 printf 诊断（用例中确有此写法），不算。
    has_ui = False
    for m in _ASSERT_RE.finditer(clean):
        depth, i = 0, m.end() - 1
        while i < len(clean):
            if clean[i] == "(":
                depth += 1
            elif clean[i] == ")":
                depth -= 1
                if depth == 0:
                    break
            i += 1
        arg = clean[m.end() - 1:i + 1]
        if any(k in arg for k in _PRESENTATION_MARKERS):
            has_ui = True
            break
    return ("A" if has_ui else "B"), n_assert, has_ui


def audit_case_source(src_path):
    """扫描 sim_smoke_cases.c，返回 {用例名: {grade, assert_count, fn, has_ui}}。

    找不到文件或解析不出用例表时返回 {}——护栏缺位不应阻断主判定。
    """
    if not src_path or not os.path.isfile(src_path):
        return {}
    try:
        with open(src_path, encoding="utf-8", errors="replace") as f:
            src = f.read()
    except OSError:
        return {}

    bodies = _split_functions(src)
    table_src = src[src.find("g_smoke_cases[]"):] if "g_smoke_cases[]" in src else ""
    # 只去注释，**保留字符串**——用例名就在字符串字面量里，
    # 若在此处调 _strip_comments_and_strings 会把名字清空，解析结果恒为 0 条。
    table_src = re.sub(r"/\*.*?\*/", " ", table_src, flags=re.S)
    table_src = re.sub(r"//[^\n]*", " ", table_src)
    out = {}
    for m in _CASE_TABLE_RE.finditer(table_src):
        name, fn = m.group(1), m.group(2)
        body = bodies.get(fn)
        if body is None:
            continue
        grade, n, has_ui = _classify(body)
        out[name] = {"fn": fn, "grade": grade, "assert_count": n, "has_ui_assert": has_ui}
    return out


def find_case_source(exe_path, project_root):
    """定位 sim_smoke_cases.c：exe 在 <sim>/build/ 下，源码在 <sim>/src/。"""
    cands = []
    if exe_path:
        sim_dir = os.path.dirname(os.path.dirname(os.path.abspath(exe_path)))
        cands.append(os.path.join(sim_dir, "src", "sim_smoke_cases.c"))
    if project_root:
        cands.append(os.path.join(project_root, "sim", "src", "sim_smoke_cases.c"))
    for c in cands:
        if os.path.isfile(c):
            return c
    return None


GRADE_LABEL = {
    "A": "数据层+表现层双验",
    "B": "仅数据层（UI 仅截图）",
    "D": "零断言（假通过）",
}


def annotate(cases, audit):
    """把等级注入运行时用例结果；返回 (annotated_cases, stats)。"""
    stats = {"A": 0, "B": 0, "D": 0, "unknown": 0,
             "no_assertion_cases": [], "data_only_cases": []}
    for c in cases:
        info = audit.get(c["name"])
        if not info:
            c["assert_grade"] = "unknown"
            stats["unknown"] += 1
            continue
        g = info["grade"]
        c["assert_grade"] = g
        c["assert_count"] = info["assert_count"]
        stats[g] += 1
        if g == "D":
            stats["no_assertion_cases"].append(c["name"])
        elif g == "B":
            stats["data_only_cases"].append(c["name"])
    graded = stats["A"] + stats["B"] + stats["D"]
    stats["graded_total"] = graded
    if graded:
        stats["effective_pct"] = round(100.0 * stats["A"] / graded, 1)
    return cases, stats


def format_warning(stats):
    """生成给人看的护栏提示（写 stderr）。无 D 级时返回 ''。"""
    n_d = len(stats.get("no_assertion_cases", []))
    if not n_d:
        return ""
    lines = [
        f"⚠ 断言强度护栏：{n_d} 个用例零断言（{GRADE_LABEL['D']}）——"
        f"它们对任何注入的 bug 都会返回 PASS，不构成功能正确性证据：",
    ]
    for n in stats["no_assertion_cases"]:
        lines.append(f"    · {n}")
    lines.append(
        f"  强度分布：A {stats['A']} 强 / B {stats['B']} 仅数据层 / D {n_d} 零断言"
        f"（共 {stats['graded_total']} 已分级，强断言占 {stats.get('effective_pct', 0)}%）")
    lines.append(
        "  注：B 级只断言 cache/结构体，不验 UI——"
        "「cache→UI」整段渲染链路坏掉时仍会 PASS。")
    return "\n".join(lines)
