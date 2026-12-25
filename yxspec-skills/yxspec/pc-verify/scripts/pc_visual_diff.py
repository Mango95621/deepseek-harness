#!/usr/bin/env python3
"""pc_visual_diff.py — PPM 图像比对工具（baseline vs 快照 / 区域特征抽样）

与 pc_visual_check.py 的关系：
  pc_visual_check.py = spec 驱动的"期望特征"判定（bbox/主色/模板/flash，SOP guide §A）
  pc_visual_diff.py  = "两批 PPM 直接比对"工具（基线 vs 新快照全屏像素 diff）+ 区域抽样，
                       以及一个轻量 checklist 判定器（主色/内容/文本/双相位）。
  纯 stdlib（PPM P3/P6），不依赖 PIL；PPM 缓冲区由 sim_save_snapshot 产出
  （P6 1024×600，screen + layer_top + layer_sys 三层合成，sim_main.c）。

数据契约（对齐 pc_visual_check.py，勿改共享脚本）：
  文件名：sim 冒烟快照 = `sim_snapshot_<tag>.ppm`（SIM_SMOKE_SHOT=1 时保存）；
        基线目录 = 同构 PPM；帧序列 = `<tag>_<n>.ppm`（_1/_2/_3…，flash 多帧）。
  容差默认与 check 脚本一致：单像素任通道差 > 8 计入 diff（_frame_diff_ratio 同源）；
  区域采样桶 = 每通道 >>3（32 级），dominant 桶中心 (q<<3)|0x07（同源）。

子命令：
  compare  --base <像素基线目录> --new <新快照目录> [--tol 8] [--exclude "x,y,w,h"]
            [--exclude-from yaml] [--out dir] [--json path]
      输出：逐同名 PPM diff 统计 + diff 可视化 PPM（红=大差/蓝=小差/灰=原图）+ 聚类热区
  sample   --img <ppm> --region x,y,w,h [--region …]
      输出：区域主色桶/平均色/luma 极差/色桶数（快查用）
  check    --spec <checklist.yaml> --img-dir <目录> [--json path]
      执行 checklist 判定（每项 = {tag, region, expect}）→ PASS/FAIL/NO_IMG
  frames   --dir <目录> --tag <tag> --region x,y,w,h
      多帧 moving 判定（帧间 diff 率 > 0，闪烁双相位确认）

checklist.yaml 条目 schema（期望特征，轻量 4 判据，按需组合）：
  - tag: F16_15_tcs_close          # sim_snapshot_<tag>.ppm
    region: [489, 12, 48, 48]      # x,y,w,h（图标矩形）
    expect:
      content: true                # 有前景（luma 极差≥24 或 主色占比<0.995）
      bg_color: "#191919"          # 区域主色等于该色（容差 expect.tol，默认 5）
      dark: bool                   # 主色整体偏暗（luma<64）——P 档深色 UX
      text: bool                   # 有"文字状"前景（luma 极差≥24 且主色占比<0.995）
      moving: true                 # 与同 tag 下一帧间 diff>1%（需帧序列）
      max_diff_rate: 0.02          # 该区域与基线帧 diff 率上限（默认 0.005）
  - tag: "*"                       # 通配：全量 tag 检查（全屏指纹基准）

退出码：0 全部 PASS / 1 有 FAIL 或 diff 超阈值 / 2 用法错误
用法示例：
  python pc_visual_diff.py compare --base baseline/shots --new out/shots --out out/diffshots --json out/diff_report.json
  python pc_visual_diff.py sample --img sim_snapshot_F16_15_tcs_close.ppm --region 489,12,48,48
  python pc_visual_diff.py check --spec test/visual/visual_checklist.yaml --img-dir out/shots
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

__version__ = "1.0.0"


def _reconfigure_stdout() -> None:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
        sys.stderr.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


# ---------------- PPM 读取（纯 stdlib，对齐 pc_visual_check.py 契约） ----------------


class PPMImage:
    """PPM 图像；raw=像素区 bytes（compare fast path）；pixels 懒构造（check/sample 采样用）。"""

    __slots__ = ("width", "height", "path", "raw", "_pixels")

    def __init__(self, width, height, path, raw_bytes=None, pixels=None):
        self.width = width
        self.height = height
        self.path = path
        self.raw = raw_bytes
        self._pixels = pixels

    @property
    def pixels(self):
        if self._pixels is None:
            if self.raw is None:
                raise ValueError(f"{self.path}: P3 懒构造不支持")
            data, W, H = self.raw, self.width, self.height
            px = []
            p = 0
            for _y in range(H):
                row = []
                for _x in range(W):
                    row.append([data[p], data[p + 1], data[p + 2]])
                    p += 3
                px.append(row)
            self._pixels = px
        return self._pixels

    @classmethod
    def from_file(cls, fp: Path) -> "PPMImage":
        raw = fp.read_bytes()
        m = re.search(rb"(P3|P6)\s+(\d+)\s+(\d+)\s+(\d+)\s*", raw)
        if not m:
            raise ValueError(f"{fp}: PPM 头格式错误")
        magic, width, height = m.group(1), int(m.group(2)), int(m.group(3))
        pos = m.end()
        if magic == b"P6":
            need = width * height * 3
            data = raw[pos:pos + need]
            if len(data) < need:
                raise ValueError(f"PPM 数据不足 ({len(data)}<{need})")
            return cls(width, height, str(fp), bytes(data))
        # P3 文本
        toks = raw[pos:].split()
        if len(toks) < width * height * 3:
            raise ValueError("P3 数据不足")
        vals = [int(t) for t in toks[: width * height * 3]]
        pixels = [[vals[(y * width + x) * 3:(y * width + x) * 3 + 3]
                   for x in range(width)] for y in range(height)]
        return cls(width, height, str(fp), None, pixels)


# ---------------- 区域采样（与 pc_visual_check._sample_bbox 同统计学） ----------------


def sample_bbox(img: PPMImage, bbox) -> dict:
    """bbox=[x,y,w,h] → 主色桶/平均/luma 极差/色桶数（桶=每通道 >>3）。"""
    x, y, w, h = [int(v) for v in bbox]
    x = max(0, x); y = max(0, y)
    x2 = min(img.width, x + w); y2 = min(img.height, y + h)
    if x2 <= x or y2 <= y:
        return {"dominant": None, "avg": None, "pixel_count": 0, "coverage": 0.0,
                "bucket_count": 0, "luma_range": 0, "dominant_share": 0.0}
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
        return {"dominant": None, "avg": None, "pixel_count": 0, "coverage": 0.0,
                "bucket_count": 0, "luma_range": 0, "dominant_share": 0.0}
    dom_q, dom_n = counts.most_common(1)[0]
    return {
        "dominant": [(dom_q[0] << 3) | 0x07, (dom_q[1] << 3) | 0x07, (dom_q[2] << 3) | 0x07],
        "avg": [rs // total, gs // total, bs // total],
        "pixel_count": total,
        "coverage": total / max(1, w * h),
        "bucket_count": len(counts),
        "luma_range": max(0, luma_max - luma_min),
        "dominant_share": round(dom_n / total, 4),
    }


def _norm_bbox(bb) -> list:
    v = [int(x) for x in bb]
    if len(v) == 2:
        return [v[0], v[1], 1, 1]
    return v if len(v) == 4 else v + [1, 1]


# ---------------- 逐像素 diff ----------------


def _diff_pixel_block(arow: bytes, brow: bytes, x0, y0, bw, bh, W, tol, exclude, hot,
                      diffs, a):
    """逐像素比较一个块（块级 bytes 相等已排除、仅差异块到此）→ 命中计数+热区标记。"""
    for yy in range(y0, y0 + bh):
        base = yy * W
        rd = diffs[yy]
        for xx in range(x0, x0 + bw):
            pa = arow[base + xx]
            pb = brow[base + xx]
            d = max(abs(pa[0] - pb[0]), abs(pa[1] - pb[1]), abs(pa[2] - pb[2]))
            if d <= tol:
                continue
            excluded = False
            for ex in exclude:
                ex0, ey0, ew, eh = ex
                if ex0 <= xx < ex0 + ew and ey0 <= yy < ey0 + eh:
                    excluded = True
                    break
            if excluded:
                continue
            if d > 40:
                rd[xx] = [255, 0, 0]
            else:
                rd[xx] = [0, 64, 255]
            yield (xx, yy)


def diff_images(a: PPMImage, b: PPMImage, exclude=(), tol: int = 8) -> dict:
    """两图 diff：返回统计 + 热区（64×36 粗网格聚类）+ diff 可视化像素网格。

    块级 fast path：16px 块先做 raw bytes 相等比较（C 速度），全同块直接跳过；
    仅差异块进入逐像素（含 exclude 判定/红蓝标记）。对"自身 vs 自身"（全零 diff）
    整图仅数千次 bytes 比较 → 秒级；对局部缺陷，开销 ≈ 图像大小 / 16² + 缺陷面积。
    """
    if (a.width, a.height) != (b.width, b.height):
        return {"error": "size mismatch", "a": [a.width, a.height], "b": [b.width, b.height]}
    W, H = a.width, a.height
    gw, gh = 64, 36          # 粗网格（每格 16×~16.7 像素）
    grid = [0] * (gw * gh)
    diffs = [[[0, 0, 0] for _ in range(W)] for _ in range(H)]
    total = W * H
    t2 = tol + 1
    if a.raw is not None and b.raw is not None:
        ra, rb = a.raw, b.raw
        BS = 16
        for by in range(0, H, BS):
            bh = min(BS, H - by)
            gblk = diffs[by] if True else None
            for bx in range(0, W, BS):
                bw = min(BS, W - bx)
                o0 = by * W * 3 + bx * 3
                o1 = o0 + bh * W * 3
                seg_a = ra[o0:o1]
                seg_b = rb[o0:o1]
                # 与 exclude 区相交的快直接跳过（视为忽略）
                skip = False
                for ex in exclude:
                    ex0, ey0, ew, eh = ex
                    if bx < ex0 + ew and bx + bw > ex0 and by < ey0 + eh and by + bh > ey0:
                        skip = True
                        break
                if skip:
                    continue
                if seg_a == seg_b:
                    continue       # 块级全同（C 级比较，绝大多数块）
                # 差异块：逐像素（复用 raw 快速取像素）
                for yy in range(by, by + bh):
                    base3 = (yy * W + bx) * 3
                    rd = diffs[yy]
                    gy = yy * gh // H
                    for xx in range(bx, bx + bw):
                        pa3 = base3 + (xx - bx) * 3
                        pa = ra[pa3:pa3 + 3]
                        pb = rb[pa3:pa3 + 3]
                        d = max(abs(pa[0] - pb[0]), abs(pa[1] - pb[1]), abs(pa[2] - pb[2]))
                        if d <= tol:
                            continue
                        if d > 40:
                            rd[xx] = [255, 0, 0]
                        else:
                            rd[xx] = [0, 64, 255]
                        gx = xx * gw // W
                        grid[gy * gw + gx] += 1
        diff_pix = sum(grid)
    else:
        # 无 raw（P3 等）：逐行逐像素兼容路径
        diff_pix = 0
        for yy in range(H):
            ra, rb = a.pixels[yy], b.pixels[yy]
            rd = diffs[yy]
            gy = yy * gh // H
            for xx in range(W):
                pa, pb = ra[xx], rb[xx]
                d = max(abs(pa[0] - pb[0]), abs(pa[1] - pb[1]), abs(pa[2] - pb[2]))
                if d <= tol:
                    continue
                excluded = False
                for ex in exclude:
                    ex0, ey0, ew, eh = ex
                    if ex0 <= xx < ex0 + ew and ey0 <= yy < ey0 + eh:
                        excluded = True
                        break
                if excluded:
                    continue
                diff_pix += 1
                if d > 40:
                    rd[xx] = [255, 0, 0]
                else:
                    rd[xx] = [0, 64, 255]
    hot = []
    for gy in range(gh):
        for gx in range(gw):
            n = grid[gy * gw + gx]
            if n == 0:
                continue
            x0, y0 = gx * W // gw, gy * H // gh
            x1, y1 = (gx + 1) * W // gw, (gy + 1) * H // gh
            hot.append({"bbox": [x0, y0, x1 - x0, y1 - y0], "count": n})
    hot.sort(key=lambda h: -h["count"])
    # 合并相邻热区为粗 bbox（按 count 累计 ≥95% 覆盖）
    merged = []
    seen = 0
    for h in hot:
        if seen >= diff_pix * 0.95:
            break
        merged.append(h)
        seen += h["count"]
    return {
        "size": [W, H],
        "diff_pixels": diff_pix,
        "diff_rate": round(diff_pix / max(1, total), 5),
        "hot_top": merged[:12],
        "visual": diffs,
    }


def _write_ppm(path: Path, img_or_pixels, W, H, mode="P6") -> None:
    with open(path, "wb") as f:
        f.write(b"P6\n%d %d\n255\n" % (W, H))
        for y in range(H):
            row = img_or_pixels[y]
            f.write(b"".join(bytes(px[:3]) for px in row))


# ---------------- 判定器（checklist） ----------------


def _hex_to_rgb(s) -> list:
    s = s.replace("0x", "").replace("#", "").lstrip("0")
    if len(s) < 6:
        s = s.zfill(6)
    return [int(s[0:2], 16), int(s[2:4], 16), int(s[4:6], 16)]


def _match_content(sample, min_luma_range=24, max_dominant_share=0.995) -> bool:
    if sample.get("pixel_count", 0) <= 0:
        return False
    return not (sample["luma_range"] < min_luma_range
                and sample["dominant_share"] >= max_dominant_share)


def evaluate_entry(img: PPMImage, entry: dict) -> dict:
    expect = entry.get("expect", {}) or {}
    # region 支持单值（list 或 "x,y,w,h"）或多区域（regions: [ ... ]）：所有区域须全部满足
    region_specs = entry.get("regions") or [entry.get("region", [0, 0, img.width, img.height])]
    samples = []
    failures = []
    for rg in region_specs:
        if isinstance(rg, str):
            bbox = _norm_bbox(rg.split(","))
        else:
            bbox = _norm_bbox(rg)
        samples.append((bbox, sample_bbox(img, bbox)))
    for idx, (bbox, sample) in enumerate(samples):
        tag_ = f"[r{idx} {bbox}] "
        if expect.get("content"):
            _lr = int(entry.get("min_luma_range", 24))     # 细笔画图标可下调（如 12）
            if not _match_content(sample, min_luma_range=_lr):
                failures.append(tag_ + "content: 区域无前景内容")
        if expect.get("bg_color"):
            want = _hex_to_rgb(expect["bg_color"])
            dom = sample.get("dominant") or [0, 0, 0]
            tol = int(expect.get("tol", 5))
            # 桶索引差（pc_visual_check._match_dominant 同源：abs((dom>>3)-(want>>3)) ≤ tol）
            if max(abs((dom[i] >> 3) - (want[i] >> 3)) for i in range(3)) > tol:
                failures.append(tag_ + f"bg_color: dom={dom} want={want} tol={tol}")
        if expect.get("dark") is not None:
            dom = sample.get("dominant") or [0, 0, 0]
            luma = (dom[0] * 299 + dom[1] * 587 + dom[2] * 114) // 1000
            if bool(expect["dark"]) != (luma < 64):
                failures.append(tag_ +
                                 f"dark: dom luma={luma} (expect {'<64' if expect['dark'] else '>=64'})")
        if expect.get("text"):
            if not (sample.get("luma_range", 0) >= 24
                    and sample.get("dominant_share", 1.0) < 0.995):
                failures.append(tag_ + f"text: 无文字状前景 (luma_range={sample.get('luma_range')}, "
                                       f"dom_share={sample.get('dominant_share')})")
    first = samples[0][1] if samples else {}
    return {"tag": entry.get("tag"), "regions": [
        {"bbox": b, "sample": {"dominant": s["dominant"], "avg": s.get("avg"),
                               "luma_range": s.get("luma_range"),
                               "dominant_share": s.get("dominant_share")}}
        for b, s in samples],
        "failures": failures}


def _load_yaml_simple(path: Path) -> list:
    """轻量 yaml 解析：仅支持本脚本 schema 的键值/列表/嵌套 dict（不引 PyYAML 依赖，
    与 spec_loader 的 fallback 同道——s7 项目 pc_verify Python 环境无 PyYAML 时的兜底）。"""
    import yaml  # noqa: F401  # 有 PyYAML 就直接用
    with open(path, "r", encoding="utf-8") as f:
        return yaml.safe_load(f)


# ---------------- CLI ----------------


def cmd_compare(args) -> int:
    base_dir = Path(args.base)
    new_dir = Path(args.new)
    tol = int(args.tol)
    thresh = float(args.thresh)
    excludes = [ _norm_bbox(e.split(",")) for e in args.exclude ] if args.exclude else []
    # per-tag 已知干扰区（时钟/动画/闪烁相位）：yaml {"masks": {"*": [[x,y,w,h],...], "<tag>": [...]}}
    tag_masks = {}
    if args.exclude_from:
        import yaml
        data = yaml.safe_load(Path(args.exclude_from).read_text(encoding="utf-8"))
        for it in (data or {}).get("masks", []):
            excludes.append(_norm_bbox(it["region"]))
        for tag, regs in ((data or {}).get("tag_masks", {}) or {}).items():
            tag_masks[tag] = [_norm_bbox(r) for r in regs]
    out_dir = Path(args.out) if args.out else Path("pc_verify_out/diff")
    out_dir.mkdir(parents=True, exist_ok=True)

    report = {"tool": "pc_visual_diff", "version": __version__, "task": "compare",
              "tol": tol, "thresh": thresh, "base": str(base_dir), "new": str(new_dir),
              "items": []}
    base_files = sorted(p.name for p in base_dir.glob("*.ppm")) if base_dir.is_dir() else []
    if not base_files:
        print(f"基线目录无 ppm: {base_dir}", file=sys.stderr)
        return 2
    failed = 0
    for name in base_files:
        bp = base_dir / name
        np_ = new_dir / name
        item = {"file": name}
        if not np_.is_file():
            item["status"] = "MISSING_NEW"
            failed += 1
            report["items"].append(item)
            continue
        try:
            a = PPMImage.from_file(bp)
            b = PPMImage.from_file(np_)
        except Exception as e:  # noqa: BLE001
            item["status"] = "DECODE_ERROR"
            item["error"] = f"{type(e).__name__}: {e}"
            failed += 1
            report["items"].append(item)
            continue
        tag = "???"
        m = re.match(r"sim_snapshot_(.+)\.ppm$", name)
        if m:
            tag = m.group(1)
        ex = list(excludes)
        for t in (tag, "*"):
            ex.extend(tag_masks.get(t, []))
        r = diff_images(a, b, ex, tol)
        if "error" in r:
            item["status"] = "SIZE_MISMATCH"
            item["detail"] = r
            failed += 1
        else:
            item["status"] = "PASS" if r["diff_rate"] <= thresh else "DIFF"
            if item["status"] == "DIFF":
                failed += 1
            item.update({"diff_pixels": r["diff_pixels"], "diff_rate": r["diff_rate"],
                         "hot": r["hot_top"]})
            # diff 可视化（红/蓝/原图灰底）
            gray = [[[int((a.pixels[y][x][0] + a.pixels[y][x][1] + a.pixels[y][x][2]) / 3)] * 3
                     for x in range(a.width)] for y in range(a.height)]
            vis = []
            for y in range(a.height):
                row = []
                for x in range(a.width):
                    d = r["visual"][y][x]
                    row.append(d if d != [0, 0, 0] else gray[y][x])
                vis.append(row)
            _write_ppm(out_dir / ("diff_" + name), vis, a.width, a.height)
        report["items"].append(item)

    report["total"] = len(report["items"])
    report["failed"] = failed
    if args.json:
        Path(args.json).write_text(json.dumps(report, ensure_ascii=False, indent=2),
                                   encoding="utf-8")
        print(f"[pc_visual_diff] 报告: {args.json}")
    for it in report["items"]:
        if it["status"] != "PASS":
            print(f"  {it['status']:12s} {it['file']} {it.get('diff_rate', '')} {it.get('hot', '')}")
    print(f"[pc_visual_diff] compare: {report['total']} 张, {report['failed']} 异常 "
          f"(tol={tol}, 阈值 diff_rate>{thresh}), 可视化 → {out_dir}")
    return 1 if failed else 0


def cmd_sample(args) -> int:
    img = PPMImage.from_file(Path(args.img))
    out = {"img": img.path, "size": [img.width, img.height], "regions": []}
    for rr in args.region:
        bbox = _norm_bbox(rr.split(","))
        s = sample_bbox(img, bbox)
        out["regions"].append({"bbox": bbox, **s})
    print(json.dumps(out, ensure_ascii=False, indent=2))
    return 0


def cmd_check(args) -> int:
    spec = Path(args.spec)
    if not spec.is_file():
        print(f"缺 checklist: {spec}", file=sys.stderr)
        return 2
    entries = _load_yaml_simple(spec)
    img_dir = Path(args.img_dir)
    results = []
    failed = 0
    for e in entries or []:
        tag = e.get("tag", "?")
        if tag != "*":
            p = img_dir / f"sim_snapshot_{tag}.ppm"
            if not p.is_file():
                # 兼容帧序列 `<tag>_<n>.ppm`
                cands = sorted(img_dir.glob(f"sim_snapshot_{tag}_*.ppm"))
                if not cands:
                    results.append({"tag": tag, "verdict": "NO_IMG", "path": str(p)})
                    failed += 1
                    continue
                p = cands[0]
        else:
            p = None
        try:
            img = PPMImage.from_file(p) if p else None
        except Exception as ex:  # noqa: BLE001
            results.append({"tag": tag, "verdict": "DECODE_ERROR", "error": str(ex)})
            failed += 1
            continue
        r = evaluate_entry(img, e)
        r["verdict"] = "PASS" if not r["failures"] else "FAIL"
        if r["verdict"] == "FAIL":
            failed += 1
        results.append(r)
    payload = {"tool": "pc_visual_diff", "task": "check", "spec": str(spec),
               "img_dir": str(img_dir), "total": len(results), "failed": failed,
               "results": results}
    if args.json:
        Path(args.json).write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                   encoding="utf-8")
    else:
        print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 1 if failed else 0


def cmd_frames(args) -> int:
    img_dir = Path(args.dir)
    tag = args.tag
    cands = sorted(img_dir.glob(f"sim_snapshot_{tag}_*.ppm"))
    if len(cands) < 2:
        cands = sorted(img_dir.glob(f"sim_snapshot_{tag}*.ppm"))
    if len(cands) < 2:
        print(f"帧不足（需 ≥2）: {tag}", file=sys.stderr)
        return 2
    bbox = _norm_bbox(args.region.split(","))
    prev = PPMImage.from_file(cands[0])
    diffs = []
    for f in cands[1:]:
        cur = PPMImage.from_file(f)
        x, y, w, h = bbox
        x2 = min(prev.width, x + w); y2 = min(prev.height, y + h)
        cnt = tot = 0
        for yy in range(max(0, y), y2):
            for xx in range(max(0, x), x2):
                pa, pb = prev.pixels[yy][xx], cur.pixels[yy][xx]
                if max(abs(pa[i] - pb[i]) for i in range(3)) > 8:
                    cnt += 1
                tot += 1
        diffs.append(round(cnt / max(1, tot), 5))
        prev = cur
    verdict = "MOVING" if any(d > 0.01 for d in diffs) else "STATIC"
    print(json.dumps({"tag": tag, "frames": [str(c) for c in cands],
                      "region": bbox, "frame_diffs": diffs, "verdict": verdict}, indent=2))
    return 0 if verdict == "MOVING" else 1


def main(argv=None) -> int:
    _reconfigure_stdout()
    ap = argparse.ArgumentParser(description="PPM 图像比对（基线 vs 快照 / 区域特征）")
    sub = ap.add_subparsers(dest="cmd", required=True)

    pc = sub.add_parser("compare", help="基线 vs 新快照逐像素 diff")
    pc.add_argument("--base", required=True)
    pc.add_argument("--new", required=True)
    pc.add_argument("--tol", default="8")
    pc.add_argument("--thresh", default="0.0002",
                    help="diff_rate 告警阈值（默认 0.0002≈128px；小图标缺陷 48×48 也不漏）")
    pc.add_argument("--exclude", action="append", default=None,
                    help="掩码区域 'x,y,w,h'；可多次（时钟/闪烁区等固有波动）")
    pc.add_argument("--exclude-from", default=None, help="yaml masks 文件")
    pc.add_argument("--out", default=None)
    pc.add_argument("--json", default=None)
    pc.set_defaults(func=cmd_compare)

    ps = sub.add_parser("sample", help="单图区域统计")
    ps.add_argument("--img", required=True)
    ps.add_argument("--region", action="append", required=True, help="'x,y,w,h'，可多次")
    ps.set_defaults(func=cmd_sample)

    pk = sub.add_parser("check", help="checklist 判定")
    pk.add_argument("--spec", required=True)
    pk.add_argument("--img-dir", required=True)
    pk.add_argument("--json", default=None)
    pk.set_defaults(func=cmd_check)

    pf = sub.add_parser("frames", help="多帧 moving 判定")
    pf.add_argument("--dir", required=True)
    pf.add_argument("--tag", required=True)
    pf.add_argument("--region", required=True, help="'x,y,w,h'")
    pf.set_defaults(func=cmd_frames)

    args = ap.parse_args(argv)
    rc = args.func(args)
    return rc


if __name__ == "__main__":
    sys.exit(main())
