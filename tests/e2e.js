// 自動驗收：以程式產生的模擬圖磚與模擬 KML 測試，不連真實圖磚。
// 執行：NODE_PATH=$(npm root -g) node tests/e2e.js [截圖資料夾] [只跑名稱符合的項目]
const { chromium, devices } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path'), zlib = require('zlib'), assert = require('assert');
const DOCS = path.join(__dirname, '../docs'), SHOT = process.argv[2], ONLY = process.argv[3] && new RegExp(process.argv[3]);
const { zipSync, strToU8 } = require(path.join(DOCS, 'vendor/fflate/fflate.js'));

/* 模擬圖磚：依全球座標連續產生；每 0.0003°×0.00022° 畫一條淺色田埂，供檢查對位 */
const LON = 120.22, LAT = 23.0, DX = 0.0003, DY = 0.00022;
const crcT = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc = (b) => { let c = ~0; for (const v of b) c = crcT[(c ^ v) & 255] ^ (c >>> 8); return ~c >>> 0; };
const chunk = (t, d) => { const b = Buffer.concat([Buffer.from(t), d]), o = Buffer.alloc(8); o.writeUInt32BE(d.length); o.writeUInt32BE(crc(b), 4); return Buffer.concat([o.subarray(0, 4), b, o.subarray(4)]); };
const cache = new Map();
function tile(z, x, y) {
  const key = [z, x, y].join(); if (cache.has(key)) return cache.get(key);
  const raw = Buffer.alloc(256 * 769), n = 256 * 2 ** z;
  for (let j = 0; j < 256; j++) {
    const lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * (y * 256 + j + 0.5) / n))) * 180 / Math.PI, v = (lat - LAT) / DY;
    for (let i = 0; i < 256; i++) {
      const lon = (x * 256 + i + 0.5) / n * 360 - 180, u = (lon - LON) / DX, cu = Math.floor(u), cv = Math.floor(v);
      const h = Math.abs(Math.sin(cu * 12.9 + cv * 78.2) * 43758.5) % 1, du = Math.abs(u - Math.round(u)) * DX / 360 * n, dv = Math.abs(v - Math.round(v)) * DY / 360 * n * 1.086;
      const edge = Math.max(0, 1 - Math.min(du, dv) / 2.5), tex = 7 * Math.sin(u * 40 + h * 9) + 6 * Math.sin((lon * 7e5 + lat * 9e5));
      const o = j * 769 + 1 + i * 3, b = 78 + h * 50 + tex;
      raw[o] = b + edge * 60 - 6; raw[o + 1] = b + edge * 55 + 10; raw[o + 2] = b * 0.8 + edge * 50;
    }
  }
  const ih = Buffer.alloc(13); ih.writeUInt32BE(256); ih.writeUInt32BE(256, 4); ih[8] = 8; ih[9] = 2;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ih), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  cache.set(key, png); return png;
}

const poly = (pts) => '<Polygon><outerBoundaryIs><LinearRing><coordinates>' + pts.map((p) => p.join(',')).join(' ') + '</coordinates></LinearRing></outerBoundaryIs></Polygon>';
const cell = (i, j) => [[i, j], [i + 1, j], [i + 1, j + 1], [i, j + 1], [i, j]].map(([a, b]) => [LON + a * DX, LAT + b * DY]);
function kml(n) {
  let s = '<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document>';
  const m = Math.ceil(Math.sqrt(n)), o = m >> 1;
  for (let k = 0; k < n; k++) s += `<Placemark><name>${k + 1}-${k % 7}</name><description><![CDATA[<table><tr><td>地號</td><td>${k + 1}</td></tr><tr><td>段名</td><td>模擬段<img src=x onerror="window.__xss=1"></td></tr></table>]]></description>${poly(cell(k % m - o, Math.floor(k / m) - o))}</Placemark>`;
  return s + '</Document></kml>';
}

(async () => {
  const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
  const srv = http.createServer((q, r) => {
    const f = path.join(DOCS, q.url === '/' ? 'index.html' : q.url.split('?')[0]);
    fs.readFile(f, (e, d) => { r.writeHead(e ? 404 : 200, { 'content-type': mime[path.extname(f)] || 'application/octet-stream' }); r.end(d); });
  }).listen(0);
  const base = 'http://localhost:' + srv.address().port + '/';
  const browser = await chromium.launch();
  let fail = 0;
  const outside = [];
  async function run(name, opt, fn) {
    if (ONLY && !ONLY.test(name)) return;
    const ctx = await browser.newContext(opt.ctx || { viewport: { width: 1366, height: 768 } });
    const page = await ctx.newPage(), errs = [];
    page.on('pageerror', (e) => errs.push(String(e)));
    page.on('request', (r) => { const u = r.url(); if (!/^(http:\/\/localhost|https:\/\/wmts\.nlsc\.gov\.tw|data:|blob:|file:)/.test(u) || r.method() !== 'GET') outside.push(r.method() + ' ' + u); });
    await page.route('https://wmts.nlsc.gov.tw/**', (rt) => {
      const m = /EPSG:3857\/(\d+)\/(\d+)\/(\d+)/.exec(rt.request().url());
      if (opt.tiles === 'down' || !m || +m[1] > (opt.max || 20)) return rt.abort();
      return rt.fulfill({ body: tile(+m[1], +m[3], +m[2]), contentType: 'image/png', headers: { 'access-control-allow-origin': opt.tiles === 'nocors' ? 'https://other.example' : '*' } });
    });
    try { await page.goto(opt.url || base); await fn(page); assert.deepStrictEqual(errs, []); console.log('通過  ' + name); }
    catch (e) { fail++; console.log('失敗  ' + name + '\n      ' + e.message.split('\n').slice(0, 6).join('\n      ')); if (SHOT) await page.screenshot({ path: path.join(SHOT, 'fail.png') }); }
    await ctx.close();
  }
  const done = (p) => p.waitForFunction(() => document.getElementById('status').textContent.startsWith('精細影像完成') || /^清晰化完成[^…]*$/.test(document.getElementById('status').textContent), null, { timeout: 30000 });
  const load = (p, name, body) => p.setInputFiles('#file', { name, mimeType: 'application/octet-stream', buffer: Buffer.from(body) });
  const count = (p) => p.evaluate(() => __app.cad.features.length);
  const shot = (p, n) => SHOT && p.screenshot({ path: path.join(SHOT, n + '.png') });
  const phone = { ...devices['iPhone 13'], defaultBrowserType: undefined };

  for (const [dev, ctx] of [['桌機', undefined], ['手機尺寸', phone]]) await run(dev + '：載入 KML、清晰化、點選、比對', { ctx }, async (p) => {
    await load(p, '測試.kml', kml(36)); await done(p);
    assert.equal(await count(p), 36);
    assert(await p.isVisible('#swipe'), '比對把手未顯示');
    await shot(p, ctx ? 'phone' : 'desktop');
    // 清晰化畫布與原圖地理位置一致
    const d = await p.evaluate(() => { const r = __app.enhLayer._canvas.getBoundingClientRect(); return [r.left, r.top, r.right - innerWidth, r.bottom - innerHeight]; });
    assert(d.every((v) => Math.abs(v) <= 2), '清晰化圖層未對齊畫面：' + d);
    // 點選宗地
    const q = await p.evaluate(() => { const f = __app.cad.features.find((g) => g.name.startsWith('22-')); const r = f.parts[0].rings[0]; const c = __app.map.latLngToContainerPoint([(r[1] + r[5]) / 2, (r[0] + r[2]) / 2]); return [c.x, c.y]; });
    await p.evaluate(() => document.querySelector('[data-mode=enh]').click());
    await p.mouse.click(q[0], q[1]);
    await p.waitForSelector('#info strong');
    assert.match(await p.textContent('#info'), /22-0.*地號22段名模擬段/s);
    assert.equal(await p.evaluate(() => window.__xss), undefined);
    await p.evaluate(() => document.querySelector('[data-mode=cmp]').click());
    if (!ctx) {
      await p.mouse.move(683, 320); await p.mouse.down(); await p.mouse.move(400, 320); await p.mouse.up();
      const s = await p.evaluate(() => __app.state.split); assert(Math.abs(s - 400 / 1366) < 0.02, '比對線未移動 ' + s);
    }
  });

  await run('對位：地籍線落在影像田埂上', {}, async (p) => {
    await load(p, 'a.kml', kml(36)); await done(p);
    const r = await p.evaluate(() => {
      const { map, enhLayer, cad } = __app, c = enhLayer._canvas, g = c.getContext('2d'), b = c.getBoundingClientRect(), k = c.width / b.width, off = [];
      for (const f of cad.features) {
        const q = f.parts[0].rings[0], a = map.latLngToContainerPoint([(q[1] + q[7]) / 2, q[0]]);
        if (a.x < 40 || a.x > innerWidth - 40 || a.y < 40 || a.y > innerHeight - 40) continue;
        const X = Math.round((a.x - b.left) * k), Y = Math.round((a.y - b.top) * k), w = 24, d = g.getImageData(X - w, Y, 2 * w + 1, 1).data;
        // 田埂亮帶的亮度重心，容許影像紋理干擾
        const v = []; for (let i = 0; i <= 2 * w; i++) v.push(d[i * 4] + d[i * 4 + 1] + d[i * 4 + 2]);
        const lo = Math.max(...v) * 0.88; let s = 0, m = 0; v.forEach((t, i) => { if (t > lo) { s += t; m += t * (i - w); } });
        off.push(m / s / k);
      }
      return off.sort((x, y) => x - y);
    });
    const med = r[r.length >> 1];
    console.log('      中位偏差 ' + med.toFixed(2) + ' 螢幕像素（' + r.length + ' 點）');
    assert(r.length > 5 && Math.abs(med) < 1.5);
  });
  await run('放大超過第 20 級不要求更細圖磚', {}, async (p) => {
    await load(p, 'a.kml', kml(4)); await p.evaluate(() => __app.map.setZoom(22, { animate: false })); await done(p);
    assert.match(await p.textContent('#status'), /第 20 級，已達影像最細層級/); await shot(p, 'zoom22');
  });
  await run('第 20 級缺圖時以第 19 級補上', { max: 19 }, async (p) => {
    await load(p, 'a.kml', kml(4)); await p.evaluate(() => __app.map.setZoom(20, { animate: false })); await done(p);
    assert.doesNotMatch(await p.textContent('#status'), /缺漏/);
  });
  await run('只載入看得到的精細圖磚；平移、返回時沿用', {}, async (p) => {
    const urls = []; p.on('request', (r) => { const m = /3857\/20\/(.*)/.exec(r.url()); if (m) urls.push(m[1]); });
    const go = async (f) => { urls.length = 0; await p.evaluate(() => { __app.state.fine = null; }); await f(); await p.waitForFunction(() => __app.state.fine, null, { timeout: 30000 }); return urls.length; };
    const view = (dx) => () => p.evaluate((d) => __app.map.setView([23.0, 120.22 + d], 19, { animate: false }), dx);
    const half = await go(view(0)), pan = await go(view(0.0002)), back = await go(view(0));
    const wide = await go(() => p.evaluate(() => document.querySelector('[data-mode=enh]').click()));
    const fold = await go(() => p.click('#fold'));
    console.log('      左右比對 ' + half + ' 張；平移 +' + pan + '；返回 +' + back + '；改全畫面 +' + wide + '；收合面板 +' + fold);
    assert(half > 0 && pan < half / 2 && back === 0 && wide > 0 && fold > 0);
    // 完整畫面的 2 倍圖磚都已補齊，且沒有重複下載
    assert.equal(new Set(urls).size, urls.length);
  });
  await run('AI 超解析：預設關閉、開啟才下載、層級提示、標示、對照、關閉（以替身模型測流程）', {}, async (p) => {
    const ai = []; p.on('request', (r) => { if (/\/(ai|tfjs)\//.test(r.url())) ai.push(r.url()); });
    await p.route('**/ai/sr.js', async (rt) => rt.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(DOCS, 'ai/sr.js'), 'utf8')
      // 替身：跳過 GPU，回傳紅色塊，方便辨識位置
      .replace('async function init(prefer) {', 'async function init(prefer) { return;').replace('async function block(rgba) {', 'async function block(rgba) { self.__n = (self.__n || 0) + 1; const z = new Float32Array(BLOCK * BLOCK * 12); for (let i = 0; i < z.length; i += 3) z[i] = 0.8; return z;').replace('root.tf.getBackend()', "'webgl'") }));
    await load(p, 'a.kml', kml(36)); await done(p);
    assert.equal(ai.length, 0, '未開啟就下載了模型');
    await p.evaluate(() => __app.map.setView([23.0, 120.22], 18, { animate: false }));
    await p.check('#ai'); await p.waitForSelector('#aihint:not([hidden])'); await done(p);
    assert(ai.length >= 4 && ai.length <= 5); assert(await p.isHidden('#aibadge')); assert.equal(await p.evaluate(() => self.__n), undefined);
    await p.click('#aizoom'); await p.waitForFunction(() => /^AI 超解析完成/.test(document.getElementById('status').textContent), null, { timeout: 30000 });
    assert.equal(await p.evaluate(() => __app.map.getZoom()), 21);
    assert(await p.isVisible('#aibadge')); assert.equal(await p.textContent('#tagR'), 'AI 推測'); assert.equal(await p.textContent('#tagL'), '清晰化');
    await shot(p, 'ai');
    const px = () => p.evaluate(() => { const c = __app.enhLayer._canvas, g = c.getContext('2d', { willReadFrequently: true }); const q = (x) => [...g.getImageData(Math.round(c.width * x), Math.round(c.height * 0.4), 1, 1).data]; return [q(0.6), q(0.05)]; });
    const [right, left] = await px(); assert(right[0] > right[1] + 60, 'AI 結果未顯示'); assert(left[0] < left[1] + 60, '被遮住的左側不應運算');
    const n1 = await p.evaluate(() => self.__n);
    // 改看全畫面：只補左側；左側改原始；返回比對不重算
    await p.click('[data-mode=enh]'); await p.waitForFunction((n) => self.__n > n && /^AI 超解析完成/.test(document.getElementById('status').textContent), n1);
    const n2 = await p.evaluate(() => self.__n); await p.click('[data-mode=cmp]'); await p.selectOption('#left', 'raw'); await p.waitForTimeout(700);
    assert.equal(await p.evaluate(() => self.__n), n2); assert.equal(await p.textContent('#tagL'), '原始');
    // 平移：沿用算過的區塊，只補新露出的
    await p.evaluate(() => { __app.state.ai = null; __app.map.panBy([40, 0], { animate: false }); }); await p.waitForFunction(() => __app.state.ai);
    const n3 = await p.evaluate(() => self.__n); assert(n3 - n2 < n2 / 2, '平移重算過多 ' + (n3 - n2) + '/' + n2); console.log('      全畫面 ' + n2 + ' 塊；平移後新算 ' + (n3 - n2) + ' 塊');
    // 縮小離開可用層級、再關閉
    await p.evaluate(() => __app.map.setZoom(19, { animate: false })); await done(p); assert(await p.isHidden('#aibadge'));
    await p.evaluate(() => __app.map.setZoom(21, { animate: false })); await p.waitForSelector('#aibadge:not([hidden])');
    await p.uncheck('#ai'); await done(p); assert(await p.isHidden('#aibadge')); assert.equal(await p.textContent('#tagR'), '清晰化');
  });
  await run('AI 超解析：裝置不支援時退回清晰化', {}, async (p) => {
    await p.evaluate(() => { const g = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (t, ...a) { return /webgl/.test(t) ? null : g.call(this, t, ...a); }; Object.defineProperty(navigator, 'gpu', { value: undefined }); if (self.OffscreenCanvas) OffscreenCanvas.prototype.getContext = () => null; });
    await done(p); await p.check('#ai', { force: true }).catch(() => {}); await p.waitForSelector('#aierr:not([hidden])', { timeout: 20000 });
    assert.match(await p.textContent('#aierr'), /無法啟用.*WebGPU 或 WebGL/); assert(!(await p.isChecked('#ai'))); await done(p);
  });
  await run('KMZ、Big5、TWD97 TM2、錯誤檔案', {}, async (p) => {
    await load(p, 'a.kmz', zipSync({ 'doc.kml': strToU8(kml(9)) })); await p.waitForFunction(() => __app.cad.features.length === 9);
    await p.click('#clear'); assert.equal(await count(p), 0);
    // 「地」「號」的 Big5 位元組
    const big5 = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="Big5"?><kml><Placemark><name>'), Buffer.from([0xA6, 0x61, 0xB8, 0xB9]), Buffer.from('</name>' + poly(cell(0, 0)) + '</Placemark></kml>')]);
    await load(p, 'b.kml', big5); await p.waitForFunction(() => __app.cad.features.length === 1);
    assert.equal(await p.evaluate(() => __app.cad.features[0].name), '地號');
    await p.click('#clear');
    // pyproj 計算之 EPSG:3826 對照值（120.22, 23.0）
    await load(p, 'c.kml', '<kml><Placemark><name>t</name>' + poly([[170038.6912, 2544495.8006], [170138.6912, 2544495.8006], [170138.6912, 2544595.8006], [170038.6912, 2544495.8006]]) + '</Placemark></kml>');
    await p.waitForFunction(() => __app.cad.features.length === 1);
    const ll = await p.evaluate(() => { const b = __app.cad.bounds; return [b.getWest(), b.getSouth()]; });
    assert(Math.abs(ll[0] - 120.22) < 2e-6 && Math.abs(ll[1] - 23) < 2e-5, 'TM2 ' + ll); assert(await p.isVisible('#tm2row'));
    await p.click('#clear');
    await load(p, 'x.kml', '這不是 KML'); await p.waitForFunction(() => /無法載入 x.kml/.test(document.getElementById('status').textContent));
    await load(p, 'g.kml', '<kml><GroundOverlay></GroundOverlay></kml>'); await p.waitForFunction(() => /GroundOverlay/.test(document.getElementById('status').textContent));
  });
  await run('大檔（6 萬筆）', {}, async (p) => {
    const body = kml(60000), t = Date.now();
    fs.writeFileSync('/tmp/wmts-big.kml', body); await p.setInputFiles('#file', '/tmp/wmts-big.kml');
    await p.waitForFunction(() => __app.cad.features.length === 60000, null, { timeout: 90000 });
    console.log('      ' + (body.length / 1e6).toFixed(1) + ' MB，載入 ' + ((Date.now() - t) / 1000).toFixed(1) + ' 秒');
    const ms = await p.evaluate(() => { const c = __app.map.getCenter(), t = performance.now(); __app.map.setView(c, 15, { animate: false }); return performance.now() - t; });
    console.log('      大範圍重繪 ' + ms.toFixed(0) + ' 毫秒');
    await p.fill('#q', '30000-4'); await p.click('#find button'); await p.waitForSelector('#info strong');
    assert.match(await p.textContent('#info strong'), /30000-4/); fs.unlinkSync('/tmp/wmts-big.kml');
  });
  await run('只有 LinearRing 的宗地可點選內部；重複地號逐筆尋找', {}, async (p) => {
    const ring = (i) => '<Placemark><name>7</name><LinearRing><coordinates>' + cell(i, 0).map((c) => c.join(',')).join(' ') + '</coordinates></LinearRing></Placemark>';
    await p.setInputFiles('#file', [0, 1].map((i) => ({ name: '段' + i + '.kml', mimeType: 'text/xml', buffer: Buffer.from('<kml>' + ring(i) + '</kml>') })));
    await p.waitForFunction(() => __app.cad.features.length === 2);
    assert(await p.evaluate(([x, y]) => !!__app.pick(L.latLng(y, x)), [LON + DX / 2, LAT + DY / 2]));
    await p.fill('#q', '7'); await p.click('#find button'); assert.match(await p.textContent('#info'), /段0.*第 1 筆/);
    await p.click('#find button'); assert.match(await p.textContent('#info'), /段1.*第 2 筆/);
  });
  await run('示範地籍', {}, async (p) => { await p.click('#demo'); await p.waitForFunction(() => __app.cad.features.length === 36); await done(p); });
  await run('圖磚不允許跨網域讀取：改用簡易銳化', { tiles: 'nocors' }, async (p) => {
    await p.waitForFunction(() => /簡易銳化/.test(document.getElementById('status').textContent));
    await p.click('#demo'); await p.waitForTimeout(1500); await shot(p, 'nocors');
    // 圖磚接縫不得出現假線：把圖磚換成單色後，畫面應完全均勻
    await p.evaluate(() => { document.querySelector('[data-mode=enh]').click(); document.getElementById('show').click(); });
    const flat = await p.evaluate(async () => { const c = document.createElement('canvas'); c.width = c.height = 256; const g = c.getContext('2d'); g.fillStyle = '#607850'; g.fillRect(0, 0, 256, 256);
      const im = [...document.querySelectorAll('.fallback-sharp img')]; await Promise.all(im.map((i) => new Promise((r) => { i.onload = r; i.src = c.toDataURL(); }))); return im.length; });
    await p.waitForTimeout(500);
    const png = (await p.screenshot({ clip: { x: 60, y: 90, width: 900, height: 600 } })).toString('base64'); if (SHOT) fs.writeFileSync(path.join(SHOT, 'seam.png'), Buffer.from(png, 'base64'));
    const spread = await p.evaluate(async (b) => { const i = new Image(); i.src = 'data:image/png;base64,' + b; await i.decode(); const c = document.createElement('canvas'); c.width = i.width; c.height = i.height; const g = c.getContext('2d'); g.drawImage(i, 0, 0); const d = g.getImageData(0, 0, c.width, c.height).data; let a = 255, z = 0; for (let k = 1; k < d.length; k += 4) { a = Math.min(a, d[k]); z = Math.max(z, d[k]); } return z - a; }, png);
    assert(flat > 4 && spread <= 3, '接縫亮度差 ' + spread);
    assert(await p.evaluate(() => [...document.querySelectorAll('.fallback-sharp img')].some((i) => i.complete && i.naturalWidth)));
  });
  await run('圖磚服務中斷：仍可載入地籍圖', { tiles: 'down' }, async (p) => {
    await p.waitForFunction(() => /連不上/.test(document.getElementById('status').textContent)); await load(p, 'a.kml', kml(4));
    await p.waitForFunction(() => __app.cad.features.length === 4);
  });
  await run('直接點開 index.html（file://）', { url: 'file://' + path.join(DOCS, 'index.html') }, async (p) => { await p.click('#demo'); await done(p); });
  await run('CSP 阻擋對外傳送', {}, async (p) => {
    assert.equal(await p.evaluate(() => fetch('https://example.com', { method: 'POST', body: 'x' }).then(() => 'sent', () => 'blocked')), 'blocked');
  });
  if (outside.length) { fail++; console.log('失敗  出現預期外的連線：', outside); } else console.log('通過  全程沒有 WMTS 以外的對外連線');
  await browser.close(); srv.close();
  process.exit(fail ? 1 : 0);
})();
