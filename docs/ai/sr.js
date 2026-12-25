/* AI 超解析（Real-ESRGAN realesr-general-x4v3，SRVGGNetCompact）。
 * 使用者開啟選項後才載入；全程在本機 GPU（WebGL）運算，不連外、不上傳。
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
  async function init() {
    if (net) return;
    const tf = root.tf;
    let ok = false;
    try { ok = await tf.setBackend('webgl'); await tf.ready(); } catch (e) { ok = false; }
    if (!ok || tf.getBackend() !== 'webgl') throw new Error('此瀏覽器或裝置不支援 WebGL 運算');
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

  /* src：來源畫布；dst：2 倍大小的畫布（逐塊覆寫）。
   * opt.want(x, y, w, h)：是否需要該塊；opt.done：已完成的塊；opt.alive()：是否繼續；opt.step(n, total)：進度回呼 */
  async function run(src, dst, opt) {
    const w = src.width, h = src.height, out = dst.getContext('2d');
    // 邊緣以最外側像素延伸，使任何大小的畫面都能切成固定大小的塊
    const ex = document.createElement('canvas'); ex.width = w + 2 * PAD + BLOCK; ex.height = h + 2 * PAD + BLOCK;
    const cx = ex.getContext('2d', { willReadFrequently: true }), rw = ex.width - PAD - w, rh = ex.height - PAD - h;
    cx.imageSmoothingEnabled = false;
    cx.drawImage(src, PAD, PAD);
    cx.drawImage(src, 0, 0, 1, h, 0, PAD, PAD, h); cx.drawImage(src, w - 1, 0, 1, h, PAD + w, PAD, rw, h);
    cx.drawImage(ex, 0, PAD, ex.width, 1, 0, 0, ex.width, PAD); cx.drawImage(ex, 0, PAD + h - 1, ex.width, 1, 0, PAD + h, ex.width, rh);
    const list = [];
    for (let y = 0; y < h; y += STEP) for (let x = 0; x < w; x += STEP) {
      const k = x + '_' + y;
      if (!opt.done.has(k) && opt.want(x, y, Math.min(STEP, w - x), Math.min(STEP, h - y))) list.push([x, y, k]);
    }
    const far = (q) => Math.hypot(q[0] + STEP / 2 - w / 2, q[1] + STEP / 2 - h / 2);
    list.sort((a, b) => far(a) - far(b));
    let n = 0;
    for (const [x, y, k] of list) {
      const d = await block(cx.getImageData(x, y, BLOCK, BLOCK).data);
      if (!opt.alive()) return false;
      const s = STEP * 2, im = new ImageData(s, s);
      for (let j = 0, o = 0; j < s; j++) for (let i = 0, q = ((j + 2 * PAD) * BLOCK * 2 + 2 * PAD) * 3; i < s; i++, o += 4) {
        im.data[o] = d[q++] * 255; im.data[o + 1] = d[q++] * 255; im.data[o + 2] = d[q++] * 255; im.data[o + 3] = 255;
      }
      out.putImageData(im, x * 2, y * 2);
      opt.done.add(k);
      await opt.step(++n, list.length);
      if (!opt.alive()) return false;
    }
    return true;
  }
  root.AiSr = { init, run, block, BLOCK };
})(self);
