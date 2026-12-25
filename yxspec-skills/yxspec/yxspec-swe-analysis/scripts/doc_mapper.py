"""doc_mapper.py — 原始文档章节锚点预扫（Step 2.1）。

职责（V2.6 精简版）：
- 对 config.domains[*].docs[*] 声明的每个 parsed_path/.md 文档扫描 H1~H4 锚点
- 过滤非需求章节（目录/前言/术语/...），输出章节号树
- 产出 doc_anchor_index.json，供：
    * brief_gen §2.1 文档章节锚点速查节（防 Worker 漏读章节）
    * verifier V29（需求来源 §章节号真实性校验）

历史说明：V2.0 之前本模块还含 map_documents()（PRD→文档自动映射），与
shard_planner 自动分片配套。V2.0 改革后分片改为配置驱动
（swe-swr-config.yaml domains[] 直接声明 docs 清单），map_documents
链路废弃，已于 V2.6 清理。锚点预扫是本模块当前唯一活跃职责。

输出 JSON：
{
  "documents": {
    "<doc-basename>": {
      "path": "<full-path>",
      "critical": bool,
      "anchors": [{section, title, anchor, line, level}, ...]
    }, ...
  },
  "stats": {"doc_count": N, "anchor_count": M}
}
"""

from __future__ import annotations

import re as _re
from pathlib import Path

# vendored（YAML→stdlib 改造）：路径解析收敛到随 cell 的 swr_io（= 旧内联 ../ 剥前缀逻辑）。
from swr_io import resolve_doc_path  # noqa: F401  (vendor of partial_io.resolve_doc_path)


# ─────────────────────────────────────────────────────────────────────────
# 原始文档章节锚点预扫（V2.4 P0 引入，V2.6 起为本模块唯一职责）
# ─────────────────────────────────────────────────────────────────────────

# 复用 verifier 中的非需求章节过滤模式，保持一致
_NON_REQ_HEADERS = _re.compile(
    r"(目录|前言|编写说明|编写规范|修订(历史|记录|说明)|变更(历史|记录)|"
    r"版本(历史|记录|履历|说明)|术语(表|定义)?|缩略(语|词)|"
    r"引用(文件|文献|文档)|参考(文件|文献|文档)|致谢|封面|"
    r"联系方式|联系人|审核|批准|发布说明|版权)",
    _re.IGNORECASE
)
_SEC_NUM_RE = _re.compile(r"^(\d+(?:\.\d+)*\.?|表[A-Z]\.\d+|附录[A-Z])")


def _slugify(title: str) -> str:
    """GitHub flavored markdown anchor slug（小写、空格转-、去标点）."""
    t = title.strip().lower()
    t = _re.sub(r"[(){}（）\[\],，.。、:：;；!！?？]", "", t)
    t = _re.sub(r"\s+", "-", t)
    return t


def extract_md_anchors(md_path: Path) -> list[dict]:
    """扫描单个 .md 文件的 H1~H4 锚点，过滤非需求章节。

    返回 [{section, title, anchor, line, level}, ...]

    V2.4 修正：当章节号后紧贴字母（如 "2.1CAN 报文定义"），
    自动剥离最后一段（"2.1.4" → "2.1"），防止误识章节号。
    """
    if not md_path.exists() or md_path.suffix.lower() != '.md':
        return []
    try:
        text = md_path.read_text(encoding='utf-8')
    except (OSError, UnicodeDecodeError):
        return []
    anchors: list[dict] = []
    for i, line in enumerate(text.splitlines(), start=1):
        m = _re.match(r"^(#{1,4})\s+(.+?)\s*$", line)
        if not m:
            continue
        level = len(m.group(1))
        title = m.group(2).strip()
        if _NON_REQ_HEADERS.search(title):
            continue
        snm = _SEC_NUM_RE.match(title)
        if snm:
            sec_raw = snm.group(1)
            end = snm.end()
            # 后置边界检查：章节号后紧贴字母（如 "2.1CAN"）→ 剥离最后一段
            if end < len(title) and title[end].isalpha() and '.' in sec_raw:
                sec_raw = sec_raw.rsplit('.', 1)[0]
            section = sec_raw.rstrip('.')
        else:
            # Fallback: "条目 N: X.Y.Z - Description"（如 GB 17761法规基线）
            fm = _re.search(r'条目\s*\d+\s*[:：]\s*(\d+(?:\.\d+)+)', title)
            section = fm.group(1) if fm else ''
        anchors.append({
            'section': section,
            'title': title,
            'anchor': _slugify(title),
            'line': i,
            'level': level,
        })
    return anchors


def build_doc_anchor_index(config_obj: dict) -> dict:
    """对 config.domains[*].docs[*] 中所有 parsed_path 文档扫锚点。

    输出：
    {
      "documents": {
        "<doc-basename>": {
          "path": "<full-path>",
          "critical": bool,
          "anchors": [{section, title, anchor, line, level}, ...]
        }, ...
      },
      "stats": {"doc_count": N, "anchor_count": M}
    }
    """
    seen: dict[str, dict] = {}
    for d in config_obj.get('domains', []) or []:
        for doc in d.get('docs', []) or []:
            p = doc.get('parsed_path') or doc.get('raw_path')
            if not p:
                continue
            real = resolve_doc_path(p)
            if real is None:
                continue
            name = real.name
            if name in seen:
                continue
            anchors = extract_md_anchors(real)
            seen[name] = {
                'path': str(real),
                'critical': bool(doc.get('critical', False)),
                'anchors': anchors,
            }
    total_anchors = sum(len(v['anchors']) for v in seen.values())
    return {
        'documents': seen,
        'stats': {
            'doc_count': len(seen),
            'anchor_count': total_anchors,
        },
    }
