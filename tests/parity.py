"""比對網頁版（enhance.js）與 OpenCV 版的輸出差異。執行：python tests/parity.py"""
import subprocess, sys, tempfile
from pathlib import Path
import cv2
import numpy as np
ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tools"))
from enhance import enhance

JS = """const fs=require('fs');const {enhance}=require(process.argv[1]);const [,,i,o,w,h,s]=process.argv;
const r=enhance(new Uint8ClampedArray(fs.readFileSync(i)),+w,+h,{scale:+s});fs.writeFileSync(o,r.data)"""
rng = np.random.default_rng(1)
for w, h, scale in ((400, 320, 2), (391, 277, 2), (300, 200, 1)):
    img = np.full((h, w, 3), (70, 95, 85), np.uint8)
    for _ in range(90):
        x, y = int(rng.integers(0, w)), int(rng.integers(0, h))
        cv2.rectangle(img, (x, y), (x + int(rng.integers(5, 60)), y + int(rng.integers(5, 60))), rng.integers(20, 235, 3).tolist(), -1)
    img = cv2.GaussianBlur(img, (0, 0), 1.5)
    img = np.clip(img + rng.normal(0, 4, img.shape), 0, 255).astype(np.uint8)
    with tempfile.TemporaryDirectory() as d:
        i, o = Path(d, "i"), Path(d, "o")
        i.write_bytes(cv2.cvtColor(img, cv2.COLOR_BGR2RGBA).tobytes())
        subprocess.run(["node", "-e", JS, str(ROOT / "docs/enhance.js"), str(i), str(o), str(w), str(h), str(scale)], check=True)
        js = np.frombuffer(o.read_bytes(), np.uint8).reshape(h * scale, w * scale, 4)
    d = np.abs(cv2.cvtColor(js, cv2.COLOR_RGBA2BGR).astype(int) - enhance(img, scale))
    print(f"{w}x{h} x{scale}: 平均差 {d.mean():.3f}、99.9 百分位 {np.percentile(d, 99.9):.0f}、最大 {d.max()}（0–255）")
    assert d.mean() < 0.5 and np.percentile(d, 99.9) <= 3
print("通過")
