"""config_gen.py — 从 PRD 自动生成 swe-swr-config.yaml 骨架（gen-config 子命令核心）。

职责：
- 复用 prd_parser.parse_prd() 拿到 functional_domains / entries / ref_docs
- 把 §3.2.x 功能域直接映射为 config.domains[]（id/name/prd_ids）
- 把 §3.2.x 每条需求「来源」列（entry.source_docs）聚合为该域 docs[]
- 把 §4 性能 P 类 ID 按前缀（= 功能域序号）归入对应功能域；无同序号功能域者排除
- 元信息（prd_file/changelog/protocol_anchors）填机械值；judgment 字段
  （constraint_focus/critical/project_name）留 TODO 占位

设计原则：
- 纯函数，无磁盘副作用（写出由本策略 scripts/run.py 负责）
- 100% 从 PRD 派生，不依赖 knowledge/index.md 或外部假设
- 生成物与 load_config 同构，生成后由 validate-config 自检

YAML 序列化刻意手写（非 yaml.safe_dump），以保留注释/字段顺序/分步说明，
与随 cell 的字段说明参考（references/config.example.yaml）风格一致，便于人工复核。
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Optional
from urllib.parse import unquote

import prd_parser
# vendored（YAML→stdlib 改造）：旧 import partial_io.split_doc_name → 本仓把该函数收敛进
# prd_parser（同文件随 cell vendored，零跨 cell 依赖；语义=旧 partial_io._VERSION_STRIP_RE）。
from prd_parser import split_doc_name  # noqa: F401  (vendor of partial_io.split_doc_name)

# ---------------------------------------------------------------------------
# P 类性能 ID → 功能域 映射规则（按域序号派生，零项目硬编码）
# ---------------------------------------------------------------------------
# PRD §4 性能需求与 §3.2.x 功能域同编号：REQ-P-{domain_seq:02d}{seq:04d}
# ——前缀 2 位即目标功能域序号（01 → §3.2.1 的 domain-1），故按域序号直接派生。
# 前缀无同序号功能域 → 该条性能需求不属于任何软件功能域（整车/硬件件），记入 excluded。
# H / M / T / R 类（硬件/结构/试验/法规）整体排除，不计入软件需求分片。
#
# 历史（勿回退）：旧实现硬编码上一项目 PRD §4 子节布局的前缀表（13→定位 / 14→电源管理 /
# 17→指示灯）。换产品后前缀键全不命中——性能需求被静默整批排除，且侥幸命中的一条（前缀恰为
# 13）被送进语义无关的「定位」域。派生规则改为与编号绑定后，换产品无需改本表。
#
# 逃生门（换 PRD 布局时按需启用；命中即优先于域序号派生）：
#   P_PREFIX_DOMAIN  —— 指定前缀改指某功能域（按功能域名）
#   P_PREFIX_EXCLUDE —— 指定前缀整体排除（软件不实现的硬件件）
P_PREFIX_DOMAIN: dict[str, str] = {}
P_PREFIX_EXCLUDE: set[str] = set()

# 排除的需求类别字母（整体不进 domains）
EXCLUDED_CLASSES = {"H", "M", "T", "R"}

# PRD-ID 形状解析（类别字母 / P 前缀）复用 prd_parser 的格式无关 helper，
# 避免本模块硬编码 REQ-X- 形态导致非 REQ 前缀 PRD（如 F-010001）静默漏域。


# ---------------------------------------------------------------------------
# 路径规范化：PRD「来源」链接路径 → config 约定路径
# ---------------------------------------------------------------------------
def _normalize_doc_path(raw_path: str) -> str:
    """把 PRD 链接里的相对路径转成 config 约定的 ``../inputs/...`` 形态。

    PRD 位于 project/specs/prd/，其「来源」链接用 ``../../inputs/parsed/...``（两级回退）；
    config 位于 project/inputs/extracted/swe-swr/，约定用 ``../inputs/parsed/...``（一级回退，
    被 swr_io.resolve_doc_path / doc_mapper 用「剥一个 ../ 前缀拼 project/」的方式解析）。

    处理：
      - URL 解码（%20 → 空格等）
      - 剥离所有前导 ``../`` / ``./``，统一前置一个 ``../``
    """
    if not raw_path:
        return ""
    p = unquote(raw_path).strip()
    # 剥离前导 ./ 与 ../
    p = re.sub(r'^(?:\.\./)+', '', p)
    p = re.sub(r'^\./', '', p)
    return f"../{p}"


def _derive_project_meta(ref_docs: list[dict], prd_path: Path) -> tuple[str, str]:
    """从 PRD §1.2 引用文件表里的「产品规格书」文档名派生 project_name / product_model。

    约定：§1.2 表中文档名含「规格书/产品方案/功能规范」的即产品规格书（如
    ``<产品>_<型号>智能中控产品规格书_V1.0.md``）。清洗规则：
      去扩展名 → 去版本号(_V1.0 等) → 去「产品规格书/规格书/产品方案/功能规范」 → 下划线转空格

    派生失败（无产品规格书文档）时回退到 PRD 文件名。
    返回 (project_name, product_model)。本函数纯启发式，产出可直接用于 config；
    如需精调业务命名，事后人工改 config 即可——但非必须。
    """
    spec_name = ""
    for rd in ref_docs or []:
        nm = (rd.get("doc_name") or "").strip()
        if "规格书" in nm or "产品方案" in nm or "功能规范" in nm:
            spec_name = nm
            break
    if not spec_name:
        # 回退：用 PRD 文件名（去扩展名）
        spec_name = prd_path.stem
    # 复用 prd_parser.split_doc_name 剥 .md + 版本号（_V1.0 / _A1.4.01）—— 单一源，
    # 避免与 _VERSION_STRIP_RE 漂移。
    base, _ver = split_doc_name(spec_name)
    # 去「产品规格书 / 规格书 / 产品方案 / 功能规范」尾缀 + 下划线/连字符转空格（项目名特有清洗）
    s = (base.replace("产品规格书", "").replace("规格书", "")
             .replace("产品方案", "").replace("功能规范", ""))
    s = re.sub(r'[_\-]+', ' ', s).strip()
    s = re.sub(r'\s+', ' ', s)
    if not s:
        s = prd_path.stem
    return s, s


def _norm_basename(name: str) -> str:
    """basename 归一键（源 SI-18）：URL 解码、全角→半角、小写、剔除非中文字母数字。

    版本号分隔符差异（`V1.0.63` / `V1-0-63` / `V1_0_63`）与空格/全半角差异
    在本键下折叠为同值，供 parsed/ 树 basename 兜底匹配。
    """
    s = (name or "").strip()
    try:
        from urllib.parse import unquote as _unquote
        s = _unquote(s)
    except Exception:
        pass
    out = []
    for ch in s:
        o = ord(ch)
        if 0xFF01 <= o <= 0xFF5E:
            out.append(chr(o - 0xFEE0))
        elif ch == '\u3000':
            out.append(' ')
        else:
            out.append(ch)
    s = ''.join(out).lower()
    return re.sub(r'[^0-9a-z\u4e00-\u9fff]+', '', s)


def _parsed_basename_index(parsed_root: Path) -> dict:
    """parsed/ 树 basename 归一键 → config 约定相对路径（``../inputs/parsed/...``）。

    同键多文件（极少见的重名）取路径最短者，保证确定性。
    路径来源：策略 run.py 在工作区根执行，parsed 树即 ``project/inputs/parsed``
    （源版按 ``prd_path.parents`` 推导，属旧仓布局——本仓改为显式传入单一来源）。
    """
    idx: dict = {}
    if not parsed_root or not Path(parsed_root).is_dir():
        return idx
    for p in Path(parsed_root).rglob("*.md"):
        if ".bak" in p.name or "snapshot" in p.name.lower():
            continue
        key = _norm_basename(p.name)
        rel = "../inputs/parsed/" + p.relative_to(Path(parsed_root)).as_posix()
        if key not in idx or len(rel) < len(idx[key]):
            idx[key] = rel
    return idx


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------
def generate_config(prd_path: Path, parsed_root: Optional[Path] = None) -> tuple[dict, dict]:
    """从 PRD 生成 config dict（与 load_config 同构，但 spec_id 不写——由 yxspec.json 派生）。

    返回 (cfg, parsed)：
      cfg    — config dict（prd_file/project_name/.../domains[]/protocol_anchors/_excluded/_meta）
      parsed — prd_parser.parse_prd 的完整产物（functional_domains/entries/ref_docs/...），
               供调用方（cmd_gen_config）落盘 prd_index.json，避免 Step 3 parse-prd 重复解析。
    ``_excluded`` 与 ``_meta`` 为生成元信息，序列化时写为顶部注释，不进 YAML 数据。
    ``parsed_root`` = 原始文档树根（缺省 ``project/inputs/parsed``），供 SI-18 basename 兜底匹配。
    """
    parsed = prd_parser.parse_prd(prd_path)
    functional_domains = parsed["functional_domains"]
    ref_docs = parsed.get("ref_docs", []) or []
    parsed_root = Path(parsed_root) if parsed_root else Path("project/inputs/parsed")

    # 按 prd_id 去重：§3.1 功能清单总览行与 §3.2.x 详述行会重复同一 ID。
    # 偏好 §3.2.x 详述行：① 有功能域归属 > 无归属（总览行 domain_name=None）；
    # ② source_docs 带路径者更优；③ 描述更长者更优（总览行描述为空/极短）。
    # 三者同分才保留先见者——总览行与详述行同分时先见的是总览行（会丢域归属），故须显式判域。
    def _entry_score(e: dict) -> tuple:
        return (
            1 if e.get("domain_name") else 0,
            sum(1 for sd in e.get("source_docs", []) or [] if sd.get("path")),
            len(e.get("description") or ""),
        )
    best_by_id: dict[str, dict] = {}
    for e in parsed["entries"]:
        pid = e["prd_id"]
        cur = best_by_id.get(pid)
        if cur is None or _entry_score(e) > _entry_score(cur):
            best_by_id[pid] = e
    entries = list(best_by_id.values())

    # 域名/域序号 → 域 dict 索引（按 functional_domains 顺序）
    domains_by_name: dict[str, dict] = {}
    domains_by_seq: dict[int, dict] = {}
    domains_order: list[dict] = []
    for seq, fd in enumerate(functional_domains, start=1):
        dom = {
            "id": f"domain-{seq}",
            "name": fd["name"],
            "prd_ids": [],
            "docs": {},          # name → doc dict（有序去重）
            "docs_order": [],    # 保持首次出现顺序
            "_section": fd["section"],
        }
        domains_by_name[fd["name"]] = dom
        domains_by_seq[seq] = dom
        domains_order.append(dom)

    excluded: list = []        # (pid, reason) — 被排除的 PRD-ID 及原因（H/M/T/R + 无对应功能域的 P）

    def _exclude(pid: str, reason: str) -> None:
        excluded.append((pid, reason))

    def _add_doc(dom: dict, sd: dict) -> None:
        name = sd["name"]
        if not name:
            return
        # 过滤纯章节号伪文档名（来自 §3.1 功能清单总览行的「详细章节」列，如 "§3.2.1"）
        if re.match(r'^§', name):
            return
        path = _normalize_doc_path(sd.get("path", ""))
        if name not in dom["docs"]:
            dom["docs"][name] = {
                "name": name,
                "sections": [],
                "path": path,
            }
            dom["docs_order"].append(name)
        # 累积章节锚（去重保序）
        for sec in sd.get("sections", []) or []:
            if sec and sec not in dom["docs"][name]["sections"]:
                dom["docs"][name]["sections"].append(sec)
        # 路径回填：若首次入库时 path 为空，后续命中非空则补
        if not dom["docs"][name]["path"] and path:
            dom["docs"][name]["path"] = path

    def _resolve_perf_domain(prefix: str) -> Optional[dict]:
        """P 前缀 → 目标功能域；无解返回 None（调用方记入 excluded）。

        解析顺序：显式排除 → 显式改指（按域名）→ 域序号派生（前缀 2 位 = domain-<seq>）。
        末档即「P 编号与功能域编号同源」这一 PRD 约定；无同序号功能域 = 该条不属任何软件功能域。
        """
        if not prefix or prefix in P_PREFIX_EXCLUDE:
            return None
        name = P_PREFIX_DOMAIN.get(prefix)
        if name:
            return domains_by_name.get(name)
        return domains_by_seq.get(int(prefix)) if prefix.isdigit() else None

    # 第一遍：处理已归属功能域的条目（F 类，domain_id 非 None）
    for e in entries:
        dom_name = e.get("domain_name")
        if not dom_name or dom_name not in domains_by_name:
            continue
        dom = domains_by_name[dom_name]
        dom["prd_ids"].append(e["prd_id"])
        for sd in e.get("source_docs", []) or []:
            _add_doc(dom, sd)

    # 第二遍：处理无功能域归属的条目（P/H/M/T/R 类）
    for e in entries:
        if e.get("domain_name"):  # 已在第一遍处理
            continue
        pid = e["prd_id"]
        cls = prd_parser.extract_class_letter(pid)
        if not cls:
            # 编号格式无法判定类别 → 保守排除
            _exclude(pid, "编号格式无法判定类别字母")
            continue
        if cls in EXCLUDED_CLASSES:
            _exclude(pid, "类整体排除（H/M/T/R，软件不实现）")
            continue
        if cls != "P":
            # 非性能类、又无功能域归属 → 保守排除
            _exclude(pid, "非 P 类且无功能域归属（PRD 未挂 §3.2.x 域）")
            continue
        dom = _resolve_perf_domain(prd_parser.extract_perf_prefix(pid))
        if dom is not None:
            dom["prd_ids"].append(pid)
            for sd in e.get("source_docs", []) or []:
                _add_doc(dom, sd)
        else:
            # 前缀无对应功能域 → 排除并记录（整车/硬件件，软件不实现）
            _exclude(pid, "P 前缀无对应功能域（校验 config P_PREFIX_DOMAIN 逃生门/PRD 编号布局）")

    # §1.2 引用文件表：文档名 → 规范路径（用于回填 docs path）
    ref_path_by_name: dict[str, str] = {}
    for rd in ref_docs:
        nm = rd.get("doc_name", "").strip()
        if nm:
            ref_path_by_name[nm] = _normalize_doc_path(rd.get("path", ""))

    # 回填：对 docs path 仍为空的，尝试用 §1.2 表按 basename 解析
    for dom in domains_order:
        for name in dom["docs_order"]:
            doc = dom["docs"][name]
            if not doc["path"] and name in ref_path_by_name:
                doc["path"] = ref_path_by_name[name]

    # 组装最终 domains（剥离内部辅助键）
    out_domains = []
    dropped_docs: list = []    # [{domain, name, reason}] — 路径无法解析的文档（源 SI-20 留痕）
    bindex = _parsed_basename_index(parsed_root)   # SI-18：parsed/ 树 basename 归一兜底索引
    for dom in domains_order:
        docs_list = []
        for name in dom["docs_order"]:
            d = dom["docs"][name]
            if not d["path"]:
                # SI-18：PRD 来源列名称与 §1.2 登记名存在全半角/空格/版本分隔符差异时，
                # 按 basename 归一键在 parsed/ 树兜底匹配（drop 前最后机会）
                hit = bindex.get(_norm_basename(name))
                if not hit:
                    # 路径解析失败（散文引用 + §1.2表无登记 + basename 无命中）→ 不发射，
                    # 否则 validate-config 会因 parsed_path 空报错且 Worker 也读不到。
                    dropped_docs.append({
                        "domain": dom["id"], "name": name,
                        "reason": "PRD 来源列引用在 §1.2 表与 parsed/ 树 basename 归一匹配均未命中",
                    })
                    continue
                d["path"] = hit
            secs = d["sections"]
            if secs:
                purpose = "本域 PRD 需求来源引用（§" + " / ".join(secs) + "）"
            else:
                purpose = "本域 PRD 需求来源引用"
            docs_list.append({
                "name": d["name"],
                "purpose": purpose,
                "parsed_path": d["path"],
                "raw_path": None,
                "critical": False,          # 默认非核心；V27 章节覆盖率降为 warn 不阻断
            })
        out_domains.append({
            "id": dom["id"],
            "name": dom["name"],
            "prd_ids": dom["prd_ids"],
            "constraint_focus": "",        # 默认空=无项目级特殊裁剪；pre-clarify 文件自动注入
            "docs": docs_list,
        })

    project_name, product_model = _derive_project_meta(ref_docs, prd_path)
    # SI-20：排除项逐条带原因（跨阶段追溯断点可见）；_excluded 保留纯 ID 列表兼容旧消费方
    excluded_prd_ids = [{"id": pid, "reason": reason} for pid, reason in excluded]
    cfg = {
        "prd_file": str(prd_path).replace("\\", "/"),
        "project_name": project_name,
        "product_model": product_model,
        "version": "V1.0",
        "constraint_files": [],
        "changelog_md": _default_changelog(),
        "domains": out_domains,
        "protocol_anchors": {"codes": {}, "terms": {}},
        "_excluded": sorted(set(pid for pid, _ in excluded)),
        "_excluded_prd_ids": excluded_prd_ids,
        "_dropped_docs": dropped_docs,
        "_meta": {
            "functional_domain_count": len(functional_domains),
            "total_entries": len(entries),
            "excluded_count": len(set(pid for pid, _ in excluded)),
            "dropped_docs_count": len(dropped_docs),
        },
    }
    return cfg, parsed


def _default_changelog() -> str:
    return (
        "| 序号 | 日期 | 版本 | 变更内容 |\n"
        "|---|---|---|---|\n"
        "| 1 | YYYY-MM-DD | V1.0 | 初版 — gen-config 从 PRD 自动生成骨架 |\n"
    )


# ---------------------------------------------------------------------------
# YAML 序列化（手写，保留字段顺序与分节注释；零人工干预，无 TODO 占位）
# ---------------------------------------------------------------------------
def render_config_yaml(cfg: dict) -> str:
    """把 generate_config 的 dict 渲染成 config YAML 文本。

    零人工干预设计：所有字段已填可用默认值，产物可直接被 gate/parse-prd/brief_gen 消费。
    刻意不用 yaml.safe_dump：需保留字段顺序、分节注释与多行 changelog_md/constraint_focus。
    """
    lines: list[str] = []
    lines.append("# ============================================================================ ")
    lines.append("# swe-swr-config.yaml — 由 gen-config 从 PRD 自动生成（零人工干预）")
    lines.append("# spec_id 由 project/config/yxspec.json 派生（禁止硬编码，已省略本字段）")
    lines.append(f"# 源 PRD: {cfg['prd_file']}")
    meta = cfg.get("_meta", {})
    excl = cfg.get("_excluded", [])
    dropped = cfg.get("_dropped_docs", [])
    lines.append(
        f"# 生成统计：{meta.get('functional_domain_count', '?')} 功能域 / "
        f"{meta.get('total_entries', '?')} PRD 条目 / "
        f"{meta.get('excluded_count', 0)} 条排除（H/M/T/R + P 无对应功能域）"
    )
    if dropped:
        # SI-20：逐条留痕（域/文档名/原因），不再只给计数
        for d in dropped:
            lines.append(f"# [dropped-doc] {d['domain']}/{d['name']} — {d['reason']}")
        lines.append(f"# 路径未解析文档共 {len(dropped)} 个，已从 docs[] 省略（上方逐条留痕）")
    excluded_detail = cfg.get("_excluded_prd_ids", [])
    if excluded_detail:
        lines.append(f"# 排除 PRD-ID 明细（{len(excluded_detail)} 条，逐条原因）：")
        for x in excluded_detail:
            lines.append(f"# [excluded] {x['id']} — {x['reason']}")
    lines.append("# 默认值说明：constraint_focus 留空（pre-clarify 文件自动注入）；")
    lines.append("#   docs[].critical=false（V27 章节覆盖率降为 warn 不阻断）；")
    lines.append("#   protocol_anchors 留空（merger/verifier 跳过该机制）。均可事后按需精调。")
    lines.append("# ============================================================================ ")
    lines.append("")

    lines.append(f"prd_file: {cfg['prd_file']}")
    # spec_id 故意不写 —— 由 project/config/yxspec.json 派生（反例黑名单 #4）
    lines.append("# spec_id: 由 project/config/yxspec.json 自动派生，此处不硬编码")
    if cfg.get("track"):
        # 双轨命名空间：swr_io.load_config 据此给 spec_id 追加 -<track> 后缀（SWR 编号/产物文件名分轨）
        lines.append(f"track: {cfg['track']}")
    lines.append(f"project_name: \"{cfg['project_name']}\"")
    lines.append(f"product_model: \"{cfg['product_model']}\"")
    lines.append(f"version: \"{cfg['version']}\"")
    lines.append("")
    # constraint_files 按实际内容渲染（空/缺省保持 `[]` 原样，round-trip 向后兼容）；
    # 非空 = 产品级隐性需求等已注入（config-inject-implicit），merger 据此写 SW-SRS §3.1
    cf_render = cfg.get("constraint_files") or []
    if cf_render:
        lines.append("# 项目级约束文档（含产品级隐性需求 implicit-prd，存在才注入）")
        lines.append("constraint_files:")
        for _f in cf_render:
            lines.append(f"  - {_f}")
    else:
        lines.append("constraint_files: []")
    lines.append("")
    lines.append("changelog_md: |")
    for cl in cfg["changelog_md"].splitlines():
        lines.append(f"  {cl}")
    lines.append("")
    lines.append("# ── 域分片方案（来自 PRD §3.2.x 功能域 + §4 性能 P 类归域）────")
    lines.append("domains:")
    for dom in cfg["domains"]:
        lines.append("")
        lines.append(f"  - id: {dom['id']}")
        lines.append(f"    name: {dom['name']}")
        if dom["prd_ids"]:
            lines.append("    prd_ids:")
            for pid in dom["prd_ids"]:
                lines.append(f"      - {pid}")
        else:
            # 空列表必须显式渲染为 []，否则裸 key `prd_ids:` 会被 YAML 解析为 None，
            # 导致下游 len(d["prd_ids"]) 崩溃（空功能域场景）。
            lines.append("    prd_ids: []")
        # constraint_focus 空串 → 渲染为空块（YAML 合法，brief 不注入特殊约束）
        lines.append("    constraint_focus: |")
        for cl in dom["constraint_focus"].splitlines():
            lines.append(f"      {cl}")
        if dom["docs"]:
            lines.append("    docs:")
            for doc in dom["docs"]:
                lines.append(f"      - name: \"{doc['name']}\"")
                lines.append(f"        purpose: \"{doc['purpose']}\"")
                pp = doc.get("parsed_path")
                rp = doc.get("raw_path")
                lines.append(f"        parsed_path: \"{pp or ''}\"")
                # raw_path 仅轨注入文档（baselines 等无 parsed 版事实源）非空；母版派生文档恒为 null
                lines.append(f"        raw_path: \"{rp}\"" if rp else "        raw_path: null")
                lines.append(f"        critical: {'true' if doc.get('critical') else 'false'}")
        else:
            lines.append("    docs: []")
    lines.append("")
    lines.append("# ── 协议锚点表（留空 = merger/verifier 跳过，向后兼容）────")
    lines.append("protocol_anchors:")
    lines.append("  codes: {}")
    lines.append("  terms: {}")
    lines.append("")
    return "\n".join(lines)
