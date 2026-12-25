#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""config-inject-ue 策略（gen-config 步可选后续）— 把 UI/UE 双树 + 显示层链 + 音频清单注入 config。

移植自旧仓 swe-analysis pipeline.py 的 inject-ue 子命令（V2.13/V2.12/V40），按本包
stdlib-only 约定改造：config 读写经 swr_io.load_yaml_subset ↔ config_gen.render_config_yaml
round-trip（不引入 PyYAML）。

三条注入链（并存、各自幂等）：
  1. **A 方案（V2.13 UI+UE 双树）**：扫描 parsed_ui_ue/**/ue/**/*.md（UE 界面行为事实源）
     与 parsed_ui_ue/**/ui/**/*.md（UI 界面外观权威源），按屏域映射挂到界面相关域 docs。
     需求来源要求 UI+UE+协议 三链并列（规则 12e / 自检 C24 / 校验 V36）。
  2. **显示层链（V40）**：按 project/config/uiue-display.json 的 screen_map 把每界面的
     UI 事实源页 + 显示层接口手册 + UE 动态组件清单挂到对应域，框架域另挂 UE 切换
     总览/整体/局部 + 页面映射表 + 架构；文档名统一 `uiue/` 前缀消歧。
     清单单源 = uiue_display.py（与 swe-coding-plan / swe-coding-do 同源，禁止抄副本）。
  3. **B 方案（V2.12 音频）**：对音频相关域追加挂载 parsed/05_audio/audio-index.md，
     供声音报警类 SWR 引用 raw/05_audio/ 实际音频文件（以 raw 文件为权威）。

幂等：按 (域, parsed_path) 去重，重复执行不会重复追加；同一份文档可挂到多个域
（一屏服务多域是客观事实）；跨屏同名文件 name 自动加屏目录前缀。

容错（未接入项目兼容路径）：parsed_ui_ue / uiue-display.json / 屏域映射缺失时
各自降级跳过（告警不阻断）——V36 的域级豁免按 config.docs 是否含 parsed_ui_ue
路径判定，与本注入器的挂载口径一致。

输出协议：stdout JSON（UTF-8）；退出码 0 = 注入完成（含 0 注入）；2 = config 缺失/不可读。
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import re
import sys
from collections import Counter
from pathlib import Path

sys.stdout.reconfigure(encoding="utf-8")
sys.stderr.reconfigure(encoding="utf-8")

_SELF = Path(__file__).resolve().parent
_OPS = _SELF / "ops" if (_SELF / "ops").is_dir() else _SELF  # ops/ 缺席 → 回退同目录平铺 vendored
sys.path.insert(0, str(_OPS) if _OPS.is_dir() else str(Path(__file__).resolve().parent))

import swr_io  # noqa: E402  (vendored, sibling)


def _load(name: str):
    """按 __file__ 装载随包 op（ops/ cell 布局优先，回退 scripts/ 平铺布局）。"""
    base = _OPS if _OPS.is_dir() else Path(__file__).resolve().parent
    spec = importlib.util.spec_from_file_location(name, base / f"{name}.py")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def _display_module():
    """导入显示层接入清单单源模块（包内 vendored：scripts/uiue_display.py）。"""
    return _load("uiue_display")


def _screen_map_module():
    """导入屏域映射单源模块（包内 vendored：scripts/uiue_screen_map.py）。"""
    return _load("uiue_screen_map")


def main() -> int:
    ap = argparse.ArgumentParser(
        description="swe-analysis config-inject-ue（UI/UE 双树 + V40 显示层链 + B 方案音频注入 config）")
    ap.add_argument("--config", required=True, help="swe-swr-config.yaml 路径")
    ap.add_argument("--ue-root", default=None,
                    help="UI/UE 双树根目录（默认自动探测：project/inputs/parsed_ui_ue 优先，"
                         "回退 project/specs/parsed_ui_ue）")
    args = ap.parse_args()

    cfg = Path(args.config)
    if not cfg.exists():
        print(json.dumps({"ok": False, "error": f"config_missing: {cfg}"},
                         ensure_ascii=False, indent=2))
        return 2
    try:
        data = swr_io.load_yaml_subset(cfg)
    except (OSError, ValueError) as e:
        print(json.dumps({"ok": False, "error": f"config_load_failed: {e}"},
                         ensure_ascii=False, indent=2))
        return 2

    # 双树根探测：parsed_ui_ue 现位 project/inputs/（2026-10 重采版），旧 specs/ 路径仅回退兼容
    ue_root = (Path(args.ue_root) if args.ue_root else None) or next(
        (p for p in (Path("project/inputs/parsed_ui_ue"), Path("project/specs/parsed_ui_ue"))
         if p.is_dir()), Path("project/inputs/parsed_ui_ue"))
    screen_map_errors: list[str] = []
    try:
        screen_map, screen_map_src = _screen_map_module().load_domains()
    except ValueError as e:
        # V40 容错：映射文件缺失/非法不阻断——显式屏域映射是 parsed_ui_ue 链的配置，
        # 不该因它未配置而阻断显示层链（uiue-display.json）的规格注入。
        screen_map, screen_map_src = {}, None
        screen_map_errors.append(str(e))

    def _tree_files(tree: str):
        """按路径分量收集指定树（'ue'/'ui'）下的 .md 文件，动态无硬编码数量。

        ue 树 = 界面行为事实源（md）；ui 树 = 界面外观权威源（仅 md 文档，
        切图 png/jpg 等素材不挂载，Worker 需要时可按相对路径直链）。
        `-澄清.md` 为澄清状态文件（非事实源），不挂载进 brief，避免 docs 列表翻倍。
        """
        found = []
        if not ue_root.exists():
            return found
        for p in ue_root.rglob("*.md"):
            if p.stem.endswith("-澄清"):
                continue
            parts = p.relative_to(ue_root).parts[:-1]
            if tree in parts:
                found.append(p)
        return found

    def _screen_of(p, tree: str) -> str:
        parts = p.relative_to(ue_root).parts
        i = parts.index(tree)
        return parts[i + 1] if len(parts) > i + 2 else "(root)"

    def _frame_of(p, tree: str) -> str:
        """单屏键 `<屏目录>/<单屏名>`：ue 树 = ue/<目录>/<单屏>.md；
        ui 树 = ui/<目录>/<单屏>/<单屏>.md（取单屏子目录名，与 ue 文件名同名）。"""
        parts = p.relative_to(ue_root).parts
        i = parts.index(tree)
        if len(parts) <= i + 2:
            return "(root)"
        frame = parts[i + 2] if len(parts) > i + 3 else Path(parts[i + 2]).stem
        return f"{parts[i + 1]}/{frame}"

    # 屏域映射值两种写法（V2.20，匹配单源 uiue_screen_map.entry_hits）：`<屏目录>` 整目录；
    # `<目录 glob>/<单屏 glob>` 单屏粒度——避免整目录挂载把几百份文档塞进一个域。
    _entry_hits = _screen_map_module().entry_hits

    ue_added = ui_added = 0
    matched_screens: set = set()
    tree_screens: set = set()
    stale_map_keys: list[str] = []
    if ue_root.exists():
        files_by_frame: dict = {}
        for tree in ("ue", "ui"):
            for p in _tree_files(tree):
                files_by_frame.setdefault(_frame_of(p, tree), []).append((p, tree))
        # 树上实际存在的单屏（'(root)' 为 UE_*.md 只读索引层，不参与映射）
        tree_screens = set(files_by_frame) - {"(root)"}
        # 映射键必须是本 config 的功能域名；失配键（PRD 改版后的旧域名）显式告警
        dom_names = {d.get("name") for d in data.get("domains") or []}
        stale_map_keys = sorted(k for k in screen_map if k not in dom_names)
        # 先收集全部计划挂载项 → 统计跨屏同名（同名文件 name 加屏目录前缀消歧）
        planned = []  # (dom, path, tree)
        for dom in data.get("domains") or []:
            entries = screen_map.get(dom.get("name"), [])
            for frame in sorted(tree_screens):
                if any(_entry_hits(e, frame) for e in entries):
                    for p, tree in files_by_frame[frame]:
                        planned.append((dom, p, tree))
        matched_screens = {_frame_of(p, t) for _, p, t in planned}
        name_cnt = Counter(p.name for _, p, _ in planned)
        screen_name_cnt = Counter(f"{_screen_of(p, t)}/{p.name}" for _, p, t in planned)
        # V2.15：去重键为「(域, parsed_path)」——一屏服务多域是客观事实（首页既是
        # 「常显」的事实源，也是「指示灯」的事实源）；同域重复运行仍幂等，跨域可共享文档。
        existing_by_dom = {
            id(dom): {d.get("parsed_path") for d in (dom.get("docs") or [])}
            for dom in (data.get("domains") or [])
        }
        for dom, p, tree in planned:
            rel = p.relative_to(ue_root).as_posix()
            # repo 相对全路径（探测根：specs/parsed_ui_ue 优先，inputs 旧位仅显式实参时用）
            pp = f"{ue_root.as_posix()}/{rel}"
            dom_seen = existing_by_dom.setdefault(id(dom), set())
            if pp in dom_seen:
                continue
            screen = _screen_of(p, tree)
            if name_cnt[p.name] == 1:
                name = p.stem
            elif screen_name_cnt[f"{screen}/{p.name}"] == 1:
                name = f"{screen}/{p.stem}"          # 跨屏同名 → 屏目录前缀
            else:
                name = f"{tree}/{screen}/{p.stem}"   # 同屏 ue/ui 同名 → 树前缀消歧
            purpose = ("本域 UE 界面行为事实源：提取显示条件/用户操作/界面跳转/形态切换"
                       "为 SWR 可验证语句（V2.13 三源挂钩）" if tree == "ue" else
                       "本域 UI 界面外观权威源：界面布局/元素构成/切图对应（V2.13 三源挂钩）")
            dom.setdefault("docs", []).append({
                "name": name,
                "purpose": purpose,
                "parsed_path": pp,
                "raw_path": None,
                "critical": False,
            })
            dom_seen.add(pp)
            if tree == "ue":
                ue_added += 1
            else:
                ui_added += 1

    # V2.20 — PRD 界面需求注入：§9.5/§9.6 的 REQ-U-*（按 `（U-NN` 分节，无 §3.2.x 功能域归属，
    #   config-from-prd 不收）按屏域映射文件 prd_ui_sections 注入对应域 prd_ids——否则整章界面需求
    #   无 worker 承接、V19 正向覆盖也查不到。幂等：已在任一域 prd_ids 中的 ID 不重复追加。
    prd_ui_added = 0
    prd_ui_unmapped: list[str] = []
    try:
        ui_sections = json.loads(_screen_map_module().resolve_map_path().read_text(
            encoding="utf-8")).get("prd_ui_sections") or {}
    except (OSError, json.JSONDecodeError):
        ui_sections = {}
    if ui_sections:
        try:
            prd_text = swr_io.resolve_prd_path(data).read_text(encoding="utf-8")
        except (OSError, ValueError):
            prd_text = ""
        dom_by_name = {d.get("name"): d for d in data.get("domains") or []}
        have = {p for d in data.get("domains") or [] for p in (d.get("prd_ids") or [])}
        cur = None
        for line in prd_text.splitlines():
            hm = re.match(r"^#{1,4} .*?（(U-\d+)", line)
            if hm:
                cur = hm.group(1)
                continue
            if re.match(r"^#{1,2} ", line):
                cur = None
            rm = re.match(r"^\|\s*(REQ-U-\d+)\s*\|", line)
            if not (rm and cur):
                continue
            target = dom_by_name.get(ui_sections.get(cur))
            if target is None:
                if cur not in prd_ui_unmapped:
                    prd_ui_unmapped.append(cur)
                continue
            if rm.group(1) not in have:
                target.setdefault("prd_ids", []).append(rm.group(1))
                have.add(rm.group(1))
                prd_ui_added += 1

    # V40 — 显示层接入：UIUE 规格半注入。
    #   来源 project/config/uiue-display.json 的 screen_map（功能域名 → UIUE 界面名）。
    #   与 parsed_ui_ue 链并存且各自幂等：本链文档名统一加 `uiue/` 前缀消歧。
    display_added = 0
    display_unmapped: list[str] = []
    display_map_src = None
    display_framework_domain = None
    disp_mod = _display_module()
    try:
        disp = disp_mod.load(".")
    except disp_mod.DisplayManifestMissing:
        disp = None
    except disp_mod.DisplayManifestInvalid as e:
        # 清单存在但非法属上游漂移，必须可见，不得静默降级（与 gate 口径一致）。
        print(json.dumps({"ok": False, "error": f"uiue_display_invalid: {e}"},
                         ensure_ascii=False, indent=2))
        return 2
    if disp is not None:
        disp_screen_map = disp_mod.screen_map(disp)
        disp_specs = disp_mod.spec_docs(disp)
        display_map_src = disp.get("_path")
        dom_names = [d.get("name") for d in data.get("domains") or []]
        display_unmapped = sorted(set(disp_screen_map) - set(dom_names))
        existing_disp = {
            id(dom): {d.get("parsed_path") for d in (dom.get("docs") or [])}
            for dom in (data.get("domains") or [])
        }

        def _add_disp(dom, rel, purpose):
            nonlocal display_added
            if not rel or not Path(rel).exists():
                return
            seen = existing_disp.setdefault(id(dom), set())
            if rel in seen or any(d.get("parsed_path") == rel for d in dom.get("docs") or []):
                return
            dom.setdefault("docs", []).append({
                "name": f"uiue/{Path(rel).stem}",
                "purpose": purpose,
                "parsed_path": rel,
                "raw_path": None,
                "critical": False,
            })
            seen.add(rel)
            display_added += 1

        # 框架域：映射界面数最多者胜（同数取域名，保证跨次可复现）
        _ranked = [(len(v), k) for k, v in disp_screen_map.items() if v]
        if _ranked:
            display_framework_domain = max(_ranked)[1]

        for dom in data.get("domains") or []:
            dname = dom.get("name")
            ifaces = disp_screen_map.get(dname) or []
            if not ifaces:
                continue    # 空列表 = 纯协议域，不挂界面事实源
            for iface in ifaces:
                _add_disp(dom, f"{disp_specs.get('ui_pages_dir', '')}/{iface}.md",
                          "本域 UI 界面外观事实源（界面 {}）：控件 z 序/形式/位置/尺寸/"
                          "素材路径/动态标注/当前文本 —— UI 呈现链的权威切片（V40 显示层接入）".format(iface))
            _add_disp(dom, disp_specs.get("api_manual", ""),
                      "本域显示层对外接口清单：签名/语义/取值域/降级规则/依据条目/绑定控件/"
                      "自测指令 —— 接口需求与三源挂钩的接口侧依据；接口实现头为 "
                      f"{disp['display_layer'].get('api_header', '')}（V40）")
            _add_disp(dom, disp_specs.get("ue_dynamic_components", ""),
                      "本域 UE 动态组件清单：动态实现三机制（语义名直驱/别名映射/运行期注入）"
                      "+ 接口↔控件对照 —— 动态性列与活值槽的依据（V40）")
            if {"MAIN", "MENU"} & set(ifaces):
                _add_disp(dom, disp_specs.get("ue_spec_main_menu", ""),
                          "本域 UE 逻辑规格（主页与菜单）：逐页显示条件/按键/跳转/降级（V40）")
            if any(str(i).startswith("MENU") for i in ifaces):
                _add_disp(dom, disp_specs.get("ue_spec_settings", ""),
                          "本域 UE 逻辑规格（设置树）：设置项显示条件/配置字门控/行选中（V40）")
            if dname == display_framework_domain:
                _add_disp(dom, disp_specs.get("ue_overview", ""),
                          "UE 切换总览：整体切换/局部切换/叠层的定义与界面清单（V40）")
                _add_disp(dom, disp_specs.get("ue_page_switch", ""),
                          "UE 整体切换清单：跨界面跳转逐条 + 叠层唤出（V40）")
                _add_disp(dom, disp_specs.get("ue_state_switch", ""),
                          "UE 局部切换清单：同界面状态流转逐条 + 控件级 diff（V40）")
                _add_disp(dom, disp_specs.get("page_map", ""),
                          "页面映射表：帧 ↔ UIUE 界面/ue 文档 ↔ 老工程页名（含置信度）（V40）")
                _add_disp(dom, disp_specs.get("architecture", ""),
                          "UIUE 架构：分层/命名契约/接入点/铁律（V40）")

    # B 方案：音频资源清单注入（V2.12）——把 parsed/05_audio/audio-index.md 注入音频相关域 docs，
    # 供声音报警类 SWR 引用音频资源。以 raw/05_audio/ 实际文件为权威，清单提供序号/文件名/场景映射。
    # 音频清单注入的目标域名同随屏域映射外置（uiue-screen-map.json 的 audio_domains 键）。
    audio_map = _screen_map_module().load_audio_domains()
    audio_root = Path("project/inputs/parsed/05_audio")
    audio_added = 0
    for dom in data.get("domains") or []:
        name = dom.get("name")
        if name not in audio_map:
            continue
        existing = {d.get("name") for d in dom.get("docs") or []}
        for ai in audio_map[name]:
            if not (audio_root / ai).exists():
                continue
            if ai in existing:
                continue
            dom.setdefault("docs", []).append({
                "name": ai,
                "purpose": "本域音频资源清单：登记 raw/05_audio 音频（序号/文件名/场景映射），"
                           "供声音报警 SWR 引用音频资源（B 方案）",
                "parsed_path": f"project/inputs/parsed/05_audio/{ai}",
                "raw_path": None,
                "critical": False,
            })
            audio_added += 1

    if ue_added or ui_added or audio_added or display_added or prd_ui_added:
        config_gen = _load("config_gen")
        cfg.write_text(config_gen.render_config_yaml(data), encoding="utf-8")

    # V2.13.2 — 失配可见性：parsed_ui_ue 存在但 SCREEN_MAP 未命中任何域/屏目录时显式告警
    #（此前静默 0 挂载，下游只能在 V36 硬 fail 里反推根因）。
    interface_domains = sum(1 for d in data.get("domains") or []
                            if d.get("name") in screen_map)
    display_interface_domains = (
        sum(1 for d in data.get("domains") or []
            if disp_screen_map.get(d.get("name")))   # 空列表 = 纯协议域，不算界面域
        if disp is not None else 0)
    ue_warnings: list[str] = []
    screens_unmapped = sorted(tree_screens - matched_screens) if ue_root.exists() else []
    if ue_root.exists() and tree_screens:
        if interface_domains == 0:
            ue_warnings.append(
                "parsed_ui_ue 存在但 config.domains[].name 与屏域映射键全部失配"
                "——UI/UE 文档 0 挂载，界面显示类 FUN 将在 verify V36 硬 fail；"
                f"生效映射文件={screen_map_src}，其键须与 PRD §3.2.x 功能域名逐字一致。"
                "请改用项目覆盖 project/config/uiue-screen-map.json 后重跑本注入")
        elif screens_unmapped:
            ue_warnings.append(
                f"{len(screens_unmapped)} 个单屏未映射到任何域（映射值无对应，"
                f"可能是新增屏或域名漂移）: {screens_unmapped[:8]}")
        if stale_map_keys:
            ue_warnings.append(
                f"屏域映射有 {len(stale_map_keys)} 个键不是本 config 的功能域名（PRD 改版后的"
                f"旧域名？其屏不会挂载）: {stale_map_keys[:8]}；生效映射文件={screen_map_src}")
    out = {"ok": True, "uiue_present": ue_root.exists(),
           "ue_injected": ue_added, "ui_injected": ui_added,
           "audio_injected": audio_added,
           "screens_matched": len(matched_screens),
           "screens_in_tree": len(tree_screens),
           "screens_unmapped": screens_unmapped,
           "screen_map_stale_keys": stale_map_keys,
           "prd_ui_injected": prd_ui_added, "prd_ui_sections_unmapped": prd_ui_unmapped,
           "screen_map_source": str(screen_map_src) if screen_map_src else None,
           "interface_domains": interface_domains,
           "warnings": ue_warnings,
           "audio_domains": len(set(audio_map) & {d.get("name") for d in data.get("domains") or []}),
           "screen_map_error": screen_map_errors[:1],
           "display_injected": display_added,
           "display_map_source": display_map_src,
           "display_interface_domains": display_interface_domains,
           "display_framework_domain": display_framework_domain,
           "display_unmapped_domains": display_unmapped}
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
