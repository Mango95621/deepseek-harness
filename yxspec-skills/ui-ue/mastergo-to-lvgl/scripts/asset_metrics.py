#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""素材度量公共库（素材库去重契约的判据实现）。

判据与阈值的权威定义见 `references/asset-dedup.md`。本模块只提供**度量**，
不做判定策略；判定阈值可被各脚本用 CLI 覆盖。

三个易错点在本模块里被固化（改这里就等于改全链路口径）：
  1. 只在 alpha > ALPHA_TH 的位置比颜色（透明区 RGB 是垃圾数据）
  2. 取【三通道平均】均差，**不是**逐像素跨通道 max 再平均
  3. 跨画布比 alpha 前先 `crop_to_bbox()`（否则留白会拉低均值、得出反结论）

依赖：numpy、Pillow。
"""

import hashlib
import os

import numpy as np
from PIL import Image

# ── 判据常量（契约 §1.2）──────────────────────────────────────────────
ALPHA_TH = 128      # alpha 掩码阈值
IOU_MIN = 0.85      # 形状同一
INK_MIN = 20        # 掩码交集绝对下限（px）—— 同尺寸**判定**用（契约 §1.2 第 2 条）
INK_MIN_CROSS = 8   # 跨尺寸**候选**检测用的交集下限 —— 候选检测偏召回，故比判定宽松
MD_MAX = 2.0        # 交集内三通道平均 RGB 均差上限（**是 2 不是 3**，见契约 §2.1）
MD_MAX_CROSS = 4.0  # 跨尺寸**候选**检测的宽松阈值（仅候选，判等价见契约 §2.2）
UNIFORM_STD = 2.0   # 掩码内单通道标准差低于此值 → 判「单色」（退化件，契约 §2.2）


def md5_of(path):
    """文件逐字节 md5。第一层判据：相等即判同一素材，不设任何阈值。"""
    with open(path, "rb") as fh:
        return hashlib.md5(fh.read()).hexdigest()


class Asset(object):
    """一件素材的度量快照。"""

    __slots__ = ("path", "name", "w", "h", "md5", "md5_px",
                 "rgb", "alpha", "ink", "bytes")

    def __init__(self, path, keep_pixels=True):
        self.path = path
        self.name = os.path.basename(path)
        im = Image.open(path).convert("RGBA")
        self.w, self.h = im.size
        self.bytes = os.path.getsize(path)
        self.md5 = md5_of(path)
        # 像素级 md5：与文件 md5 不同（编码差异不影响它）
        self.md5_px = hashlib.md5(im.tobytes()).hexdigest()
        if keep_pixels:
            arr = np.asarray(im)
            self.rgb = np.asarray(im.convert("RGB")).astype(np.float64)
            self.alpha = arr[:, :, 3].astype(np.float64)
            self.ink = int((self.alpha > ALPHA_TH).sum())
        else:
            self.rgb = self.alpha = None
            self.ink = -1

    @property
    def size(self):
        return (self.w, self.h)

    def cropped(self):
        """返回裁到 alpha bbox 的 (rgb, alpha)。跨画布比 alpha 前必须先做这一步。"""
        return crop_to_bbox(self.rgb, self.alpha)

    def __repr__(self):
        return "<Asset %s %dx%d ink=%d>" % (self.name, self.w, self.h, self.ink)


def crop_to_bbox(rgb, alpha, th=ALPHA_TH):
    """按 alpha > th 的 bbox 裁剪。无墨迹时原样返回。"""
    ys, xs = np.where(alpha > th)
    if ys.size == 0:
        return rgb, alpha
    y0, y1 = int(ys.min()), int(ys.max()) + 1
    x0, x1 = int(xs.min()), int(xs.max()) + 1
    return rgb[y0:y1, x0:x1], alpha[y0:y1, x0:x1]


def iou(mask_a, mask_b):
    """alpha 掩码 IoU。"""
    union = int((mask_a | mask_b).sum())
    if union == 0:
        return 0.0
    return float((mask_a & mask_b).sum()) / union


def masked_mean_diff(rgb_a, rgb_b, inter):
    """交集内【三通道平均】RGB 均差。

    注意：先对通道取均值再对像素取均值（axis=2 后 .mean()），
    **不是**逐像素取跨通道 max 再平均 —— 后者会把差异放大得不成比例。
    """
    d = np.abs(rgb_a - rgb_b).mean(axis=2)
    return float(d[inter].mean())


def compare_pair(a, b, iou_min=IOU_MIN, md_max=MD_MAX, ink_min=INK_MIN,
                 crop=False):
    """同尺寸两件素材的同一性判定（契约 §1.2 第 1~3 条）。

    返回 dict(md, iou, inter_px) 命中即判同一；不命中返回 None。
    第 4 条（退化件须「声明尺寸 == 素材尺寸」）由调用方在退化场景自行施加 ——
    本函数无法知道元素表声明尺寸。
    """
    if a.size != b.size:
        raise ValueError("compare_pair 要求同尺寸；跨尺寸请用 compare_cross()")
    ra, aa = (a.cropped() if crop else (a.rgb, a.alpha))
    rb, ab = (b.cropped() if crop else (b.rgb, b.alpha))
    if crop and ra.shape != rb.shape:
        return None
    ma, mb = aa > ALPHA_TH, ab > ALPHA_TH
    v_iou = iou(ma, mb)
    if v_iou < iou_min:
        return None
    inter = ma & mb
    n_inter = int(inter.sum())
    n_min = min(int(ma.sum()), int(mb.sum()))
    # 第 2 条：不是只在几个像素上撞巧
    if n_inter < 0.5 * n_min or n_inter < ink_min:
        return None
    md = masked_mean_diff(ra, rb, inter)
    if md >= md_max:
        return None
    return {"md": round(md, 3), "iou": round(v_iou, 3), "inter_px": n_inter}


def compare_cross(a, b, iou_min=0.90, md_max=MD_MAX_CROSS, ink_min=INK_MIN_CROSS):
    """跨尺寸**候选**检测 —— 把两件都归一到较小者的尺寸后比。

    ⚠ 契约 §2.2：跨尺寸比对是**退化度量**，只可用于「找候选」，
    **不可用于「判等价」**。单色 / 宽度 < 3px / 无内部结构者尤其会退化成
    md=0.00 / IoU=1.00（任何同色同形件都如此）。
    """
    if a.size == b.size:
        return None
    want = a.size if a.w * a.h <= b.w * b.h else b.size

    def _norm(asset):
        rgb = Image.fromarray(asset.rgb.astype(np.uint8)).resize(want, Image.LANCZOS)
        al = np.asarray(Image.fromarray(asset.alpha.astype(np.uint8))
                        .resize(want, Image.LANCZOS)).astype(np.float64)
        return np.asarray(rgb).astype(np.float64), al

    ra, aa = _norm(a)
    rb, ab = _norm(b)
    ma, mb = aa > ALPHA_TH, ab > ALPHA_TH
    v_iou = iou(ma, mb)
    if v_iou < iou_min:
        return None
    inter = ma & mb
    n_inter = int(inter.sum())
    n_min = min(int(ma.sum()), int(mb.sum()))
    if n_inter < 0.4 * n_min or n_inter < ink_min:
        return None
    md = masked_mean_diff(ra, rb, inter)
    if md >= md_max:
        return None
    return {"md": round(md, 3), "iou": round(v_iou, 3),
            "size_a": a.size, "size_b": b.size, "inter_px": n_inter}


def load_assets(assets_dir, keep_pixels=True):
    """读取素材目录下全部 PNG（按文件名排序）。"""
    out = []
    for fn in sorted(os.listdir(assets_dir)):
        if not fn.lower().endswith(".png"):
            continue
        out.append(Asset(os.path.join(assets_dir, fn), keep_pixels=keep_pixels))
    return out


def degenerate_reason(asset, max_width=3, uniform_std=UNIFORM_STD):
    """退化件预判 —— 返回原因字符串，非退化返回 None。

    契约 §2.2：这类件上**掩码均差不可作判据**，必须叠加尺寸保真 tiebreak。
    三种形态都要识别，缺一个就会漏放行一批假阳性：

      ① 掩码为空（含 alpha 全 <= 阈值的**低不透明度件**，如半透明轨道/遮罩）
      ② 细条：bbox 宽或高 < max_width（1px 白条缩放到 1xN 后都是同一条白线）
      ③ **单色**：掩码内 RGB 标准差 < uniform_std（纯色填充条也满足"均差≈0"，
         但它与细条是同一类退化，**只按宽度判会漏掉它**）

    第 ③ 条是实测补的：`bar_vol_fill_4`(227x48) 与 `bar_vol_fill_80`(198x48)
    都是纯色填充条，归一后 md=0.02 —— 宽度判据看不出问题，单色判据能。
    """
    if asset.alpha is None:
        return None
    ys, xs = np.where(asset.alpha > ALPHA_TH)
    if xs.size == 0:
        return "mask-empty(alpha 全 <= %d，含低不透明度件)" % ALPHA_TH
    bw = int(xs.max()) - int(xs.min()) + 1
    bh = int(ys.max()) - int(ys.min()) + 1
    if bw < max_width or bh < max_width:
        return "thin(%dx%d)" % (bw, bh)
    rgb = asset.rgb[ys, xs]
    if float(rgb.std(axis=0).max()) < uniform_std:
        return "uniform-color(std=%.2f)" % float(rgb.std(axis=0).max())
    return None


def is_degenerate(asset, max_width=3, uniform_std=UNIFORM_STD):
    """退化件判定的布尔包装，详见 degenerate_reason()。"""
    return degenerate_reason(asset, max_width, uniform_std) is not None
