// 静的サイトジェネレータ。content/YYYY/MM/DD/HH-MM.md を読み、site/ に月ページ・日ページ・RSS を生成する。
// 依存なし。`node build.mjs` で一回ビルド、`node build.mjs --watch` で監視ビルド＋確認サーバ。
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
// 既定は content/ → site/。npm run ref は環境変数で別のディレクトリを指す。
const CONTENT = path.resolve(ROOT, process.env.HIBI_CONTENT || 'content');
const OUT = path.resolve(ROOT, process.env.HIBI_OUT || 'site');
let config; // build() のたびに site.config.json から読み直す
let homeDay; // 最新の日。/ はこの日のページと同じ内容になる（assets/vt.js が / を日として読むために head へ出す）
let hasMap; // 地図に載る場所が一つでもあるか。あれば地図ページを作り、末尾に「地図」を出す

// ログ用。ROOT の外（npm run ref の一時ディレクトリ）は絶対パスのまま出す。
const rel = p => p.startsWith(ROOT + path.sep) ? path.relative(ROOT, p) : p;

const DOW = ['日', '月', '火', '水', '木', '金', '土'];
const esc = s => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// 本文中のリンクは [表示文字](URL) と書く。対応するのはこれだけで、強調やコードはない。
// 置換は esc の後に掛ける。表示文字にも URL にも生の < > " は残らないので、
// リンクの形をした入力から新しいタグが生えることはない。
// 直前が ! のものは写真の記法なので拾わない（写真は行全体で書く）。
// URL の中の () は一段だけ入れ子を許す（Wikipedia の /Foo_(bar) のような形のため）
const INLINE_LINK = /(?<!!)\[([^\]\n]+)\]\(((?:https?:\/\/|\/)(?:[^\s()]|\([^\s()]*\))*)\)/g;
const inline = s => esc(s).replace(INLINE_LINK, (_, label, href) =>
  href.startsWith('/')
    ? `<a href="${href}">${label}</a>`
    : `<a href="${href}" target="_blank" rel="noopener">${label}</a>`);

/* ---------------- 画像サイズ ---------------- */

// width/height/aspect-ratio を必ず出すため、JPEG/PNG のヘッダから寸法を読む。
const imageSize = file => imageSizeOf(fs.readFileSync(file), file);

function imageSizeOf(buf, label) {
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    let orientation = 1;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xe1) orientation = exifOrientation(buf, i + 4, i + 2 + buf.readUInt16BE(i + 2)) ?? orientation;
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        const h = buf.readUInt16BE(i + 5), w = buf.readUInt16BE(i + 7);
        // ブラウザは EXIF の向きどおりに回して描く。5〜8 は 90° 回るので縦横を入れ替える
        return orientation >= 5 && orientation <= 8 ? { w: h, h: w } : { w, h };
      }
      i += 2 + buf.readUInt16BE(i + 2);
    }
  }
  throw new Error(`画像サイズを読めない: ${label}（JPEG/PNG のみ対応）`);
}

// APP1 の中身（start〜end）が Exif なら、IFD0 の Orientation（0x0112）を返す。なければ null
function exifOrientation(buf, start, end) {
  if (end > buf.length || buf.toString('latin1', start, start + 6) !== 'Exif\0\0') return null;
  const tiff = start + 6;
  const le = buf.toString('latin1', tiff, tiff + 2) === 'II';
  const u16 = o => le ? buf.readUInt16LE(o) : buf.readUInt16BE(o);
  const u32 = o => le ? buf.readUInt32LE(o) : buf.readUInt32BE(o);
  const ifd = tiff + u32(tiff + 4);
  if (ifd + 2 > end) return null;
  for (let n = u16(ifd), e = ifd + 2; n > 0 && e + 12 <= end; n--, e += 12) {
    if (u16(e) === 0x0112) return u16(e + 8);
  }
  return null;
}

/* ---------------- パース ---------------- */

// content/YYYY/MM/DD/HH-MM.md。一ファイルが一つの時刻ブロックで、時刻はファイル名から取る。
function collectEntries() {
  const entries = [];
  for (const y of subdirs(CONTENT, /^\d{4}$/)) {
    for (const m of subdirs(path.join(CONTENT, y), /^\d{2}$/)) {
      for (const d of subdirs(path.join(CONTENT, y, m), /^\d{2}$/)) {
        const dir = path.join(CONTENT, y, m, d);
        const files = fs.readdirSync(dir).filter(f => /^\d{2}-\d{2}\.md$/.test(f)).sort();
        if (!files.length) continue;
        entries.push({
          iso: `${y}-${m}-${d}`,
          segs: files.map(f => parseSegment(path.join(dir, f), f.slice(0, 5).replace('-', ':'))),
        });
      }
    }
  }
  // 暦順（古い日から）。一日の中の時刻が昇順なので、日と日のあいだも同じ向きに揃える。
  // 新着順が要るのは feed と検索だけで、そこは使う側で反転する。
  return entries.sort((a, b) => a.iso.localeCompare(b.iso));
}

function subdirs(dir, re) {
  return fs.readdirSync(dir)
    .filter(f => re.test(f) && fs.statSync(path.join(dir, f)).isDirectory())
    .sort();
}

function parseSegment(file, time) {
  const seg = { time, blocks: [] };
  let block = [];
  const flush = () => {
    if (!block.length) return;
    // 画像だけのブロックは一行につき一つの図になるので、配列で返ってくる
    const parsed = parseBlock(block);
    if (parsed?.type === 'map') {
      // 場所は本文の流れには置かず、時刻ブロックの属性にする。一つの時刻に一つだけ
      if (seg.place) throw new Error(`場所は一つの時刻に一つだけ（${file} に二つ以上ある）`);
      seg.place = { name: parsed.name, href: parsed.href, pos: parsed.pos, hidden: parsed.hidden };
    } else if (parsed) {
      seg.blocks.push(...(Array.isArray(parsed) ? parsed : [parsed]));
    }
    block = [];
  };
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (/^## \d{2}:\d{2}\s*$/.test(line)) {
      throw new Error(`時刻はファイル名で指定する（${file} に "${line.trim()}" がある）`);
    }
    if (line.trim() === '') { flush(); continue; }
    block.push(line);
  }
  flush();
  return seg;
}

function parseBlock(lines) {
  const first = lines[0];

  if (lines.every(l => /^!\[.*\]\(.+\)$/.test(l))) {
    return lines.map(l => {
      const m = l.match(/^!\[(.*)\]\((.+)\)$/);
      return { type: 'img', cap: m[1], src: m[2] };
    });
  }
  // URL を一行だけ置けば、その先に応じてカードか埋め込みになる。記法を選ばなくてよい。
  // 何になるかは URL の形で決まる（urlBlock）。「| …」でキャプションなどを補える。
  if (lines.length === 1 && /^https?:\/\//.test(first)) {
    const [url, ...rest] = first.split('|').map(s => s.trim());
    return urlBlock(url, rest, first);
  }
  // 「名前 | 地図のリンク」なら場所。公式の名前ではなく自分の言葉で呼びたいとき、
  // リンクのない場所を「名前 | 緯度, 経度」「名前 | 地図なし」と書くときの形。
  // 段落と見分けるため、名前の後ろは全部が地図のリンク・座標・「地図なし」のどれかであること。
  if (lines.length === 1 && first.includes('|')) {
    const [name, ...rest] = first.split('|').map(s => s.trim());
    if (name && rest.length && rest.every(isPlaceField)) return placeBlock(name, rest, first);
  }
  if (/^@追記(?:\s|$)/.test(first)) {
    // 日付は省略できる。日付に見えなければ、その行の残りがそのまま一段落目になる
    const rest = first.replace(/^@追記\s*/, '');
    const date = /^\d{1,4}[./-]\d{1,2}(?:[./-]\d{1,2})?$/.test(rest) ? rest : '';
    const head = !date && rest ? [rest] : [];
    return { type: 'add', date, paras: [...head, ...lines.slice(1)] };
  }
  if (lines.every(l => /^>/.test(l))) {
    const inner = lines.map(l => l.replace(/^>\s?/, ''));
    let cite = '';
    const last = inner[inner.length - 1];
    const cm = last.match(/^(?:--|――|——)\s*(.+)$/);
    if (cm && inner.length > 1) { cite = cm[1]; inner.pop(); }
    return { type: 'quote', text: inner.join(''), cite };
  }
  if (lines.every(l => /^- /.test(l))) {
    return { type: 'list', items: lines.map(l => l.slice(2)) };
  }
  return { type: 'p', text: lines.join('') };
}

/* ---------------- 整形ヘルパ ---------------- */

const disp = iso => iso.replaceAll('-', '.');
const dow = iso => {
  const [y, m, d] = iso.split('-').map(Number);
  return DOW[new Date(y, m - 1, d).getDay()];
};
const dayDir = iso => iso.replaceAll('-', '/');
const dayPath = iso => `/${dayDir(iso)}/`;
const monthPath = key => `/${key.replace('-', '/')}/`;
const monthLabel = key => {
  const [y, m] = key.split('-');
  return `${y}年${Number(m)}月`;
};
/* ---------------- URL の形で決まるブロック ---------------- */

// 一行だけの URL が何になるか。上から順に見て、どれでもなければリンクカード。
//   YouTube の動画           → 埋め込み（| キャプション）
//   X のポスト               → 埋め込み＋静的カード（| キャプション）。ポスト以外の x.com はリンクカード
//   Apple Music              → 埋め込み（| キャプション | tall）
//   地図のリンク             → この時刻の場所（| 緯度, 経度 | 地図なし）。名前と座標はリンクから取る
//   .jpg / .png              → 写真（| キャプション）
//   それ以外                 → リンクカード（| タイトル | 説明 | サイト名 | サムネイル。手書きは OGP より優先）
function urlBlock(url, rest, line) {
  const yt = youtubeId(url);
  if (yt) return { type: 'yt', id: yt, cap: rest[0] || '' };
  const tw = tweetId(url);
  if (tw) return { type: 'x', id: tw, href: url, cap: rest[0] || '' };
  if (/^https:\/\/(?:embed\.)?music\.apple\.com\//.test(url)) {
    // 共有リンク（music.apple.com）をそのまま書けるよう、埋め込み用ホストに変換する
    const src = url.replace(/^https:\/\/music\.apple\.com\//, 'https://embed.music.apple.com/');
    // 曲（?i= 付き）は小さいプレイヤー、アルバム・プレイリストは背の高いプレイヤー
    const isTrack = /[?&]i=\d/.test(url);
    return { type: 'am', url: src, cap: rest.find(f => f && f !== 'tall') || '', tall: rest.includes('tall') || !isTrack };
  }
  if (isMapUrl(url)) return placeBlock('', [url, ...rest], line);
  if (/\.(?:jpe?g|png)(?:[?#]|$)/i.test(url)) return { type: 'img', cap: rest[0] || '', src: url };
  const [title, desc, site, thumb] = rest;
  return { type: 'link', href: url, manual: { title, desc, site, thumb } };
}

// 場所。名前は空でもよく（リンクから取る）、残りは「リンク」「座標」「地図なし」を好きな順に。
// 位置ではなく形で見分ける（URL ならリンク、「数, 数」なら座標）。リンクなしで座標だけも書ける。
function placeBlock(name, rest, line) {
  const place = { type: 'map', name, href: '', pos: null, hidden: false };
  for (const f of rest.filter(Boolean)) {
    if (/^https?:\/\//.test(f)) place.href = f;
    else if (f === '地図なし') place.hidden = true;
    else if (parseLatLng(f)) place.pos = parseLatLng(f);
    else throw new Error(`場所の「${f}」が読めない（リンク・「緯度, 経度」・「地図なし」のどれかを書く）: "${line}"`);
  }
  if (!place.name && !place.href) throw new Error(`場所には名前かリンクを書く（"${line}" が読めない）`);
  return place;
}
const isPlaceField = f => isMapUrl(f) || f === '地図なし' || !!parseLatLng(f);

// 地図のリンク。Google マップ（共有リンクの maps.app.goo.gl・goo.gl/maps、google.*/maps、maps.google.*）と Apple マップ
const isMapUrl = s =>
  /^https?:\/\/(?:maps\.app\.goo\.gl\/|goo\.gl\/maps\/|(?:www\.)?google\.[a-z.]+\/maps(?:[/?#]|$)|maps\.google\.[a-z.]+\/|maps\.apple\.com\/)/.test(s);

// 地図の URL に入っている場所の名前。Google マップは /maps/place/名前/（+ は空白）、Apple マップは ?q= か ?name=。
// 同意画面（consent.google.com?continue=…）に包まれていてもデコードすれば拾える。
function nameFromMapUrl(url) {
  const decode = s => { try { return decodeURIComponent(s.replace(/\+/g, ' ')).trim(); } catch { return ''; } };
  const place = s => s.match(/\/maps\/place\/([^/?#]+)/)?.[1];
  const raw = place(url);
  if (raw) return decode(raw);
  const inner = decode(url);
  const again = place(inner);
  if (again) return again.replace(/\+/g, ' ').trim();
  try {
    const u = new URL(url);
    if (u.hostname === 'maps.apple.com') return (u.searchParams.get('name') || u.searchParams.get('q') || '').trim();
  } catch { /* URL として壊れていれば名前は無い */ }
  return '';
}

// x.com / twitter.com のポスト URL、または ID そのものから ID を取る
const tweetId = s => /^\d+$/.test(s)
  ? s
  : s.match(/(?:twitter|x)\.com\/[^/]+\/status(?:es)?\/(\d+)/)?.[1] || '';
// YouTube の各種 URL（youtu.be・watch?v=・shorts・live・embed）、または ID そのものから ID を取る
const youtubeId = s => /^[\w-]{11}$/.test(s)
  ? s
  : s.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/|embed\/|v\/))([\w-]{11})/)?.[1] || '';

// 「35.6806, 139.7990」の形の座標。緯度・経度の範囲を外れたものは座標と見なさない
function parseLatLng(s) {
  const m = String(s).match(/^\s*(-?\d{1,3}(?:\.\d+)?)\s*,\s*\+?(-?\d{1,3}(?:\.\d+)?)\s*$/);
  return m ? latLng(m[1], m[2]) : null;
}
function latLng(lat, lng) {
  const p = { lat: Number(lat), lng: Number(lng) };
  return Math.abs(p.lat) <= 90 && Math.abs(p.lng) <= 180 && !(p.lat === 0 && p.lng === 0) ? p : null;
}
// 二点のあいだの距離（m）。同じ場所かどうかと、隠す範囲の判定に使う
function distance(a, b) {
  const rad = d => d * Math.PI / 180;
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 2 * 6371000 * Math.asin(Math.sqrt(h));
}

// 画像は md と同じ日ディレクトリに置き、ファイル名で参照する。URL は日ページの隣になる
const isRemote = src => /^https?:\/\//.test(src);
const assetUrl = (src, iso) => isRemote(src) ? src : dayPath(iso) + src;
// OGP など絶対 URL が要るところで使う。外部 URL はそのまま通す
const absUrl = url => isRemote(url) ? url : config.baseUrl + url;

// 本文冒頭 60 文字。OGP・RSS の説明文に使う。
function excerpt(entry) {
  const text = entry.segs
    .flatMap(s => s.blocks)
    .filter(b => b.type === 'p')
    .map(b => b.text)
    .join('')
    .replace(INLINE_LINK, '$1'); // 抜粋は本文だけ。リンクは表示文字だけ残す
  return text.length > 60 ? text.slice(0, 60) + '…' : text;
}

function firstImage(entry) {
  for (const s of entry.segs) {
    const img = s.blocks.find(b => b.type === 'img');
    if (img) return img;
  }
  return null;
}

// 検索用。読める文字だけをブロックから拾って一本に繋ぐ。検索が当たる単位は一つの時刻ブロック。
// 埋め込みは取得できた本文とキャプションだけ（iframe の中身は持っていない）。
function segText(seg) {
  const out = [];
  const push = s => { if (s) out.push(String(s).replace(INLINE_LINK, '$1')); };
  push(seg.place?.name);
  for (const b of seg.blocks) {
    switch (b.type) {
      case 'p': push(b.text); break;
      case 'quote': push(b.text); push(b.cite); break;
      case 'list': b.items.forEach(push); break;
      case 'add': push(b.date ? `追記 ${b.date}` : '追記'); b.paras.forEach(push); break;
      case 'img': case 'yt': case 'am': push(b.cap); break;
      case 'link': push(b.title); push(b.desc); push(b.site); break;
      case 'x': push(b.post?.text); push(b.cap); break;
    }
  }
  return out.join(' ');
}

// HTML から取り出した文字列を素のテキストに戻す。OGP と X の oEmbed で共用する
const decodeEntities = s => s == null ? s : s
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&nbsp;/g, ' ').replace(/&mdash;/g, '—')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/* ---------------- リンクカードの OGP 取得 ---------------- */

const CACHE_FILE = path.join(ROOT, '.cache', 'linkcard.json');

// URL ごとの取得結果をキャッシュする。キャッシュがあればネットワークに出ない。
async function resolveLinkCards(entries) {
  const links = entries.flatMap(e => e.segs).flatMap(s => s.blocks).filter(b => b.type === 'link');
  const cache = fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};

  // タイトルまで手書きされているカードは取得不要
  const need = [...new Set(links.filter(b => !b.manual.title && !(b.href in cache)).map(b => b.href))];
  let fetched = 0;
  await Promise.all(need.map(async url => {
    try {
      cache[url] = await fetchOgp(url);
      fetched++;
    } catch (e) {
      console.warn(`linkcard: 取得失敗 ${url}（${e.message}）`);
    }
  }));
  if (fetched) {
    fs.mkdirSync(path.dirname(CACHE_FILE), { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
  }

  for (const b of links) {
    const og = cache[b.href] ?? {};
    const m = b.manual;
    b.title = m.title || og.title || b.href;
    b.desc = m.desc || og.desc || '';
    b.site = m.site || og.site || hostname(b.href);
    b.thumb = m.thumb || og.image || '';
  }
}

function hostname(url) {
  try { return new URL(url).hostname; } catch { return url; }
}

async function fetchOgp(url) {
  const res = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(10000),
    headers: { 'user-agent': 'Mozilla/5.0 (compatible; hibi-build)' },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const html = (await res.text()).slice(0, 500_000);

  // property= / name= どちらの書き方でも、属性順が違っても拾う
  const meta = name => {
    const tag = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${name}["'][^>]*>`, 'i'))?.[0];
    return tag?.match(/content=["']([^"']*)["']/)?.[1];
  };
  let image = decodeEntities(meta('og:image') || '');
  if (image) {
    try { image = new URL(image, res.url).href; } catch { image = ''; } // 相対 URL を解決
  }
  return {
    title: decodeEntities(meta('og:title')) || decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1]?.trim()) || '',
    desc: decodeEntities(meta('og:description') || meta('description')) || '',
    site: decodeEntities(meta('og:site_name')) || hostname(res.url),
    image,
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
}

/* ---------------- 外部画像の寸法取得 ---------------- */

const IMG_CACHE_FILE = path.join(ROOT, '.cache', 'imagesize.json');
const readImageCache = () => fs.existsSync(IMG_CACHE_FILE) ? JSON.parse(fs.readFileSync(IMG_CACHE_FILE, 'utf8')) : {};
function writeImageCache(cache) {
  fs.mkdirSync(path.dirname(IMG_CACHE_FILE), { recursive: true });
  fs.writeFileSync(IMG_CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
}

// 書く画面が R2 に置いた写真の寸法を先に覚えておく。次のビルドで resolveRemoteImages が取りに行かないで済む。
function rememberImageSize(url, size) {
  const cache = readImageCache();
  cache[url] = size;
  writeImageCache(cache);
}

// 外部 URL の画像はファイルから測れないので、ビルド時に落として測り、キャッシュする。
// 取れなかったものは寸法なしで出す（レイアウトは揺れるが、ビルドは止めない）。
async function resolveRemoteImages(entries) {
  const imgs = entries.flatMap(e => e.segs).flatMap(s => s.blocks)
    .filter(b => b.type === 'img' && isRemote(b.src));
  if (!imgs.length) return;
  const cache = readImageCache();

  const need = [...new Set(imgs.filter(b => !(b.src in cache)).map(b => b.src))];
  let fetched = 0;
  await Promise.all(need.map(async url => {
    try {
      const res = await fetch(url, {
        redirect: 'follow',
        signal: AbortSignal.timeout(10000),
        headers: { 'user-agent': 'Mozilla/5.0 (compatible; hibi-build)' },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      cache[url] = imageSizeOf(Buffer.from(await res.arrayBuffer()), url);
      fetched++;
    } catch (e) {
      console.warn(`画像: 寸法を取れない ${url}（${e.message}）`);
    }
  }));
  if (fetched) writeImageCache(cache);

  for (const b of imgs) b.size = cache[b.src] ?? null;
}

/* ---------------- X ポストの取得 ---------------- */

const X_CACHE_FILE = path.join(ROOT, '.cache', 'xpost.json');

// ポストごとの取得結果をキャッシュする。ここで取った中身が、iframe を出せないときのカードになる。
async function resolveXPosts(entries) {
  const posts = entries.flatMap(e => e.segs).flatMap(s => s.blocks).filter(b => b.type === 'x');
  if (!posts.length) return;
  const cache = fs.existsSync(X_CACHE_FILE) ? JSON.parse(fs.readFileSync(X_CACHE_FILE, 'utf8')) : {};

  const need = [...new Set(posts.filter(b => !(b.id in cache)).map(b => b.id))];
  let fetched = 0;
  await Promise.all(need.map(async id => {
    try {
      cache[id] = await fetchXPost(id);
      fetched++;
    } catch (e) {
      console.warn(`x: 取得失敗 ${id}（${e.message}）。カードは URL だけになる`);
    }
  }));
  if (fetched) {
    fs.mkdirSync(path.dirname(X_CACHE_FILE), { recursive: true });
    fs.writeFileSync(X_CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
  }

  // 一度取れたポストは、あとで消されてもキャッシュに残る。カードとしては読めるままになる。
  for (const b of posts) b.post = cache[b.id] || null;
}

// oEmbed は本文・表示名・ハンドル・日付だけを返す。画像と動画は入ってこない。
async function fetchXPost(id) {
  const api = 'https://publish.twitter.com/oembed?omit_script=1&dnt=true&lang=ja&url=' +
    encodeURIComponent(`https://twitter.com/i/status/${id}`);
  const res = await fetch(api, { redirect: 'follow', signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`); // 消されたポスト・非公開アカウントは 404
  const json = await res.json();
  const html = String(json.html || '');

  const bodyHtml = html.match(/<p[^>]*>([\s\S]*?)<\/p>/)?.[1] ?? '';
  // 日付は blockquote 末尾のリンク。lang=ja なので「2006年3月21日」で来る
  const dateText = html.match(/<a href="[^"]*"[^>]*>([^<]*)<\/a>\s*<\/blockquote>/)?.[1] ?? '';
  const dm = dateText.match(/(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const date = dm ? `${dm[1]}.${dm[2].padStart(2, '0')}.${dm[3].padStart(2, '0')}` : '';

  // 本文中のリンクは t.co の短縮 URL で来る。読めないので元の URL に戻す
  const tco = [...new Set([...bodyHtml.matchAll(/href="(https:\/\/t\.co\/\w+)"/g)].map(m => m[1]))];
  const expanded = new Map(await Promise.all(tco.map(async u => [u, await expandTco(u)])));

  let media = false;
  const text = decodeEntities(bodyHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<a href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g, (_, href, label) => {
      // 画像・動画への pic リンクは中身が出せないので落とし、あることだけ note に残す
      if (/^pic\.(?:twitter|x)\.com\//.test(label)) { media = true; return ''; }
      if (!/^https:\/\/t\.co\//.test(href)) return label; // ハッシュタグ・メンションは文字のまま
      const full = expanded.get(href);
      if (!full) return label;
      // ポスト本文では URL が直前の語にくっついていることがある。展開すると読めなくなるので離す
      return ' ' + full.replace(/^https?:\/\//, '').replace(/\/$/, '');
    })
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();

  return {
    name: json.author_name || '',
    handle: json.author_url ? '@' + json.author_url.split('/').pop() : '',
    url: json.url || `https://x.com/i/status/${id}`,
    date,
    text,
    media,
    fetchedAt: new Date().toISOString().slice(0, 10),
  };
}

// t.co は本文を持たないリダイレクトなので、Location を辿るだけでよい
async function expandTco(url) {
  let current = url;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(current, { redirect: 'manual', signal: AbortSignal.timeout(10000) });
      const next = res.headers.get('location');
      if (!next) return current === url ? '' : current;
      current = new URL(next, current).href;
      if (!/^https?:\/\/t\.co\//.test(current)) return current;
    } catch {
      return '';
    }
  }
  return current;
}

/* ---------------- 場所の名前と座標 ---------------- */

const PLACE_CACHE_FILE = path.join(ROOT, '.cache', 'place.json');

// 名前や座標を手で書いていない場所は、地図のリンクから取る。
// 長い URL なら URL そのものに名前と座標が入っている。共有リンク（maps.app.goo.gl など）はリダイレクトを辿る。
// Maps Platform の API は使わない（キーも課金も要らない）。リンクごとの結果をキャッシュし、
// 取れなかったものは警告だけ出す（座標が無ければ地図に載せない。名前が無ければ札はリンクの文字になる）。
async function resolvePlaces(entries) {
  const places = entries.flatMap(e => e.segs).map(s => s.place)
    .filter(p => p && p.href && (!p.name || (!p.pos && !p.hidden)));
  if (!places.length) return;
  const cache = fs.existsSync(PLACE_CACHE_FILE) ? JSON.parse(fs.readFileSync(PLACE_CACHE_FILE, 'utf8')) : {};

  // URL そのもの → キャッシュ、の順に見て分かっているもの
  const known = href => {
    const c = coordsFromUrl(href) || (cache[href]?.lat != null ? cache[href] : null);
    return { pos: c ? { lat: c.lat, lng: c.lng } : null, name: nameFromMapUrl(href) || cache[href]?.name || '' };
  };
  const lacking = p => {
    const k = known(p.href);
    return (!p.name && !k.name) || (!p.pos && !p.hidden && !k.pos);
  };
  const need = [...new Set(places.filter(lacking).map(p => p.href))];
  let fetched = 0;
  await Promise.all(need.map(async url => {
    try {
      cache[url] = { ...cache[url], ...await retry(() => followPlace(url)), fetchedAt: new Date().toISOString().slice(0, 10) };
      fetched++;
    } catch (e) {
      console.warn(`map: リンクの先を調べられない ${url}（${e.message}）`);
    }
  }));
  if (fetched) {
    fs.mkdirSync(path.dirname(PLACE_CACHE_FILE), { recursive: true });
    fs.writeFileSync(PLACE_CACHE_FILE, JSON.stringify(cache, null, 2) + '\n');
  }

  for (const p of places) {
    const k = known(p.href);
    if (!p.pos && k.pos) p.pos = k.pos;
    if (!p.pos && !p.hidden) console.warn(`map: 座標が分からない ${p.href}。「| 緯度, 経度」を書き足せば地図に載る`);
    if (!p.name) {
      if (k.name) p.name = k.name;
      else {
        console.warn(`map: 名前が分からない ${p.href}。「名前 | リンク」と書けば名前を付けられる`);
        p.name = p.href.replace(/^https?:\/\//, '');
      }
    }
  }
}

// 共有リンクの先はときどき通らない（混み合い・一時的なエラー）ので、少し待って何度か試す
async function retry(fn, times = 3) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= times) throw e;
      await new Promise(r => setTimeout(r, 700 * i));
    }
  }
}

// 地図の URL に入っている座標を拾う。強いものから順に見る。
//   !3d緯度!4d経度   … 場所そのものの位置（Google マップの place の URL）
//   q= / ll= など     … 座標で指した URL（Apple マップの ll= もここ）
//   /search/緯度,経度 … 座標で検索した URL
//   @緯度,経度,17z    … 画面の中心。場所の URL ならほぼ場所の位置
// 同意画面（consent.google.com?continue=…）に飛ばされても、続きの URL が中に入っているので
// デコードしてから探せば拾える。
function coordsFromUrl(url) {
  let s = url;
  try { s = decodeURIComponent(url); } catch { /* 壊れたエスケープはそのまま探す */ }
  const n = '(-?\\d{1,3}\\.\\d+)';
  const patterns = [
    new RegExp(`!3d${n}!4d${n}`),
    new RegExp(`[?&](?:q|query|ll|sll|center|destination|daddr)=${n}\\s*,\\s*\\+?${n}`),
    new RegExp(`/(?:search|place|dir)/${n},\\s*\\+?${n}`),
    new RegExp(`@${n},${n}`),
  ];
  for (const re of patterns) {
    const m = s.match(re);
    const p = m && latLng(m[1], m[2]);
    if (p) return p;
  }
  return null;
}

// リダイレクトを辿りながら、途中の URL から名前と座標を拾う。両方そろえば止まる。
// 行き着いた先まで来てもどちらかが足りなければ、本文からも探す。どちらも見つからなければ失敗。
async function followPlace(url) {
  const found = {};
  const take = u => {
    const c = coordsFromUrl(u);
    if (c && found.lat == null) Object.assign(found, c);
    if (!found.name) found.name = nameFromMapUrl(u);
  };
  const done = () => found.lat != null && found.name;
  let current = url;
  for (let i = 0; i < 6; i++) {
    const res = await fetch(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(10000),
      headers: { 'user-agent': 'Mozilla/5.0 (compatible; hibi-build)' },
    });
    const next = res.headers.get('location');
    if (!next) {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      // 行き着いた先の本文にしか無いことがある（座標は地図の初期表示の中心として、名前は title に）
      const html = (await res.text()).slice(0, 2_000_000);
      const c = coordsFromHtml(html);
      if (c && found.lat == null) Object.assign(found, c);
      if (!found.name) found.name = nameFromHtml(html);
      break;
    }
    current = new URL(next, current).href;
    take(current);
    if (done()) break;
    if (i === 5) throw new Error('リダイレクトが多すぎる');
  }
  if (found.lat == null && !found.name) throw new Error('行き先に名前も座標も見当たらない');
  if (!found.name) delete found.name;
  return found;
}

function coordsFromHtml(html) {
  // Google マップのページは初期表示を [[[距離, 経度, 緯度], …]] の形で埋めている（緯度と経度の順が逆）
  const m = html.match(/APP_INITIALIZATION_STATE=\[\[\[-?[\d.]+,(-?\d{1,3}\.\d+),(-?\d{1,3}\.\d+)\]/);
  if (m) return latLng(m[2], m[1]);
  // 共有用の静止画（og:image）の center= にも入っている
  const s = html.match(/center=(-?\d{1,3}\.\d+)(?:%2C|,)(-?\d{1,3}\.\d+)/i);
  return s ? latLng(s[1], s[2]) : null;
}

// 地図ページの title（「店名 - Google マップ」）か og:title から名前を取る
function nameFromHtml(html) {
  const og = html.match(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i)?.[1]
    || html.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:title["']/i)?.[1];
  const title = og || html.match(/<title>([^<]+)<\/title>/i)?.[1] || '';
  return decodeEntities(title).replace(/\s*[-–·]\s*Google\s*(?:マップ|Maps)\s*$/i, '').trim();
}

// 地図に載せる場所をまとめる。一つの訪問が一つの時刻ブロック。
// 同じ名前か、30m 以内なら同じ場所として一本のピンにまとめる（同じ店を書き分けても、同じビルの別の店でも困らないように）。
// 公開する座標は site.config.json の map.precision の桁で丸め、map.hide の円の中は載せない。
// 日ページの札と、その日の小さな地図もここで決めた座標（seg.place.at）を使う。
const SAME_PLACE_M = 30;
function collectPlaces(entries) {
  const precision = Number.isInteger(config.map?.precision) ? config.map.precision : 4;
  const hide = (config.map?.hide || []).map(h => ({ at: parseLatLng(h.near), radius: Number(h.radius) || 0 }));
  if (hide.some(h => !h.at)) throw new Error('site.config.json の map.hide は { "near": "緯度, 経度", "radius": m } で書く');
  const round = v => Number(v.toFixed(precision));

  const groups = [];
  for (const e of entries) {
    for (const s of e.segs) {
      const p = s.place;
      if (!p) continue;
      p.vid = `${e.iso}-${timeId(s.time)}`;
      if (p.hidden || !p.pos || hide.some(h => distance(h.at, p.pos) <= h.radius)) continue;
      p.at = { lat: round(p.pos.lat), lng: round(p.pos.lng) };
      const visit = { e, s, p };
      const g = groups.find(g => g.visits.some(v => v.p.name === p.name || distance(v.p.pos, p.pos) <= SAME_PLACE_M));
      if (g) g.visits.push(visit);
      else groups.push({ visits: [visit] });
    }
  }
  // 名前・位置・リンクは一番新しい訪問のものを使う。新しく訪れた場所ほど前に来る
  return groups
    .map(g => {
      const visits = g.visits.reverse();
      const last = visits[0].p;
      return {
        name: last.name,
        lat: last.at.lat,
        lng: last.at.lng,
        href: visits.find(v => v.p.href)?.p.href || '',
        visits: visits.map(({ e, s, p }) => {
          const imgs = s.blocks.filter(b => b.type === 'img');
          return {
            id: p.vid,
            d: e.iso,
            w: dow(e.iso),
            m: s.time,
            text: segPlain(s),
            ...(imgs.length ? { photo: assetUrl(imgs[0].src, e.iso), photos: imgs.length } : {}),
            // 一覧で升の幅を決めるための、一枚目の寸法。ページに埋める JSON には入れない（mapPageHtml で落とす）
            size: imgs.length ? figureSize(imgs[0], e.iso) : null,
          };
        }),
      };
    })
    .sort((a, b) => (b.visits[0].d + b.visits[0].m).localeCompare(a.visits[0].d + a.visits[0].m))
    .map((g, i) => ({ id: `p${i + 1}`, ...g }));
}

// 地図のカードと一覧に出す本文。文字だけを拾い、リンクは表示文字にする。長いものは切る（表示側でも三行で切る）
function segPlain(seg) {
  const out = [];
  for (const b of seg.blocks) {
    if (b.type === 'p' || b.type === 'quote') out.push(b.text);
    else if (b.type === 'list') out.push(...b.items);
    else if (b.type === 'add') out.push(...b.paras);
  }
  const text = out.join(' ').replace(INLINE_LINK, '$1').replace(/\s+/g, ' ').trim();
  return text.length > 160 ? text.slice(0, 160) + '…' : text;
}

/* ---------------- レンダリング ---------------- */

function renderBlock(b, iso) {
  switch (b.type) {
    case 'p':
      return `<p>${inline(b.text)}</p>`;
    case 'quote':
      return `<blockquote><span class="q-body">${inline(b.text)}</span>${
        b.cite ? `<cite>${inline(b.cite)}</cite>` : ''
      }</blockquote>`;
    case 'list':
      return `<ul>${b.items.map(i => `<li>${inline(i)}</li>`).join('')}</ul>`;
    case 'add': {
      // ラベルは一段落目の頭に置く。本文の流れを切らずに続けて読ませるため。
      const paras = b.paras.length ? b.paras : [''];
      const label = `<span class="add-label">追記${b.date ? ` ${esc(b.date)}` : ''}</span>`;
      return `<aside class="addendum">${
        paras.map((p, i) => `<p>${i === 0 ? label : ''}${inline(p)}</p>`).join('')
      }</aside>`;
    }
    case 'link': {
      // サムネイルはラッパーに絶対配置し、画像の固有サイズがカードの高さに影響しないようにする
      const thumb = b.thumb
        ? `<span class="card-thumb"><img src="${esc(assetUrl(b.thumb, iso))}" alt="" loading="lazy" decoding="async"></span>`
        : '';
      return `<a class="card${b.thumb ? ' card--thumb' : ''}" href="${esc(b.href)}" target="_blank" rel="noopener">` +
        `<span class="card-text">` +
        `<span class="card-title">${esc(b.title)}</span>` +
        (b.desc ? `<span class="card-desc">${esc(b.desc)}</span>` : '') +
        `<span class="card-site">${esc(b.site)}</span>` +
        `</span>${thumb}</a>`;
    }
    case 'yt':
      return `<figure class="embed"><iframe class="embed-yt" src="https://www.youtube-nocookie.com/embed/${esc(b.id)}"` +
        ` title="${esc(b.cap || 'YouTube')}" loading="lazy"` +
        ` allow="accelerometer; clipboard-write; encrypted-media; picture-in-picture; web-share" allowfullscreen></iframe>` +
        (b.cap ? `<figcaption>${esc(b.cap)}</figcaption>` : '') + `</figure>`;
    case 'am':
      return `<figure class="embed"><iframe class="embed-am${b.tall ? ' embed-am--tall' : ''}" src="${esc(b.url)}"` +
        ` title="${esc(b.cap || 'Apple Music')}" loading="lazy"` +
        ` allow="autoplay *; encrypted-media *; clipboard-write"` +
        ` sandbox="allow-forms allow-popups allow-same-origin allow-scripts allow-storage-access-by-user-activation allow-top-navigation-by-user-activation"></iframe>` +
        (b.cap ? `<figcaption>${esc(b.cap)}</figcaption>` : '') + `</figure>`;
    case 'x': {
      // HTML に入るのはカードのほう。iframe は読み込めたときだけ、スクリプトが上に載せる。
      // JS を切っていても、X に繋がらなくても、ポストが消えても、このカードが残る。
      const p = b.post;
      const href = p?.url || b.href;
      // 取得できていればハンドルはそこから。駄目なら書かれた URL から拾う
      // （ID だけで書いたときの /i/status/ は誰のものでもないので拾わない）
      const fromHref = b.href.match(/(?:twitter|x)\.com\/([^/]+)\/status/)?.[1] ?? '';
      const handle = p?.handle || (fromHref === 'i' ? '' : fromHref);
      const head = `<span class="xcard-head"><span class="xcard-mark">X</span>` +
        (handle ? `<span>${esc(handle.startsWith('@') ? handle : '@' + handle)}</span>` : '') +
        (p?.date ? `<span class="xcard-date">${esc(p.date)}</span>` : '') + `</span>`;
      const text = p?.text
        ? esc(p.text).replace(/\n/g, '<br>')
        : esc(href); // 取得に失敗したときは URL だけのカードになる
      return `<figure class="embed embed-x" data-x-id="${esc(b.id)}"` +
        ` data-x-title="${esc(b.cap || 'X のポスト')}">` +
        `<a class="xcard" href="${esc(href)}" target="_blank" rel="noopener">` +
        `${head}<span class="xcard-body">${text}</span>` +
        (p?.media ? `<span class="xcard-note">画像・動画あり — X で見る</span>` : '') +
        `</a>` +
        (b.cap ? `<figcaption>${esc(b.cap)}</figcaption>` : '') + `</figure>`;
    }
  }
}

// 写真の寸法。外部 URL は resolveRemoteImages で測ったものを使う。ローカルはファイルから読む
const figureSize = (im, iso) =>
  isRemote(im.src) ? im.size : imageSize(path.join(CONTENT, dayDir(iso), im.src));

function renderFigure(im, iso) {
  const size = figureSize(im, iso);
  const dim = size ? ` width="${size.w}" height="${size.h}" style="aspect-ratio:${size.w}/${size.h}"` : '';
  return `<figure class="photos">` +
    `<img src="${esc(assetUrl(im.src, iso))}"${dim} alt="" loading="lazy" decoding="async">` +
    (im.cap ? `<figcaption>${esc(im.cap)}</figcaption>` : '') + `</figure>`;
}

// id は日付の下の時刻の並び（.times）から飛ぶ先。ファイル名と同じ HH-MM。
// 月ページは一枚に複数の日が載り、同じ時刻が別の日と衝突するので id を置かない。
// 見出し行は時刻と罫線、その右端に場所。場所は名前だけの札にする。
// 地図に載っている場所は、地図ページのその場所へ飛ぶ（外の地図へのリンクは地図ページのカードに置く）。
// 載っていない場所（座標が無い・地図なし・隠す範囲の中）は、書かれたリンクへそのまま飛ぶ。
const PIN_SVG = `<svg class="place-pin" viewBox="0 0 16 16" aria-hidden="true">` +
  `<path d="M8 1.5a4.5 4.5 0 0 1 4.5 4.5c0 3.3-4.5 8.5-4.5 8.5S3.5 9.3 3.5 6A4.5 4.5 0 0 1 8 1.5Z"/>` +
  `<circle cx="8" cy="6" r="1.6"/></svg>`;
function renderPlace(place) {
  const body = `${PIN_SVG}<span class="place-name">${esc(place.name)}</span>`;
  if (place.at) return `<a class="place" href="/map/#${place.vid}" title="地図で見る">${body}</a>`;
  return place.href
    ? `<a class="place" href="${esc(place.href)}" target="_blank" rel="noopener">${body}</a>`
    : `<span class="place">${body}</span>`;
}

// その日の小さな地図。地図に載る場所が二か所以上ある日だけ、本文の終わりに出す。
// 時刻の順に番号を振り、assets/map.js が点線でつなぐ。地図そのものはスクリプトが動いたときだけ出し
// （hidden を外す）、番号と時刻と場所の並びはスクリプトが無くても読める。
function renderDayMap(entry) {
  const stops = entry.segs.filter(s => s.place?.at);
  const spots = new Set(stops.map(s => `${s.place.at.lat},${s.place.at.lng}`));
  if (spots.size < 2) return '';
  const points = stops.map(s => [s.place.at.lng, s.place.at.lat]);
  const legend = stops.map((s, i) =>
    `<li><a href="#${timeId(s.time)}"><span class="daymap-n">${i + 1}</span>` +
    `<span class="daymap-t">${s.time}</span>${esc(s.place.name)}</a></li>`).join('');
  return `<section class="daymap" aria-label="この日の場所">` +
    `<div class="daymap-head">この日の場所</div>` +
    `<div class="daymap-map" data-points="${esc(JSON.stringify(points))}" hidden></div>` +
    `<div class="daymap-foot"><ol class="daymap-legend">${legend}</ol>` +
    `<a class="daymap-more" href="/map/#${stops[0].place.vid}">地図で見る →</a></div>` +
    `</section>`;
}

function renderSeg(seg, iso, { anchor }) {
  const parts = [`<div class="seghead"><time datetime="${iso}T${seg.time}">${seg.time}</time>${
    seg.place ? renderPlace(seg.place) : ''
  }</div>`];
  for (const b of seg.blocks) {
    parts.push(b.type === 'img' ? renderFigure(b, iso) : renderBlock(b, iso));
  }
  return `<div class="seg"${anchor ? ` id="${timeId(seg.time)}"` : ''}><div class="prose">${parts.join('')}</div></div>`;
}

const timeId = time => time.replace(':', '-');

// linkDate: 月ページでは日付が日ページへのリンク、日ページではリンクにしない。
// data-day: 一覧と日のあいだの遷移で、同じ日の記事を両方のページで見つけるための目印（assets/vt.js）。
// 日付の下にその日の時刻を並べ、押すとその時刻ブロックへ飛ぶ。
// 日ページはページの中のアンカー、月ページは日ページのアンカー（日付と同じく日へ移る）。
function renderArticle(entry, { linkDate }) {
  const anchor = !linkDate;
  const dateInner = `<span class="date">${disp(entry.iso)}</span><span class="dow">${dow(entry.iso)}</span>`;
  const meta = linkDate
    ? `<a class="datelink" href="${dayPath(entry.iso)}">${dateInner}</a>`
    : `<span class="datelink">${dateInner}</span>`;
  const base = anchor ? '' : dayPath(entry.iso);
  const times = `<nav class="times" aria-label="この日の時刻">${
    entry.segs.map(s => `<a href="${base}#${timeId(s.time)}">${s.time}</a>`).join('')
  }</nav>`;
  return `<article data-day="${entry.iso}"><div class="meta">${meta}${times}</div><div class="body">${
    entry.segs.map(s => renderSeg(s, entry.iso, { anchor })).join('')
  }${anchor ? renderDayMap(entry) : ''}</div></article>`;
}

// 縦の並びが暦順（月ページなら 1 日が上、31 日が下）なので、ページャも同じ向きに揃える。
// 左が過去、右が未来。カレンダーの繰り方と同じ。
function pagerItem(target, key, side) {
  const k = `<span class="k">${side === 'left' ? `← ${key}` : `${key} →`}</span>`;
  const right = side === 'right' ? ' right' : '';
  if (!target) return `<span class="off${right}">${k}<span>—</span></span>`;
  return `<a${right ? ' class="right"' : ''} href="${target.href}">${k}<span>${esc(target.label)}</span></a>`;
}

// X の埋め込み iframe は高さが決まっていない。iframe 自身が postMessage で高さを伝えてくるので、
// それを受け取ってから表に出す。受け取れなければカードのままにする。
// 埋め込みが高さを送ってくるのは実寸の高さがあるときだけで、visibility:hidden や高さ 0 では黙る。
// そのため仮の高さを持たせたまま、カードの上に opacity:0 で重ねて読み込ませる（CSS 側を参照）。
const X_SCRIPT = `<script>
(() => {
  const figs = [...document.querySelectorAll('.embed-x[data-x-id]')];
  if (!figs.length) return;
  const frames = new Map();
  addEventListener('message', e => {
    if (e.origin !== 'https://platform.twitter.com') return;
    const call = e.data && e.data['twttr.embed'];
    if (!call || !/resize/.test(call.method || '')) return;
    const height = call.params && call.params[0] && call.params[0].height;
    if (!height) return;
    for (const [fig, frame] of frames) {
      if (frame.contentWindow === e.source) {
        frame.style.height = height + 'px';
        fig.classList.add('is-live');
      }
    }
  });
  const load = fig => {
    const frame = document.createElement('iframe');
    frame.className = 'embed-x-frame';
    frame.title = fig.dataset.xTitle || 'X';
    frame.src = 'https://platform.twitter.com/embed/Tweet.html?id=' +
      encodeURIComponent(fig.dataset.xId) + '&theme=light&dnt=true&lang=ja&hideThread=true';
    fig.prepend(frame);
    frames.set(fig, frame);
  };
  // 画面に近づくまで X には何も取りに行かない
  const io = new IntersectionObserver((es, obs) => {
    for (const en of es) if (en.isIntersecting) { obs.unobserve(en.target); load(en.target); }
  }, { rootMargin: '400px' });
  figs.forEach(fig => io.observe(fig));
})();
<\/script>`;

// 末尾の一行。ページに常に見えているのは「日付」「検索」の二語だけで、どちらも押すと覆いが出る。
// 日付は記述のある日をカレンダーで出して移る（assets/jump.js、日の一覧は /days.json）。
// 検索は /search.json を読んでブラウザ側で絞り込む（assets/search.js）。
// どちらのボタンも hidden にしてあり、スクリプトが動いたときだけ出る（JS が無いと開けないため）。
// あいだの中黒も hidden で、二語とも出たときだけ引く。
// 地図に載る場所があれば、三つ目に「地図」を足す。こちらはただのリンクなので JS が無くても出る。
// その前の中黒は、前の二語のどちらかが出ているときだけ CSS で出す（style.css の .foot-sep--map）。
const foot = ({ hereMap = false } = {}) => `<footer class="foot"><span class="foot-nav">` +
  `<button class="foot-item is-date jump-open" type="button" hidden>日付</button>` +
  `<span class="foot-sep" hidden>·</span>` +
  `<button class="foot-item is-search search-open" type="button" hidden>検索</button>` +
  (hasMap ? `<span class="foot-sep foot-sep--map">·</span>` +
    `<a class="foot-item is-map" href="/map/"${hereMap ? ' aria-current="page"' : ''}>地図</a>` : '') +
  `</span></footer>`;

const JUMP_DIALOG = `<dialog class="jump" aria-label="日付で移る">` +
  `<div class="jump-head">` +
  `<button class="jump-prev" type="button" aria-label="前の月">‹</button>` +
  `<a class="jump-title"></a>` +
  `<button class="jump-next" type="button" aria-label="次の月">›</button>` +
  `</div><div class="jump-grid"></div></dialog>`;
const SEARCH_DIALOG = `<dialog class="search" aria-label="本文を検索">` +
  `<input class="search-input" type="search" placeholder="検索" aria-label="本文を検索"` +
  ` autocomplete="off" autocapitalize="off" spellcheck="false">` +
  `<div class="search-panel" hidden></div></dialog>`;

function pageShell({ title, description, canonical, og, body, hereMap = false }) {
  // 地図は assets/map.js が描く。地図ページと、小さな地図のある日ページでだけ読む
  // （地図のライブラリはそこから、要るときにだけ取りに行く）。
  const withMap = hereMap || body.includes('class="daymap-map"');
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    // / は最新の日ページの写しなので、パスからは日が読めない。vt.js がその対応を知るために置く。
    `<meta name="home-day" content="${homeDay}">`,
    `<title>${esc(title)}</title>`,
    description ? `<meta name="description" content="${esc(description)}">` : '',
    canonical ? `<link rel="canonical" href="${esc(canonical)}">` : '',
    `<meta property="og:site_name" content="${esc(config.title)}">`,
    ...(og || []),
    // 自前の og:image を持たないページ（家・月・写真の無い日・404）には家の板を出す。
    // 写真のある日はその写真が上で入っているので、ここは通らない。
    (og || []).some(t => t.includes('og:image')) ? ''
      : `<meta property="og:image" content="${esc(absUrl('/assets/og.png'))}">`,
    // 板そのものが墨なので、タブの明暗にかかわらず同じ絵でいい（明暗別の指定は要らない）。
    `<link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">`,
    // iOS のホーム画面用。SVG を読まないので PNG が要る（scripts/icon.mjs で書き出す）。
    `<link rel="apple-touch-icon" href="/assets/apple-touch-icon.png">`,
    `<link rel="alternate" type="application/rss+xml" title="${esc(config.title)}" href="/feed.xml">`,
    `<link rel="preconnect" href="https://fonts.googleapis.com">`,
    `<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>`,
    // 実際に使うウェイトだけ。Barlow は .date の 600、Shippori は blockquote の 400、
    // Roboto Mono は 400 のみ（未使用の 500 を足すと @font-face が倍になり、その CSS は描画を止める）
    `<link href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@600&family=Shippori+Mincho:wght@400&family=Roboto+Mono:wght@400&display=swap" rel="stylesheet">`,
    `<link rel="stylesheet" href="/assets/style.css">`,
    `<script src="/assets/search.js" defer></script>`,
    `<script src="/assets/jump.js" defer></script>`,
    // vt.js は defer にしない。pagereveal は最初の描画のときに飛んでくるので、
    // 解析の終わりまで待つ defer だと登録が間に合わず、行き先の記事に名前が付かない。
    `<script src="/assets/vt.js"></script>`,
    withMap ? `<script src="/assets/map.js" defer></script>` : '',
  ].filter(Boolean).join('\n');
  return `<!DOCTYPE html>
<html lang="ja">
<head>
${head}
</head>
<body>
<div class="wrap">
${body}
${foot({ hereMap })}
</div>
${SEARCH_DIALOG}
${JUMP_DIALOG}
${body.includes('class="embed embed-x"') ? X_SCRIPT + '\n' : ''}</body>
</html>
`;
}

/* ---------------- ページ生成 ---------------- */

function monthPageHtml(entries, monthKeys, key) {
  const mi = monthKeys.indexOf(key);
  const inMonth = entries.filter(e => e.iso.slice(0, 7) === key);
  const canonical = config.baseUrl + monthPath(key);
  const nav = (k, side) =>
    pagerItem(k ? { href: monthPath(k), label: monthLabel(k) } : null, side === 'left' ? '前の月' : '次の月', side);
  const body =
    `<main>${inMonth.map(e => renderArticle(e, { linkDate: true })).join('\n')}</main>\n` +
    `<nav class="pager pager--month" aria-label="月の移動">${nav(monthKeys[mi - 1], 'left')}${nav(monthKeys[mi + 1], 'right')}</nav>`;
  return pageShell({
    title: `${monthLabel(key)} | ${config.title}`,
    canonical,
    og: [
      `<meta property="og:type" content="website">`,
      `<meta property="og:title" content="${esc(monthLabel(key))}">`,
      `<meta property="og:url" content="${esc(canonical)}">`,
    ],
    body,
  });
}

// home は / のとき。中身は最新の日ページの丸写しだが、共有されたときに「その日の記事」ではなく
// 「日々というサイト」として出したいので、題と og だけ差し替える。og:image は持たせないので、
// pageShell の既定（家の板）がそのまま入る（今日写真を貼ったかどうかで顔が変わらない）。
//
// canonical は日ページのまま動かさない。assets/jump.js と scripts/edit.js が
// / の「今いる日」をここから読んでいて、向き先を変えると日付ジャンプと投稿が黙って壊れる。
function dayPageHtml(entries, entry, { home = false } = {}) {
  const idx = entries.indexOf(entry);
  const monthKey = entry.iso.slice(0, 7);
  const url = config.baseUrl + dayPath(entry.iso);
  const description = excerpt(entry);
  const image = firstImage(entry);
  const nav = (e, side) =>
    pagerItem(e ? { href: dayPath(e.iso), label: `${disp(e.iso)} ${dow(e.iso)}` } : null, side === 'left' ? '前の日' : '次の日', side);
  const body =
    `<a class="back" href="${monthPath(monthKey)}">← ${esc(monthLabel(monthKey))}の一覧へ</a>\n` +
    `<main>${renderArticle(entry, { linkDate: false })}</main>\n` +
    `<nav class="pager pager--day" aria-label="日の移動">${nav(entries[idx - 1], 'left')}${nav(entries[idx + 1], 'right')}</nav>`;
  return pageShell({
    title: home ? config.title : `${disp(entry.iso)} | ${config.title}`,
    description,
    canonical: url,
    og: home ? [
      `<meta property="og:type" content="website">`,
      `<meta property="og:title" content="${esc(config.title)}">`,
      `<meta property="og:description" content="${esc(description)}">`,
      `<meta property="og:url" content="${esc(config.baseUrl + '/')}">`,
    ] : [
      `<meta property="og:type" content="article">`,
      `<meta property="og:title" content="${disp(entry.iso)}">`,
      `<meta property="og:description" content="${esc(description)}">`,
      `<meta property="og:url" content="${esc(url)}">`,
      image ? `<meta property="og:image" content="${esc(absUrl(assetUrl(image.src, entry.iso)))}">` : '',
    ].filter(Boolean),
    body,
  });
}

// Cloudflare Pages などの静的ホスティングが存在しない URL に返す 404。日ページと同じ体裁にする。
function notFoundPageHtml() {
  const body =
    `<main><article><div class="meta"><span class="datelink">` +
    `<span class="date">404</span><span class="dow">NOT FOUND</span>` +
    `</span></div><div class="body"><div class="seg"><div class="prose">` +
    `<p>そのページはありません。</p>` +
    `<p><a href="/">最新の日へ</a></p>` +
    `</div></div></div></article></main>`;
  return pageShell({
    title: `404 | ${config.title}`,
    og: [`<meta name="robots" content="noindex">`],
    body,
  });
}

// 地図ページ。日ページと同じ二段組で、左に場所の数と月の絞り込み、右に地図と訪れた回の一覧。
// 一覧は月ごとに写真を敷き詰めたもので、訪れた回の新しい順。一つの回が一つの升で、出すのは一枚目だけ。
// 二枚以上ある回は、地図のカードと同じく枚数を添える（全部並べると、一つの回が段をまたいで切れ目が読めなくなる）。
// 写真は日ページのその時刻へ、下の場所の名前は地図のその場所へつながる。
// 地図と絞り込みは assets/map.js が動いたときだけ出す。一覧はスクリプトが無くても日ページへのリンクとして使える。
// 地図に描くデータはページに埋めておく（別の JSON を取りに行く往復を省く）。
function mapPageHtml(places, monthKeys) {
  const canonical = config.baseUrl + '/map/';
  const visits = places
    .flatMap(p => p.visits.map(v => ({ p, v })))
    .sort((a, b) => (b.v.d + b.v.m).localeCompare(a.v.d + a.v.m));
  const months = [...new Set(visits.map(x => x.v.d.slice(0, 7)))];
  const filters = `<nav class="times map-filters" aria-label="月で絞り込む" hidden>` +
    `<button class="map-filter is-on" type="button" data-month="" aria-pressed="true">すべて</button>` +
    months.map(m => `<button class="map-filter" type="button" data-month="${m}" aria-pressed="false">${disp(m)}</button>`).join('') +
    `</nav>`;
  // 升の幅は写真の縦横比（--r）から決まる。寸法の分からないものは 3:2 とみなす
  const tile = ({ p, v }) => {
    const href = `${dayPath(v.d)}#${timeId(v.m)}`;
    const r = !v.photo ? 1 : v.size ? (v.size.w / v.size.h).toFixed(4) : 1.5;
    return `<li class="map-tile" style="--r:${r}">` +
      `<a class="map-shot" href="${href}" aria-label="${esc(`${disp(v.d)} ${v.m} ${p.name}の日記へ${v.photos > 1 ? `（写真${v.photos}枚）` : ''}`)}">` +
      (v.photo ? `<img src="${esc(v.photo)}" alt="" loading="lazy" decoding="async">` : `<span class="map-note">${esc(v.text)}</span>`) +
      (v.photos > 1 ? `<span class="mapcard-photos">1 / ${v.photos}</span>` : '') + `</a>` +
      `<a class="map-row" href="${href}" data-place="${p.id}" title="${esc(p.name)}"><span class="map-row-name">${esc(p.name)}</span>` +
      `<span class="map-row-when">${disp(v.d.slice(5))} ${v.w}<span class="map-row-time"> ${v.m}</span></span></a></li>`;
  };
  const list = months.map(m =>
    `<section class="map-month" data-month="${m}"><h2 class="map-month-head">${disp(m)}</h2>` +
    `<ul class="map-tiles">${visits.filter(x => x.v.d.startsWith(m)).map(tile).join('')}</ul></section>`).join('');
  const data = JSON.stringify(places, (k, v) => k === 'size' ? undefined : v).replace(/</g, '\\u003c');
  const body =
    `<a class="back" href="${monthPath(monthKeys.at(-1))}">← 一覧へ</a>\n` +
    `<main><article class="map-article"><div class="meta"><span class="datelink">` +
    `<span class="date map-count">${places.length}</span><span class="dow">か所</span></span>${filters}</div>` +
    `<div class="body"><div class="map" role="region" aria-label="訪れた場所の地図" hidden></div>` +
    `<div class="map-list">${list}</div></div></article></main>\n` +
    `<script type="application/json" id="places">${data}</script>`;
  return pageShell({
    title: `地図 | ${config.title}`,
    description: `${config.title}に書いた場所（${places.length} か所）`,
    canonical,
    og: [
      `<meta property="og:type" content="website">`,
      `<meta property="og:title" content="地図">`,
      `<meta property="og:url" content="${esc(canonical)}">`,
    ],
    body,
    hereMap: true,
  });
}

// ブラウザ側で絞り込むための全文インデックス。日付・時刻と本文だけの小さな JSON。
// 一件が一つの時刻ブロック。日をまとめて持つと、朝と夜に散った語でも一日として当たってしまう。
// 新しい時刻から並べる（search.js は当たったうちの先頭から上限までしか出さない）。
function searchIndex(entries) {
  const rows = [];
  for (const e of entries) for (const s of e.segs) rows.push({ d: e.iso, m: s.time, t: segText(s) });
  return JSON.stringify(rows.reverse());
}

// 新しい日から 30 件。
function feedXml(entries) {
  const items = [...entries].reverse().slice(0, 30).map(e => `  <item>
    <title>${disp(e.iso)}</title>
    <link>${config.baseUrl}${dayPath(e.iso)}</link>
    <guid>${config.baseUrl}${dayPath(e.iso)}</guid>
    <description>${esc(excerpt(e))}</description>
    <pubDate>${new Date(`${e.iso}T00:00:00+09:00`).toUTCString()}</pubDate>
  </item>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
<channel>
  <title>${esc(config.title)}</title>
  <link>${config.baseUrl}/</link>
  <description>${esc(config.title)}</description>
  <language>ja</language>
${items}
</channel>
</rss>
`;
}

/* ---------------- ビルド ---------------- */

function write(rel, content) {
  const file = path.join(OUT, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function build() {
  const started = performance.now();
  config = JSON.parse(fs.readFileSync(path.join(ROOT, 'site.config.json'), 'utf8'));
  // baseUrl はパスと連結するので、末尾のスラッシュを落として持つ。
  config.baseUrl = String(config.baseUrl || '').replace(/\/+$/, '');

  const entries = collectEntries();
  if (!entries.length) throw new Error('content/ に日記ファイルがない');
  await resolveLinkCards(entries);
  await resolveXPosts(entries);
  await resolveRemoteImages(entries);
  await resolvePlaces(entries);
  const monthKeys = [...new Set(entries.map(e => e.iso.slice(0, 7)))];
  homeDay = entries.at(-1).iso;
  // 日ページの札と小さな地図が使う座標もここで決まるので、ページを書く前に集める
  const places = collectPlaces(entries);
  hasMap = places.length > 0;

  fs.rmSync(OUT, { recursive: true, force: true });

  for (const key of monthKeys) {
    write(monthPath(key).slice(1) + 'index.html', monthPageHtml(entries, monthKeys, key));
  }
  // トップは最新の日ページと同じ内容。一覧は上の「一覧へ」から辿る。正規 URL は日ページに向ける。
  write('index.html', dayPageHtml(entries, entries.at(-1), { home: true }));

  for (const entry of entries) {
    write(dayPath(entry.iso).slice(1) + 'index.html', dayPageHtml(entries, entry));
  }

  if (hasMap) write('map/index.html', mapPageHtml(places, monthKeys));
  write('404.html', notFoundPageHtml());
  write('feed.xml', feedXml(entries));
  write('search.json', searchIndex(entries));
  // 日付ジャンプ用。カレンダーを描くのに要るのは日付だけで、全文を持つ search.json は重い。
  write('days.json', JSON.stringify(entries.map(e => e.iso)));

  const assets = path.join(ROOT, 'assets');
  for (const f of fs.readdirSync(assets, { recursive: true })) {
    const src = path.join(assets, f);
    if (path.basename(f).startsWith('.') || !fs.statSync(src).isFile()) continue;
    write(path.join('assets', f), fs.readFileSync(src));
  }

  // 日ディレクトリの画像などを日ページの隣へコピー（md 以外すべて）。
  // img/ のような下の階層もそのままの形で写す。
  for (const entry of entries) {
    const dir = path.join(CONTENT, dayDir(entry.iso));
    for (const f of fs.readdirSync(dir, { recursive: true })) {
      if (f.endsWith('.md') || path.basename(f).startsWith('.')) continue;
      const src = path.join(dir, f);
      if (!fs.statSync(src).isFile()) continue;
      write(path.join(dayDir(entry.iso), f), fs.readFileSync(src));
    }
  }

  const elapsed = performance.now() - started;
  console.log(`built: ${entries.length} days, ${monthKeys.length} months → ${rel(OUT)}/ (${elapsed.toFixed(0)}ms)`);
}

await build();

/* ---------------- watch モード ---------------- */

if (process.argv.includes('--watch')) {
  // 変更を 100ms でまとめて再ビルド。書きかけでパースに失敗しても watch は続ける。
  // 書く画面はこの完了を待ってから保存を返すので、待てるように Promise を返す。
  let timer = null;
  let waiting = [];
  const rebuild = () => new Promise(resolve => {
    waiting.push(resolve);
    clearTimeout(timer);
    timer = setTimeout(async () => {
      const done = waiting;
      waiting = [];
      await build().catch(e => console.error('build error:', e.message));
      for (const r of done) r();
    }, 100);
  });
  for (const target of [CONTENT, path.join(ROOT, 'assets'), path.join(ROOT, 'site.config.json')]) {
    fs.watch(target, { recursive: true }, rebuild);
  }

  // 書く画面（/_write）。確認サーバのときだけ積む。
  // 同期（deploy）は content/ → site/ を見ているときだけ。npm run ref の一時ディレクトリでは出さない。
  const { editorHandler, local, INJECT } = await import('./scripts/editor.mjs');
  const canDeploy = !process.env.HIBI_CONTENT && !process.env.HIBI_OUT;
  const editor = editorHandler({
    content: CONTENT,
    rebuild,
    root: ROOT,
    canDeploy,
    // 写真を R2 に置くときに寸法を測って覚える（build.mjs の寸法読みとキャッシュを共有する）
    measureImage: imageSizeOf,
    rememberImageSize,
  });
  // 日ページに載せるエディタは site/ には書かず、返すときに差す（エディタ入りの site/ を上げる事故を防ぐ）。
  // 出す条件は同期ボタンと同じ：content/ → site/ を見ていて、手元（loopback）からの読み込みのとき。
  const inject = (req, file, html) =>
    canDeploy && local(req) && path.extname(file) === '.html'
      ? Buffer.from(String(html).replace(/<\/body>/i, INJECT + '</body>'))
      : html;

  const MIME = {
    '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript',
    '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml',
    '.xml': 'application/xml', '.json': 'application/json', '.txt': 'text/plain; charset=utf-8',
  };
  const port = Number(process.env.PORT) || 8888;
  http.createServer(async (req, res) => {
    const url = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
    if (await editor(req, res, url)) return;
    let file = path.normalize(path.join(OUT, url));
    if (!file.startsWith(OUT + path.sep) && file !== OUT) { res.writeHead(403).end(); return; }
    if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!fs.existsSync(file)) {
      // 本番（Cloudflare Pages など）と同じく生成した 404.html を返す。
      const notFound = path.join(OUT, '404.html');
      res.writeHead(404, { 'Content-Type': fs.existsSync(notFound) ? MIME['.html'] : MIME['.txt'] })
        .end(fs.existsSync(notFound) ? fs.readFileSync(notFound) : '404');
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' })
      .end(inject(req, file, fs.readFileSync(file)));
  }).listen(port, () => {
    console.log(`watching ${rel(CONTENT)}/ assets/ site.config.json — http://localhost:${port}`);
    console.log(`書く画面: http://localhost:${port}/_write`);
  });
}
