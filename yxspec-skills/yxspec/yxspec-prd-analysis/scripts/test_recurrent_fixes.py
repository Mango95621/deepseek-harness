# -*- coding: utf-8 -*-
"""test_recurrent_fixes.py — 必复发缺陷整改（W1~W8）单元测试（2026-08-18）。

覆盖：
  W8 recall_check:   split_type_windows / check_claim（HIT/MISS/WAIVED/type 窗口/AND 语义）
  W1 pre_extract:    _is_enum_function_row / scan_sor_sections 枚举行收集
  W2 merger:         _semantic_divergence_score（同义高重叠 vs 不同功能低重叠）
  W3 merger:         _cross_type_absorption_detect（同源跨 type）
  W6 merger:         _cross_domain_dup_detect（同 type 跨域 + 豁免表）
  W5 verifier:       _check_gq15 枚举计数 / _check_gq16 词表冲突 / _check_gq17 决议引用
  W4 auto_anchor:    _auto_apply_layer_b suppress 分支（fake 树/索引文件）

运行：python3 -m pytest test_recurrent_fixes.py -v
"""
import json
import os
import sys

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import recall_check as rc
import merger
import pre_extract_gap_scan as f0
from verifier import (_check_gq15_enum_count, _check_gq16_protocol_terms,
                      _check_gq17_scope_cut_citation, _check_gq18_cross_domain_dup)


# ── W8: recall_check ─────────────────────────────────────────────────────

PRD_SAMPLE = """# 第3章：功能需求
| REQ-ID | 名称 | 描述 | 优先级 | 验收准则 | 来源 |
|---|---|---|---|---|---|
| REQ-F-010001 | MQTT长连接 | 采用 MQTT V3.1.1 | MUST | PASS | s |
| REQ-F-010002 | 数据透传 | TL_S/DIRECT_CMD 通道 | MUST | PASS | s |
# 第4章：性能需求
| REQ-P-010010 | 定位模式 | 单BD双频，支持AGPS组合 | MUST | PASS | s |
"""


class TestRecallCheck:
    def test_split_type_windows(self):
        w = rc.split_type_windows(PRD_SAMPLE)
        assert "F" in w and "P" in w
        assert "DIRECT_CMD" in w["F"]
        assert "AGPS" in w["P"] and "AGPS" not in w["F"]

    def test_claim_hit_in_type_window(self):
        w = rc.split_type_windows(PRD_SAMPLE)
        r = rc.check_claim({"id": "T1", "expect_keywords_any": ["TL_S/DIRECT_CMD"],
                            "expect_type": "F", "severity": "P1"}, w)
        assert r["status"] == "HIT"

    def test_claim_miss_when_wrong_type(self):
        """AGPS 吸收检测核心：F 窗口无 AGPS → MISS（P 窗口才有）。"""
        w = rc.split_type_windows(PRD_SAMPLE)
        r = rc.check_claim({"id": "T2", "expect_keywords_any": ["AGPS"],
                            "expect_type": "F", "severity": "P1"}, w)
        assert r["status"] == "MISS"

    def test_claim_waived(self):
        w = rc.split_type_windows(PRD_SAMPLE)
        r = rc.check_claim({"id": "T3", "expect_keywords_any": ["不存在的词"],
                            "waived": True, "waiver_reason": "out-of-scope"}, w)
        assert r["status"] == "WAIVED"

    def test_claim_all_semantics(self):
        w = rc.split_type_windows(PRD_SAMPLE)
        r = rc.check_claim({"id": "T4", "expect_keywords_all": ["MQTT", "V3.1.1"],
                            "expect_type": "F"}, w)
        assert r["status"] == "HIT"
        r2 = rc.check_claim({"id": "T5", "expect_keywords_all": ["MQTT", "不存在"],
                             "expect_type": "F"}, w)
        assert r2["status"] == "MISS"


# ── W1: enum row scan ────────────────────────────────────────────────────

class TestEnumRowScan:
    def test_is_enum_function_row(self):
        assert f0._is_enum_function_row(["服务器向车辆直接发送透传指令", "实时", "1",
                                         "TL_S/DIRECT_CMD/$KEY/$IMEI", "标配"]) is True
        assert f0._is_enum_function_row(["0x01 设防", "TAILG_CMD_GUARD_ON"]) is True
        assert f0._is_enum_function_row(["外观颜色", "黑色"]) is False
        assert f0._is_enum_function_row(["英文 only no code"]) is False

    def test_scan_collects_enum_rows(self, tmp_path):
        doc = tmp_path / "proto.md"
        doc.write_text("""# §2.5 Topic 定义
| 信息 | 方向 | 路径 |
|---|---|---|
| 透传指令 | 实时 | 1 | TL_S/DIRECT_CMD/$KEY/$IMEI | 标配 |
| 普通行 | 无码 | 无topic |
""", encoding="utf-8")
        rows = f0.scan_sor_sections(str(tmp_path))
        enums = [r for r in rows if r["type"] == "enum_row"]
        assert len(enums) == 1
        assert "透传指令" in enums[0]["title"]

    def test_enum_scan_off(self, tmp_path):
        doc = tmp_path / "proto.md"
        doc.write_text("| 指令 | 值 |\n|---|---|\n| 下发 0x0A02 | 撤防 |\n", encoding="utf-8")
        rows = f0.scan_sor_sections(str(tmp_path), enum_row_scan=False)
        assert not [r for r in rows if r["type"] == "enum_row"]

    def test_cell_enum_split(self, tmp_path):
        """T2: 报警码表 cell 内 <br> 枚举拆分（SOS/围栏盲区根治）。"""
        doc = tmp_path / "alarm.md"
        cell = "<br>".join(["0x01: SOS 报警", "0x02: 油电断开报警", "0x04: 进围栏报警（暂不需要做）",
                            "0x05: 出围栏报警（暂不需要做）", "0x23: 侧翻报警"])
        doc.write_text(f"# §3.3 报警\n| 报警状态 | 1 | uchar |\n|---|---|---|\n| 状态 | {cell} |\n",
                       encoding="utf-8")
        rows = f0.scan_sor_sections(str(tmp_path))
        titles = [r["title"] for r in rows if r["type"] == "enum_row"]
        assert any("SOS" in t for t in titles)
        assert any("围栏" in t for t in titles)

    def test_mapping_file_excluded(self, tmp_path):
        """T6: mapping 类文件枚举行默认排除（噪声治理）。"""
        (tmp_path / "ble_to_mqtt_mapping.md").write_text(
            "| 码 | 映射 |\n|---|---|\n| 0x0A02 | TAILG_CMD_GUARD_ON |\n", encoding="utf-8")
        rows = f0.scan_sor_sections(str(tmp_path))
        assert not [r for r in rows if r["type"] == "enum_row"]


# ── W2: semantic divergence ──────────────────────────────────────────────

class TestSemanticDivergence:
    def test_same_semantic_high_overlap(self):
        """同功能折叠：双方同含 0x30F2 硬 token → 高重叠不报（W2-R1 真实误报修正）。"""
        tg = [{"description": "ECU通过BLE查询4G设备UTC时间（0x30F2），回复4字节时间戳"},
              {"description": "0x30F2 时间获取指令，4G设备回复大端UTC时间戳含时区偏移"}]
        assert merger._semantic_divergence_score(tg) >= 0.30

    def test_divergent_semantics_low_overlap(self):
        """N_BMS 模式：单包 topic vs 多包 topic——硬 token 不同 → 低重叠报发散。"""
        tg = [{"description": "通过TL_A/BMS_TLVINFO上报单包BMS信息TLV，SOC变化立即上报骑行300秒周期"},
              {"description": "通过 N_BMS_TLVINFO 支持多包电池数据并行上报，1-3组电池，CAN与一线通组合"}]
        score = merger._semantic_divergence_score(tg)
        assert score is not None and score < 0.30

    def test_no_hard_tokens_returns_none(self):
        """无硬 token 不判定（宁漏报不误报）。"""
        tg = [{"description": "设备支持系统故障自检功能"},
              {"description": "整机开机自检并上报异常状态"}]
        assert merger._semantic_divergence_score(tg) is None

    def test_short_desc_returns_none(self):
        assert merger._semantic_divergence_score([{"description": ""}, {"description": "x"}]) is None


# ── W3: cross type absorption ────────────────────────────────────────────

class TestCrossTypeAbsorption:
    def test_same_source_multi_type(self):
        src = "定位方式：单BD双频支持AGPS、LBS组合定位（规格书§3 原文引用足够长以过滤短文本）"
        entries = [
            {"fingerprint": "P:GNSS-MODE-COMBO", "_type_code": "P", "title": "定位模式",
             "source_text": src, "temp_id": "P1"},
            {"fingerprint": "F:GNSS-AGPS-ASSIST", "_type_code": "F", "title": "AGPS辅助定位",
             "source_text": src, "temp_id": "F1"},
        ]
        findings = merger._cross_type_absorption_detect(entries)
        assert len(findings) == 1
        assert set(findings[0]["type_codes"]) == {"F", "P"}

    def test_single_type_no_finding(self):
        entries = [{"fingerprint": "F:GNSS-AGPS-ASSIST", "_type_code": "F",
                    "title": "AGPS", "source_text": "唯一来源文本" * 5, "temp_id": "F1"}]
        assert merger._cross_type_absorption_detect(entries) == []


# ── W6: cross domain dup ─────────────────────────────────────────────────

class TestCrossDomainDup:
    def test_similar_title_cross_domain(self):
        entries = [
            {"fingerprint": "F:TSP-PROTO-PARAMSET", "_type_code": "F", "_domain": "TSP",
             "title": "平台参数远程读写", "temp_id": "T1"},
            {"fingerprint": "F:DATA-PARAM-RW", "_type_code": "F", "_domain": "DATA",
             "title": "平台参数远程读写", "temp_id": "T2"},
        ]
        findings = merger._cross_domain_dup_detect(entries)
        assert len(findings) == 1
        assert findings[0]["similarity"] >= 0.99

    def test_different_titles_no_finding(self):
        entries = [
            {"fingerprint": "F:TSP-A", "_type_code": "F", "_domain": "TSP",
             "title": "远程上电", "temp_id": "T1"},
            {"fingerprint": "F:DATA-B", "_type_code": "F", "_domain": "DATA",
             "title": "历史数据离线补传", "temp_id": "T2"},
        ]
        assert merger._cross_domain_dup_detect(entries) == []

    def test_exempted_pair_skipped(self):
        entries = [
            {"fingerprint": "F:TSP-A", "_type_code": "F", "_domain": "TSP",
             "title": "平台参数远程读写", "temp_id": "T1"},
            {"fingerprint": "F:DATA-B", "_type_code": "F", "_domain": "DATA",
             "title": "平台参数远程读写", "temp_id": "T2"},
        ]
        exem = [["平台参数远程读写", "平台参数远程读写"]]
        assert merger._cross_domain_dup_detect(entries, exemptions=exem) == []


# ── W5: GQ-15/16/17 ──────────────────────────────────────────────────────

GQ15_BAD = ("| REQ-F-020010 | BLE控车指令集 | 指令码0x01~0x0A：设防撤防电门座桶寻车静音 | MUST "
            "| 支持0x00~0x0A共11个指令码 | s |")
GQ15_OK = ("| REQ-F-020010 | BLE控车指令集 | 指令码 0x01 0x02 0x03 0x04 0x05 0x06 0x07 0x08 0x09 0x0A 共十个 | MUST "
           "| 支持共10个指令码 | s |")


class TestGq15EnumCount:
    def test_range_expansion_mismatch(self):
        assert len(_check_gq15_enum_count(GQ15_BAD)) == 1  # 0x01~0x0A=10 vs 声明11

    def test_consistent_count_passes(self):
        assert _check_gq15_enum_count(GQ15_OK) == []

    def test_non_enum_row_ignored(self):
        line = "| REQ-F-010001 | 组合限制 | 最多5个指令组合 | MUST | 5个 | s |"
        assert _check_gq15_enum_count(line) == []


class TestGq16ProtocolTerms:
    def test_mqtt_mqtts_conflict(self):
        text = ("| REQ-F-010001 | MQTT长连接 | MQTT V3.1.1 普通TCP | MUST | P | s |\n"
                "| REQ-F-010015 | 4G初始化 | 默认 MQTTS | MUST | P | s |\n## A.1\n")
        cfg = {"quality_gates": {}}
        findings = _check_gq16_protocol_terms(text, cfg)
        assert any("MQTT" in f for f in findings)

    def test_single_term_no_conflict(self):
        text = "| REQ-F-010001 | MQTT长连接 | MQTT V3.1.1 | MUST | P | s |\n## A.1\n"
        assert _check_gq16_protocol_terms(text, {"quality_gates": {}}) == []


class TestGq17ScopeCut:
    def test_cut_without_citation_fails(self):
        line = "| REQ-F-070010 | 电子围栏 | 围栏进/出报警本版暂不实现 | MUST | P | s |"
        assert len(_check_gq17_scope_cut_citation(line)) == 1

    def test_cut_with_clq_passes(self):
        line = "| REQ-F-010014 | 胎压 | 本版不实现胎压（CLQ-0065） | MUST | P | s |"
        assert _check_gq17_scope_cut_citation(line) == []

    def test_normal_row_passes(self):
        line = "| REQ-F-010001 | MQTT长连接 | MQTT V3.1.1 | MUST | P | s |"
        assert _check_gq17_scope_cut_citation(line) == []


class TestGq18CrossDomainDup:
    def test_render_layer_dup_detected(self):
        t = ("| REQ-F-010007 | 平台参数远程读写 | x | MUST | P | s |\n"
             "| REQ-F-090005 | 平台参数远程读写 | x | MUST | P | s |\n"
             "| REQ-F-010008 | 完全不同名称 | x | MUST | P | s |\n")
        r = _check_gq18_cross_domain_dup(t)
        assert len(r) == 1 and "REQ-F-010007" in r[0]

    def test_same_domain_not_flagged(self):
        t = ("| REQ-F-010007 | 远程重启 | x | MUST | P | s |\n"
             "| REQ-F-010008 | 远程重启 | x | MUST | P | s |\n")
        assert _check_gq18_cross_domain_dup(t) == []

    def test_cross_type_not_flagged(self):
        t = ("| REQ-F-010007 | 宽电压输入 | x | MUST | P | s |\n"
             "| REQ-P-020005 | 宽电压输入 | x | MUST | P | s |\n")
        assert _check_gq18_cross_domain_dup(t) == []


# ── W4: auto apply suppress ──────────────────────────────────────────────

class TestW4SuppressSuspect:
    def _fake_env(self, tmp_path):
        """最小 fake 树 + fp_index，绕开 _auto_apply_layer_b 的文件依赖。"""
        tree = tmp_path / "tree.yaml"
        tree.write_text("功能需求:\n  type_code: F\n  测试域:\n    code: TST\n    fc: 99\n"
                        "    description: 测试域\n", encoding="utf-8")
        idx = tmp_path / "fp_index.json"
        idx.write_text(json.dumps({"total_fingerprints": 1, "entries": {}}), encoding="utf-8")
        return str(tree), str(idx)

    def test_domain_suspect_suppressed(self, tmp_path, monkeypatch):
        tree, idx = self._fake_env(tmp_path)
        # 跳过实际写树：_apply_leaf_to_template 不应被调用
        calls = []
        monkeypatch.setattr("auto_anchor._apply_leaf_to_template",
                            lambda **kw: calls.append(kw) or (_ for _ in ()).throw(AssertionError("不应落库")))
        import auto_anchor
        item = {"title": "天气信息查询 weather query", "description": "开放接口认证按经纬度查询天气",
                "suggested_domain": "F:RADIOCERT", "req_id": "TMP-1",
                "domain_source": "heuristic", "source_text": "weather info getByGaoDe"}
        classified = [dict(item)]
        result = auto_anchor._auto_apply_layer_b(
            [classified[0]], tree, idx, classified, suppress_suspect=True)
        assert result["suppressed_suspect"] == 1
        assert result["applied"] == 0
        assert classified[0]["classification"] == "suppressed_suspect"
        assert calls == []

    def test_suppress_off_falls_back(self, tmp_path, monkeypatch):
        tree, idx = self._fake_env(tmp_path)
        import auto_anchor
        applied_fake = {"applied_calls": []}

        def fake_apply(**kw):
            applied_fake["applied_calls"].append(kw)
        monkeypatch.setattr("auto_anchor._apply_leaf_to_template", fake_apply)
        # fake fp_index 无 DATA 域关键词，语义一致性检查会误判 domain_suspect → mock 为一致
        monkeypatch.setattr("auto_anchor._domain_semantic_consistent",
                            lambda *a, **kw: True)
        # keyword_broad=False / domain_source=llm → 不触发 suppress
        item = {"title": "TLV 多包上报 NBMULTI", "description": "N_BMS_TLVINFO 1-3组电池并行上报 battery",
                "suggested_domain": "F:DATA", "req_id": "TMP-2",
                "domain_source": "llm", "source_text": "N_BMS_TLVINFO"}
        classified = [dict(item)]
        result = auto_anchor._auto_apply_layer_b(
            [classified[0]], tree, idx, classified, suppress_suspect=True)
        assert result["suppressed_suspect"] == 0
        assert result["applied"] == 1
        assert len(applied_fake["applied_calls"]) == 1
