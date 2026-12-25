"""下載指定範圍的正射影像並清晰化（網頁清晰化的 OpenCV 對照版本）。

用法：
  pip install opencv-python-headless numpy
  python tools/enhance.py 西經度 南緯度 東經度 北緯度 [--zoom 20] [--out 輸出檔名前綴]
  python tools/enhance.py --image 輸入圖檔 [--out 輸出檔名前綴]

依範圍下載時，輸出 *_raw.png、*_enhanced.png 與 .pgw（EPSG:3857），可直接加入 QGIS。
"""
import argparse
import math
import sys
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import cv2
import numpy as np

URL = "https://wmts.nlsc.gov.tw/wmts/PHOTO2/default/EPSG:3857/{z}/{y}/{x}"
HALF = math.pi * 6378137


def enhance(bgr, scale=1, clip=2.0, mix=0.6, amount=0.7):
    if scale != 1:
        bgr = cv2.resize(bgr, None, fx=scale, fy=scale, interpolation=cv2.INTER_LANCZOS4)
    y8 = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
    y = y8.astype(np.float32)
    t = y * (1 - mix) + cv2.createCLAHE(clip, (8, 8)).apply(y8) * mix
    k = 6 * scale + 1
    d = t + amount * (t - cv2.GaussianBlur(t, (k, k), scale)) - y
    # 亮部、暗部的調整量遞減，避免過白與死黑
    d = np.where(d > 0, d * np.minimum(1, (255 - y) / 90), d * np.minimum(1, y / 60))
    return np.clip(np.rint(bgr + d[..., None]), 0, 255).astype(np.uint8)


def lonlat_to_px(lon, lat, z):
    n = 256 * 2**z
    return (lon + 180) / 360 * n, (1 - math.asinh(math.tan(math.radians(lat))) / math.pi) / 2 * n


def fetch(z, x, y):
    req = urllib.request.Request(URL.format(z=z, x=x, y=y), headers={"User-Agent": "wmts-photo-enhance"})
    with urllib.request.urlopen(req, timeout=30) as r:
        img = cv2.imdecode(np.frombuffer(r.read(), np.uint8), cv2.IMREAD_COLOR)
    if img is None:
        raise ValueError("回應不是影像")
    return img


def save(path, img):  # cv2.imwrite 在 Windows 不支援中文路徑
    path.write_bytes(cv2.imencode(".png", img)[1].tobytes())


def main():
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("bbox", nargs="*", type=float, help="西經度 南緯度 東經度 北緯度")
    p.add_argument("--image")
    p.add_argument("--zoom", type=int, default=20)
    p.add_argument("--out", default="photo")
    a = p.parse_args()
    out = Path(a.out)
    if a.image:
        img = cv2.imdecode(np.fromfile(a.image, np.uint8), cv2.IMREAD_COLOR)
        if img is None:
            sys.exit("無法讀取圖檔")
        save(out.with_name(out.name + "_enhanced.png"), enhance(img))
        return
    if len(a.bbox) != 4:
        p.error("需要四個座標值，或使用 --image")
    w, s, e, n = a.bbox
    x0, y0 = map(math.floor, lonlat_to_px(w, n, a.zoom))
    x1, y1 = map(math.ceil, lonlat_to_px(e, s, a.zoom))
    if not (0 < x1 - x0 <= 8192 and 0 < y1 - y0 <= 8192):
        sys.exit("範圍錯誤或過大（單邊上限 8192 像素），請縮小範圍或降低 --zoom")
    tx0, ty0 = x0 // 256, y0 // 256
    tiles = [(x, y) for y in range(ty0, (y1 - 1) // 256 + 1) for x in range(tx0, (x1 - 1) // 256 + 1)]
    canvas = np.zeros((((y1 - 1) // 256 + 1 - ty0) * 256, ((x1 - 1) // 256 + 1 - tx0) * 256, 3), np.uint8)
    with ThreadPoolExecutor(4) as pool:
        for (x, y), t in zip(tiles, pool.map(lambda q: fetch(a.zoom, *q), tiles)):
            canvas[(y - ty0) * 256:(y - ty0 + 1) * 256, (x - tx0) * 256:(x - tx0 + 1) * 256] = t
    raw = canvas[y0 - ty0 * 256:y1 - ty0 * 256, x0 - tx0 * 256:x1 - tx0 * 256]
    res = 2 * HALF / (256 * 2**a.zoom)
    for name, img, r in (("raw", raw, res), ("enhanced", enhance(raw), res)):
        save(out.with_name(f"{out.name}_{name}.png"), img)
        left, top = -HALF + x0 * res, HALF - y0 * res
        out.with_name(f"{out.name}_{name}.pgw").write_text(
            "\n".join(f"{v:.10f}" for v in (r, 0, 0, -r, left + r / 2, top - r / 2)) + "\n")
        print(out.with_name(f"{out.name}_{name}.png"), img.shape[1], "x", img.shape[0])


if __name__ == "__main__":
    main()
