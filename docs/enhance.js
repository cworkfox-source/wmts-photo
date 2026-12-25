/* 影像清晰化核心：對應 OpenCV 流程
 * bilateralFilter(5,20,5) → Lanczos 放大 → LAB 的 L 通道 CLAHE(2.0, 8×8) → L 通道 unsharp(0.8, sigma=倍率)
 * 同一檔案可作為 Web Worker、一般 <script> 或 Node 模組使用。 */
(function (root) {
  'use strict';

  function reflect101(i, n) {
    if (n === 1) return 0;
    while (i < 0 || i >= n) i = i < 0 ? -i : 2 * n - 2 - i;
    return i;
  }

  // 輸入 RGBA，輸出 RGB（Uint8）
  function bilateral(src, w, h, sigmaColor, sigmaSpace) {
    const r = 2, out = new Uint8ClampedArray(w * h * 3);
    const cw = new Float32Array(766);
    for (let i = 0; i < 766; i++) cw[i] = Math.exp(-(i * i) / (2 * sigmaColor * sigmaColor));
    const dx = [], dy = [], sw = [];
    for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) {
      const d2 = x * x + y * y;
      if (d2 > r * r) continue;
      dx.push(x); dy.push(y); sw.push(Math.exp(-d2 / (2 * sigmaSpace * sigmaSpace)));
    }
    const n = dx.length, off = new Int32Array(n);
    for (let k = 0; k < n; k++) off[k] = (dy[k] * w + dx[k]) * 4;
    for (let y = 0; y < h; y++) {
      const innerY = y >= r && y < h - r;
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4, R = src[p], G = src[p + 1], B = src[p + 2];
        const inner = innerY && x >= r && x < w - r;
        let sr = 0, sg = 0, sb = 0, s = 0;
        for (let k = 0; k < n; k++) {
          const q = inner ? p + off[k]
            : (reflect101(y + dy[k], h) * w + reflect101(x + dx[k], w)) * 4;
          const a = src[q], b = src[q + 1], c = src[q + 2];
          const v = sw[k] * cw[Math.abs(a - R) + Math.abs(b - G) + Math.abs(c - B)];
          sr += a * v; sg += b * v; sb += c * v; s += v;
        }
        const o = (y * w + x) * 3;
        out[o] = sr / s; out[o + 1] = sg / s; out[o + 2] = sb / s;
      }
    }
    return out;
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

  function upscale(rgb, w, h, scale) {
    if (scale === 1) return rgb;
    const W = w * scale, H = h * scale, tx = lanczosTable(w, scale), ty = lanczosTable(h, scale);
    const out = new Uint8ClampedArray(W * H * 3);
    // 只暫存 8 列水平結果，避免手機記憶體不足
    const rows = [], tag = new Int32Array(8).fill(-1);
    for (let i = 0; i < 8; i++) rows.push(new Float32Array(W * 3));
    const getRow = (y) => {
      const slot = y & 7, row = rows[slot];
      if (tag[slot] === y) return row;
      tag[slot] = y;
      const b = y * w * 3;
      for (let x = 0; x < W; x++) {
        let r = 0, g = 0, bl = 0;
        for (let k = x * 8, e = k + 8; k < e; k++) {
          const q = b + tx.idx[k] * 3, v = tx.wt[k];
          r += rgb[q] * v; g += rgb[q + 1] * v; bl += rgb[q + 2] * v;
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
      for (let i = 0, o = y * W * 3, m = W * 3; i < m; i++, o++) {
        out[o] = r0[i] * w0 + r1[i] * w1 + r2[i] * w2 + r3[i] * w3
          + r4[i] * w4 + r5[i] * w5 + r6[i] * w6 + r7[i] * w7;
      }
    }
    return out;
  }

  function clahe(src, w, h, clip, grid) {
    let pw = w, ph = h;
    if (w % grid || h % grid) { pw = w + grid - (w % grid); ph = h + grid - (h % grid); }
    const tw = pw / grid, th = ph / grid, area = tw * th;
    const limit = Math.max(1, Math.floor((clip * area) / 256));
    const lut = new Float32Array(grid * grid * 256), hist = new Int32Array(256);
    for (let ty = 0; ty < grid; ty++) for (let tx = 0; tx < grid; tx++) {
      hist.fill(0);
      for (let y = ty * th; y < (ty + 1) * th; y++) {
        const b = reflect101(y, h) * w;
        for (let x = tx * tw; x < (tx + 1) * tw; x++) hist[src[b + (x < w ? x : reflect101(x, w))]]++;
      }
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
    const out = new Uint8ClampedArray(w * h), acc = new Float32Array(w);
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

  // sRGB ↔ Lab（D65）查表
  const LIN = new Float32Array(256), FN = 8192, FT = new Float32Array(FN + 2), GN = 8192, GT = new Uint8Array(GN + 1);
  for (let i = 0; i < 256; i++) { const c = i / 255; LIN[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); }
  for (let i = 0; i < FN + 2; i++) { const t = i / FN; FT[i] = t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116; }
  for (let i = 0; i <= GN; i++) { // 以平方根間距建表，暗部才夠精細
    const t = i / GN, c = t * t;
    GT[i] = Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055));
  }
  const f = (t) => { const u = t * FN, i = u | 0; return i >= FN ? 1 : FT[i] + (FT[i + 1] - FT[i]) * (u - i); };
  const finv = (t) => (t > 0.206893 ? t * t * t : (t - 16 / 116) / 7.787);
  const gam = (c) => (c <= 0 ? 0 : c >= 1 ? 255 : GT[(Math.sqrt(c) * GN + 0.5) | 0]);

  function enhance(rgba, w, h, opt) {
    const o = Object.assign({ scale: 2, clip: 2.0, grid: 8, amount: 0.8 }, opt);
    const W = w * o.scale, H = h * o.scale;
    const rgb = upscale(bilateral(rgba, w, h, 20, 5), w, h, o.scale);
    const L = new Uint8ClampedArray(W * H);
    for (let p = 0, q = 0; p < L.length; p++, q += 3)
      L[p] = (116 * f(0.212671 * LIN[rgb[q]] + 0.715160 * LIN[rgb[q + 1]] + 0.072169 * LIN[rgb[q + 2]]) - 16) * 2.55;
    const L2 = unsharp(clahe(L, W, H, o.clip, o.grid), W, H, o.amount, o.scale);
    const out = new Uint8ClampedArray(W * H * 4);
    for (let p = 0, q = 0, d = 0; p < L.length; p++, q += 3, d += 4) {
      const r = LIN[rgb[q]], g = LIN[rgb[q + 1]], b = LIN[rgb[q + 2]];
      const fy = f(0.212671 * r + 0.715160 * g + 0.072169 * b), ny = (L2[p] / 2.55 + 16) / 116, s = ny - fy;
      // a、b 不變：fx、fz 與 fy 同步平移
      const X = finv(f((0.412453 * r + 0.357580 * g + 0.180423 * b) / 0.950456) + s) * 0.950456;
      const Y = finv(ny);
      const Z = finv(f((0.019334 * r + 0.119193 * g + 0.950227 * b) / 1.088754) + s) * 1.088754;
      out[d] = gam(3.240479 * X - 1.537150 * Y - 0.498535 * Z);
      out[d + 1] = gam(-0.969256 * X + 1.875991 * Y + 0.041556 * Z);
      out[d + 2] = gam(0.055648 * X - 0.204043 * Y + 1.057311 * Z);
      out[d + 3] = 255;
    }
    return { data: out, width: W, height: H };
  }

  if (typeof module !== 'undefined' && module.exports) module.exports = { enhance };
  else if (typeof document === 'undefined') {
    root.onmessage = (e) => {
      const m = e.data;
      try {
        const r = enhance(new Uint8ClampedArray(m.buf), m.w, m.h, { scale: m.scale });
        root.postMessage({ id: m.id, buf: r.data.buffer, width: r.width, height: r.height }, [r.data.buffer]);
      } catch (err) { root.postMessage({ id: m.id, error: String(err) }); }
    };
  } else root.Enhance = { enhance };
})(typeof self !== 'undefined' ? self : this);
