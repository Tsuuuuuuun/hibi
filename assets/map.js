// 地図。地図ページ（/map/）の大きな地図と、日ページの終わりの「この日の場所」の小さな地図を描く。
// 地図のライブラリ（MapLibre GL JS）と地図の絵（OpenFreeMap）は外から取る。どちらも登録や鍵は要らない。
// ライブラリは重いので、地図が画面に近づいてから初めて取りに行く（日ページを読むだけなら取らない）。
// 版は固定し、integrity で中身も固定する（CDN の中身がすり替わっても読まない）。
(() => {
  const pageMap = document.querySelector('.map-article .map');
  const dayMaps = [...document.querySelectorAll('.daymap-map')];
  if (!pageMap && !dayMaps.length) return;
  if (!window.fetch || !window.IntersectionObserver) return;

  const LIB = 'https://cdn.jsdelivr.net/npm/maplibre-gl@5.24.1/dist/';
  const JS_SRI = 'sha384-nXMl9YiLoSG5KBPTFgvxVuIqQQcqIvo0bFrvoEaGJC6r7IibIzF1S36Zbf/sKBtL';
  const CSS_SRI = 'sha384-uTttxo/aOKbdE5RlD/SPzSDoDmNvGlUYPjONi2MN/b7c9HPSvW07OIuyP7uL6jxK';
  // 淡い灰色の地図。墨と白のサイトの中で、地図が前に出すぎない
  const STYLE = 'https://tiles.openfreemap.org/styles/positron';
  const FONT = ['Noto Sans Regular']; // 数字の札に使う。OpenFreeMap が配っている字形の名前
  const NAVY = '#23406B';
  const INK = '#17181A';

  let loading = null;
  const loadLib = () => loading || (loading = new Promise((resolve, reject) => {
    const css = document.createElement('link');
    css.rel = 'stylesheet';
    css.href = LIB + 'maplibre-gl.css';
    css.integrity = CSS_SRI;
    css.crossOrigin = 'anonymous';
    document.head.append(css);
    const js = document.createElement('script');
    js.src = LIB + 'maplibre-gl.js';
    js.integrity = JS_SRI;
    js.crossOrigin = 'anonymous';
    js.onload = () => resolve(window.maplibregl);
    js.onerror = reject;
    document.head.append(js);
  }));

  // 画面に近づいたら一度だけ呼ぶ
  const whenNear = (el, fn) => {
    const io = new IntersectionObserver((es, obs) => {
      if (es.some(e => e.isIntersecting)) { obs.disconnect(); fn(); }
    }, { rootMargin: '300px' });
    io.observe(el);
  };

  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const disp = iso => iso.replaceAll('-', '.');
  const dayHref = v => `/${v.d.replaceAll('-', '/')}/#${v.m.replace(':', '-')}`;
  const PIN = '<svg class="place-pin" viewBox="0 0 16 16" aria-hidden="true">' +
    '<path d="M8 1.5a4.5 4.5 0 0 1 4.5 4.5c0 3.3-4.5 8.5-4.5 8.5S3.5 9.3 3.5 6A4.5 4.5 0 0 1 8 1.5Z"/>' +
    '<circle cx="8" cy="6" r="1.6"/></svg>';

  // 地図の右下の出典表記と、二本指・⌘ での操作の案内を日本語にする
  const LOCALE = {
    'CooperativeGesturesHandler.WindowsHelpText': 'Ctrl を押しながらスクロールで拡大・縮小',
    'CooperativeGesturesHandler.MacHelpText': '⌘ を押しながらスクロールで拡大・縮小',
    'CooperativeGesturesHandler.MobileHelpText': '二本指で地図を動かす',
    'NavigationControl.ZoomIn': '拡大',
    'NavigationControl.ZoomOut': '縮小',
    'AttributionControl.ToggleAttribution': '出典',
  };

  const boundsOf = (ml, points) => points.reduce(
    (b, p) => b.extend(p), new ml.LngLatBounds(points[0], points[0]));

  /* ---------------- 日ページの小さな地図 ---------------- */

  // 見るだけの地図。動かせず、番号の札と、時刻の順につないだ点線だけを描く。
  for (const el of dayMaps) {
    el.hidden = false;
    whenNear(el, async () => {
      const ml = await loadLib();
      const points = JSON.parse(el.dataset.points);
      const map = new ml.Map({
        container: el,
        style: STYLE,
        bounds: boundsOf(ml, points),
        fitBoundsOptions: { padding: 40, maxZoom: 15 },
        interactive: false,
        attributionControl: { compact: true },
        locale: LOCALE,
      });
      map.on('load', () => {
        map.addSource('route', { type: 'geojson', data: { type: 'Feature', geometry: { type: 'LineString', coordinates: points } } });
        map.addLayer({
          id: 'route', type: 'line', source: 'route',
          paint: { 'line-color': NAVY, 'line-width': 1.3, 'line-dasharray': [2, 2] },
        });
      });
      points.forEach((p, i) => {
        const n = document.createElement('span');
        n.className = 'daymap-pin';
        n.textContent = i + 1;
        new ml.Marker({ element: n }).setLngLat(p).addTo(map);
      });
    });
  }

  /* ---------------- 地図ページ ---------------- */

  if (!pageMap) return;
  const places = JSON.parse(document.getElementById('places').textContent);
  const byId = new Map(places.map(p => [p.id, p]));
  const countEl = document.querySelector('.map-count');
  const filterNav = document.querySelector('.map-filters');
  const filters = [...filterNav.querySelectorAll('.map-filter')];
  const rows = [...document.querySelectorAll('.map-row')];
  const months = [...document.querySelectorAll('.map-month')];
  const narrow = matchMedia('(max-width: 680px)');

  pageMap.hidden = false;
  filterNav.hidden = false;

  let map = null;
  let ml = null;
  let month = '';   // 絞り込んでいる月。空ならすべて
  let sel = null;   // 選んでいる場所の id

  const shown = () => places.filter(p => !month || p.visits.some(v => v.d.startsWith(month)));
  const features = () => ({
    type: 'FeatureCollection',
    features: shown().map(p => ({
      type: 'Feature',
      properties: { id: p.id, visits: p.visits.length },
      geometry: { type: 'Point', coordinates: [p.lng, p.lat] },
    })),
  });

  // カード。地図の上に置く。広い画面ではピンの上（入らなければ下）、狭い画面では地図の下端に寄せる。
  const card = document.createElement('div');
  card.className = 'mapcard';
  card.hidden = true;

  function cardHtml(p) {
    const ext = p.href
      ? `<a class="mapcard-ext" href="${esc(p.href)}" target="_blank" rel="noopener">Google マップ ↗</a>`
      : '';
    const name = (extra = '') =>
      `<div class="mapcard-name">${PIN}<span class="mapcard-name-text">${esc(p.name)}</span>${extra}</div>`;
    // 同じ場所に何度も行っていれば、カードは訪れた日の一覧になる（新しい順）
    if (p.visits.length > 1) {
      const first = p.visits.at(-1).d.slice(0, 7);
      const last = p.visits[0].d.slice(0, 7);
      const range = first === last ? disp(last) : `${disp(first)} – ${disp(last)}`;
      return `<div class="mapcard-body"><div class="mapcard-when">${range}</div>` +
        name(`<span class="mapcard-times">${p.visits.length}回</span>`) + `</div>` +
        `<div class="mapcard-visits">${p.visits.map(v =>
          `<a href="${dayHref(v)}"><span class="mapcard-when">${disp(v.d)}<span>${v.w}</span>${v.m}</span>` +
          `<span class="mapcard-line">${esc(v.text)}</span></a>`).join('')}</div>` +
        (ext ? `<div class="mapcard-body"><div class="mapcard-foot"><span></span>${ext}</div></div>` : '');
    }
    const v = p.visits[0];
    // 写真のある回は一枚目を上に出す。二枚以上なら枚数を添える
    const photo = v.photo
      ? `<div class="mapcard-photo"><img src="${esc(v.photo)}" alt="" decoding="async">` +
        (v.photos > 1 ? `<span class="mapcard-photos">1 / ${v.photos}</span>` : '') + `</div>`
      : '';
    // 抜粋が切れているなら「続きを読む」、そうでなければ「この日へ」
    const more = v.text.length > 80 ? '続きを読む →' : 'この日へ →';
    return photo + `<div class="mapcard-body"><div class="mapcard-when">${disp(v.d)}<span>${v.w}</span>${v.m}</div>` +
      name() + (v.text ? `<p class="mapcard-text">${esc(v.text)}</p>` : '') +
      `<div class="mapcard-foot"><a href="${dayHref(v)}">${more}</a>${ext}</div></div>`;
  }

  function placeCard() {
    if (!sel || !map) return;
    const box = map.getContainer();
    if (narrow.matches) {
      card.style.left = card.style.top = card.style.transform = '';
      return;
    }
    const p = byId.get(sel);
    const pt = map.project([p.lng, p.lat]);
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    const gap = 16;
    const x = Math.min(Math.max(pt.x - w / 2, 8), box.clientWidth - w - 8);
    // 上に入らなければ下に出す
    const y = pt.y - h - gap >= 8 ? pt.y - h - gap : pt.y + gap;
    card.style.left = `${x}px`;
    card.style.top = `${y}px`;
  }

  function select(id, { fly = false, scroll = false } = {}) {
    sel = id;
    const p = id && byId.get(id);
    card.hidden = !p;
    if (map?.getLayer('place-on')) {
      map.setFilter('place-on', ['==', ['get', 'id'], id || '']);
      map.setFilter('place-halo', ['==', ['get', 'id'], id || '']);
    }
    for (const r of rows) r.classList.toggle('is-on', r.dataset.place === id);
    if (!p) {
      history.replaceState(null, '', location.pathname);
      return;
    }
    card.innerHTML = cardHtml(p);
    // URL は一番新しい訪問を指す（日ページの札から来たときと同じ形）。共有すればこの場所が開く
    history.replaceState(null, '', `#${p.visits[0].id}`);
    if (map) requestAnimationFrame(() => reveal(p, fly));
    if (scroll) {
      const r = pageMap.getBoundingClientRect();
      if (r.top < 0 || r.bottom > innerHeight) pageMap.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    requestAnimationFrame(placeCard);
  }

  // 選んだ場所とカードが地図の中に収まるように寄せる。
  // 寄るとき（一覧や URL から選んだとき）は、ピンを少し下にずらしてカードの入る場所を空ける。
  // ピンを押したときは、カードが上にも下にも入りきらないときだけ動かす。
  function reveal(p, zoomIn) {
    const box = map.getContainer();
    const gap = 16;
    const h = card.offsetHeight + gap;
    // 狭い画面ではカードが地図の下端に固定なので、ピンをその上の空きの真ん中に置く
    const offset = narrow.matches
      ? [0, -h / 2]
      : [0, Math.min(h / 2, box.clientHeight / 2 - 24)];
    if (zoomIn) {
      map.easeTo({ center: [p.lng, p.lat], zoom: Math.max(map.getZoom(), 14), offset, duration: 500 });
      return;
    }
    const pt = map.project([p.lng, p.lat]);
    const fits = narrow.matches
      ? pt.y > 24 && pt.y < box.clientHeight - h - 8
      : pt.y - h >= 8 || pt.y + h <= box.clientHeight - 8;
    const inside = pt.x > 24 && pt.x < box.clientWidth - 24;
    if (!fits || !inside) map.easeTo({ center: [p.lng, p.lat], offset, duration: 400 });
  }

  function fit(animate) {
    const pts = shown().map(p => [p.lng, p.lat]);
    if (!pts.length || !map) return;
    map.fitBounds(boundsOf(ml, pts), { padding: 56, maxZoom: 15, duration: animate ? 500 : 0 });
  }

  // 月で絞り込む。地図のピン、場所の数、一覧の月をそろえて変える
  function setMonth(m) {
    month = m;
    for (const f of filters) {
      const on = f.dataset.month === m;
      f.classList.toggle('is-on', on);
      f.setAttribute('aria-pressed', String(on));
    }
    for (const s of months) s.hidden = !!m && s.dataset.month !== m;
    countEl.textContent = shown().length;
    if (sel && !shown().some(p => p.id === sel)) select(null);
    map?.getSource('places')?.setData(features());
    fit(true);
  }
  for (const f of filters) f.addEventListener('click', () => setMonth(f.dataset.month));

  // 一覧の場所の名前を押すと、日ページへは飛ばずに地図でその場所を選ぶ。日へは写真かカードから進む。
  // ⌘ や Ctrl を押しながらなら、ふつうのリンクとして新しいタブで開く。
  for (const r of rows) {
    r.addEventListener('click', e => {
      if (!map || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      select(r.dataset.place, { fly: true, scroll: true });
    });
  }

  // 日ページの札から来たとき（#2026-11-22-14-10）は、その回を含む場所を選んで寄る
  const fromHash = () => {
    const vid = decodeURIComponent(location.hash.slice(1));
    return vid ? places.find(p => p.visits.some(v => v.id === vid)) : null;
  };

  whenNear(pageMap, async () => {
    ml = await loadLib();
    const start = fromHash();
    map = new ml.Map({
      container: pageMap,
      style: STYLE,
      bounds: boundsOf(ml, places.map(p => [p.lng, p.lat])),
      fitBoundsOptions: { padding: 56, maxZoom: 15 },
      // ページを読み流しているときに、地図がスクロールを奪わないように
      cooperativeGestures: true,
      attributionControl: { compact: true },
      dragRotate: false,
      pitchWithRotate: false,
      locale: LOCALE,
    });
    map.touchZoomRotate.disableRotation();
    map.addControl(new ml.NavigationControl({ showCompass: false }), 'top-right');
    pageMap.append(card);

    map.on('load', () => {
      map.addSource('places', {
        type: 'geojson', data: features(),
        // 近い場所はひとまとめの丸にする。寄れば分かれる
        cluster: true, clusterRadius: 36, clusterMaxZoom: 14,
      });
      map.addLayer({
        id: 'clusters', type: 'circle', source: 'places', filter: ['has', 'point_count'],
        paint: { 'circle-color': NAVY, 'circle-radius': 12, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' },
      });
      map.addLayer({
        id: 'cluster-count', type: 'symbol', source: 'places', filter: ['has', 'point_count'],
        layout: { 'text-field': ['get', 'point_count_abbreviated'], 'text-font': FONT, 'text-size': 11, 'text-allow-overlap': true },
        paint: { 'text-color': '#fff' },
      });
      map.addLayer({
        id: 'place-halo', type: 'circle', source: 'places', filter: ['==', ['get', 'id'], ''],
        paint: { 'circle-color': 'rgba(23, 64, 107, .16)', 'circle-radius': 12 },
      });
      map.addLayer({
        id: 'place', type: 'circle', source: 'places', filter: ['!', ['has', 'point_count']],
        paint: { 'circle-color': NAVY, 'circle-radius': 5, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' },
      });
      map.addLayer({
        id: 'place-on', type: 'circle', source: 'places', filter: ['==', ['get', 'id'], ''],
        paint: { 'circle-color': INK, 'circle-radius': 7, 'circle-stroke-width': 2, 'circle-stroke-color': '#fff' },
      });
      // 同じ場所に何度も行っていれば、ピンの右上に回数を添える（まとめの丸と見分けるため、白地に墨）
      map.addLayer({
        id: 'place-count', type: 'symbol', source: 'places',
        filter: ['all', ['!', ['has', 'point_count']], ['>', ['get', 'visits'], 1]],
        layout: {
          'text-field': ['to-string', ['get', 'visits']], 'text-font': FONT, 'text-size': 10,
          'text-offset': [0.95, -0.95], 'text-allow-overlap': true,
        },
        paint: { 'text-color': INK, 'text-halo-color': '#fff', 'text-halo-width': 2.5 },
      });

      map.on('click', 'place', e => select(e.features[0].properties.id));
      map.on('click', 'clusters', async e => {
        const f = e.features[0];
        const zoom = await map.getSource('places').getClusterExpansionZoom(f.properties.cluster_id);
        map.easeTo({ center: f.geometry.coordinates, zoom, duration: 400 });
      });
      // 何もないところを押したらカードを閉じる
      map.on('click', e => {
        if (!map.queryRenderedFeatures(e.point, { layers: ['place', 'clusters'] }).length) select(null);
      });
      for (const layer of ['place', 'clusters']) {
        map.on('mouseenter', layer, () => { map.getCanvas().style.cursor = 'pointer'; });
        map.on('mouseleave', layer, () => { map.getCanvas().style.cursor = ''; });
      }
      if (start) select(start.id, { fly: true });
    });
    map.on('move', placeCard);
    narrow.addEventListener('change', placeCard);
  });

  addEventListener('keydown', e => {
    if (e.key === 'Escape' && sel && !document.querySelector('dialog[open]')) select(null);
  });
})();
