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
  let worker = null, job = 0, timer = 0;
  const waiting = new Map();
  try {
    worker = new Worker('enhance.js');
    worker.onmessage = (e) => { const f = waiting.get(e.data.id); waiting.delete(e.data.id); if (f) f(e.data); };
    worker.onerror = () => { worker = null; for (const f of waiting.values()) f({ error: 'worker' }); waiting.clear(); };
  } catch (e) { worker = null; } // 以 file:// 開啟時改在主執行緒計算

  function runEnhance(id, img, scale) {
    const local = () => { const r = Enhance.enhance(img.data, img.width, img.height, { scale }); return { buf: r.data.buffer, width: r.width, height: r.height }; };
    if (!worker) return new Promise((r) => setTimeout(() => r(local()), 20));
    return new Promise((r) => {
      waiting.set(id, (m) => r(m.error === 'worker' ? local() : m));
      worker.postMessage({ id, buf: img.data.slice().buffer, w: img.width, h: img.height, scale });
    });
  }

  async function enhanceView() {
    if (!state.cors || state.mode === 'raw') return;
    const id = ++job, zoom = map.getZoom(), sz = Math.min(MAX_NATIVE, zoom + RETINA), k = Math.pow(2, sz - zoom);
    const pb = map.getPixelBounds(), n = Math.pow(2, sz);
    const x0 = Math.floor(pb.min.x * k), y0 = Math.max(0, Math.floor(pb.min.y * k));
    const x1 = Math.ceil(pb.max.x * k), y1 = Math.min(n * 256, Math.ceil(pb.max.y * k));
    const w = x1 - x0, h = y1 - y0;
    if (w < 8 || h < 8) return;
    status('清晰化處理中…');
    const t0 = performance.now(); let t1 = t0;
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    const cx = cv.getContext('2d', { willReadFrequently: true }), miss = [], jobs = [];
    for (let ty = Math.floor(y0 / 256); ty * 256 < y1; ty++) for (let tx = Math.floor(x0 / 256); tx * 256 < x1; tx++) {
      jobs.push(loadImg(url(sz, tx, ty), true).then(
        (im) => cx.drawImage(im, tx * 256 - x0, ty * 256 - y0, 256, 256),
        // 缺圖時以上一級的四分之一補上
        () => loadImg(url(sz - 1, tx >> 1, ty >> 1), true).then(
          (im) => cx.drawImage(im, (tx & 1) * 128, (ty & 1) * 128, 128, 128, tx * 256 - x0, ty * 256 - y0, 256, 256),
          () => miss.push([tx * 256 - x0, ty * 256 - y0]))));
    }
    await Promise.all(jobs);
    if (id !== job) return;
    t1 = performance.now();
    if (miss.length === jobs.length) { hideEnh(); status('此範圍或此縮放層級取不到影像，請稍後再試或縮小地圖。', true); return; }
    let r, scale;
    try {
      const img = cx.getImageData(0, 0, w, h);
      scale = w * h * 4 <= 14e6 ? 2 : 1; // 避開 iOS 畫布約 1,677 萬像素上限
      r = await runEnhance(id, img, scale);
    } catch (e) { r = { error: String(e) }; }
    if (id !== job) return;
    if (r.error) { hideEnh(); status('清晰化失敗，目前顯示原始影像。', true); return; }
    const c = enhLayer._canvas; c.width = r.width; c.height = r.height;
    const o = c.getContext('2d');
    o.putImageData(new ImageData(new Uint8ClampedArray(r.buf), r.width, r.height), 0, 0);
    for (const [x, y] of miss) o.clearRect(x * scale, y * scale, 256 * scale, 256 * scale);
    enhLayer.setBounds(L.latLngBounds(map.unproject([x0, y0], sz), map.unproject([x1, y1], sz)));
    if (!map.hasLayer(enhLayer)) enhLayer.addTo(map);
    const sec = (v) => (v / 1000).toFixed(1) + ' 秒';
    state.timing = { load: t1 - t0, enhance: performance.now() - t1, w, h, scale };
    status('清晰化完成，運算 ' + sec(state.timing.enhance) + '、下載圖磚 ' + sec(state.timing.load) + '（影像第 ' + sz + ' 級' + (zoom + RETINA > MAX_NATIVE ? '，已達影像最細層級' : '') + '）'
      + (miss.length ? '；' + miss.length + ' 張圖磚缺漏' : ''), miss.length > 0);
  }
  function hideEnh() { if (map.hasLayer(enhLayer)) map.removeLayer(enhLayer); }
  function schedule() { job++; clearTimeout(timer); timer = setTimeout(enhanceView, 250); }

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
    clip();
    if (m === 'raw') { job++; if (state.cors) status('顯示原始影像'); } else if (state.cors) schedule();
  }
  for (const b of document.querySelectorAll('[data-mode]')) b.onclick = () => setMode(b.dataset.mode);
  $('strength').oninput = clip;
  const sw = $('swipe');
  const setSplit = (v) => { state.split = Math.min(0.97, Math.max(0.03, v)); clip(); };
  sw.onpointerdown = (e) => { sw.setPointerCapture(e.pointerId); e.preventDefault(); sw.focus({ preventScroll: true }); };
  sw.onpointermove = (e) => { if (sw.hasPointerCapture(e.pointerId)) setSplit(e.clientX / map.getSize().x); };
  sw.onkeydown = (e) => { const d = { ArrowLeft: -0.02, ArrowRight: 0.02 }[e.key]; if (d) { setSplit(state.split + d); e.preventDefault(); } };
  map.on('move zoomend resize', clip);
  map.on('moveend resize', schedule);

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
    if (errs.length) { clearTimeout(timer); job++; status('無法載入 ' + errs.join('；'), true); }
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

  /* ---------- 啟動：先確認圖磚能否讀取像素（CORS） ---------- */
  (async function start() {
    setMode(state.mode);
    const probe = url(8, 213, 110);
    try { await loadImg(probe, true); state.cors = true; } catch (e) {
      state.cors = false;
      try { await loadImg(probe + '?nocors', false); state.reach = true; } catch (e2) { state.reach = false; }
    }
    tileLayer('tilePane').addTo(map);
    if (state.cors) { schedule(); return; }
    const fb = tileLayer('enh'); fb.addTo(map); map.getPane('enh').classList.add('fallback-sharp');
    status(state.reach ? '影像服務不允許讀取像素，改用簡易銳化（效果較弱）。' : '連不上國土測繪中心影像服務；地籍圖仍可載入。請檢查網路後重新整理。', true);
  })();
  window.__app = { map, state, cad, pick, enhLayer }; // 供自動測試使用
})();
