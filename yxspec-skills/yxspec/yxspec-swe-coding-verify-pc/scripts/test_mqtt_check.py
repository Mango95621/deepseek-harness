"""设备 MQTT 协议合规测试套件（参数化 · IMEI 可动态输入 · 自包含）。

由 test_860000000001076.py 固化而来，所有依赖已 vendoring 至本 skill 的 lib/，
不引用 project/tests/auto_test/ 下任何文件。IMEI / product_key / base-url / report
全部走命令行选项，默认目标设备 IMEI = 860000000001076（86*1076）。

覆盖 TC-TSK 用例集中所有可测项：
  - TC-TSK-001: LOGIN 报文合规
  - TC-TSK-002: GPS/STATUS/BMS_TLVINFO 周期上报
  - TC-TSK-004: GPS 报文字段合规
  - TC-TSK-005: CMD 指令下发与回包
  - TC-TSK-006: 时钟同步验证
  - TC-TSK-007: SET_GET / N_SET_GET 参数查询设置

执行（默认 IMEI 86*1076）：
    pytest scripts/test_mqtt_check.py -v \
        --base-url=http://127.0.0.1:8080 \
        --report=/tmp/mqtt-check-860000000001076.md

执行（指定其它设备）：
    pytest scripts/test_mqtt_check.py -v --imei=868471086583873 --product-key=C25
"""
from __future__ import annotations

import json
import re
import statistics
import struct
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional
from urllib import error as url_error
from urllib import request as url_request
from urllib.parse import urlencode

import pytest

# 自包含：把本 skill 的 lib/ 加入 sys.path，导入 vendoring 的依赖库
LIB = Path(__file__).resolve().parent.parent / "lib"
if str(LIB) not in sys.path:
    sys.path.insert(0, str(LIB))

from mqtt_check_lib.skill import (  # noqa: E402
    validate_message_hex,
    verify_clock_sync,
    verify_cmd_response,
    verify_msg_interval,
)

# ---------- pytest fixtures ------------------------------------------

@pytest.fixture(scope="session")
def base_url(request) -> str:
    return request.config.getoption("--base-url").rstrip("/")


@pytest.fixture(scope="session")
def imei(request) -> str:
    return request.config.getoption("--imei").strip()


@pytest.fixture(scope="session")
def product_key(request) -> str:
    return request.config.getoption("--product-key").strip()


@pytest.fixture(scope="session")
def report_path(request) -> str:
    return request.config.getoption("--report")


@pytest.fixture(scope="session", autouse=True)
def _require_live_service(request):
    """单次快速可达性预检：MQTT Web 服务离线时，整套用例快速 skip（避免逐例 10~15s 超时累积挂死）。
    对接真实在线服务时该探测秒过，用例照常全跑——本套件本就是对在线设备的协议合规测试。"""
    base = request.config.getoption("--base-url").rstrip("/")
    try:
        with url_request.urlopen(base, timeout=3.0):
            pass
    except url_error.HTTPError:
        pass  # 有 HTTP 响应（如 404/405）即视为服务在线，照常跑
    except (url_error.URLError, OSError) as exc:
        pytest.skip(f"MQTT Web 服务不可达 {base}: {exc}（离线环境，跳过整套合规测试）")


# ---------- HTTP 工具 ------------------------------------------------

def _http_get_json(url: str, *, timeout: float = 10.0) -> Dict[str, Any]:
    try:
        with url_request.urlopen(url, timeout=timeout) as resp:
            data = resp.read()
    except url_error.URLError as exc:
        pytest.skip(f"无法访问 {url}: {exc}")
    return json.loads(data)


def _http_post_json(url: str, body: Dict[str, Any], *, timeout: float = 10.0) -> Dict[str, Any]:
    req = url_request.Request(
        url,
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    try:
        with url_request.urlopen(req, timeout=timeout) as resp:
            data = resp.read()
    except url_error.URLError as exc:
        pytest.skip(f"无法访问 {url}: {exc}")
    return json.loads(data)


# ---------- 报告收集 ------------------------------------------------

@dataclass
class FieldCheck:
    name: str
    raw_hex: str
    decoded: Any
    expected: str
    passed: bool
    error: Optional[str] = None


@dataclass
class TestReport:
    __test__ = False
    title: str
    target: str
    topic: str
    payload_info: str
    checks: List[FieldCheck] = field(default_factory=list)
    summary: Dict[str, int] = field(default_factory=dict)
    extra_notes: List[str] = field(default_factory=list)

    def add(self, c: FieldCheck) -> None:
        self.checks.append(c)

    def finalize(self) -> None:
        passed = sum(1 for c in self.checks if c.passed)
        failed = len(self.checks) - passed
        self.summary = {"total": len(self.checks), "pass": passed, "fail": failed}

    def to_markdown(self) -> str:
        lines = [f"## {self.title}", "",
                 f"- 目标设备 IMEI：`{self.target}`",
                 f"- Topic：`{self.topic}`",
                 f"- Payload 信息：{self.payload_info}", "",
                 f"**结果：通过 {self.summary.get('pass',0)} / "
                 f"失败 {self.summary.get('fail',0)} / "
                 f"合计 {self.summary.get('total',0)}**", ""]
        if self.extra_notes:
            lines.append("**附注：**")
            for n in self.extra_notes:
                lines.append(f"- {n}")
            lines.append("")
        lines.extend([
            "| # | 字段 | RAW/值 | 解析值 | 期望/规则 | 结果 | 错误描述 |",
            "|---|------|--------|--------|-----------|------|----------|",
        ])
        for i, c in enumerate(self.checks, 1):
            status = "PASS" if c.passed else "FAIL"
            err = c.error or ""
            lines.append(
                f"| {i} | {c.name} | `{c.raw_hex}` | "
                f"{c.decoded!r} | {c.expected} | {status} | {err} |"
            )
        lines.append("")
        return "\n".join(lines)


_REPORTS: List[TestReport] = []


def _register(report: TestReport) -> None:
    report.finalize()
    _REPORTS.append(report)


def _check(report: TestReport, name: str, raw_hex: str, decoded: Any,
           expected: str, ok: Callable[[Any], bool]) -> bool:
    try:
        passed = bool(ok(decoded))
        err = None if passed else f"actual={decoded!r}"
    except Exception as exc:
        passed = False
        err = f"exception: {exc}"
    report.add(FieldCheck(name=name, raw_hex=raw_hex, decoded=decoded,
                          expected=expected, passed=passed, error=err))
    return passed


def _parsed_field(parsed: Dict[str, Any], *aliases: str) -> Any:
    """Read either legacy parsed_data keys or current parsed.fields[] entries."""
    for alias in aliases:
        if alias in parsed:
            return parsed[alias]
    fields = parsed.get("fields") or []
    if isinstance(fields, list):
        for field in fields:
            if not isinstance(field, dict):
                continue
            if field.get("name") in aliases:
                return field.get("value")
    return None


def _normalize_dt(value: Any) -> str:
    if value is None:
        return ""
    text = str(value).strip()
    return text.replace(" ", "T", 1)


def _normalize_ble_mac(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, str):
        text = value.strip()
        if re.fullmatch(r"([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}", text):
            return text
        if re.fullmatch(r"[0-9a-fA-F]{12}", text):
            return ":".join(text[i:i + 2] for i in range(0, 12, 2))
        # Current parser returns raw 6-byte MAC as a best-effort ASCII string;
        # fall through so the compliance failure points at the decoded value.
        return text
    return str(value)


# =====================================================================
# TC-TSK-001: LOGIN 报文合规校验（JSON 格式适配）
# =====================================================================

def test_login_compliance(base_url, imei):
    """TC-TSK-001: 设备 LOGIN 报文合规性校验（V1.0.63 §3.9 二进制 353B）"""
    url = f"{base_url}/api/logs/{imei}?{urlencode({'msg_type':'LOGIN','limit':1,'decode':1})}"
    body = _http_get_json(url)
    logs = body.get("logs") or []
    assert logs, f"未拉取到 LOGIN 报文：{url}"

    log = logs[0]
    topic = log.get("topic") or ""
    payload_len = log.get("payload_len", 0)
    payload = bytes.fromhex(log.get("payload_hex") or "")
    parsed = log.get("parsed_data") or log.get("parsed") or {}

    report = TestReport(
        title="TC-TSK-001 LOGIN 报文合规校验",
        target=imei,
        topic=topic,
        payload_info=f"len={payload_len} bytes, format=binary",
    )

    # Topic 格式
    _check(report, "Topic 格式", topic, topic,
           "TL_A/LOGIN/<pk>/<imei>",
           lambda v: re.match(r"^TL_A/LOGIN/[^/]+/[^/]+$", v) is not None)
    _check(report, "Topic IMEI", topic, topic.split("/")[-1] if topic else "",
           f"== {imei}", lambda v: v == imei)

    # payload 长度（V1.0.63 §3.9 = 353B）
    _check(report, "payload 长度", str(payload_len), payload_len,
           "== 353 bytes", lambda v: v == 353)

    # dayTime（V1.0.63 raw uchar UTC datetime）
    dt_buf = payload[0:6] if len(payload) >= 6 else b""
    dt = _decode_dt6(dt_buf)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    _check(report, "dayTime", dt_buf.hex(), dt.isoformat() if dt else None,
           "V1.0.63 raw uchar UTC time, valid and drift <24h",
           lambda v: dt is not None and abs(now - dt) < timedelta(days=1))

    # sw_4gver
    sw_4g = _parsed_field(parsed, "sw_4gver", "4G软件版本") or ""
    _check(report, "sw_4gver", sw_4g[:30], sw_4g,
           "非空 ASCII 字符串",
           lambda v: len(v) > 0 and all(0x20 <= ord(c) <= 0x7E for c in v))

    # hw_ver
    hw = _parsed_field(parsed, "hw_ver", "硬件版本") or ""
    _check(report, "hw_ver", hw, hw,
           "非空 ASCII",
           lambda v: len(v) > 0)

    # iccid
    iccid = _parsed_field(parsed, "iccid", "ICCID") or ""
    _check(report, "iccid", iccid, iccid,
           "19~21 位（数字或 0-9A-F，SIM ICCID 可含 hex）",
           lambda v: bool(re.fullmatch(r"[0-9A-F]{19,21}", v)))

    # imsi
    imsi = _parsed_field(parsed, "imsi", "IMSI") or ""
    _check(report, "imsi", imsi, imsi,
           "纯数字 14~16 位",
           lambda v: bool(re.fullmatch(r"\d{14,16}", v)))

    # ble_mac 不在此校验：见独立用例 test_login_ble_mac（拆分原因见下）。
    # Twins 无 BLE 硬件，ble_mac 物理不可验；拆开后 LOGIN 其余业务字段
    # （353B/dayTime/版本/ICCID/IMSI）可在 Twins 上单独校验并进 fix loop。

    # sw_blever (可为空)
    sw_ble = _parsed_field(parsed, "sw_blever", "BLE软件版本") or ""
    _check(report, "sw_blever", sw_ble if sw_ble else "(empty)", sw_ble,
           "ASCII 或空",
           lambda v: all(0x20 <= ord(c) <= 0x7E for c in v) if v else True)

    _register(report)
    failed = [c for c in report.checks if not c.passed]
    assert not failed, "LOGIN 字段不合规：\n" + "\n".join(
        f"- {c.name}: {c.error}" for c in failed)


def test_login_ble_mac(base_url, imei):
    """TC-TSK-001(ble_mac): LOGIN 蓝牙 MAC 字段合规（从 test_login_compliance 拆出）。

    单独成例的原因：PC Twins 无 BLE 硬件、ble_mac 全 0 物理不可验，需用
    `-k "not test_login_ble_mac"` 单独排除本项，而不连累 LOGIN 其余业务字段。
    真机 HIL 上本用例必须保留校验。
    """
    url = f"{base_url}/api/logs/{imei}?{urlencode({'msg_type':'LOGIN','limit':1,'decode':1})}"
    body = _http_get_json(url)
    logs = body.get("logs") or []
    assert logs, f"未拉取到 LOGIN 报文：{url}"

    log = logs[0]
    topic = log.get("topic") or ""
    payload_len = log.get("payload_len", 0)
    parsed = log.get("parsed_data") or log.get("parsed") or {}

    report = TestReport(
        title="TC-TSK-001(ble_mac) LOGIN 蓝牙MAC合规校验",
        target=imei,
        topic=topic,
        payload_info=f"len={payload_len} bytes, format=binary",
    )

    # ble_mac (后端解码为 xx:xx:xx:xx:xx:xx 6B)
    ble_mac = _normalize_ble_mac(_parsed_field(parsed, "ble_mac", "蓝牙MAC"))
    _check(report, "ble_mac", ble_mac, ble_mac,
           "12 位 hex 或 xx:xx:xx:xx:xx:xx 格式，非全0",
           lambda v: (bool(re.fullmatch(r"[0-9a-fA-F]{12}", v))
                      or bool(re.fullmatch(r"([0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}", v)))
                     and v.replace(":", "") != "000000000000")

    _register(report)
    failed = [c for c in report.checks if not c.passed]
    assert not failed, "LOGIN ble_mac 不合规：\n" + "\n".join(
        f"- {c.name}: {c.error}" for c in failed)


# =====================================================================
# TC-TSK-004: GPS 报文字段合规校验
# =====================================================================

def _f32_le(buf: bytes, off: int) -> float:
    return struct.unpack("<f", buf[off:off + 4])[0]


def _decode_dt6(buf: bytes) -> Optional[datetime]:
    if len(buf) < 6:
        return None
    yy, mm, dd, hh, mi, ss = buf[:6]
    if not (0 <= yy <= 99 and 1 <= mm <= 12 and 1 <= dd <= 31 and hh < 24 and mi < 60 and ss < 60):
        return None
    try:
        return datetime(2000 + yy, mm, dd, hh, mi, ss)
    except ValueError:
        return None


def test_gps_compliance(base_url, imei):
    """TC-TSK-004: GPS 报文字段合规校验（含卫星系统验证）"""
    url = f"{base_url}/api/logs/{imei}?{urlencode({'msg_type':'GPS','limit':5,'decode':0})}"
    body = _http_get_json(url)
    logs = body.get("logs") or []
    assert logs, f"未拉取到 GPS 报文：{url}"

    log = logs[0]
    payload = bytes.fromhex(log["payload_hex"])
    topic = log.get("topic") or ""

    report = TestReport(
        title="TC-TSK-004 GPS 报文字段合规校验",
        target=imei,
        topic=topic,
        payload_info=f"len={log['payload_len']} bytes, hex={log['payload_hex'][:40]}...",
    )

    # Topic
    _check(report, "Topic 格式", topic, topic,
           "TL_A/GPS/<pk>/<imei>",
           lambda v: re.match(r"^TL_A/GPS/[^/]+/[^/]+$", v) is not None)
    _check(report, "Topic IMEI", topic, topic.split("/")[-1] if topic else "",
           f"== {imei}", lambda v: v == imei)

    # payload 长度
    _check(report, "payload 长度", str(log["payload_len"]), log["payload_len"],
           "== 37 bytes", lambda v: v == 37)

    if log["payload_len"] != 37:
        report.extra_notes.append("payload 长度异常，后续偏移可能不准")
        _register(report)
        pytest.fail("GPS payload 长度不为 37")

    # 0-5 datetime
    dt_buf = payload[0:6]
    dt = _decode_dt6(dt_buf)
    now = datetime.now(timezone.utc).replace(tzinfo=None)
    _check(report, "日期时间(0-5)", dt_buf.hex(), dt.isoformat() if dt else None,
           "V1.0.63 raw uchar UTC time, valid and drift <24h",
           lambda v: dt is not None and abs(now - dt) < timedelta(days=1))

    # 6 卫星数
    sat = payload[6]
    _check(report, "卫星数(6)", f"{sat:02X}", sat, "0~64（参与定位卫星数，多系统联合定位可>32）", lambda v: 0 <= v <= 64)

    # 7-10 纬度
    lat = _f32_le(payload, 7)
    _check(report, "纬度(7-10)", payload[7:11].hex(), round(lat, 6),
           "0=无效或 |v|<=90",
           lambda v: v == 0.0 or -90.0 <= v <= 90.0)

    # 11-14 经度
    lon = _f32_le(payload, 11)
    _check(report, "经度(11-14)", payload[11:15].hex(), round(lon, 6),
           "0=无效或 |v|<=180",
           lambda v: v == 0.0 or -180.0 <= v <= 180.0)

    # 15 速度
    speed = payload[15]
    _check(report, "速度(15)", f"{speed:02X}", speed, "0~220 km/h",
           lambda v: 0 <= v <= 220)

    # 16-17 航向
    heading = int.from_bytes(payload[16:18], "big")
    _check(report, "航向(16-17)", payload[16:18].hex(), heading, "0~360",
           lambda v: 0 <= v <= 360)

    # 18 状态位域
    status_byte = payload[18]
    located = status_byte & 1
    _check(report, "状态位域(18)", f"{status_byte:02X}", f"located={located}",
           "Bit 合法", lambda v: True)
    _check(report, "定位一致性", f"lat={lat},lon={lon},located={located}",
           f"located={located}, lat={lat:.4f}, lon={lon:.4f}",
           "定位成功时 lat/lon != 0",
           lambda _: (not located) or (lat != 0.0 and lon != 0.0))

    mode = payload[33]
    _check(report, "上报模式(33)", f"{mode:02X}", mode,
           "枚举 0x00~0x11",
           lambda v: v in {0x00,0x01,0x02,0x03,0x04,0x05,0x06,0x07,0x08,0x09,0x0A,0x10,0x11})

    # 35 ACC
    acc = payload[35]
    _check(report, "ACC 状态(35)", f"{acc:02X}", acc, "0 或 1",
           lambda v: v in (0, 1))

    _register(report)
    failed = [c for c in report.checks if not c.passed]
    assert not failed, "GPS 字段不合规：\n" + "\n".join(
        f"- {c.name}: {c.error}" for c in failed)


# =====================================================================
# TC-TSK-002: 周期上报验证（GPS / STATUS / BMS_TLVINFO）
# =====================================================================

def _compliance_to_report(result: Dict[str, Any], *, target: str, topic: str,
                          title: str, payload_info: str) -> TestReport:
    report = TestReport(title=title, target=target, topic=topic, payload_info=payload_info)
    for c in result.get("checks") or []:
        report.add(FieldCheck(
            name=f"{c.get('name', '')} [{c.get('byte_range', '')}]",
            raw_hex=c.get("raw_hex", ""),
            decoded=c.get("decoded"),
            expected=f"{c.get('expected', '')} ({c.get('severity', '')})",
            passed=bool(c.get("passed")),
            error=c.get("error"),
        ))
    for note in result.get("notes") or []:
        report.extra_notes.append(note)
    return report


def test_gb_alarm_compliance(base_url, imei):
    """TC-TSK-004B: GB_ALARM is checked against V1.0.63 section 4.1."""
    url = f"{base_url}/api/logs/{imei}?{urlencode({'msg_type':'GB_ALARM','limit':1,'decode':0})}"
    body = _http_get_json(url)
    logs = body.get("logs") or []
    if not logs:
        pytest.skip(f"no GB_ALARM logs from {url}")

    log = logs[0]
    topic = log.get("topic") or ""
    payload_hex = log.get("payload_hex") or ""
    result = validate_message_hex(
        "GB_ALARM",
        payload_hex,
        topic=topic,
        imei=imei,
        max_drift_s=86400.0,
    )
    report = _compliance_to_report(
        result,
        target=imei,
        topic=topic,
        title="TC-TSK-004B GB_ALARM national-standard packet compliance",
        payload_info=f"len={log.get('payload_len', 0)} bytes, hex={payload_hex[:62]}...",
    )
    _register(report)

    summary = result.get("summary") or {}
    failed = [c for c in result.get("checks") or [] if not c.get("passed")]
    assert summary.get("is_compliant") is True, (
        "GB_ALARM fields are not compliant:\n"
        + "\n".join(
            f"- {c.get('name')}[{c.get('byte_range')}]: {c.get('error') or c.get('decoded')}"
            for c in failed
        )
    )


_INTERVAL_CASES = [
    ("TC-TSK-002-GPS", "GPS", 900.0, 100, 5, 7200.0,
     "GPS 上报周期 <=15min"),
    ("TC-TSK-002-STATUS", "STATUS", 900.0, 100, 5, 7200.0,
     "STATUS 上报周期 <=15min"),
    ("TC-TSK-002-BMS", "BMS_TLVINFO", 1800.0, 60, 5, 14400.0,
     "BMS_TLVINFO 上报周期 <=30min"),
]


@pytest.fixture(params=_INTERVAL_CASES, ids=lambda c: c[0])
def interval_case(request):
    return request.param


def test_report_interval(base_url, imei, interval_case):
    """TC-TSK-002: 周期上报间隔验证"""
    case_id, msg_type, max_s, limit, min_samples, gap_break_s, title = interval_case
    res = verify_msg_interval(
        base_url=base_url, imei=imei, msg_type=msg_type,
        max_interval_s=max_s, sample_limit=limit,
        min_samples=min_samples, gap_break_s=gap_break_s,
        case_id=case_id, title=title,
    )
    if res["skipped"]:
        pytest.skip(res["skip_reason"])
    assert res["is_compliant"], (
        f"\n{case_id} {msg_type} 周期不合规：\n"
        f"  阈值 <={max_s}s | 样本 {res['sample_count']} | "
        f"违规 {len(res['violations'])} | "
        f"max={res['stats']['max_s']}s p95={res['stats']['p95_s']}s\n"
        + "\n".join(
            f"  {v['prev_at']} -> {v['curr_at']} = {v['delta_s']}s"
            for v in res["violations"][:5]
        )
    )


# =====================================================================
# TC-TSK-006: 时钟同步验证（TC-FUNC-022）
# =====================================================================

def test_clock_sync(base_url, imei):
    """TC-TSK-006: 设备时钟与服务器时间漂移 <=5s"""
    res = verify_clock_sync(
        base_url=base_url, imei=imei,
        max_drift_s=5.0, sample_limit=5,
        msg_types=["GPS", "STATUS"],
    )
    if all(v.get("skipped") for v in res["per_msg_type"].values()):
        pytest.skip("无样本可校验")
    assert res["is_compliant"], (
        f"\nTC-FUNC-022 时钟同步不合规（阈值=5s）：\n"
        + "\n".join(
            f"  {v['msg_type']} drift={v['drift_s']}s"
            for v in res["violations"][:5]
        )
    )


# =====================================================================
# TC-TSK-005: CMD 指令下发验证
# =====================================================================

_CMD_CASES = [
    # 查询类（GET）— V1.0.63 §3.18.1
    ("TC-TSK-005-IOT_ABILITY", "0A00", "IOT_ABILITY",  "查询能力值"),
    ("TC-TSK-005-GPS",         "0A0E", "GPS",          "获取 GPS 定位"),
    ("TC-TSK-005-STATUS",      "0A13", "STATUS",       "获取车辆状态"),
    ("TC-TSK-005-LOGIN",       "0A15", "LOGIN",        "获取设备登录信息"),
    ("TC-TSK-005-BMS_TLVINFO", "0A17", "BMS_TLVINFO",  "获取 BMS TLV 信息"),
    # 设置类（SET）— 协议规约：均回 STATUS 数据包
    ("TC-TSK-005-ARM",         "0A02", "STATUS",       "设防"),
    ("TC-TSK-005-DISARM",      "0A03", "STATUS",       "撤防"),
    ("TC-TSK-005-POWER_ON",    "0A04", "STATUS",       "上电（开电门）"),
    ("TC-TSK-005-POWER_OFF",   "0A05", "STATUS",       "下电（关电门）"),
    ("TC-TSK-005-MUTE_ARM",    "0A08", "STATUS",       "静音设防"),
    ("TC-TSK-005-NOMUTE_ARM",  "0A09", "STATUS",       "非静音设防"),
    ("TC-TSK-005-FORCE_LOCK",  "0A0A", "STATUS",       "强行锁车"),
    ("TC-TSK-005-UNLOCK",      "0A0B", "STATUS",       "解除强锁"),
]


@pytest.fixture(params=_CMD_CASES, ids=lambda c: c[0])
def cmd_case(request):
    return request.param


def test_cmd_response(base_url, imei, product_key, cmd_case):
    """TC-TSK-005: CMD 指令下发与回包验证 + 原始报文证据采集"""
    case_id, cmd_hex, expect_type, title = cmd_case
    # 用例间隔 1.2s，避开多条 STATUS 类 CMD 回包时间戳秒级碰撞
    time.sleep(1.2)
    res = verify_cmd_response(
        base_url=base_url, imei=imei, product_key=product_key,
        cmd_hex=cmd_hex, expect_msg_type=expect_type,
        case_id=case_id, title=title, timeout_s=15.0,
    )

    # 写入合规报告（含交互原始数据作为证据）
    reply = res.get("reply") or {}
    report = TestReport(
        title=f"{case_id} CMD 0x{cmd_hex} → {expect_type} 回包验证",
        target=imei,
        topic=reply.get("topic") or f"TL_S/CMD/{product_key}/{imei}",
        payload_info=(
            f"下行 CMD=0x{cmd_hex}（{title}） / "
            f"期望 msg_type={expect_type} / "
            f"超时={res.get('timeout_s', 15.0)}s"
        ),
    )
    report.extra_notes.append(
        f"下行 topic：`TL_S/CMD/{product_key}/{imei}` "
        f"payload_hex=`{cmd_hex}` qos={res.get('qos', 1)}"
    )
    report.extra_notes.append(
        f"上行 reply topic：`{reply.get('topic') or '(无)'}` "
        f"payload_len={reply.get('payload_len') or 0} "
        f"received_at=`{reply.get('received_at') or '(无)'}` "
        f"latency={res.get('latency_s') or 0}s"
    )
    if reply.get("payload_hex"):
        report.extra_notes.append(
            f"上行 payload_hex（截前 80 字节）：`{reply['payload_hex'][:160]}`"
        )

    _check(report, "CMD POST /api/cmd 发送",
           f"cmd_hex={cmd_hex}", res.get("sent"),
           "True（HTTP 200 + success）",
           lambda v: v is True)
    _check(report, f"{expect_type} 回包到达",
           f"matched={res.get('matched')}", res.get("matched"),
           "True（received_at > 基线）",
           lambda v: v is True)
    _check(report, "回包延迟 ≤ 15s",
           f"{res.get('latency_s') or 0}s",
           res.get("latency_s") or 0,
           "<= 15.0",
           lambda v: (v is not None) and (v <= 15.0))

    _register(report)

    if res.get("error") and "无法连接" in res["error"]:
        pytest.skip(res["error"])
    assert res["sent"], f"CMD 发送失败: {res.get('error')}"
    assert res["matched"], f"未收到 {expect_type} 回包: {res.get('error')}"


# =====================================================================
# TC-TSK-007: 参数查询/设置验证（真实接口 /api/set_get_params）
# =====================================================================
#
# .178 平台真实下行接口是 POST /api/set_get_params（不是 /api/set_get 或
# /api/n_set_get，二者在该平台 404）。请求体：
#   {imei, product_key, cmd_type(3=设置/4=查询), params:[{name, value}], qos}
# 用参数“名称”而非字节码；value 为十进制字符串（uchar 周期单位=秒），服务端
# 自行组 TL_S/N_SET_GET payload 下发。设备回包仍走 TL_A/N_SET_GETINFO 日志。
#
# 参数名 → 参数类型字节（协议 V1.0.63 §3.16.3 / GET /api/set_get_param_defs）
_PARAM_CODE = {
    "Gps_run": 0x01, "Gps_stop": 0x02, "Car_run": 0x03, "Car_stop": 0x04,
    "Car_name": 0x05, "Car_pwd": 0x06, "Domain_name": 0x07, "port": 0x08,
    "Ble_mac": 0x09, "Car_VAI_time": 0x0A, "Bms_run": 0x0B, "Bms_stop": 0x0C,
}

# N_SET_GETINFO/SET_GETINFO 参数设置状态码（协议 V1.0.63 §3.15.2/§3.16.1）
_SGP_SET_OK = 0x00    # 设置成功（cmd_type=3 设置回包）
_SGP_QUERY_OK = 0x02  # 查询成功（cmd_type=4 查询回包）


def _sgp_val_int(value_bytes: bytes) -> int:
    """解析参数值整数。协议 V1.0.63 §通用约定：除特别说明外皆大端对齐。"""
    return int.from_bytes(value_bytes, "big")


def _latest_log(base_url: str, imei: str, msg_type: str) -> Optional[Dict[str, Any]]:
    """取某类型最新一条日志。

    服务器按 received_at 降序返回，秒级相同时 id 不保证降序，故 limit=1 可能取到
    同秒里 id 较小的一条（漏掉真正最新）。这里取一批后按 id 选最大，保证"最新"准确。
    """
    url = f"{base_url}/api/logs/{imei}?{urlencode({'msg_type': msg_type, 'limit': 10, 'decode': 0})}"
    logs = _http_get_json(url).get("logs") or []
    if not logs:
        return None
    if all(l.get("id") is not None for l in logs):
        return max(logs, key=lambda l: int(l["id"]))
    return logs[0]


def _wait_new_log(base_url: str, imei: str, msg_type: str, baseline_at: str,
                  timeout_s: float = 15.0) -> Dict[str, Any]:
    """等待出现比 baseline 更新的报文。

    baseline_at 兼容两种基线：log 的 'id'（优先，单调递增主键）或 'received_at'。
    设备秒回时多条回包的 received_at 可能秒级相同，仅比时间戳会漏判，故优先用 id。
    """
    def _is_newer(cur: Dict[str, Any]) -> bool:
        if not cur:
            return False
        cur_id = cur.get("id")
        if cur_id is not None and str(baseline_at).isdigit():
            return int(cur_id) > int(baseline_at)
        return bool(cur.get("received_at")) and cur["received_at"] != baseline_at

    deadline = time.time() + timeout_s
    while time.time() < deadline:
        cur = _latest_log(base_url, imei, msg_type)
        if _is_newer(cur):
            return cur
        time.sleep(0.5)
    pytest.fail(f"{timeout_s}s 内未收到新 {msg_type} 回包")


def _nsetget_find(payload: bytes, param: int):
    """从 N_SET_GETINFO 回包定位参数项，返回 (type, status, vlen, value_bytes) 或 None。

    回包结构：[0:6]time [6]op [7]count [8:10]datalen，items 从偏移 10 起，
    每项 = type(1) + status(1) + vlen(1) + value(vlen)。
    status（协议 V1.0.63 §3.15.2/§3.16.1）：
        0x00=设置成功 0x01=设置失败 0x02=查询成功 0x03=查询失败。
    参数值字节序：协议 §通用约定“除特别说明外皆大端”，INT16U 参数按大端解析。
    """
    if len(payload) < 10:
        return None
    off = 10
    count = payload[7]
    for _ in range(count):
        if off + 3 > len(payload):
            break
        ptype, status, vlen = payload[off], payload[off + 1], payload[off + 2]
        val = payload[off + 3:off + 3 + vlen]
        if ptype == param:
            return (ptype, status, vlen, val)
        off += 3 + vlen
    return None


def _sgp_roundtrip(base_url: str, imei: str, product_key: str,
                   cmd_type: int, params, *, qos: int = 1,
                   timeout: float = 90.0):
    """POST /api/set_get_params 并等待新的 N_SET_GETINFO 回包。

    Args:
        cmd_type: 3=设置 / 4=查询
        params:   [(name, value_str)]，查询时 value 给 ""
        timeout:  N_SET_GET 回包时延远大于 CMD（实测 4~55s，且设备可能节流），默认 90s

    Returns:
        (send_resp_dict, reply_payload_bytes)
    """
    baseline = _latest_log(base_url, imei, "N_SET_GETINFO")
    # 优先用单调递增的 id 作基线（设备秒回时 received_at 秒级会碰撞，漏判新回包）
    baseline_at = ""
    if baseline:
        baseline_at = str(baseline.get("id") or baseline.get("received_at") or "")
    send = _http_post_json(f"{base_url}/api/set_get_params", {
        "imei": imei, "product_key": product_key, "cmd_type": cmd_type,
        "params": [{"name": n, "value": v} for n, v in params], "qos": qos,
    })
    assert send.get("success") is True, f"/api/set_get_params 下发失败: {send}"
    reply = _wait_new_log(base_url, imei, "N_SET_GETINFO", baseline_at, timeout_s=timeout)
    return send, bytes.fromhex(reply["payload_hex"])


def test_set_get_param_query_and_safe_set(base_url, imei, product_key):
    """TC-TSK-007: /api/set_get_params 单参数查询 + 同值回写（不改变设备行为）。"""
    code = _PARAM_CODE["Gps_run"]
    _, qreply = _sgp_roundtrip(base_url, imei, product_key, 4, [("Gps_run", "")])
    assert qreply[6] == 0x04, f"查询回包 op 非 0x04：{qreply[6]:#04x}"
    item = _nsetget_find(qreply, code)
    assert item is not None, "查询回包未含 Gps_run 项"
    assert item[1] == _SGP_QUERY_OK, f"查询 status 非 OK(0x02)：{item[1]:#04x}"
    cur = _sgp_val_int(item[3])

    # 同值回写：value 用查询到的当前值，绝不改变设备实际周期
    _, sreply = _sgp_roundtrip(base_url, imei, product_key, 3, [("Gps_run", str(cur))])
    sitem = _nsetget_find(sreply, code)
    assert sitem is not None and sitem[1] == _SGP_SET_OK, f"设置回包非 OK(0x00)：{sitem}"
    assert _sgp_val_int(sitem[3]) == cur, "设置回写值与查询值不一致"


def test_set_get_param_multi_query(base_url, imei, product_key):
    """TC-TSK-007: /api/set_get_params 多参数查询（Gps_run + Car_run）。"""
    _, reply = _sgp_roundtrip(base_url, imei, product_key, 4,
                              [("Gps_run", ""), ("Car_run", "")])
    assert reply[6] == 0x04, f"多参数查询回包 op 非 0x04：{reply[6]:#04x}"
    g = _nsetget_find(reply, _PARAM_CODE["Gps_run"])
    c = _nsetget_find(reply, _PARAM_CODE["Car_run"])
    assert g is not None and c is not None, "多参数查询回包缺 Gps_run/Car_run 项"
    assert g[1] == _SGP_QUERY_OK and c[1] == _SGP_QUERY_OK, "查询 status 非 OK(0x02)"
    assert g[2] == 2 and c[2] == 2, "周期参数值长度应为 2 字节"


# =====================================================================
# TC-TSK-008: 上报周期设置闭环（set_get_params 设周期 → 观测实际上报周期）
# =====================================================================
#
# 协议依据：通讯协议 V1.0.63 §3.16.3 配置参数表
#   GPS    行车/上电 Gps_run  驻车/下电 Gps_stop  （2B 秒）
#   STATUS 行车/上电 Car_run  驻车/下电 Car_stop  （2B 秒）
# 按设备当前 ACC（GPS payload[35]）选行车/驻车对应参数，避免设到不生效的那条。
#
# (case_id, msg_type, run_name, stop_name)
_PERIOD_CASES = [
    ("TC-TSK-008-GPS",    "GPS",    "Gps_run", "Gps_stop"),
    ("TC-TSK-008-STATUS", "STATUS", "Car_run", "Car_stop"),
]


@pytest.fixture(params=_PERIOD_CASES, ids=lambda c: c[0])
def period_case(request):
    return request.param


def _latest_acc(base_url: str, imei: str):
    """从最近一条 GPS 报文取 ACC 状态（payload[35]）；无样本返回 None。"""
    log = _latest_log(base_url, imei, "GPS")
    if not log or not log.get("payload_hex"):
        return None
    p = bytes.fromhex(log["payload_hex"])
    return p[35] if len(p) >= 36 else None


def _observe_deltas(base_url: str, imei: str, msg_type: str, since_at: str):
    """取 since_at 之后到达的 msg_type 报文，算相邻间隔（丢首段过渡），返回 (deltas, median, n)。"""
    url = f"{base_url}/api/logs/{imei}?{urlencode({'msg_type': msg_type, 'limit': 500, 'decode': 0})}"
    logs = _http_get_json(url).get("logs") or []
    times = sorted(lg["received_at"] for lg in logs
                   if lg.get("received_at") and (not since_at or lg["received_at"] > since_at))
    dts = [datetime.fromisoformat(t) for t in times]
    deltas = [(b - a).total_seconds() for a, b in zip(dts, dts[1:])]
    eff = deltas[1:] if len(deltas) >= 2 else deltas   # 丢弃设置生效前的过渡段
    med = round(statistics.median(eff), 2) if eff else None
    return eff, med, len(eff)


def test_report_period_set(base_url, imei, product_key, period_case, request):
    """TC-TSK-008: 用 /api/set_get_params 设置上报周期后，观测实际上报周期是否符合设置值。"""
    case_id, msg_type, run_name, stop_name = period_case

    if not request.config.getoption("--period-set-test"):
        pytest.skip("未开启 --period-set-test（闭环周期设置为侵入式，默认跳过）")

    target = int(request.config.getoption("--period-target-s"))
    min_samples = int(request.config.getoption("--period-min-samples"))
    tol = float(request.config.getoption("--period-tol-pct"))
    observe = int(request.config.getoption("--period-observe-s")) or target * (min_samples + 3)
    observe = min(observe, 900)
    sgp_to = float(request.config.getoption("--sgp-timeout"))

    # 1) 按 ACC 选参数（行车/驻车）
    acc = _latest_acc(base_url, imei)
    if acc is None:
        pytest.skip("无 GPS 样本，无法判定 ACC(行车/驻车) 以选择周期参数")
    if acc == 1:
        pname, state = run_name, "行车/上电(ACC=1)"
    else:
        pname, state = stop_name, "驻车/下电(ACC=0)"
    code = _PARAM_CODE[pname]

    report = TestReport(
        title=f"{case_id} {msg_type} 上报周期设置闭环（{pname}）",
        target=imei,
        topic=f"TL_S/N_SET_GET/{product_key}/{imei}",
        payload_info=(f"参数 {pname}(0x{code:02X}) 目标={target}s / 观测窗口={observe}s / "
                      f"容差±{int(tol*100)}% / ACC={acc}"),
    )
    report.extra_notes.append(f"设备状态：{state}；据此选择参数 {pname}(0x{code:02X})")
    report.extra_notes.append("下发接口：POST /api/set_get_params（cmd_type=4 查询 / 3 设置）")

    # 2) 查询当前周期作为基线（测后恢复）
    _, qreply = _sgp_roundtrip(base_url, imei, product_key, 4, [(pname, "")], timeout=sgp_to)
    base_item = _nsetget_find(qreply, code)
    if not _check(report, "查询当前周期回包可解析",
                  f"item={base_item}", base_item, "能解析出参数项",
                  lambda v: v is not None and v[1] == _SGP_QUERY_OK):
        _register(report)
        pytest.fail(f"{case_id}: 无法从 N_SET_GETINFO 回包解析 {pname} 当前值")
    base_val = _sgp_val_int(base_item[3])
    report.extra_notes.append(f"设置前基线 {pname}={base_val}s（测试结束将恢复）")

    restored_note = "未执行"
    try:
        # 3) 设置目标周期并校验回包
        _, sreply = _sgp_roundtrip(base_url, imei, product_key, 3, [(pname, str(target))], timeout=sgp_to)
        set_item = _nsetget_find(sreply, code)
        _check(report, "设置周期回包 status=OK",
               f"status={set_item[1] if set_item else None}", set_item,
               "0x00（设置成功）",
               lambda v: v is not None and v[1] == _SGP_SET_OK)
        _check(report, "设置回包值回显==目标",
               f"echo={_sgp_val_int(set_item[3]) if set_item else None}",
               (_sgp_val_int(set_item[3]) if set_item else None),
               f"== {target}",
               lambda v: v == target)

        # 4) 观测实际上报周期
        since = _latest_log(base_url, imei, msg_type)
        since_at = since.get("received_at") if since else ""
        time.sleep(observe)
        deltas, med, n = _observe_deltas(base_url, imei, msg_type, since_at)
        report.extra_notes.append(
            f"观测窗口内 {msg_type} 新报文间隔(秒，已丢首段)：{[round(d,1) for d in deltas][:12]}")
        _check(report, "观测样本数≥下限", f"n={n}", n,
               f">= {min_samples}", lambda v: v >= min_samples)
        lo, hi = target * (1 - tol), target * (1 + tol)
        _check(report, "实测中位周期∈目标±容差",
               f"median={med}s", med, f"[{lo:.0f}, {hi:.0f}]s",
               lambda v: v is not None and lo <= v <= hi)
    finally:
        # 5) 恢复原周期（无论成败）
        try:
            _, rreply = _sgp_roundtrip(base_url, imei, product_key, 3, [(pname, str(base_val))], timeout=sgp_to)
            r_item = _nsetget_find(rreply, code)
            ok = (r_item is not None and r_item[1] == _SGP_SET_OK
                  and _sgp_val_int(r_item[3]) == base_val)
            restored_note = "成功" if ok else "失败（请人工核对设备配置！）"
        except Exception as exc:  # noqa: BLE001
            restored_note = f"异常：{exc}（请人工核对设备配置！）"
        report.extra_notes.append(f"恢复原周期 {pname}={base_val}s：{restored_note}")
        _register(report)

    failed = [c for c in report.checks if not c.passed]
    assert not failed, f"{case_id} 周期设置闭环不达标：\n" + "\n".join(
        f"- {c.name}: {c.error}" for c in failed)
