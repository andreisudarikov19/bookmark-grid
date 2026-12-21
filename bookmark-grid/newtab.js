'use strict';

const sectionsEl = document.getElementById('sections');
const overlay = document.getElementById('overlay');
const overlayTitle = document.getElementById('overlay-title');
const overlayBack = document.getElementById('overlay-back');
const overlayClose = document.getElementById('overlay-close');
const overlayGrid = document.getElementById('overlay-grid');

// localStorage is used as a synchronous cache only, so that a new tab can
// paint before any chrome.* call returns. Everything in it can be rebuilt.
function cacheGet(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function cacheSet(key, value) {
  try {
    const raw = JSON.stringify(value);
    if (localStorage.getItem(key) !== raw) localStorage.setItem(key, raw);
  } catch {
    // Out of space: better no cached value than a stale one painted forever.
    try {
      localStorage.removeItem(key);
    } catch {}
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// Cached values are trusted only as far as their shape: anything unexpected
// is dropped here, so that a bad cache can never stop the page from loading.
function validModel(model) {
  const ok =
    Array.isArray(model) &&
    model.every((s) => isPlainObject(s) && typeof s.id === 'string' && Array.isArray(s.shown));
  return ok ? model : [];
}

let settings = {
  ...SYNC_DEFAULTS,
  ...LOCAL_DEFAULTS,
  ...(isPlainObject(cacheGet('bg.settings', {})) ? cacheGet('bg.settings', {}) : {}),
};
// The group model currently on screen; see buildModel(). Starts from the last
// tab's snapshot.
let sections = validModel(cacheGet('bg.model', []));
let live = false; // true once real bookmark data has been rendered
let byId = new Map(); // nodes of the home folder's subtree
let urlsInUse = new Set();
// Path of folders shown in the overlay. `loose` marks the home folder's own
// section, whose overlay lists only its bookmarks (its subfolders are sections).
let stack = [];
let importing = false;

/* ---------- favicons ----------
   Icons are plain <img> elements pointed at Chrome's /_favicon/ endpoint, so
   the browser loads them natively. Chrome answers every such request with
   some image; whether it is a real favicon or the generic placeholder is
   checked in the background, a few at a time, by comparing bytes with the
   icon of a URL that cannot have one. Verdicts are remembered across tabs, so
   a tab normally starts with nothing to check. */

const DAY_MS = 864e5;
const today = () => Math.floor(Date.now() / DAY_MS); // a tab can stay open for days
const RECHECK_NONE_DAYS = 1; // visiting a site gives Chrome its icon
const RECHECK_OK_DAYS = 7; // clearing history removes icons
const MAX_CHECKS = 4;

// none, ok: url -> day number of the verdict. tint: url -> "r,g,b", the
// favicon's dominant colour, used to tint the plate behind it; or "dark" /
// "light" for an icon that is all one tone and needs a contrasting plate.
const TINT_VERSION = 3; // bump when dominantColor() changes, to resample
const TINT_SHAPE = /^(dark|light|\d{1,3},\d{1,3},\d{1,3})$/;

function readVerdicts() {
  const cached = cacheGet('bg.fav', {});
  const v = { none: {}, ok: {}, tint: {}, tintVersion: TINT_VERSION };
  if (!isPlainObject(cached)) return v;
  for (const kind of ['none', 'ok']) {
    if (!isPlainObject(cached[kind])) continue;
    for (const [url, day] of Object.entries(cached[kind])) {
      if (Number.isFinite(day)) v[kind][url] = day;
    }
  }
  if (cached.tintVersion === TINT_VERSION && isPlainObject(cached.tint)) {
    for (const [url, tint] of Object.entries(cached.tint)) {
      if (typeof tint === 'string' && TINT_SHAPE.test(tint)) v.tint[url] = tint;
    }
  }
  return v;
}

const verdicts = readVerdicts();

function faviconUrl(pageUrl) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', '32');
  return u.toString();
}

async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(String(res.status));
  return new Uint8Array(await res.arrayBuffer());
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

let placeholder; // Promise<Uint8Array | null>
function placeholderBytes() {
  placeholder ??= fetchBytes(faviconUrl('https://no-favicon.invalid/')).catch(() => {
    placeholder = undefined; // retry on the next check
    return null;
  });
  return placeholder;
}
// Chrome's placeholder may differ between light and dark; fetch it again.
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
  placeholder = undefined;
});

const checkQueue = [];
const checked = new Set(); // URLs queued or checked in this tab
let checking = 0;
let pumpPending = false;
const whenIdle = (fn) =>
  window.requestIdleCallback ? requestIdleCallback(fn, { timeout: 2000 }) : setTimeout(fn, 50);

function needsCheck(url) {
  if (url in verdicts.none) return today() - verdicts.none[url] >= RECHECK_NONE_DAYS;
  if (url in verdicts.ok) return today() - verdicts.ok[url] >= RECHECK_OK_DAYS;
  return true;
}

// Bookmarklets and data: URLs have no site and so no favicon. They can also
// be very long, so they are kept out of the verdict cache altogether.
const NO_FAVICON = /^(javascript|data):/i;
// Chrome will not let an extension page run a bookmarklet.
const BOOKMARKLET = /^javascript:/i;

function queueCheck(url) {
  if (NO_FAVICON.test(url)) return;
  if (checked.has(url) || !needsCheck(url)) return;
  checked.add(url);
  checkQueue.push(url);
  if (!pumpPending) {
    pumpPending = true;
    whenIdle(pump);
  }
}

function pump() {
  pumpPending = false;
  while (checking < MAX_CHECKS && checkQueue.length) check(checkQueue.shift());
}

async function check(url) {
  checking++;
  try {
    const [ph, got] = await Promise.all([placeholderBytes(), fetchBytes(faviconUrl(url))]);
    if (ph) record(url, sameBytes(ph, got));
  } catch {
    // Leave the verdict as it was; a later tab tries again.
  } finally {
    checking--;
    pump();
  }
}

function favsFor(url) {
  return [...document.querySelectorAll('.fav')].filter((fav) => fav._url === url);
}

function record(url, none) {
  const was = url in verdicts.none;
  const recheck = url in verdicts.ok;
  delete verdicts.none[url];
  delete verdicts.ok[url];
  (none ? verdicts.none : verdicts.ok)[url] = today();
  if (was !== none) {
    // The verdict changed: forget the old colour and draw the tile again.
    delete verdicts.tint[url];
    for (const fav of favsFor(url)) paintFav(fav);
  } else if (!none && recheck) {
    // Still has an icon, but it may be a different one now. Sample the image
    // already on the page, and keep the stored colour if that is not possible.
    resample(url);
  }
  saveVerdictsSoon();
}

function resample(url) {
  for (const fav of favsFor(url)) {
    const img = fav.querySelector('img');
    if (!img?.complete || !img.naturalWidth) continue;
    const sample = dominantColor(img);
    if (!sample) return;
    if (sample !== verdicts.tint[url]) {
      verdicts.tint[url] = sample;
      for (const f of favsFor(url)) applyTint(f._letterHost || f, sample, !!f._letterHost);
    }
    return;
  }
}

// Verdicts are written at most once a second while checks are running, and
// straight away when the tab is hidden or left, so that clicking a bookmark
// mid-check does not throw the work away.
let saveTimer = 0;
function saveVerdictsSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveVerdicts, 1000);
}

function saveVerdicts() {
  clearTimeout(saveTimer);
  saveTimer = 0;
  // Another tab may have saved since this one loaded: keep what it learned.
  const stored = readVerdicts();
  for (const kind of ['none', 'ok']) {
    for (const [url, day] of Object.entries(stored[kind])) {
      if (!(url in verdicts.none) && !(url in verdicts.ok)) verdicts[kind][url] = day;
    }
  }
  for (const [url, tint] of Object.entries(stored.tint)) {
    if (!(url in verdicts.tint) && url in verdicts.ok) verdicts.tint[url] = tint;
  }
  // Forget bookmarks that no longer exist, but only when this tab's list of
  // bookmarks is known to be current.
  if (live && !dirty && !document.hidden) {
    for (const map of [verdicts.none, verdicts.ok, verdicts.tint]) {
      for (const url of Object.keys(map)) if (!urlsInUse.has(url)) delete map[url];
    }
  }
  cacheSet('bg.fav', verdicts);
}

function flushVerdicts() {
  if (saveTimer) saveVerdicts();
}
window.addEventListener('pagehide', flushVerdicts);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushVerdicts();
});

/* ---------- elements ---------- */

function el(tag, className, text) {
  const e = document.createElement(tag);
  if (className) e.className = className;
  if (text != null) e.textContent = text;
  return e;
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function displayTitle(node) {
  return node.title || (node.url ? hostOf(node.url) || node.url : 'Untitled folder');
}

// Let long unspaced names (hostnames, paths) wrap at their separators
// instead of mid-word. A plain word too long for one line gets soft hyphens,
// so that it breaks with a hyphen and at least four letters on each side.
// (Chrome's own hyphenation skips capitalised words, which titles mostly are.)
// Only scripts that hyphenate are touched: Chinese, Japanese, Korean or Thai
// text breaks between any two characters and must not gain a hyphen.
function labelText(node) {
  return displayTitle(node)
    .replace(/([./_])(?=\S)/g, '$1\u200b')
    .replace(/[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}]{12,}/gu, (word) => {
      const chars = [...word];
      return chars.map((c, i) => (i >= 4 && i <= chars.length - 4 ? `\u00ad${c}` : c)).join('');
    });
}

function initial(node) {
  const m = displayTitle(node).match(/[\p{L}\p{N}]/u);
  return m ? m[0].toUpperCase() : '?';
}

// The dominant colour of a loaded favicon as "r,g,b", or null. Coloured
// pixels are sorted into twelve hue bands and the heaviest band wins, so a
// blue-and-yellow logo gives blue rather than their muddy average. An icon
// with next to no colour gives its average grey.
// An icon whose pixels are nearly all dark, or nearly all light, returns
// "dark" or "light" instead: tinting a plate with its own colour would hide
// it, so it needs a plate of the opposite tone.
let sampler;
function dominantColor(img) {
  try {
    sampler ??= Object.assign(document.createElement('canvas'), { width: 16, height: 16 }).getContext(
      '2d',
      { willReadFrequently: true },
    );
    sampler.clearRect(0, 0, 16, 16);
    sampler.drawImage(img, 0, 0, 16, 16);
    const px = sampler.getImageData(0, 0, 16, 16).data;
    const bands = Array.from({ length: 13 }, () => [0, 0, 0, 0]); // r, g, b, weight; 12 = grey
    let opaque = 0;
    let coloured = 0;
    let dark = 0;
    let light = 0;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] < 128) continue;
      opaque++;
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      const luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      if (luma < 0.22) dark++;
      else if (luma > 0.8) light++;
      const max = Math.max(r, g, b);
      const chroma = max - Math.min(r, g, b);
      let band = 12;
      let weight = 1;
      if (chroma >= 48) {
        let hue;
        if (max === r) hue = ((g - b) / chroma + 6) % 6;
        else if (max === g) hue = (b - r) / chroma + 2;
        else hue = (r - g) / chroma + 4;
        band = Math.floor(hue * 2 + 0.5) % 12; // bands centred on red, yellow, green...
        weight = chroma / 255;
        coloured++;
      }
      const acc = bands[band];
      acc[0] += r * weight;
      acc[1] += g * weight;
      acc[2] += b * weight;
      acc[3] += weight;
    }
    if (!opaque) return null;
    if (dark >= opaque * 0.9) return 'dark';
    if (light >= opaque * 0.9) return 'light';
    let pick = bands[12];
    if (coloured >= opaque * 0.05) {
      pick = bands.slice(0, 12).reduce((a, c) => (c[3] > a[3] ? c : a));
    }
    if (!pick[3]) return null;
    return pick.slice(0, 3).map((v) => Math.round(v / pick[3])).join(',');
  } catch {
    return null; // pixels not readable: the plate stays neutral
  }
}

// `host` is a full-size plate, or a small icon inside a folder tile. Both
// get a contrasting ground for a one-tone icon; only a plate takes a tint.
function applyTint(host, sample, isPlate) {
  host.classList.remove('tinted', 'ink-dark', 'ink-light');
  if (sample === 'dark' || sample === 'light') {
    host.classList.add(`ink-${sample}`);
  } else if (isPlate) {
    host.style.setProperty('--tint', `rgb(${sample})`);
    host.classList.add('tinted');
  }
}

// Shows the favicon, or the bookmark's initial when Chrome has none for it.
function paintFav(fav) {
  const url = fav._url;
  const plate = fav._letterHost; // only a full-size tile has a plate to tint
  const host = plate || fav;
  const showLetter = () => {
    fav.textContent = fav._initial;
    host.classList.add('letter');
    host.classList.remove('tinted', 'ink-dark', 'ink-light');
  };
  if (url in verdicts.none || NO_FAVICON.test(url)) {
    showLetter();
    return;
  }
  host.classList.remove('letter');
  const img = new Image();
  // If the image itself cannot be loaded, show the initial for now without
  // recording a verdict.
  img.addEventListener('error', showLetter);
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.loading = 'lazy';
  if (verdicts.tint[url]) {
    applyTint(host, verdicts.tint[url], !!plate);
  } else {
    img.addEventListener('load', () => {
      const sample = dominantColor(img);
      if (!sample || url in verdicts.none) return;
      verdicts.tint[url] = sample;
      applyTint(host, sample, !!plate);
      saveVerdictsSoon();
    });
  }
  img.src = faviconUrl(url);
  fav.replaceChildren(img);
}

// `letterHost` is the element that takes the accent background when the
// bookmark has no favicon.
function favEl(node, letterHost) {
  const fav = el('span', 'fav');
  fav._url = node.url;
  fav._initial = initial(node);
  fav._letterHost = letterHost;
  paintFav(fav);
  queueCheck(node.url);
  return fav;
}

// The visible label carries invisible break hints, so assistive technology is
// given the plain title instead.
function bookmarkEl(node) {
  const a = el('a', 'item');
  const title = displayTitle(node);
  if (BOOKMARKLET.test(node.url)) {
    a.classList.add('disabled');
    a.setAttribute('aria-disabled', 'true');
    a.setAttribute('role', 'link');
    a.tabIndex = 0;
    a.title = `${title}\nBookmarklets can't run from the New Tab page. Use it from the bookmarks bar on the page you want.`;
    a.setAttribute('aria-label', `${title}, bookmarklet, not available here`);
  } else {
    a.href = node.url;
    a.title = `${title}\n${node.url}`;
    a.setAttribute('aria-label', title);
  }
  const tile = el('span', 'tile');
  tile.append(favEl(node, tile));
  a.append(tile, el('span', 'label', labelText(node)));
  return a;
}

function miniTile(nodes) {
  const tile = el('span', 'tile mini');
  for (const n of nodes.slice(0, 4)) {
    tile.append(n.url ? favEl(n) : el('span', 'fav sub'));
  }
  return tile;
}

function folderEl(node) {
  const b = el('button', 'item folder');
  b.type = 'button';
  b.dataset.id = node.id;
  b.title = displayTitle(node);
  b.setAttribute('aria-label', `${displayTitle(node)}, folder`);
  b.append(miniTile(node.children || []), el('span', 'label', labelText(node)));
  return b;
}

function restEl(s) {
  const b = el('button', 'item folder');
  b.type = 'button';
  b.dataset.id = s.id;
  if (s.loose) b.dataset.loose = '1';
  b.title = 'Show all';
  b.setAttribute('aria-label', `${s.restCount} more in ${s.title}`);
  b.append(el('span', 'tile more', `+${s.restCount}`), el('span', 'label', `${s.restCount} more`));
  return b;
}

function itemEl(node) {
  return node.url ? bookmarkEl(node) : folderEl(node);
}

function sectionEl(s, cols, width) {
  const section = el('section', 'section');
  section.style.width = `${width}px`;
  const head = el('header', 'section-head');
  head.append(el('h2', 'section-title', s.title), el('span', 'section-count', s.count ?? ''));
  head.firstChild.title = s.title;
  section.append(head);

  if (s.empty) {
    section.append(el('p', 'empty', 'Empty folder'));
    return section;
  }

  const grid = el('div', 'grid');
  grid.style.setProperty('--cols', cols);
  grid.append(...s.shown.map(itemEl));
  if (s.restCount) grid.append(restEl(s));
  section.append(grid);
  return section;
}

/* ---------- model ----------
   The page is drawn from a small plain-data model holding only what is on
   screen: per group, the items shown and how many more there are.
   It is small enough to snapshot, so the next tab can paint it immediately. */

// A bookmarklet's code can be very long and is of no use here, so only its
// scheme goes into the model.
function slimUrl(url) {
  return BOOKMARKLET.test(url) ? 'javascript:' : url;
}

function slim(node) {
  if (node.url) return { id: node.id, title: node.title, url: slimUrl(node.url) };
  return {
    id: node.id,
    title: node.title,
    children: (node.children || [])
      .slice(0, 4)
      .map((c) =>
        c.url ? { id: c.id, title: c.title, url: slimUrl(c.url) } : { id: c.id, title: c.title },
      ),
  };
}

function buildModel(home) {
  const cap = settings.maxCols * settings.maxRows;
  const group = (id, title, items, loose) => {
    const over = items.length > cap;
    const shown = over ? items.slice(0, cap - 1) : items;
    return {
      id,
      title,
      loose,
      count: items.length,
      empty: !items.length,
      shown: shown.map(slim),
      restCount: items.length - shown.length,
    };
  };

  const kids = home?.children || [];
  const loose = kids.filter((n) => n.url);
  const model = [];
  if (loose.length) model.push(group(home.id, displayTitle(home), loose, true));
  for (const f of kids) {
    if (!f.url) model.push(group(f.id, displayTitle(f), f.children || [], false));
  }
  return model;
}

/* ---------- row layout ----------
   Groups are packed into rows here rather than by CSS wrapping, because of
   one rule CSS cannot express: when any group in a row needs several lines of
   icons, every group in that row rewraps its icons onto as many lines
   (3 icons become 2 + 1), which narrows them and may let more groups in.
   With the "two lines" setting on, every row starts at two lines. */

const ROW_GAP = 48; // .row gap between groups
const EMPTY_COLS = 2; // width of an empty group, in cells
const MAX_HEAD = 320; // a longer title is cut rather than widening its group further
// Must match .section-title and .section-count in newtab.css.
const FONT_FAMILY = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
const TITLE_FONT = `600 15px ${FONT_FAMILY}`;
const COUNT_FONT = `12px ${FONT_FAMILY}`;

let metrics; // { cell, padX, inset }: constants read from CSS once

// Width a group needs so that its title and count are not cut.
let ruler;
const headWidths = new Map();
function headWidth(s) {
  const key = `${s.title}\n${s.count}`;
  let w = headWidths.get(key);
  if (w == null) {
    ruler ??= document.createElement('canvas').getContext('2d');
    ruler.font = TITLE_FONT;
    w = ruler.measureText(s.title).width;
    ruler.font = COUNT_FONT;
    w += 8 + ruler.measureText(String(s.count ?? '')).width;
    w = Math.min(MAX_HEAD, Math.ceil(w) + 2 + 2 * metrics.inset);
    headWidths.set(key, w);
  }
  return w;
}

function planRows(viewportWidth) {
  if (!metrics) {
    const cs = getComputedStyle(sectionsEl);
    const root = getComputedStyle(document.documentElement);
    const cell = parseFloat(root.getPropertyValue('--cell')) || 84;
    const tile = parseFloat(root.getPropertyValue('--tile-size')) || 56;
    metrics = {
      cell,
      inset: (cell - tile) / 2,
      padX: parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight),
    };
  }
  const { cell } = metrics;
  const avail = viewportWidth - metrics.padX;
  const fitCols = Math.max(1, Math.floor(avail / cell));

  const info = sections.map((s) => {
    const n = s.shown.length + (s.restCount ? 1 : 0);
    const cols = Math.max(1, Math.min(n, settings.maxCols, fitCols));
    return { s, n, cols, lines: n ? Math.ceil(n / cols) : 1 };
  });
  // Columns a group uses in a row that is `lines` lines of icons tall.
  const colsAt = (m, lines) => (m.n ? Math.min(m.cols, Math.ceil(m.n / lines)) : EMPTY_COLS);
  // A group is as wide as its icons, or its title if that is wider.
  const groupWidth = (m, lines) =>
    Math.min(avail, Math.max(colsAt(m, lines) * cell, headWidth(m.s)));
  const widthAt = (members, lines) =>
    members.reduce((w, m) => w + groupWidth(m, lines), 0) + ROW_GAP * (members.length - 1);

  const minLines = settings.twoLines ? Math.min(2, settings.maxRows) : 1;
  // Rows are filled greedily: each takes as many groups as fit the window.
  const rows = [];
  for (let i = 0; i < info.length; ) {
    const members = [info[i++]];
    let lines = Math.max(minLines, members[0].lines);
    while (i < info.length) {
      const next = Math.max(lines, info[i].lines);
      if (widthAt([...members, info[i]], next) > avail) break;
      lines = next;
      members.push(info[i++]);
    }
    rows.push(
      members.map((m) => ({ s: m.s, cols: colsAt(m, lines), width: groupWidth(m, lines) })),
    );
  }
  return rows;
}

let modelKey = ''; // identifies the content of `sections`
let layoutKey = ''; // identifies what is in the DOM
let lastWidth = 0;

function layout() {
  const align = ['center', 'justify'].includes(settings.rowAlign) ? settings.rowAlign : 'left';
  if (sectionsEl.dataset.align !== align) sectionsEl.dataset.align = align;

  if (!sections.length) {
    // Before real data arrives an empty model means "unknown", not "no bookmarks".
    if (live && layoutKey !== 'empty') {
      layoutKey = 'empty';
      sectionsEl.replaceChildren(el('p', 'empty', 'No bookmarks in this folder yet.'));
    }
    return;
  }

  lastWidth = document.documentElement.clientWidth;
  const rows = planRows(lastWidth);
  // Rebuild only when the content or the arrangement actually changes.
  const key = modelKey + JSON.stringify(rows.map((r) => r.map((x) => [x.cols, x.width])));
  if (key === layoutKey) return;
  layoutKey = key;

  sectionsEl.replaceChildren(
    ...rows.map((r) => {
      const row = el('div', 'row');
      row.append(...r.map((x) => sectionEl(x.s, x.cols, x.width)));
      return row;
    }),
  );
}

// Fires at most once per frame, and also when a scrollbar changes the width.
new ResizeObserver(() => {
  if (document.documentElement.clientWidth !== lastWidth) layout();
}).observe(document.documentElement);

/* ---------- loading bookmarks ---------- */

function defaultHome(tree) {
  const tops = tree[0]?.children || [];
  const bars = tops.filter((n) => n.folderType === 'bookmarks-bar');
  return (
    bars.find((n) => n.children?.length) || bars[0] || tops.find((n) => n.id === '1') || tops[0]
  );
}

// Reads only the home folder's subtree when its id is known; the whole tree
// is needed just once, to find the default home.
async function loadHome(homeId) {
  const id = homeId || cacheGet('bg.defaultHome', null);
  if (id) {
    try {
      const [node] = await chrome.bookmarks.getSubTree(id);
      if (node && !node.url) return node;
    } catch {
      // The folder no longer exists: fall through to the default.
    }
    // A chosen home that is gone is forgotten, so later tabs do not look for it.
    if (homeId) chrome.storage.local.set({ homeFolderId: null }).catch(() => {});
    else cacheSet('bg.defaultHome', null);
  }
  const home = defaultHome(await chrome.bookmarks.getTree());
  if (home) cacheSet('bg.defaultHome', home.id);
  return home;
}

let renderGen = 0;

async function render(prefetched) {
  const gen = ++renderGen;
  const home = await (prefetched || loadHome(settings.homeFolderId));
  if (gen !== renderGen) return; // a newer render has started

  byId = new Map();
  urlsInUse = new Set();
  (function walk(n) {
    if (!n) return;
    byId.set(n.id, n);
    if (n.url) urlsInUse.add(n.url);
    else for (const c of n.children || []) walk(c);
  })(home);

  sections = buildModel(home);
  modelKey = JSON.stringify(sections);
  live = true;
  cacheSet('bg.model', sections);
  headWidths.clear(); // measured again as needed; stops it growing with every edit
  layout();

  // Keep an open overlay in step with the bookmarks.
  if (overlay.open) {
    stack = stack.filter((s) => byId.has(s.id));
    const top = stack[stack.length - 1];
    const gone = !top || (top.loose && !overlayItems(top).length);
    if (gone) overlay.close();
    else renderOverlay(false);
  }
}

// Changes are coalesced, and a hidden tab waits until it is looked at.
let renderTimer = 0;
let dirty = false;

function scheduleRender() {
  if (importing) return;
  if (document.hidden) {
    dirty = true;
    return;
  }
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => render().catch(console.error), 150);
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && dirty) {
    dirty = false;
    scheduleRender();
  }
});

/* ---------- overlay ---------- */

function overlayItems(entry) {
  const items = byId.get(entry.id)?.children || [];
  return entry.loose ? items.filter((n) => n.url) : items;
}

let overlayKey = ''; // identifies what the overlay is showing

// `navigated` is true when the user moved to a folder, false when bookmarks
// changed underneath. An unrelated change leaves the overlay exactly as it
// is, scroll position and focus included.
function renderOverlay(navigated) {
  const top = stack[stack.length - 1];
  const items = overlayItems(top);
  const titles = stack.map((s) => displayTitle(byId.get(s.id)));
  const key = JSON.stringify([
    stack,
    titles,
    items.map((n) => [n.id, n.title, n.url, (n.children || []).slice(0, 4).map((c) => [c.id, c.url])]),
  ]);
  if (key === overlayKey && !navigated) return;
  overlayKey = key;

  overlayTitle.textContent = titles.join(' \u203a ');
  overlayBack.hidden = stack.length < 2;
  overlayGrid.style.setProperty('--cols', Math.min(Math.max(items.length, 3), 8));
  const scroll = overlayGrid.scrollTop;
  if (items.length) overlayGrid.replaceChildren(...items.map(itemEl));
  else overlayGrid.replaceChildren(el('p', 'empty', 'Empty folder'));
  overlayGrid.scrollTop = navigated ? 0 : scroll;
  // Replacing the items drops keyboard focus; put it back inside the folder.
  if (navigated || !overlay.contains(document.activeElement)) {
    (overlayGrid.querySelector('.item:not(.disabled)') || overlayClose).focus({ preventScroll: true });
  }
}

function openFolder(button) {
  const entry = { id: button.dataset.id, loose: button.dataset.loose === '1' };
  if (!byId.has(entry.id)) return;
  if (overlay.contains(button)) stack.push(entry);
  else stack = [entry];
  if (!overlay.open) overlay.showModal();
  renderOverlay(true);
}

overlayBack.addEventListener('click', () => {
  if (stack.length > 1) {
    stack.pop();
    renderOverlay(true);
  }
});
overlayClose.addEventListener('click', () => overlay.close());
overlay.addEventListener('click', (e) => {
  if (e.target === overlay) overlay.close(); // click on the backdrop
});
// Release the folder's elements once the closing transition has finished.
overlay.addEventListener('close', () => {
  stack = [];
  overlayKey = '';
  setTimeout(() => {
    if (!overlay.open) overlayGrid.replaceChildren();
  }, 200);
});

/* ---------- opening bookmarks ---------- */

// Goes through the tabs API rather than plain link navigation so that
// chrome:// and file: bookmarks open too. Needs no "tabs" permission.
async function openUrl(url, how) {
  try {
    if (how === 'same') await chrome.tabs.update({ url });
    else await chrome.tabs.create({ url, active: how === 'new' });
  } catch (err) {
    console.warn('Could not open', url, err);
  }
}

document.addEventListener('click', (e) => {
  const link = e.target.closest('a.item');
  if (link) {
    if (link.classList.contains('disabled')) return; // a bookmarklet: nothing to open
    if (e.shiftKey || e.altKey) return; // new window / download: browser default
    e.preventDefault();
    openUrl(link.href, e.metaKey || e.ctrlKey ? 'background' : settings.openIn);
    return;
  }
  const folder = e.target.closest('button.item.folder');
  if (folder) openFolder(folder);
});

document.addEventListener('auxclick', (e) => {
  if (e.button !== 1) return;
  const link = e.target.closest('a.item:not(.disabled)');
  if (link) {
    e.preventDefault();
    openUrl(link.href, 'background');
  }
});

/* ---------- live updates ---------- */

for (const ev of ['onCreated', 'onRemoved', 'onChanged', 'onMoved', 'onChildrenReordered']) {
  chrome.bookmarks[ev].addListener(scheduleRender);
}
chrome.bookmarks.onImportBegan.addListener(() => {
  importing = true;
});
chrome.bookmarks.onImportEnded.addListener(() => {
  importing = false;
  scheduleRender();
});

const SETTING_KEYS = new Set([...Object.keys(SYNC_DEFAULTS), ...Object.keys(LOCAL_DEFAULTS)]);
const THEME_KEYS = ['accent', 'shape'];
const CONTENT_KEYS = ['homeFolderId', 'maxCols', 'maxRows'];

function useSettings(next) {
  settings = next;
  cacheSet('bg.settings', settings);
}

// Each kind of setting does only the work it needs: a new accent restyles,
// a new alignment rearranges, and only a new home or group size re-reads
// the bookmarks.
chrome.storage.onChanged.addListener(async (changes) => {
  const keys = Object.keys(changes).filter((k) => SETTING_KEYS.has(k));
  if (!keys.length) return;
  useSettings(await loadSettings().catch(() => settings));
  if (keys.some((k) => THEME_KEYS.includes(k))) applyTheme(settings);
  if (keys.some((k) => CONTENT_KEYS.includes(k))) scheduleRender();
  else layout();
});

/* ---------- start ---------- */

// 1. Paint the last tab's snapshot with the cached settings: no waiting.
try {
  modelKey = JSON.stringify(sections);
  layout();
} catch (err) {
  // A snapshot this code cannot draw: drop it and wait for the live data.
  console.warn('Discarding cached page', err);
  sections = [];
  modelKey = '[]';
  layoutKey = '';
  sectionsEl.replaceChildren();
}

// 2. Ask for settings and bookmarks at the same time, then reconcile. When
//    nothing has changed since the snapshot, nothing is rebuilt.
(async () => {
  const guessedHome = settings.homeFolderId;
  const homePromise = loadHome(guessedHome);
  homePromise.catch(() => {});
  // If storage cannot be read, carry on with the cached settings.
  useSettings(await loadSettings().catch(() => settings));
  applyTheme(settings);
  await render(settings.homeFolderId === guessedHome ? homePromise : undefined);
})().catch(console.error);
