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
    js, ref = cv2.cvtColor(js, cv2.COLOR_RGBA2BGR), enhance(img, scale)
    rgb = np.abs(js.astype(int) - ref)
    light = np.abs(cv2.cvtColor(js, cv2.COLOR_BGR2LAB)[..., 0].astype(int) - cv2.cvtColor(ref, cv2.COLOR_BGR2LAB)[..., 0])
    print(f"{w}x{h} x{scale}: RGB 平均差 {rgb.mean():.2f}、最大 {rgb.max()}；亮度平均差 {light.mean():.2f}、99.9 百分位 {np.percentile(light, 99.9):.0f}（0–255）")
    # 各階段單獨比對差異至多 1 階；此處殘差來自 L 取整後被 CLAHE 放大，以及 OpenCV 對 a、b 的 8 位元量化
    assert rgb.mean() < 1.5 and np.percentile(light, 99.9) <= 12
print("通過")
