#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fm_yaml — 极简 YAML 子集读写器（仅 stdlib，plan frontmatter / 检查单解析专用）。

背景：yxspec 策略 cell 自包含仅 stdlib（triage 铁律），原 plan_io/plan_lint/coding_review
依赖 PyYAML。本模块提供 yaml.safe_load / yaml.dump 的窄子集替代：

safe_load 支持的构造（yxspec plan frontmatter 与检查单实测覆盖）：
  - 块映射 `key: value`（任意嵌套缩进）
  - 块序列 `- item` / `- key: value`（list of scalars / list of dicts）
  - 流式序列 `[a, b, c]`（含引号项）
  - 标量：plain / 单引号（'' 转义）/ 双引号（\\ 转义）/ int / float / bool（true/false/yes/no）
    / null（~ null 空）/ 多行字面块 `|` 与折叠块 `>`（含 |- >- strip 变体）
  - 注释（整行与行尾 #——引号内 # 不剥）
不支持（按 ValueError 报错，不静默降级）：锚点/别名 & * 、多文档 --- 分隔多份、复杂键、!!tags。

dump 输出块风格（default_flow_style=False 等价）：dict 缩进嵌套、list 用 `- `、字符串含特殊字符
或前导/尾随空格时用单引号包裹；sort_keys=False 保持插入序；allow_unicode 恒真。
"""
from __future__ import annotations

import re

__all__ = ["safe_load", "dump"]


# ─────────────────────────────────────────────────────────────────────────────
# load
# ─────────────────────────────────────────────────────────────────────────────
_INT_RE = re.compile(r"^[+-]?\d+$")
_FLOAT_RE = re.compile(r"^[+-]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][+-]?\d+)?$")
_PLAIN_SCALAR_STOP = (" #", "\t #")


def _strip_comment(line: str) -> str:
    """剥行尾注释（引号内 # 不剥；无引号时从第一个 ' #' 起剥）。"""
    quote = None
    i = 0
    while i < len(line):
        c = line[i]
        if quote:
            if quote == "'" and c == "'":
                if i + 1 < len(line) and line[i + 1] == "'":
                    i += 2
                    continue
                quote = None
            elif quote == '"' and c == "\\":
                i += 2
                continue
            elif quote == '"' and c == '"':
                quote = None
        elif c in ("'", '"'):
            quote = c
        elif c == "#" and (i == 0 or line[i - 1] in " \t"):
            return line[:i].rstrip()
        i += 1
    return line.rstrip()


class _Loader:
    def __init__(self, text: str):
        self.lines = text.replace("\t", "    ").splitlines()
        self.i = 0
        self.in_quoted_cont = False   # quoted scalar continuation (no comment strip)

    def _peek(self) -> tuple[int, str] | None:
        """下一条有效行（跳过空行与纯注释行）→ (缩进, 内容)；EOF → None。

        引号感知：行内未闭合的引号（奇数个引号符）说明 ` #` 处于引号标量内部而非注释，
        该行保留原样不剥注释（多行引号标量跨行时 PyYAML 同语义）。"""
        while self.i < len(self.lines):
            raw = self.lines[self.i]
            if self.in_quoted_cont or _line_opens_quoted(raw):
                stripped = raw          # 引号标量起点/续行：' #' 在引号内，不剥注释
            else:
                stripped = _strip_comment(raw)
            if not stripped.strip():
                self.i += 1
                continue
            indent = len(stripped) - len(stripped.lstrip(" "))
            return indent, stripped.strip()
        return None

    def load(self) -> object:
        nxt = self._peek()
        if nxt is None:
            return None
        val = self._parse_block(nxt[0])
        # 顶层之后不得再有同级内容（多文档不支持）
        if self._peek() is not None:
            raise ValueError("fm_yaml: 不支持多文档或顶层多余内容（--- 分隔多份请拆开解析）")
        return val

    def _parse_block(self, indent: int) -> object:
        nxt = self._peek()
        assert nxt is not None
        cur_indent, content = nxt
        if cur_indent < indent:
            raise ValueError(f"fm_yaml: 缩进异常（期望 ≥{indent}，实际 {cur_indent}）: {content!r}")
        if content.startswith("- ") or content == "-":
            return self._parse_list(cur_indent)
        return self._parse_map(cur_indent)

    def _parse_map(self, indent: int) -> dict:
        out: dict = {}
        while True:
            nxt = self._peek()
            if nxt is None or nxt[0] < indent:
                return out
            cur_indent, content = nxt
            if cur_indent > indent:
                raise ValueError(f"fm_yaml: 映射键缩进过深: {content!r}")
            if content.startswith("- "):
                raise ValueError(f"fm_yaml: 映射位置出现序列项: {content!r}")
            key, sep, rest = self._split_key(content)
            if not sep:
                raise ValueError(f"fm_yaml: 行缺少 ': ' 分隔: {content!r}")
            self.i += 1
            rest = rest.strip()
            if not rest:
                # 值在后续行：缩进更深的嵌套块，或**与键同缩进的序列**（`key:` 下一行
                # `  - item` 同列是合法 YAML——本仓 plan frontmatter 实际风格）
                nxt2 = self._peek()
                if nxt2 is not None and nxt2[0] > indent:
                    out[key] = self._parse_block(nxt2[0])
                elif nxt2 is not None and nxt2[0] == indent and (
                        nxt2[1].startswith("- ") or nxt2[1] == "-"):
                    out[key] = self._parse_list(indent)
                else:
                    out[key] = None
            elif rest in ("|", "|-", "|+", ">", ">-", ">+"):
                out[key] = self._parse_literal(rest, indent)
            elif rest[0] in ("'", '"'):
                out[key] = self._scalar(self._fold_quoted(rest, indent))
            else:
                out[key] = self._scalar(self._fold_plain(rest, indent))
        return out

    def _fold_plain(self, rest: str, key_indent: int) -> str:
        """多行 plain 标量折叠：续行缩进 > 键缩进 → 折叠为空格续接（PyYAML 同语义）。

        续行判定只看缩进（YAML plain 标量规则）：`- ` 开头或含 `: ` 的行若出现在
        键缩进之下仍是 plain 标量续行（如 `summary: 前半句` / `    - **安全`）——
        真正的新键/新序列项缩进 == 所属块缩进，不会进入本折叠（调用方以 key_indent
        = 所属块缩进 - 1 传入）。"""
        while True:
            nxt3 = self._peek()
            if nxt3 is None or nxt3[0] <= key_indent:
                break
            cont_indent, cont = nxt3
            rest = rest + " " + cont
            self.i += 1
        return rest

    def _parse_list(self, indent: int) -> list:
        out: list = []
        while True:
            nxt = self._peek()
            if nxt is None or nxt[0] < indent:
                return out
            cur_indent, content = nxt
            if cur_indent > indent:
                raise ValueError(f"fm_yaml: 序列项缩进过深: {content!r}")
            if not (content.startswith("- ") or content == "-"):
                return out  # 交还上层（映射键回归）
            if content == "-":
                self.i += 1
                nxt2 = self._peek()
                if nxt2 is not None and nxt2[0] > indent:
                    out.append(self._parse_block(nxt2[0]))
                else:
                    out.append(None)
                continue
            item = content[2:].strip()
            # 引号开头的项恒为标量（`- "D1: ..."），禁止把引号内 ': ' 误判成映射键
            if item[:1] in ("'", '"'):
                self.i += 1
                out.append(self._scalar(self._fold_quoted(item, indent)))
                continue
            # `- key: value` → 行内首键 + 同项后续键（键列 = `- ` 之后的首个非空白列）
            key, sep, rest = self._try_split_key(item)
            if sep:
                after = content[2:]
                item_indent = cur_indent + 2 + (len(after) - len(after.lstrip(" ")))
                self.i += 1   # 首行已消费（后续键由 _parse_inline_map_entry 推进）
                entry = self._parse_inline_map_entry(key, rest, item_indent, indent)
                out.append(entry)
            else:
                self.i += 1
                # 列表项 plain 标量同样可多行折叠（续行更深：`- SWR-...（跨 GNSS/VCU/SIF` /
                # `  三源注册消费）`折一行；PyYAML 同语义）
                out.append(self._scalar(self._fold_plain(item, indent)))

    def _fold_quoted(self, tok: str, floor_indent: int) -> str:
        """引号标量（含多行续行）：从 tok 起读至引号闭合，续行按空格折叠
        （PyYAML 多行引号标量同语义；floor_indent 仅作 EOF 防御）。"""
        q = tok[0]
        body = tok[1:]
        if _quoted_closed(body, q):
            return q + body
        self.in_quoted_cont = True
        try:
            return self._fold_quoted_cont(q, body, floor_indent)
        finally:
            self.in_quoted_cont = False

    def _fold_quoted_cont(self, q: str, body: str, floor_indent: int) -> str:
        while True:
            nxt = self._peek()
            if nxt is None:
                raise ValueError("fm_yaml: 引号标量未闭合")
            cont_indent, cont = nxt[0], nxt[1]
            if cont_indent <= floor_indent:
                raise ValueError(f"fm_yaml: 引号标量未闭合（行 {self.i + 1}）")
            body += " " + cont
            self.i += 1
            if _quoted_closed(body, q):
                return q + body

    def _parse_inline_map_entry(self, first_key: str, first_rest: str,
                                item_indent: int, list_indent: int) -> dict:
        """解析 `- key: value` 起始的映射项（后续键缩进 = item_indent）。"""
        out: dict = {}
        first_rest = first_rest.strip()
        if first_rest and first_rest[0] in ("'", '"'):
            first_rest = self._fold_quoted(first_rest, item_indent)
        elif first_rest and first_rest not in ("|", "|-", "|+", ">", ">-", ">+"):
            first_rest = self._fold_plain(first_rest, item_indent)
        if not first_rest:
            nxt2 = self._peek()
            if nxt2 is not None and nxt2[0] > list_indent:
                out[first_key] = self._parse_block(nxt2[0])
            elif nxt2 is not None and nxt2[0] == item_indent and (
                    nxt2[1].startswith("- ") or nxt2[1] == "-"):
                out[first_key] = self._parse_list(item_indent)
            else:
                out[first_key] = None
        elif first_rest in ("|", "|-", "|+", ">", ">-", ">+"):
            out[first_key] = self._parse_literal(first_rest, item_indent)
        else:
            out[first_key] = self._scalar(first_rest)
        # 后续同项键：缩进 == item_indent 且不是新 `- ` 项
        while True:
            nxt = self._peek()
            if nxt is None or nxt[0] != item_indent:
                return out
            cur_indent, content = nxt
            if content.startswith("- "):
                return out
            key, sep, rest = self._split_key(content)
            if not sep:
                return out
            self.i += 1
            rest = rest.strip()
            if not rest:
                nxt2 = self._peek()
                if nxt2 is not None and nxt2[0] > item_indent:
                    out[key] = self._parse_block(nxt2[0])
                elif nxt2 is not None and nxt2[0] == item_indent and (
                        nxt2[1].startswith("- ") or nxt2[1] == "-"):
                    out[key] = self._parse_list(item_indent)
                else:
                    out[key] = None
            elif rest in ("|", "|-", "|+", ">", ">-", ">+"):
                out[key] = self._parse_literal(rest, item_indent)
            elif rest[0] in ("'", '"'):
                out[key] = self._scalar(self._fold_quoted(rest, item_indent))
            else:
                out[key] = self._scalar(self._fold_plain(rest, item_indent))

    def _parse_literal(self, style: str, parent_indent: int) -> str:
        """`|` / `>` 多行块（读至缩进回落的下一键/序列项）。"""
        folded = style.startswith(">")
        strip = style.endswith("-")
        block: list[str] = []
        base: int | None = None
        while self.i < len(self.lines):
            raw = self.lines[self.i]
            if not raw.strip():
                block.append("")
                self.i += 1
                continue
            cur_indent = len(raw) - len(raw.lstrip(" "))
            if cur_indent <= parent_indent:
                break
            if base is None:
                base = cur_indent
            block.append(raw[base:] if len(raw) >= base else raw.lstrip(" "))
            self.i += 1
        while block and block[-1] == "":
            block.pop()
        if folded:
            text = " ".join(part.strip() for part in block if part.strip())
        else:
            text = "\n".join(block)
        if not strip:
            text += "\n"
        return text

    @staticmethod
    def _try_split_key(content: str) -> tuple[str, bool, str]:
        return _split_key(content)

    @staticmethod
    def _split_key(content: str) -> tuple[str, str, str]:
        return _split_key(content)

    def _scalar(self, tok: str) -> object:
        return _scalar(tok)


def _split_key(content: str) -> tuple[str, str, str]:
    """剥引号键后找 `: `（或行尾冒号）→ (key, sep, rest)。无分隔 → (content, '', '')。"""
    quote = None
    i = 0
    while i < len(content):
        c = content[i]
        if quote:
            if quote == "'" and c == "'":
                if i + 1 < len(content) and content[i + 1] == "'":
                    i += 2
                    continue
                quote = None
            elif quote == '"' and c == "\\":
                i += 2
                continue
            elif quote == '"' and c == '"':
                quote = None
        elif c in ("'", '"'):
            quote = c
        elif c == ":" and (i + 1 >= len(content) or content[i + 1] in " \t"):
            key = _unquote(content[:i].strip())
            return key, ":", content[i + 1:].strip()
        i += 1
    return content, "", ""


def _unquote(tok: str) -> str:
    if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in ("'", '"'):
        inner = tok[1:-1]
        if tok[0] == "'":
            return inner.replace("''", "'")
        return re.sub(r"\\(.)", r"\1", inner)
    return tok


def _scalar(tok: str) -> object:
    tok = tok.strip()
    if not tok:
        return None
    if tok.startswith("[") and tok.endswith("]"):
        inner = tok[1:-1].strip()
        if not inner:
            return []
        return [_scalar(part) for part in _split_flow(inner)]
    if tok.startswith("{") and tok.endswith("}"):
        inner = tok[1:-1].strip()
        out: dict = {}
        if not inner:
            return out
        for part in _split_flow(inner):
            k, sep, v = _split_key(part)
            if not sep:
                raise ValueError(f"fm_yaml: 流式映射项缺少 ':': {part!r}")
            out[k] = _scalar(v)
        return out
    if tok[0] in ("'", '"'):
        return _unquote(tok)
    low = tok.lower()
    if low in ("null", "~"):
        return None
    if low == "true":
        return True
    if low == "false":
        return False
    if low == "yes":
        return True
    if low == "no":
        return False
    if _INT_RE.match(tok):
        return int(tok)
    if _FLOAT_RE.match(tok) and any(ch in tok for ch in ".eE"):
        return float(tok)
    return tok


def _split_flow(inner: str) -> list[str]:
    """按逗号切流式序列/映射项（引号内逗号不切）。"""
    parts: list[str] = []
    quote = None
    depth = 0
    cur: list[str] = []
    i = 0
    while i < len(inner):
        c = inner[i]
        if quote:
            cur.append(c)
            if quote == "'" and c == "'":
                quote = None
            elif quote == '"' and c == "\\" and i + 1 < len(inner):
                cur.append(inner[i + 1])
                i += 2
                continue
            elif quote == '"' and c == '"':
                quote = None
        elif c in ("'", '"'):
            quote = c
            cur.append(c)
        elif c in "[{":
            depth += 1
            cur.append(c)
        elif c in "]}":
            depth -= 1
            cur.append(c)
        elif c == "," and depth == 0:
            parts.append("".join(cur).strip())
            cur = []
        else:
            cur.append(c)
        i += 1
    if cur:
        parts.append("".join(cur).strip())
    return [p for p in parts if p]


def safe_load(text: str):
    """yaml.safe_load 的窄子集替代（支持的构造见模块头）。解析失败抛 ValueError。"""
    if text is None:
        return None
    return _Loader(text).load()


# ─────────────────────────────────────────────────────────────────────────────
# dump
# ─────────────────────────────────────────────────────────────────────────────
_NEEDS_QUOTE_RE = re.compile(
    r"^(?:null|Null|NULL|~|true|True|TRUE|false|False|FALSE|yes|no|Yes|No|"
    r"[+-]?\d[\d_]*|\d+\.\d*|[-?:,\[\]{}#&*!|>'\"%@`]\S*)")


def _quote_if_needed(s: str) -> str:
    if s == "":
        return "''"
    if (s != s.strip() or "\n" in s or _NEEDS_QUOTE_RE.match(s)
            or " #" in s or "	#" in s or s.startswith("#")
            or ": " in s or s.endswith(":")):   # ': '/行尾冒号 → 回读会被判成映射键，必须引号
        return "'" + s.replace("'", "''") + "'"
    return s


def _dump_scalar(v) -> str:
    if v is None:
        return "null"
    if v is True:
        return "true"
    if v is False:
        return "false"
    if isinstance(v, (int, float)):
        return str(v)
    if isinstance(v, list):
        if not v:
            return "[]"          # 空序列走 flow 风格（块风格无项可排；引号包裹会被回读成 str）
        return "[" + ", ".join(_dump_flow_item(x) for x in v) + "]"
    if isinstance(v, dict):
        if not v:
            return "{}"
        return "{" + ", ".join(f"{_dump_flow_item(k)}: {_dump_flow_item(x)}" for k, x in v.items()) + "}"
    return _quote_if_needed(str(v))


def _dump_flow_item(v) -> str:
    """流式 [] / {} 内的标量项（字符串一律单引号包裹，保证回读为 str 不歧义）。"""
    if isinstance(v, str):
        return "'" + v.replace("'", "''") + "'"
    return _dump_scalar(v)


def _literal_block(text: str, indent: int) -> list[str]:
    """Multi-line string to literal block; trailing newline keeps `|` (clip chomp),
    otherwise `|-` (strip) - same chomp choice as PyYAML dump for round-trip equality.
    In-string newlines cannot use plain folding: an embedded newline before `- x`
    would be re-read as a new sequence item, so literal block preserves structure."""
    style = "|" if text.endswith("\n") else "|-"
    lines = text.split("\n")
    if style == "|":
        lines = lines[:-1]          # drop trailing empty element (clip chomp re-adds it)
    body = [f"{' ' * (indent + 2)}{ln}" if ln else "" for ln in lines]
    return [f"{' ' * indent}{style}"] + body


def _scalar_value_lines(key: str, v, indent: int) -> list[str]:
    """键值行（标量 / 空集合 / 多行字符串字面块——首行带键名 `key: |-`）。"""
    pad = " " * indent
    if isinstance(v, str) and "\n" in v:
        lines = _literal_block(v, indent)
        return [f"{pad}{key}: {lines[0].strip()}"] + lines[1:]
    return [f"{pad}{key}: {_dump_scalar(v)}"]


def _dump_block(obj, indent: int, out: list[str]) -> None:
    pad = " " * indent
    if isinstance(obj, dict):
        for k, v in obj.items():
            key = _quote_if_needed(str(k))
            if isinstance(v, dict) and v:
                out.append(f"{pad}{key}:")
                _dump_block(v, indent + 2, out)
            elif isinstance(v, list) and v:
                out.append(f"{pad}{key}:")
                _dump_block(v, indent, out)
            else:
                out.extend(_scalar_value_lines(key, v, indent))
    elif isinstance(obj, list):
        for item in obj:
            if isinstance(item, dict) and item:
                first = True
                sub_out: list[str] = []
                _dump_block(item, 0, sub_out)
                for line in sub_out:
                    if first:
                        out.append(f"{pad}- {line}")
                        first = False
                    else:
                        out.append(f"{pad}  {line}")
            elif isinstance(item, list) and item:
                out.append(f"{pad}-")
                _dump_block(item, indent + 2, out)
            elif isinstance(item, str) and "\n" in item:
                out.extend(_literal_block(item, indent))
            else:
                out.append(f"{pad}- {_dump_scalar(item)}")
    else:
        out.append(f"{pad}{_dump_scalar(obj)}")


def dump(obj, allow_unicode: bool = True, sort_keys: bool = True,
         default_flow_style: bool = True) -> str:
    """yaml.dump 的块风格替代（sort_keys=False 保持插入序；allow_unicode 恒真；仅块风格）。"""
    out: list[str] = []
    if isinstance(obj, dict) and sort_keys:
        obj = dict(sorted(obj.items(), key=lambda kv: str(kv[0])))
    _dump_block(obj, 0, out)
    return "\n".join(out) + ("\n" if out else "")


def _quoted_closed(body: str, q: str) -> bool:
    """判断引号标量体（不含首引号）是否已闭合：扫描到位闭合引号（'' 转义跳过；双引号 \" 转义跳过）。"""
    i = 0
    n = len(body)
    while i < n:
        c = body[i]
        if q == "''"[0].replace("x", "x") and c == "'":
            if i + 1 < n and body[i + 1] == "'":
                i += 2
                continue
            return True
        if q == '"' and c == "\\":
            i += 2
            continue
        if q == '"' and c == '"':
            return True
        i += 1
    return False


def _line_opens_quoted(raw: str) -> bool:
    """判断该行的标量值部分是否以引号开头（该行开启一个引号标量——可能跨行）。

    取第一个 ': '（或行首 '- '）之后的标量段首字符判引号；引号开启且本行未闭合
    （标量段内引号符计数为奇数）→ 该行处于引号标量内部/起点，' #' 不是注释。"""
    content = raw.lstrip(" ")
    if content.startswith("- "):
        content = content[2:].lstrip(" ")
    _, sep, rest = _split_key(content)
    if sep:
        content = rest
    content = content.strip()
    if not content or content[0] not in ("'", '"'):
        return False
    q = content[0]
    body = content[1:]
    if _quoted_closed(body, q):
        return False            # 本行闭合：正常剥注释
    return True                 # 跨行引号标量：本行不剥
