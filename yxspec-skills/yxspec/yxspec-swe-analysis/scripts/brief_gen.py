"""brief_gen.py — Step 5 Deterministic brief generator.

Reads:
  - prd_index.json (from prd_parser)
  - shard_plan.json (pinned in project config — shard-from-config)
  - project config YAML (per-domain constraint focus + doc indexes)

Writes:
  - swe-swr-brief-{shard_id}.md  (one per domain)

100% deterministic — same inputs ⇒ identical output bytes.
"""

from __future__ import annotations
import re
from datetime import datetime
from pathlib import Path


# ---------------------------------------------------------------------------
# ASIL inference (same heuristic everywhere)
# ---------------------------------------------------------------------------
SAFE_KW = ["安全", "加密", "鉴权", "互认", "授权", "证书", "密钥",
           "防篡改", "防重放", "锁车", "失效", "降级"]
LEGAL_KW = ["GB", "法规", "强制"]


def asil_hint(entry: dict) -> str:
    desc = (entry.get("description", "") + " " +
            entry.get("title", "") + " " +
            entry.get("name", ""))
    if any(k in desc for k in LEGAL_KW):
        return "ASIL-A"
    if any(k in desc for k in SAFE_KW):
        return "ASIL-A"
    return "QM"


# ---------------------------------------------------------------------------
# Constants — kept ONCE here so brief format never drifts
# ---------------------------------------------------------------------------
# vendored（YAML→stdlib 改造）：约束源路径收敛到随 cell 的 swr_io 单源
# （= 旧 partial_io.PRE_CLARIFY_PATH + 本模块 ANSWERED_DECISIONS_PATH 双副本）。
from swr_io import ANSWERED_DECISIONS_PATH, DEFAULT_PRD_ID_PATTERN, PRE_CLARIFY_PATH  # noqa: F401


def load_pre_clarify_content() -> str | None:
    """V2.6 — 加载最高优先级约束文件内容（若存在）。"""
    if PRE_CLARIFY_PATH.exists():
        try:
            return PRE_CLARIFY_PATH.read_text(encoding="utf-8").strip()
        except OSError:
            return None
    return None


def _constraint_sources() -> list[tuple[Path, int, str]]:
    """B3 — 枚举现存的最高优先级约束源：[(path, line_count, 定位说明)]。

    两类源解耦：
    - answered-decisions.md：clarify 自动导出的澄清答案（机读可信，答案投影）
    - sw_srs_pre_clarify.md：项目手写架构级最高约束（可选）
    均缺失则返回空列表，退回旧行为（不注入 §1.A）。
    """
    sources = []
    if ANSWERED_DECISIONS_PATH.exists():
        try:
            n = len(ANSWERED_DECISIONS_PATH.read_text(encoding='utf-8').splitlines())
            sources.append((ANSWERED_DECISIONS_PATH, n, '澄清答案（clarify 自动导出，机读可信）'))
        except OSError:
            pass
    if PRE_CLARIFY_PATH.exists():
        try:
            n = len(PRE_CLARIFY_PATH.read_text(encoding='utf-8').splitlines())
            sources.append((PRE_CLARIFY_PATH, n, '项目手写架构级最高约束（可选）'))
        except OSError:
            pass
    return sources


def pre_clarify_block() -> str:
    """V2.6/B3 — 渲染 §1.A 项目最高优先级约束节（answered-decisions + 手写 pre-clarify）。

    V2.6.3优化：仅注入路径+规则引用，不注入全文（Worker需直接Read避免Brief过大）
    B3：支持多个约束源（澄清答案 + 手写架构约束），均缺失则不注入（向后兼容）。
    """
    sources = _constraint_sources()
    if not sources:
        return ""

    src_lines = '\n'.join(
        f'> - `{path}`（约{lc}行，{desc}）' for path, lc, desc in sources
    )

    return f"""
## §1.A 项目最高优先级约束（V2.6/B3 强制读入）

> **约束源（存在即必读，缺失跳过）**：
{src_lines}
> **优先级**：约束源 > PRD > 原始文档（冲突时一律以约束源为准）
> **冲突处置**：PRD矛盾时保留SWR但标题追加 ` [PRD描述与实际需求不符，无需实现]`
> **Worker义务**：必须 Read 上述现存文件全文，逐条对照本域 PRD-ID；
>   answered-decisions.md 中"决策"为澄清后的权威结论，对应 CLQ-id 须标注到受影响 SWR。

详细规则见 Agent 第一原则2 + 第一原则24。

---
"""


SHARED_CONSTRAINT_HDR = """**【本项目特殊约束 — 由项目配置文件 `constraint_focus` 字段注入】**

以下为针对本域裁剪的具体约束文本，Worker 在分解 SWR 时必须全文遵守："""

# Worker 执行规则指针——权威规则在 Agent(swe-analysis-worker.md V2.13.2) 26 条第一原则，
# brief 不重述规则正文（避免与 Agent 双份维护漂移），只给本域实例化参数 + 自检清单。
# 硬 fail / warn 分级与 Agent Step 5「失败策略」严格一致，改动需两侧同步。
V18_RULES = """### Worker 执行规则

**权威规则**：Agent 系统 prompt（swe-analysis-worker.md V2.13.2）的 26 条第一原则；本 brief 只承载**本域实例化参数**（编号前缀、PRD 清单、constraint_focus），不重述通用规则正文。

**自检清单**：Agent Step 5 C1~C25（与 Agent「失败策略」分级一致）：
- **硬 fail**（必须全 PASS 才能返回）：C1 字段完整 / C1b 无私有字段 / C2 上层追溯 / C3 ASIL / C4 编号格式 / C7 需求来源字段 / C8 orphan / C12 FUN 字段矩阵 / C15 PRD 覆盖 / C16 IF 功能描述 / C20 接口依赖短形式 / C21 废弃类别
- **warn**（修正后重检，不强制阻断返回）：C5 空描述 / C6 体量 / C9 brief 残留 / C10 来源链接 / C11 派生覆盖 / C13 反臆造 / C14 参数证据 / C17 章节白名单 / C18 数值一致性 / C19 body 自包含 / C22 pre-clarify 标注
"""


# ---------------------------------------------------------------------------
# Section builders
# ---------------------------------------------------------------------------
def prd_table(entries: list[dict], f_ids: list[str]) -> str:
    rows = ["| PRD 编号 | 标题 | PRD 锚点 | 描述摘要 | 关联来源 |",
            "|----------|------|---------|---------|----------|"]
    lookup = {e["prd_id"]: e for e in entries}
    for fid in f_ids:
        e = lookup.get(fid)
        if not e:
            rows.append(f"| {fid} | （PRD索引未找到） | — | — | — |")
            continue
        desc = (e.get("description", "") or "").replace("\n", " ").replace("|", "/")
        desc_summary = desc[:100] + ("…" if len(desc) > 100 else "")
        anchor = e.get("anchor") or ""
        src = (e.get("source", "") or "")
        src_short = re.findall(r"\[([^\]]+)\]", src)
        src_summary = (src_short[0][:60]
                       if src_short else (src[:60] if src else "—"))
        title = (e.get("title", "") or e.get("name", "")).replace("|", "/")
        rows.append(f"| {fid} | {title} | `#{anchor}` | {desc_summary} | {src_summary} |")
    return "\n".join(rows)


def doc_index_table(docs: list[dict]) -> str:
    if not docs:
        return "- （本域无关联文档，请在项目配置中补充）"
    rows = ["| 文档名 | 用途 | parsed 路径 | raw 路径 | 关联 PRD 条目 | 相关章节 |",
            "|--------|------|-------------|----------|---------------|----------|"]
    for d in docs:
        rows.append(
            f"| {d.get('name', '')} | {d.get('purpose', '')} | "
            f"`{d.get('parsed_path', '')}` | "
            f"`{d.get('raw_path') or '（与 parsed 路径相同或无）'}` | "
            f"{d.get('linked_prd_ids', '全域')} | "
            f"{d.get('linked_sections') or '（Worker 应逐章节扫描 §2.1 锚点表，至少覆盖核心段落）'} |"
        )
    return "\n".join(rows)


def asil_table(entries: list[dict], f_ids: list[str]) -> str:
    lookup = {e["prd_id"]: e for e in entries}
    rows = ["| PRD-ID | 名称 | 推导 ASIL | 依据 |",
            "|--------|------|----------|------|"]
    for fid in f_ids:
        e = lookup.get(fid)
        if not e:
            rows.append(f"| {fid} | （未找到） | QM | — |")
            continue
        h = asil_hint(e)
        reason = "含安全/法规关键词" if h != "QM" else "无安全/法规关键词"
        title = e.get("title", "") or e.get("name", "")
        rows.append(f"| {fid} | {title} | {h} | {reason} |")
    return "\n".join(rows)


def output_constraints(domain_id: str, f_ids: list[str],
                       constraint_focus: str) -> str:
    n = domain_id.split("-", 1)[-1]
    safe_n = "".join(c for c in n if c.isalnum()) or "X"
    return f"""## §6 输出约束（本域实例化参数）

> 通用规则（字段定义/类别/追溯格式/反臆造等）以 Agent 25 条第一原则为权威，此处只列**本域实例值**。

- **临时编号前缀**：`d{safe_n}-SWR-{{CAT}}-T{{SEQ:3}}`（{{CAT}} ∈ FUN/IF；本域编号示例 `d{safe_n}-SWR-FUN-T001`）
- **PRD 追溯路径前缀**：取本 brief §0 manifest 的 `prd_link_prefix` 值（已按 SW-SRS 产出目录计算好，勿臆造）；锚点用 §1 表「PRD 锚点」列的实际值
- **§SUMMARY**：另存到 `swe-swr-partial-{domain_id}-summary.md`（不追加进 partial 正文）

### 本域特殊约束（来自 project config）

{constraint_focus}

{V18_RULES}

### 本域 PRD 编号清单（产出必须 1:1 覆盖）

{', '.join(f_ids)}
"""


def neighbors_block(domains: list[dict], idx: int) -> str:
    parts = []
    if idx > 0:
        prev = domains[idx - 1]
        parts.append(f"- 前域 {prev['id']} {prev['name']}：{len(prev['prd_ids'])} 条 PRD 需求")
    if idx < len(domains) - 1:
        nxt = domains[idx + 1]
        parts.append(f"- 后域 {nxt['id']} {nxt['name']}：{len(nxt['prd_ids'])} 条 PRD 需求")
    return "\n".join(parts) if parts else "- 无相邻域"


def _doc_anchor_subsection(domain_def: dict, doc_anchor_index: dict | None) -> str:
    """V2.4 P0 — §2.1 文档章节锚点速查（仅在 doc_anchor_index 提供时渲染）.

    针对本域 docs 中列出的每个文档，输出已扫描的需求型 H 锚点，
    便于 Worker 精准定位章节（避免漏读，根除 V27 缺章节根因）.
    """
    if not doc_anchor_index:
        return ""
    docs = domain_def.get("docs", []) or []
    if not docs:
        return ""
    parts: list[str] = ["\n## §2.1 文档章节锚点速查（V2.4 — Worker 必读，防漏章节）\n"]
    parts.append(
        "> 本表由 `pipeline build-doc-anchor-index` 预扫产出。"
        "Worker 应**逐章节扫描**列出的需求型 H1~H4 章节；"
        "**不在表内的章节号禁止在「需求来源」字段中引用**"
        "（如表中只有 §4 而没有 §4.1，请引用 §4 而非自行推断 §4.1）。"
        "非需求章节（目录/前言/术语等）已自动过滤。\n"
    )
    found_any = False
    for d in docs:
        p = d.get("parsed_path") or d.get("raw_path") or ""
        name = Path(p).name
        info = (doc_anchor_index.get("documents") or {}).get(name)
        if not info:
            continue
        found_any = True
        critical_tag = " **[CRITICAL]**" if info.get("critical") else ""
        parts.append(f"\n### {name}{critical_tag}\n")
        parts.append("| 章节号 | 标题 | 行号 | level |")
        parts.append("|---|---|---|---|")
        for a in info.get("anchors", []):
            sec = a.get("section") or "—"
            title = (a.get("title", "") or "").replace("|", "/")
            parts.append(
                f"| {sec} | {title[:60]} | L{a.get('line', '?')} | H{a.get('level', '?')} |"
            )
    if not found_any:
        return ""
    return "\n".join(parts) + "\n"


def _protocol_anchor_subsection(project_cfg: dict) -> str:
    """B 阶段 — §2.2 跨域协议锚点速查表.

    把 config.protocol_anchors 的 codes / terms 表渲染为 markdown，
    让 Worker 在派生 SWR 时就有意识引用跨域协议（防止跨域漏引）.
    空配置 → 不渲染（向后兼容）.
    """
    pa = (project_cfg or {}).get("protocol_anchors") or {}
    codes = pa.get("codes") or {}
    terms = pa.get("terms") or {}
    if not codes and not terms:
        return ""

    parts: list[str] = ["\n## §2.2 跨域协议锚点速查表（B 阶段 — Worker 必读，防跨域漏引）\n"]
    parts.append(
        "> 本表跨所有域共享。如本域 SWR body（功能描述/处理规则/预期输出 等字段）"
        "出现表中协议码或术语，**必须**在「需求来源」字段引用对应文档章节。\n"
        "> merger 阶段会自动补全遗漏；verifier V34 拦截剩余漏引。\n"
    )

    if codes:
        parts.append("\n### 精确协议码（codes — 命中即必引）\n")
        parts.append("| 协议码 | 文档 | 章节 | 标题 |")
        parts.append("|---|---|---|---|")
        for code, info in codes.items():
            doc = (info or {}).get("doc", "—")
            sec = (info or {}).get("section", "—")
            lbl = (info or {}).get("label", "—")
            parts.append(f"| `{code}` | {doc} | {sec} | {lbl} |")

    if terms:
        parts.append("\n### 通用术语（terms — 仅当文档未通过 codes 引用时才补）\n")
        parts.append("| 术语 | 文档 | 章节 | 标题 |")
        parts.append("|---|---|---|---|")
        for term, info in terms.items():
            doc = (info or {}).get("doc", "—")
            sec = (info or {}).get("section", "—")
            lbl = (info or {}).get("label", "—")
            parts.append(f"| `{term}` | {doc} | {sec} | {lbl} |")

    return "\n".join(parts) + "\n"


def _cross_doc_subsection(domain_def: dict, prd_index: dict,
                          project_cfg: dict) -> str:
    """C 阶段 — §2.3 跨域必读文档（按本域 PRD 描述命中筛选）.

    扫描本域 PRD 描述对照 protocol_anchors 配置，列出本域 docs 之外、
    PRD 描述里实际命中的跨域文档章节，让 Worker 派生 SWR 前主动 Read。

    与 §2.2（B 阶段全表速查）的区别：
      §2.2：列出全部 protocol_anchors，跨所有域共享，事后 merger 兜底
      §2.3：仅按本域 PRD 描述命中筛选，事前预警
    """
    pa = (project_cfg or {}).get("protocol_anchors") or {}
    codes = pa.get("codes") or {}
    terms = pa.get("terms") or {}
    if not codes and not terms:
        return ""

    own_docs = {
        (doc.get("name") or "").strip()
        for doc in (domain_def.get("docs") or [])
    }
    prd_set = set(domain_def.get("prd_ids") or [])
    if not prd_set:
        return ""

    # hits[doc][(section, label)] = {(prd_id, kind, token), ...}
    hits: dict[str, dict[tuple[str, str], set[tuple[str, str, str]]]] = {}

    for entry in (prd_index or {}).get("entries", []) or []:
        pid = entry.get("prd_id")
        if pid not in prd_set:
            continue
        desc = (entry.get("description") or "") + " " + (entry.get("title") or "")

        for code, info in codes.items():
            doc = (info or {}).get("doc")
            if not doc or doc in own_docs:
                continue
            if re.search(r"\b" + re.escape(code) + r"\b", desc, re.IGNORECASE):
                key = ((info or {}).get("section", "—"),
                       (info or {}).get("label", "—"))
                hits.setdefault(doc, {}).setdefault(key, set()).add(
                    (pid, "code", code))

        for term, info in terms.items():
            doc = (info or {}).get("doc")
            if not doc or doc in own_docs:
                continue
            if re.search(re.escape(term), desc, re.IGNORECASE):
                key = ((info or {}).get("section", "—"),
                       (info or {}).get("label", "—"))
                hits.setdefault(doc, {}).setdefault(key, set()).add(
                    (pid, "term", term))

    if not hits:
        return ""

    parts: list[str] = [
        "\n## §2.3 跨域必读文档（C 阶段 — 按本域 PRD 描述命中筛选，Worker 必读）\n",
        "> 本表由 brief 渲染时扫描 §1 PRD 描述对照 `protocol_anchors` 配置生成。\n"
        "> Worker 在派生触发 PRD-ID 的 SWR 时，**必须** Read 列出的跨域文档章节，"
        "并把协议字段/参数/流程**内联**到 SWR body 字段（不仅仅在「需求来源」加链接）。\n"
        "> 漏读跨域文档会导致 SWR body 信息单薄；事后 merger 仅能补链接，"
        "不能补内容。\n",
    ]

    # 文档顺序：按 doc 名字典序固定（确定性输出）
    for doc in sorted(hits.keys()):
        parts.append(f"\n### {doc}\n")
        parts.append("| 章节 | 标题 | 命中 | 触发 PRD-ID |")
        parts.append("|---|---|---|---|")
        sec_map = hits[doc]
        for (sec, label) in sorted(sec_map.keys()):
            items = sec_map[(sec, label)]
            tokens = sorted({f"{tok}（{kd}）" for _, kd, tok in items})
            prds = sorted({p for p, _, _ in items})
            parts.append(
                f"| {sec} | {label} | {', '.join(tokens)} | "
                f"{', '.join(prds)} |"
            )

    return "\n".join(parts) + "\n"


def _uiue_link_subsection(domain_def: dict, uiue_matrix: dict | None) -> str:
    """V2.20 — §2.4 UIUE 交互单元清单（挂接矩阵本域切片；矩阵存在才渲染）.

    本域 = 挂接矩阵 owner_domain（主 REQ 所在域）。每行一个必承接 UXU（link / prd_gap；
    duplicate 已并入被合并单元的「并入」列），给出主 REQ 与通道 token 摘要；完整链路
    （①~⑤ + 异常）在矩阵 JSON 的 units[UXU].chains，Worker 按规则 12f 逐条承接。
    """
    if not uiue_matrix:
        return ""
    units = uiue_matrix.get("units") or {}
    mine = [(uid, u) for uid, u in units.items()
            if u.get("owner_domain") == domain_def.get("name")
            and u.get("disposition") in ("link", "prd_gap")]
    if not mine:
        return ""

    def _c(s, n):
        s = str(s or "").replace("|", "／").replace("\n", " ")
        return s if len(s) <= n else s[:n] + "…"

    rows = ["| UXU | 类型 | 交互 | 主 REQ | 通道 token（③） | 反馈 token（⑤） | 并入 | 屏数 |",
            "|-----|------|------|--------|----------------|----------------|------|------|"]
    for uid, u in mine:
        ch = [t for c in u.get("chains") or [] for t in c.get("channel") or []]
        fb = [t for c in u.get("chains") or [] for t in c.get("feedback_tokens") or []]
        kind = {"op": "操作", "event": "事件", "elem": "元素", "cond": "显示条件", "jump": "跳转",
                "gap": "未覆盖逻辑", "note": "备注"}.get(u.get("kind"), u.get("kind"))
        prd_txt = (u.get("prd") or ["（PRD 缺口）"])[0] if u.get("disposition") == "link" \
            else "PRD 缺口：" + ("、".join(u.get("prd") or []) or "无")
        rows.append(f"| {uid} | {kind} | {_c(u.get('title'), 70)} | {prd_txt} | "
                    f"{_c('、'.join(dict.fromkeys(ch)), 120) or '—'} | {_c('、'.join(dict.fromkeys(fb)), 90) or '—'} | "
                    f"{'、'.join(u.get('aliases') or []) or '—'} | {len(u.get('frames') or [])} |")
    src = uiue_matrix.get("_path", "uiue_link_matrix.json")
    return (f"\n## §2.4 UIUE 交互单元清单（V2.20 — 本域必承接 {len(mine)} 个 UXU，规则 12f）\n\n"
            f"> 完整交互链（①触发 ②本侧处理 ③通道 ④对端效果 ⑤界面反馈 ⚠异常）、事实原文与 UE 出处在 "
            f"`{src}` 的 `units[<UXU>]`（人工过目版 `project/specs/sw-srs/<track>/uiue-link-matrix-*.md`）"
            f"——**按 UXU 逐条 Read 后承接**。\n"
            f"> 每个 UXU 必须被 ≥1 条 SWR 承接：需求来源写 `[UXU-xxxx]`、处理规则写 `【交互链 UXU-xxxx】` ①~⑤ 块、"
            f"上层追溯含主 REQ；不承接须在 §SUMMARY `uxu_not_carried` 逐条写理由。\n\n"
            + "\n".join(rows) + "\n")


def render_brief(domain_def: dict, idx: int, all_domains: list[dict],
                 prd_index: dict, project_cfg: dict, prd_mtime: int,
                 doc_anchor_index: dict | None = None,
                 uiue_matrix: dict | None = None) -> str:
    """Render one full brief markdown."""
    spec_id = project_cfg["spec_id"]
    prd_file = project_cfg["prd_file"]
    # PRD link prefix relative to the SW-SRS output (project/specs/sw-srs[/<track>]/).
    # 双轨时 SW-SRS 落 <track>/ 子目录，产物到 project/ 需上行 3 级（单轨 2 级）。
    # Honors whatever case the config declares (prd/ or legacy PRD/), so
    # worker-generated 上层追溯 links point at the real PRD location.
    _srs_depth = 3 if str(project_cfg.get("track") or "").strip() else 2
    _prd_dir = str(Path(prd_file).parent).replace("\\", "/")
    if _prd_dir.startswith("project/"):
        _prd_dir = _prd_dir[len("project/"):]
    prd_link_prefix = ("../" * _srs_depth) + _prd_dir.rstrip("/") + "/"
    _swr_root = "project/inputs/extracted/swe-swr"
    if str(project_cfg.get("track") or "").strip():
        _swr_root += "/" + str(project_cfg["track"]).strip()
    domain_id = domain_def["id"]
    domain_name = domain_def["name"]
    f_ids = domain_def["prd_ids"]
    n = domain_id.split("-", 1)[-1]
    safe_n = "".join(c for c in n if c.isalnum()) or "X"
    constraint_focus = domain_def.get("constraint_focus", "（本域无项目特殊约束）")
    docs = domain_def.get("docs", [])
    anchor_section = _doc_anchor_subsection(domain_def, doc_anchor_index)
    proto_anchor_section = _protocol_anchor_subsection(project_cfg)
    cross_doc_section = _cross_doc_subsection(domain_def, prd_index, project_cfg)
    uiue_link_section = _uiue_link_subsection(domain_def, uiue_matrix)

    return f"""# Brief — {domain_id} {domain_name}

## §0 manifest

| key | value |
|-----|-------|
| shard_id | {domain_id} |
| domain | {domain_name} |
| output_path | `{_swr_root}/swe-swr-partial-{domain_id}.md` |
| temp_id_prefix | `d{safe_n}-SWR` |
| prd_filename | `{Path(prd_file).name}` |
| prd_link_prefix | `{prd_link_prefix}` |
| prd_spec_id | `{Path(prd_file).stem}` |
| prd_id_pattern | `{prd_index.get('prd_id_pattern', DEFAULT_PRD_ID_PATTERN)}` |
| prd_mtime | `{prd_mtime}` |
| target_spec_id | `{spec_id}` |
| version | V2.13.2 |

## §1 本域 PRD 需求条目（共 {len(f_ids)} 条）

{prd_table(prd_index['entries'], f_ids)}

### 本域特殊约束（来自项目配置 `constraint_focus`）

{constraint_focus}

---
{pre_clarify_block()}
{SHARED_CONSTRAINT_HDR}

## §2 原始文档路径索引（Worker 按需 Read）

{doc_index_table(docs)}

> **使用规则**：Worker 应优先 Read `parsed` 路径（已转为 .md）；parsed 路径上下文不足时可回退 `raw` 路径。每读一份文档须在 §SUMMARY 中登记。
{anchor_section}{proto_anchor_section}{cross_doc_section}{uiue_link_section}
## §3 ASIL 推导表

{asil_table(prd_index['entries'], f_ids)}

> 推导规则：含 `GB/法规/强制` → ASIL-A；含 `安全/加密/鉴权/互认/授权/证书/密钥/防篡改/防重放/锁车/失效/降级` → ASIL-A；其余 → QM。
> SWR 自身的 ASIL 等级 ≥ 此表推导值（编排器 V3 校验）。

## §4 邻域摘要

{neighbors_block(all_domains, idx)}

## §5 已有 SWR

（首次生成，无既有 SWR）

{output_constraints(domain_id, f_ids, constraint_focus)}
"""


def gen_all_briefs(prd_index: dict, project_cfg: dict, out_dir: Path,
                   prd_mtime: int, doc_anchor_index: dict | None = None,
                   uiue_matrix: dict | None = None) -> list[dict]:
    """Generate brief for every domain in project_cfg['domains']."""
    out_dir.mkdir(parents=True, exist_ok=True)
    written: list[dict] = []
    domains = project_cfg["domains"]
    for idx, dom in enumerate(domains):
        path = out_dir / f"swe-swr-brief-{dom['id']}.md"
        content = render_brief(dom, idx, domains, prd_index,
                               project_cfg, prd_mtime,
                               doc_anchor_index=doc_anchor_index,
                               uiue_matrix=uiue_matrix)
        path.write_text(content, encoding="utf-8")
        written.append({"path": str(path),
                        "shard_id": dom["id"],
                        "prd_count": len(dom["prd_ids"]),
                        "chars": len(content)})
    return written
