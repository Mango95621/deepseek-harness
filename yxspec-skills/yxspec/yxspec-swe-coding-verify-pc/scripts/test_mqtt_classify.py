"""test_mqtt_classify.py — mqtt_classify.py 分流逻辑单测（mock result.json 驱动）。

独立于 test_mqtt_check.py（不联网、不依赖 Web 服务）。直接 import 同目录分类器，
喂构造的 result.json dict，断言两态分流 / 锚点映射 / storemgr 守卫 / retest_k / 退出码。

运行：cd scripts && python3 -m pytest test_mqtt_classify.py -v
"""
from __future__ import annotations

import json

import mqtt_classify as mc


def _write(tmp_path, payload) -> str:
    p = tmp_path / "result.json"
    p.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return str(p)


def _report(title, topic, fields):
    return {"title": title, "target": "860000000001076", "topic": topic,
            "payload_info": "", "summary": {}, "extra_notes": [], "fields": fields}


def _field(name, expected, decoded, passed, error=None):
    return {"name": name, "raw_hex": "00", "decoded": decoded,
            "expected": expected, "passed": passed, "error": error}


# ---------------------------------------------------------------------------
# 1. 全 pass：无 fixable，退出码 0
# ---------------------------------------------------------------------------
def test_all_pass_exit0(tmp_path):
    payload = {
        "reports": [_report("TC-TSK-001 LOGIN 报文合规校验", "TL_A/LOGIN/C25/86",
                            [_field("payload 长度", "== 353 bytes", 353, True)])],
        "tests": [{"nodeid": "f::test_login_compliance", "name": "test_login_compliance",
                   "outcome": "passed"}],
        "skipped": [],
    }
    rc = mc.main(["--result", _write(tmp_path, payload)])
    assert rc == 0


# ---------------------------------------------------------------------------
# 2. 字段失配：fixable，映射 tsp_cloud_report.c，退出码 1，fix_context 完整
# ---------------------------------------------------------------------------
def test_field_fail_fixable(tmp_path):
    payload = {
        "reports": [_report("TC-TSK-001 LOGIN 报文合规校验", "TL_A/LOGIN/C25/86",
                            [_field("payload 长度", "== 353 bytes", 349, False, "actual=349")])],
        "tests": [{"nodeid": "f::test_login_compliance", "name": "test_login_compliance",
                   "outcome": "failed"}],
        "skipped": [],
    }
    result = mc.classify(payload)
    assert mc._has_real_fixable(result)
    assert result["candidate_modules"] == ["tsp_cloud_report.c"]
    assert result["failed_tests"] == ["test_login_compliance"]

    fix_ctx = tmp_path / "fix.yaml"
    rc = mc.main(["--result", _write(tmp_path, payload), "--fix-context", str(fix_ctx)])
    assert rc == 1
    text = fix_ctx.read_text(encoding="utf-8")
    assert "stage: M1_mqtt_compliance" in text
    assert "TC-TSK-001" in text
    assert "tsp_cloud_report.c" in text
    assert "retest_k:" in text and "test_login_compliance" in text


# ---------------------------------------------------------------------------
# 3. skip + 时钟漂移：均 env_blocked，无 fixable，退出码 0
# ---------------------------------------------------------------------------
def test_skip_and_clock_drift_env_blocked(tmp_path):
    payload = {
        "reports": [_report("TC-TSK-006 设备时钟与服务器漂移", "",
                            [_field("drift", "<=5s", "12s", False, "actual=12s")])],
        "tests": [
            {"nodeid": "f::test_clock_sync", "name": "test_clock_sync", "outcome": "failed"},
            {"nodeid": "f::test_gps_compliance", "name": "test_gps_compliance",
             "outcome": "skipped"},
        ],
        "skipped": ["f::test_gps_compliance"],
    }
    result = mc.classify(payload)
    assert not mc._has_real_fixable(result)
    # 时钟漂移 + skip 两条 env_blocked
    reasons = " ".join(e["reason"] for e in result["env_blocked"])
    assert "宿主 PC 时钟" in reasons
    assert "skip" in reasons
    rc = mc.main(["--result", _write(tmp_path, payload)])
    assert rc == 0


# ---------------------------------------------------------------------------
# 4. storemgr 守卫：根因疑似落共享基础设施 → 不进 candidate_modules
# ---------------------------------------------------------------------------
def test_storemgr_guard(tmp_path, monkeypatch):
    # 构造一个会被映射到 store_mgr.c 的场景：强制 _anchor_for 返回守卫文件
    monkeypatch.setattr(mc, "_anchor_for", lambda title, fn: "store_mgr.c")
    payload = {
        "reports": [_report("TC-TSK-007 参数读写", "TL_S/SET_GET/C25/86",
                            [_field("gps_interval", "== 30", 0, False, "actual=0")])],
        "tests": [{"nodeid": "f::test_set_get_param_query_and_safe_set",
                   "name": "test_set_get_param_query_and_safe_set", "outcome": "failed"}],
        "skipped": [],
    }
    result = mc.classify(payload)
    assert "store_mgr.c" not in result["candidate_modules"]
    assert "store_mgr.c" in result["dropped_shared"]
    assert not mc._has_real_fixable(result)  # 被守卫拦截，无真 fixable


# ---------------------------------------------------------------------------
# 5. ble_mac 失败：out_of_pc_scope，不进 retest_k
# ---------------------------------------------------------------------------
def test_ble_mac_out_of_scope(tmp_path):
    payload = {
        "reports": [_report("TC-TSK-001(ble_mac) LOGIN 蓝牙MAC合规校验", "TL_A/LOGIN/C25/86",
                            [_field("ble_mac", "非全0", "000000000000", False, "actual=0")])],
        "tests": [{"nodeid": "f::test_login_ble_mac", "name": "test_login_ble_mac",
                   "outcome": "failed"}],
        "skipped": [],
    }
    result = mc.classify(payload)
    assert result["failed_tests"] == []  # ble_mac 不进 retest
    assert any(o["test"] == "test_login_ble_mac" for o in result["out_of_pc_scope"])


# ---------------------------------------------------------------------------
# 6. CMD/set_get 字段 → tsp_cloud_downlink.c；鉴权 client → tsp_cloud_mqtt.c
# ---------------------------------------------------------------------------
def test_anchor_mapping():
    assert mc._anchor_for("TC-TSK-005 CMD 0x10 回包验证", "status") == "tsp_cloud_downlink.c"
    assert mc._anchor_for("TC-TSK-007 参数读写", "gps_interval") == "tsp_cloud_downlink.c"
    assert mc._anchor_for("TC-TSK-001 LOGIN", "client_id") == "tsp_cloud_mqtt.c"
    assert mc._anchor_for("TC-TSK-004 GPS 报文字段合规校验", "经度") == "tsp_cloud_report.c"


# ---------------------------------------------------------------------------
# 7. result.json 缺失 → 退出码 2（命令按 env_blocked 处理）
# ---------------------------------------------------------------------------
def test_missing_result_exit2(tmp_path):
    rc = mc.main(["--result", str(tmp_path / "nope.json")])
    assert rc == 2


# ---------------------------------------------------------------------------
# 8. fallback：直接 assert 失败、无 report 的用例（set_get）→ test-level mismatch + 锚点
# ---------------------------------------------------------------------------
def test_fallback_mismatch_no_report(tmp_path):
    payload = {
        "reports": [],  # set_get 用例直接 assert，不 _register report
        "tests": [{"nodeid": "f::test_set_get_param_query_and_safe_set",
                   "name": "test_set_get_param_query_and_safe_set", "outcome": "failed"}],
        "skipped": [],
    }
    result = mc.classify(payload)
    assert mc._has_real_fixable(result)                      # 有可修项
    assert result["candidate_modules"] == ["tsp_cloud_downlink.c"]  # set_get → downlink
    fb = [m for m in result["fixable_mismatches"] if m.get("source") == "test_level"]
    assert len(fb) == 1 and fb[0]["tc"] == "TC-TSK-007"
    assert "test_set_get_param_query_and_safe_set" in fb[0]["expect"]


# ---------------------------------------------------------------------------
# 9. 字段级已覆盖的 TC 不再补 fallback（避免重复）
# ---------------------------------------------------------------------------
def test_no_duplicate_fallback_when_field_covered(tmp_path):
    payload = {
        "reports": [_report("TC-TSK-004B GB_ALARM", "TL_A/GB_ALARM/C25/86",
                            [_field("GSM dB", "signed dBm", 20, False, "actual=20")])],
        "tests": [{"nodeid": "f::test_gb_alarm_compliance", "name": "test_gb_alarm_compliance",
                   "outcome": "failed"}],
        "skipped": [],
    }
    result = mc.classify(payload)
    tc004b = [m for m in result["fixable_mismatches"] if m["tc"] == "TC-TSK-004B"]
    # 仅字段级 1 条，无 test_level fallback 重复
    assert len(tc004b) == 1 and tc004b[0].get("source") != "test_level"
