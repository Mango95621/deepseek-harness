#!/usr/bin/env python3
"""UIUE 接口事实包提取（SWE.3 arch-if 节点，确定性、仅标准库）。

从 UI/UE 工程（LVGL 还原技能 生成的 LVGL Pro 工程，如 uiue-ui-source/lvgl_linux_project）机械提取对外接口事实，
供 arch-if（IF-MOD 接口名核对）与 coding-plan / coding-do（落码目标与完成判据）共用的唯一 UIUE 接口事实源。
产物只由本脚本生成，禁止手工补写；工程变化后重跑本脚本刷新。

提取内容：
  api        公共头（配置 public_headers）声明的函数，标注 visibility（public / simulator-only）与 arch_role
  types      公共头 typedef / struct（含成员）/ extern 数据
  macros     公共头 #define 常量（PG_* / DLG_* 页 ID）与函数式宏（APP_MODULE）
  pages      src/app_pages.c 页表行（name / nav / dlg / 框架态 / walk），与 ID 宏交叉校验
  subjects   ui/globals.xml 的 subject 契约 + C/XML 读写者（writers / readers）+ 产品侧数据来源推断
  callbacks  XML / 生成 C 引用的事件回调名，校验其在 src/ui 中有非 static 定义（链接期正确性）
  modules    src/*_ctrl.c 的 APP_MODULE 注册 + nav_* 路由/自动关闭/返回目标注册
  coverage   页表行数 / APP_MODULE 数 / ue_checklist 与 ue_done 分组覆盖（完成证据缺口）
  validation 校验结果（error 使 rc=1；warning 仅记录）
  overlay    人工绑定覆盖 project/config/uiue-bindings-overlay.json（只读；套用到 bindings 与契约 srs_alignment，UP-E03）

用法:
  uiue_api_extract.py --config <uiue-api-source.json> --spec <SPEC_ID> --out <facts.json> \
      [--digest <digest.json>] [--md <facts.md>]
  uiue_api_extract.py --config <uiue-api-source.json> --check <facts.json>     # 漂移检测

退出码:
  0  通过（check 模式：无漂移）
  1  校验失败（error 非空；产物仍落盘，validation.status=fail）
  2  配置 / 源工程缺失
  3  漂移（check 模式：源工程与事实包记录的摘要不一致，需重跑提取）
"""

import argparse
import fnmatch
import hashlib
import json
import os
import re
import sys
from datetime import datetime

SCHEMA = "uiue-api-facts/v1"
DEFAULT_OVERLAY = "project/config/uiue-bindings-overlay.json"
DIGEST_SCHEMA = "uiue-api-digest/v1"
CONFIG_SCHEMA = "uiue-api-source/v1"

ROLE_DEFAULT = "HMI-Model"


# ---------------------------------------------------------------- 基础工具

def now_str():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def read_text(path):
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        return fh.read()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def sha256_text(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def rel(path, root):
    return os.path.relpath(path, root).replace(os.sep, "/")


def role_of(path_rel, role_map):
    """role_map: [[glob, role], ...]，首个命中生效。"""
    for pattern, role in role_map:
        if fnmatch.fnmatch(path_rel, pattern):
            return role
    return ROLE_DEFAULT


# ---------------------------------------------------------------- C 注释 / 预处理剥离

_TOKEN = re.compile(r'//[^\n]*|/\*.*?\*/|"(?:\\.|[^"\\\n])*"|\'(?:\\.|[^\'\\\n])*\'', re.S)


def strip_comments(src):
    """返回 (clean, comments)。clean 保留全部换行（行号不变），注释替换为空白；
    comments = [(start_line, end_line, text)]，供取 doc 注释。"""
    comments = []

    def repl(m):
        tok = m.group(0)
        if tok.startswith("//") or tok.startswith("/*"):
            start_line = src.count("\n", 0, m.start()) + 1
            end_line = start_line + tok.count("\n")
            body = re.sub(r"^/\*+|\*+/$|^//", "", tok)
            body = " ".join(line.strip().lstrip("*").strip() for line in body.split("\n")).strip()
            comments.append((start_line, end_line, body))
            return re.sub(r"[^\n]", " ", tok)
        return tok

    return _TOKEN.sub(repl, src), comments


def doc_for(comments, start_line):
    """取紧邻声明（前 3 行内）的 doc 注释；无则空串。"""
    best = None
    for s, e, text in comments:
        if e < start_line and e >= start_line - 3 and text:
            if best is None or e > best[1]:
                best = (s, e, text)
    return best[2] if best else ""


def norm_ws(text):
    return re.sub(r"\s+", " ", text).strip()


def short(text, n=120):
    """MD 表格用：压成单行并截断（完整 doc 仍在 JSON 中）。"""
    t = norm_ws(text or "").replace("|", "\\|")
    return t if len(t) <= n else t[:n] + "…"


# ---------------------------------------------------------------- 公共头解析

def parse_header(path):
    """解析公共头：返回 (functions, types, macros, data)，每项带 line / doc。"""
    raw = read_text(path)
    clean, comments = strip_comments(raw)
    lines = clean.split("\n")

    stmts = []
    depth = 0
    buf = []
    start = None
    i = 0
    while i < len(lines):
        ln = i + 1
        s = lines[i].strip()
        if depth == 0 and not buf:
            # 跳过空行、`extern "C" {` 与顶层收尾的 `}`（它们不是声明）
            if not s or s.startswith('extern "C"') or (s.startswith("}") and ";" not in s):
                i += 1
                continue
            if s.startswith("#"):
                text, end = s, ln
                while text.endswith("\\") and i + 1 < len(lines):
                    i += 1
                    end = i + 1
                    text = text[:-1] + " " + lines[i].strip()
                stmts.append({"kind_hint": "pp", "text": norm_ws(text), "line": ln, "end": end})
                i += 1
                continue
        if start is None:
            start = ln
        buf.append(lines[i])
        depth += lines[i].count("{") - lines[i].count("}")
        if depth < 0:
            depth = 0
        if depth == 0 and s.endswith(";"):
            text = norm_ws(" ".join(buf))
            stmts.append({"kind_hint": "decl", "text": text, "line": start, "end": ln})
            buf, start = [], None
        i += 1

    functions, types, macros, data = [], [], [], []
    for st in stmts:
        t, line = st["text"], st["line"]
        doc = doc_for(comments, line)
        if st["kind_hint"] == "pp":
            m = re.match(r"#\s*define\s+(\w+)(\([^)]*\))?\s*(.*)$", t)
            if not m:
                continue
            name, params, value = m.group(1), m.group(2), m.group(3).strip()
            if params:
                macros.append({"symbol": name, "kind": "macro", "params": params.strip("()").replace(" ", ""),
                               "value": value, "line": line, "doc": doc})
            else:
                kind = "const" if re.fullmatch(r"\(?\s*-?\d+\s*\)?|0x[0-9A-Fa-f]+", value) else "define"
                macros.append({"symbol": name, "kind": kind, "value": value, "line": line, "doc": doc})
            continue

        if t.startswith("typedef"):
            if re.match(r"typedef\s+(struct|enum|union)\b", t):
                nm = re.search(r"\}\s*(\w+)\s*;$", t)
                body = t[t.find("{") + 1: t.rfind("}")] if "{" in t else ""
                members = []
                for mem in body.split(";"):
                    mem = norm_ws(mem)
                    if mem and not mem.startswith("/"):
                        members.append(mem)
                types.append({"symbol": nm.group(1) if nm else "?", "kind": t.split()[1],
                              "members": members, "line": line, "doc": doc})
            elif "(*" in t:
                nm = re.search(r"\(\s*\*\s*(\w+)\s*\)", t)
                types.append({"symbol": nm.group(1) if nm else "?", "kind": "fn_typedef",
                              "signature": t[len("typedef"):].rstrip(";").strip(), "line": line, "doc": doc})
            else:
                nm = re.search(r"(\w+)\s*;$", t)
                types.append({"symbol": nm.group(1) if nm else "?", "kind": "typedef",
                              "signature": t[len("typedef"):].rstrip(";").strip(), "line": line, "doc": doc})
            continue

        if t.startswith("extern") and "(" not in t:
            nm = re.search(r"(\w+)\s*(\[[^\]]*\])?\s*;$", t)
            data.append({"symbol": nm.group(1) if nm else "?", "kind": "extern_data",
                         "declaration": t.rstrip(";").strip(), "line": line, "doc": doc})
            continue

        m = re.match(r"^(?:extern\s+)?(?P<ret>[^()=]*?[\w\*])\s*\b(?P<name>\w+)\s*\((?P<args>[^()]*)\)\s*;$", t)
        if m and m.group("ret").strip() and "=" not in t:
            functions.append({"symbol": m.group("name"), "kind": "function",
                              "return": norm_ws(m.group("ret")).replace(" *", " *").strip(),
                              "params": norm_ws(m.group("args")),
                              "signature": norm_ws(t.rstrip(";")),
                              "line": line, "doc": doc})
    return functions, types, macros, data


# ---------------------------------------------------------------- C 源文件：顶层定义 / 读写者

def top_level_items(clean):
    """切出文件顶层的 (kind, text, start_line)：kind = def（遇 '{'）或 decl（遇 ';'）。"""
    items = []
    depth = 0
    buf = []
    buf_start = None
    line = 1
    for ch in clean:
        if ch == "\n":
            line += 1
        if depth == 0:
            if ch in ";{}":
                text = "".join(buf).strip()
                if text and not text.startswith("#"):
                    kept = "\n".join(x for x in text.split("\n") if not x.strip().startswith("#")).strip()
                    if kept:
                        items.append(("def" if ch == "{" else "decl", kept, buf_start))
                buf, buf_start = [], None
                if ch == "{":
                    depth = 1
                continue
            if buf_start is None and not ch.isspace():
                buf_start = line
            buf.append(ch)
        else:
            if ch == "{":
                depth += 1
            elif ch == "}":
                depth -= 1
    return items


_DEFINE_FN = re.compile(r"#\s*define\s+(\w+)\((\w+)\)((?:[^\n]*\\\n)*[^\n]*)")


def macro_generated_defs(raw):
    """展开 `#define M(k) void pre##k##suf(...) {...}` 形式的宏生成函数：
    对每个 `M(<字面参数>)` 调用，按 ## 拼接出函数名（如 CH_CB(3) -> radio_ch3_cb）。
    返回 {name: {line, static, return, params}}。"""
    out = {}
    for m in _DEFINE_FN.finditer(raw):
        name, param, body = m.group(1), m.group(2), m.group(3).replace("\\\n", " ")
        pastes = re.findall(r"(\w*)\s*##\s*%s\s*##\s*(\w*)" % re.escape(param), body)
        head = body.split("{")[0]
        if not pastes or "(" not in head:
            continue
        is_static = "static" in head.split()
        # 头部 "static void radio_ch##k##_cb" 去掉修饰后，最后一个记号是函数名，其余是返回类型
        toks = [t for t in head.split("(")[0].split() if t not in ("static", "inline")]
        ret = " ".join(toks[:-1]) or "void"
        for inv in re.finditer(r"\b%s\s*\(\s*(\w+)\s*\)" % re.escape(name), raw):
            line_start = raw.rfind("\n", 0, inv.start()) + 1
            if raw[line_start:inv.start()].lstrip().startswith("#"):
                continue
            line = raw.count("\n", 0, inv.start()) + 1
            for pre, suf in pastes:
                gen = pre + inv.group(1) + suf
                out.setdefault(gen, {"line": line, "static": is_static, "return": ret,
                                     "params": norm_ws(head[head.find("(") + 1:head.rfind(")")]),
                                     "via_macro": name})
    return out


def c_definitions(path):
    """返回 {name: {line, static, return, params}}：顶层函数定义（含宏展开生成的）。"""
    raw = read_text(path)
    clean, _ = strip_comments(raw)
    clean = "\n".join(
        ("" if l.strip().startswith("#") else l) for l in clean.split("\n")
    )
    clean = re.sub(r"^(\s*APP_MODULE\s*\(.*\))\s*$", r"\1;", clean, flags=re.M)
    defs = dict(macro_generated_defs(raw))
    for kind, text, start in top_level_items(clean):
        if kind != "def" or "(" not in text or "=" in text:
            continue
        head = norm_ws(text)
        if re.match(r"(typedef|struct|enum|union)\b", head):
            continue
        m = re.match(r"^(?P<pre>.*?[\w\*])\s*\b(?P<name>\w+)\s*\((?P<args>[^()]*)\)$", head)
        if not m:
            continue
        pre = m.group("pre").strip()
        if not pre or pre in ("else", "return", "if", "while", "for", "switch"):
            continue
        is_static = pre.split()[0] == "static"
        if is_static:
            pre = " ".join(pre.split()[1:])
        defs.setdefault(m.group("name"), {"line": start, "static": is_static,
                                          "return": pre, "params": norm_ws(m.group("args"))})
    return defs


C_SET_FIRST = re.compile(r"lv_subject_(?:set|increment|decrement|copy)\w*\s*\(([^,;]*)")
C_GET_FIRST = re.compile(r"lv_subject_(?:get|add_observer)\w*\s*\(([^,;]*)")
C_INIT = re.compile(r"lv_subject_init_\w+\s*\(\s*&\s*(\w+)")
# 间接访问：指针表初始化 `= {&a, &b}` 中的 subject 地址，配合 lv_subject_xxx(table[k], ...) 调用
TABLE_BODY = re.compile(r"=\s*\{([^{};]*)\}")
ADDR_OF = re.compile(r"&\s*(\w+)")
INDIRECT_SET = re.compile(r"lv_subject_(?:set|increment|decrement|copy)\w*\s*\(\s*(?!&)[A-Za-z_]")
INDIRECT_GET = re.compile(r"lv_subject_(?:get|add_observer)\w*\s*\(\s*(?!&)[A-Za-z_]")
CALL_ADDR = re.compile(r"\b(\w+)\s*\([^;()]*?&\s*(\w+)")


def table_addr_names(clean, sub_names):
    """返回出现在指针表初始化中的 subject 名（取地址的表项）。"""
    names = set()
    for body in TABLE_BODY.findall(clean):
        for n in ADDR_OF.findall(body):
            if n in sub_names:
                names.add(n)
    return names
XML_TAG = re.compile(r"<([\w:]+)\b([^<>]*?)/?>", re.S)
XML_ATTR = re.compile(r'([\w\-]+)\s*=\s*"([^"]*)"')
XML_SUBJECT_DECL = re.compile(r'<(int|string|color|float|pointer|subject)\s+name="(\w+)"([^>]*?)/?>')
GEN_EVENT_CB = re.compile(r"lv_obj_add_event_cb\s*\(\s*[^,]+,\s*(\w+)\s*,")
MODULE_RE = re.compile(r"APP_MODULE\s*\(\s*(\w+)\s*,\s*(\w+)\s*,\s*(\w+|NULL)\s*\)")
NAV_RE = re.compile(r"\b(nav_(?:route_add|autoclose_add|back_target_add|dialog_close_add))\s*\(([^;]*?)\)\s*;")


def walk_files(root, exts, skip_dirs, under):
    out = []
    for base in under:
        top = os.path.join(root, base)
        if not os.path.isdir(top):
            continue
        for dp, dn, fn in os.walk(top):
            dn[:] = sorted(d for d in dn if d not in skip_dirs)
            for f in sorted(fn):
                if os.path.splitext(f)[1] in exts:
                    out.append(os.path.join(dp, f))
    return out


# ---------------------------------------------------------------- 源摘要（漂移检测）

def build_digest(cfg, root):
    files = walk_files(root, set(cfg.get("digest_exts", [".c", ".h", ".xml", ".cmake"])),
                       set(cfg.get("digest_skip_dirs", ["build", "deps", "images", "images_2x_backup", "fonts"])),
                       cfg.get("digest_roots", ["src", "ui"]))
    per_file = {rel(p, root): sha256_file(p) for p in files}
    tree = sha256_text("\n".join("%s  %s" % (per_file[k], k) for k in sorted(per_file)))
    return {"schema": DIGEST_SCHEMA, "root": root, "file_count": len(per_file),
            "tree_sha256": tree, "files": per_file}


# ---------------------------------------------------------------- 主提取

def enclosing_fn(spans, line):
    """spans: 按起始行升序的 [(起始行, 函数名)]；返回包含 line 的最近顶层函数名，不在任何函数内返回 '<file-scope>'。
    写入点归属到所在函数：业务输入只认 business_input_headers 声明的 API 函数体内的写入（UI 内部写入不算）。"""
    name = "<file-scope>"
    for start, fn in spans:
        if start > line:
            break
        name = fn
    return name


TABLE_DECL = re.compile(r"(\w+)\s*(?:\[[^\]]*\]\s*)*=\s*\{")
CALLS = re.compile(r"\b(\w+)\s*\(")


def matching_brace(text, i):
    """text[i] == '{'：返回与之配对的 '}' 下标（无配对则到文末）。"""
    depth = 0
    for j in range(i, len(text)):
        if text[j] == "{":
            depth += 1
        elif text[j] == "}":
            depth -= 1
            if depth == 0:
                return j
    return len(text)


def attribute_indirect(r, clean, spans, sub_names, writers):
    """间接写入（lv_subject_*(非 &name)）按函数粒度归属，避免按文件粗归属造成误报。
    - 体内含间接写入的函数 F：候选 subject = F 体内的 &name、F 直接调用的函数体内的 &name（如 wifi_st_of 的取址表）、
      F 体内引用的文件级指针表（如 roll_pick[]）；
    - 辅助函数 helper(&name) 内含间接写入时，name 的写入者记为调用点所在函数（如 set_if_changed(&clock_text) 记到 clock_update）。"""
    # 函数体按大括号配对取精确范围（不能用“到下一个函数起始行”：文件级声明会落入前一函数的范围）
    line_starts = [0] + [m.end() for m in re.finditer("\n", clean)]
    bodies, ranges = {}, []
    for start, fname in spans:
        b = clean.find("{", line_starts[min(start - 1, len(line_starts) - 1)])
        if b < 0:
            continue
        e = matching_brace(clean, b)
        ranges.append((start, clean.count("\n", 0, e) + 1))
        bodies.setdefault(fname, clean[b:e + 1])

    def in_fn(line):
        return any(a <= line <= b for a, b in ranges)

    file_tables = {}
    for m in TABLE_DECL.finditer(clean):
        if in_fn(clean.count("\n", 0, m.start()) + 1):
            continue
        end = matching_brace(clean, m.end() - 1)     # 支持二维表（如 roll_text[i][0] 的 {{...},{...}}）
        names_t = {n for n in ADDR_OF.findall(clean[m.end():end]) if n in sub_names}
        if names_t:
            file_tables[m.group(1)] = names_t
    helpers = {f for f, body in bodies.items() if INDIRECT_SET.search(body)}
    for fname in helpers:
        body = bodies[fname]
        cand = {n for n in ADDR_OF.findall(body) if n in sub_names}
        for callee in set(CALLS.findall(body)) & set(bodies):
            if callee != fname:
                cand |= {n for n in ADDR_OF.findall(bodies[callee]) if n in sub_names}
        for var, names_t in file_tables.items():
            if re.search(r"\b%s\b" % re.escape(var), body):
                cand |= names_t
        for n in cand:
            writers[n]["c_indirect"].add(r)
            writers[n]["fn"].add((r, fname))
    for m in CALL_ADDR.finditer(clean):
        callee, n = m.group(1), m.group(2)
        if callee.startswith("lv_subject_") or n not in sub_names or callee not in helpers:
            continue
        writers[n]["c_indirect"].add(r)
        writers[n]["fn"].add((r, enclosing_fn(spans, clean.count("\n", 0, m.start()) + 1)))


TRIGGER_KINDS = ("business-in", "out-command")


def check_signal_binding(table, names, all_symbols, srs_text, errors, warnings):
    """信号绑定表（uiue-signal-binding/v1，取代触发表）：
    - business_input_headers 的每个导出函数至少被一行覆盖（行的 ui_entry，或代码列 code.ui_entries）——否则 trigger_unmapped；
    - 行的 ui_entry 必须是 Uiue 的公共符号（trigger_orphan）；一个入口可有多行（多信号源汇入同一入口，不算重复）；
    - status=bound 行引用的 SRS 编号必须存在（trigger_srs_missing）；open → trigger_open 告警；todo → binding_todo 告警；
    - 代码链路问题（half_wired 等）由 uiue_mount_audit.py 门禁判定，这里只登记数量。"""
    rows = table.get("rows", [])
    covered = set()
    for r in rows:
        if r.get("ui_entry"):
            covered.add(r["ui_entry"])
        covered.update((r.get("code") or {}).get("ui_entries", []))
    for name in sorted(names - covered):
        errors.append({"code": "trigger_unmapped", "api": name})
    for r in rows:
        ue = r.get("ui_entry")
        if ue and ue not in all_symbols and ue not in covered - {ue}:
            # 非公共头符号（如 *_apply）允许，只要代码列确认存在
            if "ui_entry_missing" in (r.get("code") or {}).get("issues", []):
                errors.append({"code": "trigger_orphan", "api": ue, "row": r.get("id")})
    open_n = todo_n = 0
    for r in rows:
        if r.get("status") == "bound":
            for sid in r.get("srs", []):
                if (sid + "：") not in srs_text:
                    errors.append({"code": "trigger_srs_missing", "api": r.get("id"), "srs": sid})
        elif r.get("status") == "open":
            open_n += 1
            warnings.append({"code": "trigger_open", "api": r.get("id"), "note": r.get("note", "")})
        elif r.get("status") == "todo":
            todo_n += 1
            warnings.append({"code": "binding_todo", "api": r.get("id"),
                             "name": r.get("ui_entry") or r.get("bridge_api") or r.get("command", "")})
    return {"api": len(names), "entries": len(rows), "open": open_n, "todo": todo_n}


def check_trigger_map(cfg, api, errors, warnings):
    """业务输入 / 出站命令的触发源绑定（触发表 cfg['trigger_map']）。
    - 每个 business_input_headers 声明的公共 API 必须有且仅有一条绑定（trigger_unmapped / trigger_orphan）；
    - 绑定引用的 SWR / IMP 编号必须在 SRS 源中存在（trigger_srs_missing）；
    - status=open（UF 待定，SRS 无判据）记为 warning（trigger_open），不阻断但必须在审查视图中可见。
    返回统计，写入 validation 的 counts 所用。"""
    biz_headers = set(cfg.get("business_input_headers", []))
    names = {a["symbol"] for a in api if a["header"] in biz_headers}
    ws = cfg.get("_workspace", ".")
    tpath = os.path.join(ws, cfg.get("trigger_map", ""))
    if not os.path.isfile(tpath):
        errors.append({"code": "trigger_map_missing", "file": cfg.get("trigger_map", "")})
        return {"api": len(names), "entries": 0, "open": 0}
    with open(tpath, "r", encoding="utf-8") as fh:
        tmap = json.load(fh)
    srs_text = ""
    for key in ("formal", "implicit"):
        spath = os.path.join(ws, cfg.get("srs_sources", {}).get(key, ""))
        if os.path.isfile(spath):
            srs_text += read_text(spath)
    if tmap.get("schema") == "uiue-signal-binding/v1":
        return check_signal_binding(tmap, names, {a["symbol"] for a in api}, srs_text, errors, warnings)
    entries = tmap.get("entries", [])
    srs_text = ""
    for key in ("formal", "implicit"):
        spath = os.path.join(ws, cfg.get("srs_sources", {}).get(key, ""))
        if os.path.isfile(spath):
            srs_text += read_text(spath)
    mapped = {}
    for e in entries:
        mapped.setdefault(e.get("api"), []).append(e)
    for name in sorted(names - set(mapped)):
        errors.append({"code": "trigger_unmapped", "api": name})
    for name in sorted(set(mapped) - names):
        errors.append({"code": "trigger_orphan", "api": name})
    for name in sorted(n for n, lst in mapped.items() if len(lst) > 1):
        errors.append({"code": "trigger_duplicate", "api": name})
    open_n = 0
    for e in entries:
        if e.get("kind") not in TRIGGER_KINDS:
            errors.append({"code": "trigger_kind_invalid", "api": e.get("api"), "kind": e.get("kind")})
        for sid in e.get("srs", []):
            if (sid + "：") not in srs_text:
                errors.append({"code": "trigger_srs_missing", "api": e.get("api"), "srs": sid})
        if e.get("status") == "open":
            open_n += 1
            warnings.append({"code": "trigger_open", "api": e.get("api"), "note": e.get("note", "")})
    return {"api": len(names), "entries": len(entries), "open": open_n}


def extract(cfg, spec_id):
    root = cfg["lvgl_project_root"]
    tools = cfg.get("tools_root", "")
    role_map = [tuple(x) for x in cfg.get("role_map", [])]
    sim_only = set(cfg.get("simulator_only_symbols", []))
    errors, warnings = [], []

    # ---- 公共头
    api, types, macros, data = [], [], [], []
    headers = cfg.get("public_headers", [])
    for h in headers:
        hp = os.path.join(root, h)
        if not os.path.isfile(hp):
            errors.append({"code": "missing_public_header", "file": h})
            continue
        fns, tys, mcs, dts = parse_header(hp)
        for f in fns:
            f.update(header=h, role=role_of(h, role_map),
                     visibility="simulator-only" if f["symbol"] in sim_only else "public")
            api.append(f)
        for t in tys:
            t.update(header=h, role=role_of(h, role_map))
            types.append(t)
        for m in mcs:
            m.update(header=h, role=role_of(h, role_map))
            macros.append(m)
        for d in dts:
            d.update(header=h, role=role_of(h, role_map))
            data.append(d)

    declared_symbols = {f["symbol"] for f in api}
    biz_headers = set(cfg.get("business_input_headers", []))
    biz_api_names = {f["symbol"] for f in api if f["header"] in biz_headers}

    # ---- C 定义（src + ui 非生成件）
    src_files = walk_files(root, {".c"}, {"build", "deps", "images", "images_2x_backup"}, ["src", "ui"])
    c_defs = {}  # name -> {file, line, static, return, params}
    fn_spans = {}  # file -> [(起始行, 函数名)] 升序，供写入点归属到所在函数
    for p in src_files:
        if p.endswith("_gen.c"):
            continue
        r = rel(p, root)
        d = c_definitions(p)
        fn_spans[r] = sorted((info["line"], name) for name, info in d.items())
        for name, info in d.items():
            c_defs.setdefault(name, dict(info, file=r))

    for f in api:
        d = c_defs.get(f["symbol"])
        if d is None:
            errors.append({"code": "public_api_undefined", "symbol": f["symbol"], "header": f["header"]})
        else:
            f.update(defined_in=d["file"], defined_line=d["line"])
        if not f.get("doc"):
            warnings.append({"code": "api_without_doc", "symbol": f["symbol"]})
    for s in sim_only:
        if s not in c_defs and s not in declared_symbols:
            errors.append({"code": "simulator_only_symbol_missing", "symbol": s})

    # ---- 页表
    pages_src = os.path.join(root, "src", "app_pages.c")
    ids_src = os.path.join(root, "src", "app_ids.h")
    id_macros = {}
    if os.path.isfile(ids_src):
        for m in re.finditer(r"#define\s+(PG|DLG)_(\w+)\s+(-?\d+)", read_text(ids_src)):
            id_macros[m.group(1) + "_" + m.group(2)] = {"value": int(m.group(3)), "kind": m.group(1)}
    else:
        errors.append({"code": "missing_public_header", "file": "src/app_ids.h"})
    pages = []
    if os.path.isfile(pages_src):
        text = read_text(pages_src)
        row_re = re.compile(r'\{\s*"(p\d{2}_\d{2})"\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*"([^"]*)"\s*,'
                            r'\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*\}')
        for idx, m in enumerate(row_re.finditer(text)):
            name, nav, dlg, home, title = m.group(1), int(m.group(2)), int(m.group(3)), int(m.group(4)), m.group(5)
            row = {"name": name, "nav": nav, "dlg": dlg, "home_page": home, "title": title,
                   "title_show": int(m.group(6)), "dock_show": int(m.group(7)), "bg_kind": int(m.group(8)),
                   "audio_src": int(m.group(9)), "walk": int(m.group(10)), "row_index": idx,
                   "line": text.count("\n", 0, m.start()) + 1}
            up = name.upper()  # p10_41 -> P10_41；宏名为 PG_P10_41 / DLG_P10_41
            pg, dg = id_macros.get("PG_" + up), id_macros.get("DLG_" + up)
            row["page_id"] = "PG_" + up if pg else None
            row["dialog_id"] = "DLG_" + up if dg else None
            if pg and pg["value"] != nav:
                errors.append({"code": "page_id_value_mismatch", "row": name, "macro": "PG_" + up,
                               "macro_value": pg["value"], "row_nav": nav})
            if dg and dg["value"] != dlg:
                errors.append({"code": "page_id_value_mismatch", "row": name, "macro": "DLG_" + up,
                               "macro_value": dg["value"], "row_dlg": dlg})
            # 行类型：首页分页器页（nav=0 且无 dlg，靠 home_page 索引区分，无 PG_ 宏）/ 弹窗行 / 普通页
            if nav == 0 and dlg == 0:
                row["kind"] = "home-pager"
            elif dlg != 0:
                row["kind"] = "dialog"
            else:
                row["kind"] = "page"
            if row["kind"] != "home-pager" and not pg and not dg:
                warnings.append({"code": "page_row_without_id", "row": name})
            pages.append(row)
    else:
        errors.append({"code": "missing_public_header", "file": "src/app_pages.c"})
    if not pages:
        errors.append({"code": "pages_empty"})

    # ---- subject 契约
    gl_path = os.path.join(root, "ui", "globals.xml")
    subjects = []
    if os.path.isfile(gl_path):
        gl = read_text(gl_path)
        block = re.search(r"<subjects>(.*?)</subjects>", gl, re.S)
        last_note = ""
        if block:
            body = block.group(1)
            # 组 1 = 注释；组 2/3/4 = 元素的 类型 / 名字 / 属性
            for tok in re.finditer(r"<!--(.*?)-->|" + XML_SUBJECT_DECL.pattern, body, re.S):
                if tok.group(1) is not None:
                    last_note = norm_ws(tok.group(1))
                    continue
                kind, name, attrs = tok.group(2), tok.group(3), tok.group(4)
                val = re.search(r'value="([^"]*)"', attrs)
                subjects.append({"name": name, "type": kind, "default": val.group(1) if val else "",
                                 "note": last_note, "line": gl[:block.start(1) + tok.start()].count("\n") + 1})
                last_note = ""
    elif os.path.isfile(os.path.join(root, "ui", "ui_gen.c")):
        # 产品树（UIUE 归产品所有，2026-10-19）不移植 XML：subject 契约取生成件 ui_gen.c 的 lv_subject_init_* 调用
        gen_path = os.path.join(root, "ui", "ui_gen.c")
        gen = read_text(gen_path)
        init_re = re.compile(r"lv_subject_init_(int|string|color|float|pointer)\s*\(\s*&\s*(\w+)\s*(?:,\s*([^;]*))?\)\s*;")
        for m in init_re.finditer(gen):
            kind, name, args = m.group(1), m.group(2), m.group(3) or ""
            parts = [p.strip() for p in args.split(",")]
            default = parts[-1].strip('"') if parts and parts[-1] else ""
            subjects.append({"name": name, "type": kind, "default": default, "note": "ui_gen.c",
                             "line": gen.count("\n", 0, m.start()) + 1})
    sub_names = {s["name"] for s in subjects}

    xml_files = walk_files(root, {".xml"}, {"build", "deps", "images", "images_2x_backup", "fonts"}, ["ui"])
    writers = {n: {"c": set(), "c_indirect": set(), "xml": set(), "fn": set()} for n in sub_names}
    readers = {n: {"c": set(), "c_indirect": set(), "xml": set()} for n in sub_names}
    cb_xml_refs = {}
    gen_cb_refs = {}
    for p in src_files:
        r = rel(p, root)
        clean, _ = strip_comments(read_text(p))
        # 直接读写：取 setter/getter 第一个实参里的所有 &name（覆盖三元式 `b ? &a : &b` 与 lv_subject_copy_string）
        for m in C_SET_FIRST.finditer(clean):
            fn = enclosing_fn(fn_spans.get(r, []), clean.count("\n", 0, m.start()) + 1)
            for n in ADDR_OF.findall(m.group(1)):
                if n in writers:
                    writers[n]["c"].add(r)
                    writers[n]["fn"].add((r, fn))
        for m in C_GET_FIRST.finditer(clean):
            for n in ADDR_OF.findall(m.group(1)):
                if n in readers:
                    readers[n]["c"].add(r)
        # 间接访问：文件里取了 subject 地址（如 sw_s[] = {&eng_sw0, ...}），且调用了非 &name 形式的 setter/getter
        # （如 lv_subject_set_int(sw_s[k], ...)）→ 归为间接读写者（按文件归属，需人工复核）
        if r.startswith("ui/"):
            addr_names = set()
        else:
            # 指针表 `= {&a, &b}` + 辅助函数实参 `helper(&a)`（非 lv_subject_* 的调用，如 flip(&usb_conn)）
            call_addr = {n for callee, n in CALL_ADDR.findall(clean)
                         if not callee.startswith("lv_subject_") and n in sub_names}
            addr_names = table_addr_names(clean, sub_names) | call_addr
        if not r.startswith("ui/"):          # ui/ 下的 C 为生成件与仿真工程，不做间接写入归属（与原规则一致）
            attribute_indirect(r, clean, fn_spans.get(r, []), sub_names, writers)
        if addr_names and INDIRECT_GET.search(clean):
            for n in addr_names:
                readers[n]["c_indirect"].add(r)
        # 生成件（*_gen.c）里的 lv_obj_add_event_cb(obj, <回调>, ...) 跨翻译单元引用，回调必须外部可链接；
        # src/*.c 内同文件注册的回调可以是 static，不计入
        if p.endswith("_gen.c"):
            for m in GEN_EVENT_CB.finditer(clean):
                gen_cb_refs.setdefault(m.group(1), set()).add(r)
    for p in walk_files(root, {".xml"}, {"build", "deps", "images", "images_2x_backup", "fonts"}, ["ui"]):
        r = rel(p, root)
        text = read_text(p)
        for m in XML_TAG.finditer(text):
            tag, attrs = m.group(1), dict(XML_ATTR.findall(m.group(2)))
            if "callback" in attrs:
                cb_xml_refs.setdefault(attrs["callback"], set()).add(r)
            for an, av in attrs.items():
                if an == "subject" and av in sub_names:
                    if tag.startswith("subject_") and tag.endswith("_event"):
                        writers[av]["xml"].add(r)
                    else:
                        readers[av]["xml"].add(r)
                elif an == "bind_value" and av in sub_names:
                    writers[av]["xml"].add(r)
                elif an.startswith("bind_") and an not in ("bind_value",) and av in sub_names:
                    readers[av]["xml"].add(r)

    init_names = set()
    ui_gen = os.path.join(root, "ui", "ui_gen.c")
    if os.path.isfile(ui_gen):
        init_names = set(C_INIT.findall(read_text(ui_gen)))
    for s in subjects:
        n = s["name"]
        cw, cwi = sorted(writers[n]["c"]), sorted(writers[n]["c_indirect"])
        cr, cri = sorted(readers[n]["c"]), sorted(readers[n]["c_indirect"])
        xw, xr = sorted(writers[n]["xml"]), sorted(readers[n]["xml"])
        # 写入者按函数归属：写在 business_input_headers 声明的 API 函数体内 = 业务入口写入；其余 = UI 写入（含 XML）
        fns = writers[n]["fn"]
        biz_w = sorted({"%s:%s" % (f, fn) for f, fn in fns if fn in biz_api_names})
        ui_w = sorted({"%s:%s" % (f, fn) for f, fn in fns if fn not in biz_api_names} | {"%s:(xml)" % f for f in xw})
        s["writers"] = {"c": cw, "c_indirect": cwi, "xml": xw, "business_entry": biz_w, "ui": ui_w}
        s["readers"] = {"c": cr, "c_indirect": cri, "xml": xr}
        if ui_w:
            # UI 写入的 subject 可能是交互态，也可能是产品必须由业务喂入的状态：并存业务入口时须人工裁决（告警）
            direction, source = "ui-written", "UI 树内写入（%s）：交互态或仿真数据；产品来源须按 writer 判定" % ", ".join(ui_w[:4])
            if biz_w:
                warnings.append({"code": "subject_written_by_ui_and_business", "subject": n,
                                 "business": biz_w, "ui": ui_w})
        elif biz_w:
            direction, source = "business-in", "业务入口写入（%s）" % ", ".join(biz_w)
        else:
            direction, source = "business-in", "UI 树内无写入者：产品侧由 HMI-Model 从业务链路喂入"
        s["direction"] = direction
        s["product_source"] = source
        # 产品侧由业务喂入的 subject 归 HMI-Model（数据契约）；其余按写入者文件归属
        if direction == "business-in":
            s["role"] = "HMI-Model"
        else:
            s["role"] = role_of(ui_w[0].split(":")[0], role_map) if ui_w else "HMI-View"
        if n not in init_names:
            warnings.append({"code": "subject_without_c_init", "subject": n})
        if not (cr or cri or xr):
            warnings.append({"code": "subject_unread", "subject": n})

    # ---- 回调（XML + 生成 C 引用 → 必须有非 static 定义）
    cb_names = sorted(set(cb_xml_refs) | set(gen_cb_refs))
    callbacks = []
    for name in cb_names:
        d = c_defs.get(name)
        entry = {"symbol": name, "xml_refs": sorted(cb_xml_refs.get(name, [])),
                 "gen_c_refs": sorted(gen_cb_refs.get(name, []))}
        if d is None:
            entry["defined_in"] = None
            errors.append({"code": "xml_callback_undefined", "symbol": name,
                           "refs": entry["xml_refs"] + entry["gen_c_refs"][:3]})
        else:
            entry.update(defined_in=d["file"], defined_line=d["line"], static=d["static"])
            entry["role"] = role_of(d["file"], role_map)
            if d["static"]:
                errors.append({"code": "xml_callback_static", "symbol": name, "defined_in": d["file"]})
        callbacks.append(entry)

    # ---- 模块注册 + nav 注册
    modules = []
    for p in walk_files(root, {".c"}, {"build", "deps"}, ["src"]):
        r = rel(p, root)
        text = read_text(p)
        clean, _ = strip_comments(text)
        navs = []
        for m in NAV_RE.finditer(clean):
            navs.append({"fn": m.group(1), "args": norm_ws(m.group(2)), "line": clean.count("\n", 0, m.start()) + 1})
        # #ifdef UI_SIM_HOOKS APP_MODULE(x, init, key) #else APP_MODULE(x, init, NULL) #endif：同一模块两支各注册一次，
        # 只登记一条（键函数取模拟器分支，产品分支无键），否则模块事实 ID 重复
        seen = {}
        for m in MODULE_RE.finditer(clean):
            key_fn = m.group(3)
            if m.group(1) in seen:
                prev = seen[m.group(1)]
                if prev["key"] is None and key_fn != "NULL":
                    prev["key"] = key_fn
                    prev["key_visibility"] = "simulator-only"
                continue
            seen[m.group(1)] = {"domain": m.group(1), "init": m.group(2), "key": None if key_fn == "NULL" else key_fn,
                                "source": r, "line": clean.count("\n", 0, m.start()) + 1,
                                "key_visibility": "simulator-only" if key_fn != "NULL" else "none",
                                "nav_registrations": navs, "role": "HMI-Control"}
            modules.append(seen[m.group(1)])
    if not modules:
        errors.append({"code": "no_module_registration"})

    # ---- 覆盖度
    cl_dir = os.path.join(tools, "ue_checklist")
    done_dir = os.path.join(tools, "ue_done")
    cl_groups = sorted(os.path.splitext(f)[0] for f in os.listdir(cl_dir) if f.endswith(".md")) \
        if os.path.isdir(cl_dir) else []
    done_groups = sorted(os.path.splitext(f)[0] for f in os.listdir(done_dir) if f.endswith(".md")) \
        if os.path.isdir(done_dir) else []
    ue_missing = [g for g in cl_groups if g not in done_groups]
    if ue_missing:
        warnings.append({"code": "ue_done_missing_groups", "groups": ue_missing})
    coverage = {
        "pages_total": len(pages),
        "dialog_rows": sum(1 for r in pages if r["dlg"] != 0),
        "modules_total": len(modules),
        "modules": [m["domain"] for m in modules],
        "ue_checklist_groups": cl_groups,
        "ue_done_groups": done_groups,
        "ue_done_missing_groups": ue_missing,
        "generated_component_headers": len([f for f in walk_files(root, {".h"}, {"build", "deps"}, ["ui"])
                                            if f.endswith("_gen.h")]),
    }

    # ---- 组件化内部符号（不进 IF，仅登记）
    internal = []
    for p in walk_files(root, {".h"}, {"build", "deps"}, ["ui"]):
        if not p.endswith("_gen.h"):
            continue
        for m in re.finditer(r"^(?:lv_obj_t\s*\*\s*|void\s+)(\w+_create)\s*\(", read_text(p), re.M):
            internal.append({"symbol": m.group(1), "header": rel(p, root), "visibility": "internal-generated"})

    # ---- 触发源绑定（业务输入 / 出站命令 ↔ SRS 编号）
    trigger_stats = check_trigger_map(cfg, api, errors, warnings)

    # ---- 组装
    out = {
        "schema": SCHEMA,
        "trigger_map": trigger_stats,
        "track": cfg.get("track", "mpu"),
        "spec_id": spec_id,
        "source": {"label": cfg.get("label", ""), "lvgl_project_root": root, "tools_root": tools,
                   "vcs": "none（非 git 工程，以 digest 摘要为版本锚）"},
        "extracted_at": now_str(),
        "extractor": "uiue_api_extract.py",
        "public_headers": headers,
        "api": api,
        "types": types,
        "macros": macros,
        "data": data,
        "internal_generated_symbols": internal,
        "pages": pages,
        "subjects": subjects,
        "callbacks": callbacks,
        "modules": modules,
        "coverage": coverage,
    }
    return out, errors, warnings


def assign_ids(out):
    """稳定 ID：按 symbol 派生，不随行号漂移；产物内唯一性校验。"""
    seen = {}

    def put(prefix, items, key="symbol"):
        for it in items:
            base = "UIF-%s-%s" % (prefix, it.get(key) if key in it else it.get("name"))
            if base in seen:
                raise SystemExit("duplicate fact id %s" % base)
            seen[base] = True
            it["id"] = base

    put("API", out["api"])
    put("TYPE", out["types"])
    put("MAC", out["macros"])
    put("DATA", out["data"])
    put("PAGE", out["pages"], key="name")
    put("SUB", out["subjects"], key="name")
    put("CB", out["callbacks"])
    put("MOD", out["modules"], key="domain")
    put("GEN", out["internal_generated_symbols"])
    return out


_FACT_KEYS = ("api", "types", "macros", "data", "pages", "subjects", "callbacks", "modules",
              "internal_generated_symbols")
_DERIVED_RE = re.compile(r"uiue-api-facts:(UIF-[A-Za-z]+-[A-Za-z0-9_.]+)")


def check_plan(facts, plan):
    """校验 sw-if-plan.json 中来源于 UIUE 事实包的决议（derived_from 含 uiue-api-facts:<ID>）：
    ① ID 必须存在；② 不得引用模拟器专用 / 内部符号；③ api_name 必须等于事实符号（禁止臆造 UI API 名）；
    ④ decision ∈ {retain, evolve, new}。非 UIUE 来源的决议不在此校验。"""
    by_id = {}
    for key in _FACT_KEYS:
        for it in facts.get(key, []):
            if "id" in it:
                by_id[it["id"]] = it
    errors, warnings, refs = [], [], 0
    for mod in plan.get("modules", []):
        mname = mod.get("module_name", "")
        for dec in mod.get("public_api_decisions") or []:
            dfrom = dec.get("derived_from") or ""
            if isinstance(dfrom, list):  # 多 SWR 决议的 derived_from 为数组（plan-worker 允许）
                dfrom = " ".join(str(x) for x in dfrom)
            m = _DERIVED_RE.search(dfrom)
            if not m:
                continue
            refs += 1
            fid, api_name = m.group(1), dec.get("api_name", "")
            base = {"module": mname, "api_name": api_name, "fact_id": fid}
            it = by_id.get(fid)
            if it is None:
                errors.append(dict(base, code="uiue_fact_unknown"))
                continue
            if it.get("visibility") == "simulator-only" or fid in facts.get("bindings", {}).get("excluded", {}).get(
                    "simulator_only", []):
                errors.append(dict(base, code="uiue_fact_simulator_only"))
            sym = it.get("symbol") or it.get("name")
            if api_name != sym:
                errors.append(dict(base, code="uiue_api_name_mismatch", fact_symbol=sym))
            if dec.get("decision") not in ("retain", "evolve", "new"):
                errors.append(dict(base, code="uiue_decision_invalid", decision=dec.get("decision")))
            # 事实不在该模块的绑定候选内 → warning（规划越界，需人工确认是否属于该模块职责）
            for b in facts.get("bindings", {}).values():
                if isinstance(b, dict) and b.get("arch_module") == mname and fid not in b.get("fact_ids", []):
                    warnings.append(dict(base, code="uiue_fact_outside_binding"))
    status = "fail" if errors else ("pass" if refs else "no-uiue-refs")
    return {"status": status, "uiue_decision_refs": refs, "errors": errors, "warnings": warnings}


def contract_doc(out, facts_path, spec_id):
    """旁路契约 sw-uiue-api-contract-<spec>.json：供 coding-plan 闸门读取（不改 scan_arch 生成的 registry）。"""
    return {
        "schema": "uiue-api-contract/v1",
        "spec_id": spec_id,
        "track": out["track"],
        "facts": facts_path,
        "facts_schema": out["schema"],
        "facts_tree_sha256": out["digest"]["tree_sha256"],
        "facts_digest_file": out["digest"]["digest_file"],
        "extracted_at": out["extracted_at"],
        "validation": {"status": out["validation"]["status"],
                       "error_count": len(out["validation"]["errors"]),
                       "warning_count": len(out["validation"]["warnings"])},
        "bindings": out["bindings"],
        "consumer_rules": [
            "落码/规划只能引用 bindings 中的 fact_ids；excluded 内的符号不得进入产品代码",
            "facts_tree_sha256 与源工程不一致 → 先重跑 arch-if 的 if-plan 步提取，禁止沿用旧事实",
            "validation.status != pass → UIUE 模块停止规划（Gate block）",
        ],
    }


def build_bindings(out):
    """按 arch 模块角色给出候选事实 ID（arch-if 规划 / IF-MOD 核对 / coding 落码的唯一候选集合）。
    规则：HMI-View = 公共 API（框架/导航/入口）+ 类型 + 页 ID 常量 + 页表 + 角色为 View 的 subject；
          HMI-Control = 公共 API（状态/控制）+ APP_MODULE 域注册 + 角色为 Control 的 subject；
          HMI-Model = 产品侧由业务喂入的 subject（data contract）。
    不进绑定：模拟器专用（simulator-only）、XML 回调（UI 内部接线）、生成件组件工厂（internal）。"""
    pub = [a for a in out["api"] if a["visibility"] == "public"]
    return {
        "HMI-View": {
            "arch_module": "HMI-View",
            "fact_ids": sorted([a["id"] for a in pub if a["role"] == "HMI-View"]
                               + [t["id"] for t in out["types"] if t["role"] == "HMI-View"]
                               + [m["id"] for m in out["macros"] if m["kind"] == "const"]
                               + [p["id"] for p in out["pages"]]
                               + [s["id"] for s in out["subjects"] if s["role"] == "HMI-View"]),
        },
        "HMI-Control": {
            "arch_module": "HMI-Control",
            "fact_ids": sorted([a["id"] for a in pub if a["role"] == "HMI-Control"]
                               + [m["id"] for m in out["modules"]]
                               + [s["id"] for s in out["subjects"] if s["role"] == "HMI-Control"]),
        },
        "HMI-Model": {
            "arch_module": "HMI-Model",
            "fact_ids": sorted([s["id"] for s in out["subjects"] if s["direction"] == "business-in"]
                               + [a["id"] for a in pub if a["role"] == "HMI-Model"]
                               + [t["id"] for t in out["types"] if t["role"] == "HMI-Model"]),
        },
        "excluded": {
            "simulator_only": sorted(a["id"] for a in out["api"] if a["visibility"] == "simulator-only"),
            "xml_callbacks_internal": sorted(c["id"] for c in out["callbacks"]),
            "internal_generated": sorted("UIF-GEN-%s" % i["symbol"] for i in out["internal_generated_symbols"]),
        },
    }


def apply_overlay(out, overlay):
    """套用人工绑定覆盖（UP-E03）：overlay 由人工维护，本脚本只读、不写。
    moves 的 fact_id 必须仍在 from 绑定内；否则返回 uiue_overlay_stale（覆盖已过期，需人工复核，fail-closed）。
    返回 error 列表，由调用方并入 validation.errors。"""
    errors = []
    for mv in overlay.get("moves", []):
        src = out["bindings"].get(mv.get("from"))
        dst = out["bindings"].get(mv.get("to"))
        if src is None or dst is None:
            errors.append({"code": "uiue_overlay_binding_unknown", "from": mv.get("from"), "to": mv.get("to")})
            continue
        for fid in mv.get("fact_ids", []):
            if fid not in src["fact_ids"]:
                errors.append({"code": "uiue_overlay_stale", "fact_id": fid, "from": mv.get("from")})
                continue
            src["fact_ids"].remove(fid)
            dst["fact_ids"] = sorted(set(dst["fact_ids"]) | {fid})
    if overlay.get("srs_alignment") is not None:
        out["srs_alignment"] = overlay["srs_alignment"]
    return errors


def finalize(out, errors, warnings, digest):
    out["validation"] = {
        "status": "fail" if errors else "pass",
        "errors": errors,
        "warnings": warnings,
        "counts": {"api": len(out["api"]), "public_api": sum(1 for a in out["api"] if a["visibility"] == "public"),
                   "simulator_only_api": sum(1 for a in out["api"] if a["visibility"] == "simulator-only"),
                   "types": len(out["types"]), "macros": len(out["macros"]), "pages": len(out["pages"]),
                   "subjects": len(out["subjects"]), "callbacks": len(out["callbacks"]),
                   "modules": len(out["modules"])},
    }
    out["digest"] = {"tree_sha256": digest["tree_sha256"], "file_count": digest["file_count"],
                     "digest_file": "uiue-api-digest.json"}
    return out


# ---------------------------------------------------------------- 渲染 MD（审查视图）

def render_md(out):
    v = out["validation"]
    c = v["counts"]
    L = []
    L.append("# UIUE 接口事实包（%s · %s）" % (out["source"]["label"] or "UIUE 工程", out["track"]))
    L.append("")
    L.append("> 机械生成，禁止手工编辑。提取器 `uiue_api_extract.py`；源摘要 tree_sha256=`%s`（%d 文件）。"
             % (out["digest"]["tree_sha256"][:16] + "…", out["digest"]["file_count"]))
    L.append("> 生成时间：%s · spec_id：%s · 校验：**%s**（error %d / warning %d）"
             % (out["extracted_at"], out["spec_id"], v["status"], len(v["errors"]), len(v["warnings"])))
    L.append("")
    L.append("## 一、摘要")
    L.append("")
    L.append("| 项 | 数量 | 说明 |")
    L.append("|---|---|---|")
    L.append("| 公共 API（public） | %d | 产品侧可调用的头文件函数（`src/app_ctrl.h` / `nav_ctrl.h` / `status_ctrl.h` / `app_pages.h` / `ui.h`） |"
             % c["public_api"])
    L.append("| 模拟器专用 API | %d | 测试钩子 / 模拟器按键，**不进产品接口** |" % c["simulator_only_api"])
    L.append("| 类型 / 宏 / 数据 | %d / %d / %d | typedef·struct / #define 常量与函数式宏 / extern 数据 |"
             % (c["types"], c["macros"], len(out["data"])))
    L.append("| 页表行 | %d | 其中弹窗行 %d（dlg≠0） |" % (c["pages"], out["coverage"]["dialog_rows"]))
    L.append("| subject | %d | 数据契约（读写者见第四节） |" % c["subjects"])
    L.append("| XML 回调 | %d | 须全部有非 static 定义，见第五节 |" % c["callbacks"])
    L.append("| APP_MODULE 注册 | %d | 域控制器（HMI-Control 单元） |" % c["modules"])
    L.append("")
    L.append("## 二、公共 API（HMI 角色映射）")
    L.append("")
    L.append("| 稳定 ID | 符号 | 签名 | 头文件:行 | 定义位置 | 可见性 | 角色 | 说明 |")
    L.append("|---|---|---|---|---|---|---|---|")
    for a in out["api"]:
        L.append("| `%s` | `%s` | `%s` | %s:%d | %s | %s | %s | %s |" % (
            a["id"], a["symbol"], a["signature"].replace("|", "\\|"), a["header"], a["line"],
            "%s:%s" % (a.get("defined_in", "未定义"), a.get("defined_line", "")), a["visibility"], a["role"],
            short(a.get("doc"))))
    L.append("")
    L.append("## 三、类型 / 页 ID / 页表")
    L.append("")
    L.append("### 类型")
    L.append("")
    for t in out["types"]:
        L.append("- `%s`（%s，%s:%d，%s）%s" % (t["id"], t["kind"], t["header"], t["line"], t["role"], short(t.get("doc", ""))))
    L.append("")
    L.append("### 页 ID 宏（PG_* nav 值 / DLG_* dlg 值）")
    L.append("")
    ids = [m for m in out["macros"] if m["kind"] == "const"]
    L.append(", ".join("`%s`=%s" % (m["symbol"], m["value"]) for m in ids))
    L.append("")
    L.append("### 页表（pages）")
    L.append("")
    L.append("| 稳定 ID | 设计帧 | nav | dlg | 页 ID 宏 | 标题 | 框架态(标题/dock/背景) | walk |")
    L.append("|---|---|---|---|---|---|---|---|")
    for p in out["pages"]:
        L.append("| `%s` | %s | %d | %d | %s | %s | %d/%d/%d | %d |" % (
            p["id"], p["name"], p["nav"], p["dlg"], p["page_id"] or p["dialog_id"] or "—",
            p["title"] or "—", p["title_show"], p["dock_show"], p["bg_kind"], p["walk"]))
    L.append("")
    L.append("## 四、subject 契约（读写者）")
    L.append("")
    L.append("| 稳定 ID | subject | 类型 | 默认 | 方向 | 角色 | C 写入者 | XML 写入者 | 读取者（C/XML 计数） | 产品侧来源 |")
    L.append("|---|---|---|---|---|---|---|---|---|---|")
    for s in out["subjects"]:
        wc = ", ".join(s["writers"]["c"] + ["%s（间接）" % f for f in s["writers"]["c_indirect"]]) or "—"
        L.append("| `UIF-SUB-%s` | `%s` | %s | %s | %s | %s | %s | %d | %d+%d / %d | %s |" % (
            s["name"], s["name"], s["type"], s["default"] or "—", s["direction"], s["role"], wc,
            len(s["writers"]["xml"]), len(s["readers"]["c"]), len(s["readers"]["c_indirect"]),
            len(s["readers"]["xml"]), s["product_source"]))
    L.append("")
    L.append("## 五、XML 回调（链接期正确性）")
    L.append("")
    L.append("| 稳定 ID | 回调 | 定义位置 | static | XML 引用数 | 生成 C 引用 | 角色 |")
    L.append("|---|---|---|---|---|---|---|")
    for cb in out["callbacks"]:
        L.append("| `UIF-CB-%s` | `%s` | %s | %s | %d | %d | %s |" % (
            cb["symbol"], cb["symbol"], "%s:%s" % (cb.get("defined_in"), cb.get("defined_line", "")) if cb.get("defined_in")
            else "**未定义**", cb.get("static", "—"), len(cb["xml_refs"]), len(cb["gen_c_refs"]), cb.get("role", "—")))
    L.append("")
    L.append("## 六、域控制器注册（APP_MODULE）与路由")
    L.append("")
    L.append("| 稳定 ID | 域 | init | key（模拟器） | 源文件:行 | nav 注册 |")
    L.append("|---|---|---|---|---|---|")
    for m in out["modules"]:
        navs = "; ".join("%s(%s)" % (n["fn"], n["args"]) for n in m["nav_registrations"]) or "—"
        L.append("| `UIF-MOD-%s` | %s | `%s` | %s | %s:%d | %s |" % (
            m["domain"], m["domain"], m["init"], ("`%s`（simulator-only）" % m["key"]) if m["key"] else "—",
            m["source"], m["line"], navs.replace("|", "\\|")))
    L.append("")
    L.append("## 七、覆盖度与完成证据")
    L.append("")
    cv = out["coverage"]
    L.append("- ue_checklist 分组 %d：%s" % (len(cv["ue_checklist_groups"]), ", ".join(cv["ue_checklist_groups"])))
    L.append("- ue_done（完成证据）分组 %d：%s" % (len(cv["ue_done_groups"]), ", ".join(cv["ue_done_groups"])))
    L.append("- **缺 ue_done 证据的分组 %d**：%s（完成度以 ue_checklist 逐行复核为准，未复核的域不得据此判定 done）"
             % (len(cv["ue_done_missing_groups"]), ", ".join(cv["ue_done_missing_groups"]) or "无"))
    L.append("- 生成件组件头（*_gen.h，内部，不进 IF）：%d" % cv["generated_component_headers"])
    L.append("")
    L.append("## 八、arch 角色绑定（规划 / IF-MOD / 落码的候选集合）")
    L.append("")
    L.append("| 绑定 | arch 模块 | 候选事实数 | 说明 |")
    L.append("|---|---|---|---|")
    notes = {
        "HMI-View": "公共 API（nav/app/ui 入口）+ 类型 + 页 ID 常量 + 页表 + View 角色 subject",
        "HMI-Control": "公共 API（status）+ APP_MODULE 域注册 + Control 角色 subject",
        "HMI-Model": "产品侧由业务喂入的 subject（数据契约，无 UI 树内写入者）",
    }
    for role in ("HMI-View", "HMI-Control", "HMI-Model"):
        b = out["bindings"][role]
        L.append("| %s | %s | %d | %s |" % (role, b["arch_module"], len(b["fact_ids"]), notes[role]))
    ex = out["bindings"]["excluded"]
    L.append("")
    L.append("不进绑定：模拟器专用 %d（%s）；XML 回调 %d（UI 内部接线）；生成件组件工厂 %d（internal）。"
             % (len(ex["simulator_only"]), ", ".join(x.replace("UIF-API-", "") for x in ex["simulator_only"]),
                len(ex["xml_callbacks_internal"]), len(ex["internal_generated"])))
    L.append("")
    L.append("## 九、校验")
    L.append("")
    if not v["errors"] and not v["warnings"]:
        L.append("- 无 error、无 warning")
    for e in v["errors"]:
        L.append("- ❌ `%s` %s" % (e["code"], json.dumps({k: x for k, x in e.items() if k != "code"}, ensure_ascii=False)))
    for w in v["warnings"][:60]:
        L.append("- ⚠ `%s` %s" % (w["code"], json.dumps({k: x for k, x in w.items() if k != "code"}, ensure_ascii=False)))
    if len(v["warnings"]) > 60:
        L.append("- …（其余 %d 条 warning 见 JSON）" % (len(v["warnings"]) - 60))
    L.append("")
    return "\n".join(L)


# ---------------------------------------------------------------- 入口

def load_config(path):
    with open(path, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    if cfg.get("schema") != CONFIG_SCHEMA:
        raise SystemExit("config schema mismatch: %s" % cfg.get("schema"))
    # 配置位于 <workspace>/project/config/，触发表与 SRS 路径相对工作区根解析
    cfg["_workspace"] = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(path))))
    return cfg


def check_drift(cfg, facts_path):
    with open(facts_path, "r", encoding="utf-8") as fh:
        facts = json.load(fh)
    root = cfg["lvgl_project_root"]
    digest_path = os.path.join(os.path.dirname(os.path.abspath(facts_path)), facts["digest"]["digest_file"])
    recorded = None
    if os.path.isfile(digest_path):
        with open(digest_path, "r", encoding="utf-8") as fh:
            recorded = json.load(fh)["files"]
    now = build_digest(cfg, root)
    result = {"recorded_tree_sha256": facts["digest"]["tree_sha256"], "current_tree_sha256": now["tree_sha256"]}
    if facts["digest"]["tree_sha256"] == now["tree_sha256"]:
        result.update(drift=False)
        print(json.dumps(result, ensure_ascii=False, indent=2))
        return 0
    if recorded is not None:
        result["added"] = sorted(set(now["files"]) - set(recorded))
        result["removed"] = sorted(set(recorded) - set(now["files"]))
        result["changed"] = sorted(k for k in set(now["files"]) & set(recorded) if now["files"][k] != recorded[k])
    result.update(drift=True)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 3


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", required=True)
    ap.add_argument("--spec", default="")
    ap.add_argument("--out")
    ap.add_argument("--digest")
    ap.add_argument("--md")
    ap.add_argument("--check", help="漂移检测：对比 facts 记录的源摘要与当前源工程")
    ap.add_argument("--check-plan", help="校验 sw-if-plan.json 中 UIUE 来源决议（需配合 --facts）")
    ap.add_argument("--facts", help="--check-plan 使用的事实包路径")
    ap.add_argument("--contract-out", help="同时写旁路契约 sw-uiue-api-contract-<spec>.json")
    ap.add_argument("--overlay", help="人工绑定覆盖文件（默认 %s；只读）" % DEFAULT_OVERLAY)
    args = ap.parse_args(argv)

    if args.check_plan:
        if not args.facts:
            print("--check-plan 需要 --facts", file=sys.stderr)
            return 2
        with open(args.facts, "r", encoding="utf-8") as fh:
            facts = json.load(fh)
        with open(args.check_plan, "r", encoding="utf-8") as fh:
            plan = json.load(fh)
        res = check_plan(facts, plan)
        print(json.dumps(res, ensure_ascii=False, indent=2))
        return 1 if res["status"] == "fail" else 0

    if not os.path.isfile(args.config):
        print("config missing: %s" % args.config, file=sys.stderr)
        return 2
    cfg = load_config(args.config)
    root = cfg.get("lvgl_project_root", "")
    if not os.path.isdir(root):
        print("UIUE 源工程缺失: %s" % root, file=sys.stderr)
        return 2

    if args.check:
        return check_drift(cfg, args.check)

    if not args.out:
        print("--out 必填（提取模式）", file=sys.stderr)
        return 2

    digest = build_digest(cfg, root)
    out, errors, warnings = extract(cfg, args.spec)
    assign_ids(out)
    out["bindings"] = build_bindings(out)
    overlay_path = args.overlay or DEFAULT_OVERLAY
    if os.path.isfile(overlay_path):
        with open(overlay_path, "r", encoding="utf-8") as fh:
            overlay = json.load(fh)
        errors.extend(apply_overlay(out, overlay))
        out["overlay"] = {"file": overlay_path, "moves": len(overlay.get("moves", []))}
    else:
        warnings.append({"code": "uiue_overlay_missing", "path": overlay_path})
    finalize(out, errors, warnings, digest)

    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    digest_path = args.digest or os.path.join(os.path.dirname(os.path.abspath(args.out)), "uiue-api-digest.json")
    with open(digest_path, "w", encoding="utf-8") as fh:
        json.dump(digest, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    if args.contract_out:
        os.makedirs(os.path.dirname(os.path.abspath(args.contract_out)), exist_ok=True)
        with open(args.contract_out, "w", encoding="utf-8") as fh:
            doc = contract_doc(out, args.out, args.spec)
            if out.get("srs_alignment") is not None:
                doc["srs_alignment"] = out["srs_alignment"]
            json.dump(doc, fh, ensure_ascii=False, indent=2)
            fh.write("\n")
    if args.md:
        os.makedirs(os.path.dirname(os.path.abspath(args.md)), exist_ok=True)
        with open(args.md, "w", encoding="utf-8") as fh:
            fh.write(render_md(out))

    summary = {"validation": out["validation"]["status"], "counts": out["validation"]["counts"],
               "errors": len(errors), "warnings": len(warnings), "out": args.out}
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
