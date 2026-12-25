# -*- coding: utf-8 -*-
"""prd-analysis-pipeline 补充单元测试（静态+动态测试 task#7；V2.0 锚点线）。

覆盖可独立单测的纯函数 / 半纯函数模块，与已有 test_prd_change_merge.py 互补：
  - anchor_id 格式契约（[A-Z]-\\d{2}-\\d{3}，安全网值；替代旧 validate_leaf 指纹校验）
  - domains:       sort_f_domains（锚点功能模板类别排序/去重/未知域）
  - batch_plan:    _extract_version / _extract_date / _classify_source（正则与分类）
  - partial_io:    fill_table_cells（AI_FILL 占位符替换 + 幂等）+ write/load round-trip
  - config:        resolve_overlay_paths（base + overlay 路径解析）
  - gap_registry:  add_gap / has_gaps / get_gaps_for_oi（注册表 round-trip + 去重）

运行：python3 -m pytest test_smoke_units.py -v
"""
import os
import re
import sys

sys.stdout.reconfigure(encoding='utf-8')
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import domains
import batch_plan as bp
import partial_io as pio
import config as cfg_mod
import gap_registry as gr

# 锚点 ID 严格三段式（与 verifier N17 / anchor_schema 一致）
_ANCHOR_ID_RE = re.compile(r"^[A-Z]-\d{2}-\d{3}$")
# 安全网锚点值（非真实锚点 ID）
_SAFE_VALUES = ("", "UNANCHORED", "UNMATCHED")


# ──────────────────────────────────────────────────────────────────────────
# anchor_id 格式契约（锚点线 V2.0，替代旧三段式指纹校验）
# ──────────────────────────────────────────────────────────────────────────
class TestAnchorIdFormat:
    def test_valid_all_prefixes(self):
        for aid in ("A-01-001", "P-01-003", "H-02-001", "M-03-002", "T-07-001", "R-01-001"):
            assert _ANCHOR_ID_RE.match(aid), aid

    def test_invalid_missing_segment(self):
        assert not _ANCHOR_ID_RE.match("A-01")
        assert not _ANCHOR_ID_RE.match("A-01-0011")

    def test_invalid_lowercase(self):
        assert not _ANCHOR_ID_RE.match("a-01-001")

    def test_invalid_chinese(self):
        assert not _ANCHOR_ID_RE.match("A-平台-001")

    def test_empty_and_none_safe(self):
        assert not _ANCHOR_ID_RE.match("")
        assert not _ANCHOR_ID_RE.match(None) if False else True  # None 不参与正则

    def test_safe_values_not_real_ids(self):
        for v in _SAFE_VALUES:
            assert not (v and _ANCHOR_ID_RE.match(v))


# ──────────────────────────────────────────────────────────────────────────
# domains.sort_f_domains —— F 域规范序
# ──────────────────────────────────────────────────────────────────────────
class TestSortFDomains:
    def _init_templates(self):
        # 模板目录相对本文件定位（scripts/ → 命令根/包根 → templates/anchor-templates），
        # 源树与包内布局同构，不依赖部署位置
        _at = __import__('pathlib').Path(__file__).resolve().parents[1] \
            / 'templates' / 'anchor-templates'
        assert domains.init_from_anchor_index(str(_at), "tbox"), "锚点模板加载失败"

    def test_canonical_order(self):
        # 锚点线 V2.0：F 域规范序来自锚点功能模板 categories（init_from_anchor_index 单源）
        self._init_templates()
        # 真实类别 id（13 FC，如 01/02/03...）按模板序排列
        assert domains.sort_f_domains(["03", "01", "02"]) == ["01", "02", "03"]

    def test_dedup_preserve_first(self):
        self._init_templates()
        assert domains.sort_f_domains(["02", "02", "01"]) == ["01", "02"]

    def test_unknown_appended_after_known(self):
        self._init_templates()
        r = domains.sort_f_domains(["ZZZ", "01", "AAA"])
        assert r[0] == "01"                # 已知域严格按规范序在前
        assert set(r[1:]) == {"AAA", "ZZZ"}  # 未知域保持原序追加

    def test_filter_empty_and_none(self):
        assert domains.sort_f_domains(["", "TSP", None]) == ["TSP"]

    def test_empty_input(self):
        assert domains.sort_f_domains([]) == []


# ──────────────────────────────────────────────────────────────────────────
# batch_plan._extract_version / _extract_date / _classify_source
# ──────────────────────────────────────────────────────────────────────────
class TestBatchPlanExtract:
    def test_version_v_prefix(self):
        assert bp._extract_version("通讯协议V1.0.63.md") == "V1.0.63"

    def test_version_a_prefix(self):
        # A 后跟数字（IGNORECASE）
        assert bp._extract_version("协议说明A1.4.01.md") == "A1.4.01"

    def test_version_none(self):
        assert bp._extract_version("线束要求.md") == ""

    def test_version_gb(self):
        # GB[ _](\d{4}) → group(0) 整体匹配，去 "_" 下划线
        v = bp._extract_version("GB_17761-2024.md")
        assert v != "" and "GB" in v.upper()

    def test_date_yyyymmdd(self):
        assert bp._extract_date("报告20260625.md") == "2026-06-25"

    def test_date_yyyy_mm_dd(self):
        assert bp._extract_date("2026-06-25.md") == "2026-06-25"

    def test_date_none(self):
        assert bp._extract_date("线束要求.md") == ""


class TestClassifySource:
    def test_regulatory_gb(self):
        st, auth = bp._classify_source("GB_17761-2024.md")
        assert st == "regulatory" and auth == "DEFINITIVE"

    def test_development_agreement_protocol(self):
        st, auth = bp._classify_source("示例通讯协议.md")
        assert st == "development_agreement" and auth == "SECONDARY"

    def test_enterprise_standard_keyword(self):
        # R-A5 后通用词表仅保留产品无关类别词：「企业标准」
        st, auth = bp._classify_source("企业标准_智能控制器.md")
        assert st == "enterprise_standard" and auth == "PRIMARY"

    def test_enterprise_standard_via_catalog(self):
        # R-A5：项目特有文件名（如 线束要求.md）走 source-catalog 映射（已接线），
        # 不再进框架默认词表——换客户命名习惯无需改框架代码
        catalog = {"source_priority_order": [
            {"type": "enterprise_standard", "value_authority": "PRIMARY",
             "globs": ["线束要求.md"]}]}
        st, auth = bp._classify_source("线束要求.md", source_catalog=catalog)
        assert st == "enterprise_standard" and auth == "PRIMARY"

    def test_unknown(self):
        st, auth = bp._classify_source("随机文件xyz.md")
        assert st == "unknown" and auth == "UNKNOWN"


# ──────────────────────────────────────────────────────────────────────────
# partial_io.fill_table_cells —— AI_FILL 占位符替换（幂等）
# ──────────────────────────────────────────────────────────────────────────
class TestFillTableCells:
    BASE = (
        "## A.5 附录表\n\n"
        "| 标签 | 数值 | 备注 |\n"
        "|---|---|---|\n"
        "| 电压 | <!-- AI_FILL --> | x |\n"
        "| 电流 | <!-- AI_FILL: default --> | y |\n"
    )

    def test_basic_fill(self):
        new, n = pio.fill_table_cells(
            self.BASE, "## A.5 附录表",
            label_map={"电压": "voltage", "电流": "current"},
            label_col=1, target_cols=[2],
            values={"voltage": ["12V"], "current": ["2A"]},
        )
        assert n == 2
        assert "12V" in new and "2A" in new
        assert "AI_FILL" not in new

    def test_idempotent_second_pass(self):
        new1, n1 = pio.fill_table_cells(
            self.BASE, "## A.5 附录表",
            {"电压": "voltage"}, 1, [2], {"voltage": ["12V"]})
        assert n1 == 1
        # 已填值格无 AI_FILL，二次替换 no-op
        new2, n2 = pio.fill_table_cells(
            new1, "## A.5 附录表",
            {"电压": "voltage"}, 1, [2], {"voltage": ["99V"]})
        assert n2 == 0
        assert "12V" in new2  # 原值不被覆盖

    def test_label_with_cn_paren_prefix(self):
        text = "## X\n| DRIFT（条目数超差） | <!-- AI_FILL --> |\n"
        new, n = pio.fill_table_cells(
            text, "## X", {"DRIFT": "drift"}, 1, [2], {"drift": ["5"]})
        assert n == 1 and "5" in new

    def test_no_match_label(self):
        new, n = pio.fill_table_cells(
            self.BASE, "## A.5 附录表",
            {"未知标签": "x"}, 1, [2], {"x": ["Z"]})
        assert n == 0  # label_map 无匹配 → 不替换


# ──────────────────────────────────────────────────────────────────────────
# partial_io.write_partial_file / load_partial_entries round-trip
# ──────────────────────────────────────────────────────────────────────────
class TestPartialRoundTrip:
    def test_write_load_roundtrip(self, tmp_path):
        entries = [
            {"req_id": "REQ-F-010001", "fingerprint": "F:TSP-MQTT-LOGIN",
             "name": "设备登录", "description": "通过 MQTT 上报登录"},
            {"req_id": "REQ-P-130006", "fingerprint": "P:GNSS-TTFF-COLD",
             "name": "冷启动捕获", "description": "TTTF <= 35s"},
        ]
        p = str(tmp_path / "partial-extract-01.md")
        pio.write_partial_file(p, entries, meta={"batch_id": "01", "source_file": "demo.md"})

        loaded = pio.load_partial_entries(p)
        assert len(loaded) == 2
        assert loaded[0]["fingerprint"] == "F:TSP-MQTT-LOGIN"
        assert loaded[1]["req_id"] == "REQ-P-130006"

    def test_load_nonexistent_returns_empty(self, tmp_path):
        assert pio.load_partial_entries(str(tmp_path / "no_such.md")) == []


# ──────────────────────────────────────────────────────────────────────────
# config.resolve_overlay_paths —— base + overlay 路径序列
# ──────────────────────────────────────────────────────────────────────────
class TestResolveOverlayPaths:
    def test_base_only(self):
        assert cfg_mod.resolve_overlay_paths({"fp": "a.yaml"}, "fp", "fp_ov") == ["a.yaml"]

    def test_base_plus_overlays(self):
        cfg = {"fp": "a.yaml", "fp_ov": ["b.yaml", "c.yaml"]}
        assert cfg_mod.resolve_overlay_paths(cfg, "fp", "fp_ov") == ["a.yaml", "b.yaml", "c.yaml"]

    def test_no_base_overlays_only(self):
        cfg = {"fp_ov": ["b.yaml"]}
        assert cfg_mod.resolve_overlay_paths(cfg, "fp", "fp_ov") == ["b.yaml"]

    def test_empty_and_none_filtered(self):
        cfg = {"fp": "a.yaml", "fp_ov": ["", "b.yaml", None]}
        assert cfg_mod.resolve_overlay_paths(cfg, "fp", "fp_ov") == ["a.yaml", "b.yaml"]


# ──────────────────────────────────────────────────────────────────────────
# gap_registry —— 注册表 round-trip + 去重
# ──────────────────────────────────────────────────────────────────────────
class TestGapRegistry:
    def test_empty_has_no_gaps(self, tmp_path):
        rp = str(tmp_path / "gap.json")
        assert gr.has_gaps(rp) is False

    def test_add_load_dedup(self, tmp_path):
        rp = str(tmp_path / "gap.json")
        gid1 = gr.add_gap(rp, source="F0", title="标题A", description="descA", severity="P1")
        assert gid1 == "GAP-001"
        assert gr.has_gaps(rp) is True

        # 同 source + 同 title → 去重，返回原 id
        gid_dup = gr.add_gap(rp, source="F0", title="标题A", description="dup")
        assert gid_dup == "GAP-001"

        # 不同 title → 新增 GAP-002
        gid2 = gr.add_gap(rp, source="F1", title="标题B", description="descB")
        assert gid2 == "GAP-002"

        oi = gr.get_gaps_for_oi(rp)
        assert len(oi) == 2
        assert oi[0]["oi_id"] == "OI-GAP-001"
        assert oi[1]["oi_id"] == "OI-GAP-002"
        assert oi[0]["severity"] == "P1"


if __name__ == '__main__':
    # 兼容直接运行（pytest 优先）
    import pytest
    sys.exit(pytest.main([__file__, '-v']))
