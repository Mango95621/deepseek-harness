"""merger.py — Step 7 Deterministic SWR merger.

Reads:
  - swe-swr-partial-domain-*.md (worker products)
  - shard_plan.json (pinned in project config — shard-from-config)
  - project config (per-domain titles, spec_id)

Produces:
  - {spec_id}.md  (lowercased file stem, e.g. sw-srs-2026-001.md)
  - id-map-{spec_id}.json (temp_id → formal_id traceability)

产物文件名词干一律用**裸 spec_id**（源 SI-19 统一口径：小写并剥 `SW-SRS-` 前缀，见
``sibling_stem``）——id-map / tbd / not-implemented 三件与主文档同目录、同口径命名。

Deterministic guarantees:
  - Formal IDs: `{SPEC_ID}-SWR-{CAT}-{SEQ:4}` where SEQ is assigned by
    (category, shard_order_index, temp_seq) sort — fully reproducible.
  - Cross-references inside SWR bodies are rewritten globally with a
    length-descending replace order (avoids prefix-collision between e.g.
    D6 and D6A).
  - Partial-internal `## XXX需求` dividers are stripped via partial_io.
  - Document structure: §1~§3 preamble, §4~§5 by category (FUN/IF) × N subsections
    aligned across both chapters (V2.4+).
  - Empty subsections render `（本类别本域无条目）` instead of skipping.
"""

from __future__ import annotations
import json
import re
from collections import OrderedDict
from datetime import datetime
from pathlib import Path

# vendored（YAML→stdlib 改造）：partial_io 同目录随 cell（run.py 以 importlib 按 __file__ 装载），
# 下行 import 保留原名——本文件不感知载入方式；仅 yaml 相关消费（无）已核实为零。
from partial_io import (  # noqa: F401  (sibling vendored module, loaded by run.py via importlib)
    alias_match,
    load_all_partials,
    split_swr_for_proto,
    strip_category_dividers,
    DEFAULT_PRD_ID_PATTERN,
)


def sibling_stem(spec_id: str) -> str:
    """产物文件名词干（源 SI-19 统一口径）：spec_id 小写并剥 `SW-SRS-` 前缀。

    本 stage 的 spec_id 恒为 `SW-SRS-<project>`（swr_io.derive_spec_id），而主文档名由
    策略命令 ``--out .../sw-srs-<裸 spec_id>.md`` 给出；id-map / tbd / not-implemented
    三件随主文档同目录，命名一律用裸 spec_id——否则会产出 `id-map-sw-srs-x.json` 这类
    带前缀副本，且 `not-implemented-` 若以 spec_id 打头会落进 verify 的主文档 glob
    `sw-srs-*.md`（该 glob 要求恰好 1 份）。SWR 正式编号仍用带前缀的 spec_id，不受影响。
    """
    return re.sub(r"^sw-srs-", "", (spec_id or "").lower())


CATS = ["FUN", "IF"]  # V2.4: SAF merged into FUN's 安全要求; PERF merged into FUN's 性能要求
CAT_TITLE = {
    "FUN": "功能需求",
    "IF": "接口需求",
}
CAT_CHAPTER = {"FUN": 4, "IF": 5}

# Legacy: RES (V1.x), PERF (V2.2), SAF (V2.3) are no longer independent.
# Any such SWR found in partials will be auto-reclassified as FUN with a
# warning. (PERF → FUN: V2.3 reform merges performance into FUN's 性能要求.
# SAF → FUN: V2.4 reform merges safety into FUN's 安全要求.)
LEGACY_CATS = {"RES", "PERF", "SAF"}

# 双轨（MCU/MPU）产物深度：SW-SRS 落 project/specs/sw-srs/<track>/ 时为 3（文件到
# project/ 需上行 3 级）；单轨 legacy 落 project/specs/sw-srs/ 时为 2。由 merge() 按
# output_path 推导覆写——本 stage 单写者，模块级全局即可（normalize_links /
# to_swsrs_url / 协议锚点注入统一消费）。
_OUT_DEPTH = 2


def _project_up() -> str:
    return "../" * _OUT_DEPTH


def normalize_links(text: str) -> str:
    """Apply link-fix rules L1~L6 from command spec Step 7.

    Workers write relative paths from partial location; merged output lives at
    project/specs/sw-srs[/<track>]/.  Normalise to output-relative depth
    （统一改写到 _OUT_DEPTH 级——任意级数 ../ 一律归一，兼容双轨加深后的
    4 级 partial 写法与 legacy 3 级/1 级变体）:
      D1/D3~D9:   ../../../inputs/parsed  (3 levels)    → <up>inputs/parsed
      D2:         ../inputs/parsed|baselines (1 level)  → <up>inputs/...
      D10~D12:    ../../parsed|raw (missing inputs/)    → <up>inputs/parsed|raw
    """
    up = _project_up()
    # L1 — strip brief refs (defensive; should be 0)
    text = re.sub(r"swe-swr-brief-[a-z]+-[0-9a-z]+\.md", "", text, flags=re.IGNORECASE)
    # L2~L3 — 任意级数 ../inputs/... 归一到产物深度（括号与 angle 两种形态；
    #   kind 保留原 case，PRD 目录大小写由 L4 同法处理）
    text = re.sub(r"\]\(((?:\.\./)+)inputs/(parsed|raw|baselines)/",
                  lambda m: "](" + up + f"inputs/{m.group(2)}/", text)
    text = re.sub(r"\]\(<((?:\.\./)+)inputs/(parsed|raw|baselines)/",
                  lambda m: "](<" + up + f"inputs/{m.group(2)}/", text)
    # L6 — ../../parsed|raw|baselines/ → <up>inputs/.../  (Workers wrote the
    #   link missing the inputs/ segment; insert it back)
    text = re.sub(r"\]\(((?:\.\./)+)(parsed|raw|baselines)/",
                  lambda m: "](" + up + f"inputs/{m.group(2)}/", text)
    text = re.sub(r"\]\(<((?:\.\./)+)(parsed|raw|baselines)/",
                  lambda m: "](<" + up + f"inputs/{m.group(2)}/", text)
    # L7 — UI/UE 双树（specs/parsed_ui_ue，双轨 MPU 侧界面事实源）：任意级 ../ 前缀
    #   （含误写 inputs/ 旧布局）统一归一到产物深度的 specs/parsed_ui_ue/
    text = re.sub(r"\]\(((?:\.\./)+(?:inputs/)?parsed_ui_ue/)",
                  lambda m: "](" + up + "specs/parsed_ui_ue/", text)
    text = re.sub(r"\]\(<((?:\.\./)+(?:inputs/)?parsed_ui_ue/)",
                  lambda m: "](<" + up + "specs/parsed_ui_ue/", text)
    # L4 — PRD paths (preserve PRD dir case: prd/ or legacy PRD/)
    text = re.sub(r"\]\(((?:\.\./)+)specs/(PRD|prd)/",
                  lambda m: "](" + up + f"specs/{m.group(2)}/", text)
    # L5 — paths with spaces wrapped in <...>
    text = re.sub(r"\]\(([^<][^)]* [^)]*)\)", r"](<\1>)", text)
    return text


def format_url(path: str) -> str:
    """V2.5: Wrap URL in <...> if it contains chars that break markdown parsing.

    Markdown link URLs containing space/parens are not parsed correctly unless
    wrapped in angle brackets. Returns the path unchanged if already wrapped
    or if no special chars need escaping.
    """
    if not path:
        return path
    if path.startswith("<") and path.endswith(">"):
        return path
    if " " in path or "(" in path or ")" in path:
        return f"<{path}>"
    return path


def to_swsrs_url(repo_path: str) -> str:
    """V2.6: Convert a repo-relative path to a SW-SRS-relative URL.

    SW-SRS lives at `project/specs/sw-srs[/<track>]/{spec_id}.md`, so
    `_OUT_DEPTH` 个 `../` lands in `project/`. Repo-relative paths starting
    with `project/` must therefore drop that leading segment before prefixing.

    Examples:
      project/specs/prd/prd-2026-001.md → ../../specs/prd/prd-2026-001.md（单轨）
      project/inputs/clarify/X.md       → ../../../inputs/clarify/X.md（mcu/mpu 轨）
    """
    if repo_path.startswith("project/"):
        repo_path = repo_path[len("project/"):]
    return _project_up() + repo_path


def validate_no_short_form(partial_dir: Path, shard_order: list[str]) -> None:
    """V2.5: Reject partials containing short-form `IF-T{seq}` references
    in 接口依赖 / 关联需求 fields.

    Each domain has its own `IF-T{seq}` namespace — `IF-T006` may mean
    5 completely different interfaces across domain-6a/6b/9b/10/11. Worker
    must use full form `d{n}-SWR-IF-T{seq}`. Raises on hit.
    """
    field_re = re.compile(
        r"^- \*\*(?:接口依赖|关联需求)\*\*\s*[:：]\s*(.+)$", re.M)
    # Short-form = IF-T\d+ NOT preceded by "SWR-" (which would make it part
    # of the full form d{n}-SWR-IF-T{seq})
    short_form_re = re.compile(r"(?<!SWR-)IF-T\d+")
    bad: list[str] = []
    for shard_id in shard_order:
        p = partial_dir / f"swe-swr-partial-{shard_id}.md"
        if not p.exists():
            continue
        text = p.read_text(encoding="utf-8")
        for line_no, line in enumerate(text.splitlines(), start=1):
            m = field_re.match(line)
            if not m:
                continue
            val = m.group(1)
            if short_form_re.search(val):
                bad.append(f"{p.name}:{line_no}  {val[:100]}")
    if bad:
        raise ValueError(
            "V2.5 short-form IF reference detected (forbidden — different "
            "domains share the same IF-T{seq} space). "
            "Worker MUST use full form `d{n}-SWR-IF-T{seq}` in 接口依赖. "
            "Offending lines:\n  " + "\n  ".join(bad[:20])
            + (f"\n  ...({len(bad)-20} more)" if len(bad) > 20 else ""))


def normalize_interface_dep_field(swrs: list[dict], spec_id: str) -> int:
    """V2.5: Enforce strict ID-only link format for 接口依赖 field.

    Allowed value (after this pass):
      - `N/A`
      - `[SW-SRS-XXX-SWR-IF-NNNN](#SW-SRS-XXX-SWR-IF-NNNN)`
        (multiple separated by `; ` ASCII semicolon-space)

    Transformations:
      - Strip leading `见 ` / `参见 ` / `详见 ` prefix
      - Strip trailing `（描述）` after each ID
      - Wrap bare `SW-SRS-...-IF-NNNN` in `[](#)`
      - Replace full-width `；` separator with `; `
      - Deduplicate while preserving first-seen order
      - If no SW-SRS-IF ID found and value is not N/A → leave as-is
        (V32 will flag; fix-worker handles prose cases)

    Returns count of 接口依赖 fields rewritten.
    """
    field_re = re.compile(
        r"^(- \*\*接口依赖\*\*\s*[:：]\s*)(.+)$", re.M)
    id_re = re.compile(
        rf"{re.escape(spec_id)}-SWR-(?:FUN|IF)-\d{{4}}")
    rewritten = 0

    def _rewrite_one(match: re.Match) -> str:
        nonlocal rewritten
        prefix, value = match.group(1), match.group(2).strip()
        if value in ("N/A", "n/a", "None", "none", "-"):
            return f"{prefix}N/A"
        # N/A 良性变体规范化：worker 常写 `N/A。` / `N/A（说明文字）`——语义即 N/A，
        # 仅后缀句号或括号注释。V32 只认严格 `N/A`，故在此截断为规范形态
        # （括号内的说明属 body 上下文，若含关键行为应写入处理规则/约束条件字段）。
        m_na = re.match(r"^[Nn]/[Aa](?:[。．.]|（[^）]*）[。．.]?|（[^）]*）)\s*$", value)
        if m_na:
            rewritten += 1
            return f"{prefix}N/A"
        ids = id_re.findall(value)
        if not ids:
            # No recognizable SW-SRS ID → leave untouched (V32 will fail)
            return match.group(0)
        seen: set[str] = set()
        ordered: list[str] = []
        for x in ids:
            if x not in seen:
                seen.add(x)
                ordered.append(x)
        links = "; ".join(f"[{i}](#{i})" for i in ordered)
        rewritten += 1
        return f"{prefix}{links}"

    for s in swrs:
        s["body"] = field_re.sub(_rewrite_one, s["body"])
    return rewritten


def assign_formal_ids(swrs: list[dict], spec_id: str,
                      shard_order: list[str]) -> dict[str, str]:
    """Walk SWRs, assign formal IDs, return temp→formal mapping.

    Sort key within category: (shard_order_index, temp_seq).
    """
    shard_index = {sid: i for i, sid in enumerate(shard_order)}
    id_map: dict[str, str] = {}
    for cat in CATS:
        cat_swrs = [s for s in swrs if s["cat"] == cat]
        cat_swrs.sort(key=lambda s: (shard_index[s["shard_id"]], s["seq"]))
        for i, s in enumerate(cat_swrs, start=1):
            formal = f"{spec_id}-SWR-{cat}-{i:04d}"
            s["formal_id"] = formal
            id_map[s["temp_id"]] = formal
    return id_map


def rewrite_temp_ids(text: str, id_map: dict[str, str]) -> str:
    """Replace every temp_id with formal_id; longest keys first to avoid
    prefix collisions (d6a-SWR vs d6-SWR)."""
    for k in sorted(id_map.keys(), key=len, reverse=True):
        text = text.replace(k, id_map[k])
    return text


def build_preamble(spec_id: str, prd_index_path: str,
                   config: dict, today: str, swrs: list[dict] | None = None,
                   prd_index: dict | None = None) -> str:
    """Render §1~§3 preamble.

    V2.2: §1.2 now lists per-domain raw docs from config; §1.3 auto-collects
    SWR-cited abbreviations; §2.2 wording fixed for 4-class layout; §3
    renamed to "需求假设、依赖与约束" and populated with constraint_files
    excerpts + per-domain constraint_focus."""
    domain_lines = []
    for i, dom in enumerate(config["domains"], start=1):
        domain_lines.append(f"| {i} | {dom['name']} |")
    domain_table = "\n".join(domain_lines)

    constraint_files = "\n".join(
        f"- [{Path(f).name}]({format_url(to_swsrs_url(f))})" for f in config.get("constraint_files", [])
    ) or "- （无）"

    # §1.2 reference docs — collected from config.domains[*].docs[*]
    seen_paths: set[str] = set()
    ref_rows = []
    for dom in config.get("domains", []):
        for d in dom.get("docs", []) or []:
            p = d.get("parsed_path") or d.get("raw_path") or ""
            key = Path(p).name
            if key in seen_paths or not p:
                continue
            seen_paths.add(key)
            doc_url = "../../" + p.replace("../", "")
            ref_rows.append(
                f"| {len(ref_rows)+1} | [{d.get('name', key)}]({format_url(doc_url)}) "
                f"| {d.get('purpose', '—')} |"
            )
    ref_table = ("| 序号 | 文档 | 用途 |\n|---|---|---|\n" + "\n".join(ref_rows)
                 if ref_rows else "（无项目原始文档清单）")

    # §3 per-domain constraint focus
    constraint_blocks = []
    for i, dom in enumerate(config.get("domains", []), start=1):
        focus = (dom.get("constraint_focus") or "").strip()
        if not focus:
            continue
        constraint_blocks.append(f"### 3.2.{i} {dom['name']}\n\n{focus}\n")
    constraint_section = ("\n".join(constraint_blocks)
                          if constraint_blocks
                          else "_（项目配置未声明任何 constraint_focus）_")

    # 变更履历默认值：3.11 的 f-string 表达式内禁止反斜杠，故先求值再插槽
    changelog_default = (
        "| 序号 | 日期 | 版本 | 变更内容 |\n"
        "|---|---|---|---|\n"
        f"| 1 | {today} | V2.4 | 由 merge 步策略确定性合并生成"
        "（2 类：FUN/IF；SAF/PERF 合并入 FUN 安全要求/性能要求字段）|"
    )
    changelog_md = config.get('changelog_md', changelog_default)

    return f"""# {spec_id} — 软件需求规格说明书（SW-SRS）

<!-- MANDATORY -->
> **文档编号**：{spec_id} | **版本**：{config.get('version', 'V2.4')} | **日期**：{today} | **ASPICE**：SWE.1 | **状态**：Draft

## 封面

| 项目 | 内容 |
|------|------|
| **项目名称** | {config.get('project_name', '—')} |
| **产品型号** | {config.get('product_model', '—')} |
| **文档版本** | {config.get('version', 'V2.4')} |
| **编制日期** | {today} |
| **父文档** | [{Path(config['prd_file']).name}]({format_url(to_swsrs_url(config['prd_file']))}) |
| **生成方式** | PRD 直达路径（跳过 SYS-REQ）— SWE.1 软件需求分析 V2.4 |

## 变更履历

{changelog_md}

---

# 第1章：文档信息

## 1.1 目的与范围

| 项目 | 说明 |
|------|------|
| **文档目的** | 基于 PRD-* + 原始协议文档，按 V2.4 规则生成软件需求规格（FUN/IF 两类；安全约束内嵌 FUN 安全要求字段，性能指标内嵌 FUN 性能要求字段） |
| **适用范围** | 覆盖 PRD §3 全部功能需求条目；每条 SWR 强制带 PRD 追溯 + 原始文档来源 |
| **特殊约束** | 详见以下约束文档： |

{constraint_files}

## 1.2 引用文件

### 1.2.1 PRD（上游父文档）

详见 [{Path(config['prd_file']).name} §1.2 引用文件]({format_url(to_swsrs_url(config['prd_file']) + '#12-引用文件')})。

### 1.2.2 项目原始文档（按 brief §2 索引）

{ref_table}

## 1.3 缩略语与约定

- **SWR**：Software Requirement（软件需求）
- **PRD**：Product Requirement Document（上游产品需求文档）
- **临时编号**：Worker 阶段 `d{{n}}-SWR-{{CAT}}-T{{SEQ}}`，merge 后正式 `{spec_id}-SWR-{{CAT}}-{{SEQ:4}}`
- **TBD-UNRESOLVED**：当前阶段无法确定的数值/参数/流程

---

# 第2章：需求概述

## 2.1 需求分类（V2.4：2 类）

- **FUN（功能需求）**：业务功能与行为；**性能指标**（量化数值+单位）直接写入 FUN「性能要求」字段；**安全约束**（鉴权/加密/授权/防篡改/防重放/失效降级）直接写入 FUN「安全要求」字段；含资源/容量/功耗约束作为约束条件
- **IF（接口需求）**：对外接口规约

> V2.4 说明：取消独立 SAF 类（与 V2.3 取消 PERF、V2.1 取消 RES 同理）。安全约束作为 FUN 的内嵌字段存在；同一约束被多个 FUN 引用时各自重复写实际值，保证 FUN 自包含。ASIL 等级仍按 ISO 26262 保留在每条 SWR 上。

## 2.2 章节组织

§4~§5 两章按功能域细分为二级子节，且两章共享同一全局功能域编号：

| 子节号 | 功能域 |
|--------|--------|
{domain_table}

---

# 第3章：需求假设、依赖与约束

## 3.1 项目级约束（来自 constraint_files）

{constraint_files}

## 3.2 各功能域特殊约束（来自 swe-swr-config.yaml）

{constraint_section}

---

"""


def build_chapter(cat: str, swrs: list[dict], shard_order: list[str],
                  config: dict) -> str:
    """Render one chapter (§4 FUN, §5 IF — V2.4)."""
    ch = CAT_CHAPTER[cat]
    title = CAT_TITLE[cat]
    lines = [f"# 第{ch}章：{title}（{cat}）", ""]

    by_sub: dict[int, list[dict]] = OrderedDict()
    shard_index = {sid: i + 1 for i, sid in enumerate(shard_order)}
    for s in swrs:
        if s["cat"] != cat:
            continue
        sub = shard_index[s["shard_id"]]
        by_sub.setdefault(sub, []).append(s)

    for sub_num, dom in enumerate(config["domains"], start=1):
        lines.append(f"## {ch}.{sub_num} {dom['name']}")
        lines.append("")
        items = by_sub.get(sub_num, [])
        if not items:
            lines.append("（本类别本域无条目）")
            lines.append("")
            continue
        items.sort(key=lambda s: int(s["formal_id"].split("-")[-1]))
        for s in items:
            # V2.4: emit HTML anchor before each SWR header so markdown
            # cross-refs `[ID](#ID)` (case-sensitive) navigate to this block.
            lines.append(f'<a id="{s["formal_id"]}"></a>')
            lines.append(f"#### {s['formal_id']}：{s['title']}")
            lines.append("")
            lines.append(s["body"].rstrip())
            lines.append("")
    return "\n".join(lines).rstrip() + "\n"


def build_rtm(swrs: list[dict], prd_id_pattern: str) -> str:
    """Render §9 RTM table.

    `prd_id_pattern` from prd_index (set by prd_parser) — keeps merger free
    of any project-specific PRD-ID format assumption.
    """
    pid_re = re.compile(prd_id_pattern)
    rows = [
        "# 第6章：需求追溯矩阵（RTM）",
        "",
        "每条 SWR 的上层追溯（PRD 编号）+ 需求来源文档构成三层追溯链：",
        "**SWR → PRD 需求编号 → 原始协议/规格文档**",
        "",
        "| SWR-ID | 上层追溯 PRD 编号 | 需求来源文档（章节） |",
        "|--------|-------------------|----------------------|",
    ]
    for cat in CATS:
        cat_swrs = sorted([s for s in swrs if s["cat"] == cat],
                          key=lambda s: int(s["formal_id"].split("-")[-1]))
        for s in cat_swrs:
            tm = re.search(r"\*\*上层追溯\*\*\s*[:：]\s*(.+?)$", s["body"], re.MULTILINE)
            sm = re.search(r"\*\*需求来源\*\*\s*[:：]\s*(.+?)$", s["body"], re.MULTILINE)
            trace = "—"
            if tm:
                ids = pid_re.findall(tm.group(1))
                trace = ", ".join(sorted(set(ids))) if ids else tm.group(1)[:80]
            source = "—"
            if sm:
                # V2.4 fix: preserve full markdown links — do NOT truncate, or
                # links get cut mid-URL and break navigation. Only escape '|'
                # (which would corrupt the table column structure).
                source = sm.group(1).strip().replace("|", "/")
            rows.append(f"| [{s['formal_id']}](#{s['formal_id']}) | {trace} | {source} |")
    rows.append("")
    rows.append("---")
    rows.append("")
    return "\n".join(rows)


# ─────────────────────────────────────────────────────────────────────────
# TBD extraction + clarification workbench (independent file output)
# ─────────────────────────────────────────────────────────────────────────
_TBD_PLACEHOLDER_RE = re.compile(r"\[TBD-UNRESOLVED(?:\s*[—–-][^\]]*)?\]")


def collect_tbd_rows(swrs: list[dict]) -> list[dict]:
    """Extract all TBD-UNRESOLVED occurrences from SWR bodies.

    Returns list of dict per occurrence:
      - swr_id:        formal SWR-ID (e.g. SW-SRS-2026-001-SWR-FUN-0002)
      - field:         field name (e.g. '异常处理')
      - original_line: the complete field line containing the TBD marker
      - tbd_desc:      the inner text of [TBD-UNRESOLVED — ...] (used for suggestion)
    """
    rows: list[dict] = []
    for s in swrs:
        body = s.get("body", "")
        if "TBD-UNRESOLVED" not in body:
            continue
        cur_field = "?"
        for line in body.splitlines():
            fm = re.match(r"^- \*\*([^*]+)\*\*\s*[:：]", line)
            if fm:
                cur_field = fm.group(1).strip()
            if "TBD-UNRESOLVED" in line:
                pm = _TBD_PLACEHOLDER_RE.search(line)
                tbd_desc = ""
                if pm:
                    inner = pm.group(0)[1:-1]
                    tbd_desc = re.sub(r"^TBD-UNRESOLVED\s*[—–-]\s*", "",
                                      inner).strip()
                rows.append({
                    "swr_id": s.get("formal_id", "?"),
                    "field": cur_field,
                    "original_line": line.rstrip(),
                    "tbd_desc": tbd_desc,
                })
    return rows


def generate_suggestion(tbd_desc: str, field: str) -> str:
    """Rule-based clarification hint from TBD description + field name."""
    d = tbd_desc or ""
    if "PRD 未明确" in d or "PRD 未给出" in d or "PRD 描述不完整" in d:
        source = "需对齐 PRD 描述（建议与产品经理 / 系统工程师确认）"
    elif "原始文档未明确" in d or "原始文档" in d:
        source = "需确认原始协议 / 规格文档对应章节"
    elif "待后续阶段" in d or "下游阶段细化" in d:
        source = "由下游阶段填入具体参数"
    else:
        source = "需澄清"

    field_hint = {
        "性能要求": "具体数值 + 单位 + § 引用",
        "安全要求": "具体安全策略 / 鉴权机制 / 失效降级路径",
        "异常处理": "具体异常路径 + 重试 / 降级策略 + 上报机制",
        "约束条件": "具体取值范围 + 章节引用",
        "处理规则": "具体步骤 / 阈值 / 时序",
        "预期输出": "具体输出格式 + 字段定义",
        "输入信息": "具体输入字段 + Topic / 协议定义",
    }.get(field, "具体内容")

    topic_m = re.search(
        r"(防抖窗口|消抖时长|空闲超时|低电压关机|跌落阈值|唤醒源|"
        r"重连参数|重试参数|HTTP 接口契约|围栏判定|签名校验)",
        d
    )
    topic = f"，重点澄清：{topic_m.group(1)}" if topic_m else ""

    return f"{source}。建议补充{field_hint}{topic}。"


def render_tbd_file(spec_id: str, swrs: list[dict],
                    source_filename: str) -> str:
    """Render the standalone tbd-{spec_id}.md clarification workbench file."""
    rows = collect_tbd_rows(swrs)
    today = datetime.now().strftime("%Y-%m-%d %H:%M:%S")

    header = [
        f"# TBD 澄清工作面 — {spec_id}",
        "",
        f"- **来源文件**：[{source_filename}](./{source_filename})",
        f"- **提取时间**：{today}",
        f"- **总条目**：{len(rows)}",
        f"- **状态汇总**：待澄清 {len(rows)} | 已澄清 0 | 不澄清 0",
        "",
        "---",
        "",
        "## 使用说明",
        "",
        "1. 阅读「当前内容」列了解 TBD 上下文，参考「澄清建议」列填写「最终字段内容」",
        "2.「最终字段内容」应是完整字段行（含 `- **字段名**: 内容`），用于整行替换原 SWR 字段",
        "3. 完成后把「状态」改为 `resolved`；不予澄清的改为 `wontfix`",
        f"4. 运行 `python3 <merge 步策略 run.py> --mode apply-tbd --tbd tbd-{sibling_stem(spec_id)}.md --output {source_filename}` 回写",
        "5. `apply-tbd` 只回写 `status=resolved` 行；其余保持原 TBD 占位符",
        "",
        "**注意**：表格中含 `|` 字符的文本被规范化为 `/`。回写时不还原（请在「最终字段内容」列直接写完整目标字符串）。",
        "",
        "---",
        "",
        "## TBD 列表",
        "",
        "| # | SWR-ID | 字段 | 当前内容（含 TBD 占位符） | 澄清建议 | 最终字段内容 | 状态 |",
        "|---|--------|------|----------------------|---------|------------|-----|",
    ]
    if not rows:
        return "\n".join(header[:8] + [
            "", "_（本文档无 TBD-UNRESOLVED 标记，无需澄清。）_", ""])

    out = list(header)
    for i, r in enumerate(rows, start=1):
        suggestion = generate_suggestion(r["tbd_desc"], r["field"])
        cur = r["original_line"].replace("|", "/")
        sug = suggestion.replace("|", "/")
        out.append(
            f"| {i} | [{r['swr_id']}](./{source_filename}#{r['swr_id']}) | "
            f"{r['field']} | {cur} | {sug} | _（待填）_ | pending |"
        )
    out.append("")
    return "\n".join(out) + "\n"


def build_stats(swrs: list[dict], config: dict) -> str:
    """Render §7 TBD pointer + §8 statistics.

    As of [TBD-extract feature], the full TBD table moves to an independent
    file `tbd-{spec_id}.md` (see collect_tbd_rows + render_tbd_file). §7 in
    SW-SRS becomes a thin pointer with total count and link to the workbench.
    """
    total = len(swrs)
    cat_counts = {c: sum(1 for s in swrs if s["cat"] == c) for c in CATS}
    asil_counts: dict[str, int] = {}
    for s in swrs:
        m = re.search(r"\*\*ASIL等级\*\*\s*[:：]\s*([A-Za-z0-9\-]+)", s["body"])
        v = m.group(1).strip() if m else "QM"
        asil_counts[v] = asil_counts.get(v, 0) + 1

    tbd_rows = collect_tbd_rows(swrs)
    # V2.12.1 — 口径统一：行数（待澄清条目数）与标记数（含多标记字段行）分别统计
    _marker_total = sum(
        len(_TBD_PLACEHOLDER_RE.findall(s.get("body", "")))
        for s in swrs
    )
    spec_id = config.get("spec_id", "SW-SRS-XXXX-NNN")
    tbd_filename = f"tbd-{sibling_stem(spec_id)}.md"
    if tbd_rows:
        tbd_section = (
            f"本文档共 **{len(tbd_rows)} 条待澄清条目**"
            f"（{_marker_total} 个 `[TBD-UNRESOLVED]` 标记，"
            f"含同字段多标记条目），"
            f"详见独立澄清工作面：[`{tbd_filename}`](./{tbd_filename})。\n\n"
            f"> 工作流：人工在 tbd 文件「最终字段内容」列填入澄清结果，"
            f"将「状态」改为 `resolved`，然后运行 "
            f"`python3 <merge 步策略 run.py> --mode apply-tbd --tbd {tbd_filename} --output <SW-SRS 主文档文件名>` "
            f"将澄清结果回写到 SWR 对应字段位置。"
        )
    else:
        tbd_section = "_（本文档无 TBD-UNRESOLVED 标记）_"

    out = [
        "# 第7章：开放问题（TBD-UNRESOLVED）",
        "",
        tbd_section,
        "",
        "---",
        "",
        "# 第8章：需求统计",
        "",
        "## 8.1 类别分布",
        "",
        "| 类别 | 条数 | 占比 |",
        "|------|------|------|",
    ]
    for cat in CATS:
        n = cat_counts[cat]
        out.append(f"| {cat} {CAT_TITLE[cat]} | {n} | {n*100/total:.1f}% |")
    out.append(f"| **总计** | **{total}** | 100.0% |")
    out.append("")
    out.append("## 8.2 功能域分布")
    out.append("")
    out.append("| 功能域 | SWR 总数 | FUN | IF |")
    out.append("|--------|---------|-----|-----|")
    for i, dom in enumerate(config["domains"], start=1):
        sid = dom["id"]
        cnt = {c: sum(1 for s in swrs if s["shard_id"] == sid and s["cat"] == c)
               for c in CATS}
        out.append(f"| §{i} {dom['name']} | {sum(cnt.values())} | "
                   f"{cnt['FUN']} | {cnt['IF']} |")
    out.append("")
    out.append("## 8.3 ASIL 分布")
    out.append("")
    out.append("| ASIL | 条数 |")
    out.append("|------|------|")
    for k in sorted(asil_counts.keys()):
        out.append(f"| {k} | {asil_counts[k]} |")
    out.append("")
    out.append("---")
    return "\n".join(out)


def linkify_swr_refs(swrs: list[dict], spec_id: str) -> int:
    """V2.4: wrap bare SWR-ID occurrences in body field lines as markdown
    in-document links [ID](#ID) for navigation.

    Only processes lines that look like field-value lines (start with
    `- **<field>**:`). Skips IDs that are already inside markdown brackets
    `[...]` or parenthesized URL `(...)` to avoid double-wrapping.

    V2.5: SKIPS 接口依赖 / 关联需求 fields entirely — those are handled by
    normalize_interface_dep_field / inject_related_field with strict
    ID-only format. Avoids redundant work + protects strict formatting.

    Returns count of SWR-ID occurrences linkified.
    """
    id_re = re.compile(
        rf"(?P<id>{re.escape(spec_id)}-SWR-(?:FUN|IF|SAF|PERF|RES)-\d{{4}})")
    field_line_re = re.compile(r"^- \*\*([^*]+)\*\*\s*[:：]")
    skip_fields = {"接口依赖", "关联需求"}
    total = 0
    for s in swrs:
        out_lines = []
        for ln in s["body"].splitlines(keepends=False):
            fm = field_line_re.match(ln)
            if fm and fm.group(1).strip() not in skip_fields:
                # Linkify any SWR-ID NOT already wrapped in [..] or (..)
                # Heuristic: replace each ID if the chars immediately before
                # are not "[" or "(", and immediately after the ID match are
                # not "]" or ")".
                def repl(m):
                    nonlocal total
                    sid = m.group("id")
                    start, end = m.start(), m.end()
                    before = ln[start-1] if start > 0 else ""
                    after = ln[end] if end < len(ln) else ""
                    if before in "[(" or after in "])":
                        return sid  # already in a link
                    total += 1
                    return f"[{sid}](#{sid})"
                ln = id_re.sub(repl, ln)
            out_lines.append(ln)
        s["body"] = "\n".join(out_lines)
        if not s["body"].endswith("\n"):
            s["body"] += "\n"
    return total


# ─────────────────────────────────────────────────────────────────────────
# V2.10 — 关联需求语义增强（方案1：同协议§节 / 方案2：共享信号名）
# 在结构派生 (a)(b) 之上补充确定性语义关联，把 V31 N/A 率从 ~76% 压到 <30%。
# 两方案均为确定性字符串派生（零 LLM 成本），幂等（inject 时整行替换）。
# ─────────────────────────────────────────────────────────────────────────
# 业务字段（信号名只从这里提取，避免"功能描述"里的叙述性提及误判）
_REL_SIG_FIELDS = ["处理规则", "预期输出", "输入信息", "约束条件", "异常处理", "接口依赖"]
# 信号名匹配：0x8hex-NAME 或 常见节点前缀裸信号名（换项目可按信号命名惯例扩展）
_REL_SIG_RE = re.compile(
    r"0x[0-9A-Fa-f]{8}-([A-Za-z_][A-Za-z0-9_]*)"
    r"|\b(IC|BCM|TBOX|MPU|MCU)_[A-Za-z][A-Za-z0-9_]*\b")
# 需求来源链接：`[文档名 §节](<url>)` / `[文档名 §节](url)`，从 url 取 doc 全名
_REL_SRC_LINK_RE = re.compile(
    r"\[([^\]]*§\s*[^]]+)\]\(<?([^)>]+\.md)>?\)")


def _field_value(body: str, field_name: str) -> str:
    """取 body 中单个字段的文本值（`- **字段名**: 值`，直到下一个字段/块结束）。"""
    m = re.search(
        r"^- \*\*" + re.escape(field_name) + r"\*\*\s*[:：]\s*(.+?)(?=\n- \*\*|\Z)",
        body, re.M | re.S)
    return m.group(1).strip() if m else ""


def _collect_proto_docsecs(swrs: list[dict]) -> dict[tuple[str, str], set[str]]:
    """方案1 — 建立 (doc_basename, §节) → SWR set 索引。

    只收集「需求来源」字段中带 §节号的链接；doc 名取 url 最后一段（去掉 .md）。
    键粒度 = (doc, §节)，同节即视为共享协议行为面。
    """
    docsec_to_swrs: dict[tuple[str, str], set[str]] = {}
    for s in swrs:
        fid = s["formal_id"]
        src = _field_value(s["body"], "需求来源")
        for m in _REL_SRC_LINK_RE.finditer(src):
            lbl, url = m.group(1), m.group(2)
            sec_m = re.search(r"§\s*([0-9.]+)", lbl)
            if not sec_m:
                continue
            doc = url.rsplit("/", 1)[-1].removesuffix(".md")
            key = (doc, sec_m.group(1))
            docsec_to_swrs.setdefault(key, set()).add(fid)
    return docsec_to_swrs


def _collect_shared_signals(swrs: list[dict]) -> dict[str, set[str]]:
    """方案2 — 建立 信号名 → SWR set 索引（只扫业务字段）。"""
    sig_to_swrs: dict[str, set[str]] = {}
    for s in swrs:
        fid = s["formal_id"]
        sigs: set[str] = set()
        for fld in _REL_SIG_FIELDS:
            val = _field_value(s["body"], fld)
            for m in _REL_SIG_RE.finditer(val):
                sigs.add(m.group(1) if m.group(1) else m.group(0))
        for sig in sigs:
            sig_to_swrs.setdefault(sig, set()).add(fid)
    return sig_to_swrs


def inject_related_field(swrs: list[dict], spec_id: str,
                         prd_id_pattern: str) -> int:
    """V2.5+V2.10: Derive 「关联需求」field from STRUCTURAL + SEMANTIC
    relationships (replaces V2.4 body-anchor harvesting which fails when body
    is fully self-contained per V30).

    Sources of relation:
      (a) Same PRD-ID siblings — SWRs whose 上层追溯 share at least one
          PRD-ID with the current SWR (FUN↔FUN, FUN↔IF, IF↔IF)
      (b) IF reverse refs — for an IF entry, list every FUN whose
          「接口依赖」references this IF
      (c) 同协议§节（方案1，V2.10）— SWRs 在「需求来源」引用同一 (doc, §节)。
          过宽组合（SWR 数 > _REL_DOCSEC_CAP）视为噪声面，跳过，避免巨型互链团。
      (d) 共享信号名（方案2，V2.10）— SWRs 在业务字段引用同一总线信号名。
          过通用信号（SWR 数 > _REL_SIG_CAP）视为通用词，跳过。
      (e) 关联上限（V2.10）— 单条最终关联数 ≤ _REL_MAX_LINKS，防巨型互链团。

    Exclusions:
      - Self
      - IDs already present in the current SWR's 「接口依赖」 field
        (avoid redundancy — readers already see those upstream)

    Format (V2.5 strict, matches normalize_interface_dep_field):
      - `N/A` if no relations
      - `[ID](#ID); [ID](#ID); ...` ASCII semicolon-space separator,
        ascending by formal ID

    Returns count of blocks injected (idempotent: existing 关联需求 lines
    are replaced).
    """
    # 噪声面阈值（产物实测：过宽协议§节组合如 33/29/28 条为噪声面）
    _REL_DOCSEC_CAP = 15
    # 通用信号阈值（被大量 SWR 引用的信号为通用词）
    _REL_SIG_CAP = 10
    # 单条关联数上限（平均 3~4 条足够承载真实依赖，防巨型团）
    _REL_MAX_LINKS = 5

    formal_id_re = re.compile(
        rf"{re.escape(spec_id)}-SWR-(?:FUN|IF|SAF|PERF|RES)-\d{{4}}")
    prd_id_re = re.compile(prd_id_pattern)
    upstream_field_re = re.compile(
        r"^- \*\*上层追溯\*\*\s*[:：]\s*(.+)$", re.M)
    if_dep_field_re = re.compile(
        r"^- \*\*接口依赖\*\*\s*[:：]\s*(.+)$", re.M)
    related_existing_re = re.compile(
        r"^- \*\*关联需求\*\*\s*[:：].+?(?=\n- \*\*|\Z)",
        re.M | re.S)

    # Build indices
    prd_to_swrs: dict[str, set[str]] = {}
    if_to_callers: dict[str, set[str]] = {}
    swr_to_prds: dict[str, set[str]] = {}
    swr_to_if_deps: dict[str, set[str]] = {}

    # V2.10 语义索引
    docsec_to_swrs = _collect_proto_docsecs(swrs)
    sig_to_swrs = _collect_shared_signals(swrs)

    for s in swrs:
        fid = s["formal_id"]
        m = upstream_field_re.search(s["body"])
        prds = set(prd_id_re.findall(m.group(1))) if m else set()
        swr_to_prds[fid] = prds
        for p in prds:
            prd_to_swrs.setdefault(p, set()).add(fid)
        m = if_dep_field_re.search(s["body"])
        ifs = set(formal_id_re.findall(m.group(1))) if m else set()
        swr_to_if_deps[fid] = ifs
        if s["cat"] == "FUN":
            for if_id in ifs:
                if_to_callers.setdefault(if_id, set()).add(fid)

    # Inject
    injected = 0
    for s in swrs:
        fid = s["formal_id"]
        body = s["body"]

        # Remove any prior 关联需求 line (idempotency)
        body = related_existing_re.sub("", body)

        related: set[str] = set()
        # (a) PRD-ID siblings
        for prd in swr_to_prds.get(fid, set()):
            related.update(prd_to_swrs.get(prd, set()))
        # (b) IF reverse refs
        if s["cat"] == "IF":
            related.update(if_to_callers.get(fid, set()))
        # (c) 同协议§节（方案1）— 过宽组合跳过
        src = _field_value(body, "需求来源")
        for m in _REL_SRC_LINK_RE.finditer(src):
            lbl, url = m.group(1), m.group(2)
            sec_m = re.search(r"§\s*([0-9.]+)", lbl)
            if not sec_m:
                continue
            doc = url.rsplit("/", 1)[-1].removesuffix(".md")
            members = docsec_to_swrs.get((doc, sec_m.group(1)), set())
            if 1 < len(members) <= _REL_DOCSEC_CAP:
                related.update(members)
        # (d) 共享信号名（方案2）— 过通用信号跳过
        for fld in _REL_SIG_FIELDS:
            val = _field_value(body, fld)
            for m in _REL_SIG_RE.finditer(val):
                sig = m.group(1) if m.group(1) else m.group(0)
                members = sig_to_swrs.get(sig, set())
                if 1 < len(members) <= _REL_SIG_CAP:
                    related.update(members)
        # Exclude self
        related.discard(fid)
        # Exclude IDs already in 接口依赖
        related -= swr_to_if_deps.get(fid, set())

        # (e) 关联数上限（V2.10）— 排序后截断，保持确定性
        if related:
            ordered = sorted(related)[:_REL_MAX_LINKS]
            related_str = "; ".join(f"[{i}](#{i})" for i in ordered)
        else:
            related_str = "N/A"
        new_line = f"- **关联需求**: {related_str}"

        if_dep_m = re.search(r"^- \*\*接口依赖\*\*\s*[:：].+?$", body, re.M)
        if if_dep_m:
            insert_pos = if_dep_m.end()
            body = body[:insert_pos] + "\n" + new_line + body[insert_pos:]
        else:
            body = body.rstrip() + "\n" + new_line + "\n"
        s["body"] = body
        injected += 1
    return injected


# ─────────────────────────────────────────────────────────────────────────
# B 阶段 — protocol_anchors 自动注入（跨域协议引用补全）
# Shared utilities (alias_match / split_swr_for_proto) live in partial_io.
# ─────────────────────────────────────────────────────────────────────────
def _build_doc_path_index(config: dict) -> dict[str, str]:
    """domains[*].docs[*].name → parsed_path（绝对路径回写规则后续做）.

    返回 dict[doc_name] = path（优先 parsed_path，回退 raw_path）.
    多个域声明同名文档时，第一次出现优先（domains 顺序为权威序）.
    """
    idx: dict[str, str] = {}
    for d in config.get("domains", []) or []:
        for doc in d.get("docs", []) or []:
            name = (doc.get("name") or "").strip()
            if not name or name in idx:
                continue
            path = doc.get("parsed_path") or doc.get("raw_path") or ""
            if path:
                idx[name] = path
    return idx


def inject_protocol_anchors(swrs: list[dict], config: dict) -> int:
    """B 阶段 — 根据 config.protocol_anchors 自动补「需求来源」缺失链接.

    策略：
      Pass 1（codes 精确）：SWR body 命中协议码 → 若文档未引用，记 (doc, sec, lbl)
      Pass 2（terms 通用）：SWR body 命中术语 → 若该文档未在 Pass 1 命中、且未引用，
                          记 (doc, sec, lbl)
    幂等：通过 partial_io.alias_match 判断已引用。空配置直接返回 0.

    返回：注入的链接条数（计入 merger summary）.
    """
    pa = (config or {}).get("protocol_anchors") or {}
    codes_map = pa.get("codes") or {}
    terms_map = pa.get("terms") or {}
    if not codes_map and not terms_map:
        return 0

    doc_path = _build_doc_path_index(config)
    src_field_re = re.compile(
        r"^(\s*-\s*\*\*需求来源\*\*\s*[:：]\s*)(.+?)(\n)", re.M | re.S,
    )

    injected = 0
    for s in swrs:
        body = s["body"]
        src, rest = split_swr_for_proto(body)
        picks: dict[str, set[tuple[str, str]]] = {}  # doc_name → {(sec, lbl)}

        # Pass 1 — codes
        for code, info in codes_map.items():
            doc = (info or {}).get("doc")
            sec = (info or {}).get("section", "")
            lbl = (info or {}).get("label", "")
            if not doc or doc not in doc_path:
                continue
            if alias_match(doc, src):
                continue
            if re.search(r"\b" + re.escape(code) + r"\b", rest, re.IGNORECASE):
                picks.setdefault(doc, set()).add((sec, lbl))

        # Pass 2 — terms (only if doc neither cited nor picked by Pass 1)
        for term, info in terms_map.items():
            doc = (info or {}).get("doc")
            sec = (info or {}).get("section", "")
            lbl = (info or {}).get("label", "")
            if not doc or doc not in doc_path:
                continue
            if doc in picks:
                continue
            if alias_match(doc, src):
                continue
            if re.search(re.escape(term), rest, re.IGNORECASE):
                picks.setdefault(doc, set()).add((sec, lbl))

        if not picks:
            continue

        # Build appended links
        # Build addition strings BEFORE counting/writing — if 需求来源 field
        # is missing, abort early so 'injected' stays accurate.
        m = src_field_re.search(body)
        if not m:
            # No 需求来源 field — picks would be dropped silently. Emit warning
            # so it surfaces in pipeline output (V18 will also flag this SWR).
            if picks:
                import sys as _sys
                docs_str = ", ".join(sorted(picks.keys()))
                _sys.stderr.write(
                    f"[inject_protocol_anchors] WARN: SWR missing 需求来源 "
                    f"field; would have injected: {docs_str}\n")
            continue

        additions: list[str] = []
        for doc, secs in picks.items():
            path = doc_path.get(doc, "")
            # FIX: config 的 parsed_path 是相对 project/ 的 `../inputs/...`，
            # 但 SW-SRS 文档在 project/specs/sw-srs[/<track>]/ 需 _OUT_DEPTH 级上行。
            # inject_protocol_anchors 在 normalize_links 之后运行，不会被 L2
            # 前缀修复覆盖，故此处按产物深度主动改写（与 normalize_links 等价）。
            m_rel = re.match(r"^(?:\.\./)+((?:inputs|specs)/.+)$", path)
            if m_rel:
                path = _project_up() + m_rel.group(1)
            doc_text = doc if doc.endswith(".md") else doc + ".md"
            for sec, lbl in sorted(secs):
                text = f"{doc_text} {sec} {lbl}".strip()
                additions.append(f"[{text}]({format_url(path)})")

        prefix, current, tail = m.group(1), m.group(2), m.group(3)
        new_line = current.rstrip() + "；" + "；".join(additions)
        s["body"] = body[: m.start()] + prefix + new_line + tail + body[m.end():]
        # Only count after actual write succeeds.
        injected += len(additions)

    return injected



def linkify_doc_names_in_tbd(text: str, config: dict) -> tuple[int, str]:
    """V2.4: in the §7 TBD summary table, wrap `《doc_name》` references as
    markdown links to the parsed/raw file declared in config.domains[*].docs.

    Returns (count, new_text): count of names linkified + the new full text
    (str is immutable, so the caller must assign the result). Build doc_name → parsed_path lookup; fuzzy-match (strip .md suffix and
    `_V{version}` suffixes). Only acts inside the §7 chapter to avoid
    polluting other sections that may have inline `《...》` text with
    different semantics.

    Returns count of replacements.
    """
    # Build lookup: stripped_name → markdown link target
    lookup: list[tuple[str, str]] = []  # (key, path) sorted by key length desc
    for d in config.get("domains", []) or []:
        for doc in d.get("docs", []) or []:
            name = doc.get("name", "")
            path = doc.get("parsed_path") or doc.get("raw_path") or ""
            if not name or not path:
                continue
            # Normalize: strip .md suffix; also store version-stripped form
            key = name.rstrip()
            keys = {key}
            if key.endswith(".md"):
                keys.add(key[:-3])
            # Strip _V{X.Y}(_{date})? trailing version
            base = re.sub(r"_V\d+(\.\d+)*(_\d+)?$", "", key)
            if base != key:
                keys.add(base)
            for k in keys:
                if k:
                    lookup.append((k, path))
    # Dedupe + sort longest-first to avoid partial collisions
    seen = set()
    uniq = []
    for k, p in sorted(lookup, key=lambda x: -len(x[0])):
        if k in seen:
            continue
        seen.add(k)
        uniq.append((k, p))

    # Locate §7 chapter span
    sec_m = re.search(
        r"(^# 第\d+章：开放问题（TBD-UNRESOLVED）[\s\S]*?)(?=^# 第\d+章：|\Z)",
        text, re.MULTILINE)
    if not sec_m:
        return 0
    sec_text = sec_m.group(1)

    # Pattern: 《...》 — replace each whose inner matches a known doc key
    bracket_re = re.compile(r"《([^》《]+?)》")
    count = 0

    def replace(m):
        nonlocal count
        inner = m.group(1).strip()
        # If `<doc_part> §<section>` form, split and try matching doc_part
        # so that 章节号嵌入书名号也能链接化
        candidates = [inner]
        sec_split = re.match(r"^(.+?)\s*§\s*(.+)$", inner)
        if sec_split:
            candidates.append(sec_split.group(1).strip())
        # Also strip _V{X.Y}(_YYYYMMDD)? trailing version tokens for fuzzy
        for c in list(candidates):
            base = re.sub(r"\s*V\d+(\.\d+)*(\s+\d+)?$", "", c)
            if base != c:
                candidates.append(base)
        # Try each candidate against lookup (longest match wins)
        import difflib
        for cand in candidates:
            for key, path in uniq:
                if cand == key or cand.startswith(key) or key.startswith(cand):
                    norm_path = path
                    if norm_path.startswith("../inputs/") and not norm_path.startswith("../../"):
                        norm_path = "../" + norm_path
                    count += 1
                    return f"[《{m.group(1)}》](<{norm_path}>)"
        # Fuzzy fallback: tolerate ≤ 2-char typos / variant naming
        # (e.g. "产品需求规格书" vs "产品规格书"). Threshold 0.85 chosen
        # to avoid cross-domain false matches.
        for cand in candidates:
            for key, path in uniq:
                ratio = difflib.SequenceMatcher(None, cand, key).ratio()
                if ratio >= 0.85:
                    norm_path = path
                    if norm_path.startswith("../inputs/") and not norm_path.startswith("../../"):
                        norm_path = "../" + norm_path
                    count += 1
                    return f"[《{m.group(1)}》](<{norm_path}>)"
        return m.group(0)

    new_sec = bracket_re.sub(replace, sec_text)
    new_text = text[:sec_m.start()] + new_sec + text[sec_m.end():]
    # Need to mutate caller's text — return new text via assignment is
    # not possible since str is immutable; caller must assign result.
    # We'll use a side-channel: return (count, new_text)
    return (count, new_text)


def _auto_inline_cross_refs(swrs: list[dict], spec_id: str) -> int:
    """V2.8 — auto-inline residual cross-SWR jumps in prohibited body fields.

    Scans each SWR's body fields (excluding the 4 exempt fields:
    接口依赖/关联需求/上层追溯/需求来源) for cross-SWR references of the
    form ``[SW-SRS-xxx](#...)`` or ``见 SW-SRS-xxx``.  For each found
    reference, looks up the target SWR's 功能描述 first sentence and appends
    it as an inline summary ``（即 {target_summary}）``, converting the jump
    into a self-contained description that passes V30.

    Returns count of references auto-inlined.
    """
    # Build lookup: formal_id → 功能描述 first sentence
    # V2.12.1 — 句点仅在后跟空白/括号时视为句子结束（避免 V1.6.1.md 链接内 '.' 截断）；
    # 无句点分隔符时兜底匹配到行尾（$），由 _truncate_safe 安全截断
    FUNC_DESC_RE = re.compile(
        r"^- \*\*功能描述\*\*\s*[:：]\s*(.+?)(?=[。]|\.[\s（(]|$)", re.MULTILINE)

    def _truncate_safe(desc: str, limit: int = 120) -> str:
        """V2.12.1 — 截断到 limit 内且不切断 markdown 链接/括号（修复内联残片）：
        1) 截断处存在未闭合 '['（链接被切断）→ 回退到最后一个 ']'；
        2) '（' 多于 '）'（括号未闭合）→ 回退到最后一个 '（' 之前；
        3) 去尾随标点。"""
        if len(desc) <= limit:
            return desc.rstrip('，,；; ')
        cut = desc[:limit]
        # 1) 未闭合 markdown 链接
        if cut.count('[') > cut.count(']'):
            last_close = cut.rfind(']')
            if last_close > 0:
                cut = cut[:last_close + 1]
        # 2) 未闭合括号
        if cut.count('（') > cut.count('）'):
            last_open = cut.rfind('（')
            if last_open > 0:
                cut = cut[:last_open]
        return cut.rstrip('，,；; ')

    desc_map: dict[str, str] = {}
    for s in swrs:
        fm = FUNC_DESC_RE.search(s["body"])
        if fm:
            desc = fm.group(1).strip()
            # Truncate to ~120 chars for inline use（安全截断）
            desc_map[s["formal_id"]] = _truncate_safe(desc)

    if not desc_map:
        return 0

    EXEMPT_FIELDS = {"接口依赖", "关联需求", "上层追溯", "需求来源"}
    FIELD_LINE_RE = re.compile(r"^- \*\*([^*]+)\*\*\s*[:：]")
    # Cross-SWR ref: [SW-SRS-xxx](#...) or bare SW-SRS-xxx preceded by 见/参见/详见/参考
    XREF_LINK_RE = re.compile(
        rf"(?:(?:参见|详见|参考|见)\s*)?"
        rf"\[({re.escape(spec_id)}-SWR-[A-Z]+-\d{{4}})\]\(#[^)]+\)"
    )
    XREF_BARE_RE = re.compile(
        rf"(?:参见|详见|参考|见)\s*"
        rf"({re.escape(spec_id)}-SWR-[A-Z]+-\d{{4}})"
        rf"(?!\s*(?:\{{|（).*?(?:\}}|）))"  # not already followed by inline summary
    )

    total = 0
    for s in swrs:
        out_lines = []
        for ln in s["body"].splitlines(keepends=False):
            fm = FIELD_LINE_RE.match(ln)
            if fm and fm.group(1).strip() in EXEMPT_FIELDS:
                out_lines.append(ln)
                continue
            # Replace [SW-SRS-xxx](#...) with inline summary
            def _repl_link(m):
                nonlocal total
                target_id = m.group(1)
                if target_id not in desc_map or target_id == s["formal_id"]:
                    return m.group(0)  # keep original
                summary = desc_map[target_id]
                total += 1
                return f"（即 {summary}）"
            ln = XREF_LINK_RE.sub(_repl_link, ln)
            # Replace 见 SW-SRS-xxx (bare, not linked) with inline summary
            def _repl_bare(m):
                nonlocal total
                target_id = m.group(1)
                if target_id not in desc_map or target_id == s["formal_id"]:
                    return m.group(0)
                summary = desc_map[target_id]
                total += 1
                return f"（即 {summary}）"
            ln = XREF_BARE_RE.sub(_repl_bare, ln)
            out_lines.append(ln)
        s["body"] = "\n".join(out_lines)
        if not s["body"].endswith("\n"):
            s["body"] += "\n"
    return total


def merge(spec_id: str, partial_dir: Path, config: dict,
          prd_index_path: str, output_path: Path) -> dict:
    """End-to-end merge: load partials → strip dividers → assign IDs →
    rewrite cross-refs → normalize links → assemble document.

    Returns a summary dict (also written to id_map.json next to output)."""
    global _OUT_DEPTH
    _out_parent = Path(output_path).parent
    if _out_parent.is_absolute():
        try:
            _out_parent = _out_parent.relative_to(Path.cwd())
        except ValueError:
            _out_parent = Path(*_out_parent.parts[-4:])
    # 产物深度 = 父目录组件数 - 1（project/specs/sw-srs → 2 级；…/sw-srs/mcu → 3 级）
    _OUT_DEPTH = max(len(_out_parent.parts) - 1, 1)
    # Read prd_id_pattern from prd_index (set by prd_parser at parse time)
    with open(prd_index_path, encoding="utf-8") as fh:
        prd_index = json.load(fh)
    prd_id_pattern = prd_index.get("prd_id_pattern", DEFAULT_PRD_ID_PATTERN)

    shard_order = [d["id"] for d in config["domains"]]

    # V2.5: pre-check — reject short-form `IF-T{seq}` references (cross-domain
    # ambiguous; same IF-T006 means different interfaces in different domains).
    validate_no_short_form(partial_dir, shard_order)

    swrs = load_all_partials(partial_dir, shard_order)

    # V2.1/V2.3/V2.4: auto-reclassify legacy RES/PERF/SAF → FUN
    reclassified_res = 0
    for s in swrs:
        if s["cat"] in LEGACY_CATS:
            s["cat"] = "FUN"
            reclassified_res += 1

    # Strip dividers + normalize links per body BEFORE id rewrite,
    # so cross-refs are also fixed.
    for s in swrs:
        s["body"] = strip_category_dividers(s["body"])

    id_map = assign_formal_ids(swrs, spec_id, shard_order)

    # Length-descending temp-id rewrite (over body + title)
    for s in swrs:
        s["body"] = rewrite_temp_ids(s["body"], id_map)
        s["title"] = rewrite_temp_ids(s["title"], id_map)
        s["body"] = normalize_links(s["body"])

    # V2.5: normalize 接口依赖 field BEFORE inject_related_field so 关联需求
    # derivation can correctly read already-cleaned IF refs.
    if_dep_rewritten = normalize_interface_dep_field(swrs, spec_id)

    # V2.5: inject 「关联需求」field — derive from STRUCTURAL relations
    # (same PRD-ID siblings + IF reverse refs). Must run AFTER formal_id
    # rewrite AND interface-dep normalization.
    related_injected = inject_related_field(swrs, spec_id, prd_id_pattern)

    # B 阶段 NEW — protocol_anchors 自动注入：扫每条 SWR body 命中协议码 / 术语，
    # 在「需求来源」字段追加文档章节链接（跨域协议引用补全）.
    proto_links_injected = inject_protocol_anchors(swrs, config)

    # V2.4: linkify bare SWR-ID occurrences to clickable markdown anchors
    # (general safety net for any remaining bare IDs in other body fields).
    linkified = linkify_swr_refs(swrs, spec_id)

    # V2.7 NEW: 分离"无需实现"需求到独立文档（补充参考，不影响主spec）
    # 识别标题中含 [PRD描述与实际需求不符，无需实现] 标记的 SWR
    # V2.8 FIX: 不将"无需实现"条目从主spec移除 —— 移除会导致:
    #   V2 编号缺口 / V7/V19 PRD覆盖率fail / V25 关联需求悬空
    # 主spec保留全部条目（含标注），not-implemented文件作为补充参考
    # V2.19: 识别全部「无需实现]」标记家族（PRD 不符 / 跨轨归属 / 项目级商业指标）
    NOT_IMPL_MARKERS = ("无需实现]",)
    swrs_not_impl = [s for s in swrs if any(m in s["title"] for m in NOT_IMPL_MARKERS)]

    # V2.8: auto-inline residual cross-SWR jumps in body fields.
    # Workers sometimes write "见 FUN-xxxx" even with V2.8 prompt constraints.
    # This post-processing step detects such references in prohibited body
    # fields and inlines the referenced SWR's 功能描述 as a brief suffix,
    # keeping the original reference as context.
    auto_inlined = _auto_inline_cross_refs(swrs, spec_id)

    today = datetime.now().strftime("%Y-%m-%d")

    # 生成主文档（含全部 SWR，包括标注为"无需实现"的条目）
    pre = build_preamble(spec_id, prd_index_path, config, today)
    chapters = [build_chapter(c, swrs, shard_order, config) for c in CATS]
    rtm = build_rtm(swrs, prd_id_pattern)
    stats = build_stats(swrs, config)
    final = pre + "\n\n---\n\n".join(chapters) + "\n" + rtm + stats + "\n"

    # V2.4: linkify `《文档名》` references in §7 TBD table to markdown links
    doc_link_result = linkify_doc_names_in_tbd(final, config)
    if isinstance(doc_link_result, tuple):
        doc_links_count, final = doc_link_result
    else:
        doc_links_count = 0

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(final, encoding="utf-8")

    # V2.7 NEW: 生成"无需实现"需求独立文档
    not_impl_path = None
    not_impl_count = 0
    if swrs_not_impl:
        not_impl_count = len(swrs_not_impl)
        # 命名前缀不含 "sw-srs-"：本 stage 的 spec_id 恒为 SW-SRS-<project>，lower 后必以
        # "sw-srs-" 开头，若以 spec_id 打头命名会与主文档同落 verify 的主文档 glob
        # `sw-srs-*.md`（verify 要求恰好 1 份）→ 结构性撞名。故按 id-map-{裸 spec_id} /
        # tbd-{裸 spec_id} 同款「裸 spec_id + 前缀先行」口径命名为 not-implemented-{裸 spec_id}。
        not_impl_path = output_path.parent / f"not-implemented-{sibling_stem(spec_id)}.md"
        # 构建"无需实现"文档的前言（修改标题和描述）
        not_impl_pre = pre.replace(
            f"# {spec_id} 软件需求规格",
            f"# {spec_id} 无需实现需求清单"
        )
        # 添加说明段落
        not_impl_intro = """

> **文档说明**：本文档列出因 PRD 描述与实际需求不符而标注为"无需实现"的需求。
> 这些需求已从主 SW-SRS 文档中分离，保留在此作为追溯记录。

"""
        not_impl_pre = not_impl_pre.split("\n\n", 1)[0] + not_impl_intro + not_impl_pre.split("\n\n", 1)[1]

        not_impl_chapters = [build_chapter(c, swrs_not_impl, shard_order, config) for c in CATS]
        not_impl_rtm = build_rtm(swrs_not_impl, prd_id_pattern)
        not_impl_stats = build_stats(swrs_not_impl, config)
        not_impl_final = (
            not_impl_pre +
            "\n\n---\n\n".join(not_impl_chapters) +
            "\n" + not_impl_rtm + not_impl_stats + "\n"
        )
        not_impl_path.write_text(not_impl_final, encoding="utf-8")

    map_path = output_path.parent / f"id-map-{sibling_stem(spec_id)}.json"
    map_path.write_text(json.dumps(id_map, ensure_ascii=False, indent=2),
                        encoding="utf-8")

    # Independent TBD clarification workbench (sibling of SW-SRS-XXX.md)
    tbd_path = output_path.parent / f"tbd-{sibling_stem(spec_id)}.md"
    tbd_text = render_tbd_file(spec_id, swrs, output_path.name)
    tbd_path.write_text(tbd_text, encoding="utf-8")
    tbd_count = len(collect_tbd_rows(swrs))

    residual = re.findall(r"[Dd]\d+[A-Za-z]?-SWR-(?:FUN|IF|SAF|PERF|RES)-T\d+", final)
    result = {
        "output": str(output_path),
        "id_map": str(map_path),
        "tbd_output": str(tbd_path),
        "tbd_count": tbd_count,
        "swr_total": len(swrs),
        "swr_normal": len(swrs),
        "swr_not_implemented": not_impl_count,
        "by_cat": {c: sum(1 for s in swrs if s["cat"] == c) for c in CATS},
        "by_cat_normal": {c: sum(1 for s in swrs if s["cat"] == c) for c in CATS},
        "residual_temp_ids": len(residual),
        "lines": final.count("\n"),
        "chars": len(final),
        "prd_id_pattern": prd_id_pattern,
        "reclassified_res_to_fun": reclassified_res,
        "protocol_anchor_links_injected": proto_links_injected,
        "cross_refs_auto_inlined": auto_inlined,
    }
    if not_impl_path:
        result["not_impl_output"] = str(not_impl_path)
    return result
