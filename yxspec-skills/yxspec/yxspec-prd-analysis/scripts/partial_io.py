"""partial_io.py — PRD partial 文件共享 I/O（V1.0）。

统一 partial-extract / partial-merge / prd-merged 文件的读写契约。
对齐 swe-analysis-pipeline 的 partial_io.py 职责。
"""

from __future__ import annotations
import json
import os
import re
from datetime import datetime
from pathlib import Path
from typing import Any, Dict, List, Optional

import yaml


# ── 条目字段清单 ──────────────────────────────────────────────────────────
# PRD entry 标准字段（对齐 prd.md.tpl 表格列）
ENTRY_FIELDS = [
    "req_id",           # 临时/正式编号
    "anchor_id",        # 锚点 ID（如 A-01-001，格式 [A-Z]-\d{2}-\d{3}）
    "name",             # 需求名称
    "description",      # 功能描述
    "priority",         # must / should / could
    "acceptance_criteria",  # 验收准则
    "source",           # 来源（文件+章节）
    "kb_id",            # 知识库 ID（可选）
]

# partial-extract 额外元信息字段
EXTRACT_META_FIELDS = [
    "source_file",
    "batch_id",
    "line_range",
    "match_method",     # DIRECT / MEDIUM / LOW
    "confidence",
    "params",           # 参数 {key: {value, unit, source}}
    "tags",
    "derived_from",     # [{file, section, paragraph_id}]
    "unmatched_category",  # UNMATCHED 安全网类别（F/P/H/M/T/R/UNKNOWN）；UNMATCHED 条目保留不丢弃
]


def now_ts() -> str:
    """当前时间戳 YYYY-MM-DD HH:mm:ss"""
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def load_partial_entries(file_path: str) -> List[Dict[str, Any]]:
    """加载 partial-*.md 文件中的条目列表。

    支持 YAML frontmatter 格式（--- ... ---）和纯 Markdown 格式。
    返回条目列表（每项至少含 anchor_id / name / description）。
    """
    path = Path(file_path)
    if not path.exists():
        return []

    text = path.read_text(encoding="utf-8")

    # V1.3.1: 优先直接 safe_load 完整文本。
    # 原实现用 text.split("---") 取 parts[1]，但若条目 source_text 内容含 "---"（如"申报一致性---非法互认"），
    # split 会在该处切分，导致该条目后续字段（description/derived_from 等）被截断，EQ-3 derived_from 误报。
    # PyYAML 对行首独立 "---" 才视为文档分隔；本格式仅 frontmatter 起始一个独立 "---"，无闭合符，
    # safe_load 完整文本可正确解析全部条目。
    try:
        data = yaml.safe_load(text)
        if isinstance(data, dict) and "entries" in data:
            return data["entries"]
    except yaml.YAMLError:
        pass

    # 尝试 YAML frontmatter（--- 包裹格式，len>=3）— 回退
    parts = text.split("---")
    if len(parts) >= 3:
        try:
            data = yaml.safe_load(parts[1])
            if isinstance(data, dict) and "entries" in data:
                return data["entries"]
        except yaml.YAMLError:
            pass

    # 尝试旧版 V8 直接 YAML（_meta: 开头 或 --- 开头但只有一个 ---）
    # 去掉可能的单个前导 ---
    yaml_text = text.strip()
    if yaml_text.startswith("---"):
        yaml_text = yaml_text[3:].strip()
    if yaml_text.startswith("_meta:") or yaml_text.startswith("entries:"):
        try:
            data = yaml.safe_load(yaml_text)
            if isinstance(data, dict) and "entries" in data:
                return data["entries"]
        except yaml.YAMLError:
            pass

    # 回退：按 ## 标题切分条目
    entries = []
    blocks = re.split(r"\n(?=## )", text)
    for block in blocks[1:]:  # 跳过文件标题
        entry: Dict[str, Any] = {}
        # 解析 YAML 块
        yaml_match = re.search(r"---\n(.*?)\n---", block, re.S)
        if yaml_match:
            try:
                entry = yaml.safe_load(yaml_match.group(1)) or {}
            except yaml.YAMLError:
                pass
        # 补充 Markdown key-value 字段
        for field in ENTRY_FIELDS + EXTRACT_META_FIELDS:
            if field in entry:
                continue
            m = re.search(rf"\*\*{field}\*\*:\s*(.+)", block)
            if m:
                entry[field] = m.group(1).strip()
        if entry:
            entries.append(entry)

    return entries


def write_partial_file(
    output_path: str,
    entries: List[Dict[str, Any]],
    meta: Optional[Dict[str, Any]] = None,
    title: str = "PRD Partial",
) -> None:
    """写入 partial 文件（YAML frontmatter 格式）。

    Args:
        output_path: 输出文件路径
        entries: 条目列表
        meta: 元信息（_meta 段）
        title: 文件标题
    """
    path = Path(output_path)
    path.parent.mkdir(parents=True, exist_ok=True)

    if meta is None:
        meta = {}
    meta.setdefault("generated_at", now_ts())
    meta.setdefault("entry_count", len(entries))

    output = {
        "_meta": meta,
        "entries": entries,
    }

    text = yaml.dump(output, allow_unicode=True, default_flow_style=False, sort_keys=False, width=200)

    # 添加标题注释
    header = f"# {title}\n\n"
    path.write_text(header + "---\n" + text + "\n---\n", encoding="utf-8")


def load_parse_summary(parse_summary_path: str) -> List[Dict[str, str]]:
    """从 parse-summary.md 提取文件映射表。

    返回列表：[{raw_path, sha256, file_type, size_kb, status, parsed_path}, ...]
    """
    path = Path(parse_summary_path)
    if not path.exists():
        return []

    text = path.read_text(encoding="utf-8")

    # 定位"文件映射表"章节 — 兼容中间有注释行的表格格式
    m = re.search(r"## 文件映射表\s*\n(?:>.*?\n)?\s*\n\|(.+?)\|\s*\n\|[ -]+\|.*?\n((?:\|.*\n)+)", text)
    if not m:
        # 回退：更宽松的模式
        m = re.search(r"## 文件映射表(.+?)(?=\n## |\Z)", text, re.S)
        if not m:
            return []
        section = m.group(1)
        # 提取表格行
        rows = re.findall(r"^\|(.+)\|$", section, re.M)
    else:
        rows = m.group(2).strip().split("\n")
        rows = [r.strip().strip("|") for r in rows]

    files = []
    for line in rows:
        line = line.strip().strip("|")
        cells = [c.strip() for c in line.split("|")]
        if len(cells) >= 7 and cells[4] == "success":
            # 只取 .md 文件
            parsed_path = cells[6]
            if not parsed_path.endswith(".md"):
                continue
            try:
                size_kb = float(cells[3]) if cells[3] else 0.0
            except ValueError:
                size_kb = 0.0
            files.append({
                "raw_path": cells[0],
                "sha256": cells[1],
                "file_type": cells[2],
                "size_kb": size_kb,
                "status": cells[4],
                "parsed_time": cells[5],
                "parsed_path": parsed_path,
            })

    return files


def normalize_entry_shapes(data: Dict[str, Any]) -> Dict[str, Any]:
    """RG-4(2026-08-17)：读取侧数据形态归一化（单形态假设下沉所有消费方）。

    根因：params 存在 {value,unit} dict / 裸字符串 双形态（T-DERIVED 是裸字符串），
    derived_from 存在 dict / list[dict] 双形态 —— 每个新渲染/校验分支都要重新踩一遍
    isinstance 分叉（本轮 R2.2 §7.3 英文 dump 即裸字符串形态漏处理）。
    归一化（仅读取侧，不改写盘文件）：
      - params[k] 非 dict（str/int/float/bool）→ {"value": 原值}
      - derived_from dict → [dict]
    幂等：已归一形态原样返回。
    """
    entries = data.get("entries")
    if not isinstance(entries, list):
        return data
    for e in entries:
        if not isinstance(e, dict):
            continue
        params = e.get("params")
        if isinstance(params, dict):
            for k, v in params.items():
                if not isinstance(v, dict):
                    params[k] = {"value": v}
        df = e.get("derived_from")
        if isinstance(df, dict):
            e["derived_from"] = [df]
    return data


def load_prd_merged(merged_path: str) -> Dict[str, Any]:
    """加载 prd-merged.md 文件。

    修复: 条目内容中可能含 '---'（Markdown 水平线），yaml.dump 未转义会导致
    split('---') 撕裂 YAML。将中间所有段拼接回单 YAML 文档再解析。
    RG-4(2026-08-17): 返回前统一 normalize_entry_shapes（读取侧归一化）。

    Returns:
        {_meta: {...}, entries: [...]}
    """
    path = Path(merged_path)
    if not path.exists():
        return {"_meta": {}, "entries": []}

    text = path.read_text(encoding="utf-8")
    # 优先尝试 JSON 格式（V1.1+）
    if text.strip().startswith("{") or (text.strip().startswith("#") and "{" in text[:200]):
        # 跳过注释行，找到 JSON 起始
        json_start = text.find("{")
        if json_start >= 0:
            try:
                data = json.loads(text[json_start:])
                if isinstance(data, dict) and data.get("entries"):
                    return normalize_entry_shapes(data)
            except json.JSONDecodeError:
                pass

    # 回退 YAML 格式（V1.0，可能存在 '---' 撕裂）
    parts = text.split("---")
    if len(parts) >= 3:
        # 文件格式: "# PRD Merged ...\\n\\n---\\n<YAML>\\n---\\n"
        # split 得到: [header, YAML_body, trailer] + 可能因条目内 --- 产生的额外片段
        # 将 parts[1..-1] 拼接回完整 YAML
        yaml_body = "---".join(parts[1:-1])
        try:
            data = yaml.safe_load(yaml_body)
            if isinstance(data, dict):
                entries = data.get("entries", [])
                if entries:
                    return normalize_entry_shapes(data)
        except yaml.YAMLError:
            pass
        # 回退: 尝试仅 part[1]（兼容旧版无撕裂场景）
        try:
            data = yaml.safe_load(parts[1])
            if isinstance(data, dict):
                return normalize_entry_shapes(data)
        except yaml.YAMLError:
            pass

    return {"_meta": {}, "entries": []}


# ── N23 修复：附录表格占位符确定性填充（按行标签，幂等） ──────────────────
# 根因（2026-08-07）：模板 prd.md.tpl 附录用 `<!-- AI_FILL -->` / `<!-- AI_FILL: xxx -->`
# 标记，但 verifier GQ-5 / splice N23 回填方寻找的是模板中不存在的幽灵标记
# `<!-- 由 Verifier 填充 -->` / `<!-- 由 GQ-8 填充 -->` → 回填静默 no-op，31 处残留。
# 方案 B：解析表格行、按行标签定位、用 AI_FILL 正则替换目标列单元格（与说明列天然隔离）。

# AI_FILL 占位符正则：裸形式 + 带冒号变体（`<!-- AI_FILL -->` / `<!-- AI_FILL: xxx -->`）
_AI_FILL_CELL_RE = r"<!--\s*AI_FILL\b[^>]*-->"


def fill_table_cells(text: str, section_marker: str, label_map: Dict[str, str],
                     label_col: int, target_cols: List[int],
                     values: Dict[str, List[Any]]) -> "tuple[str, int]":
    """按行标签定位表格行，替换指定列单元格的 AI_FILL 占位符（幂等）。

    Args:
        text: 全文（Markdown）。
        section_marker: 章节标题子串（如 "## A.5"、"### GQ-14 差分门禁结果"）。
        label_map: {显示标签: 规范化键}。显示标签匹配顺序：
            1) 单元格去除 `**` 后精确匹配；
            2) 单元格按 `（` 切分的前缀匹配（兼容 "DRIFT（条目数超差）" 中文括注）。
        label_col: 标签在 line.split('|') 中的索引（| A | B | → A=1, B=2）。
        target_cols: 需替换的目标列索引列表。
        values: {规范化键: 按 target_cols 顺序的替换值列表}。

    Returns:
        (新文本, 替换格数)。幂等：已填数值格无 AI_FILL → 正则 no-op。
    """
    lines = text.split("\n")
    in_section = False
    replaced = 0
    for i, line in enumerate(lines):
        if section_marker in line:
            in_section = True
            continue
        if in_section and re.match(r"^#{1,4} ", line):
            break
        if not (in_section and line.startswith("|")):
            continue
        parts = line.split("|")
        if len(parts) <= max(label_col, max(target_cols)):
            continue
        norm = parts[label_col].strip().lstrip("**").rstrip("**")
        key = label_map.get(norm)
        if key is None:
            prefix = norm.split("（")[0].strip()
            key = label_map.get(prefix)
        if key is None or key not in values:
            continue
        for c, v in zip(target_cols, values[key]):
            cell = parts[c]
            new_cell = re.sub(_AI_FILL_CELL_RE, str(v), cell)
            if new_cell != cell:
                parts[c] = new_cell
                replaced += 1
        lines[i] = "|".join(parts)
    return "\n".join(lines), replaced
