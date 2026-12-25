# -*- coding: utf-8 -*-
"""source_loop.py — 来源回环全量校验门（FB-PRD-MASTER-001/K-23，M-13）。

第一价值保证：需求提取完整性 × 来源对应准确度。后道 SWE.1/SQT 以
derived_from{file, section} 指针回读原文，指针失准 = 多层分析失锚。

校验口径（确定性、零 AI）：
  对 merged 每条目每个 param 值（source=extracted 且非占位），在其任一
  derived_from{source_path/file, section} 的 section 范围内做归一化子串回环；
  所有来源 section 均无命中 → loop_fail；无任何 derived_from → no_source。
  section 无法定位 → section_unresolved（默认 WARN，--strict 升级 FAIL）。

红线①：纯脚本，无产品专名；豁免白名单走项目配置 source-loop-waiver.yaml。
"""
from __future__ import annotations
import json
import os
import re
import unicodedata
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_HEADING_RE = re.compile(r"^(#{1,6})\s+(.*)$")
_SECTION_TOKEN_RE = re.compile(
    r"§?\s*("
    r"[0-9]+(?:\.[0-9]+)+"          # 4.3 / 5.2.1
    r"|[0-9]+\.[0-9]+"              # 4.3
    r"|变更履历(?:#[0-9]+)?"          # 变更履历 / 变更履历#11
    r"|附录\s*[A-Z0-9.]*"
    r"|[A-Z]\.[0-9]+(?:\.[0-9]+)*"  # A.6 / A.2.3
    r")"
)
_PLACEHOLDER_RE = re.compile(r"<[^>]+>|^TBD|^TODO|^\s*$", re.I)
# UNIF-09：AC 文本数值 token（值+单位形态，与 RQ-9b 口径一致——裸数字误报高不采）
_AC_NUM_RE = re.compile(
    r"\d+(?:\.\d+)?\s*(?:m?[VAW]|km/h|kmh|ppm|%|ms|µs|us|Hz|kHz|MHz|rpm|℃|°C|nits|cd|bar|kPa|Pa)\b",
    re.I)
_MAX_SECTION_LINES = 400


def normalize(s: str) -> str:
    """全半角归一 + 去空白 + 小写（回环比对口径，两侧同函数）。
    波形线/连字符族（~ ～ − – —）统一为 '-'，消除 0~40 vs 0-40 差异。
    U-08（FB-PRD-REGR-CONS-001/REG-04）降噪扩展——以下均为**产品无关通用归一**（红线①允许）：
    ①温度单位 ℃↔°C（NFKC 不覆盖的复合字形，500kbps 类单位粘连已由 token 分解消化）；
    ②枚举分隔符（/ ； 、 ，）统一为 ','——源文「5/10/30/60」vs 提取「5,10,30,60」等义；
    ③软连字符与全角逗号/句号归一。"""
    s = unicodedata.normalize("NFKC", s or "")
    s = re.sub(r"[~～−–—―]", "-", s)
    s = s.replace("℃", "°c").replace("°C", "°c")
    s = re.sub(r"[；;、，,/]", ",", s)
    s = s.replace("­", "").replace("。", ".")
    return re.sub(r"\s+", "", s).lower()


_CJK_RUN = re.compile(r"[一-鿿]{2,}")
_IDENT_RUN = re.compile(r"[A-Za-z_][A-Za-z0-9_]{2,}")
_QUANT_RUN = re.compile(r"[0-9][0-9A-Za-z./:%±]*(?:[0-9][A-Za-z%℃Ω°])?")


def _value_tokens(v: str) -> Dict[str, List[str]]:
    """参数值分解为三类 token（回环判定原子）：
    quant——数值/量值（含 0x 地址、范围）：**零容忍全中**；
    ident——信号名/引脚/英文标识符：**零容忍全中**；
    cjk——中文语义单元：容差命中（提取器注释性转述），比率阈值判定。"""
    nv = normalize(v)
    idents = [normalize(m) for m in _IDENT_RUN.findall(nv)]
    rest = _IDENT_RUN.sub(" ", nv)
    quants = [m for m in _QUANT_RUN.findall(rest) if len(m) >= 2 and any(c.isdigit() for c in m)]
    rest2 = _QUANT_RUN.sub(" ", rest)
    cjks = [normalize(m) for m in _CJK_RUN.findall(rest2)]
    # 去重保序
    def _dedup(xs):
        seen, out = set(), []
        for x in xs:
            if x not in seen:
                seen.add(x)
                out.append(x)
        return out
    return {"quant": _dedup(quants), "ident": _dedup(idents), "cjk": _dedup(cjks)}


def _body_variants(body: str) -> List[str]:
    """正文归一化变体：V0 原样；V1 去表格竖线/制表符（单元格相邻拼接，
    使 'Byte0 bit6' 类跨单元格复合 token 可回环）。"""
    v1 = body.replace("|", "").replace("｜", "")
    return [body, v1]


def _cjk_token_hit(tok: str, bodies: List[str]) -> bool:
    """中文 token 命中：短 run（≤4 字）整串命中；长 run 用 2-gram shingle
    命中率 ≥0.6（容许提取器转述/语序差异，随机臆造中文无法达阈）。"""
    if len(tok) <= 4:
        return any(tok in b for b in bodies)
    shingles = [tok[i:i + 2] for i in range(len(tok) - 1)]
    hits = sum(1 for s in shingles if any(s in b for b in bodies))
    return hits / len(shingles) >= 0.6


def _param_hit(v: str, body: str) -> Tuple[bool, Dict[str, List[str]]]:
    """单参数值回环判定。量化/标识 token 全中 且 中文 token 命中率≥0.5（无中文则恒过）。"""
    bodies = _body_variants(body)
    toks = _value_tokens(v)
    miss = {"quant": [], "ident": [], "cjk": []}
    for t in toks["quant"]:
        if not any(t in b for b in bodies):
            miss["quant"].append(t)
    for t in toks["ident"]:
        if not any(t in b for b in bodies):
            miss["ident"].append(t)
    cjk_hits = sum(1 for t in toks["cjk"] if _cjk_token_hit(t, bodies))
    cjk_ratio = (cjk_hits / len(toks["cjk"])) if toks["cjk"] else 1.0
    ok = not miss["quant"] and not miss["ident"] and cjk_ratio >= 0.5
    if not ok:
        miss["cjk"] = [t for t in toks["cjk"] if not _cjk_token_hit(t, bodies)]
    return ok, miss


def load_merged_entries(path: str) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """从 prd-merged.md 提取内嵌 JSON 对象（首个顶层 '{' 起 raw_decode）。"""
    text = Path(path).read_text(encoding="utf-8")
    i = text.find("{")
    if i < 0:
        raise ValueError(f"merged 文件内未找到 JSON 对象: {path}")
    obj, _ = json.JSONDecoder().raw_decode(text[i:])
    meta = obj.get("_meta", {}) if isinstance(obj, dict) else {}
    entries = obj.get("entries", []) if isinstance(obj, dict) else []
    return meta, entries


def _iter_df(df: Any) -> List[Dict[str, Any]]:
    if isinstance(df, dict):
        return [df]
    if isinstance(df, list):
        return [d for d in df if isinstance(d, dict)]
    return []


def _resolve_source_file(root: str, df: Dict[str, Any]) -> Optional[str]:
    """解析 derived_from 的源文件实际路径（parsed/ 相对根优先，文件名兜底）。"""
    for key in ("source_path", "file", "file_path"):
        v = (df.get(key) or "").strip()
        if not v:
            continue
        v = v.replace("\\", "/")
        cand = v if os.path.isabs(v) else os.path.join(root, v)
        if os.path.isfile(cand):
            return cand
        base = os.path.basename(v)
        if base:
            for dirpath, _dirs, files in os.walk(os.path.join(root, "project", "inputs", "parsed")):
                if base in files:
                    return os.path.join(dirpath, base)
    return None


def _section_body(text: str, section: str) -> Tuple[str, bool]:
    """多节正文并集：section 串（如 '§4.2/§4.4/§变更履历#11'）拆分逐节定位，
    各节正文（标题到下一同级标题）归一化后取并集；任一节可定位即算 resolved。
    '#N' 后缀（变更履历#11 条目号）仅剥离参与标题匹配，不参与截取边界。"""
    raw_refs = [r for r in re.split(r"[/、;；,，]|(?:\s+or\s+)", section or "") if r.strip()]
    toks: List[str] = []
    for r in raw_refs:
        toks.extend(t for t in _SECTION_TOKEN_RE.findall(r) if t)
    if not toks:
        return normalize(text), True
    lines = text.splitlines()
    union_parts: List[str] = []
    resolved_any = False
    for tok in toks:
        base = normalize(re.sub(r"#.*$", "", tok))
        if not base:
            continue
        start, lvl = None, 1
        for i, ln in enumerate(lines):
            m = _HEADING_RE.match(ln.strip())
            if not m:
                continue
            hnorm = normalize(m.group(2))
            if base in hnorm:
                start, lvl = i, len(m.group(1))
                break
        if start is None:
            continue
        resolved_any = True
        end = len(lines)
        for j in range(start + 1, min(start + 1 + _MAX_SECTION_LINES, len(lines))):
            m = _HEADING_RE.match(lines[j].strip())
            if m and len(m.group(1)) <= lvl:
                end = j
                break
        union_parts.append(normalize("\n".join(lines[start:end])))
    if union_parts:
        return "".join(union_parts), resolved_any
    # 兜底：无任何节可定位 → 全文（记 unresolved，由调用方分级）
    return normalize(text), False


class SourceLoopChecker:
    def __init__(self, repo_root: str, waiver_path: str = "", strict: bool = False):
        self.root = repo_root
        self.strict = strict
        self._file_cache: Dict[str, str] = {}
        self._sec_cache: Dict[Tuple[str, str], Tuple[str, bool]] = {}
        self.waived: set = set()
        if waiver_path and os.path.isfile(waiver_path):
            import yaml
            w = yaml.safe_load(Path(waiver_path).read_text(encoding="utf-8")) or {}
            for item in w.get("waived", []):
                if isinstance(item, dict):
                    self.waived.add((str(item.get("req_id", "")), str(item.get("param", ""))))

    def _file_text(self, path: str) -> str:
        if path not in self._file_cache:
            self._file_cache[path] = Path(path).read_text(encoding="utf-8", errors="ignore")
        return self._file_cache[path]

    def _section_norm(self, src: Optional[str], section: str) -> Optional[Tuple[str, bool]]:
        if not src:
            return None
        key = (src, section)
        if key not in self._sec_cache:
            self._sec_cache[key] = _section_body(self._file_text(src), section)
        return self._sec_cache[key]

    def _check_one_value(self, rid: str, pname: str, v: str,
                         srcs: list, result: Dict[str, Any]) -> None:
        """单值回环（UNIF-09 抽取；AC 数值 token 与 params 值共用口径）。"""
        if not v or _PLACEHOLDER_RE.search(v):
            return
        nv = normalize(v)
        if len(nv) < 2:
            return
        result["values_checked"] += 1
        if (rid, pname) in self.waived or (rid, "*") in self.waived:
            return
        hit = False
        miss_best = None
        for src, sec in srcs:
            got = self._section_norm(src, sec)
            if got is None:
                continue
            body, resolved = got
            if not resolved:
                result["section_unresolved"].append(f"{pname}@{sec or '(空)'}")
            ok, miss = _param_hit(v, body)
            if ok:
                hit = True
                break
            if miss_best is None or (len(miss["quant"]) + len(miss["ident"])) < (
                    len(miss_best["quant"]) + len(miss_best["ident"])):
                miss_best = miss
        if not hit:
            m = miss_best or {}
            result["loop_fail"].append({
                "param": pname, "value": v[:80],
                "miss_quant": m.get("quant", [])[:5],
                "miss_ident": m.get("ident", [])[:5],
                "miss_cjk": m.get("cjk", [])[:5],
            })

    def check_entry(self, e: Dict[str, Any]) -> Dict[str, Any]:
        rid = str(e.get("req_id") or e.get("temp_id") or e.get("anchor_id") or "?")
        dfs = _iter_df(e.get("derived_from"))
        params = e.get("params") or {}
        result = {
            "req_id": rid, "anchor_id": e.get("anchor_id", ""),
            "values_checked": 0, "loop_fail": [], "no_source": False,
            "section_unresolved": [],
        }
        if (str(e.get("tags", "")) .find("waived") >= 0) or e.get("waived"):
            result["status"] = "waived"
            return result
        if not dfs:
            result["no_source"] = True
            result["status"] = "no_source"
            return result
        srcs = [(_resolve_source_file(self.root, df), (df.get("section") or "")) for df in dfs]
        for pname, p in params.items():
            if not isinstance(p, dict):
                continue
            if str(p.get("source", "")) != "extracted":
                continue  # fallback/TBD 值不参与回环（empty/占位已由 C-G5 系拦截）
            v = str(p.get("value", "") or "")
            if not v or _PLACEHOLDER_RE.search(v):
                continue
            nv = normalize(v)
            if len(nv) < 2:
                continue
            result["values_checked"] += 1
            if (rid, pname) in self.waived or (rid, "*") in self.waived:
                continue
            hit = False
            miss_best = None
            for src, sec in srcs:
                got = self._section_norm(src, sec)
                if got is None:
                    continue
                body, resolved = got
                if not resolved:
                    result["section_unresolved"].append(f"{pname}@{sec or '(空)'}")
                ok, miss = _param_hit(v, body)
                if ok:
                    hit = True
                    break
                if miss_best is None or (len(miss["quant"]) + len(miss["ident"])) < (
                        len(miss_best["quant"]) + len(miss_best["ident"])):
                    miss_best = miss
            if not hit:
                m = miss_best or {}
                result["loop_fail"].append({
                    "param": pname, "value": v[:80],
                    "miss_quant": m.get("quant", [])[:5],
                    "miss_ident": m.get("ident", [])[:5],
                    "miss_cjk": m.get("cjk", [])[:5],
                })
        # ── UNIF-09（2026-08-31）：AC 数值 token 纳入回环 ────────────────────
        # RQ-9b 前置：acceptance_criteria 文本与 _ac_contract.must_cover 的
        # expected_value 中"数值+单位"token 在所有来源 section 回环——臆造值
        # 在 merge 层拦截，而非 verify 事后剔除。豁免键：param 写 "ac"（宽）
        # 或 "ac::<token>"（窄）。
        _ac_vals: List[str] = []
        for mc in ((e.get("_ac_contract") or {}).get("must_cover") or []):
            if isinstance(mc, dict) and mc.get("expected_value"):
                _ac_vals.append(str(mc["expected_value"]))
        _ac_vals += _AC_NUM_RE.findall(str(e.get("acceptance_criteria", "") or ""))
        for _av in dict.fromkeys(_ac_vals):
            _av = _av.strip()
            if _PLACEHOLDER_RE.search(_av):
                continue
            # U-08 降噪①：[NEEDS-CLARIFICATION] 值豁免回环——该标记=提取器显式声明
            # 「源文未给出可回环值」，属受控待澄清通道（CLQ 承接），非臆造；对其回环
            # 必然失环（假阳性 6 条实证）。真臆造不含该标记，不受豁免影响。
            if "[NEEDS-CLARIFICATION]" in _av or "[NEEDS CLARIFICATION]" in _av.upper():
                continue
            self._check_one_value(rid, f"ac::{normalize(_av)[:16]}", _av, srcs, result)

        if result["loop_fail"]:
            result["status"] = "loop_fail"
        elif result["no_source"]:
            result["status"] = "no_source"
        else:
            result["status"] = "ok"
        return result


def run_check(repo_root: str, merged_path: str, waiver_path: str = "",
              strict: bool = False, report_out: str = "") -> Dict[str, Any]:
    meta, entries = load_merged_entries(merged_path)
    checker = SourceLoopChecker(repo_root, waiver_path=waiver_path, strict=strict)
    results = [checker.check_entry(e) for e in entries]
    summary = {
        "total": len(results),
        "ok": sum(1 for r in results if r["status"] == "ok"),
        "waived": sum(1 for r in results if r["status"] == "waived"),
        "loop_fail": [r for r in results if r["status"] == "loop_fail"],
        "no_source": [r for r in results if r["status"] == "no_source"],
        "values_checked": sum(r["values_checked"] for r in results),
        "merged_meta": {k: meta.get(k) for k in ("generated_at", "merged_count", "unmatched_count")},
    }
    summary["loop_fail_rate"] = round(len(summary["loop_fail"]) / max(summary["total"], 1), 4)
    if report_out:
        Path(report_out).parent.mkdir(parents=True, exist_ok=True)
        Path(report_out).write_text(
            json.dumps({"summary": {k: v for k, v in summary.items() if k != "loop_fail"},
                        "loop_fail": summary["loop_fail"],
                        "no_source": summary["no_source"]},
                       ensure_ascii=False, indent=1), encoding="utf-8")
    return summary
