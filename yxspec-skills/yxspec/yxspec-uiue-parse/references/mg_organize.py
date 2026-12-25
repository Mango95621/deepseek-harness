#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
mg_organize.py — 按大屏组织（对齐 mastergo-提取-按大屏 结构）

用法:
  python mg_organize.py --src <parsed/uiue 屏目录> --out <parsed/01_原始客户输入/uiue>
        [--screen-frames <screen_frames.json>]

按屏名前缀分组到 15 大屏：
  00首页 / 01开机密码 / 02关机报警 / 03充电 / 06超速音乐 / 07来车预警 / 08一级菜单
  09行车信息 / 10导航 / 11音乐 / 12一级菜单-蓝牙通话 / 13设置 / 14来电弹窗 / 15档位 / 16升级
每组大屏目录含：单屏文件夹（屏.md + manifest.json + 效果图.png）+ README.md（总表）。
交互说明.md / 图标/ 在拉取产物实测后由后续步骤补充。
"""
import argparse, io, json, os, re, shutil, sys

BIGSCREEN_MAP = {
    "00": "00首页", "01": "01开机密码", "02": "02关机报警", "03": "03充电",
    "06": "06超速音乐", "07": "07来车预警", "08": "08一级菜单", "09": "09行车信息",
    "10": "10导航", "11": "11音乐", "12": "12一级菜单-蓝牙通话",
    "13": "13设置", "14": "14来电弹窗", "15": "15档位", "16": "16升级",
}

def prefix_of(name):
    m = re.match(r'^(\d{2})', str(name or "").strip())
    return m.group(1) if m else None

def safe_id(s):
    # 与 mg_pull.js safeId / mg_build.py safe_id 对齐（Windows 安全目录名）
    return re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", str(s or "")).strip() or "frame"

def load_name_map(screen_frames):
    """--screen-frames → {目录名候选: 屏名}。屏目录可能按 frameId、Windows 安全名或屏名命名，全部映射到屏名。"""
    m = {}
    if not screen_frames or not os.path.exists(screen_frames):
        return m
    sf = json.load(io.open(screen_frames, encoding="utf-8"))
    for f in (sf.get("frames") or []):
        fid, nm = str(f.get("id") or ""), str(f.get("name") or "")
        if fid and nm:
            m[fid] = nm
            m[safe_id(fid)] = nm
    return m

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--src", required=True, help="含各屏产物目录的父目录（每个屏一个子目录）")
    ap.add_argument("--out", required=True)
    ap.add_argument("--screen-frames", default=None)
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)

    # 收集屏目录（子目录含 屏.md 或 manifest.json）
    screen_dirs = []
    for d in os.listdir(args.src):
        full = os.path.join(args.src, d)
        if os.path.isdir(full) and (os.path.exists(os.path.join(full, "屏.md")) or os.path.exists(os.path.join(full, "manifest.json"))):
            screen_dirs.append(d)
    screen_dirs.sort()
    print(f"[mg_organize] 发现 {len(screen_dirs)} 屏")

    # id→屏名 映射（目录名可能为 frameId / Windows 安全名 / 屏名）
    name_map = load_name_map(args.screen_frames)

    grouped = {}   # 大屏 → {源目录: 屏名}
    ungrouped = []
    for name in screen_dirs:
        sname = name_map.get(name) or name
        p = prefix_of(sname)
        if p and p in BIGSCREEN_MAP:
            grouped.setdefault(BIGSCREEN_MAP[p], {})[name] = sname
        else:
            ungrouped.append(name)

    # 建大屏目录 + 复制单屏（目标文件夹用屏名命名，源目录名可自由）
    for bs, items in sorted(grouped.items()):
        bd = os.path.join(args.out, bs)
        os.makedirs(bd, exist_ok=True)
        for it, disp in sorted(items.items()):
            dst = os.path.join(bd, disp)
            if os.path.exists(dst):
                shutil.rmtree(dst, ignore_errors=True)
            shutil.copytree(os.path.join(args.src, it), dst)
        # README 大屏总表
        with io.open(os.path.join(bd, "README.md"), "w", encoding="utf-8") as f:
            f.write(f"# {bs}\n\n| 屏 | 状态 |\n| --- | --- |\n")
            for it, disp in sorted(items.items()):
                f.write(f"| {disp} | 已提取 |\n")

    if ungrouped:
        print(f"[mg_organize] 未分组 {len(ungrouped)} 屏: {ungrouped}")

    # 根 README
    fid_label = "未知"
    if args.screen_frames and os.path.exists(args.screen_frames):
        try:
            sf = json.load(io.open(args.screen_frames, encoding="utf-8"))
            fid_label = str(sf.get("file_id") or fid_label)
        except Exception:
            pass
    with io.open(os.path.join(args.out, "README.md"), "w", encoding="utf-8") as f:
        f.write("# uiue（MasterGo MCP 拉取）\n\n")
        f.write(f"来源：MasterGo 在线文件（fileId={fid_label}）经 MCP + PAT 拉取。\n\n")
        f.write("| 大屏 | 单屏数 |\n| --- | --- |\n")
        for bs, items in sorted(grouped.items()):
            f.write(f"| {bs} | {len(items)} |\n")
        f.write(f"\n合计 {sum(len(v) for v in grouped.values())} 屏 · {len(grouped)} 大屏\n")

    print(f"[mg_organize] {len(grouped)} 大屏 -> {args.out}")
    sys.exit(0)

if __name__ == "__main__":
    main()
