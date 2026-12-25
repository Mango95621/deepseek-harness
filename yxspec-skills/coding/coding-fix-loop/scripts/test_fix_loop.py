#!/usr/bin/env python3
"""Unit tests for fix_loop.py — 重点测 build_spawn_params 和 process_round_results 的决策逻辑"""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch, MagicMock

sys.path.insert(0, str(Path(__file__).resolve().parent))


class TestBuildSpawnParams(unittest.TestCase):

    def test_compile_error_single_module(self):
        # mock pipeline_state.classify_fix
        with patch("fix_loop.classify_fix") as mock_cf:
            mock_cf.return_value = {"confidence": "high"}
            from fix_loop import build_spawn_params
            fr = [{
                "failure_type": "compile_error",
                "error_signature": "x.c:10:5: error: undefined",
                "candidate_modules": ["MOD-001"],
                "evidence_files": ["build_result.json"],
            }]
            result = build_spawn_params(fr, "build_fix", round_num=1)
            self.assertEqual(len(result), 1)
            self.assertEqual(result[0]["module_id"], "MOD-001")
            self.assertEqual(result[0]["prompt_params"]["max_tasks"], 1)
            self.assertEqual(result[0]["prompt_params"]["baseline_action"], "evolve")

    def test_reset_detected_no_classify_call(self):
        # reset_detected 不应调 classify_fix
        with patch("fix_loop.classify_fix") as mock_cf:
            from fix_loop import build_spawn_params
            fr = [{
                "failure_type": "reset_detected",
                "candidate_modules": ["MOD-002"],
                "evidence_files": ["s1_stability.json"],
                "extra_context": {
                    "stage": "G1_boot",
                    "reset_evidence": {"reconnect_count": 1, "usb_reenum_count": 0},
                    "diagnosis": {"risky_patterns": [{"confidence": "HIGH"}]},
                },
            }]
            result = build_spawn_params(fr, "verify_fix", round_num=1)
            self.assertEqual(len(result), 1)
            mock_cf.assert_not_called()


class TestProcessRoundResults(unittest.TestCase):

    def _setup_tmp_dir(self):
        return tempfile.mkdtemp()

    def test_all_passed(self):
        with patch("fix_loop.mark_fix_round") as mock_mfr:
            mock_mfr.return_value = {"verify_stuck": False}
            from fix_loop import process_round_results
            wr = [{"module_id": "MOD-001", "self_check": "passed", "result_file": "x.md"}]
            fr = [{"failure_type": "compile_error", "candidate_modules": ["MOD-001"], "error_signature": "x"}]
            tmp = self._setup_tmp_dir()
            result = process_round_results(wr, fr, round_num=1,
                                            index_file="i", result_dir=tmp, mode="build_fix")
            self.assertEqual(result["next_action"], "all_passed")
            self.assertIn("MOD-001", result["passed_modules"])

    def test_stuck_halts(self):
        with patch("fix_loop.mark_fix_round") as mock_mfr:
            mock_mfr.return_value = {"verify_stuck": True}
            from fix_loop import process_round_results
            wr = [{"module_id": "MOD-001", "self_check": "failed", "result_file": "x.md"}]
            fr = [{"failure_type": "compile_error", "candidate_modules": ["MOD-001"], "error_signature": "x"}]
            tmp = self._setup_tmp_dir()
            result = process_round_results(wr, fr, round_num=2,
                                            index_file="i", result_dir=tmp, mode="build_fix")
            self.assertEqual(result["next_action"], "halt_stuck")
            self.assertIn("MOD-001", result["stuck_modules"])

    def test_max_rounds_halts(self):
        with patch("fix_loop.mark_fix_round") as mock_mfr:
            mock_mfr.return_value = {"verify_stuck": False}
            from fix_loop import process_round_results
            wr = [{"module_id": "MOD-001", "self_check": "failed", "result_file": "x.md"}]
            fr = [{"failure_type": "compile_error", "candidate_modules": ["MOD-001"], "error_signature": "x"}]
            tmp = self._setup_tmp_dir()
            result = process_round_results(wr, fr, round_num=3,  # build_fix max
                                            index_file="i", result_dir=tmp, mode="build_fix")
            self.assertEqual(result["next_action"], "halt_max_rounds")

    def test_same_type_consecutive_halts(self):
        # round 2 失败类型与 round 1 相同 → halt_stuck_same_type
        with patch("fix_loop.mark_fix_round") as mock_mfr:
            mock_mfr.return_value = {"verify_stuck": False}
            from fix_loop import process_round_results
            wr = [{"module_id": "MOD-001", "self_check": "failed", "result_file": "x.md"}]
            fr = [{"failure_type": "reset_detected", "candidate_modules": ["MOD-001"], "extra_context": {"stage": "G1_boot"}}]
            tmp = self._setup_tmp_dir()
            # 写 prev round (round 1) 的 errors.json，含 reset_detected category
            (Path(tmp) / "round1_errors.json").write_text(
                json.dumps([{"category": "reset_detected"}]), encoding="utf-8"
            )
            result = process_round_results(wr, fr, round_num=2,
                                            index_file="i", result_dir=tmp, mode="verify_fix")
            self.assertEqual(result["next_action"], "halt_stuck_same_type")
            self.assertIn("reset_detected", result["same_type_stuck"])


if __name__ == "__main__":
    unittest.main()
