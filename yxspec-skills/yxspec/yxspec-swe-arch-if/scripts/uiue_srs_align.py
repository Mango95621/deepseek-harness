#!/usr/bin/env python3
"""UIUE ↔ SRS 对齐（arch-if if-plan 步的机械核对，stdlib only）。

从正式 SW-SRS 与隐性 SW-SRS 中取界面相关的 FUN / IF 条目，按下列规则分类：
  - uf      ：触发源或功能描述中写有 TBD（SRS 自身待定）。列出，实现不得补定。
  - ui      ：触发源为 N/A，或标注 UI-LOCAL（纯界面导航 / 静态呈现，由 UIUE 页面承载，不判覆盖）。
  - internal：业务触发候选中，标题或触发源命中进程内机制标记（进程内消息、内部线程、OTA、产测、摄像头管线、解码、
              媒体引擎、GPIO、字体样式装配、周期定时等），且标题与触发源中**没有任何界面 / 用户 / HMI 端点**。排除出界面范围，
              排除依据逐条写入报告，并标注"功能描述提及 HMI"的条目供复核。
  - biz     ：业务触发（CAN / UART / BLE / HFP / 按键 / IPC 等，且有 HMI 端点或无内部标记）。必须被触发表
              uiue-trigger-map.json 的 srs 字段覆盖，否则 uncovered：界面行为无业务依据，不得规划接线。

输出：JSON（机读）与 Markdown（审查视图，即交接附件的来源）。
用法：python3 uiue_srs_align.py --config project/config/uiue-api-source.json --out <json> [--md <md>]
"""
import argparse
import json
import os
import re
import sys

SCHEMA = "uiue-srs-align/v2"
HEAD = re.compile(r"^#### (?:SW-SRS-\S*?-)?((?:IMP-MPU-)?SWR-(?:FUN|IF)-\d+)：(.+?)\s*$")
FIELD = re.compile(r"^- \*\*([^*]+)\*\*[:：]\s*(.*)$")
HMI_RE = re.compile(r"界面|页面|弹窗|状态栏|图标|画面|屏保|锁屏|熄屏|主页|菜单|影像界面|屏幕")

# 进程内机制标记：命中后若标题与触发源均无界面 / 用户 / HMI 端点，则排除出界面范围
INTERNAL_MARKS = [
    ("进程内消息/接口", r"进程内|进程间内部"),
    ("进程启动/退出", r"进程启动|进程首帧|进程退出|进程初始化"),
    ("内部线程/事件", r"线程|内部事件|内部状态|视图事件循环"),
    ("周期定时", r"周期|秒周期|定时器|500ms|MSG_SECOND"),
    ("OTA/升级包", r"OTA|升级包|A/B 分区|ota\.swu|IUpgradeOtaFilePath"),
    ("产测/工装", r"产测|生产测试|工装|产线"),
    ("摄像头管线", r"摄像头设备|采集|CamService|影像工作模式"),
    ("解码/码流", r"解码|PictrueDecode|H264|码流"),
    ("媒体引擎/数据源", r"MediaPlayer|IDataSrcURL|媒体数据源|媒体播放引擎|LogicCtrl/FileMedia"),
    ("蓝牙音乐/调谐内部", r"BtMusic|A2DP_|Tuner::|ITunerSwitchBand"),
    ("硬件/GPIO/sysfs", r"GPIO|sysfs|/sys/"),
    ("字体/样式/装配", r"字体|样式|装配|视图层页面工厂"),
    ("电源/车辆信号内部", r"VehicleMsg::|IPowerInfoStatus|背光门控|IG/|IgStatus"),
    ("挂载检测", r"挂载|mCheck"),
]
# 界面 / 用户 / HMI 端点（窄口径）：标题或触发源命中即视为界面相关，不排除。
# 刻意不含"显示""操作""用户"等泛词——它们也出现在进程内条目里（如"产线操作员""显示尺寸归一化"），会造成误保留。
HMI_END = re.compile(r"HMI|界面|页面|触摸|触屏|丝印|方控|弹窗|菜单|屏幕|回显|上屏|点击|点按|通知中心|状态栏|主页|图片浏览|互联页|用户在|用户操作|按键")

DOMAINS = [
    ("空调", r"空调|AC|制冷|暖风|风量|温度|吹风|除霜|内循环|驻车空调|负离子"),
    ("灯光/车辆设置", r"灯光|大灯|车窗|门锁|雨刮|牵引|后桥|缓速器|HSA|车辆设置|车辆配置|配置字"),
    ("收音机", r"收音|调频|电台|波段|搜台|预置|FM|AM"),
    ("媒体", r"音乐|媒体|歌曲|播放|列表|曲目|图片|视频|USB|U盘|蓝牙音乐"),
    ("蓝牙电话", r"蓝牙|电话|通话|来电|通讯录|通话记录|拨号|HFP|PBAP"),
    ("互联/投屏/影像", r"互联|投屏|倒车|全景|AVM|环视|影像|摄像|驾驶辅助|AEBS|视频监控|360"),
    ("设置/状态/入口", r"设置|亮度|音量|时间|日期|故障|VIN|胎压|主页|入口|返回|页面|界面|状态栏|工程模式|虚拟开关|按键|熄屏|锁屏|屏保"),
]


def read(path):
    with open(path, "r", encoding="utf-8") as fh:
        return fh.read()


def parse_srs(path, source):
    """返回 [{id, title, trigger, func, text, source}]；text 为功能描述 / 约束 / 异常 / 处理规则的合并。"""
    items, cur = [], None
    for line in read(path).split("\n"):
        if line.startswith("#### "):
            if cur:
                items.append(cur)
            m = HEAD.match(line)
            cur = {"id": m.group(1), "title": m.group(2).strip(), "trigger": "", "func": "", "text": "", "source": source} if m else None
            continue
        if line.startswith("## ") and cur:
            items.append(cur)
            cur = None
            continue
        if cur is None:
            continue
        f = FIELD.match(line)
        if not f:
            continue
        key, val = f.group(1), f.group(2).strip()
        if key == "触发源":
            cur["trigger"] = val
        elif key == "功能描述":
            cur["func"] = val
        if any(k in key for k in ("功能描述", "约束条件", "异常处理", "处理规则")):
            cur["text"] += " " + val
    if cur:
        items.append(cur)
    return items


def internal_mark(it):
    """命中的进程内标记名；以下任一情形返回 None（不排除）：
    ① 标题或触发源含界面 / 用户 / HMI 端点（HMI_END）；② 功能描述明确写 HMI 参与（SRS 原文即承认界面端点）。"""
    scope = it["title"] + " " + it["trigger"]
    if re.search(r"产测|生产测试|工装|产线", scope):   # 产线测试模式不属于产品用户界面，无论有无按键端点一律排除
        return "产线测试（范围外）"
    if HMI_END.search(scope) or re.search(r"HMI", it["func"]):
        return None
    for name, pat in INTERNAL_MARKS:
        if re.search(pat, scope):
            return name
    return None


def classify(it, covered_ids):
    if re.search(r"TBD", it["func"]) or re.search(r"TBD", it["trigger"]):
        return "uf"
    if "UI-LOCAL" in it["text"] or "UI-LOCAL" in it["trigger"]:
        return "ui"
    if not it["trigger"] or it["trigger"].strip() in ("N/A", "n/a", "无"):
        return "ui"
    # 触发表已人工确认覆盖的条目是人工判定的界面相关项，不再自动排除
    if it["id"] not in covered_ids and internal_mark(it):
        return "internal"
    return "biz"


def hmi_related(it):
    return bool(HMI_RE.search(it["title"]) or HMI_RE.search(it["func"]))


def domain_of(title):
    for name, pat in DOMAINS:
        if re.search(pat, title):
            return name
    return "其他"


DISPOSITION_SCHEMA = "uiue-srs-disposition/v1"
DISPOSITION_VALUES = ("bind", "uf", "out-of-scope", "defer")


def check_disposition(path, uncovered_ids):
    """校验处置文件并统计 biz 未覆盖条目的处置状态。
    文件不存在视为 0 条处置（全部待处置）。ok = 无不合法条目且无未处置条目。"""
    uncovered = set(uncovered_ids)
    st = {"path": path, "file_present": os.path.isfile(path), "uncovered": len(uncovered),
          "dispositioned": 0, "undispositioned": len(uncovered), "unknown_srs": [], "invalid": [], "ok": False}
    if not st["file_present"]:
        return st
    with open(path, "r", encoding="utf-8") as fh:
        d = json.load(fh)
    if d.get("schema") != DISPOSITION_SCHEMA:
        st["invalid"].append({"code": "schema_mismatch", "value": d.get("schema")})
    seen, bad = {}, set()
    for e in d.get("entries", []):
        sid = e.get("srs", "")
        if sid in seen:
            st["invalid"].append({"code": "duplicate", "srs": sid})
            bad.add(sid)
            continue
        seen[sid] = e
        problems = []
        if e.get("disposition") not in DISPOSITION_VALUES:
            problems.append("disposition_value")
        if not e.get("reason"):
            problems.append("reason_missing")
        if not e.get("decided_by") or not e.get("decided_at"):
            problems.append("decision_not_recorded")
        if e.get("disposition") == "bind" and not e.get("api"):
            problems.append("bind_without_api")
        if problems:
            st["invalid"].append({"code": ",".join(problems), "srs": sid})
            bad.add(sid)
    st["dispositioned"] = len({sid for sid in seen if sid in uncovered and sid not in bad})
    st["undispositioned"] = len(uncovered - set(seen))
    st["unknown_srs"] = sorted(set(seen) - uncovered)
    st["ok"] = not st["invalid"] and st["undispositioned"] == 0
    return st


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--config", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--md")
    ap.add_argument("--disposition", help="处置文件路径（默认 project/config/uiue-srs-disposition.json）")
    ap.add_argument("--gate", action="store_true", help="处置未完成或处置不合法时返回 rc=1（默认只报告，不阻断）")
    args = ap.parse_args(argv)
    with open(args.config, "r", encoding="utf-8") as fh:
        cfg = json.load(fh)
    ws = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(args.config))))
    srs = cfg.get("srs_sources", {})
    items = []
    for key in ("formal", "implicit"):
        p = os.path.join(ws, srs.get(key, ""))
        if not os.path.isfile(p):
            print("srs source missing: %s" % p, file=sys.stderr)
            return 2
        items += parse_srs(p, key)
    tmap_path = os.path.join(ws, cfg.get("trigger_map", ""))
    with open(tmap_path, "r", encoding="utf-8") as fh:
        covered = {}
        tmap = json.load(fh)
        # uiue-trigger-map/v1: entries[].api；uiue-signal-binding/v1（2026-10-19 起）：rows[]，名称取界面入口 / 桥接 API / 命令
        for e in tmap.get("entries", []) + tmap.get("rows", []):
            name = e.get("api") or e.get("ui_entry") or e.get("bridge_api") or e.get("command") or e.get("id")
            for sid in e.get("srs", []):
                covered.setdefault(sid, []).append(name)
    covered_ids = set(covered)

    rows = []
    counts = {"srs_items": len(items), "hmi_related": 0, "uf": 0, "ui": 0, "internal": 0,
              "biz": 0, "biz_covered": 0, "biz_uncovered": 0}
    for it in items:
        if not hmi_related(it):
            continue
        counts["hmi_related"] += 1
        cls = classify(it, covered_ids)
        counts[cls] += 1
        row = {"id": it["id"], "source": it["source"], "class": cls, "domain": domain_of(it["title"]),
               "title": it["title"], "trigger": it["trigger"][:160],
               "hmi_in_func": bool(re.search(r"HMI", it["func"])), "internal_mark": internal_mark(it) if cls == "internal" else None}
        if cls == "biz":
            row["covered_by"] = sorted(set(covered.get(it["id"], [])))
            counts["biz_covered" if row["covered_by"] else "biz_uncovered"] += 1
        rows.append(row)

    uncovered_ids = [r["id"] for r in rows if r["class"] == "biz" and not r["covered_by"]]
    disp_path = args.disposition or os.path.join(ws, "project/config/uiue-srs-disposition.json")
    disp = check_disposition(disp_path, uncovered_ids)
    result = {
        "schema": SCHEMA,
        "counts": counts,
        "rows": rows,
        "biz_uncovered": uncovered_ids,
        "disposition": disp,
        "note": ("biz_uncovered：界面相关业务触发、触发表无绑定，须逐条给出处置（bind / uf / out-of-scope / defer），未处置不得规划接线或新增接口。"
                 "internal：已按进程内机制排除，其中 hmi_in_func=true 的需人工复核。uf：SRS 自身待定，不得补定。ui：由 UIUE 页面承载，不判覆盖。"),
    }
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, indent=2)
        fh.write("\n")

    if args.md:
        L = ["# UIUE ↔ SRS 对齐（界面相关条目）", "",
             "> 机械生成（`uiue_srs_align.py`，分类器 v2）。biz 未覆盖须逐条处置；internal 为进程内机制排除，附排除依据；uf / ui 见下。", "",
             "| 项 | 数量 |", "|---|---|"]
        for k in ("srs_items", "hmi_related", "biz", "biz_covered", "biz_uncovered", "internal", "ui", "uf"):
            L.append("| %s | %d |" % (k, counts[k]))
        L += ["", "## 处置状态（%s）" % ("合法且已完成" if disp["ok"] else "未完成或不合法"), "",
              "| 项 | 数量 |", "|---|---|",
              "| biz 未覆盖 | %d |" % disp["uncovered"], "| 已处置 | %d |" % disp["dispositioned"],
              "| 未处置 | %d |" % disp["undispositioned"], "| 不合法条目 | %d |" % len(disp["invalid"]),
              "| 处置文件中指向非未覆盖项 | %d |" % len(disp["unknown_srs"])]
        unc = [r for r in rows if r["class"] == "biz" and not r["covered_by"]]
        L += ["", "## biz 未覆盖（须逐条处置）：%d 条" % len(unc), "", "| 领域 | SRS | 标题 | 触发源 |", "|---|---|---|---|"]
        for r in sorted(unc, key=lambda x: (x["domain"], x["id"])):
            L.append("| %s | %s | %s | %s |" % (r["domain"], r["id"], r["title"].replace("|", "/"), r["trigger"].replace("|", "/")))
        exc = [r for r in rows if r["class"] == "internal"]
        L += ["", "## internal 已排除（非界面范围）：%d 条" % len(exc), "",
              "| SRS | 标题 | 排除依据 |", "|---|---|---|"]
        for r in sorted(exc, key=lambda x: x["id"]):
            L.append("| %s | %s | %s |" % (r["id"], r["title"].replace("|", "/"), r["internal_mark"]))
        uf = [r for r in rows if r["class"] == "uf"]
        L += ["", "## uf（SRS 自身待定，不得补定）：%d 条" % len(uf), "", "| SRS | 标题 |", "|---|---|"]
        for r in sorted(uf, key=lambda x: x["id"]):
            L.append("| %s | %s |" % (r["id"], r["title"].replace("|", "/")))
        with open(args.md, "w", encoding="utf-8") as fh:
            fh.write("\n".join(L) + "\n")
    print(json.dumps(counts, ensure_ascii=False))
    print(json.dumps({"disposition_ok": disp["ok"], "dispositioned": disp["dispositioned"],
                      "undispositioned": disp["undispositioned"], "invalid": len(disp["invalid"])}, ensure_ascii=False))
    if args.gate and not disp["ok"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
