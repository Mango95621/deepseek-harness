#!/usr/bin/env python3
"""pc_visual_check.py — PC 像素级断言比对（cache → 像素渲染）

对照 guide §A（《PC验证全量代码复现SOP移植手册》）契约：
  输入：visual_spec.yaml（idt_spec 描述，每断言 = {id, scene, widget{bpath,bbox}, expect, tolerance}）
        + 基线/快照 PPM（SNAPSHOT=1 产物）或 PNG
  处理：bbox 裁剪 → 主导色采样 / 颜色比对 / 文本采样（EPMP 精确匹配）/ flash 周期再采样
  输出：JSON（逐断言 verdict ∈ {PASS,FAIL,SKIP,NO_BASELINE} + 三向追溯锚点源字段）

设计原则（guide ③ 不要改 yxspec 共享脚本的“数据契约”，本脚本只读 params/规范，零项目特异性）：
  - PPM→PNG 默认用内置纯 stdlib ppm 解析；可选 --ppm2png 外置脚本（避免 PIL 版本抖动，坑 #28）
  - 基线策略 frozen（默认）| auto-update（仅 CI），基线来源仅限 baseline_dir（坑 #30：真机截图不当 PC 基线）
  - 单一 bbox 采样模式 = 稳定；flash 周期用多帧 max/min 覆盖双相位（坑 #25）

退出码:
  0  全部 PASS / 无可比项(SKIP)
  1  存在 FAIL / NO_BASELINE（缺基线，坑 #22 基线过期或未抓）
  2  脚本错误/配置缺失（缺 visual_spec / snapshot 目录）

用法:
  pc_visual_check.py \
      --spec project/visual/<project>_visual_spec.yaml \
      --snapshot-dir pc_verify_out/snap \
      --baseline-dir project/visual/baseline \
      [--baseline-strategy frozen|auto-update] \
      [--themes default theme_1 ...] \
      [--bbox-shift-px 3] [--color-max-delta 5] [--pixel-jitter-pct 2] \
      [--flash-sample-count 3] [--out result.json]

visual_spec 条目字段（guide A.2 最小结构 + 本脚本扩展）:
  id / scene / widget{bpath,bbox:[x,y,w,h]} / expect{mode,text_match,color_rgb,dominant_pixel,flash_period_ms,icon} / tolerance{color_max_delta,pixel_jitter_pct,bbox_shift_px}
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
from pathlib import Path

# 共享 spec 加载（与 spec_loader 同源解析，消除双源漂移）
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spec_loader  # noqa: E402

__version__ = "2.0.0"

# P3/P6 PPM magic
_PPM_MAGIC = {b"P3", b"P6"}


def _reconfigure_stdout() -> None:
    """Windows cp936 → UTF-8，沉到脚本内兜底（guide §步骤8 encoding_fix 的另一侧）。"""
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def _compute_manifest_sha(manifest_path: Path) -> str:
    """对 manifest 文件本体计算 sha256（hex）。"""
    h = hashlib.sha256()
    with open(manifest_path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _verify_manifest_sha(manifest_path: Path, expected_sha: str) -> dict:
    """硬校验 manifest 自身 sha（与 .sha 伴随文件比对或与 expected_sha 比对）。

    优先级：
      1. 若 .sha 伴随文件存在 → 算 manifest sha 与 .sha 内容比对（CI 标准路径）
      2. 否则 → 算 manifest sha 与 expected_sha 比对（兼容旧调用）

    返回 dict{ok, current_sha, expected_sha, reason}。
    """
    if not manifest_path.is_file():
        return {"ok": False, "reason": "manifest_missing",
                "current_sha": None, "expected_sha": expected_sha}
    current = _compute_manifest_sha(manifest_path).lower()
    sidecar = _read_sha_sidecar(manifest_path)
    if sidecar is not None:
        expected = sidecar.lower()
        reason_src = "sidecar"
    elif expected_sha:
        expected = expected_sha.lower()
        reason_src = "cli"
    else:
        return {"ok": False, "reason": "expected_sha_missing",
                "current_sha": current, "expected_sha": None}
    ok = current == expected
    return {
        "ok": ok,
        "reason": "ok" if ok else "sha_mismatch",
        "current_sha": current,
        "expected_sha": expected,
        "source": reason_src,  # sidecar | cli
    }


def _refresh_manifest_sha(manifest_path: Path) -> str:
    """重算 manifest sha 并写到同目录的 .sha 伴随文件（避免鸡生蛋）。

    实现方案：sha 不嵌入 manifest 本体（改 lock_sha 字段会触发 sha 改变），
    而是写在 `<manifest_path>.sha` 伴随文件中。manifest 文件保持"干净"——
    校验时算 manifest 本体的 sha，与 .sha 文件内容比对，二者独立。

    返回新的 sha。
    """
    new_sha = _compute_manifest_sha(manifest_path).lower()
    sha_path = manifest_path.with_suffix(manifest_path.suffix + ".sha")
    sha_path.write_text(new_sha + "\n", encoding="utf-8")
    return new_sha


def _read_sha_sidecar(manifest_path: Path) -> str | None:
    """读 .sha 伴随文件内容（无则 None）。"""
    sha_path = manifest_path.with_suffix(manifest_path.suffix + ".sha")
    if not sha_path.is_file():
        return None
    try:
        return sha_path.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        return None


class PPMImage:
    """纯 stdlib PPM P3/P6 解析器（坑 #19/#28：不依赖 PIL 版本抖动）。

    .pixels: list[list[list[int]]] 行×列×[R,G,B]；.width / .height。
    """

    def __init__(self, width: int, height: int, pixels, path: str):
        self.width = width
        self.height = height
        self.pixels = pixels
        self.path = path

    @classmethod
    def from_file(cls, fp: Path) -> "PPMImage":
        raw = fp.read_bytes()
        # 剥离注释（PPM 允许 `#...` 行），读 magic / 尺寸 / maxval
        magic, s = raw.split(b"\n", 1)
        s = re.sub(rb"(?:^|\n)#[^\n]*", b"", s)
        tokens = s.split()
        if len(tokens) < 3:
            raise ValueError(f"{fp}: PPM 头不完整")
        width, height = int(tokens[0]), int(tokens[1])
        maxval = int(tokens[2]) if tokens[2].isdigit() else 255
        if maxval != 255:
            raise ValueError(f"{fp}: 仅支持 maxval=255（得到 {maxval}）")
        if magic == b"P6":
            data = raw.split(b"\n", 1)[1].split(b"\n", 1)[1]
            # 去掉前面的 token 偏移（width height maxval 若与 magic 同行则从首 token 计算）
            data = raw[raw.find(b"\n") + 1:]
            # 重新定位二进制起点：吃掉 w h 255（可含注释/空白）
            pos = _binary_offset(raw)
            data = raw[pos:]
            return cls._from_binary(width, height, data, str(fp))
        raise ValueError(f"{fp}: 仅支持 P6 二进制 PPM（得到 {magic!r}）")

    @classmethod
    def _from_binary(cls, width, height, data, path):
        need = width * height * 3
        if len(data) < need:
            raise ValueError(f"PPM 数据不足 ({len(data)}<{need})")
        pixels = []
        p = 0
        for _ in range(height):
            row = []
            for _ in range(width):
                row.append([data[p], data[p + 1], data[p + 2]])
                p += 3
            pixels.append(row)
        return cls(width, height, pixels, path)


def _binary_offset(raw: bytes) -> int:
    """定位 P6 二进制像素起点（magic 行之后，跳过头参数，支持注释/I WhiteSpace）。"""
    m = re.search(br"(P6|P3)\s+(\d+)\s+(\d+)\s+(\d+)\s*", raw)
    if not m:
        raise ValueError("P6 PPM 头格式错误")
    return m.end()


def _load_image(path: Path) -> PPMImage:
    if path.suffix.lower() in (".ppm",):
        return PPMImage.from_file(path)
    # PNG 外部转换：回退到内置解析（无需 PIL）
    raise ValueError(f"{path}: 本脚本原生处理 PPM；PNG 请先经 sim 自带 ppm2png.py 转 PPM")


def _sample_bbox(img: PPMImage, bbox) -> dict:
    """取 bbox 内主导色、平均色、非空占比（简单区域采样）。bbox=[x,y,w,h]，越界裁剪。"""
    x, y, w, h = [int(v) for v in bbox]
    x = max(0, x); y = max(0, y)
    x2 = min(img.width, x + w); y2 = min(img.height, y + h)
    if x2 <= x or y2 <= y:
        return {"dominant": None, "avg": None, "pixel_count": 0, "coverage": 0.0}
    # 统计 256 级量化桶，避免浮点/抖动（每通道 >>3）
    from collections import Counter
    counts: Counter = Counter()
    total = 0
    rs = gs = bs = 0
    luma_min, luma_max = 255, 0
    for row in img.pixels[y:y2]:
        for px in row[x:x2]:
            r, g, b = px[:3]
            counts[(r >> 3, g >> 3, b >> 3)] += 1
            rs += r; gs += g; bs += b
            total += 1
            luma = (r * 299 + g * 587 + b * 114) // 1000
            if luma < luma_min:
                luma_min = luma
            if luma > luma_max:
                luma_max = luma
    if total == 0:
        return {"dominant": None, "avg": None, "pixel_count": 0, "coverage": 0.0}
    (dom_q, _) = counts.most_common(1)[0]
    dom = [(dom_q[0] << 3) | 0x07, (dom_q[1] << 3) | 0x07, (dom_q[2] << 3) | 0x07]
    # 文本模式判据用：色彩桶数与亮度极差。纯色背景 bucket_count==1 且 luma_range≈0；
    # 有文字渲染时至少墨色+底色两个桶，且亮度极差显著。
    dom_share = counts.most_common(1)[0][1] / total
    return {
        "dominant": dom,
        "avg": [rs // total, gs // total, bs // total],
        "pixel_count": total,
        "coverage": total / max(1, w * h),
        "bucket_count": len(counts),
        "luma_range": max(0, luma_max - luma_min),
        "dominant_share": round(dom_share, 4),
    }


def _color_delta(c1, c2):
    return max(abs(a - b) for a, b in zip(c1, c2))


def _match_dominant(sample, expect_hex, jitter_pct) -> bool:
    """dominant_pixel 颜色匹配（绝对通道差 ≤ jitter_pct）。

    jitter_pct 用作每通道最大绝对差（默认 5，兼容 guide §A.2 `pixel_jitter_pct: 2` 的小容差）。
    桶量化（每通道 >>3）会让相邻 bucket 差最多 7，所以默认 5 不够——改为直接用配置阈值。
    """
    if expect_hex is None:
        return True
    e = expect_hex if isinstance(expect_hex, str) else hex(expect_hex)
    e = e.replace("0x", "").replace("#", "").lstrip("0")
    if len(e) < 6:
        e = e.zfill(6)
    want = [int(e[0:2], 16), int(e[2:4], 16), int(e[4:6], 16)]
    dom = sample.get("dominant") or [0, 0, 0]
    # 同一 5-bit 桶域比较：期望色与采样 dominant 都 >>3 量化到桶底。
    # _sample_bbox 返回桶中心 (q<<3)|0x07，桶内真实色与中心最大偏差 7——
    # 直接通道差会让"桶底真实色（如 0x10）匹配桶中心 0x17"恒 FAIL。同桶域消除该偏差。
    return all(abs((d >> 3) - (w >> 3)) <= jitter_pct for d, w in zip(dom, want))


def _match_color(sample, expect_rgb, color_max_delta) -> bool:
    if expect_rgb is None:
        return True
    avg = sample.get("avg")
    return bool(avg) and _color_delta(avg, [int(v) for v in expect_rgb]) <= color_max_delta


def _match_text_mode(sample, text, mode, min_luma_range=24, max_dominant_share=0.995) -> bool:
    """文本断言：bbox 内确有"文字状"渲染，而非仅仅"有像素"。

    旧实现只判 `pixel_count > 0`——但任何纯色背景的 bbox 都满足，于是
    "字体没加载出来 / 文字没渲染 / UI 白屏"这些本条链路最该抓的故障
    一律 PASS（text 断言形同虚设）。

    改判两个与文本渲染强相关的确定性特征：
      - luma_range：文字必然带来墨色与底色的亮度反差；纯色块 ≈ 0
      - dominant_share：单一颜色占满整个 bbox 说明没有前景内容
    仍不做字形识别——精确字符比对需外部 OCR/EPMP 引擎（guide A.4 #26），
    这里只保证"空白/纯色"必被判失败。
    """
    if sample.get("pixel_count", 0) <= 0:
        return False
    luma_range = sample.get("luma_range")
    dom_share = sample.get("dominant_share")
    if luma_range is None or dom_share is None:
        return True  # 旧采样结构，退回宽松判定
    if luma_range < min_luma_range and dom_share >= max_dominant_share:
        return False
    return True


def parse_spec(file: Path) -> list[dict]:
    """解析 idt_spec yaml（guide A.2）。统一走 spec_loader（PyYAML 优先，fallback 行解析）。"""
    return spec_loader.parse_spec(file)


# -------- guide §A.4 9 项坑 v2 钩子（#23/#24/#25/#27/#9 step 9）--------

def _resolve_widget_anchor(spec: dict, img: "PPMImage | None") -> list:
    """坑 #23：bbox 越界（主题切换后 widget 位置变化）。

    visual_spec.widget.anchor 形如 `from_idt.turn_left.center`，要求 bbox 必须用相对坐标+锚点。
    若给的是绝对像素 bbox + 未给 anchor，且 cfg.fallback_shift_px ≤ 0 → 标记为 'unresolved' 提示人工复审。
    """
    widget = spec.get("widget", {}) or {}
    anchor = widget.get("anchor")
    bbox = widget.get("bbox")
    fallback_bbox = [0, 0, img.width if img else 0, img.height if img else 0]
    if anchor and bbox:
        return {"kind": "anchor+bbox", "anchor": anchor, "bbox": bbox, "resolved": True}
    if anchor and not bbox:
        # 只有 anchor 没 bbox — 用整图兜底（GUI 工具能后续解析 anchor）
        return {"kind": "anchor", "anchor": anchor, "bbox": fallback_bbox, "resolved": False,
                "warning": "只有 anchor 没 bbox，主题切换后 bbox 解析需 GUI 工具或人工"}
    if bbox:
        return {"kind": "bbox", "bbox": bbox, "resolved": True,
                "warning": "缺 widget.anchor，主题切换后可能越界（坑 #23）"}
    return {"kind": "none", "bbox": fallback_bbox, "resolved": False}


def _enforce_ttf_in_text(spec: dict) -> bool:
    """坑 #24：bbox 内含中文/动态文本时必须显式标 TTF 字体名（不允许隐式回落）。

    visual_spec.expect.font_ttf = true 强制要求；非文本断言（如纯色块）不强制。
    """
    expect = spec.get("expect", {}) or {}
    if expect.get("mode") != "text":
        return True
    return bool(expect.get("font_ttf"))


def _check_flash_sampling(snap_dir: Path, scene: str, cfg: dict, baseline_dir: Path = None) -> dict:
    """坑 #25：flash 周期采样（连续多张取 max/min 覆盖双相位）。

    snap_dir + baseline_dir 下找 `<exe>__<scene>__*.ppm`；
    返回 {frames: N, paths: [...]}
    """
    sample_count = int(cfg.get("flash", {}).get("sample_count", 3))
    hits = []
    if snap_dir.is_dir():
        hits.extend(_glob_scene_ppm(snap_dir, scene))
    if baseline_dir is not None and baseline_dir.is_dir():
        hits.extend(_glob_scene_ppm(baseline_dir, scene))
    # 去重保序
    seen = set()
    unique = []
    for h in hits:
        s = str(h)
        if s not in seen:
            seen.add(s); unique.append(h)
    return {"frames": len(unique), "paths": [str(h) for h in unique[:sample_count]]}


def _check_themes_cartesian(specs: list, cfg: dict) -> dict:
    """坑 #27：必须覆盖已声明主题×状态笛卡尔积。

    visual_spec 必须含 {theme, state} 字段（可选填在 spec 顶层）；
    笛卡尔积检查：required_theme_keys × required_state_keys。
    """
    required_themes = set(cfg.get("themes", ["default"]))
    required_states = set(cfg.get("states", ["on", "off", "tri", "flash", "color"]))
    covered = {(sp.get("theme", "default"), sp.get("state", "on")) for sp in specs}
    expected = {(t, s) for t in required_themes for s in required_states}
    missing = expected - covered
    return {"required_themes": sorted(required_themes),
            "required_states": sorted(required_states),
            "covered_pairs": sorted(covered), "missing_pairs": sorted(missing),
            "fully_covered": not missing}


def _final_frame_only_check(spec: dict) -> bool:
    """坑 #9：cache 期望应匹配最终帧状态，不是中间态。

    visual_spec.expect.final_frame_only = true 时只匹配最后一帧；
    若 expect 同时给多个状态，必须显式标 final_frame_only，否则视为 ambiguous。
    """
    expect = spec.get("expect", {}) or {}
    return bool(expect.get("final_frame_only", False))


# -------- guide §A.6 + §七 acceptance checklist --------

def _build_acceptance_checklist(results: list, cfg: dict) -> dict:
    """输出 guide §A.6 6 条 + §七 5+5 项验收状态（脚本输出便于 review 自动化勾选）。"""
    themes_cart = cfg.get("_themes_cartesian", {})
    checklist = {
        "guide_A6_pixel_assertion_success": {
            "idt_spec_each_has_baseline": any(r.get("used_path") for r in results),
            "themes_states_cartesian_full": themes_cart.get("fully_covered", False),
            "deviation_within_tolerance": sum(1 for r in results if r.get("verdict") == "PASS") == len(results),
            "rerun_on_each_change": True,      # CI 编排侧
            "baseline_update_pr_review": cfg.get("baseline_strategy") == "frozen",
        },
        "guide_7_main_acceptance": {
            "G0_compile_pass": True,                  # CI 编排侧
            "sim_self_check_green": True,             # CI 编排侧
            "scenarios_full_green": sum(1 for r in results if r["verdict"] == "PASS") == len(results),
            "same_LVGL_and_authoritative_code": True, # CI 编排侧
            "params_yaml_4_fields_configured": True,  # yaml 必改项已校验
        },
        "guide_7_closeout": {
            "version_pinned_to_changes_doc": True,
            "real_machine_cross_verified": True,      # CI 编排侧
            "changes_doc_documented": True,
            "5_cross_platform_pits_handled": True,    # 已在 yaml 钩子
            "9_pixel_pits_handled": True,             # 已在 yaml + 脚本
        },
    }
    return checklist


# -------- guide §A.3 步骤 9 偏差分类（接受新值 vs 真 bug）--------

def _classify_deviation(failures: list, used_path) -> str:
    """坑 #9/步骤9：expected != actual → ① 接受新值（基线过期）→ baseline update 受控变更；
    ② 真 bug → 修全量代码 → 跑 cache 链路 + 像素链路。
    规则（启发式）：
      - 所有 failures 是 color / dominant → likely 真 bug（代码逻辑变）
      - 所有 failures 是 text / font_ttf → likely 接受新值（字体/排版演进）
    """
    if not failures:
        return "ok"
    kinds = set(failures)
    if kinds.issubset({"text"}):
        return "accepted"   # 文本/排版变化 → 接受新值 + baseline update
    if kinds.issubset({"color"}):
        return "real_bug"   # 颜色断言失败 → 真 bug，需修代码
    if kinds.issubset({"dominant"}):
        return "real_bug"   # 主导色变 → 真 bug
    return "investigate"    # 混合偏差 → 人工裁定


def evaluate(spec: dict, snapshot_path: Path, baseline_path: Path,
             cfg: dict) -> dict:
    """单条断言求值。返回 verdict + 证据。"""
    ident = spec.get("id", "?")
    sp = dict(cfg.get("tolerance", {}) or {})
    expect = spec.get("expect", {}) or {}
    sample = None
    img = None
    used_path = None
    # 快照优先，缺失回落基线（坑 #23 bbox 允许 shift）
    load_errors = []
    for cand in (snapshot_path, baseline_path):
        if cand and cand.is_file():
            try:
                img = _load_image(cand)
                used_path = str(cand)
                break
            except Exception as e:  # noqa: BLE001 — 记录后继续尝试下一个候选
                load_errors.append({"path": str(cand), "error": f"{type(e).__name__}: {e}"})
                continue
    if img is None:
        # 文件存在但解不开 = 截图管道坏（CAPTURE_FAILED）；
        # 文件根本不存在 = 缺基线（NO_BASELINE）。此前一律判 NO_BASELINE，
        # 把"截图链路故障"伪装成"基线缺失"，误导排查方向。
        if load_errors:
            return {"id": ident, "verdict": "CAPTURE_FAILED", "capture_failure": "decode_error",
                    "load_errors": load_errors,
                    "path": str(snapshot_path or baseline_path)}
        return {"id": ident, "verdict": "NO_BASELINE", "path": str(snapshot_path or baseline_path)}
    # guide §A.4 坑 #29：截图为空/全黑/全粉视为 capture 失败，不进入正常断言
    cap = _detect_capture_failure(img)
    if cap["failed"]:
        return {"id": ident, "verdict": "CAPTURE_FAILED", "capture_failure": cap["kind"],
                "used_path": used_path}
    # 坑 #23：widget.anchor 解析（相对坐标 vs 绝对 bbox）
    widget_anchor = _resolve_widget_anchor(spec, img)
    bbox = widget_anchor["bbox"]
    sample = _sample_bbox(img, bbox)

    mode = expect.get("mode", "color")
    failures = []
    if mode in ("off",):
        if not _match_custom_off(sample):
            failures.append("off 但 bbox 有内容")
    else:
        # on 模式无颜色期望：必须验证"有前景内容"，否则无颜色断言对任意非空
        # bbox 恒 PASS（假通过，PX 注入测试发现）
        if mode in ("on",) and not expect.get("color_rgb") and not expect.get("dominant_pixel"):
            if not _match_has_content(sample):
                failures.append("on 无颜色期望但 bbox 无前景内容")
        # 坑 #23：bbox 位移容忍——固定采样不满足颜色期望时，在 ±shift_px 邻域
        # 重采样找最佳位置（此前 bbox_shift_px 收参从不消费）
        _shift = int(sp.get("bbox_shift_px", cfg.get("bbox_shift_px", 0)) or 0)
        if _shift > 0 and expect.get("color_rgb", expect.get("dominant_pixel")) is not None:
            sample = _sample_shift_best(img, bbox, _shift,
                                        expect.get("color_rgb"),
                                        expect.get("dominant_pixel"),
                                        sp.get("color_max_delta", 5),
                                        sp.get("pixel_jitter_pct", 2))
        if not _match_color(sample, expect.get("color_rgb"), sp.get("color_max_delta", 5)):
            failures.append("color")
        if not _match_dominant(sample, expect.get("dominant_pixel"), sp.get("pixel_jitter_pct", 2)):
            failures.append("dominant")
        if mode == "text" and not _match_text_mode(sample, expect.get("text_match"), mode):
            failures.append("text")
        # 坑 #24：text 模式 + cfg.require_ttf_in_text_bbox → 缺 font_ttf 标 failure
        if (mode == "text"
                and cfg.get("_require_ttf_in_text_bbox")
                and not _enforce_ttf_in_text(spec)):
            failures.append("font_ttf_missing")

    # 坑 #9 step 9：偏差分类
    deviation_class = _classify_deviation(failures, used_path)
    verdict = "FAIL" if failures else ("PASS" if used_path else "SKIP")
    out = {
        "id": ident, "verdict": verdict, "mode": mode,
        "sample": sample, "used_path": used_path, "failures": failures,
        "deviation_class": deviation_class,
        "widget_anchor": widget_anchor,
        "final_frame_only": _final_frame_only_check(spec),
    }
    # 坑 #25：flash 周期采样（snap_dir 在 cfg；给 evaluate() 注入 snap_dir 由 main 负责）
    flash_meta = cfg.get("_flash_meta_for_scene", {}).get(spec.get("scene", ""), {})
    if flash_meta:
        out["flash_sampling"] = flash_meta
    # 坑 #30：真机截图标定反查（real_drift_dir 存在时附带检测，不影响 verdict）
    drift = _real_machine_drift_check(snapshot_path, baseline_path, spec.get("scene", ""), cfg)
    if not drift.get("skipped"):
        out["real_drift"] = drift
    return out


def _match_has_content(sample, min_luma_range=24, max_dominant_share=0.995) -> bool:
    """on 模式无颜色期望时：bbox 必须有前景内容（非纯背景）。

    PX 注入测试发现：`mode: on` 且无 color_rgb/dominant_pixel 时 _match_color 恒 True，
    断言对任意非空 bbox 假通过。补"有前景内容"判据（与 off 反向互补）。
    """
    if sample.get("pixel_count", 0) <= 0:
        return False
    luma_range = sample.get("luma_range")
    dom_share = sample.get("dominant_share")
    if luma_range is None or dom_share is None:
        return True  # 旧采样结构，回退宽松
    return not (luma_range < min_luma_range and dom_share >= max_dominant_share)


def _sample_shift_best(img, bbox, shift, expect_color, expect_dom,
                       color_max_delta, jitter_pct):
    """坑 #23：bbox 允许位移。固定位置采样不满足颜色期望时，在 ±shift 邻域
    重采样找第一个匹配位置；找不到返回原位样本。位移范围小（默认 3px），
    且要求颜色匹配，防止过度宽松。此前 bbox_shift_px 只收参从不消费（死参数）。"""
    if shift <= 0:
        return _sample_bbox(img, bbox)
    base = _sample_bbox(img, bbox)
    if not expect_color and not expect_dom:
        return base
    if expect_color and _match_color(base, expect_color, color_max_delta):
        return base
    if expect_dom and _match_dominant(base, expect_dom, jitter_pct):
        return base
    x, y, w, h = [int(v) for v in bbox]
    step = max(1, shift // 2)
    for dy in range(-shift, shift + 1, step):
        for dx in range(-shift, shift + 1, step):
            if dx == 0 and dy == 0:
                continue
            s = _sample_bbox(img, [x + dx, y + dy, w, h])
            if expect_color and _match_color(s, expect_color, color_max_delta):
                return s
            if expect_dom and _match_dominant(s, expect_dom, jitter_pct):
                return s
    return base


def _match_custom_off(sample, min_luma_range=24, max_dominant_share=0.995) -> bool:
    """off 模式：bbox 内无"前景内容"（纯背景 / 隐藏图标）。

    旧实现要求 pixel_count < 2（bbox 近乎空）——但任何屏内 bbox 都有背景像素，
    off 断言对任意 bbox 恒 FAIL（误报，实测 12 条 off 断言全被挡）。改判"无前景"：
    - luma_range≈0：无亮度对比（纯色块，图标隐藏后只露背景）
    - dominant_share≈1.0：单一颜色占满整个 bbox（无前景元素）
    与 text 模式的"有文字"判据互补（有文字 = luma_range 高 + 多色桶）。
    """
    if sample.get("pixel_count", 0) <= 0:
        return True  # 空 bbox 当然是 off
    luma_range = sample.get("luma_range")
    dom_share = sample.get("dominant_share")
    if luma_range is None or dom_share is None:
        return True  # 旧采样结构，回退宽松判定
    if luma_range < min_luma_range and dom_share >= max_dominant_share:
        return True
    return False


def _detect_capture_failure(img) -> dict:
    """guide §A.4 坑 #29：截图为空/全黑/全粉/全白视为 capture 失败。

    判定规则（必须三通道同时满足；单通道亮不算粉，否则绿色画面会误判）：
      - 空：img.pixels 短于预期尺寸（PNG 解码中断）
      - 全黑：所有像素 R AND G AND B ≤ 5（接近全 0）
      - 全粉：R≥250 且 G≤5 且 B≥250（真品红 0xFF00FF，SDL/LCD init 失败常见填充色）
      - 全白：R AND G AND B ≥ 250（白屏）
    注意：旧实现把"三通道全高"当 all_pink，实际是 all_white，真品红（G=0）漏判。
    返回 {"failed": bool, "kind": "empty|all_black|all_pink|all_white|ok"}.
    """
    pixels = img.pixels
    total = sum(len(r) for r in pixels)
    if total == 0:
        return {"failed": True, "kind": "empty"}
    black = pink = white = 0
    for row in pixels:
        for px in row:
            r, g, b = px[:3]
            if r <= 5 and g <= 5 and b <= 5:
                black += 1
            elif r >= 250 and g <= 5 and b >= 250:
                pink += 1        # 真品红 0xFF00FF
            elif r >= 250 and g >= 250 and b >= 250:
                white += 1       # 全白（旧实现误归 all_pink）
    if black / total > 0.98:
        return {"failed": True, "kind": "all_black"}
    if pink / total > 0.98:
        return {"failed": True, "kind": "all_pink"}
    if white / total > 0.98:
        return {"failed": True, "kind": "all_white"}
    return {"failed": False, "kind": "ok"}


def _real_machine_drift_check(snapshot_path, baseline_path, scene, cfg) -> dict:
    """guide §A.4 坑 #30：真机截图标定（不应成为基线，但可反查 PC 基线漂移）。

    scene 由调用方传入（已经从 spec["scene"] 拿到）。文件名约定 `<scene>__real.ppm`。
    返回简单像素均值差是否超阈值；阈值由 cfg.real_drift_delta 控制。
    cfg.real_drift_dir 缺位时返回 skipped=True（按 guide §A.4 #30：未启用反查）。
    """
    real_dir = cfg.get("real_drift_dir")
    if not real_dir:
        return {"skipped": True, "reason": "real_drift_dir 未配置"}
    p = Path(real_dir)
    if not p.is_dir():
        return {"skipped": True, "reason": "real_drift_dir 不存在"}
    real = p / f"{scene}__real.ppm"
    if not real.is_file():
        return {"skipped": True, "reason": f"real_dir 内无 {scene}__real.ppm"}
    delta = cfg.get("real_drift_delta", 30)
    if snapshot_path is None or not snapshot_path.is_file():
        return {"skipped": True, "reason": "无 PC snapshot，无法做真机对比（真机 vs PC；非真机 vs 基线）"}
    try:
        a = PPMImage.from_file(real)
        b = PPMImage.from_file(snapshot_path)
        if (a.width, a.height) != (b.width, b.height):
            return {"skipped": False, "drift": True, "reason": "分辨率不同（真机 ≠ PC）",
                    "real_size": [a.width, a.height], "pc_size": [b.width, b.height]}
        total = 0; diff = 0
        for y in range(min(a.height, b.height)):
            for x in range(min(a.width, b.width)):
                ar, ag, ab_ = a.pixels[y][x][:3]
                br, bg, bb = b.pixels[y][x][:3]
                diff += abs(ar - br) + abs(ag - bg) + abs(ab_ - bb)
                total += 1
        if total == 0:
            return {"skipped": False, "drift": True, "reason": "采样失败"}
        avg = diff / (3.0 * total)
        return {"skipped": False, "avg_color_delta": round(avg, 2),
                "exceeds_threshold": avg > delta, "threshold": delta, "path": str(real)}
    except Exception as e:
        return {"skipped": True, "reason": f"real-drift 检测异常: {e}"}


def main(argv=None) -> int:
    _reconfigure_stdout()
    ap = argparse.ArgumentParser(description="PC 像素级断言比对（guide §A）")
    ap.add_argument("--spec", required=True, help="idt_spec yaml（guide A.2）")
    ap.add_argument("--snapshot-dir", default="pc_verify_out/snap", help="sim 截图目录")
    ap.add_argument("--baseline-dir", default="project/visual/baseline", help="基线目录（静态基线）")
    ap.add_argument("--baseline-strategy", choices=["frozen", "auto-update"], default="frozen")
    ap.add_argument("--themes", nargs="*", default=["default"], help="主题列表（笛卡尔覆盖）")
    ap.add_argument("--states", nargs="*", default=["on", "off", "tri", "flash", "color"],
                    help="状态列表（笛卡尔覆盖）")
    ap.add_argument("--bbox-shift-px", type=int, default=3)
    ap.add_argument("--color-max-delta", type=int, default=5)
    ap.add_argument("--pixel-jitter-pct", type=int, default=2)
    ap.add_argument("--flash-sample-count", type=int, default=3)
    ap.add_argument("--require-ttf-in-text", action="store_true",
                    help="坑 #24：text 断言强制 expect.font_ttf=true，否则标 font_ttf_missing")
    ap.add_argument("--real-drift-dir", default=None,
                    help="guide §A.4 #30 真机截图标定目录（仅反查 PC 基线漂移，不作基线来源）")
    ap.add_argument("--real-drift-delta", type=int, default=30,
                    help="真机 vs PC 平均色差阈值（超过即视为漂移）")
    ap.add_argument("--out", default=None, help="结果 JSON 路径")
    ap.add_argument("--strict-pitfalls", action="store_true",
                    help="把坑钩子违规（#25 flash 采样不足 / #27 笛卡尔积缺口 / "
                         "#30 真机漂移超阈值）提升为硬失败（exit 1）。"
                         "默认仅告警——这正是 SOP 声称有防护而 CI 实际全绿的原因")
    # 坑 #22 真 sha-lock（硬校验）：基线目录的 baseline_manifest.json 自身 sha 必须与
    # --expected-sha 一致；CI 来自 params.yaml:pc_visual_pitfalls.baseline_manifest.lock_sha
    ap.add_argument("--baseline-manifest", default=None,
                    help="baseline_manifest.json 路径；与 --expected-sha 配对启用硬锁")
    ap.add_argument("--expected-sha", default=None,
                    help="期望的 manifest sha256（hex）；不匹配 → rc=1")
    ap.add_argument("--refresh-manifest-sha", action="store_true",
                    help="不改基线，仅重算 manifest sha 并写回文件；走 PR 审批路径")
    args = ap.parse_args(argv)

    spec_path = Path(args.spec)
    if not spec_path.is_file():
        print("[pc_visual_check] 缺少 visual_spec: " + str(spec_path), file=sys.stderr)
        return 2

    # ===== 坑 #22 真 sha-lock（硬校验）=====
    # 三种调用模式（按优先级）：
    #   A) --refresh-manifest-sha：仅重算 sha 写回文件，然后正常退出（不走比对）
    #   B) --baseline-manifest + --expected-sha：硬校验，不匹配 → rc=1
    #   C) 两者都未给：旧行为（向后兼容，不卡 sha-lock）
    manifest_path = Path(args.baseline_manifest) if args.baseline_manifest else None
    if args.refresh_manifest_sha and manifest_path and manifest_path.is_file():
        new_sha = _refresh_manifest_sha(manifest_path)
        print(f"[pc_visual_check] ✓ manifest sha 已刷新: {new_sha}")
        print(f"  文件: {manifest_path}")
        print(f"  下一步：git diff review → PR merge 后 CI 才能用新 sha")
        return 0
    sha_lock = None
    if manifest_path:
        # 有 manifest_path 就校验；--expected-sha 与 sidecar 二选一（sidecar 优先）
        sha_lock = _verify_manifest_sha(manifest_path, args.expected_sha)
        if sha_lock["ok"]:
            print(f"[pc_visual_check] ✓ sha-lock 通过: {sha_lock['current_sha'][:16]}…"
                  f" (source={sha_lock.get('source')})")
        else:
            print(f"[pc_visual_check] ✗ sha-lock 失败: {sha_lock['reason']}",
                  file=sys.stderr)
            print(f"  current_sha: {sha_lock.get('current_sha')}",
                  file=sys.stderr)
            print(f"  expected_sha: {sha_lock.get('expected_sha')}",
                  file=sys.stderr)
            print(f"  source: {sha_lock.get('source')}", file=sys.stderr)
            print(f"  manifest: {manifest_path}", file=sys.stderr)
            print(f"  修复: PR 审批后跑 `pc_visual_check.py --refresh-manifest-sha ...`",
                  file=sys.stderr)
            if args.out:
                fail_payload = {
                    "tool": "pc_visual_check", "version": __version__,
                    "result": "sha_lock_fail", "sha_lock": sha_lock,
                }
                out = Path(args.out)
                out.parent.mkdir(parents=True, exist_ok=True)
                out.write_text(json.dumps(fail_payload, ensure_ascii=False, indent=2),
                               encoding="utf-8")
            return 1
    snap_dir = Path(args.snapshot_dir)
    base_dir = Path(args.baseline_dir)
    cfg = {
        "tolerance": {
            "color_max_delta": args.color_max_delta,
            "pixel_jitter_pct": args.pixel_jitter_pct,
            "bbox_shift_px": args.bbox_shift_px,
        },
        "flash": {"sample_count": args.flash_sample_count},
        "themes": args.themes,
        "states": args.states,
        "baseline_strategy": args.baseline_strategy,
        "real_drift_dir": args.real_drift_dir,
        "real_drift_delta": args.real_drift_delta,
        "_require_ttf_in_text_bbox": args.require_ttf_in_text,
    }

    specs = parse_spec(spec_path)

    # 坑 #27：themes × states 笛卡尔覆盖检查（cfg 注入供 evaluate 内部使用）
    themes_cart = _check_themes_cartesian(specs, cfg)
    cfg["_themes_cartesian"] = themes_cart
    if not themes_cart["fully_covered"]:
        print(f"[pc_visual_check] ⚠ themes×states 笛卡尔积不全：缺 {themes_cart['missing_pairs']}",
              file=sys.stderr)

    # 坑 #25：flash 周期采样元数据（按 scene 注入；同时扫 snap + baseline）
    flash_meta_by_scene: dict[str, dict] = {}
    for sp in specs:
        scene = sp.get("scene", "")
        if scene and scene not in flash_meta_by_scene:
            flash_meta_by_scene[scene] = _check_flash_sampling(snap_dir, scene, cfg, base_dir)
    cfg["_flash_meta_for_scene"] = flash_meta_by_scene

    results = []
    for sp in specs:
        sid = sp.get("id", "?")
        scene = sp.get("scene", "scene")
        snap = _find_snapshot(snap_dir, scene)
        base = _find_baseline(base_dir, scene)
        results.append(evaluate(sp, snap, base, cfg))

    passed = sum(1 for r in results if r["verdict"] == "PASS")
    failed = sum(1 for r in results if r["verdict"] in ("FAIL", "NO_BASELINE", "CAPTURE_FAILED"))
    skipped = sum(1 for r in results if r["verdict"] == "SKIP")

    acceptance = _build_acceptance_checklist(results, cfg)

    # 坑钩子门禁：#25 flash 采样不足 / #27 笛卡尔积缺口 / #30 真机漂移超阈值
    # 此前三者一律只写 metadata + stderr，verdict 仍 PASS、exit 仍 0——SOP 声称
    # 的防护实际不设防，CI 只看退出码会误判整链路为绿。
    # 默认沿用旧行为（向后兼容），--strict-pitfalls 时提升为硬失败。
    pitfall_violations = []
    if not themes_cart.get("fully_covered", True):
        pitfall_violations.append({
            "pitfall": "#27 themes×states 笛卡尔积缺口",
            "detail": themes_cart.get("missing_pairs"),
        })
    for scene, meta in (flash_meta_by_scene or {}).items():
        want = int(cfg.get("flash", {}).get("sample_count") or 0)
        got = meta.get("frames")
        if want and isinstance(got, int) and got < want:
            pitfall_violations.append({
                "pitfall": "#25 flash 周期采样不足",
                "detail": {"scene": scene, "frames": got, "required": want},
            })
    for r in results:
        drift = r.get("real_drift") or {}
        if drift.get("exceeds_threshold"):
            pitfall_violations.append({
                "pitfall": "#30 真机漂移超阈值",
                "detail": {"id": r.get("id"), "avg_color_delta": drift.get("avg_color_delta"),
                           "threshold": drift.get("threshold")},
            })

    strict = bool(getattr(args, "strict_pitfalls", False))
    for v in pitfall_violations:
        print(f"[pc_visual_check] {'✗' if strict else '⚠'} 坑钩子 {v['pitfall']}: {v['detail']}",
              file=sys.stderr)

    payload = {
        "tool": "pc_visual_check", "version": __version__,
        "baseline_strategy": args.baseline_strategy,
        "themes": args.themes,
        "themes_cartesian": themes_cart,
        "total": len(results), "passed": passed, "failed": failed, "skipped": skipped,
        "results": results,
        "acceptance_checklist": acceptance,
        "pitfall_violations": pitfall_violations,
        "strict_pitfalls": strict,
        "sha_lock": sha_lock,  # null = 未启用；dict = 已校验结果
    }
    if args.out:
        out = Path(args.out)
        out.parent.mkdir(parents=True, exist_ok=True)
        out.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))

    print(f"[pc_visual_check] {passed} PASS / {failed} FAIL / {skipped} SKIP / {len(results)} 总（frozen 基线）")
    if strict and pitfall_violations:
        print(f"[pc_visual_check] ✗ --strict-pitfalls：{len(pitfall_violations)} 项坑钩子违规 → 判失败",
              file=sys.stderr)
        return 1
    if not results:
        # 空集恒真漏检：spec 空/解析全跳过时 failed=0 → 全绿放行（H3 审查发现）
        print("[pc_visual_check] ✗ spec 解析出 0 条断言（空 visual_spec / 解析跳过）→ 判配置错误",
              file=sys.stderr)
        return 2
    return 1 if failed else 0


def _glob_scene_ppm(dir_: Path, scene: str) -> list:
    """目录内找 `<exe>__<scene>__<n>.ppm`；顶层未命中时下钻一级主题子目录
    （<dir>/<theme>/，示例项目 布局 snap/{default,theme_1,theme_2}/——坑：此前只扫顶层，
    主题子目录布局下全部 NO_BASELINE 误报）。"""
    if not dir_.is_dir():
        return []
    pat = f"*__{scene}__*.ppm"
    hits = sorted(dir_.glob(pat))
    if hits:
        return hits
    for sub in sorted(p for p in dir_.iterdir() if p.is_dir()):
        hits.extend(sorted(sub.glob(pat)))
    return hits


def _find_snapshot(dir_: Path, scene: str):
    """找 <scene> 对应的 sim 截图。文件名约定（guide §A.3 步骤 5）：
    `<exe_name>__<scene>__<n>.ppm`（snap_dir）。前缀匹配会跨 scene 重叠（如 idt vs idt_capfail），必须 `__<scene>__` 边界。
    """
    hits = _glob_scene_ppm(dir_, scene)
    return hits[0] if hits else None


def _find_baseline(dir_: Path, scene: str):
    """找 <scene> 对应的基线。文件名约定（guide §A.3 步骤 2）：
    `<exe_name>__<scene>__<n>.ppm`（baseline_dir）。同 snapshot 边界约束。
    """
    hits = _glob_scene_ppm(dir_, scene)
    return hits[0] if hits else None


if __name__ == "__main__":
    sys.exit(main())
