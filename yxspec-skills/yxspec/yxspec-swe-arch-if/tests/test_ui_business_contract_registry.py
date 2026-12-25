#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""IF-03 registry/UI 业务契约联动测试（stdlib unittest，tempfile 隔离）。

覆盖：有效契约、删除反馈端、改载荷单位/摘要漂移、悬空接口引用、
无 UI 项目、designed_new 尚无头文件、public API 计数不得混入内部消息。
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SKILL_ROOT = Path(__file__).resolve().parents[1]


def _find_workspace() -> Path | None:
    env = os.environ.get("YXSPEC_WORKSPACE")
    if env and (Path(env) / "project/specs/sw-arch").is_dir():
        return Path(env).resolve()
    for parent in Path(__file__).resolve().parents:
        if ((parent / "project/specs/sw-arch").is_dir()
                and (parent / "project/source/mpu/app").is_dir()):
            return parent
    return None


WORKSPACE = _find_workspace()
SCAN = SKILL_ROOT / "scripts" / "scan_arch.py"
VALIDATOR = SKILL_ROOT / "scripts" / "registry-five-source.py"
CONTRACT = ((WORKSPACE / "project/specs/sw-arch/sw-if"
             / "sw-ui-business-contract-<spec_id>.json")
            if WORKSPACE else None)
SPEC_ID = "<spec_id>"


def _common_build_args(out: Path, contract: Path | None) -> list[str]:
    args = [
        sys.executable, str(SCAN), "contract-registry-build",
        "--sw-arch", str(WORKSPACE / "project/specs/sw-arch/sw-arch-<spec_id>.md"),
        "--mapping", str(WORKSPACE / "project/inputs/extracted/swe-arch/mod-swr-mapping.json"),
        "--arch-if-contract", str(WORKSPACE / "project/inputs/extracted/swe-arch/sw-arch-if-contract.json"),
        "--arch-modules-json", str(WORKSPACE / "project/inputs/extracted/swe-arch/sw-arch-modules.json"),
        "--if-index", str(WORKSPACE / "project/specs/sw-arch/sw-if/sw-if-<spec_id>-index.md"),
        "--if-dir", str(WORKSPACE / "project/specs/sw-arch/sw-if"),
        "--app-src-dir", str(WORKSPACE / "project/source/mpu/app"),
        "--shared-types", str(WORKSPACE / "project/specs/sw-arch/sw-shared-types.md"),
        "--shared-types-classify",
        str(WORKSPACE / "project/inputs/extracted/swe-arch/sw-shared-types-classify.json"),
        "--workspace-root", str(WORKSPACE),
        "--out", str(out),
        "--spec-id", SPEC_ID,
        "--pretty",
    ]
    if contract:
        args.extend(["--ui-business-contract", str(contract)])
    return args


def _common_validate_args(registry: Path, contract: Path | None) -> list[str]:
    args = [
        sys.executable, str(VALIDATOR), "--mode", "validate",
        "--registry", str(registry),
        "--mapping", str(WORKSPACE / "project/inputs/extracted/swe-arch/mod-swr-mapping.json"),
        "--if-contract", str(WORKSPACE / "project/inputs/extracted/swe-arch/sw-arch-if-contract.json"),
        "--if-index-glob", str(WORKSPACE / "project/specs/sw-arch/sw-if/sw-if-<spec_id>-index.md"),
        "--workspace-root", str(WORKSPACE),
        "--json",
    ]
    if contract:
        args.extend(["--ui-business-contract", str(contract)])
    return args


def _run(args: list[str]) -> subprocess.CompletedProcess:
    return subprocess.run(args, cwd=str(WORKSPACE), capture_output=True,
                          text=True, encoding="utf-8", errors="replace")


def _copy_contract(tmp: Path) -> Path:
    target_dir = tmp / "contract"
    target_dir.mkdir(parents=True, exist_ok=True)
    target = target_dir / CONTRACT.name
    shutil.copy2(CONTRACT, target)
    return target


def _load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def _save(path: Path, data: dict) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


@unittest.skipUnless(WORKSPACE, "requires a workspace with project/specs/sw-arch")
class UiBusinessContractRegistryTest(unittest.TestCase):
    def test_valid_contract_registry_and_eligibility(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, CONTRACT))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            reg = _load(out)
            self.assertEqual(reg["validation"]["ui_business_contract"]["status"], "pass")
            self.assertEqual(reg["ui_business_contract_ref"]["validation_status"], "pass")
            self.assertEqual(reg["ui_business_contract_ref"]["module_eligibility_status"], "eligible")
            for mid in ("MOD-025", "MOD-023",
                        "MOD-007", "MOD-008"):
                self.assertEqual(
                    reg["module_catalog"][mid]["ui_consumption_eligibility"]["status"],
                    "eligible", mid)
            checked = _run(_common_validate_args(out, CONTRACT))
            self.assertEqual(checked.returncode, 0, checked.stderr)
            payload = json.loads(checked.stdout)
            self.assertEqual(payload["ui_validation_status"], "pass")
            self.assertEqual(payload["ui_blocked_modules"], [])

    def test_missing_feedback_endpoint_blocks_consumers(self):
        with tempfile.TemporaryDirectory() as td:
            contract = _copy_contract(Path(td))
            data = _load(contract)
            data["endpoints"] = [e for e in data["endpoints"]
                                 if e.get("id") != "IPC-AC-TEMP-FB"]
            _save(contract, data)
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, contract))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            reg = _load(out)
            self.assertEqual(reg["validation"]["ui_business_contract"]["status"], "fail")
            self.assertEqual(
                reg["module_catalog"]["MOD-025"]["ui_consumption_eligibility"]["status"],
                "blocked")
            checked = _run(_common_validate_args(out, contract))
            self.assertEqual(checked.returncode, 1, checked.stdout + checked.stderr)

    def test_deleted_endpoint_after_freeze_fails_integrity_check(self):
        with tempfile.TemporaryDirectory() as td:
            contract = _copy_contract(Path(td))
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, contract))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            data = _load(contract)
            data["endpoints"] = [e for e in data["endpoints"]
                                 if e.get("id") != "IPC-AC-TEMP-FB"]
            _save(contract, data)
            checked = _run(_common_validate_args(out, contract))
            self.assertEqual(checked.returncode, 1)
            message = checked.stdout + checked.stderr
            self.assertIn("sha256", message)
            self.assertIn("ui_binding_missing_feedback", message)

    def test_payload_unit_or_digest_drift_marks_stale(self):
        with tempfile.TemporaryDirectory() as td:
            contract = _copy_contract(Path(td))
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, contract))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            data = _load(contract)
            data["endpoints"][0]["value_semantics"]["step_c"] = 1.0
            _save(contract, data)
            checked = _run(_common_validate_args(out, contract))
            self.assertEqual(checked.returncode, 1)
            self.assertIn("sha256", checked.stdout + checked.stderr)

    def test_dangling_interface_reference_blocks_registry(self):
        with tempfile.TemporaryDirectory() as td:
            contract = _copy_contract(Path(td))
            data = _load(contract)
            for endpoint in data["endpoints"]:
                if endpoint.get("id") == "IPC-AC-TEMP-CMD":
                    endpoint["interface"]["name"] = (
                        "VehicleMsg::IAcCtrlACTempSet::UpdateAcCtrlACTempSetMissing")
            _save(contract, data)
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, contract))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            reg = _load(out)
            self.assertEqual(reg["validation"]["ui_business_contract"]["status"], "fail")
            self.assertNotEqual(reg["ui_business_contract_ref"]["module_eligibility_status"], "eligible")
            checked = _run(_common_validate_args(out, contract))
            self.assertEqual(checked.returncode, 1)
            self.assertIn("ui_endpoint_interface_token_missing", checked.stdout + checked.stderr)

    def test_no_ui_project_remains_compatible(self):
        with tempfile.TemporaryDirectory() as td:
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, None))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            reg = _load(out)
            self.assertIsNone(reg["ui_business_contract_ref"])
            self.assertEqual(reg["validation"]["ui_business_contract"]["status"], "not_configured")
            self.assertEqual(reg["validation"]["status"], "pass")
            checked = _run(_common_validate_args(out, None))
            self.assertEqual(checked.returncode, 0, checked.stderr)
            payload = json.loads(checked.stdout)
            self.assertEqual(payload["ui_validation_status"], "not_configured")
            self.assertEqual(payload["validation_status"], "pass")

    def test_designed_new_without_header_is_pending_source_not_failure(self):
        with tempfile.TemporaryDirectory() as td:
            contract = _copy_contract(Path(td))
            data = _load(contract)
            data["endpoints"].append({
                "id": "UI-AC-FUTURE-DESIGN",
                "kind": "hmi_message",
                "status": "designed_new",
                "direction": "MOD-025 -> MOD-023",
                "transport": "HMI in-process message bus",
                "provider": {"module_id": "MOD-025", "role": "publisher"},
                "consumer": {"module_id": "MOD-023", "role": "future consumer"},
                "message": {
                    "envelope": "MSG_RES_AC",
                    "name_constant": "HMI::AC_RES_FUTURE_DESIGN",
                    "payload_type": "HMI::CAcMsgItem",
                    "payload_field": "m_u8Future",
                    "accessors": ["SetFuture", "GetFuture"],
                    "defined_in": "project/src/app/HMI/Model/Msg/FutureAcMsgDefine.h",
                },
                "semantics": {"acceptance": "excluded", "status": "designed_new"},
                "derived_from": ["SWR-FUTURE"],
            })
            _save(contract, data)
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, contract))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            reg = _load(out)
            self.assertEqual(reg["validation"]["ui_business_contract"]["status"], "pass")
            self.assertIn(
                "UI-AC-FUTURE-DESIGN",
                reg["validation"]["ui_business_contract"]["semantic"]["pending_source_endpoints"])
            checked = _run(_common_validate_args(out, contract))
            self.assertEqual(checked.returncode, 0, checked.stdout + checked.stderr)

    def test_internal_message_must_not_change_public_api_count(self):
        with tempfile.TemporaryDirectory() as td:
            contract = _copy_contract(Path(td))
            data = _load(contract)
            data["scope"]["changed_interface_count"] = 111
            _save(contract, data)
            out = Path(td) / "registry.json"
            built = _run(_common_build_args(out, contract))
            self.assertEqual(built.returncode, 0, built.stderr + built.stdout)
            reg = _load(out)
            self.assertEqual(reg["validation"]["ui_business_contract"]["status"], "fail")
            checked = _run(_common_validate_args(out, contract))
            self.assertEqual(checked.returncode, 1)
            self.assertIn("ui_public_api_count_mismatch", checked.stdout + checked.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
