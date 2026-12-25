#!/usr/bin/env python3
"""
OTA 固件烧录 — 远程 HTTP OTA 固件烧录器（ota / C 工程）

通过 OTA REST 服务对挂在"远程工装台架"上的 C 工程 设备烧录 .mimgx 固件。
台架内部：relay 自动联动上下电驱动设备进下载模式（台架地址解析：--server > OTA_SERVER > devices.yaml）
+ DownloadShell.exe 串口烧录 + SSE 流式推送结构化 JSON 事件（{"step":...} relay 阶段 /
{"log":...} DownloadShell 行）。本脚本负责上传固件、触发烧录、解析 SSE 关键词、复测设备上线 / 版本核验。

整条链路：
    打包产物定位(_build/all.mimgx) → 上传(O-01) → 流式烧录(O-04, SSE) → 复测上线/版本(可选)
    [--auto-version]: 注入git5到APP_VERSION → 编译 → 上传 → 烧录 → 按构建唯一核验 → 恢复头文件

与 设备烧录技能 的区别：
  - 设备烧录技能      : 本机串口 + DownloadShell.exe 直刷本机 COM 口设备
  - OTA 固件烧录  : 把固件 POST 到远程台架，由远端 relay+DownloadShell 烧录

ota 平台契约（参考 project/specs/sqt-tp/peripheral_skill_capability_api.md §2.2 / §2.3）：
  - OTA 端点基址 /api/ota/*（统一端口 18000）
  - 固件格式 .mimgx（aboot 全量镜像，非 .zip）
  - SSE 推送结构化 JSON 事件（data: {"step":...}/{"log":...}/{"status":...}）；
    成功判定 = unique success_keywords 命中 ≥2（关键词从 /status 动态读取，不硬编码）
  - 烧录由服务端自动联动 relay（relay_capability_name）进下载模式，无需手动上下电
  - 0x02 基础信息帧版本字段定长 20B，APP_VERSION 超出被截断 → 版本核验用 APP_VERSION[:20] 指纹
  - MQTT 复测走 /api/ota_mqtt/devices + /messages，用 deviceId（即 IMEI，按 server 自动解析）；
    devices 无 is_online 字段，靠 last_received_dt 新鲜度判在线

用法：
    # 推荐：一键注入git5+编译+刷写+按构建唯一核验
    python ota_flash.py --server http://<ota-server>:18000 --auto-version --verify-online
    # 手动指定固件
    python ota_flash.py --server http://<ota-server>:18000 \
        --firmware project/source/app_src/_build/all.mimgx \
        --assert-imei <IMEI> --verify-online --verify-version

退出码：0=烧录成功（且复测在线/版本核验通过，若启用）；
       1=失败（含刷后版本核验不一致）；
       2=参数/前置错误（服务不可达/正忙/固件不存在）；
       3=刷前目标设备断言失败（device_mismatch，未触发烧录）。
"""

import argparse
import json
import sys
import time
import os
import re
import subprocess
from datetime import datetime
from urllib.parse import urlparse

try:
    import requests
except ImportError:
    print("ERROR: 缺少 requests 库，请 pip install requests", file=sys.stderr)
    sys.exit(2)


# ---------- 路径与常量 ----------
# repo 根 = 本脚本 .../<harness>/skills/OTA 固件烧录/scripts 上溯 4 级（.agents 与 .claude 同深）
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, *([".."] * 4)))
APP_SRC_DIR = os.path.join(REPO_ROOT, "project", "source", "app_src")
DEFAULT_HEADER_PATH = os.path.join(APP_SRC_DIR, "config", "app_version.h")


def _resolve_build_script():
    """编译脚本三级候选：环境变量 OTA_BUILD_SCRIPT → .agents 权威路径 → .claude 镜像回退。"""
    cands = [
        os.environ.get("OTA_BUILD_SCRIPT"),
        os.path.join(REPO_ROOT, ".agents", "skills", "编译验证技能", "scripts", "build_check.py"),
        os.path.join(REPO_ROOT, ".claude", "skills", "编译验证技能", "scripts", "build_check.py"),
    ]
    for c in cands:
        if c and os.path.isfile(c):
            return c
    return cands[-1]


BUILD_SCRIPT = _resolve_build_script()
DEVICES_YAML = os.path.join(REPO_ROOT, "project", "tests", "auto_test", "profiles", "devices.yaml")
FIRMWARE_PATH = os.path.join(APP_SRC_DIR, "_build", "all.mimgx")

# 实测 0x02 基础信息帧的版本子字段宽度（APP_VERSION 超出则被截断）
VER_FIELD_LEN = 20


def log(msg):
    print(msg, flush=True)


# ---------- 版本注入 / 构建 / IMEI 解析（--auto-version 流水线） ----------

def git_short5(app_src_dir=APP_SRC_DIR):
    """取 app_src HEAD 的 short hash 前 5 位（构建唯一指纹）。失败返回 None。"""
    try:
        out = subprocess.run(["git", "-C", app_src_dir, "rev-parse", "--short=7", "HEAD"],
                             capture_output=True, text=True, timeout=10)
        if out.returncode == 0:
            return out.stdout.strip()[:5]
    except Exception:
        pass
    return None


def inject_app_ver(header_path, git5):
    """把 APP_VERSION 首段（第一个 '-' 之前）替换为 git5，写入头文件。

    如 yx001-ebra7h01-000-beta0 → <git5>-ebra7h01-000-beta0。
    返回 (orig_str, new_str)；读不到 APP_VERSION 返回 (None, None)。
    """
    try:
        txt = open(header_path, "r", encoding="utf-8", newline="").read()
    except OSError as e:
        log(f"ERROR: 读不到版本头 {header_path}: {e}")
        return None, None
    m = re.search(r'(#\s*define\s+APP_VERSION\s+")([^"]+)(")', txt)
    if not m:
        log(f"ERROR: {header_path} 中未找到 #define APP_VERSION")
        return None, None
    orig = m.group(2)
    new = re.sub(r'^[^-]+', git5, orig, count=1)
    if new == orig:
        log(f"⚠ 注入后版本未变化（首段已是 {git5}?）：{orig}")
    new_txt = txt[:m.start(2)] + new + txt[m.end(2):]
    # newline="" 保留原行尾（CRLF/LF），避免污染 git diff
    open(header_path, "w", encoding="utf-8", newline="").write(new_txt)
    return orig, new


def restore_app_ver(header_path, orig_str):
    """把 APP_VERSION 恢复为 orig_str（保持头文件工作树干净，保留原行尾）。"""
    try:
        txt = open(header_path, "r", encoding="utf-8", newline="").read()
    except OSError:
        return
    m = re.search(r'(#\s*define\s+APP_VERSION\s+")([^"]+)(")', txt)
    if not m:
        return
    new_txt = txt[:m.start(2)] + orig_str + txt[m.end(2):]
    open(header_path, "w", encoding="utf-8", newline="").write(new_txt)


def run_build(timeout=900):
    """调用 build_check.py --build-all 编译固件。返回 (ok: bool, tail: str)。"""
    cmd = [sys.executable, BUILD_SCRIPT, "--build-all"]
    log(f"\n===== 编译固件（{BUILD_SCRIPT} --build-all）=====")
    try:
        p = subprocess.run(cmd, cwd=REPO_ROOT, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        return False, f"编译超时（>{timeout}s）"
    out = (p.stdout or "") + (p.stderr or "")
    lines = out.splitlines()
    tail = "\n".join(lines[-25:])
    if p.returncode != 0:
        return False, f"build_check 退出码 {p.returncode}\n{tail}"
    # build_check 自身按三层产物门控判定；returncode 0 即通过
    log(f"  编译完成（退出码 0）")
    return True, tail


def resolve_imei_by_host(server, yaml_path=DEVICES_YAML):
    """从 profiles/devices.yaml 按 server host 解析台架设备 IMEI。

    极简行解析（不引 PyYAML）：扫顶层 profile 块，取其 imei 与 mcp_base/relay_host，
    匹配 server 的 host。命中返回 imei，否则 None。
    """
    try:
        txt = open(yaml_path, encoding="utf-8").read()
    except OSError:
        return None
    host = (urlparse(server).hostname or server or "").strip()
    cur = {}
    imei = None
    for raw in txt.splitlines():
        line = raw.rstrip()
        if not line or line.lstrip().startswith("#"):
            continue
        if re.match(r'^\S', line) and line.endswith(":"):
            # 新顶层 profile 块：先判定上一块是否命中
            if cur.get("host_match"):
                imei = cur.get("imei")
            cur = {"name": line[:-1]}
            continue
        m = re.match(r'\s*([A-Za-z_]+):\s*"?([^"#]+)"?', line)
        if not m:
            continue
        k, v = m.group(1).strip(), m.group(2).strip()
        if k == "imei":
            cur["imei"] = v
        elif k in ("mcp_base", "relay_host"):
            if v == host:
                cur["host_match"] = True
    if cur.get("host_match"):
        imei = cur.get("imei")
    return imei


def resolve_server_from_yaml(yaml_path=DEVICES_YAML):
    """从 profiles/devices.yaml 首个台架块解析 OTA 服务根地址（--server 未传且无 OTA_SERVER 时兜底）。

    兼容字段：ota_server / ota（显式 OTA 地址优先）；退化用 mcp_base 的 scheme+host+18000。
    解析不到返回 None（由调用方报错，基线不内置默认台架 IP）。
    """
    try:
        txt = open(yaml_path, encoding="utf-8").read()
    except OSError:
        return None
    first_block, in_first = {}, True
    for raw in txt.splitlines():
        line = raw.rstrip()
        if not line or line.lstrip().startswith("#"):
            continue
        if re.match(r'^\S', line) and line.endswith(":"):
            if first_block:
                break  # 只看首个顶层 profile 块
            continue
        m = re.match(r'\s*([A-Za-z_]+):\s*"?([^"#]+)"?', line)
        if not m:
            continue
        first_block[m.group(1).strip()] = m.group(2).strip()
    for k in ("ota_server", "ota"):
        v = first_block.get(k)
        if v:
            return v if "://" in v else f"http://{v}"
    v = first_block.get("mcp_base")
    if v:
        try:
            u = urlparse(v if "://" in v else f"http://{v}")
            return f"http://{u.hostname}:18000"
        except Exception:
            return None
    return None


# ---------- OTA 端点（/api/ota/*） ----------

def ota_status(server, timeout=10):
    r = requests.get(f"{server}/api/ota/status", timeout=timeout)
    r.raise_for_status()
    return r.json()


def upload_firmware(server, fw_path, upload_name=None, timeout=180):
    name = upload_name or os.path.basename(fw_path)
    with open(fw_path, "rb") as f:
        files = {"file": (name, f, "application/octet-stream")}
        r = requests.post(f"{server}/api/ota/upload", files=files, timeout=timeout)
    r.raise_for_status()
    return r.json()


def flash_stream(server, filename, success_keywords, timeout=600):
    """触发 O-04 流式烧录。

    实测 O-04 SSE 推送结构化 JSON 事件（非裸文本）：
      {"status": "starting"/"success"/"done", ...}
      {"step": "power_off"/"download_mode"/"power_on"/"exit_download_mode"/"wait_port"/
               "port_ready"/"flashing"/"keyword"/"cleanup", "message": "..."}
      {"log": "<DownloadShell stdout 单行>"}
    成功判定：unique 关键词命中 ≥2（与服务端 last_result.matched 一致，去重计数）。
    兼容：若服务端改成裸文本行，回退子串匹配同样命中。

    返回 (ok: bool, msg: str, hits: int)。
    """
    url = f"{server}/api/ota/flash_stream"
    keywords = success_keywords or ("Download image success", "Everything is Ok", "Download end")
    t0 = time.time()
    matched_kws = set()                  # 去重：命中的关键词集合（成功=|set|>=2）
    last_line = ""
    err_lines = []

    def _record_kw(text):
        for kw in keywords:
            if kw in text and kw not in matched_kws:
                matched_kws.add(kw)
                return kw
        return None

    with requests.post(url, json={"filename": filename}, stream=True, timeout=timeout) as resp:
        log(f"  HTTP {resp.status_code}  content-type={resp.headers.get('content-type')}")
        if resp.status_code != 200:
            return (False, f"HTTP {resp.status_code}: {resp.text[:200]}", 0)
        for raw in resp.iter_lines(decode_unicode=True):
            if not raw:
                continue
            body = raw[6:] if raw.startswith("data: ") else raw   # 剥离 SSE 前缀
            if body == "[DONE]":
                continue
            last_line = body
            el = f"{time.time() - t0:6.1f}s"
            # 优先按 JSON 事件解析
            evt = None
            if body.startswith("{"):
                try:
                    evt = json.loads(body)
                except ValueError:
                    evt = None
            if isinstance(evt, dict):
                if "step" in evt:
                    msg = evt.get("message", "")
                    log(f"[{el}] [step] {evt.get('step')}: {msg}")
                    if evt.get("step") == "keyword":
                        kw = _record_kw(msg)
                        if kw:
                            log(f"[{el}] ✅ 关键词命中: {kw}（已命中 {sorted(matched_kws)}）")
                elif "log" in evt:
                    lt = evt.get("log", "")
                    lowerr = lt.lower()
                    if "error" in lowerr or "fail" in lowerr:
                        err_lines.append(lt)
                        log(f"[{el}] ⚠ {lt}")
                    kw = _record_kw(lt)
                    if kw:
                        log(f"[{el}] ✅ 关键词命中: {kw}（已命中 {sorted(matched_kws)}）")
                elif "status" in evt:
                    log(f"[{el}] [status] {evt.get('status')}: {evt.get('message', '')}")
            else:
                # 裸文本回退（旧式服务端）
                lowerr = body.lower()
                if "error" in lowerr or "fail" in lowerr:
                    err_lines.append(body)
                    log(f"[{el}] ⚠ {body}")
                kw = _record_kw(body)
                if kw:
                    log(f"[{el}] ✅ 关键词命中: {kw}（已命中 {sorted(matched_kws)}）")
    hits = len(matched_kws)
    if hits >= 2:
        return (True, f"关键词命中 {hits} 个 {sorted(matched_kws)}", hits)
    tail = err_lines[-3:] if err_lines else [last_line]
    return (False, f"关键词命中不足({hits}<2)；末尾: {tail}", hits)


# ---------- MQTT 端点（/api/ota_mqtt/*，复测在线 / 版本核验） ----------

def fetch_device(mqtt_base, device_id, timeout=12):
    """GET /devices → 按 deviceId 过滤目标设备。返回 (dev: dict|None, all_devs: list, err)."""
    try:
        r = requests.get(f"{mqtt_base}/api/ota_mqtt/devices", timeout=timeout)
        devs = (((r.json() or {}).get("data") or {}).get("devices")) or []
    except Exception as e:
        return None, [], str(e)
    for d in devs:
        if str(d.get("deviceId") or "") == str(device_id):
            return d, devs, None
    return None, devs, None


def _parse_dt_to_epoch(dt_str):
    """ISO8601（含时区，如 2026-08-07T21:35:51+08:00）→ epoch 秒。失败返回 None。"""
    if not dt_str:
        return None
    try:
        return datetime.fromisoformat(str(dt_str)).timestamp()
    except (ValueError, TypeError):
        return None


def query_online_device(mqtt_base, device_id, freshness=120, timeout=12):
    """查目标设备实时态。devices 无 is_online，用 last_received_dt 新鲜度判在线。

    返回 (info: dict, err: str|None)。info 含 online/deviceId/last_received_dt/age_sec。
    """
    dev, _all, err = fetch_device(mqtt_base, device_id, timeout=timeout)
    if err is not None:
        return {}, err
    if not dev:
        return {}, None
    last = dev.get("last_received_dt")
    last_ts = _parse_dt_to_epoch(last)
    age = (time.time() - last_ts) if last_ts else None
    online = bool(age is not None and age <= freshness)
    return {"deviceId": dev.get("deviceId"), "last_received_dt": last, "age_sec": age,
            "msg_count": dev.get("msg_count"), "online": online, "freshness": freshness}, None


def assert_target_imei(mqtt_base, expect_imei, freshness=300, timeout=12):
    """刷前物理断言：目标 deviceId(IMEI) 必须在 MQTT 平台有较新鲜报文（说明通电+连 broker）。

    防呆：挡住'IMEI 错/设备完全没上线/平台查不到'。局限（不掩盖）：ota MQTT 平台为共享
    broker（mqtt_server），多台架设备同列表，若物理接错下载口但期望设备也在线则挡不住
    ——那是台架侧接线问题，超出脚本可观测范围。
    返回 (ok: bool, detail: dict)。
    """
    dev, _all, err = fetch_device(mqtt_base, expect_imei, timeout=timeout)
    if err is not None:
        return False, {"reason": "platform_unreachable", "mqtt_base": mqtt_base, "error": err}
    if not dev:
        return False, {"reason": "imei_not_found", "expect": expect_imei, "mqtt_base": mqtt_base}
    last = dev.get("last_received_dt")
    last_ts = _parse_dt_to_epoch(last)
    age = (time.time() - last_ts) if last_ts else None
    if age is None or age > freshness:
        return False, {"reason": "device_stale", "expect": expect_imei,
                       "last_received_dt": last, "age_sec": age, "freshness": freshness}
    return True, {"expect": expect_imei, "deviceId": dev.get("deviceId"),
                  "last_received_dt": last, "age_sec": age, "msg_count": dev.get("msg_count")}


def verify_online(mqtt_base, device_id, wait_sec=70, poll=5, freshness=120, timeout=12):
    """复测：轮询 /devices，等设备 last_received_dt 刷新到烧录后（age ≤ freshness 判在线）。"""
    deadline = time.time() + wait_sec
    last = {}
    while time.time() < deadline:
        info, err = query_online_device(mqtt_base, device_id, freshness=freshness, timeout=timeout)
        last = info or {"error": err}
        if info.get("online"):
            return True, info
        time.sleep(poll)
    return False, last


# ---------- 版本核验 ----------

def read_app_ver_str(header_path):
    """从 app_version.h 读 #define APP_VERSION "..." 的值。找不到返回 None。"""
    try:
        txt = open(header_path, encoding="utf-8").read()
    except OSError:
        return None
    m = re.search(r'#\s*define\s+APP_VERSION\s+"([^"]+)"', txt)
    return m.group(1) if m else None


def extract_version_from_payload(payload_hex, expected_ver):
    """payload_hex → ascii 解码，定位版本指纹 expected_ver[:VER_FIELD_LEN]（适配 0x02 版本字段
    定长 20B 截断），返回该字段内容。未命中返回 None。

    帧头无关：APP_VERSION 是 ascii 串，子串搜索即可定位。设备版本字段实测 20 字节，
    超出部分被截断，故用前 VER_FIELD_LEN 字符作指纹。
    """
    try:
        raw = bytes.fromhex((payload_hex or "").strip())
    except ValueError:
        return None
    txt = raw.decode("ascii", "replace")
    fingerprint = expected_ver[:VER_FIELD_LEN]
    idx = txt.find(fingerprint)
    if idx < 0:
        return None
    # 版本字段定长（VER_FIELD_LEN）；其后紧跟下一字段（如 IMEI），读到字段宽即止，避免越界拼接
    return txt[idx:idx + VER_FIELD_LEN]


def fetch_latest_uplink(mqtt_base, device_id, msg_id="0x02", timeout=15):
    """GET /messages?msg_id=0x02&direction=UP&limit=1 取设备最新 0x02（基础信息，含版本）上行。

    0x02 为设备开机/建连首报（含 fw 版本），刷写后设备重启会重新首报 → 版本核验报文源。
    返回 (msg: dict|None, err: str|None)。msg 含 payload_hex/received_dt/parsed_data。
    """
    params = {"device_id": device_id, "msg_id": msg_id, "direction": "UP", "limit": 1}
    try:
        r = requests.get(f"{mqtt_base}/api/ota_mqtt/messages", params=params, timeout=timeout)
        msgs = (((r.json() or {}).get("data") or {}).get("messages")) or []
        return (msgs[0] if msgs else None), None
    except Exception as e:
        return None, str(e)


def verify_version(mqtt_base, device_id, expected_ver, flash_ts, wait_sec=90, poll=5, skew=10, timeout=15):
    """刷后版本核验：轮询取最新 0x02 上行，等 received_dt >= flash_ts（刷写起点，容 skew），
    再校验 payload 含版本指纹 expected_ver[:VER_FIELD_LEN]（0x02 版本字段 20B 截断适配）。
    不含 → 刷写未生效（设备跑的不是本固件）。

    返回 (ok, actual_ver, detail)。
    """
    fingerprint = expected_ver[:VER_FIELD_LEN]
    deadline = time.time() + wait_sec
    flash_floor = flash_ts - skew
    last_detail = {}
    while time.time() < deadline:
        msg, err = fetch_latest_uplink(mqtt_base, device_id, timeout=timeout)
        if err is not None:
            last_detail = {"error": err}
        elif not msg:
            last_detail = {"reason": "no_0x02_uplink"}
        else:
            recv_dt = msg.get("received_dt") or msg.get("received_at")
            recv_ts = _parse_dt_to_epoch(recv_dt)
            if recv_ts is not None and recv_ts < flash_floor:
                last_detail = {"reason": "stale_login", "received_dt": recv_dt}
            else:
                payload_hex = msg.get("payload_hex") or ""
                actual = extract_version_from_payload(payload_hex, expected_ver)
                if actual and fingerprint in actual:
                    note = "（版本字段20B截断，匹配前%d字符指纹）" % VER_FIELD_LEN if len(expected_ver) > VER_FIELD_LEN else ""
                    return True, actual + note, {"received_dt": recv_dt, "fingerprint": fingerprint}
                shown = actual or "(未解析出版本)"
                return False, shown, {"reason": "version_mismatch", "expected": expected_ver,
                                      "fingerprint": fingerprint, "received_dt": recv_dt}
        time.sleep(poll)
    return False, None, {"reason": "no_post_flash_login", "flash_ts": flash_ts, **last_detail}


def main():
    ap = argparse.ArgumentParser(description="远程 HTTP OTA 固件烧录器（ota / C 工程）")
    ap.add_argument("--server", default=None,
                    help="OTA 台架服务根地址（必填：--server > 环境变量 OTA_SERVER > "
                         "profiles/devices.yaml 首个台架；基线不随包分发默认台架 IP）")
    ap.add_argument("--firmware", help="本地固件包路径（.mimgx）；与 --use-remote 二选一")
    ap.add_argument("--use-remote", metavar="FILENAME",
                    help="直接烧录台架上已存在的固件文件名（跳过上传）")
    ap.add_argument("--upload-name", help="上传后台架上的文件名（默认取本地文件名）。建议带 git short hash 版本化命名")
    ap.add_argument("--imei", help="复测用设备 IMEI（即 ota_mqtt 的 deviceId）；不传则按 --server host "
                                   "从 profiles/devices.yaml 自动解析")
    ap.add_argument("--assert-imei", dest="assert_imei", metavar="IMEI",
                    help="刷前物理断言：烧录前查 MQTT 平台，期望 IMEI 必须有较新鲜报文，"
                         "否则退出码 3(device_mismatch) 且不触发任何烧录（防连错台架/设备未上电）")
    ap.add_argument("--mqtt-base", default=None,
                    help="复测用 OTA MQTT 服务根地址（默认同 --server，台架侧同机同端口）")
    ap.add_argument("--verify-online", action="store_true",
                    help="烧录后轮询 MQTT 平台确认设备重新上线（last_received_dt 刷新）")
    ap.add_argument("--verify-wait", type=int, default=90, help="复测在线/版本核验最长等待秒")
    ap.add_argument("--flash-timeout", type=int, default=600, help="烧录 SSE 流超时秒")
    ap.add_argument("--dry-run", action="store_true",
                    help="只做前置检查 + 上传，不触发真正烧录")
    ap.add_argument("--verify-version", action="store_true",
                    help="刷后版本核验：读 --app-ver-header 的 APP_VERSION，取刷后 0x02 校验"
                         "上报版本是否含 APP_VERSION；不含则判刷写未生效(exit 1)。建议配合 --imei")
    ap.add_argument("--app-ver-header",
                    default=DEFAULT_HEADER_PATH,
                    help="APP_VERSION 所在头文件（默认 project/source/app_src/config/app_version.h）")
    ap.add_argument("--auto-version", action="store_true",
                    help="刷写前自动注入版本：把 APP_VERSION 首段替换为 app_src git short5，"
                         "随后编译(--build-all)，用新 all.mimgx 烧录并按构建唯一核验；"
                         "默认刷后恢复原 APP_VERSION（保持工作树干净）")
    ap.add_argument("--keep-version", action="store_true",
                    help="配合 --auto-version：刷写后保留注入的 hash 版本头（不恢复），"
                         "默认是恢复原始 APP_VERSION")
    args = ap.parse_args()

    # --- 台架地址：--server > 环境变量 OTA_SERVER > profiles/devices.yaml 首个台架；均无则报错 ---
    server_src = None
    if not args.server:
        env_server = os.environ.get("OTA_SERVER", "").strip()
        if env_server:
            args.server, server_src = env_server, "环境变量 OTA_SERVER"
        else:
            yaml_server = resolve_server_from_yaml()
            if yaml_server:
                args.server, server_src = yaml_server, "profiles/devices.yaml"
            else:
                ap.error("--server 未提供，且未能从环境变量 OTA_SERVER / profiles/devices.yaml 解析台架地址"
                         "（基线不内置默认台架 IP；请显式传 --server 或配置上述来源）")
    if not args.mqtt_base:
        args.mqtt_base = args.server
    if server_src:
        log(f"  台架地址取自 {server_src}：{args.server}")

    server = args.server.rstrip("/")
    mqtt_base = args.mqtt_base.rstrip("/")

    # --- 设备 IMEI：显式 --imei 优先，否则按 server host 从 devices.yaml 自动解析 ---
    if args.imei:
        device_id = args.imei
    else:
        device_id = resolve_imei_by_host(server) or ""
        if device_id:
            log(f"  未传 --imei，按 server host 自动解析 IMEI = {device_id}（来自 profiles/devices.yaml）")
        else:
            log("  ⚠ 未传 --imei 且未能从 devices.yaml 解析（复测在线/版本核验将受限）")

    # --- 前置：OTA 服务状态 ---
    log(f"===== OTA 服务状态 @ {server} =====")
    try:
        st = ota_status(server)
    except Exception as e:
        log(f"ERROR: 无法连接 OTA 服务 {server}: {e}")
        return 2
    data = st.get("data") or {}
    if data.get("is_flashing"):
        log(f"ERROR: 服务正忙（is_flashing=true, task={data.get('current_task_id')}），稍后再试或调 /reset")
        return 2
    success_keywords = data.get("success_keywords") or []
    log(f"  is_flashing={data.get('is_flashing')}  download_port={data.get('download_port')}  "
        f"relay={data.get('relay_capability_name')}")
    log(f"  success_keywords={success_keywords}")
    lr = data.get("last_result") or {}
    log(f"  last_result: status={lr.get('status')} matched={lr.get('matched')}")

    # --- --auto-version：注入 app_src git short5 到 APP_VERSION → 编译新固件 ---
    ver_orig = None
    if args.auto_version:
        if args.use_remote:
            log("ERROR: --auto-version 与 --use-remote 互斥（auto-version 须本地编译产物烧录）")
            return 2
        git5 = git_short5()
        if not git5:
            log("ERROR: 取不到 app_src git short5，无法 --auto-version")
            return 2
        ver_orig, ver_new = inject_app_ver(args.app_ver_header, git5)
        if ver_orig is None:
            return 2
        log(f"  版本注入: {ver_orig} → {ver_new}（git5={git5}）")
        if not args.keep_version:
            # 注册退出时恢复头文件（覆盖所有 return / 异常路径），保持 app_src 工作树干净
            import atexit
            _h, _o = args.app_ver_header, ver_orig
            def _restore_ver():
                restore_app_ver(_h, _o)
                log(f"\n  [auto-version] 已恢复 APP_VERSION = {_o}（工作树保持干净）")
            atexit.register(_restore_ver)
        ok, tail = run_build()
        if not ok:
            log(f"ERROR: 编译失败:\n{tail}")
            return 2
        if not os.path.isfile(FIRMWARE_PATH):
            log(f"ERROR: 编译完成但产物不存在: {FIRMWARE_PATH}")
            return 2
        args.firmware = FIRMWARE_PATH
        if not args.upload_name:
            args.upload_name = f"all_{git5}.mimgx"
        # auto-version 的核心价值是按构建唯一核验，默认开启版本核验
        args.verify_version = True
        log(f"  使用新编译产物: {args.firmware}（上传名 {args.upload_name}，已开启 --verify-version）")

    # --- 确定要烧录的文件名 ---
    if args.use_remote:
        flash_name = args.use_remote
        # 格式护栏：DownloadShell 只认 .mimgx；传 .zip/.bin 会枚举正常但报 Err: 11（易误诊为 COM 漂移/设备冻死）
        if not flash_name.lower().endswith(".mimgx"):
            log(f"ERROR: 固件格式错误（{flash_name}）：OTA 只接受 .mimgx 全量镜像。")
            log("  .zip/.bin 会被 DownloadShell 拒(Err: 11)；台架 firmware/ 应只有 .mimgx。")
            return 2
        log(f"\n===== 使用台架已有固件: {flash_name} =====")
    else:
        if not args.firmware:
            log("ERROR: 必须提供 --firmware 或 --use-remote")
            return 2
        # 格式护栏：同上，避免错误格式默默上传后下游爆 Err: 11
        if not args.firmware.lower().endswith(".mimgx"):
            log(f"ERROR: 固件格式错误（{args.firmware}）：OTA 只接受 .mimgx 全量镜像。")
            log("  正确产物: project/source/app_src/_build/all.mimgx（python build.py --build-all）。")
            log("  .zip 是发布包，不能进 DownloadShell（会枚举正常但报 Err: 11，曾致误诊）。")
            return 2
        if not os.path.isfile(args.firmware):
            log(f"ERROR: 固件文件不存在: {args.firmware}")
            return 2
        size = os.path.getsize(args.firmware)
        flash_name = args.upload_name or os.path.basename(args.firmware)
        log(f"\n===== 上传固件 {args.firmware} ({size} bytes) → {flash_name} =====")
        try:
            up = upload_firmware(server, args.firmware, flash_name)
        except Exception as e:
            log(f"ERROR: 上传失败: {e}")
            return 1
        if not up.get("success"):
            log(f"ERROR: 上传失败: {up.get('message')}")
            return 1
        up_data = up.get("data") or {}
        up_size = up_data.get("size")
        log(f"  上传成功: {up.get('message')}  size={up_size}")
        if up_size is not None and up_size != size:
            log(f"ERROR: 上传大小不一致（本地 {size} vs 服务器 {up_size}）")
            return 1

    if args.dry_run:
        log("\n[dry-run] 跳过真正烧录。前置检查 + 上传链路验证通过。")
        return 0

    # --- 刷前物理断言（破坏性烧录前最后一道闸）---
    if args.assert_imei:
        log(f"\n===== 刷前目标设备断言 (期望 deviceId={args.assert_imei} @ {mqtt_base}) =====")
        ok, detail = assert_target_imei(mqtt_base, args.assert_imei)
        if not ok:
            log(f"  ❌ device_mismatch: {detail} —— 拒绝烧录（疑似连错台架/设备未上电），未触发任何烧录")
            return 3
        log(f"  ✅ 目标在线确认: {detail}")

    # --- 烧录 ---
    log(f"\n===== 流式烧录 {flash_name}（DownloadShell stdout → 关键词命中≥2 判成功）=====")
    flash_start_ts = time.time()
    ok, msg, hits = flash_stream(server, flash_name, success_keywords, timeout=args.flash_timeout)
    if not ok:
        log(f"\n❌ 烧录失败: {msg}")
        return 1
    log(f"\n✅ 烧录成功: {msg}")

    # --- 复测在线 ---
    if args.verify_online:
        if not device_id:
            log("\n⚠ --verify-online 需配合 --imei（deviceId），跳过复测在线")
        else:
            log(f"\n===== 复测设备上线 (deviceId={device_id}) =====")
            online, info = verify_online(mqtt_base, device_id, wait_sec=args.verify_wait)
            if online:
                log(f"  ✅ 设备已上线: {info}")
            else:
                log(f"  ⚠ 复测窗口内未确认在线（不代表烧录失败，可能平台延迟）: {info}")

    # --- 刷后版本核验（APP_VERSION 比对 0x02 上报版本）---
    if args.verify_version:
        if not device_id:
            log("\n⚠ --verify-version 需配合 --imei（deviceId），跳过版本核验")
        else:
            log(f"\n===== 刷后版本核验 (APP_VERSION @ {args.app_ver_header}) =====")
            expected = read_app_ver_str(args.app_ver_header)
            if not expected:
                log(f"  ⚠ 读不到 APP_VERSION（{args.app_ver_header} 不存在或未定义），跳过版本核验")
            else:
                log(f"  期望 APP_VERSION = {expected}")
                vok, actual, detail = verify_version(mqtt_base, device_id, expected,
                                                     flash_ts=flash_start_ts, wait_sec=args.verify_wait)
                if vok:
                    log(f"  ✅ 版本一致：刷后 0x02 上报 {actual}")
                elif detail.get("reason") == "version_mismatch":
                    log(f"  ❌ 版本不一致：刷后 0x02 上报 {actual!r}，期望含 {expected!r} → 判刷写未生效")
                    return 1
                else:
                    log(f"  ⚠ 版本核验未完成（{detail}）：窗口内未取到刷后 0x02，不代表刷写失败")
    return 0


if __name__ == "__main__":
    sys.exit(main())
