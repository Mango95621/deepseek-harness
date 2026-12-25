# -*- coding: utf-8 -*-
"""§8.13-3 压平层裁切：把 UI 元素从「整块不透明裁切」改为「本层墨迹 + 解预乘得 alpha」。

原理：设设计帧像素 P 由元素 (C, a) 以正常混合叠在同位背景 B 上：
      P = a·C + (1-a)·B
本工具已知 B（= 场景层，已把 UI 元素区抹平），反解：
      a = clamp( max_c (P_c - B_c)/(255 - B_c), 0, 1 )
      C = (P - (1-a)·B) / a
如此得到的素材**只含本层墨迹**，不含烘进去的下层背景；重新按同一位背景合成时
逐像素还原 P（恒等），而放在任何其他背景上也语义正确（不会出现矩形色块）。
"""
import numpy as np
from PIL import Image

EPS = 1e-3


def unpremultiply(P, B):
    """P/B: float HxWx3 -> RGBA uint8 image（本层墨迹 + alpha）"""
    denom = np.maximum(255.0 - B, 1.0)
    a = np.clip(((P - B) / denom).max(axis=2), 0.0, 1.0)
    safe = a > EPS
    C = np.zeros_like(P)
    aa = a[..., None]
    idx = safe
    C[idx] = np.clip((P[idx] - (1.0 - aa[idx]) * B[idx]) / aa[idx], 0.0, 255.0)
    rgba = np.dstack([C, a * 255.0])
    return Image.fromarray(np.clip(rgba + 0.5, 0, 255).astype(np.uint8), 'RGBA')


def check_roundtrip(P, B, rgba, name=''):
    """量化误差：量化后的 (C,a) 复合回去 vs 原始 P"""
    r = np.asarray(rgba, dtype=np.float32)
    C, a = r[:, :, :3], (r[:, :, 3:4] / 255.0)
    recomposed = a * C + (1.0 - a) * B
    err = np.abs(recomposed - P).mean()
    return round(float(err), 4)
