/* KML／KMZ 解析。只在瀏覽器內執行，不連網。
 * 大檔（數十 MB）不一次建立整份 DOM：先切出 Placemark，再分批解析。 */
(function (root) {
  'use strict';

  // TWD97 TM2（GRS80, k0=0.9999, 東移 250000）→ 經緯度
  function tm2ToLonLat(x, y, lon0) {
    const a = 6378137, fl = 1 / 298.257222101, k0 = 0.9999, e2 = fl * (2 - fl), ep2 = e2 / (1 - e2);
    const mu = y / k0 / (a * (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 ** 3 / 256));
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const p = mu + (3 * e1 / 2 - 27 * e1 ** 3 / 32) * Math.sin(2 * mu)
      + (21 * e1 * e1 / 16 - 55 * e1 ** 4 / 32) * Math.sin(4 * mu)
      + (151 * e1 ** 3 / 96) * Math.sin(6 * mu) + (1097 * e1 ** 4 / 512) * Math.sin(8 * mu);
    const s = Math.sin(p), c = Math.cos(p), t = Math.tan(p) ** 2, C = ep2 * c * c, q = 1 - e2 * s * s;
    const N = a / Math.sqrt(q), R = a * (1 - e2) / q ** 1.5, D = (x - 250000) / (N * k0);
    const lat = p - (N * Math.tan(p) / R) * (D * D / 2
      - (5 + 3 * t + 10 * C - 4 * C * C - 9 * ep2) * D ** 4 / 24
      + (61 + 90 * t + 298 * C + 45 * t * t - 252 * ep2 - 3 * C * C) * D ** 6 / 720);
    const lon = (D - (1 + 2 * t + C) * D ** 3 / 6
      + (5 - 2 * C + 28 * t - 3 * C * C + 8 * ep2 + 24 * t * t) * D ** 5 / 120) / c;
    return [lon0 + lon * 180 / Math.PI, lat * 180 / Math.PI];
  }

  function decode(bytes) {
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder('utf-16be').decode(bytes);
    const head = new TextDecoder('latin1').decode(bytes.subarray(0, 200));
    const m = /<\?xml[^>]*encoding\s*=\s*["']([\w.-]+)["']/i.exec(head);
    let enc = m ? m[1].toLowerCase() : 'utf-8';
    if (enc === 'cp950' || enc === 'ms950') enc = 'big5';
    try { return new TextDecoder(enc, { fatal: true }).decode(bytes); } catch (e) {
      try { return new TextDecoder('big5', { fatal: true }).decode(bytes); } catch (e2) {
        return new TextDecoder('utf-8').decode(bytes);
      }
    }
  }

  function parseCoords(text) {
    const out = [];
    for (const tok of text.trim().split(/\s+/)) {
      const i = tok.indexOf(','); if (i < 0) continue;
      const x = parseFloat(tok), y = parseFloat(tok.slice(i + 1)); // parseFloat 遇逗號即停
      if (Number.isFinite(x) && Number.isFinite(y)) out.push(x, y);
    }
    return out;
  }

  const els = (n, name) => n.getElementsByTagNameNS('*', name);
  const child = (n, name) => { for (const c of n.children) if (c.localName === name) return c; return null; };

  let inert = null;
  function props(pm) {
    const p = {};
    for (const s of els(pm, 'SimpleData')) p[s.getAttribute('name')] = s.textContent.trim();
    for (const d of els(pm, 'Data')) {
      const v = els(d, 'value')[0], dn = child(d, 'displayName');
      p[(dn && dn.textContent.trim()) || d.getAttribute('name')] = v ? v.textContent.trim() : '';
    }
    const desc = child(pm, 'description');
    if (desc && desc.textContent.trim()) {
      const raw = desc.textContent.trim();
      if (/<\w/.test(raw)) { // GIS 匯出常把屬性放在 HTML 表格；獨立文件不會執行程式或載圖，且重複使用比逐筆 DOMParser 快
        const doc = inert || (inert = document.implementation.createHTMLDocument(''));
        doc.body.innerHTML = raw;
        let n = 0;
        for (const tr of doc.querySelectorAll('tr')) {
          if (tr.querySelector('tr')) continue;
          const td = tr.querySelectorAll('td,th');
          if (td.length === 2) { const k = td[0].textContent.trim(); if (k && !(k in p)) { p[k] = td[1].textContent.trim(); n++; } }
        }
        const t = doc.body.textContent.replace(/\s+/g, ' ').trim();
        if (!n && t) p['說明'] = t;
      } else p['說明'] = raw;
    }
    return p;
  }

  function geometry(pm) {
    const parts = [];
    for (const pg of els(pm, 'Polygon')) {
      const rings = [];
      for (const c of els(pg, 'coordinates')) { const r = parseCoords(c.textContent); if (r.length >= 6) rings.push(r); }
      if (rings.length) parts.push({ type: 'polygon', rings });
    }
    for (const n of ['LineString', 'LinearRing', 'Point']) for (const g of els(pm, n)) {
      if (n === 'LinearRing' && /BoundaryIs$/.test(g.parentNode.localName)) continue;
      const c = els(g, 'coordinates')[0], r = c ? parseCoords(c.textContent) : [];
      if (n === 'Point' ? r.length >= 2 : r.length >= 4) // 獨立的 LinearRing 視為宗地面，才能點選內部
        parts.push({ type: n === 'Point' ? 'point' : n === 'LinearRing' && r.length >= 6 ? 'polygon' : 'line', rings: [r] });
    }
    return parts;
  }

  // 常見的簡單宗地（單一環、無 CDATA／跳脫字元／說明欄）直接掃描字串，免建 DOM。
  // 結構有任何不符即回傳 null，改走完整解析。
  const SIMPLE = /^<Placemark(?:\s[^>]*)?>([\s\S]*?)(<Polygon>\s*(?:<(?:extrude|tessellate|altitudeMode)>[^<]*<\/\w+>\s*)*<outerBoundaryIs>\s*<LinearRing>|<LinearRing>)\s*(?:<(?:extrude|tessellate|altitudeMode)>[^<]*<\/\w+>\s*)*<coordinates>([^<]*)<\/coordinates>\s*<\/LinearRing>(?:\s*<\/outerBoundaryIs>\s*<\/Polygon>)?([\s\S]*)<\/Placemark>$/;
  function quick(s) {
    if (s.includes('&') || s.includes('<!') || s.includes('<desc') || s.includes('Multi') || s.includes('displayName')) return null;
    const m = SIMPLE.exec(s);
    if (!m) return null;
    const rest = m[1] + m[4];
    if (rest.includes('<coordinates') || rest.includes('BoundaryIs')) return null;
    const r = parseCoords(m[3]);
    if (r.length < 6) return null;
    const p = {};
    let e;
    const sd = /<SimpleData name="([^"]*)">([^<]*)<\/SimpleData>|<Data name="([^"]*)">\s*<value>([^<]*)<\/value>\s*<\/Data>/g;
    let cnt = 0;
    while ((e = sd.exec(rest))) { p[e[1] === undefined ? e[3] : e[1]] = (e[1] === undefined ? e[4] : e[2]).trim(); cnt++; }
    if (cnt !== (rest.match(/<(?:Simple)?Data[\s>]/g) || []).length) return null;
    const nm = /<name>([^<]*)<\/name>/.exec(rest);
    return { name: nm ? nm[1].trim() : '', props: p, parts: [{ type: 'polygon', rings: [r] }] };
  }

  const idle = () => new Promise((r) => setTimeout(r, 0));

  async function parseKml(text, onProgress) {
    const res = { features: [], bad: 0, empty: 0, tm2: false, notes: [] };
    if (!/<(\w+:)?(kml|Placemark|Document|Folder)[\s>]/.test(text.slice(0, 1e5))) throw new Error('內容不是 KML 格式');
    const rootTag = /<((?:\w+:)?kml)(\s[^>]*)?>/.exec(text);
    const attrs = rootTag ? (rootTag[2] || '').replace(/\/$/, '') : '';
    const wrap = (s) => {
      const d = new DOMParser().parseFromString('<wrap ' + attrs + '>' + s + '</wrap>', 'text/xml');
      return d.getElementsByTagName('parsererror').length ? null : d;
    };
    const take = (doc) => {
      for (const pm of els(doc, 'Placemark')) {
        const parts = geometry(pm), nm = child(pm, 'name');
        if (!parts.length) { res.empty++; continue; }
        res.features.push({ name: nm ? nm.textContent.trim() : '', props: props(pm), parts });
      }
    };
    const re = /<((?:\w+:)?Placemark)(?=[\s>])/g;
    let m, batch = [], size = 0, last = performance.now();
    const flush = async (pos) => {
      if (!batch.length) return;
      const doc = wrap(batch.join(''));
      if (doc) take(doc);
      else for (const s of batch) { const d = wrap(s); if (d) take(d); else res.bad++; }
      batch = []; size = 0;
      if (performance.now() - last > 60) { onProgress && onProgress(pos / text.length); await idle(); last = performance.now(); }
    };
    while ((m = re.exec(text))) {
      const close = '</' + m[1] + '>', end = text.indexOf(close, m.index);
      if (end < 0) { res.bad++; break; }
      const s = text.slice(m.index, end + close.length);
      re.lastIndex = end + close.length;
      const f = quick(s);
      if (f) {
        if (batch.length) await flush(re.lastIndex); // 保持檔內順序
        res.features.push(f);
        if ((res.features.length & 1023) === 0 && performance.now() - last > 60) { onProgress && onProgress(re.lastIndex / text.length); await idle(); last = performance.now(); }
        continue;
      }
      batch.push(s); size += s.length;
      if (size > 4e5) await flush(re.lastIndex);
    }
    await flush(text.length);
    if (/<(\w+:)?GroundOverlay[\s>]/.test(text)) res.notes.push('檔內含影像圖層（GroundOverlay），本站只套疊向量圖形，影像部分未顯示');
    if (/<(\w+:)?NetworkLink[\s>]/.test(text)) res.notes.push('檔內含外部連結（NetworkLink），為避免連網未讀取');

    // KML 規格為經緯度；若數值落在 TM2 範圍，判定為未轉換的 TWD97
    const f0 = res.features[0];
    if (f0) {
      const [x, y] = f0.parts[0].rings[0];
      res.tm2 = Math.abs(x) > 1000 && y > 2e6 && y < 3.2e6;
    }
    return res;
  }

  async function readFile(file, onProgress) {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let texts;
    if (bytes[0] === 0x50 && bytes[1] === 0x4B) {
      const z = root.fflate.unzipSync(bytes, { filter: (f) => /\.kml$/i.test(f.name) });
      texts = Object.keys(z).map((k) => decode(z[k]));
      if (!texts.length) throw new Error('KMZ 內找不到 KML');
    } else texts = [decode(bytes)];
    const all = { features: [], bad: 0, empty: 0, tm2: false, notes: [] };
    for (const t of texts) {
      const r = await parseKml(t, onProgress);
      for (const f of r.features) all.features.push(f);
      all.bad += r.bad; all.empty += r.empty; all.tm2 = all.tm2 || r.tm2;
      for (const n of r.notes) if (!all.notes.includes(n)) all.notes.push(n);
    }
    return all;
  }

  root.Kml = { readFile, parseKml, tm2ToLonLat };
})(typeof self !== 'undefined' ? self : this);
