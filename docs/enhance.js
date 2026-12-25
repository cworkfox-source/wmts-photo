/* 影像清晰化核心（只處理亮度，色彩差值不變）：
 * （必要時 Lanczos 放大 2 倍）→ CLAHE(2.0, 8×8) 與原亮度混合 60% → unsharp(0.7, sigma=倍率)
 * → 亮部、暗部的調整量遞減，避免過白與死黑。
 * 對照版本為 tools/enhance.py。同一檔案可作為 Web Worker、一般 <script> 或 Node 模組使用。 */
(function (root) {
  'use strict';

  function reflect101(i, n) {
    if (n === 1) return 0;
    while (i < 0 || i >= n) i = i < 0 ? -i : 2 * n - 2 - i;
    return i;
  }

  // 與 OpenCV INTER_LANCZOS4 相同的 8 點核
  function lanczosTable(n, scale) {
    const N = n * scale, idx = new Int32Array(N * 8), wt = new Float32Array(N * 8);
    for (let i = 0; i < N; i++) {
      const f = (i + 0.5) / scale - 0.5, base = Math.floor(f), t = f - base;
      let sum = 0;
      for (let k = 0; k < 8; k++) {
        const d = t - (k - 3), pd = Math.PI * d;
        const v = Math.abs(d) < 1e-6 ? 1 : (4 * Math.sin(pd) * Math.sin(pd / 4)) / (pd * pd);
        wt[i * 8 + k] = v; sum += v;
        idx[i * 8 + k] = Math.min(n - 1, Math.max(0, base + k - 3));
      }
      for (let k = 0; k < 8; k++) wt[i * 8 + k] /= sum;
    }
    return { idx, wt };
  }

  function upscale(rgba, w, h, scale) { // RGBA → RGBA
    const W = w * scale, H = h * scale, tx = lanczosTable(w, scale), ty = lanczosTable(h, scale);
    const out = new Uint8ClampedArray(W * H * 4);
    // 只暫存 8 列水平結果，避免手機記憶體不足
    const rows = [], tag = new Int32Array(8).fill(-1);
    for (let i = 0; i < 8; i++) rows.push(new Float32Array(W * 3));
    const getRow = (y) => {
      const slot = y & 7, row = rows[slot];
      if (tag[slot] === y) return row;
      tag[slot] = y;
      const b = y * w * 4;
      for (let x = 0; x < W; x++) {
        let r = 0, g = 0, bl = 0;
        for (let k = x * 8, e = k + 8; k < e; k++) {
          const q = b + tx.idx[k] * 4, v = tx.wt[k];
          r += rgba[q] * v; g += rgba[q + 1] * v; bl += rgba[q + 2] * v;
        }
        row[x * 3] = r; row[x * 3 + 1] = g; row[x * 3 + 2] = bl;
      }
      return row;
    };
    for (let y = 0; y < H; y++) {
      const k = y * 8, r = [];
      for (let j = 0; j < 8; j++) r.push(getRow(ty.idx[k + j]));
      const [r0, r1, r2, r3, r4, r5, r6, r7] = r, t = ty.wt;
      const w0 = t[k], w1 = t[k + 1], w2 = t[k + 2], w3 = t[k + 3];
      const w4 = t[k + 4], w5 = t[k + 5], w6 = t[k + 6], w7 = t[k + 7];
      const src = Math.floor(y / scale) * w;
      for (let i = 0, o = y * W * 4, m = W * 3, c = 0; i < m; i++, o++) {
        out[o] = r0[i] * w0 + r1[i] * w1 + r2[i] * w2 + r3[i] * w3
          + r4[i] * w4 + r5[i] * w5 + r6[i] * w6 + r7[i] * w7;
        if (++c === 3) { c = 0; o++; out[o] = rgba[(src + Math.floor((o >> 2) % W / scale)) * 4 + 3]; }
      }
    }
    return out;
  }

  function clahe(src, w, h, clip, grid, rgba) { // rgba 用於略過尚未載入（透明）的區域
    let pw = w, ph = h;
    if (w % grid || h % grid) { pw = w + grid - (w % grid); ph = h + grid - (h % grid); }
    const tw = pw / grid, th = ph / grid;
    const lut = new Float32Array(grid * grid * 256), hist = new Int32Array(256);
    for (let ty = 0; ty < grid; ty++) for (let tx = 0; tx < grid; tx++) {
      hist.fill(0);
      let area = 0;
      for (let y = ty * th; y < (ty + 1) * th; y++) {
        const b = reflect101(y, h) * w;
        for (let x = tx * tw; x < (tx + 1) * tw; x++) {
          const q = b + (x < w ? x : reflect101(x, w));
          if (rgba[q * 4 + 3]) { hist[src[q]]++; area++; }
        }
      }
      if (area < 64) { for (let i = 0, o = (ty * grid + tx) * 256; i < 256; i++) lut[o + i] = i; continue; }
      const limit = Math.max(1, Math.floor((clip * area) / 256));
      let clipped = 0;
      for (let i = 0; i < 256; i++) if (hist[i] > limit) { clipped += hist[i] - limit; hist[i] = limit; }
      const batch = Math.floor(clipped / 256);
      let residual = clipped - batch * 256;
      for (let i = 0; i < 256; i++) hist[i] += batch;
      if (residual) {
        const step = Math.max(1, Math.floor(256 / residual));
        for (let i = 0; i < 256 && residual > 0; i += step, residual--) hist[i]++;
      }
      let sum = 0;
      const o = (ty * grid + tx) * 256;
      for (let i = 0; i < 256; i++) { sum += hist[i]; lut[o + i] = Math.min(255, Math.round((sum * 255) / area)); }
    }
    const out = new Uint8ClampedArray(w * h);
    const x1 = new Int32Array(w), x2 = new Int32Array(w), xa = new Float32Array(w);
    for (let x = 0; x < w; x++) {
      const f = x / tw - 0.5, i = Math.floor(f);
      xa[x] = f - i; x1[x] = Math.max(0, i) * 256; x2[x] = Math.min(grid - 1, i + 1) * 256;
    }
    for (let y = 0; y < h; y++) {
      const f = y / th - 0.5, i = Math.floor(f), ya = f - i;
      const r1 = Math.max(0, i) * grid * 256, r2 = Math.min(grid - 1, i + 1) * grid * 256;
      for (let x = 0, p = y * w; x < w; x++, p++) {
        const v = src[p], a = xa[x];
        out[p] = (lut[r1 + x1[x] + v] * (1 - a) + lut[r1 + x2[x] + v] * a) * (1 - ya)
          + (lut[r2 + x1[x] + v] * (1 - a) + lut[r2 + x2[x] + v] * a) * ya;
      }
    }
    return out;
  }

  function unsharp(src, w, h, amount, sigma) {
    const r = Math.round(sigma * 6 + 1) >> 1, k = new Float32Array(r + 1);
    let s = 0;
    for (let i = 0; i <= r; i++) { k[i] = Math.exp(-(i * i) / (2 * sigma * sigma)); s += i ? 2 * k[i] : k[i]; }
    for (let i = 0; i <= r; i++) k[i] /= s;
    const n = 2 * r + 1, rows = [], tag = new Int32Array(n).fill(-1);
    for (let i = 0; i < n; i++) rows.push(new Float32Array(w));
    const getRow = (y) => {
      const slot = y % n, row = rows[slot];
      if (tag[slot] === y) return row;
      tag[slot] = y;
      const b = y * w;
      for (let x = 0; x < w; x++) {
        let v = src[b + x] * k[0];
        if (x >= r && x < w - r) for (let i = 1; i <= r; i++) v += (src[b + x - i] + src[b + x + i]) * k[i];
        else for (let i = 1; i <= r; i++) v += (src[b + reflect101(x - i, w)] + src[b + reflect101(x + i, w)]) * k[i];
        row[x] = v;
      }
      return row;
    };
    const out = new Float32Array(w * h), acc = new Float32Array(w);
    for (let y = 0; y < h; y++) {
      acc.fill(0);
      for (let i = -r; i <= r; i++) {
        const row = getRow(reflect101(y + i, h)), c = k[Math.abs(i)];
        for (let x = 0; x < w; x++) acc[x] += row[x] * c;
      }
      for (let x = 0, p = y * w; x < w; x++, p++) out[p] = src[p] * (1 + amount) - acc[x] * amount;
    }
    return out;
  }

  function enhance(rgba, w, h, opt) {
    const o = Object.assign({ scale: 1, clip: 2.0, grid: 8, mix: 0.6, amount: 0.7 }, opt);
    const W = w * o.scale, H = h * o.scale, n = W * H;
    const out = o.scale === 1 ? rgba : upscale(rgba, w, h, o.scale); // 1 倍時就地修改，省記憶體
    const Y = new Uint8Array(n), T = new Float32Array(n);
    for (let p = 0, q = 0; p < n; p++, q += 4) Y[p] = out[q] * 0.299 + out[q + 1] * 0.587 + out[q + 2] * 0.114 + 0.5;
    const C = clahe(Y, W, H, o.clip, o.grid, out);
    for (let p = 0; p < n; p++) T[p] = Y[p] * (1 - o.mix) + C[p] * o.mix;
    const U = unsharp(T, W, H, o.amount, o.scale), up = new Float32Array(256), dn = new Float32Array(256);
    for (let i = 0; i < 256; i++) { up[i] = Math.min(1, (255 - i) / 90); dn[i] = Math.min(1, i / 60); }
    for (let p = 0, q = 0; p < n; p++, q += 4) {
      const y = Y[p], e = U[p] - y, d = e > 0 ? e * up[y] : e * dn[y];
      out[q] += d; out[q + 1] += d; out[q + 2] += d;
    }
    return { data: out, width: W, height: H };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { enhance };
  else if (typeof document === 'undefined') {
    root.onmessage = (e) => {
      const m = e.data;
      try {
        const r = enhance(new Uint8ClampedArray(m.buf), m.w, m.h, Object.assign({ scale: m.scale }, m.opt));
        root.postMessage({ id: m.id, buf: r.data.buffer, width: r.width, height: r.height }, [r.data.buffer]);
      } catch (err) { root.postMessage({ id: m.id, error: String(err) }); }
    };
  } else root.Enhance = { enhance };
})(typeof self !== 'undefined' ? self : this);
