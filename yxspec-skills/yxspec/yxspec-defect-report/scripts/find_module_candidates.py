#!/usr/bin/env python3
"""find_module_candidates.py — 源码模块候选定位器（P2.2）。

映射表声明：下方 features→MOD-xxx 映射为源项目示例基线；项目侧应经 project/config 覆盖
（候选路径 project/config/defect-module-map.json，存在即优先加载），本表仅兜底。

输入测试用例的命令字面（如 0x0A00）+ 关键词（msg_type、TC 标题），
在嵌入式源码树（默认 project/source/app_src）中定位候选模块目录，
按命中得分排序返回 top-N 个模块候选。

输出模块 ID 必须对齐 SW-ARCH §6 Software Module List 的标准 MOD-xxx。
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
from collections import defaultdict
from pathlib import Path
from typing import Iterable

# ─── 中文 → 英文关键词映射表 ─────────────────────────────────────────────
CN_EN_KEYWORDS: dict[str, list[str]] = {
    "能力值": ["ability", "capability", "caps", "IOT_ABILITY"],
    "能力": ["ability", "capability"],
    "胎压": ["tpms", "tire_pressure", "tire"],
    "域名": ["domain", "host", "server_addr", "SET_GETINFO"],
    "端口": ["port"],
    "心跳": ["heartbeat", "keepalive"],
    "设防": ["guarded", "arm", "armed", "anti_theft"],
    "撤防": ["guarded", "disarm", "disarmed"],
    "上电": ["power_on", "ignition_on", "key_on"],
    "下电": ["power_off", "ignition_off", "key_off"],
    "电门": ["ignition", "ig"],
    "座桶": ["seat_bucket", "seat_lock", "trunk"],
    "寻车": ["find_car", "find_vehicle", "horn"],
    "定位": ["gps", "gnss", "location"],
    "登录": ["login", "logon", "register"],
    "状态": ["status", "state", "upload_status"],
    "车辆": ["vehicle", "car"],
    "检测": ["check", "detect"],
    "蓝牙": ["bluetooth", "ble", "bt"],
    "一线通": ["sif", "single_wire"],
    "升级": ["ota", "upgrade", "firmware"],
    "解绑": ["unbind"],
    "绑定": ["bind"],
    "锁车": ["lock", "remote_lock"],
    "控制器": ["controller", "direct_cmd", "DIRECT_CMD"],
    "透传": ["transparent", "direct_cmd", "DIRECT_CMD"],
    "指示灯": ["led", "LED", "lamp", "indicator"],
    "灯": ["led", "LED", "lamp", "indicator"],
}

# ─── SW-ARCH §6 模块元数据 ──────────────────────────────────────────────
# 字段来源：project/specs/sw-arch/sw-arch-tlc25-2026.md
# “## 6. 软件模块列表 / Software Module List”。运行时优先解析 --arch-doc，
# 避免软件架构更新后缺陷定位仍落到过期/不存在模块。
DEFAULT_ARCH_DOC = "project/specs/sw-arch/sw-arch-tlc25-2026.md"
TBD = "tbd — 待人工确认"

ARCH_MODULES: dict[str, dict] = {
    "mod-unknown": {
        "module_id": "mod-unknown",
        "arch_id": TBD,
        "module_name": TBD,
        "parent": TBD,
        "baseline_action": TBD,
        "responsibility": TBD,
        "parent_req_ids": [],
    },
}


def _resolve_arch_doc(source_root: Path, arch_doc: str | None) -> Path:
    raw = arch_doc or DEFAULT_ARCH_DOC
    p = Path(raw)
    if p.is_absolute():
        return p

    candidates = [
        Path.cwd() / p,
        source_root.parent.parent.parent / p,
        source_root.parent.parent / p,
    ]
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    return candidates[0]


def _parse_req_ids(raw: str, module_action: str) -> list[str]:
    req_ids = re.findall(r"(?:SYS|SWR)-[A-Z]+-\d+", raw)
    if req_ids:
        return req_ids
    if raw.strip() == "-" or not raw.strip():
        return [f"baseline-{module_action}"]
    return [part.strip() for part in raw.split(",") if part.strip()]


def _normalize_module_id(raw: str) -> str | None:
    """兼容 §6 新表 MOD-xxx 与 legacy 表 SW-ARCH-...-MOD-xxx。"""
    raw = raw.strip()
    if re.fullmatch(r"MOD-\d{3}", raw):
        return raw
    m = re.search(r"(MOD-\d{3})$", raw)
    if m:
        return m.group(1)
    return None


def load_arch_modules(arch_doc: Path) -> dict[str, dict]:
    """解析 SW-ARCH §6 module_catalog 表，返回标准 MOD-xxx 模块元数据。"""
    modules = dict(ARCH_MODULES)
    if not arch_doc.is_file():
        return modules

    try:
        lines = arch_doc.read_text(encoding="utf-8", errors="ignore").splitlines()
    except OSError:
        return modules

    in_block = False
    for line in lines:
        stripped = line.strip()
        if stripped == "<!-- yxspec:block:module_catalog -->":
            in_block = True
            continue
        if in_block and stripped == "<!-- yxspec:endblock:module_catalog -->":
            break
        if not in_block or not stripped.startswith("|"):
            continue
        if "module_id" in stripped or re.fullmatch(r"\|[-| :]+\|", stripped):
            continue

        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) < 6:
            continue
        raw_module_id, module_name, _layer, module_action, responsibility, parent_req_raw = cells[:6]
        module_id = _normalize_module_id(raw_module_id)
        if module_id is None:
            continue

        modules[module_id] = {
            "module_id": module_id,
            "arch_id": f"SW-ARCH-tlc25-2026-{module_id}",
            "module_name": module_name,
            "parent": "MOD-001" if module_id in {"MOD-002", "MOD-003", "MOD-004"} else "ROOT",
            "baseline_action": module_action,
            "responsibility": responsibility,
            "parent_req_ids": _parse_req_ids(parent_req_raw, module_action),
        }
    return modules


def configure_arch_modules(source_root: Path, arch_doc: str | None = None) -> None:
    """以 SW-ARCH 文档为权威刷新模块表；文档不可用时保留 mod-unknown 兜底。"""
    global ARCH_MODULES
    ARCH_MODULES = load_arch_modules(_resolve_arch_doc(source_root, arch_doc))

# ─── 模块归属推断表 ────────────────────────────────────────────────────────
# 路径片段 → SW-ARCH 标准 MOD-ID 映射。长路径优先，避免 al/c 被过早匹配。
PATH_TO_MODULE: list[tuple[str, str]] = [
    ("features/tsp/ota", "MOD-003"),
    ("features/ota_link", "MOD-003"),
    ("features/tsp_mqtt", "MOD-004"),
    ("features/tl_mqtt", "MOD-004"),  # 兼容旧源码目录名，模块名以 SW-ARCH §6 tsp_mqtt 为准
    ("features/tsp", "MOD-001"),
    ("features/eb_link", "MOD-002"),
    ("features/bms", "MOD-005"),
    ("features/bt_app", "MOD-008"),
    ("features/vcs", "MOD-006"),
    ("features/led_ctrl", "MOD-015"),
    ("features/led", "MOD-015"),
    ("features/sensor_hit", "MOD-022"),
    ("features/sensor_hit", "MOD-022"),
    ("features/gnss", "MOD-017"),
    ("features/lbs", "MOD-017"),
    ("features/alarm", "MOD-007"),
    ("features/storemgr", "MOD-012"),
    ("features/power", "MOD-020"),
    ("features/proto_485", "MOD-013"),
    ("features/proto_sif", "MOD-014"),
    ("features/proto", "MOD-014"),
    ("features/net", "MOD-018"),
    ("features/net", "MOD-018"),
    ("features/wifi", "MOD-018"),
    ("features/m2m", "MOD-019"),
    ("features/odometer", "MOD-021"),
    ("features/drv_record", "MOD-011"),
    ("features/factorytool", "MOD-010"),
    ("features/its", "MOD-009"),
    ("features/comm/uart", "MOD-023"),
    ("features/comm/sif", "MOD-024"),
    ("features/comm/rs485", "MOD-025"),
    ("features/comm/usb", "MOD-026"),
    ("common/gsm", "MOD-027"),
    ("common/filesys", "MOD-028"),
    ("common/core", "MOD-030"),
    ("common/pe_io", "MOD-033"),
    ("common/pe_io", "MOD-033"),
    ("common/dsc", "MOD-031"),
    ("common/parser", "MOD-029"),
    ("common/timer", "MOD-032"),
    ("common/storage", "MOD-034"),
    ("common/system", "MOD-035"),
    ("common/crypto", "MOD-036"),
    ("al/c/adc", "MOD-037"),
    ("al/c/can", "MOD-038"),
    ("al/c/crypto", "MOD-039"),
    ("al/c/mqtt", "MOD-048"),
    ("al/c/http", "MOD-044"),
    ("al/c/fota", "MOD-040"),
    ("al/c/gprs", "MOD-043"),
    ("al/c/i2c", "MOD-045"),
    ("al/c/lbs", "MOD-047"),
    ("al/c/nad", "MOD-049"),
    ("al/c/power", "MOD-050"),
    ("al/c/socket", "MOD-053"),
    ("al/c/sif_rev_uart", "MOD-052"),
    ("al/c/sif", "MOD-051"),
    ("al/c/system", "MOD-054"),
    ("al/c/uart", "MOD-055"),
    ("al/c/usb", "MOD-056"),
    ("al/c/gpio", "MOD-042"),
    ("al/c/fs", "MOD-041"),
    ("al/c/usernv", "MOD-057"),
]

# 关键词兜底：当源码命中路径无法准确区分或无路径命中时，用测试关键词给出业务模块候选。
KEYWORD_TO_MODULE: list[tuple[str, str]] = [
    ("IOT_ABILITY", "MOD-004"),
    ("TL_MQTT", "MOD-004"),
    ("tsp_mqtt", "MOD-004"),
    ("keepalive", "MOD-004"),
    ("heartbeat", "MOD-004"),
    ("reconnect", "MOD-004"),
    ("disconnect", "MOD-004"),
    ("mqtt_config", "MOD-004"),
    ("param_set", "MOD-004"),
    ("domain", "MOD-004"),
    ("server_addr", "MOD-004"),
    ("TL_A", "MOD-004"),
    ("TL_S", "MOD-004"),
    ("MQTT", "MOD-004"),
    ("SET_GETINFO", "MOD-012"),
    ("TPMS", "MOD-004"),
    ("OTA", "MOD-003"),
    ("DIRECT_CMD", "MOD-004"),
    ("BMS", "MOD-005"),
    ("SOC", "MOD-005"),
    ("guarded", "MOD-006"),
    ("upload_status", "MOD-006"),
    ("GNSS", "MOD-017"),
    ("GPS", "MOD-017"),
    ("RS485", "MOD-025"),
    ("SIF", "MOD-024"),
    ("USB", "MOD-026"),
    ("UART", "MOD-023"),
    ("GPRS", "MOD-027"),
    ("GSM", "MOD-027"),
    ("GPIO", "MOD-042"),
    ("ADC", "MOD-037"),
    ("LED", "MOD-015"),
    ("LAMP", "MOD-015"),
    ("INDICATOR", "MOD-015"),
]


def default_module_path(module_id: str) -> str:
    for frag, mid in PATH_TO_MODULE:
        if mid == module_id:
            return f"project/source/app_src/{frag}"
    return "tbd — 待人工确认"


def module_metadata(module_id: str) -> dict:
    meta = dict(ARCH_MODULES.get(module_id, ARCH_MODULES["mod-unknown"]))
    meta["module_id"] = module_id if module_id in ARCH_MODULES else "mod-unknown"
    meta["module_path"] = default_module_path(meta["module_id"])
    return meta


def infer_module_match(rel_path: str) -> tuple[str, str]:
    """从相对路径推断 MOD-ID 与模块目录。无匹配返回 mod-unknown。"""
    norm = rel_path.replace("\\", "/")
    for frag, mod in PATH_TO_MODULE:
        if frag in norm:
            return mod, f"project/source/app_src/{frag}"
    return "mod-unknown", "tbd — 待人工确认"


def infer_module_id(rel_path: str) -> str:
    return infer_module_match(rel_path)[0]


def cmd_hex_variants(cmd_hex: str) -> list[str]:
    """把单一 cmd_hex 展开为多种可能的源码字面。"""
    s = cmd_hex.strip()
    bare = s.lower().replace("0x", "").lstrip("0") or "0"
    bare_upper = bare.upper()
    if len(bare) <= 2:
        return [f"0x{bare_upper}", f"0x{bare}", bare_upper, bare]
    full4 = bare.zfill(4).upper()
    full4_l = full4.lower()
    short = bare_upper.lstrip("0")
    return [
        f"0x{full4}",
        f"0x{full4_l}",
        f"0x{short}",
        f"0x{short.lower()}",
        full4,
        full4_l,
        "0x" + full4[0:2] + ", 0x" + full4[2:4],
        "0x" + full4_l[0:2] + ", 0x" + full4_l[2:4],
    ]


def expand_keywords(raw_kws: Iterable[str]) -> list[str]:
    """关键词扩展：保留原词，并把中文映射到英文。"""
    out: list[str] = []
    seen: set[str] = set()
    for kw in raw_kws:
        kw = kw.strip()
        if not kw or kw in seen:
            continue
        seen.add(kw)
        out.append(kw)
        for cn, en_list in CN_EN_KEYWORDS.items():
            if cn in kw:
                for en in en_list:
                    if en not in seen:
                        seen.add(en)
                        out.append(en)
    return out


def grep_term(source_root: Path, term: str) -> list[Path]:
    """用 grep -rl 在源码树搜单个词。返回匹配文件 Path 列表。"""
    if not term:
        return []
    try:
        proc = subprocess.run(
            [
                "grep", "-rlFI",
                "--include=*.c", "--include=*.h",
                "--exclude-dir=_build",
                "--exclude-dir=_temp",
                "--exclude-dir=.git",
                term, str(source_root),
            ],
            capture_output=True,
            text=True,
            encoding='utf-8',
            timeout=15,
        )
    except (subprocess.SubprocessError, FileNotFoundError):
        return []
    if proc.returncode not in (0, 1):
        return []
    return [Path(p) for p in proc.stdout.splitlines() if p.strip()]


def _add_keyword_fallback(
    module_acc: dict[str, dict],
    weighted_terms: list[tuple[str, float]],
    source_root: Path,
) -> None:
    joined = ",".join(term for term, _ in weighted_terms).upper()
    for keyword, module_id in KEYWORD_TO_MODULE:
        if keyword.upper() not in joined:
            continue
        entry = module_acc.setdefault(module_id, {
            **module_metadata(module_id),
            "hit_terms": set(),
            "score": 0.0,
        })
        entry.setdefault("module_path", default_module_path(module_id))
        entry["hit_terms"].add(keyword)
        entry["score"] += 0.35


def probe(
    source_root: Path,
    cmd_hex: str | None = None,
    keywords: list[str] | None = None,
    top: int = 3,
    arch_doc: str | None = None,
) -> list[dict]:
    """主入口。返回 top-N 个候选模块（按 score 降序）。"""
    if not source_root.is_dir():
        return []

    configure_arch_modules(source_root, arch_doc)

    weighted_terms: list[tuple[str, float]] = []
    if cmd_hex:
        for v in cmd_hex_variants(cmd_hex):
            weighted_terms.append((v, 1.5))
    if keywords:
        for kw in expand_keywords(keywords):
            is_cn = any("一" <= ch <= "鿿" for ch in kw)
            weighted_terms.append((kw, 0.5 if is_cn else 1.0))

    file_score: dict[Path, float] = defaultdict(float)
    file_terms: dict[Path, set[str]] = defaultdict(set)
    for term, weight in weighted_terms:
        for hit_path in grep_term(source_root, term):
            file_score[hit_path] += weight
            file_terms[hit_path].add(term)

    cwd = Path(os.getcwd())
    module_acc: dict[str, dict] = {}
    for path, raw_score in file_score.items():
        try:
            rel = os.path.relpath(path, start=cwd)
        except ValueError:
            rel = str(path)
        rel = rel.replace("\\", "/")
        try:
            source_rel = os.path.relpath(path, start=source_root.parent.parent.parent)
            source_rel = source_rel.replace("\\", "/")
            if source_rel.startswith(".."):
                source_rel = rel
        except ValueError:
            source_rel = rel
        depth = max(1, rel.count("/"))
        norm_score = raw_score / depth
        mod_id, module_path = infer_module_match(rel)
        if mod_id == "mod-unknown":
            mod_id, module_path = infer_module_match(source_rel)
        entry = module_acc.setdefault(mod_id, {
            **module_metadata(mod_id),
            "hit_terms": set(),
            "score": 0.0,
        })
        if module_path != "tbd — 待人工确认":
            entry["module_path"] = module_path
        entry["hit_terms"].update(file_terms[path])
        entry["score"] += norm_score

    _add_keyword_fallback(module_acc, weighted_terms, source_root)

    if not module_acc:
        return []

    results = list(module_acc.values())
    results.sort(key=lambda x: x["score"], reverse=True)
    results = results[:top]
    for entry in results:
        entry["hit_terms"] = sorted(entry["hit_terms"])
        entry["module_path"] = entry.get("module_path") or default_module_path(entry.get("module_id", "mod-unknown"))
        entry["score"] = round(entry["score"], 3)
        if entry["score"] >= 2.0 and len(entry["hit_terms"]) >= 2:
            entry["confidence"] = "high"
        elif entry["score"] >= 0.8:
            entry["confidence"] = "medium"
        else:
            entry["confidence"] = "low"
    return results


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("--source-root", required=True, help="嵌入式源码根目录（如 project/source/app_src）")
    ap.add_argument("--cmd-hex", default=None, help="测试命令码（如 0x0A00）")
    ap.add_argument("--keywords", default="", help="逗号分隔关键词列表（中英混合均可）")
    ap.add_argument("--top", type=int, default=3, help="返回候选模块数上限（默认 3）")
    ap.add_argument("--arch-doc", default=DEFAULT_ARCH_DOC, help="SW-ARCH 文档路径，用于解析 §6 标准模块列表")
    ap.add_argument("--pretty", action="store_true", help="输出格式化 JSON（默认紧凑）")
    args = ap.parse_args()

    kws = [k.strip() for k in args.keywords.split(",") if k.strip()]
    source_root = Path(args.source_root).resolve()
    results = probe(source_root, cmd_hex=args.cmd_hex, keywords=kws, top=args.top, arch_doc=args.arch_doc)

    if args.pretty:
        json.dump(results, sys.stdout, ensure_ascii=False, indent=2)
    else:
        json.dump(results, sys.stdout, ensure_ascii=False)
    sys.stdout.write("\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
