"""batch_plan.py — 确定性分批调度（V2.0 锚点线）。

替代 yxspec-prd-plan AI Worker 的 Step 3~6。
从 parse-summary.md 读取文件清单，按大小/行数确定性分批，
基于锚点模板（anchor-templates）keywords 预估涉及锚点类别（category），
输出 batch-plan.yaml（供 gen-briefs + merge + generate 消费）。
"""

from __future__ import annotations
import glob as _glob
import os
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import json
import yaml

import anchor_index
import partial_io


# ── 版本/日期提取 ─────────────────────────────────────────────────────────
_VERSION_PATTERNS = [
    re.compile(r"V(\d+(?:\.\d+)*)", re.I),
    re.compile(r"A(\d+(?:\.\d+)*)", re.I),
    re.compile(r"GB[ _](\d{4})"),
    re.compile(r"Q/[A-Z]+ \d+-(\d{4})"),
    re.compile(r"(\d{4})(\d{2})(\d{2})"),
    re.compile(r"(\d{4})-(\d{2})-(\d{2})"),
]


def _extract_version(filename: str) -> str:
    """从文件名提取版本号。"""
    for pat in _VERSION_PATTERNS[:4]:
        m = pat.search(filename)
        if m:
            return m.group(0).replace("_", "")
    return ""


def _extract_date(filename: str) -> str:
    """从文件名提取日期 YYYY-MM-DD 或 YYYYMMDD。"""
    for pat in _VERSION_PATTERNS[4:]:
        m = pat.search(filename)
        if m:
            groups = m.groups()
            if len(groups) == 3:
                return f"{groups[0]}-{groups[1]}-{groups[2]}"
            elif len(groups) == 1:
                return groups[0]
    return ""


def _count_lines(file_path: str) -> int:
    """快速统计文件行数。"""
    try:
        with open(file_path, encoding="utf-8", errors="ignore") as f:
            return sum(1 for _ in f)
    except OSError:
        return 0


def _classify_source(file_path: str, source_catalog: Optional[Dict] = None) -> Tuple[str, str]:
    """文件分类：source_type / value_authority。

    R-A5(2026-08-17)：① 项目 source-catalog（glob 映射，项目自维护）优先——原 catalog 参数
    是死参从未接线；② 默认词表仅保留产品无关通用词（删除"定位终端/线束要求"等项目文件名，
    换客户命名习惯不再改框架代码）。项目特有目录→类型映射一律走 catalog。

    Returns:
        (source_type, value_authority)
        source_type: regulatory / customer_spec / development_agreement / enterprise_standard / unknown
        value_authority: DEFINITIVE / PRIMARY / SECONDARY / UNKNOWN
    """
    import fnmatch as _fnm
    path_norm = file_path.replace("\\", "/")
    path_lower = path_norm.lower()

    # 项目 catalog 优先（source_priority_order[].globs 逐 rank 匹配）
    if isinstance(source_catalog, dict):
        for ent in source_catalog.get("source_priority_order", []) or []:
            for g in (ent.get("globs") or []):
                g_norm = str(g).replace("\\", "/")
                if (g_norm in path_norm
                        or _fnm.fnmatch(path_norm, "*" + g_norm)
                        or _fnm.fnmatch(os.path.basename(path_norm), g_norm)):
                    return ent.get("type", "unknown"), ent.get("value_authority", "UNKNOWN")

    # 通用默认词（产品无关：文档类别词，非项目文件名）
    if any(kw in path_lower for kw in ["gb_", "gb/", "gb17761", "gb/t", "法规", "标准/q"]):
        return "regulatory", "DEFINITIVE"
    if any(kw in path_lower for kw in ["产品规格书", "技术规格书", "specification"]):
        return "customer_spec", "PRIMARY"
    if any(kw in path_lower for kw in ["协议", "protocol"]):
        return "development_agreement", "SECONDARY"
    if "企业标准" in path_lower:
        return "enterprise_standard", "PRIMARY"
    return "unknown", "UNKNOWN"


# FB-PRD-MASTER-001/K-11（源 R-05）：extraction_mode 分派规则——文档类别词仅产品无关
# 通用词（协议/法规/规范），项目特有路由走 config extract.extraction_mode_rules 覆盖。
_DEFAULT_EXTRACTION_MODE_RULES = [
    {"pattern_keywords": ["协议", "protocol"], "mode": "protocol_behavioral"},
    {"pattern_keywords": ["法规", "gb_", "gb/t", "标准"], "mode": "regulatory_exact"},
]


def _classify_extraction_mode(file_path: str,
                              mode_rules: Optional[List[Dict]] = None) -> str:
    """按 config 规则（优先）或框架通用默认规则分派提取模式。"""
    path_lower = file_path.replace("\\", "/").lower()
    for rules in (mode_rules or []) or []:
        for kw in rules.get("pattern_keywords") or []:
            if str(kw).lower() in path_lower:
                return str(rules.get("mode", "spec_full"))
    for rules in _DEFAULT_EXTRACTION_MODE_RULES:
        for kw in rules["pattern_keywords"]:
            if kw in path_lower:
                return rules["mode"]
    return "spec_full"


def _dedup_and_split_duplicates(
    batches: List[Dict[str, Any]],
    max_lines_per_batch: int = 1500,
) -> None:
    """检测并修复同文件全量重复批次（V1.1 新增）。

    规则：
    1. 发现同一 file_path 出现 >=2 次且 line_range 均为 null → 全量重复
    2. 保留第一个批次，将其余重复批次替换为该文件的行范围分段
    3. 协议文件（文件名含"协议"）自动按行范围分片，每个分段独立提取
    """
    from collections import defaultdict

    # 建立 file_path → [batch_index, ...] 索引
    file_index: Dict[str, List[int]] = defaultdict(list)
    for i, b in enumerate(batches):
        fp = b.get("file_path", "")
        if fp:
            file_index[fp].append(i)

    replacements: Dict[int, List[Dict[str, Any]]] = {}
    remove_indices: List[int] = []

    for fp, indices in file_index.items():
        if len(indices) <= 1:
            continue

        # 检查是否全部为全量批次（line_range == null）
        all_full = all(batches[i].get("line_range") is None for i in indices)
        if not all_full:
            continue

        # 判定是否为协议文件（按文件名关键词）
        file_name = os.path.basename(fp)
        is_protocol = any(kw in file_name for kw in ["协议", "MQTT", "protocol"])

        total_lines = batches[indices[0]]["total_lines"]

        if is_protocol and total_lines > max_lines_per_batch:
            # 协议文件：按行范围分段，替代全量重复
            chunk_size = max_lines_per_batch
            new_chunks: List[Dict[str, Any]] = []
            prev_bid = None
            for start in range(1, total_lines + 1, chunk_size):
                end = min(start + chunk_size - 1, total_lines)
                new_chunks.append({
                    "batch_id": "",  # 稍后统一编号
                    "file_path": fp,
                    "line_range": f"L{start}-{end}",
                    "size_kb": round(batches[indices[0]]["size_kb"] * (end - start + 1) / total_lines, 1),
                    "total_lines": end - start + 1,
                    "prev_batch": prev_bid,
                    "source_type": batches[indices[0]]["source_type"],
                    "value_authority": batches[indices[0]]["value_authority"],
                    "doc_version": batches[indices[0]].get("doc_version", ""),
                    "doc_date": batches[indices[0]].get("doc_date", ""),
                })
                prev_bid = None  # 行范围分段间取消 prev_batch 链
            # 记录替换
            for idx in indices[1:]:
                remove_indices.append(idx)
            replacements[indices[0]] = new_chunks
        else:
            # 非协议文件：仅保留第一个，其余标记删除
            for idx in indices[1:]:
                remove_indices.append(idx)

    if not replacements and not remove_indices:
        return

    # 应用替换和删除（从后往前处理以保持索引稳定）
    result: List[Dict[str, Any]] = []
    skip_set = set(remove_indices)
    for i, b in enumerate(batches):
        if i in skip_set:
            continue
        if i in replacements:
            result.append(b)  # 保留第一个
            result.extend(replacements[i])  # 追加分段
        else:
            result.append(b)

    # 重新编号
    for idx, b in enumerate(result):
        b["batch_id"] = f"{idx + 1:02d}"

    batches[:] = result


# ── R10④(2026-08-17)：协议纯数据表前置剔除（试点，config extract.skip_data_tables 默认 false）──
# 判定（保守，防误伤 A.5 类"状态位+行为触发"混合表）：
#   ① markdown 表块（连续 | 行）≥8 行体；
#   ② 表头列名全部为结构字段（字段/名称/长度/偏移/字节/位/取值/说明/备注/单位/最小/最大/
#      分辨率/系数/枚举/name/len/offset/byte/bit/value/desc/min/max/unit/scale/data …）；
#   ③ 表体无任何行为动词（SHALL/须/应/禁止/不得/必须/支持/上报/发送/接收/处理/执行/TBOX/终端/模块/触发/告警）。
# 三条全中 → 纯数据表，整块列入 skip_ranges（worker 跳读）；落盘 extraction_skipped.json 可审计。

_STRUCT_HDR_TOKENS = {
    "字段", "字段名", "名称", "参数", "长度", "字节数", "偏移", "起始字节", "字节", "位", "比特",
    "取值", "取值范围", "值", "说明", "备注", "描述", "单位", "最小", "最大", "分辨率", "系数",
    "偏移量", "精度", "数据类型", "类型", "枚举", "默认值", "序号", "数据长度", "报文",
    "name", "len", "length", "offset", "byte", "bit", "value", "desc", "min", "max",
    "unit", "scale", "data", "type", "size", "range", "default",
}
_BEHAVIOR_WORDS = (
    "SHALL", "shall", "须", "应", "禁止", "不得", "必须", "支持", "上报", "发送", "接收",
    "处理", "执行", "TBOX", "终端", "模块", "触发", "告警", "报警", "响应", "请求", "检测",
)


def _hdr_is_structural(hdr_cells: List[str]) -> bool:
    cells = [c.strip().lower() for c in hdr_cells if c.strip()]
    return bool(cells) and all(
        any(tok == c or tok in c or c in tok for tok in _STRUCT_HDR_TOKENS)
        for c in cells
    )


def detect_pure_data_tables(lines: List[str], min_rows: int = 8) -> List[Dict[str, Any]]:
    """扫描文本行，返回纯数据表块 [{start, end, header}]（1-based 含首尾）。"""
    skips: List[Dict[str, Any]] = []
    i = 0
    n = len(lines)
    while i < n:
        if lines[i].lstrip().startswith("|"):
            j = i
            while j < n and lines[j].lstrip().startswith("|"):
                j += 1
            block = lines[i:j]
            body = [b for b in block[2:]] if len(block) > 2 else []
            if len(body) >= min_rows and len(block) >= 3:
                hdr_cells = [c for c in block[0].strip().strip("|").split("|")]
                if _hdr_is_structural(hdr_cells):
                    blob = "\n".join(body)
                    if not any(w in blob for w in _BEHAVIOR_WORDS):
                        skips.append({"start": i + 1, "end": j,
                                      "header": block[0].strip()[:60], "rows": len(body)})
            i = j
        else:
            i += 1
    return skips


def _sha256_of(path: str) -> str:
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _relocate_parsed_file(parsed_dir: str, entry: Dict[str, Any]) -> Optional[str]:
    """FB-PRD-MASTER-001/K-01（源 R-01）：parse-summary 登记路径失效时按文件名(+sha)递归重定位。

    返回实际存在的路径；无法唯一确定时返回 None（由调用方记账并 fail-fast）。
    红线①：本函数不含任何产品专名，文件名一律来自 parse-summary 数据。
    """
    fname = os.path.basename(entry.get("parsed_path", "") or "")
    if not fname:
        return None
    hits = [p for p in _glob.glob(os.path.join(parsed_dir, "**", fname), recursive=True)
            if os.path.isfile(p)]
    if not hits:
        return None
    if len(hits) == 1:
        return hits[0]
    sha = (entry.get("sha256") or "").lower()
    if sha:
        for p in hits:
            try:
                if _sha256_of(p).lower() == sha:
                    return p
            except OSError:
                continue
    return None


def gen_batch_plan(
    parse_summary_path: str,
    anchor_templates_dir: str,
    product_type: str,
    parsed_dir: str,
    out_path: str,
    max_lines_per_batch: int = 1500,
    source_catalog_path: Optional[str] = None,
    skip_data_tables: bool = False,
    mode_rules: Optional[List[Dict]] = None,
) -> Dict[str, Any]:
    """确定性生成 batch-plan.yaml。

    Args:
        parse_summary_path: parse-summary.md 路径
        anchor_templates_dir: 锚点模板目录（@pkg/templates/anchor-templates）
        product_type: 产品形态族（tbox/bcm/ic，选功能锚点模板）
        parsed_dir: parsed/ 目录
        out_path: 输出 batch-plan.yaml 路径
        max_lines_per_batch: 每 batch 最大行数
        source_catalog_path: source-catalog.yaml 路径（可选）

    Returns:
        batch-plan 字典（同时写入 YAML 文件）
    """
    # 1. 加载锚点模板（模板只读，无项目级追加/覆盖路径）
    anchor_idx, kw_index, domains, _anchor_meta = anchor_index.load_anchor_templates(
        anchor_templates_dir, product_type
    )

    # 2. 加载文件清单
    files = partial_io.load_parse_summary(parse_summary_path)
    if not files:
        raise ValueError(f"parse-summary 无有效 .md 文件：{parse_summary_path}")

    # R-A5(2026-08-17)：项目 source-catalog 接线（原 source_catalog_path 为死参）——
    # 项目目录→类型/权威 glob 映射进项目配置，框架默认词表只留产品无关通用词
    _src_catalog: Optional[Dict[str, Any]] = None
    if source_catalog_path and os.path.exists(source_catalog_path):
        try:
            _src_catalog = yaml.safe_load(Path(source_catalog_path).read_text(encoding="utf-8"))
        except yaml.YAMLError:
            _src_catalog = None

    # 3. 文件分批
    # FB-PRD-MASTER-001/K-01（源 R-01）：禁止静默丢文件——路径失效先重定位，
    # 重定位失败入 skipped_files 账目，由 cmd_gen_batch_plan 据此非零退出。
    batches: List[Dict[str, Any]] = []
    batch_id = 1
    relocated_files: List[Dict[str, str]] = []
    skipped_files: List[Dict[str, str]] = []
    resolved_paths: List[str] = []

    for f in sorted(files, key=lambda x: -x["size_kb"]):  # 大文件优先
        parsed_full = str(Path(parsed_dir) / f["parsed_path"])
        if not os.path.exists(parsed_full):
            relocated = _relocate_parsed_file(parsed_dir, f)
            if relocated:
                relocated_files.append({
                    "registered_path": f["parsed_path"],
                    "actual_path": relocated,
                    "file_name": os.path.basename(f["parsed_path"]),
                })
                parsed_full = relocated
            else:
                skipped_files.append({
                    "raw_path": f.get("raw_path", ""),
                    "parsed_path": f.get("parsed_path", ""),
                    "sha256": f.get("sha256", ""),
                    "reason": "path-not-found-and-relocate-failed",
                })
                continue

        total_lines = _count_lines(parsed_full)
        resolved_paths.append(os.path.normpath(parsed_full))
        file_name = os.path.basename(f["parsed_path"])
        source_type, value_authority = _classify_source(parsed_full, source_catalog=_src_catalog)
        # K-11（R-05）：每文件提取模式分派（protocol_behavioral / regulatory_exact / spec_full）
        extraction_mode = _classify_extraction_mode(parsed_full, mode_rules=mode_rules)
        doc_version = _extract_version(file_name)
        doc_date = _extract_date(file_name)

        if total_lines <= max_lines_per_batch:
            # 单文件单 batch
            batches.append({
                "batch_id": f"{batch_id:02d}",
                "file_path": parsed_full,
                "line_range": None,
                "size_kb": f["size_kb"],
                "total_lines": total_lines,
                "prev_batch": None,
                "source_type": source_type,
                "extraction_mode": extraction_mode,
                "value_authority": value_authority,
                "doc_version": doc_version,
                "doc_date": doc_date,
            })
            batch_id += 1
        else:
            # 大文件拆分
            prev_bid = None
            for start in range(1, total_lines + 1, max_lines_per_batch):
                end = min(start + max_lines_per_batch - 1, total_lines)
                cur_bid = f"{batch_id:02d}"
                batches.append({
                    "batch_id": cur_bid,
                    "file_path": parsed_full,
                    "line_range": f"L{start}-{end}",
                    "size_kb": round(f["size_kb"] * (end - start + 1) / total_lines, 1),
                    "total_lines": end - start + 1,
                    "prev_batch": prev_bid,
                    "source_type": source_type,
                    "extraction_mode": extraction_mode,
                    "value_authority": value_authority,
                    "doc_version": doc_version,
                    "doc_date": doc_date,
                })
                prev_bid = cur_bid
                batch_id += 1

    # 3b. 去重合并：检测同文件全量重复批次，合并后按行范围分段
    _dedup_and_split_duplicates(batches, max_lines_per_batch)

    # 4. 编号预分配（六类全量）
    numbering: Dict[str, Dict] = {}
    type_order = ["F", "P", "H", "M", "T", "R"]

    for tc in type_order:
        tc_domains = [d for d in domains if d["type_code"] == tc]
        if not tc_domains:
            continue
        numbering[tc] = {}
        # 锚点线：fc = 类别 id（domain_code，如 "01"），模板内每 type 唯一，无自动递增逻辑
        for d in sorted(tc_domains, key=lambda x: str(x["domain_code"])):
            fc = str(d["domain_code"])
            # FB-PRD-MAND-001：估算基准改全锚点数（mandatory 消费清零）
            anchors_count = sum(
                1 for _aid, e in anchor_idx.items()
                if e["type_code"] == tc and e["domain"] == d["domain_code"]
            )
            est = max(1, int(anchors_count * 0.8))
            numbering[tc][f"{d['domain_code']}(fc={fc})"] = {
                "anchors_count": anchors_count,
                "estimated": est,
                "range": f"REQ-{tc}-{fc}0001~{est:04d}",
            }

    total_estimated = sum(
        v["estimated"]
        for tc_data in numbering.values()
        for v in tc_data.values()
    )

    # 4z. R10④：纯数据表前置剔除（试点开关 skip_data_tables，默认 False）
    if skip_data_tables:
        for b in batches:
            try:
                _lines = Path(b["file_path"]).read_text(encoding="utf-8", errors="ignore").split("\n")
                _lo, _hi = 1, len(_lines)
                if b.get("line_range"):
                    _m = re.match(r"L(\d+)-(\d+)", b["line_range"])
                    if _m:
                        _lo, _hi = int(_m.group(1)), int(_m.group(2))
                _skips = [s for s in detect_pure_data_tables(_lines)
                          if not (s["end"] < _lo or s["start"] > _hi)]
                if _skips:
                    b["skip_ranges"] = [f"L{s['start']}-L{s['end']}" for s in _skips]
            except Exception:
                continue
        _skipped_report = [
            {"file": b["file_path"], "batch": b["batch_id"],
             "skip_ranges": b.get("skip_ranges", [])}
            for b in batches if b.get("skip_ranges")
        ]
        _sk_path = Path(out_path).parent / "extraction_skipped.json"
        _sk_path.write_text(json.dumps({
            "generated_at": partial_io.now_ts(),
            "note": "R10④ 纯数据表前置剔除清单（可审计；判定=结构字段表头+无行为动词+≥8行）",
            "files": _skipped_report,
        }, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"  [R10-4] skip_data_tables=ON: {len(_skipped_report)}/{len(batches)} 批次含剔除段"
              f" -> {_sk_path.name}")

    # 5. 组装输出
    # K-01 对账断言：实际解析成功的文件路径 vs 真正入批的批次文件路径
    batched_paths = {os.path.normpath(b["file_path"]) for b in batches}
    missing_from_batch = sorted(p for p in resolved_paths if p not in batched_paths)

    batch_plan = {
        "anchor_templates": anchor_templates_dir,
        "product_type": product_type,
        "total_files": len(files),
        "batched_file_count": len(batched_paths),
        "relocated_files": relocated_files,
        "skipped_files": skipped_files,
        "missing_from_batch": missing_from_batch,
        "total_batches": len(batches),
        "total_estimated": total_estimated,
        "project_meta": {
            "customer_name": _try_customer_name(),
            "product_name": _try_product_name(),
            "product_model": _try_product_model(),
            "project_id": _try_project_id(),
            "author": "YXSpec PRD V1 Pipeline",
            "parent_doc": _try_parent_doc(),   # UF-20260921-001：原为硬编码 ""
        },
        "batches": batches,
        "numbering": numbering,
        "type_summary": {
            tc: {
                "domains": len(numbering.get(tc, {})),
                "anchors": sum(
                    v["anchors_count"] for v in numbering.get(tc, {}).values()
                ),
                "estimated": sum(
                    v["estimated"] for v in numbering.get(tc, {}).values()
                ),
            }
            for tc in type_order if tc in numbering
        },
        "_meta": {
            "plan_gate": {
                "passed": True,
                "checks": {},
                "warnings": [],
            },
        },
    }

    # 写入
    out_file = Path(out_path)
    out_file.parent.mkdir(parents=True, exist_ok=True)
    yaml_text = yaml.dump(batch_plan, allow_unicode=True, default_flow_style=False, sort_keys=False, width=200)
    out_file.write_text(
        f"# PRD Extract Worker 分批调度计划\n"
        f"# 生成时间: {partial_io.now_ts()}\n"
        f"# 锚点模板: {anchor_templates_dir}（product_type={product_type}）\n\n"
        f"{yaml_text}",
        encoding="utf-8",
    )

    return batch_plan


def _try_project_id() -> str:
    """尝试从 yxspec.json 获取项目标识。"""
    try:
        import json
        data = json.loads(Path("project/config/yxspec.json").read_text(encoding="utf-8"))
        return data.get("spec_id", "PRJ-PENDING")
    except Exception:
        return "PRJ-PENDING"


# 联调修复(F1): project_meta 从 prd-pipeline-config.yaml 读取，避免硬编码 PENDING 占位符
# 导致 OI-001/002/003 必带占位符触发 RQ-6b FAIL。读取失败回退占位符 + 由 Block A worker 登记 OI。
_CONFIG_PATHS = [
    Path("project/inputs/clarify/prd/prd-pipeline-config.yaml"),
]


def _load_pipeline_config() -> dict:
    """读取 prd-pipeline-config.yaml（约定路径），失败返回空 dict。"""
    for p in _CONFIG_PATHS:
        if p.exists():
            try:
                import yaml as _yaml
                return _yaml.safe_load(p.read_text(encoding="utf-8")) or {}
            except Exception:
                return {}
    return {}


def _try_customer_name() -> str:
    cfg = _load_pipeline_config()
    v = cfg.get("customer_name")
    return v if v else "[CUSTOMER-PENDING]"


def _try_product_name() -> str:
    cfg = _load_pipeline_config()
    v = cfg.get("project_name")
    return v if v else "[NAME-PENDING]"


def _try_product_model() -> str:
    """封面「产品型号」。

    UF-20260921-001：原实现直接取 `product_type`（产品**形态**，如 tbox/bcm/ic），
    把它当**型号**渲染 —— 语义混淆。改为优先取专用键 `product_model`，仅在缺省时
    回退 `product_type`（保持既有行为，不破坏已跑项目）。
    """
    cfg = _load_pipeline_config()
    v = cfg.get("product_model") or cfg.get("product_type")
    return v if v else "[MODEL-PENDING]"


def _try_parent_doc() -> str:
    """封面「上级文档」编号。

    UF-20260921-001：原实现在 project_meta 里**硬编码** `parent_doc: ""`，
    连配置出口都没有 —— 于是 `[PARENT-DOC-PENDING]` 结构性无法消除，
    恒定触发 RQ-6 [PLACEHOLDER-RESIDUAL] (P0)。此为同一缺陷类的第 5 个实例。
    """
    cfg = _load_pipeline_config()
    v = cfg.get("parent_doc")
    return v if v else "[PARENT-DOC-PENDING]"
