#!/usr/bin/env python3
"""build_def_context 上游值透传 + fallback 单元测试。

覆盖：
  - compute_severity_from_tags(): feature tags fallback
  - test_priority_rank(): P0 > P1 > P2 > P3（4 档，对齐 sqt-strategy §0.12.1）
  - VALID_TEST_PRIORITIES / VALID_SCOPE_TAGS

运行：python3 -m pytest tests/test_priority_severity.py -q
"""
import os
import sys
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(_HERE))  # scripts/
import build_def_context as BDC  # noqa: E402


class TestPriorityRank(unittest.TestCase):
    def test_rank_ordering(self):
        self.assertGreater(BDC.test_priority_rank("P0"), BDC.test_priority_rank("P1"))
        self.assertGreater(BDC.test_priority_rank("P1"), BDC.test_priority_rank("P2"))
        self.assertGreater(BDC.test_priority_rank("P2"), BDC.test_priority_rank("P3"))
        self.assertEqual(BDC.test_priority_rank(""), 0)


class TestComputeSeverityFromTags(unittest.TestCase):
    def test_p0_smoke(self):
        scope, prio = BDC.compute_severity_from_tags({"P0", "smoke"})
        self.assertEqual(scope, "smoke")
        self.assertEqual(prio, "P0")

    def test_p1_regression(self):
        scope, prio = BDC.compute_severity_from_tags({"P1", "regression"})
        self.assertEqual(scope, "regression")
        self.assertEqual(prio, "P1")

    def test_p3_tag(self):
        scope, prio = BDC.compute_severity_from_tags({"P3", "full"})
        self.assertEqual(scope, "full")
        self.assertEqual(prio, "P3")

    def test_no_tags_defaults(self):
        scope, prio = BDC.compute_severity_from_tags(set())
        self.assertEqual(scope, "full")
        self.assertEqual(prio, "P3")

    def test_smoke_beats_regression(self):
        scope, _ = BDC.compute_severity_from_tags({"smoke", "regression", "P1"})
        self.assertEqual(scope, "smoke")


class TestConstants(unittest.TestCase):
    def test_valid_values(self):
        self.assertEqual(BDC.VALID_TEST_PRIORITIES, {"P0", "P1", "P2", "P3"})
        self.assertEqual(BDC.VALID_SCOPE_TAGS, {"smoke", "regression", "full"})
        # 缺陷自身字段独立于 tc_priority（两套 P 体系禁止混用）
        self.assertEqual(BDC.VALID_DEFECT_SEVERITIES, {"Critical", "Major", "Minor", "Trivial"})


class TestDeriveDefectFields(unittest.TestCase):
    """字段分离：tc_priority(P0~P3) → severity(§0.21) → def_priority(§0.12.2) 单向推导。"""

    def test_p0_derives_major_p2high(self):
        sev, pri = BDC.derive_defect_fields("P0")
        self.assertEqual(sev, "Major")
        self.assertEqual(pri, "P2-High")

    def test_p3_derives_trivial_p4low(self):
        sev, pri = BDC.derive_defect_fields("P3")
        self.assertEqual(sev, "Trivial")
        self.assertEqual(pri, "P4-Low")

    def test_known_fail_downgrades(self):
        sev, pri = BDC.derive_defect_fields("P0", {"known-fail"})
        self.assertEqual(sev, "Trivial")
        self.assertEqual(pri, "P4-Low")

    def test_empty_defaults_minor(self):
        sev, pri = BDC.derive_defect_fields("")
        self.assertEqual(sev, "Minor")

    def test_defect_priority_rank_ordering(self):
        self.assertGreater(BDC.defect_priority_rank("P1-Immediate"), BDC.defect_priority_rank("P2-High"))
        self.assertGreater(BDC.defect_priority_rank("P2-High"), BDC.defect_priority_rank("P4-Low"))
        # defect_priority 排序权重与 tc_priority 体系无关（独立 P 体系）
        self.assertEqual(BDC.defect_priority_rank("P0"), 0)  # P0 是 tc_priority 值，不应被 defect 排序识别

    def test_defect_severity_rank_ordering(self):
        self.assertGreater(BDC.defect_severity_rank("Critical"), BDC.defect_severity_rank("Major"))
        self.assertGreater(BDC.defect_severity_rank("Minor"), BDC.defect_severity_rank("Trivial"))


if __name__ == "__main__":
    unittest.main()
