#!/usr/bin/env python3
"""软件级隐性需求承载台账（implicit_coverage）——swe-arch 与 swe-coding-plan 共用（两包各 vendor 一份）。

机制：隐性软件需求文档（project/inputs/baselines/<track>-implicit-swr_srs.md）中每条 IMP-<TRACK>-SWR-* 必须
恰好有一个承载（carrier）：
  - 模块承载：carrier = MOD-NNN（须存在于映射模块目录）；或
  - 提案承载：carrier = PROPOSAL-*（须附理由，进入 unresolved 人工裁决，不得静默丢弃）。
承载台账：project/inputs/extracted/swe-arch/<track>/implicit-coverage.json（track 由文档文件名推断）。
swe-arch 负责分配承载（映射步 ⑩）并在冻结前硬校验；swe-coding-plan 按承载派发并机械核对 C-IMP 覆盖。

子命令：
  build      解析隐性文档，生成/刷新台账（保留既有承载；标题变化的已承载条目置 stale）
  catalog    输出映射模块目录（id/name/layer/duty），供承载分配 worker 使用
  excerpt    输出单条隐性需求原文块（供承载分配 worker 阅读）
  apply      合并承载决定 JSON（[{id,carrier,rationale}]）；任一条非法则整批不写
  validate   台账校验：与文档编号一致、承载合法、可选 --require-complete（冻结/交付门）、--arch-doc 落位核对
  render     渲染「隐性需求承载」章节（Markdown），供 docgen ⑦ 追加到架构文档
  pending    按域列出未分配 / stale 条目，分片（承载分配派发用）
  owned      输出某模块承载的 IMP 编号（coding-plan 派发用；台账未完整则 rc=1）
  check-plan 机械核对编码计划的 IMP 覆盖（C-IMP）：承载模块的计划须覆盖全部承载条目，且不得挂在非承载模块

退出码：0 通过；1 校验失败（错误已输出）；2 输入缺失 / 参数错误。
"""

import argparse
import glob
import json
import os
import re
import sys
from datetime import datetime

SCHEMA = "implicit-coverage/v1"
ID_RE = re.compile(r"IMP-(?:MCU|MPU)-SWR-(?:FUN|IF)-\d{4}")
ITEM_RE = re.compile(r"^#### (IMP-(?:MCU|MPU)-SWR-(?:FUN|IF)-\d{4})：(.+)$")
HDR_RE = re.compile(r"^## (4\.\d+) (.+?)（隐性 (\d+) 条）")
DOC_RE = re.compile(r"^(mcu|mpu)-implicit-swr_srs\.md$")
MOD_RE = re.compile(r"MOD-\d{3}")
START = "<!-- implicit-carrier:start -->"
END = "<!-- implicit-carrier:end -->"


def die(rc, msg):
    print(msg, file=sys.stderr)
    sys.exit(rc)


def track_of(doc):
    m = DOC_RE.match(os.path.basename(doc))
    if not m:
        die(2, "隐性文档文件名须为 <mcu|mpu>-implicit-swr_srs.md：%s" % doc)
    return m.group(1)


def resolve_ledger(args):
    if getattr(args, "ledger", None):
        return args.ledger
    track = getattr(args, "track", None) or (track_of(args.doc) if getattr(args, "doc", None) else None)
    if not track:
        die(2, "需要 --ledger、--track 或 --doc 之一")
    return "project/inputs/extracted/swe-arch/%s/implicit-coverage.json" % track


def parse_doc(doc):
    """返回 (items, declared, lines)；items 含 id/domain/title/source_line；declared 为各域声明条数。"""
    lines = open(doc, encoding="utf-8").read().splitlines()
    domain, declared, items = None, {}, []
    for i, line in enumerate(lines, 1):
        h = HDR_RE.match(line)
        if h:
            domain = "%s %s" % (h.group(1), h.group(2))
            declared[domain] = int(h.group(3))
            continue
        m = ITEM_RE.match(line)
        if m and domain:
            items.append({"id": m.group(1), "domain": domain, "title": m.group(2).strip(), "source_line": i})
    return items, declared, lines


def load_json(path):
    if not os.path.isfile(path):
        return None
    return json.load(open(path, encoding="utf-8"))


def save_atomic(path, obj):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(obj, fh, ensure_ascii=False, indent=2)
        fh.write("\n")
    os.replace(tmp, path)


def load_catalog(mapping):
    d = load_json(mapping)
    if d is None:
        die(2, "映射文件不存在：%s" % mapping)
    cat = d.get("module_catalog", {})
    entries = cat.values() if isinstance(cat, dict) else cat
    out = {}
    for e in entries:
        if isinstance(e, dict) and e.get("id"):
            out[e["id"]] = e
    return out


def require_ledger(path):
    led = load_json(path)
    if led is None:
        die(2, "承载台账不存在：%s（先运行 build）" % path)
    return led


def cmd_build(args):
    items, declared, _ = parse_doc(args.doc)
    track = track_of(args.doc)
    ledger_path = resolve_ledger(args)
    mismatch = [{"domain": d, "declared": n, "parsed": sum(1 for x in items if x["domain"] == d)}
                for d, n in declared.items() if n != sum(1 for x in items if x["domain"] == d)]
    if mismatch:
        print(json.dumps({"status": "fail", "error": "声明条数与解析条数不一致", "mismatch": mismatch},
                         ensure_ascii=False, indent=2))
        return 1
    prev = load_json(ledger_path) or {}
    prev_items = {it["id"]: it for it in prev.get("items", [])}
    out_items = []
    for it in items:
        rec = {"id": it["id"], "domain": it["domain"], "title": it["title"], "source_line": it["source_line"],
               "carrier": None, "carrier_kind": None, "rationale": "", "status": "unassigned"}
        old = prev_items.get(it["id"])
        if old and old.get("carrier"):
            rec.update(carrier=old["carrier"], carrier_kind=old.get("carrier_kind"),
                       rationale=old.get("rationale", ""), status=old.get("status", "assigned"))
            if old.get("title") != it["title"]:
                rec["status"] = "stale"
        out_items.append(rec)
    ids_now = {it["id"] for it in items}
    removed = sorted(i for i in prev_items if i not in ids_now)
    by_domain = {}
    for it in items:
        by_domain.setdefault(it["domain"], 0)
        by_domain[it["domain"]] += 1
    ledger = {
        "schema": SCHEMA, "track": track, "source": args.doc,
        "generated_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
        "declared_total": sum(declared.values()), "parsed_total": len(items),
        "by_domain": {d: {"declared": declared.get(d, 0), "parsed": by_domain.get(d, 0)} for d in declared},
        "removed_ids": removed,
        "note": "carrier 由映射步 ⑩ 分配（apply）；stale = 标题已变，承载须复核；proposal = 人工裁决项。",
        "items": out_items,
    }
    save_atomic(ledger_path, ledger)
    counts = count_status(out_items)
    print(json.dumps({"status": "pass", "ledger": ledger_path, "total": len(out_items), **counts,
                      "removed_ids": removed}, ensure_ascii=False, indent=2))
    return 0


def count_status(items):
    c = {"assigned": 0, "proposal": 0, "unassigned": 0, "stale": 0}
    for it in items:
        if it.get("status") == "stale":
            c["stale"] += 1
        elif it.get("carrier") is None:
            c["unassigned"] += 1
        elif it.get("carrier_kind") == "proposal":
            c["proposal"] += 1
        else:
            c["assigned"] += 1
    return c


def cmd_catalog(args):
    cat = load_catalog(args.mapping)
    out = [{"id": k, "name": v.get("name", ""), "layer": v.get("layer", ""), "duty": v.get("duty", "")}
           for k, v in sorted(cat.items())]
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_excerpt(args):
    _, _, lines = parse_doc(args.doc)
    start = None
    for i, line in enumerate(lines):
        if line.startswith("#### " + args.id + "："):
            start = i
            break
    if start is None:
        die(1, "文档中找不到 %s" % args.id)
    block = [lines[start]]
    for line in lines[start + 1:]:
        if line.startswith("#### ") or line.startswith("## ") or line.startswith("# "):
            break
        block.append(line)
    print("\n".join(block).rstrip())
    return 0


def cmd_apply(args):
    led = require_ledger(resolve_ledger(args))
    decisions = json.load(open(args.decisions, encoding="utf-8"))
    if not isinstance(decisions, list):
        die(2, "决定文件须为 JSON 数组：[{id, carrier, rationale}]")
    cat = load_catalog(args.mapping) if args.mapping else None
    by_id = {it["id"]: it for it in led["items"]}
    errors, seen = [], {}
    for d in decisions:
        iid = d.get("id", "")
        carrier = (d.get("carrier") or "").strip()
        rationale = (d.get("rationale") or "").strip()
        seen[iid] = seen.get(iid, 0) + 1
        if iid not in by_id:
            errors.append({"id": iid, "error": "不在台账"})
            continue
        if not rationale:
            errors.append({"id": iid, "error": "缺少 rationale（承载依据）"})
        if MOD_RE.fullmatch(carrier):
            if cat is not None and carrier not in cat:
                errors.append({"id": iid, "error": "承载模块 %s 不在映射模块目录" % carrier})
        elif not carrier.startswith("PROPOSAL-"):
            errors.append({"id": iid, "error": "承载 %r 非法（须为 MOD-NNN 或 PROPOSAL-*）" % carrier})
    for iid, n in seen.items():
        if n > 1:
            errors.append({"id": iid, "error": "同一条目出现 %d 次决定" % n})
    if errors:
        print(json.dumps({"status": "fail", "errors": errors}, ensure_ascii=False, indent=2))
        return 1
    for d in decisions:
        rec = by_id[d["id"]]
        carrier = d["carrier"].strip()
        kind = "module" if MOD_RE.fullmatch(carrier) else "proposal"
        rec.update(carrier=carrier, carrier_kind=kind, rationale=d["rationale"].strip(),
                   status="assigned" if kind == "module" else "proposal")
    led["updated_at"] = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    save_atomic(resolve_ledger(args), led)
    print(json.dumps({"status": "pass", "applied": len(decisions), **count_status(led["items"])},
                     ensure_ascii=False, indent=2))
    return 0


def cmd_validate(args):
    errors, warnings = [], []
    path = resolve_ledger(args)
    led = require_ledger(path)
    items = led["items"]
    if args.doc:
        doc_items, _, _ = parse_doc(args.doc)
        doc_ids = {x["id"] for x in doc_items}
        led_ids = [it["id"] for it in items]
        if doc_ids != set(led_ids):
            errors.append({"error": "台账与文档编号不一致", "doc_only": sorted(doc_ids - set(led_ids))[:10],
                           "ledger_only": sorted(set(led_ids) - doc_ids)[:10]})
    cat = load_catalog(args.mapping) if args.mapping else None
    unassigned = [it["id"] for it in items if it.get("carrier") is None]
    stale = [it["id"] for it in items if it.get("status") == "stale"]
    for it in items:
        c = it.get("carrier")
        if c is None:
            continue
        if MOD_RE.fullmatch(c) and cat is not None and c not in cat:
            errors.append({"id": it["id"], "error": "承载模块 %s 不在映射模块目录" % c})
        if not MOD_RE.fullmatch(c) and not c.startswith("PROPOSAL-"):
            errors.append({"id": it["id"], "error": "承载 %r 非法" % c})
    if args.arch_doc:
        text = open(args.arch_doc, encoding="utf-8").read()
        for it in items:
            if it.get("carrier") and it["id"] not in text:
                errors.append({"id": it["id"], "error": "架构文档未落位（缺承载章节或编号）"})
    if unassigned or stale:
        msg = {"unassigned": len(unassigned), "stale": len(stale),
               "ids": (unassigned + stale)[:10]}
        (errors if args.require_complete else warnings).append(msg)
    status = "fail" if errors else "pass"
    print(json.dumps({"status": status, "ledger": path, "total": len(items), **count_status(items),
                      "errors": errors, "warnings": warnings}, ensure_ascii=False, indent=2))
    return 1 if errors else 0


def cmd_render(args):
    led = require_ledger(resolve_ledger(args))
    items = led["items"]
    cat = load_catalog(args.mapping) if args.mapping else {}
    out = ["## 隐性需求承载（软件级隐性需求 · 台账 implicit-coverage.json）", "",
           "> 每条隐性需求由映射步 ⑩ 分配承载模块（或登记提案）；本章由台账渲染，禁止手改。", ""]
    by_mod = {}
    proposals = []
    for it in items:
        if it.get("carrier") is None:
            continue
        if it.get("carrier_kind") == "proposal":
            proposals.append(it)
        else:
            by_mod.setdefault(it["carrier"], []).append(it)
    out += ["| 承载模块 | 模块名 | IMP 编号 | 名称 | 承载依据 |", "|---|---|---|---|---|"]
    for mod in sorted(by_mod):
        for it in by_mod[mod]:
            name = (cat.get(mod) or {}).get("name", "")
            out.append("| %s | %s | %s | %s | %s |" % (mod, name, it["id"], it["title"],
                                                     it.get("rationale", "").replace("|", "／")))
    out += ["", "### 提案承载（待人工裁决）", ""]
    if proposals:
        out += ["| 提案 | IMP 编号 | 名称 | 理由 |", "|---|---|---|---|"]
        for it in proposals:
            out.append("| %s | %s | %s | %s |" % (it["carrier"], it["id"], it["title"],
                                                 it.get("rationale", "").replace("|", "／")))
    else:
        out.append("无。")
    out.append("")
    text = "\n".join(out)
    if args.into:
        arch = args.into
        if not os.path.isfile(arch):
            die(2, "架构文档不存在：%s" % arch)
        block = "%s\n%s\n%s" % (START, text, END)
        doc = open(arch, encoding="utf-8").read()
        if START in doc and END in doc:
            head, rest = doc.split(START, 1)
            tail = rest.split(END, 1)[1]
            doc = head + block + tail
        else:
            doc = doc.rstrip("\n") + "\n\n" + block + "\n"
        save_text(arch, doc)
        print(json.dumps({"status": "pass", "into": arch, **count_status(items)}, ensure_ascii=False))
    elif args.out:
        save_text(args.out, text)
        print(json.dumps({"status": "pass", "out": args.out, **count_status(items)}, ensure_ascii=False))
    else:
        print(text)
    return 0


def save_text(path, text):
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(text)
    os.replace(tmp, path)


def cmd_pending(args):
    """按域列出未分配 / stale 的条目，每片不超过 --chunk 条（承载分配派发用）。"""
    led = require_ledger(resolve_ledger(args))
    groups = {}
    for it in led["items"]:
        if it.get("carrier") is None or it.get("status") == "stale":
            groups.setdefault(it["domain"], []).append(it["id"])
    out = []
    for dom, ids in groups.items():
        no = dom.split(" ", 1)[0]
        for k in range(0, len(ids), args.chunk):
            out.append({"domain": dom, "domain_no": no.replace(".", "_"),
                        "chunk": k // args.chunk + 1, "ids": ids[k:k + args.chunk]})
    print(json.dumps({"status": "pass", "pending": sum(len(g["ids"]) for g in out), "chunks": out},
                     ensure_ascii=False, indent=2))
    return 0


def cmd_owned(args):
    led = require_ledger(resolve_ledger(args))
    items = led["items"]
    unfinished = [it["id"] for it in items if it.get("carrier") is None or it.get("status") == "stale"]
    if unfinished:
        print(json.dumps({"status": "fail", "module": args.module,
                          "error": "台账未完整（未分配或 stale），不得派发", "ids": unfinished[:20]},
                         ensure_ascii=False, indent=2))
        return 1
    ids = [it["id"] for it in items if it.get("carrier") == args.module and it.get("carrier_kind") == "module"]
    print(json.dumps({"status": "pass", "module": args.module, "ids": ids}, ensure_ascii=False, indent=2))
    return 0


def read_frontmatter(path):
    try:
        import yaml
    except ImportError:
        die(2, "check-plan 需要 PyYAML")
    text = open(path, encoding="utf-8", errors="replace").read()
    if not text.startswith("---"):
        return None
    end = text.find("\n---", 3)
    if end < 0:
        return None
    return yaml.safe_load(text[3:end]) or {}


def cmd_check_plan(args):
    led = require_ledger(resolve_ledger(args))
    owned, carrier_of = {}, {}
    for it in led["items"]:
        if it.get("carrier") and it.get("carrier_kind") == "module":
            owned.setdefault(it["carrier"], set()).add(it["id"])
            carrier_of[it["id"]] = it["carrier"]
    errors, summary = [], {}
    plan_files = sorted(glob.glob(os.path.join(args.plan_dir, "coding-plan-mod-*.md")))
    planned_by_mod = {}
    for pf in plan_files:
        fm = read_frontmatter(pf)
        if not fm:
            errors.append({"file": pf, "error": "计划无 frontmatter"})
            continue
        mod = fm.get("module_id", "")
        planned = set()
        for task in fm.get("tasks") or []:
            for sid in task.get("swr_ids") or []:
                planned.update(ID_RE.findall(str(sid)))
        planned_by_mod[mod] = planned
    for mod in sorted(set(owned) | set(planned_by_mod)):
        own = owned.get(mod, set())
        pl = planned_by_mod.get(mod)
        if pl is None:
            errors.append({"module": mod, "error": "承载 %d 条隐性需求但无编码计划文件" % len(own)})
            continue
        missing = sorted(own - pl)
        if missing:
            errors.append({"module": mod, "error": "C-IMP 未覆盖（承载但未入任何 business_task.swr_ids）",
                           "ids": missing[:20]})
        misplaced = sorted(i for i in pl if i not in own)
        if misplaced:
            wrong = [{"id": i, "carrier": carrier_of.get(i)} for i in misplaced]
            errors.append({"module": mod, "error": "归属偏离（计划挂入非承载模块，或台账不存在）", "ids": wrong[:20]})
        summary[mod] = {"owned": len(own), "planned": len(pl)}
    status = "fail" if errors else "pass"
    print(json.dumps({"status": status, "plan_dir": args.plan_dir, "modules": summary,
                      "errors": errors}, ensure_ascii=False, indent=2))
    return 1 if errors else 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="软件级隐性需求承载台账")
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add_ledger(p):
        p.add_argument("--ledger", help="台账路径（默认 project/inputs/extracted/swe-arch/<track>/implicit-coverage.json）")
        p.add_argument("--track", choices=["mcu", "mpu"])
        if not any(a.dest == "doc" for a in p._actions):
            p.add_argument("--doc", help="隐性文档路径（用于推断轨与台账）")

    p = sub.add_parser("build"); p.add_argument("--doc", required=True); add_ledger(p)
    p = sub.add_parser("catalog"); p.add_argument("--mapping", required=True)
    p = sub.add_parser("excerpt"); p.add_argument("--doc", required=True); p.add_argument("--id", required=True)
    p = sub.add_parser("apply"); add_ledger(p); p.add_argument("--decisions", required=True)
    p.add_argument("--mapping", help="映射文件（校验承载模块存在于模块目录）")
    p = sub.add_parser("validate"); add_ledger(p)
    p.add_argument("--mapping"); p.add_argument("--arch-doc")
    p.add_argument("--require-complete", action="store_true", help="未分配 / stale 视为失败（冻结、交付门）")
    p = sub.add_parser("render"); add_ledger(p); p.add_argument("--mapping")
    p.add_argument("--out", help="仅输出章节到文件")
    p.add_argument("--into", help="写入架构文档：标记块已存在则替换，否则追加（幂等）")
    p = sub.add_parser("pending"); add_ledger(p); p.add_argument("--chunk", type=int, default=25)
    p = sub.add_parser("owned"); add_ledger(p); p.add_argument("--module", required=True)
    p = sub.add_parser("check-plan"); add_ledger(p); p.add_argument("--plan-dir", required=True)

    args = ap.parse_args(argv)
    handler = {"build": cmd_build, "catalog": cmd_catalog, "excerpt": cmd_excerpt, "apply": cmd_apply,
               "validate": cmd_validate, "render": cmd_render, "owned": cmd_owned,
               "pending": cmd_pending, "check-plan": cmd_check_plan}[args.cmd]
    return handler(args)


if __name__ == "__main__":
    sys.exit(main())
