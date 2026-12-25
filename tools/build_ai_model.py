"""把 Real-ESRGAN 的 realesr-general-x4v3 權重轉成網站用的 docs/ai/model.js。

  1. 從 https://github.com/xinntao/Real-ESRGAN/releases/tag/v0.2.5.0 下載
     realesr-general-x4v3.pth 與 realesr-general-wdn-x4v3.pth（BSD-3-Clause）
  2. python tools/build_ai_model.py realesr-general-x4v3.pth realesr-general-wdn-x4v3.pth

兩份權重各取 50%（等同官方參數 -dn 0.5）。原模型為 4 倍輸出；網站只需 2 倍，
故將最後一層每 2×2 個次像素平均，直接輸出 2 倍，結果等同 4 倍後再縮半。
"""
import base64, collections, io, pickle, sys, zipfile
from pathlib import Path
import numpy as np


def load(path):
    z = zipfile.ZipFile(path)
    pre = z.namelist()[0].split("/")[0]

    class Safe(pickle.Unpickler):  # 只允許重建張量，不執行檔案內其他程式
        def find_class(self, module, name):
            if name == "_rebuild_tensor_v2":
                return lambda st, off, size, stride, *a: np.lib.stride_tricks.as_strided(st[off:], size, [x * 4 for x in stride]).copy()
            if name == "OrderedDict":
                return collections.OrderedDict
            if name == "FloatStorage":
                return "f4"
            raise ValueError(f"不允許的類別 {module}.{name}")

        def persistent_load(self, s):
            return np.frombuffer(z.read(f"{pre}/data/{s[2]}"), s[1])

    return Safe(io.BytesIO(z.read(pre + "/data.pkl"))).load()["params"]


def merged(a, b):
    a, b = load(a), load(b)
    p = {k: a[k] * 0.5 + b[k] * 0.5 for k in a}
    last = max(int(k.split(".")[1]) for k in p)
    for n in ("weight", "bias"):
        v = p[f"body.{last}.{n}"]
        v = v.reshape(3, 2, 2, 2, 2, *v.shape[1:]).mean((2, 4))  # 色, y, x
        p[f"body.{last}.{n}"] = np.moveaxis(v, 0, 2).reshape(12, *v.shape[3:])  # 改為 tfjs depthToSpace 的 (y, x, 色)
    return p, last


if __name__ == "__main__":
    p, last = merged(*sys.argv[1:3])
    out = []
    for i in range(last + 1):
        w = p[f"body.{i}.weight"]
        out.append((w.transpose(2, 3, 1, 0) if w.ndim == 4 else w).astype("<f2").tobytes())
        if w.ndim == 4:
            out.append(p[f"body.{i}.bias"].astype("<f2").tobytes())
    raw = b"".join(out)
    dst = Path(__file__).resolve().parent.parent / "docs/ai/model.js"
    dst.write_text("/* realesr-general-x4v3（Real-ESRGAN，BSD-3-Clause，見 LICENSE-Real-ESRGAN），由 tools/build_ai_model.py 產生 */\n"
                   f'self.AI_MODEL="{base64.b64encode(raw).decode()}";\n')
    print(dst, dst.stat().st_size, "bytes；層數", last + 1)
