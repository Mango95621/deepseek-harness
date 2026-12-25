# -*- coding: utf-8 -*-
"""test_anchor_gen.py — anchor_gen.py 函数级单元测试（整改任务 UNIF-14；FB-PRD-ANCHOR-GEN-001 / K-AG1~K-AG4）。

覆盖（每组函数：正常 + 边界 + 驳回路径）：
  1. prep_clusters          PENDING/UNMATCHED 收集、(type_code+domain, 2-gram shingle) 聚类、
                            SINGLETON/CLUSTER action_hint、domain-judge 高置信合并、UNKNOWN 兜底
  2. validate_and_allocate  keywords<2 / name 空 / domain 白名单外 / Jaccard≥0.5 防同义 驳回、
                            MATCH_EXISTING 命中索引与 overlay、ID 零自创、未知 action、阈值参数
  3. _allocate_id           A-{T}-{domain}-{next_seq} 格式、模板∪overlay 取 max+1、连续分配不重号
  4. apply_decisions        overlay append-only（不覆盖既有键）、anchor-gen-log 审计追加、
                            merged 三分支回填（MATCH_EXISTING / GEN_NEW / 域占位）、
                            校验失败条目不落 overlay 不回填
  5. 驳回≤2轮兜底外层契约   连续两批 decisions 被驳回后残余条目保持 UNMATCHED、不落 overlay
                            （脚本侧 log 两轮留痕；「残余归 UNKNOWN 人工」在 Worker 协议层）

红线①：测试数据全部自造最小 fixture，零产品专名，零 project/ 真实数据依赖。
运行：python3 test_anchor_gen.py（无 pytest 依赖，风格对齐 test_l1_deterministic.py）
"""
from __future__ import annotations
import json
import os
import re
import sys
import tempfile
from pathlib import Path

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import yaml

import anchor_gen as ag
import source_loop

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


# ── 测试夹具（最小自造，零产品专名）─────────────────────────────────────────

def _mk_pending(req_id, temp_id, title, desc, tc="F", dom_hint="", params=None,
                aid="UNMATCHED"):
    e = {"req_id": req_id, "temp_id": temp_id, "anchor_id": aid,
         "title": title, "description": desc, "priority": "must",
         "tags": [], "_type_code": tc}
    if dom_hint:
        e["suggested_domain"] = dom_hint
    if params:
        e["params"] = params
    return e


def _write_merged(path, entries, meta=None):
    """prd-merged 最小夹具：markdown 前缀 + 内嵌 JSON（与 load_merged_entries 同口径）。"""
    doc = {"_meta": meta or {}, "entries": entries}
    text = ("---\nprobe: prd-merged 最小夹具\n---\n\n# 内嵌数据\n\n"
            + json.dumps(doc, ensure_ascii=False, indent=2) + "\n")
    Path(path).write_text(text, encoding="utf-8")
    return text


def _write_json(path, obj):
    Path(path).write_text(json.dumps(obj, ensure_ascii=False, indent=1),
                          encoding="utf-8")


def _write_decisions(path, decisions):
    _write_json(path, {"decisions": decisions})


def _read_overlay(path):
    return yaml.safe_load(Path(path).read_text(encoding="utf-8")) or {}


def _read_log_lines(path):
    return [ln for ln in Path(path).read_text(encoding="utf-8").splitlines()
            if ln.strip()]


_IDX_ENTRIES = {
    "A-F-01-001": {"anchor_id": "A-F-01-001", "type_code": "F", "domain": "01",
                   "name": "心跳保活采集", "keywords": ["心跳保活", "keepalive", "心跳"]},
    "A-F-01-002": {"anchor_id": "A-F-01-002", "type_code": "F", "domain": "01",
                   "name": "数据透传通道", "keywords": ["数据透传", "透传"]},
    "A-P-03-001": {"anchor_id": "A-P-03-001", "type_code": "P", "domain": "03",
                   "name": "冷启动定位时长", "keywords": ["冷启动", "ttff"]},
}

_WL = ["F:01", "F:02", "P:03"]


def _write_anchor_index(path, entries=None):
    _write_json(path, {"_meta": {"product_type": "testfix"},
                       "entries": _IDX_ENTRIES if entries is None else entries})


# ──────────────────────────────────────────────────────────────────────────
# 1. prep_clusters —— PENDING 收集 + 簇级聚类
# ──────────────────────────────────────────────────────────────────────────

def test_prep_clusters_basic():
    print("== prep_clusters：收集与聚类 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        out = os.path.join(td, "anchor-gen-candidates.json")
        entries = [
            _mk_pending("REQ-F-010001", "TMP-1", "设备应支持心跳保活机制", "间隔120s"),
            _mk_pending("REQ-F-010002", "TMP-2", "设备应支持心跳保活机制", "间隔300s"),
            _mk_pending("REQ-F-010003", "TMP-3", "蓝牙广播名称配置管理", "默认名称"),
            {"req_id": "REQ-F-010004", "temp_id": "TMP-4", "anchor_id": "A-F-01-001",
             "title": "已锚定条目", "description": "不应被收集", "tags": [],
             "_type_code": "F"},
        ]
        _write_merged(merged, entries)
        s = ag.prep_clusters(merged, out)
        data = json.loads(Path(out).read_text(encoding="utf-8"))

        _ok("返回 pending=3（已锚定条目不收集）", s["pending"] == 3, str(s))
        _ok("落盘 total_pending=3", data["total_pending"] == 3,
            str(data["total_pending"]))
        _ok("min_cluster 默认 2 落盘", data["min_cluster"] == 2)
        big = [c for c in data["clusters"] if c["size"] == 2]
        _ok("高相似两条同簇 → CLUSTER",
            len(big) == 1 and big[0]["action_hint"] == "CLUSTER",
            json.dumps(data["clusters"], ensure_ascii=False)[:160])
        _ok("同簇 req_ids 齐全",
            sorted(big[0]["req_ids"]) == ["REQ-F-010001", "REQ-F-010002"])
        single = [c for c in data["clusters"] if c["size"] == 1]
        _ok("不相似文本独立成簇 → SINGLETON",
            len(single) == 1 and single[0]["action_hint"] == "SINGLETON")
        _ok("簇按 size 降序输出", [c["size"] for c in data["clusters"]] == [2, 1])
        _ok("簇键契约（type_code/domain_hint/req_ids/texts/size/action_hint）",
            all({"type_code", "domain_hint", "req_ids", "texts", "size",
                 "action_hint"} <= set(c) for c in data["clusters"]))
        _ok("内部 _sh 不外泄", all("_sh" not in c for c in data["clusters"]))
        _ok("返回簇/单条计数一致", s["clusters"] == 1 and s["singletons"] == 1, str(s))


def test_prep_clusters_partition():
    print("== prep_clusters：type_code+domain 双键分区 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        out = os.path.join(td, "candidates.json")
        same = "云端指令下发通道自动切换"
        e_nodef = _mk_pending("REQ-F-020004", "TMP-D", same, "", tc="F", dom_hint="01")
        del e_nodef["_type_code"]          # 缺 _type_code → 默认 F
        entries = [
            _mk_pending("REQ-F-020001", "TMP-A", same, "", tc="F", dom_hint="01"),
            _mk_pending("REQ-P-020002", "TMP-B", same, "", tc="P", dom_hint="01"),
            _mk_pending("REQ-F-020003", "TMP-C", same, "", tc="F", dom_hint="02"),
            e_nodef,
        ]
        _write_merged(merged, entries)
        s = ag.prep_clusters(merged, out)
        data = json.loads(Path(out).read_text(encoding="utf-8"))
        keys = {(c["type_code"], c["domain_hint"]) for c in data["clusters"]}
        _ok("type_code 或 domain 不同即分簇",
            keys == {("F", "01"), ("P", "01"), ("F", "02")}, str(keys))
        _ok("缺 _type_code 默认 F 并与显式 F 同簇",
            s["clusters"] == 1 and s["singletons"] == 2, str(s))
        f01 = [c for c in data["clusters"] if c["domain_hint"] == "01"
               and c["type_code"] == "F"]
        _ok("默认 F + 显式 F 同文本合为 size2 簇",
            len(f01) == 1 and f01[0]["size"] == 2)


def test_prep_clusters_min_cluster():
    print("== prep_clusters：min_cluster 阈值 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        out = os.path.join(td, "candidates.json")
        entries = [
            _mk_pending("REQ-F-010001", "TMP-1", "设备应支持心跳保活机制", "间隔120s"),
            _mk_pending("REQ-F-010002", "TMP-2", "设备应支持心跳保活机制", "间隔300s"),
        ]
        _write_merged(merged, entries)
        s = ag.prep_clusters(merged, out, min_cluster=3)
        data = json.loads(Path(out).read_text(encoding="utf-8"))
        _ok("min_cluster=3 → 两条相似仍 SINGLETON",
            s["clusters"] == 0 and s["singletons"] == 1, str(s))
        _ok("action_hint=SINGLETON 且 min_cluster 落盘",
            data["clusters"][0]["action_hint"] == "SINGLETON"
            and data["min_cluster"] == 3)


def test_prep_clusters_judge_merge():
    print("== prep_clusters：domain-judge 高置信合并 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        out = os.path.join(td, "candidates.json")
        jdir = os.path.join(td, "domain_judge_results")
        os.makedirs(jdir)
        _write_json(os.path.join(jdir, "domain_judge_01.json"), [
            {"entry_id": "TMP-1", "suggested_domain": "02", "confidence": 0.9},
            {"entry_id": "TMP-2", "suggested_domain": "UNKNOWN", "confidence": 0.95},
            {"entry_id": "TMP-3", "suggested_domain": "05", "confidence": 0.4},
        ])
        # 健壮性：坏 JSON / 非 list JSON 不致命，且不得并入判定
        Path(jdir, "broken.json").write_text("{not-json", encoding="utf-8")
        _write_json(os.path.join(jdir, "obj.json"),
                    {"entry_id": "TMP-1", "suggested_domain": "09", "confidence": 0.99})
        same = "远程车辆状态查询请求"
        entries = [
            _mk_pending("REQ-F-030001", "TMP-1", same, ""),
            _mk_pending("REQ-F-030002", "TMP-2", same, "", dom_hint="03"),
            _mk_pending("REQ-F-030003", "TMP-3", same, "", dom_hint="07"),
        ]
        _write_merged(merged, entries)
        ag.prep_clusters(merged, out, judge_dir=jdir)
        data = json.loads(Path(out).read_text(encoding="utf-8"))
        dm = {c["domain_hint"]: c for c in data["clusters"]}
        _ok("judge 高置信(0.9)合并域 02", "02" in dm, str(sorted(dm)))
        _ok("judge UNKNOWN 不合并 → 条目自身域 03", "03" in dm)
        _ok("judge 低置信(0.4)不合并 → 条目自身域 07", "07" in dm)
        _ok("非 list 判定文件不并入（未被 09 污染）", "09" not in dm)
        _ok("分域后同文本全 SINGLETON",
            all(c["size"] == 1 for c in data["clusters"])
            and data["total_pending"] == 3)


def test_prep_clusters_no_judge_fallback():
    print("== prep_clusters：无 judge → UNKNOWN 兜底 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        out = os.path.join(td, "candidates.json")
        entries = [
            _mk_pending("REQ-F-030001", "TMP-1", "远程车辆状态查询请求", ""),
            _mk_pending("REQ-F-030002", "TMP-2", "远程车辆状态查询请求", ""),
        ]
        _write_merged(merged, entries)
        s = ag.prep_clusters(merged, out,
                             judge_dir=os.path.join(td, "目录不存在"))
        data = json.loads(Path(out).read_text(encoding="utf-8"))
        _ok("judge 目录缺失不致命", s["pending"] == 2, str(s))
        _ok("域兜底 UNKNOWN 且相似同簇",
            data["clusters"][0]["domain_hint"] == "UNKNOWN"
            and data["clusters"][0]["action_hint"] == "CLUSTER",
            json.dumps(data["clusters"], ensure_ascii=False)[:120])


def test_prep_clusters_params_in_text():
    print("== prep_clusters：params 值纳入文本 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        out = os.path.join(td, "candidates.json")
        # 决定性构造：标题零重叠、仅 params 值相同 → 只有 params 计入文本才可能同簇
        val = "周期性数据采集上报传输机制"
        entries = [
            _mk_pending("REQ-F-050001", "TMP-1", "甲乙", "",
                        params={"mode": {"value": val}}),
            _mk_pending("REQ-F-050002", "TMP-2", "丙丁", "",
                        params={"mode": {"value": val}}),
        ]
        _write_merged(merged, entries)
        _ok("_entry_text 拼接 params value",
            ag._entry_text(entries[0]) == f"甲乙{val}",
            ag._entry_text(entries[0]))
        ag.prep_clusters(merged, out)
        data = json.loads(Path(out).read_text(encoding="utf-8"))
        _ok("仅 params 共享即同簇（标题无关）→ CLUSTER",
            data["total_pending"] == 2
            and data["clusters"][0]["action_hint"] == "CLUSTER"
            and sorted(data["clusters"][0]["req_ids"])
            == ["REQ-F-050001", "REQ-F-050002"],
            json.dumps(data["clusters"], ensure_ascii=False)[:160])
        # UNIF-15 复核修复回归：簇 texts 随成员追加（修复前恒只剩首条，
        # AI Worker 簇命名依据不完整——UNIF-14 报告项①）
        _ok("簇 texts 随成员追加（修复后含全部成员文本）",
            len(data["clusters"][0]["texts"]) == len(data["clusters"][0]["req_ids"]) == 2,
            str(data["clusters"][0]["texts"]))


# ──────────────────────────────────────────────────────────────────────────
# 2. validate_and_allocate —— 校验 + 确定性 ID 分配
# ──────────────────────────────────────────────────────────────────────────

def test_validate_normal_path():
    print("== validate_and_allocate：正常路径 ==")
    with tempfile.TemporaryDirectory() as td:
        aidx = os.path.join(td, "anchor_index.json")
        _write_anchor_index(aidx)
        ov = os.path.join(td, "anchor-overlay.yaml")
        dec = os.path.join(td, "d1.json")
        _write_decisions(dec, [
            {"action": "MATCH_EXISTING", "anchor_id": "A-F-01-001",
             "req_ids": ["REQ-F-010001"], "rationale": "命中既有心跳锚点"},
            {"action": "GEN_NEW", "name": "远程唤醒",
             "keywords": ["远程唤醒", "唤醒"], "type_code": "F", "domain": "01",
             "req_ids": ["REQ-F-010002"], "rationale": "簇级新锚点"},
            {"action": "DOMAIN_PLACEHOLDER", "req_ids": ["REQ-F-010003"],
             "type_code": "F", "domain": "01", "rationale": "孤立单条"},
        ])
        v = ag.validate_and_allocate(dec, aidx, ov, _WL)
        _ok("三条全部通过", len(v["valid"]) == 3 and not v["errors"],
            str(v["errors"]))
        m = v["valid"][0]
        _ok("MATCH_EXISTING 透传既有锚点 ID",
            m["action"] == "MATCH_EXISTING" and m["anchor_id"] == "A-F-01-001")
        g = v["valid"][1]
        _ok("GEN_NEW 分配 A-F-01-003（模板 max 002 + 1）",
            g["anchor_id"] == "A-F-01-003"
            and bool(re.match(r"^A-F-01-\d{3}$", g["anchor_id"])), g["anchor_id"])
        _ok("GEN_NEW name/keywords/type/domain 透传",
            g["name"] == "远程唤醒" and g["keywords"] == ["远程唤醒", "唤醒"]
            and g["type_code"] == "F" and g["domain"] == "01")
        p = v["valid"][2]
        _ok("DOMAIN_PLACEHOLDER 无 anchor_id（ID 后置化）",
            p["action"] == "DOMAIN_PLACEHOLDER" and "anchor_id" not in p)
        _ok("index_size=4（3 基线 + 1 本批新分配登记，UNIF-15 修复后含新锚点）",
            v["index_size"] == 4, str(v["index_size"]))


def test_validate_rejections():
    print("== validate_and_allocate：驳回路径 ==")
    with tempfile.TemporaryDirectory() as td:
        aidx = os.path.join(td, "anchor_index.json")
        _write_anchor_index(aidx)
        ov = os.path.join(td, "anchor-overlay.yaml")
        dec = os.path.join(td, "d_bad.json")
        _write_decisions(dec, [
            {"action": "MATCH_EXISTING", "anchor_id": "A-F-09-999",
             "req_ids": [], "rationale": "自创 ID"},
            {"action": "GEN_NEW", "name": "", "keywords": ["a", "b"],
             "type_code": "F", "domain": "01", "req_ids": [], "rationale": "r"},
            {"action": "GEN_NEW", "name": "关键词不足", "keywords": ["仅一个"],
             "type_code": "F", "domain": "01", "req_ids": [], "rationale": "r"},
            {"action": "GEN_NEW", "name": "域外", "keywords": ["k1", "k2"],
             "type_code": "F", "domain": "99", "req_ids": [], "rationale": "r"},
            {"action": "GEN_NEW", "name": "同义重复",
             "keywords": ["心跳保活", "KeepAlive"],
             "type_code": "F", "domain": "01", "req_ids": [], "rationale": "r"},
            {"action": "SPLIT", "req_ids": [], "rationale": "未知动作"},
        ])
        v = ag.validate_and_allocate(dec, aidx, ov, _WL)
        errs = [e["error"] for e in v["errors"]]
        _ok("6 条全部驳回且零通过",
            len(v["errors"]) == 6 and not v["valid"], str(errs))
        _ok("自创 MATCH ID → anchor_id 不存在",
            any("anchor_id 不存在" in e for e in errs), str(errs))
        _ok("name 空 → 驳回", any("name 为空" in e for e in errs))
        _ok("keywords<2 → 驳回", any("keywords < 2" in e for e in errs))
        _ok("domain 白名单外 → 驳回",
            any("domain 不在白名单" in e for e in errs))
        _ok("Jaccard≥0.5 同义 → 防同义驳回（keywords 归一化后仍命中）",
            any("相似度过高" in e for e in errs), str(errs))
        _ok("未知 action → 驳回", any("未知 action: SPLIT" in e for e in errs))
        _ok("驳回项携带原 decision 供下轮修正",
            all("decision" in e for e in v["errors"]))


def test_validate_sim_threshold_param():
    print("== validate_and_allocate：sim_max_jaccard 阈值参数 ==")
    with tempfile.TemporaryDirectory() as td:
        aidx = os.path.join(td, "anchor_index.json")
        _write_anchor_index(aidx)
        ov = os.path.join(td, "anchor-overlay.yaml")
        dec = os.path.join(td, "d.json")
        _write_decisions(dec, [
            {"action": "GEN_NEW", "name": "阈值放行", "keywords": ["心跳保活", "KeepAlive"],
             "type_code": "F", "domain": "01", "req_ids": ["REQ-F-010009"],
             "rationale": "r"},
        ])
        v_strict = ag.validate_and_allocate(dec, aidx, ov, _WL,
                                            sim_max_jaccard=0.5)
        _ok("默认阈值 0.5 → 同义对驳回", not v_strict["valid"])
        v_loose = ag.validate_and_allocate(dec, aidx, ov, _WL,
                                           sim_max_jaccard=0.8)
        _ok("阈值 0.8 → 同义对（J=2/3）放行",
            len(v_loose["valid"]) == 1 and not v_loose["errors"],
            str(v_loose["errors"]))


def test_validate_overlay_merge():
    print("== validate_and_allocate：overlay 并入查重与序号 ==")
    with tempfile.TemporaryDirectory() as td:
        aidx = os.path.join(td, "anchor_index.json")
        _write_anchor_index(aidx)
        ov = os.path.join(td, "anchor-overlay.yaml")
        Path(ov).write_text(yaml.safe_dump(
            {"_meta": {"append_only": True},
             "anchors": {"A-F-01-005": {
                 "anchor_id": "A-F-01-005", "name": "远程指令响应",
                 "keywords": ["远程指令", "指令响应"], "type_code": "F",
                 "domain": "01", "auto_generated": True}}},
            allow_unicode=True, sort_keys=False), encoding="utf-8")
        dec = os.path.join(td, "d.json")
        _write_decisions(dec, [
            {"action": "MATCH_EXISTING", "anchor_id": "A-F-01-005",
             "req_ids": ["REQ-F-010001"], "rationale": "命中 overlay 锚点"},
            {"action": "GEN_NEW", "name": "与 overlay 同义",
             "keywords": ["远程指令", "指令响应"], "type_code": "F", "domain": "01",
             "req_ids": [], "rationale": "r"},
            {"action": "GEN_NEW", "name": "新语义",
             "keywords": ["远程诊断", "诊断会话"], "type_code": "F", "domain": "01",
             "req_ids": ["REQ-F-010002"], "rationale": "r"},
        ])
        v = ag.validate_and_allocate(dec, aidx, ov, _WL)
        _ok("MATCH_EXISTING 命中 overlay 条目",
            v["valid"] and v["valid"][0]["anchor_id"] == "A-F-01-005")
        _ok("overlay 并入防同义查重",
            any("相似度过高" in e["error"] for e in v["errors"]), str(v["errors"]))
        gen = [x for x in v["valid"] if x["action"] == "GEN_NEW"]
        _ok("overlay 并入序号基线 → A-F-01-006（max(002 模板,005 overlay)+1）",
            len(gen) == 1 and gen[0]["anchor_id"] == "A-F-01-006",
            gen[0]["anchor_id"] if gen else "无")
        _ok("index_size=5（3 模板 + 1 overlay + 1 本批新分配登记）",
            v["index_size"] == 5,
            str(v["index_size"]))


def test_validate_zero_self_invented_id():
    print("== validate_and_allocate：ID 零自创 ==")
    with tempfile.TemporaryDirectory() as td:
        aidx = os.path.join(td, "anchor_index.json")
        _write_anchor_index(aidx)
        ov = os.path.join(td, "anchor-overlay.yaml")
        dec = os.path.join(td, "d.json")
        _write_decisions(dec, [
            {"action": "GEN_NEW", "name": "AI 私造 ID", "anchor_id": "A-Z-99-999",
             "keywords": ["远程唤醒", "唤醒"], "type_code": "F", "domain": "01",
             "req_ids": ["REQ-F-010001"], "rationale": "r"},
        ])
        v = ag.validate_and_allocate(dec, aidx, ov, _WL)
        _ok("GEN_NEW 自带 ID 被忽略，ID 由脚本分配",
            len(v["valid"]) == 1 and v["valid"][0]["anchor_id"] == "A-F-01-003",
            str(v["valid"]))


# ──────────────────────────────────────────────────────────────────────────
# 3. _allocate_id —— 确定性序号
# ──────────────────────────────────────────────────────────────────────────

def test_validate_batch_no_collision():
    """UNIF-15 首跑回归（2026-08-31 实证 bug）：同批同域多个 GEN_NEW 必须分配不同 ID。

    修复前 validate_and_allocate 分配后不登记回 idx → 同批同域七簇全分 A-F-04-001；
    修复后每分配一个立即登记，后续簇取 max+1 递增。"""
    print("== 同批同域多 GEN_NEW 不重号（UNIF-15 回归）==")
    import tempfile, os, json as _json
    td = tempfile.mkdtemp()
    aidx = os.path.join(td, "anchor_index.json")
    _json.dump({"entries": {"A-F-03-001": {"keywords": ["a"], "type_code": "F", "domain": "03"}}},
               open(aidx, "w", encoding="utf-8"))
    ov = os.path.join(td, "overlay.yaml")
    open(ov, "w", encoding="utf-8").write("anchors: {}\n")
    dec = os.path.join(td, "dec.json")
    _json.dump({"decisions": [
        {"action": "GEN_NEW", "req_ids": [f"R{i}"], "name": f"簇{i}", "keywords": [f"kw{i}a", f"kw{i}b"],
         "type_code": "F", "domain": "04", "rationale": "r"} for i in range(7)
    ]}, open(dec, "w", encoding="utf-8"), ensure_ascii=False)
    v = ag.validate_and_allocate(dec, aidx, ov, ["F:04", "F:03"])
    ids = [x["anchor_id"] for x in v["valid"] if x["action"] == "GEN_NEW"]
    _ok("七个簇全部通过（无 Jaccard 误杀）", len(ids) == 7, ids)
    _ok("ID 互不重复（修复前七簇全撞 A-F-04-001）", len(set(ids)) == len(ids) == 7, ids)
    _ok("ID 连续递增 001~007", sorted(set(ids)) == [f"A-F-04-{i:03d}" for i in range(1, 8)], ids)


def test_allocate_id():
    print("== _allocate_id ==")
    idx: dict = {}
    r1 = ag._allocate_id(idx, "F", "01")
    _ok("空索引 → A-F-01-001", r1 == "A-F-01-001", r1)
    _ok("格式 A-{T}-{domain}-{ddd}", bool(re.match(r"^A-F-01-\d{3}$", r1)), r1)
    idx[r1] = {"anchor_id": r1}
    r2 = ag._allocate_id(idx, "F", "01")
    _ok("分配后回插再取 → 连续分配不重号（002）",
        r2 == "A-F-01-002" and r2 != r1, r2)
    _ok("max+1（003/007 → 008）",
        ag._allocate_id({"A-F-01-003": {}, "A-F-01-007": {}}, "F", "01")
        == "A-F-01-008")
    _ok("跨域/跨 type 不串号",
        ag._allocate_id({"A-F-02-009": {}, "A-P-01-005": {}}, "F", "01")
        == "A-F-01-001")
    _ok("异形 ID（2 位/4 位/错前缀/缺段）不参与序号",
        ag._allocate_id({"A-F-01-12": {}, "A-F-01-1234": {}, "X-F-01-006": {},
                         "A-F-1-006": {}, "A-F-01-006": {}}, "F", "01")
        == "A-F-01-007")
    _ok("overlay 大序号并入基线（041 → 042）",
        ag._allocate_id({"A-F-01-041": {}}, "F", "01") == "A-F-01-042")


# ──────────────────────────────────────────────────────────────────────────
# 4. apply_decisions —— overlay 落库 + merged 回填 + 审计
# ──────────────────────────────────────────────────────────────────────────

def test_apply_basic():
    print("== apply_decisions：三分支回填 + overlay + 审计 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        ov = os.path.join(td, "anchor-overlay.yaml")
        log = os.path.join(td, "anchor-gen-log.jsonl")
        entries = [
            _mk_pending("REQ-F-010001", "TMP-1", "心跳保活", "间隔120s"),
            _mk_pending("REQ-F-010002", "TMP-2", "远程唤醒", "网络唤醒"),
            _mk_pending("REQ-F-010003", "TMP-3", "远程唤醒", "链路恢复"),
            _mk_pending("REQ-F-010004", "TMP-4", "孤立条目A", ""),
            _mk_pending("REQ-F-010005", "TMP-5", "孤立条目B", ""),
        ]
        header = _write_merged(merged, entries)
        validated = {
            "valid": [
                {"action": "MATCH_EXISTING", "req_ids": ["REQ-F-010001"],
                 "anchor_id": "A-F-01-001", "rationale": "r"},
                {"action": "GEN_NEW", "req_ids": ["REQ-F-010002", "REQ-F-010003"],
                 "anchor_id": "A-F-01-006", "name": "远程唤醒",
                 "keywords": ["远程唤醒", "唤醒"], "type_code": "F", "domain": "01",
                 "rationale": "r"},
                {"action": "DOMAIN_PLACEHOLDER", "req_ids": ["REQ-F-010004"],
                 "type_code": "F", "domain": "07", "rationale": "r"},
                {"action": "DOMAIN_PLACEHOLDER", "req_ids": ["REQ-F-010005"],
                 "type_code": "F", "domain": None, "rationale": "r"},
                {"action": "MATCH_EXISTING", "req_ids": ["REQ-X-999999"],
                 "anchor_id": "A-F-01-002", "rationale": "未知 req_id"},
            ],
            "errors": [{"decision": {"action": "GEN_NEW", "name": "x"},
                        "error": "keywords < 2"}],
        }
        r = ag.apply_decisions(validated, merged, ov, log)
        _ok("返回 overlay_added=1 / errors=1",
            r["overlay_added"] == 1 and r["errors"] == 1, str(r))
        _ok("assigned 三分支计数",
            r["assigned"] == {"MATCH_EXISTING": 1, "GEN_NEW": 2,
                              "DOMAIN_PLACEHOLDER": 2}, str(r["assigned"]))

        oy = _read_overlay(ov)
        _ok("overlay _meta.append_only=True", oy.get("_meta", {}).get(
            "append_only") is True)
        _ok("overlay 仅落 GEN_NEW 条目（MATCH/占位不落）",
            list((oy.get("anchors") or {}).keys()) == ["A-F-01-006"],
            str(list((oy.get("anchors") or {}).keys())))
        g = oy["anchors"]["A-F-01-006"]
        _ok("auto_generated 标记 + 生成来源 req_ids 留痕",
            g.get("auto_generated") is True
            and g.get("generated_at_req_ids") == ["REQ-F-010002", "REQ-F-010003"],
            str(g))

        meta2, out_entries = source_loop.load_merged_entries(merged)
        by = {e["req_id"]: e for e in out_entries}
        _ok("MATCH_EXISTING 回填", by["REQ-F-010001"]["anchor_id"] == "A-F-01-001")
        _ok("GEN_NEW 回填（簇内两条同锚）",
            all(by[r]["anchor_id"] == "A-F-01-006"
                for r in ("REQ-F-010002", "REQ-F-010003")))
        _ok("域占位回填 PENDING-F-07",
            by["REQ-F-010004"]["anchor_id"] == "PENDING-F-07")
        _ok("域缺省兜底 PENDING-F-00",
            by["REQ-F-010005"]["anchor_id"] == "PENDING-F-00")
        _ok("回填条目统一打 [AUTO-ANCHOR] 标",
            all("[AUTO-ANCHOR]" in (by[r].get("tags") or [])
                for r in ("REQ-F-010001", "REQ-F-010002", "REQ-F-010004",
                          "REQ-F-010005")))
        _ok("未知 req_id 不回填不计数", r["assigned"]["MATCH_EXISTING"] == 1)
        _ok("merged _meta.anchor_gen_applied 落盘",
            meta2.get("anchor_gen_applied") == r["assigned"],
            str(meta2.get("anchor_gen_applied")))
        _ok("merged markdown 前缀保留",
            Path(merged).read_text(encoding="utf-8").startswith(header.split("{")[0]))

        lines = _read_log_lines(log)
        _ok("审计日志恰好 1 行", len(lines) == 1, str(len(lines)))
        rec = json.loads(lines[0])
        _ok("审计记录含 validated/errors/assigned/overlay_added 四键",
            {"validated", "errors", "assigned", "overlay_added"} <= set(rec),
            str(sorted(rec)))
        _ok("审计 validated 收录全部 5 条通过决策（含未知 req_id）",
            len(rec["validated"]) == 5, str(len(rec["validated"])))
        _ok("审计 errors 收录 1 条驳回", len(rec["errors"]) == 1)


def test_apply_rejected_not_persisted():
    print("== apply_decisions：校验失败条目不落 overlay 不回填 ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        ov = os.path.join(td, "anchor-overlay.yaml")
        log = os.path.join(td, "anchor-gen-log.jsonl")
        entries = [
            _mk_pending("REQ-F-010001", "TMP-1", "心跳保活", "间隔120s"),
            _mk_pending("REQ-F-010002", "TMP-2", "能耗统计", "周期上报"),
        ]
        _write_merged(merged, entries)
        validated = {"valid": [], "errors": [
            {"decision": {"action": "GEN_NEW", "name": "域外", "req_ids":
                          ["REQ-F-010002"]},
             "error": "domain 不在白名单: F:99"}]}
        r = ag.apply_decisions(validated, merged, ov, log)
        _ok("全驳回 → overlay_added=0 / errors=1",
            r["overlay_added"] == 0 and r["errors"] == 1, str(r))
        _ok("全部 assigned 计数为 0",
            set(r["assigned"].values()) == {0}, str(r["assigned"]))
        oy = _read_overlay(ov)
        _ok("驳回 GEN_NEW 不落 overlay", (oy.get("anchors") or {}) == {},
            str(oy))
        _meta2, out_entries = source_loop.load_merged_entries(merged)
        _ok("驳回条目不回填 merged（保持 UNMATCHED、无 AUTO-ANCHOR 标）",
            all(e["anchor_id"] == "UNMATCHED"
                and "[AUTO-ANCHOR]" not in (e.get("tags") or [])
                for e in out_entries))
        rec = json.loads(_read_log_lines(log)[0])
        _ok("驳回信息进审计日志", len(rec["errors"]) == 1
            and "白名单" in rec["errors"][0]["error"])


def test_apply_overlay_append_only():
    print("== apply_decisions：overlay append-only ==")
    with tempfile.TemporaryDirectory() as td:
        merged = os.path.join(td, "prd-merged.md")
        ov = os.path.join(td, "anchor-overlay.yaml")
        log = os.path.join(td, "anchor-gen-log.jsonl")
        _write_merged(merged, [
            _mk_pending("REQ-F-010001", "TMP-1", "远程指令", "下发"),
            _mk_pending("REQ-F-010002", "TMP-2", "远程唤醒", "链路恢复"),
        ])
        _pre = {"A-F-01-005": {"anchor_id": "A-F-01-005", "name": "既有锚点保留",
                               "keywords": ["远程指令"], "type_code": "F",
                               "domain": "01", "auto_generated": True}}
        Path(ov).write_text(yaml.safe_dump(
            {"_meta": {"append_only": True}, "anchors": _pre},
            allow_unicode=True, sort_keys=False), encoding="utf-8")

        v_dup = {"valid": [{"action": "GEN_NEW", "req_ids": ["REQ-F-010001"],
                            "anchor_id": "A-F-01-005", "name": "碰撞重放",
                            "keywords": ["k1", "k2"], "type_code": "F",
                            "domain": "01", "rationale": "r"}], "errors": []}
        r1 = ag.apply_decisions(v_dup, merged, ov, log)
        _ok("同 ID 重放幂等 added=0", r1["overlay_added"] == 0, str(r1))
        oy1 = _read_overlay(ov)
        _ok("既有键内容不被覆盖",
            oy1["anchors"]["A-F-01-005"]["name"] == "既有锚点保留",
            str(oy1["anchors"].get("A-F-01-005")))

        v_new = {"valid": [{"action": "GEN_NEW", "req_ids": ["REQ-F-010002"],
                            "anchor_id": "A-F-01-006", "name": "新增锚点",
                            "keywords": ["k3", "k4"], "type_code": "F",
                            "domain": "01", "rationale": "r"}], "errors": []}
        r2 = ag.apply_decisions(v_new, merged, ov, log)
        _ok("新 ID 追加 added=1", r2["overlay_added"] == 1, str(r2))
        oy2 = _read_overlay(ov)
        _ok("append-only 追加不覆盖（两键并存且旧值原样）",
            set(oy2["anchors"]) == {"A-F-01-005", "A-F-01-006"}
            and oy2["anchors"]["A-F-01-005"]["name"] == "既有锚点保留")


# ──────────────────────────────────────────────────────────────────────────
# 5. 驳回 ≤2 轮 → UNKNOWN 兜底（外层契约）
# ──────────────────────────────────────────────────────────────────────────

def test_two_round_reject_fallback():
    print("== 驳回≤2轮兜底外层契约：残余保持 UNMATCHED ==")
    with tempfile.TemporaryDirectory() as td:
        aidx = os.path.join(td, "anchor_index.json")
        _write_anchor_index(aidx)
        ov = os.path.join(td, "anchor-overlay.yaml")
        log = os.path.join(td, "anchor-gen-log.jsonl")
        merged = os.path.join(td, "prd-merged.md")
        _write_merged(merged, [
            _mk_pending("REQ-F-040001", "TMP-1", "远程唤醒机制", "链路恢复触发"),
            _mk_pending("REQ-F-040002", "TMP-2", "远程诊断会话", "诊断指令下发"),
            _mk_pending("REQ-F-040003", "TMP-3", "能耗统计上报", "周期上报"),
        ])
        wl = ["F:01", "F:02"]

        # 第 1 轮：1 通过 + 2 驳回
        d1 = os.path.join(td, "d1.json")
        _write_decisions(d1, [
            {"action": "GEN_NEW", "name": "远程唤醒", "keywords": ["远程唤醒", "唤醒"],
             "type_code": "F", "domain": "01", "req_ids": ["REQ-F-040001"],
             "rationale": "r"},
            {"action": "GEN_NEW", "name": "关键词不足", "keywords": ["诊断"],
             "type_code": "F", "domain": "01", "req_ids": ["REQ-F-040002"],
             "rationale": "r"},
            {"action": "GEN_NEW", "name": "域外", "keywords": ["能耗", "统计"],
             "type_code": "F", "domain": "99", "req_ids": ["REQ-F-040003"],
             "rationale": "r"},
        ])
        v1 = ag.validate_and_allocate(d1, aidx, ov, wl)
        _ok("第1轮 1 通过 2 驳回",
            len(v1["valid"]) == 1 and len(v1["errors"]) == 2, str(v1["errors"]))
        r1 = ag.apply_decisions(v1, merged, ov, log)
        _ok("第1轮 overlay 新增 A-F-01-003（模板 max 002+1）",
            r1["overlay_added"] == 1
            and list(_read_overlay(ov)["anchors"]) == ["A-F-01-003"],
            str(list(_read_overlay(ov)["anchors"])))

        # 第 2 轮：修正 1 条 + 1 条未修正（残余）
        d2 = os.path.join(td, "d2.json")
        _write_decisions(d2, [
            {"action": "GEN_NEW", "name": "远程诊断会话",
             "keywords": ["远程诊断", "诊断会话"], "type_code": "F", "domain": "01",
             "req_ids": ["REQ-F-040002"], "rationale": "r"},
            {"action": "GEN_NEW", "name": "仍不合格", "keywords": ["能耗"],
             "type_code": "F", "domain": "99", "req_ids": ["REQ-F-040003"],
             "rationale": "r"},
        ])
        v2 = ag.validate_and_allocate(d2, aidx, ov, wl)
        _ok("第2轮 overlay∪模板续号 → A-F-01-004",
            len(v2["valid"]) == 1 and v2["valid"][0]["anchor_id"] == "A-F-01-004",
            str(v2["valid"]))
        _ok("第2轮 残余 1 条仍驳回（keywords<2）",
            len(v2["errors"]) == 1 and "keywords < 2" in v2["errors"][0]["error"],
            str(v2["errors"]))
        ag.apply_decisions(v2, merged, ov, log)

        # 终态对账
        _meta, out_entries = source_loop.load_merged_entries(merged)
        by = {e["req_id"]: e for e in out_entries}
        _ok("第1轮通过条目已锚定", by["REQ-F-040001"]["anchor_id"] == "A-F-01-003")
        _ok("第2轮修正条目已锚定", by["REQ-F-040002"]["anchor_id"] == "A-F-01-004")
        _ok("两轮残余条目保持 UNMATCHED 且无 AUTO-ANCHOR 标（归 UNKNOWN 人工）",
            by["REQ-F-040003"]["anchor_id"] == "UNMATCHED"
            and "[AUTO-ANCHOR]" not in (by["REQ-F-040003"].get("tags") or []),
            by["REQ-F-040003"]["anchor_id"])
        _ok("残余条目未产生任何 overlay 锚点",
            set(_read_overlay(ov)["anchors"]) == {"A-F-01-003", "A-F-01-004"},
            str(set(_read_overlay(ov)["anchors"])))
        _ok("审计日志两轮留痕（2 行）", len(_read_log_lines(log)) == 2,
            str(len(_read_log_lines(log))))


# ──────────────────────────────────────────────────────────────────────────
# 入口
# ──────────────────────────────────────────────────────────────────────────

def main():
    test_prep_clusters_basic()
    test_prep_clusters_partition()
    test_prep_clusters_min_cluster()
    test_prep_clusters_judge_merge()
    test_prep_clusters_no_judge_fallback()
    test_prep_clusters_params_in_text()
    test_validate_normal_path()
    test_validate_rejections()
    test_validate_sim_threshold_param()
    test_validate_overlay_merge()
    test_validate_zero_self_invented_id()
    test_validate_batch_no_collision()
    test_allocate_id()
    test_apply_basic()
    test_apply_rejected_not_persisted()
    test_apply_overlay_append_only()
    test_two_round_reject_fallback()
    print(f"\n== 结果: {_PASS} PASS / {_FAIL} FAIL ==")
    return 1 if _FAIL else 0


if __name__ == "__main__":
    sys.exit(main())
