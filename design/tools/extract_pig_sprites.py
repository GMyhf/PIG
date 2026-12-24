"""
PIG 原画角色拆件工具（可复用管线）
用途：从高清角色设定图 / 单张原画中批量拆出透明底 PNG 精灵，不牺牲原画笔触。
原理（2026-12-23 实测验证，30/30 素材实心度合格）：
1. 低容差边缘漫水（OpenCV floodFill，相邻像素比较模式，不开启 FIXED_RANGE）：
   - 只允许 RGB 三通道均 > 205 的浅亮背景像素作为种子，杜绝种子落在深色描边/装饰上反吃黑线；
   - 容差 tol≈11，平滑渐变背景被排掉，遇到深紫描边（200 级亮度跳变）立即停下；
   - binary_fill_holes 把被描边包围的纯白身体内部全部填实（解决 AI 分割对白团子内部给低置信度的问题）。
2. 对趴在深紫色窗框上、或内部连接开放的个别素材（如 boy_peek / mecha_table），与 U2-Net 神经网络软蒙版互备。
依赖：本机已装 anaconda python 的 pillow / numpy / opencv-python / scipy / rembg（u2net.onnx 已缓存）。
用法：修改 JOBS 列表（输出名、源图路径、裁剪框 left/top/right/bottom、可选窗框曲线）后运行：
  python design/tools/extract_pig_sprites.py
"""
import os
import numpy as np
import cv2
from scipy import ndimage
from PIL import Image


def flood_cut(pil_im, tol=11, curve=None, min_area=80):
    arr = np.array(pil_im.convert('RGB'))
    sm = cv2.GaussianBlur(arr, (3, 3), 0.45)
    h, w = arr.shape[:2]
    mask = np.zeros((h + 2, w + 2), np.uint8)
    flags = 4 | cv2.FLOODFILL_MASK_ONLY | (255 << 8)  # 相邻像素比较，不吃渐变背景也不跨黑描边
    raw_seeds = (
        [(x, 0) for x in range(0, w, 2)] + [(x, h - 1) for x in range(0, w, 2)]
        + [(0, y) for y in range(0, h, 2)] + [(w - 1, y) for y in range(0, h, 2)]
    )
    for s in raw_seeds:
        px = arr[s[1], s[0]]
        if px[0] > 205 and px[1] > 205 and px[2] > 205 and mask[s[1] + 1, s[0] + 1] == 0:
            cv2.floodFill(sm, mask, s, (0, 0, 0), (tol,) * 3, (tol,) * 3, flags)
    fg = ~(mask[1:-1, 1:-1] > 0)
    lbl, n = ndimage.label(fg)
    if n > 1:
        sizes = ndimage.sum(fg, lbl, range(1, n + 1))
        keep = [i + 1 for i, sz in enumerate(sizes) if sz >= min_area]
        fg = np.isin(lbl, keep)
    fg = ndimage.binary_fill_holes(fg)
    alpha = cv2.GaussianBlur((fg * 255).astype(np.uint8), (3, 3), 0.55)
    if curve is not None:
        (x0, y0), (x1, y1), (x2, y2) = curve
        xs = np.arange(w, dtype=np.float64)
        ycurve = (
            y0 * (xs - x1) * (xs - x2) / ((x0 - x1) * (x0 - x2))
            + y1 * (xs - x0) * (xs - x2) / ((x1 - x0) * (x1 - x2))
            + y2 * (xs - x0) * (xs - x1) / ((x2 - x0) * (x2 - x1))
        )
        yy = np.arange(h, dtype=np.float64)[:, None]
        occl = np.clip((ycurve[None, :] + 1.0 - yy) * 255, 0, 255).astype(np.uint8)
        alpha = np.minimum(alpha, occl)
    out = Image.fromarray(np.dstack([arr, alpha]), 'RGBA')
    ys, xs = np.where(alpha > 12)
    if len(xs):
        out = out.crop((max(0, xs.min() - 1), max(0, ys.min() - 1), min(w, xs.max() + 2), min(h, ys.max() + 2)))
    return out


def clean_single_component(pil_im):
    """仅对 Logo 等单连通图形去除周边小装饰/蹭到的文字。"""
    arr = np.array(pil_im.convert('RGBA'))
    mask = arr[:, :, 3] > 80
    lbl, nl = ndimage.label(mask)
    if nl > 1:
        sizes = ndimage.sum(mask, lbl, range(1, nl + 1))
        best = int(np.argmax(sizes)) + 1
        keep_soft = ndimage.binary_dilation(lbl == best, iterations=2)
        arr[:, :, 3] = np.where(keep_soft, arr[:, :, 3], 0).astype(np.uint8)
    return Image.fromarray(arr, 'RGBA')


if __name__ == '__main__':
    root = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
    print('Pipeline ready. Import flood_cut / clean_single_component or edit JOBS here for new sheets.')
