(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const TILE = 'https://wmts.nlsc.gov.tw/wmts/PHOTO2/default/EPSG:3857/{z}/{y}/{x}';
  const MAX_NATIVE = 20; // 2026-12-25 實測：第 20 級有影像，第 21 級回傳空白
  const RETINA = window.devicePixelRatio >= 1.5 ? 1 : 0; // 高解析螢幕改抓細一級的圖磚
  const url = (z, x, y) => TILE.replace('{z}', z).replace('{y}', y).replace('{x}', x);

  const map = L.map('map', { zoomControl: false, maxZoom: 22, minZoom: 7, attributionControl: false }).setView([23.7, 120.9], 8);
  L.control.zoom({ position: 'topleft', zoomInTitle: '放大', zoomOutTitle: '縮小' }).addTo(map);
  L.control.scale({ imperial: false, position: 'bottomleft' }).addTo(map);
  L.control.attribution({ prefix: false, position: 'bottomleft' }).addTo(map);
  map.createPane('enh').style.zIndex = 250;
  map.createPane('std').style.zIndex = 240; // 開啟 AI 時，供左側對照的一般清晰化
  map.createPane('cad').style.zIndex = 450;
  map.getPane('cad').style.pointerEvents = 'none';

  const state = { mode: 'cmp', cors: null, split: 0.5 };
  function status(t, warn) { $('status').textContent = t; $('status').classList.toggle('warn', !!warn); }

  /* ---------- 圖磚 ---------- */
  function loadImg(src, cors, ms) {
    return new Promise((ok, no) => {
      const im = new Image();
      const t = setTimeout(() => { im.src = ''; no(new Error('timeout')); }, ms || 15000);
      if (cors) im.crossOrigin = 'anonymous';
      im.onload = () => { clearTimeout(t); ok(im); };
      im.onerror = () => { clearTimeout(t); no(new Error('load')); };
      im.src = src;
    });
  }
  function tileLayer(pane) {
    return L.tileLayer(TILE, {
      pane, maxZoom: 22, minZoom: 7, tileSize: 256 >> RETINA, zoomOffset: RETINA, maxNativeZoom: MAX_NATIVE - RETINA,
      crossOrigin: state.cors ? 'anonymous' : false, attribution: '正射影像：內政部國土測繪中心',
    });
  }

  // 畫布圖層：沿用 ImageOverlay 的定位與縮放動畫
  const CanvasOverlay = L.ImageOverlay.extend({
    initialize(bounds, options) { this._canvas = document.createElement('canvas'); L.ImageOverlay.prototype.initialize.call(this, '', bounds, options); },
    _initImage() {
      this._image = this._canvas;
      L.DomUtil.addClass(this._image, 'leaflet-image-layer');
      if (this._zoomAnimated) L.DomUtil.addClass(this._image, 'leaflet-zoom-animated');
      if (this.options.className) L.DomUtil.addClass(this._image, this.options.className);
    },
  });
  const nowhere = L.latLngBounds([0, 0], [0.001, 0.001]);

  /* ---------- 清晰化 ---------- */
  const enhLayer = new CanvasOverlay(nowhere, { pane: 'enh', className: 'enh-canvas' });
  const stdLayer = new CanvasOverlay(nowhere, { pane: 'std', className: 'enh-canvas' });
  let worker = null, job = 0, timer = 0;
  const waiting = new Map();
  try {
    worker = new Worker('enhance.js');
    worker.onmessage = (e) => { const f = waiting.get(e.data.id); waiting.delete(e.data.id); if (f) f(e.data); };
    worker.onerror = () => { worker = null; for (const f of waiting.values()) f({ error: 'worker' }); waiting.clear(); };
  } catch (e) { worker = null; } // 以 file:// 開啟時改在主執行緒計算

  // grab() 取得像素；資料直接移交 Worker 不複製，失敗時才重取
  function runEnhance(id, grab, scale, opt) {
    const local = () => { const i = grab(), r = Enhance.enhance(i.data, i.width, i.height, Object.assign({ scale }, opt)); return { buf: r.data.buffer, width: r.width, height: r.height }; };
    if (!worker) return new Promise((r) => setTimeout(() => r(local()), 0));
    return new Promise((r) => {
      const i = grab(), key = id + ':' + (++seq);
      waiting.set(key, (m) => r(m.error === 'worker' ? local() : m));
      worker.postMessage({ id: key, buf: i.data.buffer, w: i.width, h: i.height, scale, opt }, [i.data.buffer]);
    });
  }
  let seq = 0;

  // 最近用過的圖磚留在記憶體，平移、返回時不必重抓
  const cache = new Map();
  function cachedTile(z, x, y) {
    const k = z + '/' + y + '/' + x;
    let p = cache.get(k);
    if (p) cache.delete(k);
    else { p = loadImg(url(z, x, y), true); p.catch(() => cache.delete(k)); }
    cache.set(k, p);
    if (cache.size > 120) cache.delete(cache.keys().next().value);
    return p;
  }
  let pending = new Set(); // 精細圖磚下載中；移動地圖時取消，讓出頻寬
  const fineCache = new Map(); // 已下載的精細圖磚；平移時沿用，只補新露出的部分
  function fineTile(z, x, y) {
    const im = new Image(); im.crossOrigin = 'anonymous'; pending.add(im);
    return new Promise((ok, no) => { im.onload = () => {
      pending.delete(im); fineCache.set(z + '/' + y + '/' + x, im);
      if (fineCache.size > 400) fineCache.delete(fineCache.keys().next().value);
      ok(im);
    }; im.onerror = () => { pending.delete(im); no(new Error('load')); }; im.src = url(z, x, y); });
  }
  // 某區塊（畫面座標）是否看得到清晰化影像：排除比對線左側與控制面板遮住的部分
  function seen(l, t, r, b) {
    const s = map.getSize(), p = $('panel').getBoundingClientRect();
    if (r <= (state.mode === 'cmp' ? s.x * state.split : 0) || b <= 0 || l >= s.x || t >= s.y) return false;
    return !(l >= p.left && Math.min(r, s.x) <= p.right && t >= p.top && Math.min(b, s.y) <= p.bottom);
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function enhanceView() {
    if (!state.cors || state.mode === 'raw') return;
    const id = job, t0 = performance.now(), zoom = map.getZoom(), sz = Math.min(MAX_NATIVE, zoom + RETINA), k = Math.pow(2, sz - zoom);
    const pb = map.getPixelBounds(), n = Math.pow(2, sz);
    const x0 = Math.floor(pb.min.x * k), y0 = Math.max(0, Math.floor(pb.min.y * k));
    const x1 = Math.ceil(pb.max.x * k), y1 = Math.min(n * 256, Math.ceil(pb.max.y * k));
    const w = x1 - x0, h = y1 - y0;
    if (w < 8 || h < 8) return;
    // 只有影像像素明顯少於螢幕像素時才放大；其餘放大了螢幕也顯示不出來
    const scale = (window.devicePixelRatio || 1) / k >= 1.9 && w * h * 4 <= 14e6 ? 2 : 1;
    const bounds = L.latLngBounds(map.unproject([x0, y0], sz), map.unproject([x1, y1], sz));
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const cx = cv.getContext('2d', { willReadFrequently: true });
    let calc = 0;
    async function show(layer = enhLayer, from = cx, sc = scale, opt = undefined) {
      const t = performance.now(), r = await runEnhance(id, () => from.getImageData(0, 0, from.canvas.width, from.canvas.height), sc, opt);
      if (id !== job) return false;
      if (r.error) throw new Error(r.error);
      calc = performance.now() - t;
      const c = layer._canvas; c.width = r.width; c.height = r.height;
      c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(r.buf), r.width, r.height), 0, 0);
      layer.setBounds(bounds);
      if (!map.hasLayer(layer)) layer.addTo(map);
      return true;
    }
    // 依序走訪某層級涵蓋畫面的圖磚；q＝該層級相對 sz 的倍數
    const eachTile = (z, q, fn) => {
      const out = [], s = 256 / q;
      for (let ty = Math.floor(y0 / s); ty * s < y1; ty++) for (let tx = Math.floor(x0 / s); tx * s < x1; tx++) out.push(fn(tx, ty, tx * s - x0, ty * s - y0, s));
      return out;
    };
    const sec = (v) => (v / 1000).toFixed(1) + ' 秒';
    status('清晰化處理中…');
    try {
      // 第一階段：用畫面已載入的圖磚，盡快顯示
      let got = 0, miss = 0;
      const jobs = eachTile(sz, 1, (tx, ty, px, py, s) => cachedTile(sz, tx, ty).then(
        (im) => { cx.drawImage(im, px, py, s, s); got++; },
        () => cachedTile(sz - 1, tx >> 1, ty >> 1).then( // 缺圖時以上一級的四分之一補上
          (im) => { cx.drawImage(im, (tx & 1) * 128, (ty & 1) * 128, 128, 128, px, py, s, s); got++; }, () => { miss++; })));
      const all = Promise.all(jobs);
      let ready = false; all.then(() => { ready = true; });
      await Promise.race([all, sleep(400)]);
      if (id !== job) return;
      if (!ready && got >= jobs.length / 2) await show(); // 網路慢時先處理已到的部分
      await all;
      if (id !== job) return;
      if (!got) { hideEnh(); status('此範圍或此縮放層級取不到影像，請稍後再試或縮小地圖。', true); return; }
      const wantFine = sz < MAX_NATIVE && zoom >= 14 && $('fine').checked, list = [];
      if (wantFine) eachTile(sz + 1, 2, (tx, ty, px, py, s) => {
        const im = fineCache.get((sz + 1) + '/' + ty + '/' + tx);
        if (im) cx.drawImage(im, px, py, s, s);
        else if (seen(px / k, py / k, (px + s) / k, (py + s) / k)) list.push([tx, ty, px, py, s]);
      });
      const load = performance.now() - t0;
      const useAi = aiReady() && !miss, keep = useAi && ai.shown; // 已在顯示 AI 時，先保留舊結果
      $('aihint').hidden = aiZoomOk();
      if (!keep) aiShown(false);
      if (!await show(keep ? stdLayer : enhLayer)) return;
      const first = performance.now() - t0, lack = miss ? '；' + miss + ' 張圖磚缺漏' : '';
      state.timing = { load, enhance: calc, total: first, w, h, scale };
      const msg = '清晰化完成 ' + sec(first) + '（運算 ' + sec(calc) + '，影像第 ' + sz + ' 級' + (zoom + RETINA > MAX_NATIVE ? '，已達影像最細層級' : '') + '）';
      // 第二階段：改抓細一級的真實影像，縮到相同大小
      if (useAi) { await runAi(id, sz, { x: x0, y: y0, w, h }, cv, show, sec, keep); return; }
      aiShown(false);
      if (!wantFine) { status(msg + lack, miss > 0); return; }
      if (!list.length) { state.fine = { total: first, enhance: calc, tiles: 0 }; status('精細影像完成 ' + sec(first) + '（取自第 ' + (sz + 1) + ' 級，運算 ' + sec(calc) + '）' + lack, miss > 0); return; }
      status(msg + '，載入精細影像…');
      await sleep(150);
      if (id !== job) return;
      let fine = 0, shown = 0, finished = false;
      const far = (q) => Math.hypot(q[2] + 64 - w / 2, q[3] + 64 - h / 2);
      list.sort((p, q) => far(p) - far(q)); // 由畫面中心向外
      const rest = Promise.all(list.map(([tx, ty, px, py, s]) => fineTile(sz + 1, tx, ty).then((im) => { cx.drawImage(im, px, py, s, s); fine++; }, () => {}))).then(() => { finished = true; });
      while (!finished) { // 尚未到齊前，每 0.8 秒先更新已到的部分
        await Promise.race([rest, sleep(800)]);
        if (id !== job) return;
        if (!finished && fine > shown) {
          shown = fine;
          if (!await show()) return;
          state.partial = state.partial || performance.now() - t0;
          status(msg + '，載入精細影像… ' + fine + '/' + list.length);
        }
      }
      if (!fine) { status(msg + lack, miss > 0); return; }
      if (!await show()) return;
      state.fine = { total: performance.now() - t0, enhance: calc, tiles: list.length };
      status('精細影像完成 ' + sec(state.fine.total) + '（取自第 ' + (sz + 1) + ' 級，運算 ' + sec(calc) + '）' + lack, miss > 0);
    } catch (e) {
      if (id === job) { hideEnh(); status('清晰化失敗，目前顯示原始影像。', true); }
    }
  }
  function hideEnh() { for (const l of [enhLayer, stdLayer]) if (map.hasLayer(l)) map.removeLayer(l); aiShown(false); }

  /* ---------- AI 超解析（選用） ---------- */
  const ai = { on: false, ready: false };
  // 只在已是最細層級、且影像像素明顯少於螢幕像素時使用；否則有更細的真實影像可用
  const aiZoomOk = () => { const k = Math.pow(2, MAX_NATIVE - map.getZoom()); return k <= 1 && (window.devicePixelRatio || 1) / k >= 1.9; };
  const aiReady = () => ai.on && ai.ready && aiZoomOk();
  function aiShown(v) {
    $('aibadge').hidden = !v || state.mode === 'raw';
    $('tagR').textContent = v ? 'AI 推測' : '清晰化';
    $('tagL').textContent = v && $('left').value === 'std' ? '清晰化' : '原始';
    map.getPane('std').style.display = v && state.mode !== 'raw' && $('left').value === 'std' ? '' : 'none';
    ai.shown = v;
  }
  async function runAi(id, sz, view, src, show, sec, keep) {
    const t = performance.now(), s = map.getSize(), r = s.x / view.w;
    const c = document.createElement('canvas'); c.width = view.w * 2; c.height = view.h * 2;
    const out = c.getContext('2d', { willReadFrequently: true }); out.imageSmoothingQuality = 'high'; out.drawImage(src, 0, 0, c.width, c.height);
    const paint = async () => { // 色調與一般清晰化一致；AI 已銳化，不再加銳利化
      if (!await show(enhLayer, out, 1, { amount: 0 })) return false;
      aiShown(true); return true;
    };
    try {
      if (!keep && !await show(stdLayer)) return;
      // 來源取整張圖磚：畫面邊緣的塊才有真實的鄰近像素，結果也才能沿用
      const tx0 = Math.floor(view.x / 256), ty0 = Math.floor(view.y / 256), tx1 = Math.ceil((view.x + view.w) / 256), ty1 = Math.ceil((view.y + view.h) / 256);
      const full = document.createElement('canvas'); full.width = (tx1 - tx0) * 256; full.height = (ty1 - ty0) * 256;
      const fx = full.getContext('2d'), jobs = [];
      for (let y = ty0; y < ty1; y++) for (let x = tx0; x < tx1; x++) jobs.push(cachedTile(sz, x, y).then((im) => fx.drawImage(im, (x - tx0) * 256, (y - ty0) * 256)));
      await Promise.all(jobs);
      let last = 0, fresh = 0;
      const ok = await AiSr.run(full, tx0 * 256, ty0 * 256, view, c, {
        level: sz, alive: () => id === job,
        want: (x, y, bw, bh) => seen(x * r, y * r, (x + bw) * r, (y + bh) * r),
        ready: async (cached, total) => { fresh = total; if (cached || !total) await paint(); if (total && id === job) status('AI 超解析運算中… 0/' + total + ' 塊'); },
        step: async (n, total) => { // 第一塊立即顯示，之後約每秒更新
          if (n === total || performance.now() - last > 1000) { await paint(); last = performance.now(); }
          if (id === job) status('AI 超解析運算中… ' + n + '/' + total + ' 塊');
        },
      });
      if (!ok || id !== job) return;
      state.ai = { total: performance.now() - t, blocks: fresh, backend: AiSr.backend() };
      status('AI 超解析完成 ' + sec(state.ai.total) + '（新算 ' + fresh + ' 塊，' + (state.ai.backend === 'webgpu' ? 'WebGPU' : 'WebGL') + '；推測細節，非真實影像）');
    } catch (e) {
      if (id !== job) return;
      aiOff('AI 超解析失敗，已改回一般清晰化。可能是顯示晶片或記憶體不足。');
    }
  }
  function aiOff(msg) { ai.on = false; $('ai').checked = false; $('aibox').hidden = true; aiShown(false); schedule(); if (msg) { setTimeout(() => { $('aierr').textContent = msg; $('aierr').hidden = false; }, 0); } }
  const script = (src) => new Promise((ok, no) => { const e = document.createElement('script'); e.src = src; e.onload = ok; e.onerror = () => no(new Error('模型檔下載失敗，請檢查網路')); document.head.append(e); });
  let loading = null;
  $('ai').onchange = async () => {
    $('aierr').hidden = true;
    ai.on = $('ai').checked; $('aibox').hidden = !ai.on; $('aihint').hidden = aiZoomOk();
    if (!ai.on) { aiShown(false); if (map.hasLayer(stdLayer)) map.removeLayer(stdLayer); schedule(); return; }
    if (!state.cors) { aiOff('影像服務不允許讀取像素，無法使用 AI 超解析。'); return; }
    if (!ai.ready) {
      cancel(); status('下載 AI 模型（約 3 MB，僅第一次）…');
      try {
        loading = loading || (async () => { await script('vendor/tfjs/tf-core.min.js'); await script('vendor/tfjs/tf-backend-webgl.min.js'); if (navigator.gpu) await script('vendor/tfjs/tf-backend-webgpu.min.js'); await script('ai/model.js'); await script('ai/sr.js'); await AiSr.init(); })();
        await loading; ai.ready = true;
      } catch (e) { loading = null; aiOff('無法啟用 AI 超解析：' + e.message); return; }
    }
    schedule();
  };
  $('left').onchange = () => aiShown(!!ai.shown);
  $('aizoom').onclick = () => { let z = map.getZoom(); while (z < 22 && !((window.devicePixelRatio || 1) / Math.pow(2, MAX_NATIVE - z) >= 1.9 && z >= MAX_NATIVE)) z++; map.setZoom(z); };
  function cancel() { job++; clearTimeout(timer); for (const im of pending) { im.onload = im.onerror = null; im.src = ''; } pending = new Set(); }
  function schedule() { cancel(); timer = setTimeout(enhanceView, 60); }

  function clip() {
    const p = map.getPane('enh');
    p.style.display = state.mode === 'raw' ? 'none' : '';
    p.style.opacity = $('strength').value / 100;
    const s = map.getSize(), x = state.mode === 'cmp' ? s.x * state.split : 0;
    const a = map.containerPointToLayerPoint([x, 0]), b = map.containerPointToLayerPoint([s.x, s.y]);
    p.style.clip = state.mode === 'cmp' ? 'rect(' + [a.y, b.x, b.y, a.x].join('px,') + 'px)' : '';
    $('swipe').style.left = s.x * state.split + 'px';
    $('swipe').setAttribute('aria-valuenow', Math.round(state.split * 100));
  }
  function setMode(m) {
    state.mode = m;
    for (const b of document.querySelectorAll('[data-mode]')) b.setAttribute('aria-pressed', String(b.dataset.mode === m));
    $('swipe').hidden = m !== 'cmp';
    aiShown(!!ai.shown);
    clip();
    if (m === 'raw') { cancel(); if (state.cors) status('顯示原始影像'); } else if (state.cors) schedule();
  }
  for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
  $('strength').oninput = clip;
  $('fine').onchange = schedule;
  const sw = $('swipe');
  const setSplit = (v) => { state.split = Math.min(0.97, Math.max(0.03, v)); clip(); };
  sw.onpointerdown = (e) => { sw.setPointerCapture(e.pointerId); e.preventDefault(); sw.focus({ preventScroll: true }); };
  sw.onpointermove = (e) => { if (sw.hasPointerCapture(e.pointerId)) setSplit(e.clientX / map.getSize().x); };
  sw.onpointerup = sw.onkeyup = schedule; // 比對線移動後補上新露出的精細影像
  sw.onkeydown = (e) => { const d = { ArrowLeft: -0.02, ArrowRight: 0.02 }[e.key]; if (d) { setSplit(state.split + d); e.preventDefault(); } };
  map.on('move zoomend resize', clip);
  map.on('moveend resize', schedule);
  if (window.ResizeObserver) { // 面板收合後，補上原本被遮住的部分
    let last = 0;
    new ResizeObserver(() => { const h = $('panel').offsetHeight; if (h < last - 60) schedule(); last = h; }).observe($('panel'));
  }

  /* ---------- 地籍圖 ---------- */
  const cad = { features: [], raw: [], sel: null, tm2: false, notes: [], bad: 0, empty: 0, bounds: null, names: [] };
  const cadLayer = new CanvasOverlay(nowhere, { pane: 'cad' });
  const NAME = '\u0000name';
  const labelOf = (f) => ($('field').value === NAME ? f.name : f.props[$('field').value]) || '';

  // 轉為 0–1 的 Web Mercator，繪圖時只需乘加
  function project() {
    const lon0 = +$('lon0').value;
    let X0 = Infinity, Y0 = Infinity, X1 = -Infinity, Y1 = -Infinity;
    cad.outside = 0;
    for (const f of cad.features) {
      let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      f.geo = f.parts.map((p) => ({ type: p.type, rings: p.rings.map((r) => {
        const o = new Float64Array(r.length);
        for (let i = 0; i < r.length; i += 2) {
          let lon = r[i], lat = r[i + 1];
          if (f.tm2) [lon, lat] = Kml.tm2ToLonLat(lon, lat, lon0);
          lat = Math.max(-85, Math.min(85, lat));
          const s = Math.sin(lat * Math.PI / 180);
          const x = o[i] = lon / 360 + 0.5, y = o[i + 1] = 0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI);
          if (x < a) a = x; if (y < b) b = y; if (x > c) c = x; if (y > d) d = y;
        }
        return o;
      }) }));
      f.box = [a, b, c, d];
      const sw2 = toLL(a, d);
      if (sw2.lng < 117 || sw2.lng > 124 || sw2.lat < 20 || sw2.lat > 27) { cad.outside++; continue; }
      X0 = Math.min(X0, a); Y0 = Math.min(Y0, b); X1 = Math.max(X1, c); Y1 = Math.max(Y1, d);
    }
    cad.bounds = X0 < Infinity ? L.latLngBounds(toLL(X0, Y1), toLL(X1, Y0)) : null;
  }
  const toLL = (x, y) => L.latLng(Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180 / Math.PI, (x - 0.5) * 360);

  function trace(cx, f, S, ox, oy) {
    for (const p of f.geo) for (const r of p.rings) {
      if (p.type === 'point') { const x = r[0] * S - ox, y = r[1] * S - oy; cx.moveTo(x + 4, y); cx.arc(x, y, 4, 0, 7); continue; }
      let lx = r[0] * S - ox, ly = r[1] * S - oy;
      cx.moveTo(lx, ly);
      for (let i = 2, n = r.length; i < n; i += 2) {
        const x = r[i] * S - ox, y = r[i + 1] * S - oy;
        if (i < n - 2 && Math.abs(x - lx) < 0.7 && Math.abs(y - ly) < 0.7) continue;
        cx.lineTo(x, y); lx = x; ly = y;
      }
      if (p.type === 'polygon') cx.closePath();
    }
  }
  function draw() {
    if (!cad.features.length || !$('show').checked) { if (map.hasLayer(cadLayer)) map.removeLayer(cadLayer); return; }
    const z = map.getZoom(), S = 256 * Math.pow(2, z), pb = map.getPixelBounds(), pad = 80;
    const ox = pb.min.x - pad, oy = pb.min.y - pad, w = pb.max.x + pad - ox, h = pb.max.y + pad - oy;
    const dpr = Math.min(2, window.devicePixelRatio || 1), c = cadLayer._canvas;
    c.width = w * dpr; c.height = h * dpr;
    const cx = c.getContext('2d'); cx.scale(dpr, dpr); cx.lineJoin = 'round';
    const a = ox / S, b = oy / S, d = (ox + w) / S, e = (oy + h) / S;
    const vis = cad.features.filter((f) => f.box[0] <= d && f.box[2] >= a && f.box[1] <= e && f.box[3] >= b);
    const lw = +$('width').value * (z < 16 ? 0.5 : 1), dots = [];
    const big = [];
    for (const f of vis) {
      if ((f.box[2] - f.box[0]) * S < 1.5 && (f.box[3] - f.box[1]) * S < 1.5 && f.geo[0].type !== 'point') dots.push(f);
      else big.push(f);
    }
    // 分批描邊：單一路徑過大時，瀏覽器描邊時間會暴增
    const strokeAll = (style, width) => {
      cx.strokeStyle = style; cx.lineWidth = width;
      for (let i = 0; i < big.length; i += 100) {
        cx.beginPath();
        for (let j = i; j < Math.min(big.length, i + 100); j++) trace(cx, big[j], S, ox, oy);
        cx.stroke();
      }
    };
    if (z >= 16) strokeAll('rgba(0,0,0,.6)', lw + 2);
    strokeAll($('color').value, lw);
    cx.fillStyle = $('color').value;
    for (const f of dots) cx.fillRect(f.box[0] * S - ox, f.box[1] * S - oy, 1.5, 1.5);
    if (cad.sel && vis.includes(cad.sel)) {
      cx.beginPath(); trace(cx, cad.sel, S, ox, oy);
      cx.fillStyle = 'rgba(255,90,20,.25)'; if (cad.sel.geo[0].type !== 'line') cx.fill('evenodd');
      cx.strokeStyle = '#ff5a14'; cx.lineWidth = lw + 2; cx.stroke();
    }
    if (z >= 17) {
      cx.font = '600 13px "PingFang TC","Microsoft JhengHei",sans-serif'; cx.textAlign = 'center'; cx.textBaseline = 'middle';
      cx.lineWidth = 3; cx.strokeStyle = 'rgba(0,0,0,.8)'; cx.fillStyle = '#fff';
      const used = new Set();
      for (const f of vis) {
        const t = labelOf(f); if (!t) continue;
        const pt = f.geo[0].type === 'point', tw = cx.measureText(t).width;
        if (!pt && (f.box[2] - f.box[0]) * S < tw * 0.8 && z < 21) continue;
        const [mx, my] = center(f), x = mx * S - ox, y = my * S - oy - (pt ? 14 : 0);
        const g0 = Math.floor((x - tw / 2) / 20), g1 = Math.floor((x + tw / 2) / 20), gy = Math.floor(y / 18);
        let hit = false;
        for (let g = g0; g <= g1; g++) if (used.has(g + '_' + gy)) hit = true;
        if (hit) continue;
        for (let g = g0; g <= g1; g++) used.add(g + '_' + gy);
        cx.strokeText(t, x, y); cx.fillText(t, x, y);
      }
    }
    cadLayer.setBounds(L.latLngBounds(map.unproject([ox, oy + h], z), map.unproject([ox + w, oy], z)));
    if (!map.hasLayer(cadLayer)) cadLayer.addTo(map);
  }
  // 面積形心；落在圖形外（凹形）時改用水平掃描線的最寬段中點
  function center(f) {
    if (f.c) return f.c;
    const g = f.geo[0], r = g.rings[0], x0 = r[0], y0 = r[1];
    let A = 0, X = 0, Y = 0;
    if (g.type === 'polygon') for (let i = 0; i + 3 < r.length; i += 2) {
      const ax = r[i] - x0, ay = r[i + 1] - y0, bx = r[i + 2] - x0, by = r[i + 3] - y0, k = ax * by - bx * ay;
      A += k; X += (ax + bx) * k; Y += (ay + by) * k;
    }
    let c = A ? [x0 + X / (3 * A), y0 + Y / (3 * A)] : [(f.box[0] + f.box[2]) / 2, (f.box[1] + f.box[3]) / 2];
    if (g.type === 'point') c = [x0, y0];
    else if (g.type === 'polygon' && !inside(g, c[0], c[1])) {
      const xs = [];
      for (const q of g.rings) for (let i = 0; i + 3 < q.length; i += 2)
        if ((q[i + 1] > c[1]) !== (q[i + 3] > c[1])) xs.push(q[i] + (c[1] - q[i + 1]) * (q[i + 2] - q[i]) / (q[i + 3] - q[i + 1]));
      xs.sort((p, q) => p - q);
      let best = 0;
      for (let i = 0; i + 1 < xs.length; i += 2) if (xs[i + 1] - xs[i] > best) { best = xs[i + 1] - xs[i]; c = [(xs[i] + xs[i + 1]) / 2, c[1]]; }
    }
    return (f.c = c);
  }
  function inside(g, x, y) {
    let v = false;
    for (const r of g.rings) for (let i = 0, j = r.length - 2; i < r.length; j = i, i += 2)
      if ((r[i + 1] > y) !== (r[j + 1] > y) && x < (r[j] - r[i]) * (y - r[i + 1]) / (r[j + 1] - r[i + 1]) + r[i]) v = !v;
    return v;
  }
  function pick(ll) {
    const S = 256 * Math.pow(2, map.getZoom()), p = map.project(ll), x = p.x / S, y = p.y / S, tol = 10 / S;
    let near = null, nd = tol;
    for (const f of cad.features) {
      if (x < f.box[0] - tol || x > f.box[2] + tol || y < f.box[1] - tol || y > f.box[3] + tol) continue;
      for (const g of f.geo) {
        if (g.type === 'polygon') { if (inside(g, x, y)) return f; continue; }
        for (const r of g.rings) for (let i = 0; i < r.length; i += 2) {
          const j = Math.min(i + 2, r.length - 2), dx = r[j] - r[i], dy = r[j + 1] - r[i + 1], l = dx * dx + dy * dy;
          const t = l ? Math.max(0, Math.min(1, ((x - r[i]) * dx + (y - r[i + 1]) * dy) / l)) : 0;
          const D = Math.hypot(x - r[i] - t * dx, y - r[i + 1] - t * dy);
          if (D < nd) { nd = D; near = f; }
        }
      }
    }
    return near;
  }
  function select(f) {
    cad.sel = f;
    const box = $('info'); box.hidden = !f; box.textContent = '';
    if (f) {
      const t = document.createElement('strong'); t.textContent = labelOf(f) || f.name || '（未命名）'; box.append(t);
      const dl = document.createElement('dl');
      const rows = Object.assign({ 來源檔: f.src }, f.props);
      for (const k of Object.keys(rows)) {
        const dt = document.createElement('dt'), dd = document.createElement('dd');
        dt.textContent = k; dd.textContent = rows[k]; dl.append(dt, dd);
      }
      if (dl.children.length) box.append(dl);
      fold(false); box.scrollIntoView({ block: 'nearest' });
    }
    draw();
  }

  function refresh(fit) {
    project();
    const keys = new Map(), old = $('field').value;
    let named = 0;
    for (const f of cad.features) { if (f.name) named++; for (const k in f.props) if (f.props[k]) keys.set(k, (keys.get(k) || 0) + 1); }
    $('field').textContent = '';
    const add = (v, t) => { const o = document.createElement('option'); o.value = v; o.textContent = t; $('field').append(o); };
    add(NAME, '名稱（name）');
    for (const k of keys.keys()) add(k, k);
    const guess = [...keys.keys()].find((k) => /地號|landno|land_no|parcel/i.test(k));
    $('field').value = old && (old === NAME || keys.has(old)) ? old : named || !guess ? NAME : guess;
    $('tm2row').hidden = !cad.tm2;
    $('cad').hidden = !cad.features.length;
    $('cadinfo').textContent = [(cad.names.length > 3 ? cad.names.slice(0, 3).join('、') + ' 等 ' + cad.names.length + ' 個檔案' : cad.names.join('、')) + '：共 ' + cad.features.length.toLocaleString() + ' 筆圖形',
      cad.tm2 && '座標不是經緯度，判定為 TWD97 TM2，已轉換；若位置偏移請檢查中央經線或原始坐標系統',
      cad.outside && '⚠ ' + cad.outside + ' 筆不在臺灣範圍，可能是坐標系統或經緯度順序有誤',
      cad.bad && '⚠ ' + cad.bad + ' 筆格式錯誤，未載入',
      cad.empty && cad.empty + ' 筆沒有可繪製的圖形，已略過', ...cad.notes].filter(Boolean).join('\n');
    if (fit && cad.bounds) fitAll(); 
    draw();
  }
  function fitAll() {
    if (!cad.bounds) return;
    const wide = window.innerWidth > 640, p = $('panel').getBoundingClientRect();
    map.fitBounds(cad.bounds, { maxZoom: 20, animate: false, paddingTopLeft: [20, 20], paddingBottomRight: wide ? [p.width + 30, 20] : [20, p.height + 10] });
  }
  function append(r, name) {
    for (const f of r.features) { f.tm2 = r.tm2; f.src = name; cad.features.push(f); }
    cad.tm2 = cad.tm2 || r.tm2; cad.bad += r.bad; cad.empty += r.empty; cad.names.push(name);
    for (const n of r.notes) if (!cad.notes.includes(n)) cad.notes.push(n);
  }
  function clearCad() {
    Object.assign(cad, { features: [], sel: null, tm2: false, notes: [], bad: 0, empty: 0, names: [] });
    select(null); refresh(false);
  }
  $('file').onchange = async (e) => {
    const files = [...e.target.files]; e.target.value = '';
    if (!files.length) return;
    if (cad.demo) { clearCad(); cad.demo = false; }
    const errs = []; let ok = 0;
    for (const f of files) {
      try {
        status('讀取 ' + f.name + '…');
        const r = await Kml.readFile(f, (p) => status('讀取 ' + f.name + '… ' + Math.round(p * 100) + '%'));
        if (!r.features.length) throw new Error(['沒有可套疊的向量圖形', ...r.notes].join('；'));
        append(r, f.name); ok++;
      } catch (x) { errs.push(f.name + '：' + (x && x.message || x)); }
    }
    if (ok) refresh(true);
    if (errs.length) { cancel(); status('無法載入 ' + errs.join('；'), true); }
    else { status('地籍圖載入完成'); schedule(); }
  };
  $('demo').onclick = async () => {
    clearCad(); cad.demo = true;
    const at = map.getZoom() >= 15 ? map.getCenter() : L.latLng(23.0, 120.22), dx = 0.0003, dy = 0.00022;
    let s = '<kml xmlns="http://www.opengis.net/kml/2.2"><Document>';
    for (let j = 0; j < 6; j++) for (let i = 0; i < 6; i++) {
      const p = (u, v) => (at.lng + (u - 3) * dx + (v - 3) * dx * 0.12).toFixed(7) + ',' + (at.lat + (v - 3) * dy).toFixed(7);
      s += '<Placemark><name>示範-' + (j * 6 + i + 1) + '</name><ExtendedData><Data name="備註"><value>虛構資料，非真實地籍</value></Data></ExtendedData><Polygon><outerBoundaryIs><LinearRing><coordinates>'
        + [p(i, j), p(i + 1, j), p(i + 1, j + 1), p(i, j + 1), p(i, j)].join(' ') + '</coordinates></LinearRing></outerBoundaryIs></Polygon></Placemark>';
    }
    append(await Kml.parseKml(s + '</Document></kml>'), '示範地籍（虛構）'); refresh(true);
  };
  for (const id of ['show', 'color', 'width']) $(id).oninput = draw;
  $('field').onchange = () => select(cad.sel);
  $('lon0').onchange = () => { for (const f of cad.features) f.c = null; refresh(true); };
  $('fit').onclick = fitAll;
  $('clear').onclick = clearCad;
  $('find').onsubmit = (e) => {
    e.preventDefault();
    const q = $('q').value.trim(); if (!q) return;
    let hits = cad.features.filter((g) => labelOf(g) === q);
    if (!hits.length) hits = cad.features.filter((g) => labelOf(g).includes(q));
    const f = hits[(hits.indexOf(cad.sel) + 1) % hits.length]; // 地號會跨段重複，再按一次看下一筆
    if (!f) { status('找不到「' + q + '」', true); return; }
    $('q').blur(); select(f);
    if (hits.length > 1) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = '符合 ' + hits.length + ' 筆，目前第 ' + (hits.indexOf(f) + 1) + ' 筆；再按「尋找」看下一筆'; $('info').append(p); }
    map.fitBounds(L.latLngBounds(toLL(f.box[0], f.box[3]), toLL(f.box[2], f.box[1])), { maxZoom: 20, animate: false });
  };
  map.on('moveend zoomend resize', draw);
  map.on('click', (e) => { if (cad.features.length && $('show').checked) select(pick(e.latlng)); });

  function fold(v) { $('panel').classList.toggle('folded', v); $('fold').textContent = v ? '展開' : '收合'; $('fold').setAttribute('aria-expanded', String(!v)); }
  $('fold').onclick = () => fold(!$('panel').classList.contains('folded'));

  /* ---------- 啟動：直接載入底圖，同時確認圖磚能否讀取像素（CORS） ---------- */
  (async function start() {
    state.cors = true;
    const base = tileLayer('tilePane').addTo(map);
    setMode(state.mode); schedule();
    const probe = url(8, 213, 110);
    try { await loadImg(probe, true); return; } catch (e) { state.cors = false; }
    cancel(); hideEnh(); map.removeLayer(base);
    try { await loadImg(probe + '?nocors', false); state.reach = true; } catch (e2) { state.reach = false; }
    tileLayer('tilePane').addTo(map);
    tileLayer('enh').addTo(map); map.getPane('enh').classList.add('fallback-sharp');
    status(state.reach ? '影像服務不允許讀取像素，改用簡易銳化（效果較弱）。' : '連不上國土測繪中心影像服務；地籍圖仍可載入。請檢查網路後重新整理。', true);
  })();
  window.__app = { map, state, cad, pick, enhLayer }; // 供自動測試使用
})();
