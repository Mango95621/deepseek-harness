# -*- coding: utf-8 -*-
"""test_l1_deterministic.py — A1/A2/A3 整改单测（2026-08-20；V2.0 锚点线 2026-08-30）。

覆盖：
  1. _kw_normalize 原语（A2，anchor_index 移植版）
  2. _is_strong_kw 信号分级（强=中文≥2字/英文≥4字符；弱=短码/≤3字符）
  3. match_sentences_to_anchors：行分类（表格/正文/目录）+ hit-map 结构
  4. C-G5-7 对账硬门：未核销 FAIL / skip 核销 PASS / skip 结构化校验 /
     跨文件不误报（无 hit 的 mandatory 不硬门）
  5. supplement-plan has_source_signal 真假二分（A3，间接验证 hit 汇总逻辑）

运行: python3 test_l1_deterministic.py
"""
from __future__ import annotations
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import yaml

import anchor_index
import verifier

_PASS = 0
_FAIL = 0


def _ok(name, cond, detail=""):
    global _PASS, _FAIL
    if cond:
        _PASS += 1
        print(f"  [PASS] {name}")
    else:
        _FAIL += 1
        print(f"  [FAIL] {name} {detail}")


# ── 测试夹具（锚点线 V2.0：最小 6 板块锚点模板目录）────────────────────────
_FUNC_TEMPLATE = {
    "product_type": "testfix",
    "dimension": "function",
    "version": "1.0",
    "categories": [
        {
            "id": "01", "name": "平台通信", "description": "TSP 通信",
            "anchors": [
                {"anchor_id": "A-01-001", "name": "GSM蜂窝信号强度采集上报",
                 "keywords": ["信号强度", "无信号", "弱信号", "gsm", "0x00"],
                 "mandatory": True},
                {"anchor_id": "A-01-002", "name": "MQTT心跳保活",
                 "keywords": ["心跳保活", "PINGREQ"], "mandatory": True},
            ],
        },
        {
            "id": "02", "name": "蓝牙", "description": "BLE",
            "anchors": [
                # FB-PRD-MAND-001：非 mandatory 锚点——验证证据驱动任务集（强命中即任务）
                {"anchor_id": "A-02-001", "name": "BLE车辆状态信息推送",
                 "keywords": ["心跳包", "0x31F0"], "mandatory": False},
            ],
        },
    ],
}

_NFR_DIMENSIONS = {
    "performance": "P", "hardware": "H", "structure": "M",
    "test": "T", "regulation": "R",
}


def _fixture_template_dir(tmpdir):
    """写最小锚点模板目录（功能模板 + 5 份空 NFR 模板，满足 load_anchor_templates 校验）。"""
    tdir = Path(tmpdir) / "anchor-templates"
    tdir.mkdir(parents=True)
    (tdir / "testfix-function-anchor-template.yaml").write_text(
        yaml.safe_dump(_FUNC_TEMPLATE, allow_unicode=True), encoding="utf-8")
    for dim in _NFR_DIMENSIONS:
        (tdir / f"{dim}-anchor-template.yaml").write_text(
            yaml.safe_dump({"product_type": "common", "dimension": dim,
                            "version": "1.0", "categories": []}, allow_unicode=True),
            encoding="utf-8")
    return str(tdir)


def _fixture_anchor_index_json(tmpdir, templates_dir):
    """构建 anchor_index.json（与流水线 build-anchor-index 同一产物路径）。"""
    out = str(Path(tmpdir) / "anchor_index.json")
    anchor_index.build_anchor_index_file(templates_dir, out, product_type="testfix")
    return out


def _fixture_src(tmpdir):
    """模拟协议源文：目录行 + 表格行（GSM 字段行）+ 正文行（心跳）+ BLE 无关内容。"""
    text = "\n".join([
        "# 某协议文档",
        "3.1. 车辆状态包. .9",                       # 目录行（应跳过）
        "3.2．车辆状态（标配） 10",                    # 目录行（全角句号形态）
        "",
        "## 3.2 车辆状态（标配）",
        "| 数据项 | 字节数 | 类型 | 说明 |",
        "|---|---|---|---|",
        "| GSM信号强度 | 1 | uchar | 0x00=无信号;0x04=信号强 |",   # GSM 源行
        "",
        "TBOX 应支持 MQTT 心跳保活机制，心跳包发送间隔为 120S。",
        "0x31F0 帧含心跳包字段。",                     # BLE 词在此文件属噪声命中
    ])
    p = Path(tmpdir) / "src.md"
    p.write_text(text, encoding="utf-8")
    return str(p)


def _run_engine(tmpdir):
    tdir = _fixture_template_dir(tmpdir)
    aidx_json = _fixture_anchor_index_json(tmpdir, tdir)
    src = _fixture_src(tmpdir)
    anchor_idx, kw_idx, _doms, _meta = anchor_index.load_anchor_templates(tdir, "testfix")
    scope = list(anchor_idx.keys())
    r = anchor_index.match_sentences_to_anchors(src, anchor_idx, kw_idx, scope_anchors=scope)
    return r, anchor_idx, kw_idx, aidx_json, src


def test_primitives():
    print("== A2 原语（anchor_index 移植版）==")
    _ok("normalize: int→str", anchor_index._kw_normalize(9600) == "9600")
    _ok("normalize: strip+lower", anchor_index._kw_normalize(" PINGREQ ") == "pingreq")
    _ok("normalize: None→''", anchor_index._kw_normalize(None) == "")


def test_strong_kw():
    print("== 信号分级 ==")
    _ok("强: 中文≥2字", anchor_index._is_strong_kw("信号强度"))
    _ok("强: 英文≥4字符", anchor_index._is_strong_kw("productkey"))
    _ok("弱: 0x短码", not anchor_index._is_strong_kw("0x01"))
    _ok("弱: 2位hex", not anchor_index._is_strong_kw("0a"))
    _ok("弱: 3字母泛词", not anchor_index._is_strong_kw("key"))
    _ok("弱: 单字符", not anchor_index._is_strong_kw("8"))
    _ok("强: 4字符 imei", anchor_index._is_strong_kw("imei"))


def test_engine():
    print("== A1 引擎（match_sentences_to_anchors）==")
    with tempfile.TemporaryDirectory() as td:
        r, anchor_idx, kw_idx, aidx_json, src = _run_engine(td)
        hits, st = r["hits"], r["stats"]
        gsm = hits.get("A-01-001", [])
        _ok("GSM 表格行命中", any(h["line_class"] == "table" and "GSM信号强度" in h["sentence"] for h in gsm))
        _ok("GSM 强信号（'信号强度'）", any(h.get("strong") for h in gsm))
        hb = hits.get("A-01-002", [])
        _ok("心跳正文句命中", any("心跳保活" in (h["matched_kws"] or []) for h in hb))
        _ok("目录行被跳过", not any(h["line_no"] <= 2 for hl in hits.values() for h in hl))
        # BLE 词噪声命中但 strong（'心跳包'中文）→ 属 L2 判定范畴，hit 正常记录
        ble = hits.get("A-02-001", [])
        _ok("BLE 泛词命中被记录（交 L2/skip 处置）", len(ble) >= 1)
        _ok("stats 完整", {"anchor_hit_count", "strong_anchor_count", "hit_rate",
                           "table_lines", "meta_lines"} <= set(st.keys()))


def _write_partial(path, entries, meta):
    doc = {"_meta": meta, "entries": entries}
    # 单文档：仅 frontmatter 起 1 个 ---（C-G5-1 合规）
    Path(path).write_text(
        "---\n" + yaml.safe_dump(doc, allow_unicode=True, sort_keys=False),
        encoding="utf-8")


def _mk_entry(aid):
    return {"temp_id": "EXT-01-1", "anchor_id": aid, "title": "t", "source_text": "s",
            "description": "d", "priority": "must", "acceptance_criteria": "a",
            "derived_from": {"file": "f", "source_path": "p", "version": "V1",
                             "section": "§1", "section_title": "s", "paragraph_id": "L1"},
            "confidence": 0.95, "tags": [], "_meta": {}}


def test_cg57():
    print("== C-G5-7 对账硬门 ==")
    with tempfile.TemporaryDirectory() as td:
        r, anchor_idx, kw_idx, aidx_json, src = _run_engine(td)
        hitmap = Path(td) / "l1-hitmap-01.json"
        hitmap.write_text(json.dumps(r, ensure_ascii=False), encoding="utf-8")
        partial = Path(td) / "partial-extract-01-x.md"

        # 1. 未核销 → FAIL，且 GSM 在差额
        _write_partial(partial, [_mk_entry("A-01-002")], {})
        res = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path=str(hitmap))
        g57 = [e for e in res["errors"] if "C-G5-7" in e]
        _ok("GSM 未提取 → C-G5-7 FAIL", (not res["passed"]) and any("A-01-001" in e for e in g57))

        # 2. skip 核销 → PASS（GSM skip + BLE 噪声命中 skip，全部任务显式处置）
        meta = {"l1_task_skips": [
                    {"anchor": "A-01-001", "hit_line_no": 7,
                     "reason_class": "out_of_scope",
                     "reason": "对端实现，TBOX 仅转发"},
                    {"anchor": "A-02-001", "hit_line_no": 10,
                     "reason_class": "weak_signal",
                     "reason": "本文件为服务器协议，BLE 推送定义在组网协议文件"}]}
        _write_partial(partial, [_mk_entry("A-01-002")], meta)
        res = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path=str(hitmap))
        _ok("结构化 skip 核销 → PASS", res["passed"], str(res["errors"][:3]))

        # 3. 非法 reason_class → FAIL（门禁博弈防线）
        meta = {"l1_task_skips": [
                    {"anchor": "A-01-001", "reason_class": "lazy", "reason": "x"},
                    {"anchor": "A-02-001", "reason_class": "weak_signal", "reason": "x"}]}
        _write_partial(partial, [_mk_entry("A-01-002")], meta)
        res = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path=str(hitmap))
        _ok("非法 reason_class → FAIL", any("reason_class 非法" in e for e in res["errors"]))

        # 4. 跨文件不误报：无 hit-map 时 C-G5-7 跳过（旧流程兼容）
        res = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path="")
        _ok("无 hit-map → C-G5-7 静默跳过", all("C-G5-7" not in e for e in res["errors"]))


def test_gq5_veto():
    """P1b(2026-08-21): GQ-5 单维否决——加权过阈值但任一维归零 → fail。"""
    print("== P1b GQ-5 单维否决 ==")
    # 构造：VER=0（fuzzy 50 处）其余满分 → 加权 = 0.2*5 = 80 ≥ 75，但 VER=0 < 20 必须 veto
    import verifier as _v
    cfg = {"quality_gates": {}}
    text = "正常" * 50          # 50 处模糊词 → VER = 100-50*2 = 0
    body = "| REQ-F-010001 | x | y | MUST | z | src |\n" * 3
    r = _v._gq5_score(text + body, 3, 3, 0, 0, cfg)
    _ok("VER=0 加权 80 仍被否决", (not r["passed"]) and r["vetoed"].get("VER") == 0
        and r["weighted"] >= r["threshold"], f"weighted={r['weighted']} vetoed={r['vetoed']}")
    cfg2 = {"quality_gates": {"gq5_veto_floor": 0}}   # floor=0 关闭否决（回退兼容）
    r2 = _v._gq5_score(text + body, 3, 3, 0, 0, cfg2)
    _ok("veto_floor=0 可关闭否决", r2["passed"])


def test_covered_by():
    """P0(A3.1, 2026-08-21): duplicate_covered 须 covered_by；跨文件覆盖计数不 FAIL。"""
    print("== P0 skip 可验证化 ==")
    import tempfile as _td
    with _td.TemporaryDirectory() as td:
        r, anchor_idx, kw_idx, aidx_json, src = _run_engine(td)
        hitmap = Path(td) / "l1-hitmap-01.json"
        hitmap.write_text(json.dumps(r, ensure_ascii=False), encoding="utf-8")
        partial = Path(td) / "partial-extract-01-x.md"
        # GSM skip 为 duplicate_covered 但缺 covered_by → FAIL
        meta = {"l1_task_skips": [
                    {"anchor": "A-01-001", "reason_class": "duplicate_covered", "reason": "被覆盖"},
                    {"anchor": "A-02-001", "reason_class": "weak_signal", "reason": "x"}]}
        _write_partial(partial, [_mk_entry("A-01-002")], meta)
        res = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path=str(hitmap))
        _ok("duplicate_covered 缺 covered_by → FAIL",
            any("缺 covered_by" in e for e in res["errors"]))
        # covered_by 指向本文件有条目的锚点 → 该 skip 有效核销
        meta2 = {"l1_task_skips": [
                     {"anchor": "A-01-001", "reason_class": "duplicate_covered",
                      "reason": "被心跳条目覆盖", "covered_by": "A-01-002"},
                     {"anchor": "A-02-001", "reason_class": "weak_signal", "reason": "x"}]}
        _write_partial(partial, [_mk_entry("A-01-002")], meta2)
        res2 = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path=str(hitmap))
        _ok("covered_by 指向本文件条目 → PASS",
            res2["passed"] and not any("covered_by" in e for e in res2["errors"]),
            str(res2["errors"][:2]))
        # covered_by 指向本文件不存在的锚点（跨文件覆盖者）→ 计数不 FAIL（交终裁）
        meta3 = {"l1_task_skips": [
                     {"anchor": "A-01-001", "reason_class": "duplicate_covered",
                      "reason": "被其他文件覆盖", "covered_by": "A-09-001"},
                     {"anchor": "A-02-001", "reason_class": "weak_signal", "reason": "x"}]}
        _write_partial(partial, [_mk_entry("A-01-002")], meta3)
        res3 = verifier.g5_check(str(partial), aidx_json, l1_hitmap_path=str(hitmap))
        _ok("跨文件 covered_by → 计数放行交终裁",
            not any("缺 covered_by" in e for e in res3["errors"])
            and res3["counts"].get("l1_skip_covered_crossfile", 0) >= 1)


def test_req_feature():
    """方案2：需求句判别——①泛词强命中无需求特征 → 降权不进 C-G5-7 任务集；
    ②无锚点命中但含需求特征的句子进 unmatched_req 提示清单。"""
    print("== 方案2 需求句判别 ==")
    import tempfile as _td
    with _td.TemporaryDirectory() as td:
        tdir = _fixture_template_dir(td)
        anchor_idx, kw_idx, _doms, _meta = anchor_index.load_anchor_templates(tdir, "testfix")
        # ① 泛词强命中 + 无需求特征（无模态/指令码/数值单位/行为动词）→ req=False
        src1 = Path(td) / "src1.md"
        src1.write_text("信号强度相关定义参见附录。", encoding="utf-8")
        r1 = anchor_index.match_sentences_to_anchors(str(src1), anchor_idx, kw_idx)
        gsm1 = r1["hits"].get("A-01-001", [])
        _ok("泛词强命中被记录", len(gsm1) == 1)
        _ok("强命中无需求特征 → req=False", gsm1 and gsm1[0].get("req") is False)
        # ② 同锚点：含模态动词 + 数值单位 → req=True
        src2 = Path(td) / "src2.md"
        src2.write_text("TBOX 应支持信号强度上报，上报间隔不大于 120s。", encoding="utf-8")
        r2 = anchor_index.match_sentences_to_anchors(str(src2), anchor_idx, kw_idx)
        gsm2 = r2["hits"].get("A-01-001", [])
        _ok("模态+数值单位 → req=True", gsm2 and gsm2[0].get("req") is True)
        # ③ C-G5-7：req=False 强命中不计入任务集（无条目不 FAIL）
        hitmap = Path(td) / "l1-hitmap-01.json"
        hitmap.write_text(json.dumps(r1, ensure_ascii=False), encoding="utf-8")
        partial = Path(td) / "partial-extract-01-x.md"
        _write_partial(partial, [], {})
        res = verifier.g5_check(str(partial), _fixture_anchor_index_json(td, tdir),
                                l1_hitmap_path=str(hitmap))
        _ok("req=False 强命中无条目 → 不进任务集（不 FAIL）",
            all("C-G5-7" not in e for e in res["errors"]), str(res["errors"][:2]))
        # ④ 无锚点命中的需求句 → unmatched_req 提示清单
        src3 = Path(td) / "src3.md"
        src3.write_text("TBOX 应支持 0x3A2A 帧定义的实时数据采集。", encoding="utf-8")
        r3 = anchor_index.match_sentences_to_anchors(str(src3), anchor_idx, kw_idx)
        _ok("零锚点命中需求句进 unmatched_req",
            len(r3.get("unmatched_req") or []) == 1
            and r3["unmatched_req"][0]["sentence"].startswith("TBOX 应支持 0x3A2A"))


def main():
    test_primitives()
    test_strong_kw()
    test_engine()
    test_cg57()
    test_gq5_veto()
    test_covered_by()
    test_req_feature()
    print(f"\n== 结果: {_PASS} PASS / {_FAIL} FAIL ==")
    return 1 if _FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
