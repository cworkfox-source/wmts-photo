/* AI 超解析（Real-ESRGAN realesr-general-x4v3，SRVGGNetCompact）。
 * 使用者開啟選項後才載入；全程在本機 GPU（WebGPU 或 WebGL）運算，不連外、不上傳。
 * 權重以 <script> 載入，網頁的 connect-src 'none' 因此不必放寬。 */
(function (root) {
  'use strict';
  const BLOCK = 192, PAD = 24, STEP = BLOCK - 2 * PAD; // 每塊四周留 24 像素重疊，避免接縫
  let net = null;

  function half(bytes) {
    const h = new Uint16Array(bytes.buffer), f = new Float32Array(h.length);
    for (let i = 0; i < h.length; i++) {
      const s = h[i] & 0x8000 ? -1 : 1, e = (h[i] >> 10) & 31, m = h[i] & 1023;
      f[i] = s * (e ? Math.pow(2, e - 15) * (1 + m / 1024) : Math.pow(2, -14) * (m / 1024));
    }
    return f;
  }
  async function init(prefer) {
    if (net) return;
    const tf = root.tf;
    // WebGPU 較快，優先使用；不支援時改用較普及的 WebGL
    let ok = false;
    for (const name of prefer || ['webgpu', 'webgl']) {
      if (name === 'webgpu' && !(root.navigator.gpu && await root.navigator.gpu.requestAdapter().catch(() => null))) continue;
      try { if (await tf.setBackend(name)) { await tf.ready(); ok = tf.getBackend() === name; } } catch (e) { ok = false; }
      if (ok) break;
    }
    if (!ok) throw new Error('此瀏覽器或裝置不支援 WebGPU 或 WebGL 運算');
    const bin = atob(root.AI_MODEL), b = new Uint8Array(bin.length);
    for (let i = 0; i < b.length; i++) b[i] = bin.charCodeAt(i);
    root.AI_MODEL = null;
    const w = half(b), layers = [];
    let p = 0;
    const take = (shape) => { const n = shape.reduce((a, c) => a * c, 1), t = tf.tensor(w.subarray(p, p + n), shape); p += n; return t; };
    for (let i = 0; i <= 32; i++) {
      layers.push({ k: take([3, 3, i ? 64 : 3, 64]), b: take([64]) });
      layers.push({ a: take([64]) });
    }
    layers.push({ k: take([3, 3, 64, 12]), b: take([12]) });
    if (p !== w.length) throw new Error('模型檔不完整');
    net = layers;
  }
  // rgba：BLOCK×BLOCK；回傳 2 倍大小的 RGB（0–1）
  async function block(rgba) {
    const tf = root.tf, f = new Float32Array(BLOCK * BLOCK * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4) { f[j++] = rgba[i] / 255; f[j++] = rgba[i + 1] / 255; f[j++] = rgba[i + 2] / 255; }
    const y = tf.tidy(() => {
      const x = tf.tensor4d(f, [1, BLOCK, BLOCK, 3]);
      let t = x;
      for (const l of net) { // 逐層釋放中間結果，否則一塊就要 500 MB 以上的 GPU 記憶體
        const u = tf.tidy(() => (l.a ? tf.prelu(t, l.a) : tf.add(tf.conv2d(t, l.k, 1, 'same'), l.b)));
        if (t !== x) t.dispose();
        t = u;
      }
      return tf.clipByValue(tf.add(tf.depthToSpace(t, 2, 'NHWC'), tf.image.resizeNearestNeighbor(x, [BLOCK * 2, BLOCK * 2])), 0, 1);
    });
    try { return await y.data(); } finally { y.dispose(); }
  }

  // 算過的區塊以全球像素座標為鍵保留，移動地圖時直接沿用
  const cache = new Map();
  /* src：來源畫布，左上角的全球像素座標為 (sx, sy)，範圍應不小於畫面。
   * view：畫面範圍 { x, y, w, h }（全球像素）；dst：2 倍大小的畫面畫布。
   * opt.want(x, y, w, h)：該塊（畫面座標）是否看得到；opt.alive()：是否繼續；
   * opt.ready(cached, total)：沿用的塊已畫上；opt.step(n, total)：每算完一塊 */
  async function run(src, sx, sy, view, dst, opt) {
    const w = src.width, h = src.height, out = dst.getContext('2d'), list = [];
    let cached = 0;
    for (let y = Math.floor(view.y / STEP) * STEP; y < view.y + view.h; y += STEP) for (let x = Math.floor(view.x / STEP) * STEP; x < view.x + view.w; x += STEP) {
      const k = opt.level + '_' + x + '_' + y, hit = cache.get(k), px = x - view.x, py = y - view.y;
      if (hit) { out.putImageData(hit, px * 2, py * 2); cache.delete(k); cache.set(k, hit); cached++; }
      else if (opt.want(px, py, STEP, STEP)) list.push({ x, y, px, py, k });
    }
    await opt.ready(cached, list.length);
    if (!list.length || !opt.alive()) return opt.alive();
    // 邊緣以最外側像素延伸，使任何大小的畫面都能切成固定大小的塊
    const M = BLOCK, ex = document.createElement('canvas'); ex.width = w + 2 * M; ex.height = h + 2 * M;
    const cx = ex.getContext('2d', { willReadFrequently: true });
    cx.imageSmoothingEnabled = false;
    cx.drawImage(src, M, M);
    cx.drawImage(src, 0, 0, 1, h, 0, M, M, h); cx.drawImage(src, w - 1, 0, 1, h, M + w, M, M, h);
    cx.drawImage(ex, 0, M, ex.width, 1, 0, 0, ex.width, M); cx.drawImage(ex, 0, M + h - 1, ex.width, 1, 0, M + h, ex.width, M);
    const far = (q) => Math.hypot(q.px + STEP / 2 - view.w / 2, q.py + STEP / 2 - view.h / 2);
    list.sort((a, b) => far(a) - far(b));
    let n = 0;
    for (const q of list) {
      const lx = q.x - sx - PAD, ly = q.y - sy - PAD;
      const d = await block(cx.getImageData(lx + M, ly + M, BLOCK, BLOCK).data);
      const s = STEP * 2, im = new ImageData(s, s);
      for (let j = 0, o = 0; j < s; j++) for (let i = 0, c = ((j + 2 * PAD) * BLOCK * 2 + 2 * PAD) * 3; i < s; i++, o += 4) {
        im.data[o] = d[c++] * 255; im.data[o + 1] = d[c++] * 255; im.data[o + 2] = d[c++] * 255; im.data[o + 3] = 255;
      }
      if (lx >= 0 && ly >= 0 && lx + BLOCK <= w && ly + BLOCK <= h) { // 用到延伸像素的邊緣塊不保留
        cache.set(q.k, im);
        if (cache.size > 80) cache.delete(cache.keys().next().value);
      }
      if (!opt.alive()) return false;
      out.putImageData(im, q.px * 2, q.py * 2);
      await opt.step(++n, list.length);
      if (!opt.alive()) return false;
    }
    return true;
  }
  root.AiSr = { init, run, block, BLOCK, backend: () => root.tf.getBackend() };
})(self);
