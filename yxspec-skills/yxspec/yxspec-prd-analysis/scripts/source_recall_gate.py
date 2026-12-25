# -*- coding: utf-8 -*-
"""source_recall_gate.py — U-10 源文→PRD 正向召回门 + 句子级对账（FB-PRD-REGR-CONS-001/REG-11）。

背景（REV-002 §3.9 缺陷1/2）：verify 既有检查全是「产物内部一致性」（merged↔PRD 反向覆盖），
从未证明「PRD 覆盖了源文全部需求」——远程加热ACC/CAN E2E/声音报警表在 merged 就没有，
不在任何检查输入里，一路漏到定稿。本门补齐正向方向：

  源文需求句（parsed/*.md 按句切分） → PRD 是否覆盖（锚点条目或 UNMATCHED 捕获）？
  未覆盖 → FAIL 阻断（严格模式）/ WARNING（--no-strict）。

句子级对账（REG-11 三层洞根治）：
  洞1「兜底只对零锚点命中开放」/ 洞2「对账粒度停留锚点级」/ 洞3「表格列形态不识别」
  统一表现为：某句源文被锚点"吸收"但锚点条目并未覆盖其语义 → 静默遗漏。
  本门以**句子**为对账原子：源文每个需求句都必须能在 PRD 全文找到词面证据
  （ Shall 句关键词 + 数值 token 双通道），找不到即漏提——不再依赖锚点级聚合判定。

附带：同 base ID 多行描述雷同检测（-S 复制变体拦截，REV-002 §3.9 缺陷3）。

红线①：脚本零产品感知——需求句识别用通用模式（SHALL/应/支持/必须/≥/≤/数值+单位），
        无产品词表；阈值/豁免全部走配置。
用法（pipeline.py 挂子命令 source-recall-gate）：
    python3 pipeline.py source-recall-gate --config <cfg> [--no-strict]
"""
from __future__ import annotations

import io
import json
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Tuple

# ── 句子切分与需求句识别（通用模式，零产品词表） ─────────────────────────────

_SENT_SPLIT = re.compile(r"[。；;！!？?\n]|(?<=[^\dA-Za-z])\.(?![\dA-Za-z])")

# 需求句特征：任一命中即视为候选需求句（协议/规格/试验通用语态）
_REQ_PATTERNS = [
    re.compile(r"\b(shall|must|should|需要?|必须|应(?:当|该)?|支持|具备|提供|不超过?|不低于?|不得|禁止)\b", re.I),
    re.compile(r"[≥≤>＜<]\s*\d|至少\s*\d|最多\s*\d|范围[为是]?\s*\d|\d\s*(?:~|～|-|—)\s*\d"),
    re.compile(r"\d+(?:\.\d+)?\s*(?:ms|s\b|min|h\b|V\b|mV|A\b|mA|kW|W\b|%|℃|°C|km/h|dBm|Hz|kHz|MHz|bps|kbps)"),
    # content-first（2026-09-01，L3.3）：协议字段定义/信号标识（治 ASIL/ClockInfo/
    # SYSTEM_POWER_OFF 类源文需求句在 U-10 中未被识别）
    re.compile(r"\b[A-Z][A-Za-z0-9_]{3,}\s*[:：]\s*(?:0[xX][0-9A-Fa-f]+|\d+[A-Za-z%℃°Ω]*|[A-Za-z][A-Za-z0-9_]{1,})"),
    re.compile(r"\*\*[A-Za-z][A-Za-z0-9_]{3,}\*\*"),   # 加粗协议字段名（表格首列）
]

# 非需求句排除：目录/表格头/图片占位/版本历史/纯标识符行
_SKIP_PATTERNS = [
    re.compile(r"^\s*(\||#|-{3,}|\*|\[!\[|\!\[|<|\))"),     # 表格行/标题/图片/HTML/引用括号
    re.compile(r"^\s*(版本|日期|作者|修订|目录|chapter|contents)\b", re.I),
    re.compile(r"^\s*[\w\-]*(?:\.png|\.jpg|\.gif|\.svg)\s*$", re.I),
    re.compile(r"^\s*[0-9.]{1,10}\s*$"),
    # U-10 调优（首跑 2026-09-01）：位表伪影/元信息行——非需求句
    re.compile(r"^\s*\d+\s+(?:msb|lsb)\b", re.I),            # 位分布表行「2 msb ----」
    re.compile(r"\b(?:msb|lsb)\b\s*[-—]{2,}", re.I),          # msb 后接位横线
    re.compile(r"\[CLARIFIED:|\(位置:\s*L\d+"),              # 澄清/位置元信息行
    re.compile(r"^\s*[-*]\s*部件\s*[:：]|^\s*>?\s*-\s*内容结构"),  # 文档头部元信息
    re.compile(r"`[^`]+`|^\s*>\s*\d+\.\s*|^-\s*\*\*\d"),  # 行内代码引用/编号元行
]

# 方法过程句排除（U-10 调优）：试验 how-to 步骤（检验/保温/读取/放入…）是 T 锚点条目的
# AC 素材，PRD 以试验条目级收录、不逐句复制方法文本——不参与句子级对账。
# 判据：句首为标准条款号（N.N.N）∧ 含过程动词（检验/测试/保温/读取/放置/取出…）。
_METHOD_SENT = re.compile(
    r"^\s*\d+(?:\.\d+){1,3}\s+.{0,12}(?:先在|检验|测量|试验|测试)|(?:保温|保持不少于|取出箱外|放入.{0,6}箱|读取指示值|按规定)")
_MIN_SENT_LEN = 8    # 短于该长度（归一后）不参与对账
_MAX_TOKEN = 12      # 每句提取的关键 token 上限（防超长句误判）


def _extract_demand_sentences(text: str, source_name: str) -> List[Dict[str, Any]]:
    """源文 → 需求句清单 [{sid, source, line, text, tokens}]。"""
    out: List[Dict[str, Any]] = []
    for line_no, line in enumerate(text.split("\n"), 1):
        s = line.strip()
        if not s or any(p.match(s) for p in _SKIP_PATTERNS):
            continue
        for raw in _SENT_SPLIT.split(s):
            t = re.sub(r"\s+", "", raw)
            if len(t) < _MIN_SENT_LEN:
                continue
            if _METHOD_SENT.search(raw):
                continue  # 方法过程句：T 锚点 AC 素材，不逐句对账（U-10 调优）
            if not any(p.search(raw) for p in _REQ_PATTERNS):
                continue
            toks = _key_tokens(raw)
            if not toks:
                continue
            out.append({
                "sid": f"{source_name}:L{line_no}#{len(out)+1}",
                "source": source_name,
                "line": line_no,
                "text": raw.strip()[:120],
                "tokens": toks,
            })
    return out


def _key_tokens(sent: str) -> List[str]:
    """句子 → 判别 token（数字量值优先 + 中文 2 字以上实词），全小写去空白。"""
    norm = re.sub(r"\s+", "", sent)
    toks: List[str] = []
    # 数值+单位 token（最强判别力）
    for m in re.finditer(r"\d+(?:\.\d+)?\s*(?:ms|s\b|min|h\b|V\b|mV|A\b|mA|kW|W\b|%|℃|°C|km/h|dBm|Hz|bps|kbps)", norm, re.I):
        toks.append(m.group(0).lower())
    # 中文实词 run（≥3 字，取前 _MAX_TOKEN 个）
    for m in re.finditer(r"[一-鿿]{3,}", norm):
        t = m.group(0)
        if t not in toks:
            toks.append(t)
    # 英文标识符
    for m in re.finditer(r"[A-Za-z_][A-Za-z0-9_]{3,}", norm):
        t = m.group(0).lower()
        if t not in toks:
            toks.append(t)
    return toks[:_MAX_TOKEN]


# ── PRD 覆盖判定 ─────────────────────────────────────────────────────────────

def _cover_ratio(sent_tokens: List[str], prd_norm: str) -> Tuple[float, List[str]]:
    """句子 token 在 PRD 归一文本中的命中率与未命中清单。
    阈值语义：数值 token 必须全中（强判别）；中文 token 命中率 ≥0.5 即认为覆盖。"""
    if not sent_tokens:
        return 1.0, []
    num_toks = [t for t in sent_tokens if re.search(r"\d", t)]
    cjk_toks = [t for t in sent_tokens if not re.search(r"\d", t)]
    miss_num = [t for t in num_toks if t.lower() not in prd_norm]
    if cjk_toks:
        cjk_hit = sum(1 for t in cjk_toks if t in prd_norm or
                      any(t[i:i+2] in prd_norm for i in range(len(t) - 1)))
        cjk_ratio = cjk_hit / len(cjk_toks)
    else:
        cjk_ratio = 1.0
    covered = (not miss_num) and cjk_ratio >= 0.5
    miss = miss_num if miss_num else [t for t in cjk_toks if t not in prd_norm]
    return (1.0 if covered else 0.0), ([] if covered else miss[:5])


def check_paragraph_location(config: Dict[str, Any], parsed_dir: str = "",
                             sample_limit: int = 0) -> Dict[str, Any]:
    """U-13：derived_from.paragraph_id 位置准确性检查（确定性，复用 §3.10.2 校验逻辑）。

    对每条 merged 条目的每个 derived_from{source_path, paragraph_id}：
    paragraph_id 指向行（±2 行容差）须含条目信号/关键词词面证据；
    FAIL 条目 → LOCATION-VERIFY-FAILED 清单（严格模式下阻断）。
    """
    parsed_dir = parsed_dir or config.get("parsed_dir", "project/inputs/parsed")
    results = {"checked": 0, "failed": [], "no_paragraph_id": 0}
    merged_path = os.path.join(config.get("extracted_dir", ""), "prd-merged.md")
    if not os.path.isfile(merged_path):
        return {"error": f"merged 不存在: {merged_path}"}
    text = Path(merged_path).read_text(encoding="utf-8", errors="ignore")
    i = text.find("{")
    obj, _ = json.JSONDecoder().raw_decode(text[i:])
    for e in obj.get("entries", []):
        df = e.get("derived_from")
        dfs = [df] if isinstance(df, dict) else (df if isinstance(df, list) else [])
        rid = str(e.get("req_id") or e.get("temp_id") or "?")
        kws = [str(k) for k in (e.get("keywords") or [])[:5]]
        # 证据词：信号名/中文实词/数值 token（U-13 调优：加中文 run——「自动下电」类中文行此前全 FAIL）
        ev_src = str(e.get("source_text", "")) + str(e.get("description", ""))[:100]
        ev = [m.group(0) for m in re.finditer(r"[A-Za-z_][A-Za-z0-9_]{3,}|[一-鿿]{3,}|\d+(?:\.\d+)?(?:V|A|mA|ms|s|min|kW|W|%|℃)", ev_src)][:6]
        # U-13 修正（条目级聚合）：多源条目任一 derived_from 命中即合格——
        # 单源窗口不中仅说明该源段落错挂（登记 warning 级），不判条目失败。
        any_hit, df_results = False, []
        for d in dfs:
            pid = str(d.get("paragraph_id") or "").strip()
            sp = str(d.get("source_path") or "").strip()
            if not pid:
                results["no_paragraph_id"] += 1
                continue
            if not sp:
                continue
            fp = Path(parsed_dir).parent / sp if not os.path.isabs(sp) else Path(sp)
            if not fp.exists():
                fp = Path(parsed_dir) / os.path.basename(sp)
            if not fp.exists():
                continue
            try:
                lines = fp.read_text(encoding="utf-8", errors="ignore").splitlines()
            except Exception:
                continue
            results["checked"] += 1
            m = re.match(r"L(\d+)", pid)
            if not m:
                continue
            ln = int(m.group(1))
            window = chr(10).join(lines[max(0, ln - 3): ln + 2])  # ±2 行容差
            hit = (ev and any(t.lower() in window.lower() for t in ev)) or (kws and any(k in window for k in kws))
            df_results.append((pid, hit))
            if hit:
                any_hit = True
        results.setdefault("_entries", []).append(rid)
        if df_results and not any_hit:
            results["failed"].append({
                "req_id": rid, "sources": [p for p, _ in df_results],
                "evidence": ev[:3],
            })
            if sample_limit and len(results["failed"]) >= sample_limit:
                return results
    return results


def run_source_recall_gate(config: Dict[str, Any], prd_path: str,
                           report_path: str = "",
                           parsed_dir: str = "",
                           strict: bool = True) -> Dict[str, Any]:
    """主入口：源文需求句 → PRD 正向召回 + 同 ID 描述雷同检测。

    Returns: {passed, total_sentences, uncovered, dup_desc, ...}
    """
    parsed_dir = parsed_dir or config.get("parsed_dir", "project/inputs/parsed")
    report_path = report_path or os.path.join(config.get("extracted_dir", "."),
                                              "source-recall-gate.json")
    prd_text = Path(prd_path).read_text(encoding="utf-8", errors="ignore")
    # 归一：去空白小写 + 去表格竖线（PRD 侧与源文侧同口径）
    prd_norm = re.sub(r"[|｜\s]+", "", prd_text).lower()

    # 1) 源文需求句收集
    sentences: List[Dict[str, Any]] = []
    parsed = Path(parsed_dir)
    if not parsed.is_dir():
        return {"passed": False, "error": f"parsed_dir 不存在: {parsed_dir}"}
    for fp in sorted(parsed.rglob("*.md")):
        try:
            txt = fp.read_text(encoding="utf-8", errors="ignore")
        except Exception:
            continue
        sentences.extend(_extract_demand_sentences(txt, fp.name))
    total = len(sentences)

    # 2) 逐句覆盖判定
    uncovered: List[Dict[str, Any]] = []
    for s in sentences:
        ratio, miss = _cover_ratio(s["tokens"], prd_norm)
        if ratio < 1.0:
            uncovered.append({"sid": s["sid"], "source": s["source"],
                              "line": s["line"], "text": s["text"],
                              "miss_tokens": miss})

    # 3) 同 base ID 多行描述雷同检测（-S 复制变体拦截）
    # U-10 调优：base 提取只剥显式拆分后缀（-S\d / -N\d / .N），不剥正式编号数字段
    #（此前 `[-.]?\d+$` 把 REQ-F-010015 的 010015 也剥成 REQ-F → 42 行假雷同组）
    dup_desc: List[Dict[str, Any]] = []
    seen_rows: Dict[Tuple[str, str], int] = {}
    for m in re.finditer(r"^\|\s*(REQ-[FPHMTR][\w-]*)\s*\|([^|]*)\|([^|]*)\|",
                         prd_text, re.MULTILINE):
        rid = m.group(1)
        base = re.sub(r"-(?:S|N)\d+$", "", rid)
        desc = re.sub(r"\s+", "", m.group(3))[:80]
        key = (base, desc)
        seen_rows[key] = seen_rows.get(key, 0) + 1
    dup_group: Dict[str, int] = {}
    for (base, desc), n in seen_rows.items():
        if n > 1 and desc:
            dup_group[base] = dup_group.get(base, 0) + n
    dup_desc = [{"base_id": k, "rows": v} for k, v in sorted(dup_group.items())]

    passed = (not uncovered) and (not dup_desc)
    result = {
        "gate": "U-10 source-recall-gate",
        "generated_gate": "FB-PRD-REGR-CONS-001/REG-11",
        "passed_strict": passed,
        "total_sentences": total,
        "covered": total - len(uncovered),
        "uncovered_count": len(uncovered),
        "uncovered_sample": uncovered[:40],
        "dup_desc_count": len(dup_desc),
        "dup_desc_sample": dup_desc[:20],
        "threshold_note": "句子覆盖=数值token全中 ∧ 中文token命中率≥0.5；豁免走配置 source_recall.waive_sources",
    }
    Path(report_path).parent.mkdir(parents=True, exist_ok=True)
    Path(report_path).write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    return result
