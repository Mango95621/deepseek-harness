#!/usr/bin/env python3
"""Unit tests for build_fix_context.py"""

import sys
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_fix_context import build_fix_context, derive_confidence


class TestBuildFixContext(unittest.TestCase):

    def test_compile_error_basic(self):
        fr = {
            "failure_type": "compile_error",
            "error_signature": "undefined reference to 'foo'",
            "candidate_modules": ["MOD-001"],
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["error_type"], "compile_error")
        self.assertEqual(ctx["confidence"], "high")
        self.assertIn("undefined reference", ctx["fix_hint"])

    def test_reset_detected_high_diagnosis(self):
        fr = {
            "failure_type": "reset_detected",
            "candidate_modules": ["MOD-002"],
            "extra_context": {
                "stage": "G1_boot",
                "reset_evidence": {"reconnect_count": 3, "usb_reenum_count": 2},
                "diagnosis": {
                    "risky_patterns": [
                        {"confidence": "HIGH", "file": "x.c", "line": 12},
                    ],
                },
            },
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["confidence"], "high")
        self.assertIn("G1_boot", ctx["fix_hint"])

    def test_reset_detected_no_risky_low(self):
        fr = {
            "failure_type": "reset_detected",
            "candidate_modules": ["MOD-002"],
            "extra_context": {
                "stage": "G2_runtime",
                "reset_evidence": {"reconnect_count": 1, "usb_reenum_count": 0},
                "diagnosis": {"risky_patterns": []},
            },
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["confidence"], "low")

    def test_g1_missing_single_candidate(self):
        fr = {
            "failure_type": "g1_missing",
            "candidate_modules": ["MOD-003"],
            "vp_ids": ["VP-MOD-003-01"],
            "extra_context": {"missing_keywords": ["led init"]},
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["confidence"], "high")
        # 验证 vp_ids → failed_vp 映射（build_fix_context 内部 alias）
        self.assertEqual(ctx["failed_vp"], ["VP-MOD-003-01"])

    def test_g1_missing_multi_candidate(self):
        fr = {
            "failure_type": "g1_missing",
            "candidate_modules": ["MOD-003", "MOD-004"],
            "vp_ids": ["VP-MOD-003-01"],
            "extra_context": {"missing_keywords": ["led init"]},
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["confidence"], "medium")
        self.assertEqual(ctx["failed_vp"], ["VP-MOD-003-01"])

    def test_g1_missing_no_vp_ids_still_valid(self):
        """不传 vp_ids 时 build_fix_context 不应抛 ValueError，且 ctx 不含 failed_vp。"""
        fr = {
            "failure_type": "g1_missing",
            "candidate_modules": ["MOD-003"],
            "extra_context": {"missing_keywords": ["led init"]},
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["error_type"], "g1_missing")
        self.assertEqual(ctx["confidence"], "high")
        self.assertNotIn("failed_vp", ctx)

    def test_confidence_hint_override(self):
        fr = {
            "failure_type": "compile_error",
            "error_signature": "x",
            "candidate_modules": ["MOD-001"],
            "confidence_hint": "low",
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["confidence"], "low")

    def test_unknown_failure_type_raises(self):
        fr = {"failure_type": "weird_unknown"}
        with self.assertRaises(ValueError):
            build_fix_context(fr)

    def test_missing_required_field_raises(self):
        fr = {"failure_type": "compile_error"}
        with self.assertRaises(ValueError):
            build_fix_context(fr)

    def test_static_contract_missed_marker(self):
        fr = {
            "failure_type": "static_contract_missed",
            "candidate_modules": ["MOD-001"],
            "extra_context": {
                "contract_id": "C0-2",
                "deviation": "module not registered",
                "location": "app_main.c:42",
            },
        }
        ctx = build_fix_context(fr)
        self.assertEqual(ctx["source"], "do_stage_missed")


if __name__ == "__main__":
    unittest.main()
