# swr_io.py — swe-analysis stage 共享运行时助手（stdlib-only，本仓约束：不 import yaml）。
#
# vendored to: 各策略 cell 的 scripts/ops/（目录即依赖清单）。src = 本文件（stage 级 assets）。
# 与旧仓 partial_io.py 的分工：旧文件只管 partial/SWR 结构解析（原样 vendored）；
# 本文件管「仓约定」——spec_id 派生 / PRD 路径推导 / swe-swr-config.yaml 手写子集解析。
# 迁移自旧 pipeline.py 的 _project_id / _derive_prd_path / load_config / resolve_prd_path /
# auto_attach_pre_clarify / _derive_spec_id（PyYAML 依赖 → load_yaml_subset 手写子集解析）。
"""swe-analysis 仓约定助手：spec_id 派生 + PRD 路径推导 + config（YAML 子集）装载。

单一事实源对齐旧仓 pipeline.py 语义：
  - spec_id 一律从 project/config/yxspec.json 派生（禁止 config 内硬编码——旧黑名单 #4）
  - PRD 路径推导 canonical ``project/specs/prd/prd-<pid>.md``，legacy ``project/specs/PRD/PRD-<pid>.md``
  - config 声明的 prd_file 大小写容错解析（resolve_prd_path）
  - pre-clarify 自动检测并附加为最高优先级约束（auto_attach_pre_clarify）

load_yaml_subset 支持本 stage config 实际用到的 YAML 子集（config_gen.render_config_yaml
产物 + 人工精调的常见手写形态）：块映射/块序列/行内 [] {}/单双引号/块标量 |/- 字典表/
注释/空值。不支持的形态（锚点引用/多文档流）显式报错，不静默误读。
"""
from __future__ import annotations

import json
import re
from pathlib import Path

# ── 仓级约定路径（旧 pipeline.py / partial_io.py 常量原样迁移） ─────────────
YXSPEC_JSON = Path("project/config/yxspec.json")
STAGE_PREFIX = "SW-SRS"                                        # 本 stage 的 spec 前缀（旧 pipeline.STAGE_PREFIX）
PRE_CLARIFY_PATH = Path("project/inputs/clarify/sw_srs/sw_srs_pre_clarify.md")
ANSWERED_DECISIONS_PATH = Path("project/inputs/clarify/answered-decisions.md")
EXTRACTED = Path("project/inputs/extracted/swe-swr")           # 中间件目录（旧 $EXTRACTED）
DEFAULT_PRD_ID_PATTERN = r"[A-Z]{1,5}-\d{4,6}"                 # 旧 partial_io.DEFAULT_PRD_ID_PATTERN


def _read_json(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def project_id() -> str:
    """读产品配置（project/config/yxspec.json）的 raw 项目标识（spec_id，不含阶段前缀）。强制依赖，缺失即抛错。"""
    if not YXSPEC_JSON.exists():
        raise FileNotFoundError(f"宪法文件缺失：{YXSPEC_JSON} — 请先建立 project/config/yxspec.json")
    pid = (_read_json(YXSPEC_JSON).get("spec_id") or "")
    if not pid:
        raise ValueError(f"{YXSPEC_JSON} 中 spec_id 为空，请设置项目标识")
    return pid


def derive_spec_id() -> str:
    """拼阶段前缀得到完整 spec_id（SW-SRS-<project_id>）。全流程唯一来源。"""
    return f"{STAGE_PREFIX}-{project_id()}"


def derive_prd_path() -> Path:
    """config-free 推导 PRD 路径（canonical → legacy，取首个存在者；都不存在返回 canonical）。"""
    pid = project_id()
    candidates = [
        Path(f"project/specs/prd/prd-{pid}.md"),
        Path(f"project/specs/PRD/PRD-{pid}.md"),
    ]
    for c in candidates:
        if c.exists():
            return c
    return candidates[0]


# ── YAML 子集解析（替代旧 pipeline.load_config 的 yaml.safe_load） ──────────

_TPL_RE = re.compile(r"^\|\s*")          # 表格行（changelog_md 块内的 | ... | 行，按原文保留）


def _strip_quotes(s: str) -> str:
    s = s.strip()
    if len(s) >= 2 and s[0] == s[-1] and s[0] in "\"'":
        return s[1:-1]
    return s


def _strip_comment(s: str) -> str:
    """剥行尾注释（YAML 规则：``#`` 前须为空白，引号内不算注释）。"""
    quote = None
    for i, ch in enumerate(s):
        if quote:
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == "#" and (i == 0 or s[i - 1] in " \t"):
            return s[:i]
    return s


def _scalar(raw: str):
    """行内标量：null/空 → None；true/false → bool；[...] → list；{...} → dict；其余剥引号字符串。"""
    s = raw.strip()
    if s == "" or s in ("null", "~"):
        return None
    if s in ("true", "True"):
        return True
    if s in ("false", "False"):
        return False
    if s.startswith("[") and s.endswith("]"):
        inner = s[1:-1].strip()
        return [] if not inner else [_scalar(x) for x in inner.split(",")]
    if s.startswith("{") and s.endswith("}"):
        inner = s[1:-1].strip()
        out: dict = {}
        if inner:
            for part in _split_inline(inner):
                k, _, v = part.partition(":")
                out[_strip_quotes(k)] = _scalar(v)
        return out
    return _strip_quotes(s)


def _split_inline(s: str) -> list[str]:
    """行内容器按逗号切分，跳过引号与嵌套括号内逗号。"""
    parts, buf, depth, quote = [], [], 0, None
    for ch in s:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = None
            continue
        if ch in "\"'":
            quote = ch
            buf.append(ch)
        elif ch in "[{":
            depth += 1
            buf.append(ch)
        elif ch in "]}":
            depth -= 1
            buf.append(ch)
        elif ch == "," and depth == 0:
            parts.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    if buf:
        parts.append("".join(buf))
    return [p for p in (x.strip() for x in parts) if p]


_KEY_RE = re.compile(r"^([A-Za-z0-9_\-]+)\s*:\s*(.*)$")


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _skip_blank(lines: list[str], i: int) -> int:
    n = len(lines)
    while i < n:
        s = lines[i].strip()
        if s and not s.startswith("#"):
            break
        i += 1
    return i


_BLOCK_SCALAR_TOKENS = ("|", "|-", "|+", ">", ">-", ">+")   # 块标量头（含 chomping 指示符）


def _fold_block(block: list[str]) -> str:
    """折叠块标量（> / >- / >+）：段落内非空行以空格相连，空行成段（单换行分隔）。"""
    paras: list[list[str]] = []
    cur: list[str] = []
    for line in block:
        if line.strip():
            cur.append(line.strip())
        elif cur:
            paras.append(cur)
            cur = []
    if cur:
        paras.append(cur)
    return chr(10).join(" ".join(p) for p in paras)


def _parse_block(lines: list[str], i: int, indent: int):
    """解析同一缩进层的一个块（序列 / 映射 / 裸标量），返回 (value, next_i)。"""
    i = _skip_blank(lines, i)
    if i >= len(lines) or _indent(lines[i]) < indent:
        return None, i
    if lines[i].lstrip().startswith("- "):
        return _parse_seq(lines, i, _indent(lines[i]))
    if _KEY_RE.match(lines[i].strip()):
        return _parse_map(lines, i, indent)
    return _strip_quotes(_strip_comment(lines[i].strip()).strip()), i + 1   # 裸标量（块序列的纯值项）


def _parse_seq(lines: list[str], i: int, indent: int):
    items: list = []
    n = len(lines)
    while i < n:
        i = _skip_blank(lines, i)
        if i >= n or _indent(lines[i]) != indent:
            break
        if not lines[i].lstrip().startswith("- "):
            break
        content = _strip_comment(lines[i].lstrip()[2:]).strip()
        if content:
            # 序列项首内容提升为虚拟行（缩进 = 下一实际内容行缩进，缺省 indent+2），
            # 统一走块解析；子键与虚拟行同缩进的 YAML 才在子集内。
            j = _skip_blank(lines, i + 1)
            child_indent = (_indent(lines[j])
                            if j < n and _indent(lines[j]) > indent else indent + 2)
            lines[i] = " " * child_indent + content
            val, i = _parse_block(lines, i, child_indent)
        else:
            i = _skip_blank(lines, i + 1)
            val, i = _parse_block(lines, i, indent + 1)
        items.append(val)
    return items, i


def _parse_map(lines: list[str], i: int, indent: int):
    out: dict = {}
    n = len(lines)
    while i < n:
        i = _skip_blank(lines, i)
        if i >= n or _indent(lines[i]) < indent:
            break
        line = lines[i]
        if _indent(line) > indent:
            raise ValueError(f"意外的更深缩进行（YAML 子集外）: {line!r}")
        s = line.strip()
        if s.startswith("- "):
            break
        m = _KEY_RE.match(s)
        if not m:
            raise ValueError(f"无法解析的行（YAML 子集外）: {line!r}")
        key, rest = m.group(1), _strip_comment(m.group(2)).strip()
        if rest in _BLOCK_SCALAR_TOKENS:      # 块标量：收 indent+1 起的原文行（| 字面 / > 折叠）
            folded = rest.startswith(">")
            i += 1
            block: list[str] = []
            strip_at = None
            while i < n:
                cur = lines[i]
                if not cur.strip():
                    block.append("")
                    i += 1
                    continue
                ind = _indent(cur)
                if ind <= indent:
                    break
                if strip_at is None:
                    strip_at = ind
                block.append(cur[strip_at:] if len(cur) >= strip_at else cur.lstrip())
                i += 1
            while block and not block[-1]:
                block.pop()
            out[key] = _fold_block(block) if folded else chr(10).join(block)
            continue
        if rest == "":                        # 值在下一层（嵌套映射/序列）
            j = _skip_blank(lines, i + 1)
            if j < n and (_indent(lines[j]) > indent
                          or (_indent(lines[j]) == indent and lines[j].lstrip().startswith("- "))):
                val, i = _parse_block(lines, j, _indent(lines[j]))
                out[key] = val
            else:
                out[key] = None
                i = j
            continue
        out[key] = _scalar(rest)
        i += 1
    return out, i


def load_yaml_subset(path: Path) -> dict:
    """手写 YAML 子集解析 → dict（供旧脚本改 stdlib 后继续消费 config）。

    支持：块映射 / 块序列（含项内子映射与块标量）/ 行内 [..] {..} / 块标量 ``key: |`` 与 ``key: >-`` /
    注释与空行 / 空值 null。锚点引用与多文档流不支持（显式报错，不静默误读）。
    """
    lines = Path(path).read_text(encoding="utf-8").splitlines()
    val, _ = _parse_block(lines, 0, 0)
    return val if isinstance(val, dict) else {}


def resolve_prd_path(cfg: dict) -> Path:
    """config.prd_file 大小写/层级容错解析（旧 pipeline.resolve_prd_path 原样迁移）。"""
    raw = Path(str(cfg.get("prd_file") or derive_prd_path()))
    if raw.exists():
        return raw
    s = str(raw).replace("\\", "/")
    candidates = [
        s.replace("/specs/PRD/", "/specs/prd/").replace("/PRD-", "/prd-"),
        s.replace("/specs/prd/", "/specs/PRD/").replace("/prd-", "/PRD-"),
    ]
    for c in candidates:
        p = Path(c)
        if c != s and p.exists():
            return p
    return raw


def auto_attach_pre_clarify(cfg: dict) -> bool:
    """V2.6 语义：pre-clarify 文件存在即追加为最高优先级约束（返回是否触发注入）。"""
    present = PRE_CLARIFY_PATH.exists()
    cfg["_pre_clarify_present"] = present
    if not present:
        return False
    cfg["_pre_clarify_path"] = str(PRE_CLARIFY_PATH)
    cf = cfg.setdefault("constraint_files", [])
    if isinstance(cf, list) and str(PRE_CLARIFY_PATH) not in cf:
        cf.append(str(PRE_CLARIFY_PATH))
        return True
    return False


def load_config(path: Path) -> dict:
    """装载 swe-swr-config.yaml：spec_id 从 project/config/yxspec.json 派生覆盖 + 域 ID 小写归一。

    双轨（mcu/mpu）扩展：config 声明 ``track`` 字段时 spec_id 追加 ``-<track>`` 后缀——
    轨命名空间是流水线内派生（不是项目宪法覆盖），保证两轨 SWR 编号与产物文件名互不串扰。
    """
    cfg = load_yaml_subset(Path(path))
    cfg["spec_id"] = derive_spec_id()
    track = str(cfg.get("track") or "").strip()
    if track:
        cfg["spec_id"] = f"{cfg['spec_id']}-{track}"
    for dom in cfg.get("domains") or []:
        if isinstance(dom, dict) and dom.get("id"):
            dom["id"] = str(dom["id"]).lower()
    return cfg


def resolve_doc_path(parsed: str) -> Path | None:
    """config 中的文档相对路径（``../inputs/parsed/...``）→ 实际存在文件（旧 partial_io.resolve_doc_path）。"""
    if not parsed:
        return None
    real = Path(parsed.lstrip("./").lstrip("../"))
    if real.exists():
        return real
    alt = Path("project") / Path(parsed.lstrip("./").replace("../", "", 1))
    return alt if alt.exists() else None
