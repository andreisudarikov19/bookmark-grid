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
  } catch {}
}

let settings = { ...SYNC_DEFAULTS, ...LOCAL_DEFAULTS, ...cacheGet('bg.settings', {}) };
// The group model currently on screen; see buildModel(). Starts from the last
// tab's snapshot.
let sections = cacheGet('bg.model', []);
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
const today = Math.floor(Date.now() / DAY_MS);
const RECHECK_NONE_DAYS = 1; // visiting a site gives Chrome its icon
const RECHECK_OK_DAYS = 7; // clearing history removes icons
const MAX_CHECKS = 4;

// none, ok: url -> day number of the verdict. tint: url -> "r,g,b", the
// favicon's dominant colour, used to tint the plate behind it.
const TINT_VERSION = 2; // bump when dominantColor() changes, to resample
const verdicts = { none: {}, ok: {}, tint: {}, ...cacheGet('bg.fav', {}) };
if (verdicts.tintVersion !== TINT_VERSION) {
  verdicts.tint = {};
  verdicts.tintVersion = TINT_VERSION;
}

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
  if (url in verdicts.none) return today - verdicts.none[url] >= RECHECK_NONE_DAYS;
  if (url in verdicts.ok) return today - verdicts.ok[url] >= RECHECK_OK_DAYS;
  return true;
}

function queueCheck(url) {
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

function record(url, none) {
  const was = url in verdicts.none;
  // A first verdict keeps the colour just sampled; a re-check or a change
  // samples it again, since the icon may be different now.
  if (none || was || url in verdicts.ok) delete verdicts.tint[url];
  delete verdicts.none[url];
  delete verdicts.ok[url];
  (none ? verdicts.none : verdicts.ok)[url] = today;
  if (was !== none) {
    for (const fav of document.querySelectorAll('.fav')) {
      if (fav._url === url) paintFav(fav);
    }
  }
  saveVerdictsSoon();
}

let saveTimer = 0;
function saveVerdictsSoon() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    if (live) {
      // Forget bookmarks that no longer exist.
      for (const map of [verdicts.none, verdicts.ok, verdicts.tint]) {
        for (const url of Object.keys(map)) if (!urlsInUse.has(url)) delete map[url];
      }
    }
    cacheSet('bg.fav', verdicts);
  }, 1000);
}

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
function labelText(node) {
  return displayTitle(node)
    .replace(/([./_])(?=\S)/g, '$1\u200b')
    .replace(/\p{L}{12,}/gu, (word) => {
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
    for (let i = 0; i < px.length; i += 4) {
      if (px[i + 3] < 128) continue;
      opaque++;
      const r = px[i];
      const g = px[i + 1];
      const b = px[i + 2];
      const max = Math.max(r, g, b);
      const chroma = max - Math.min(r, g, b);
      let band = 12;
      let weight = 1;
      if (chroma >= 48) {
        let hue;
        if (max === r) hue = ((g - b) / chroma + 6) % 6;
        else if (max === g) hue = (b - r) / chroma + 2;
        else hue = (r - g) / chroma + 4;
        band = Math.floor(hue * 2) % 12;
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

function applyTint(plate, rgb) {
  plate.style.setProperty('--tint', `rgb(${rgb})`);
  plate.classList.add('tinted');
}

// Shows the favicon, or the bookmark's initial when Chrome has none for it.
function paintFav(fav) {
  const url = fav._url;
  const plate = fav._letterHost; // only a full-size tile has a plate to tint
  const host = plate || fav;
  if (url in verdicts.none) {
    fav.textContent = fav._initial;
    host.classList.add('letter');
    plate?.classList.remove('tinted');
    return;
  }
  host.classList.remove('letter');
  const img = new Image();
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.loading = 'lazy';
  if (plate) {
    if (verdicts.tint[url]) {
      applyTint(plate, verdicts.tint[url]);
    } else {
      img.addEventListener('load', () => {
        const rgb = dominantColor(img);
        if (!rgb || url in verdicts.none) return;
        verdicts.tint[url] = rgb;
        applyTint(plate, rgb);
        saveVerdictsSoon();
      });
    }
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

function bookmarkEl(node) {
  const a = el('a', 'item');
  a.href = node.url;
  a.title = `${displayTitle(node)}\n${node.url}`;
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
  b.append(miniTile(node.children || []), el('span', 'label', labelText(node)));
  return b;
}

function restEl(s) {
  const b = el('button', 'item folder');
  b.type = 'button';
  b.dataset.id = s.id;
  if (s.loose) b.dataset.loose = '1';
  b.title = 'Show all';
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

function slim(node) {
  if (node.url) return { id: node.id, title: node.title, url: node.url };
  return {
    id: node.id,
    title: node.title,
    children: (node.children || [])
      .slice(0, 4)
      .map((c) => (c.url ? { id: c.id, title: c.title, url: c.url } : { id: c.id, title: c.title })),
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
   With the "two lines" setting on, every row starts at two lines.
   Rows are also balanced, as lines of a heading would be. */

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
  const n = info.length;

  // fits[i] lists every row that can start at group i: for each end j, the
  // row's line count and width. A lone group always counts as fitting.
  const fits = info.map((first, i) => {
    const options = [];
    let lines = Math.max(minLines, first.lines);
    for (let j = i + 1; j <= n; j++) {
      lines = Math.max(lines, info[j - 1].lines);
      const width = widthAt(info.slice(i, j), lines);
      if (j > i + 1 && width > avail) break;
      options.push({ end: j, lines, width });
    }
    return options;
  });

  // Use as few rows as possible, and among those arrangements the most even
  // one: smallest widest row, then smallest spread. Without this, rows fill
  // greedily and the last one is often a single stranded group.
  const fewest = new Array(n + 1).fill(Infinity);
  fewest[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    for (const o of fits[i]) fewest[i] = Math.min(fewest[i], 1 + fewest[o.end]);
  }
  const best = new Array(n + 1).fill(null); // { widest, spread, option }
  best[n] = { widest: 0, spread: 0, option: null };
  for (let i = n - 1; i >= 0; i--) {
    for (const o of fits[i]) {
      if (1 + fewest[o.end] !== fewest[i]) continue;
      const rest = best[o.end];
      const widest = Math.max(o.width, rest.widest);
      const spread = o.width * o.width + rest.spread;
      const cur = best[i];
      if (!cur || widest < cur.widest || (widest === cur.widest && spread < cur.spread)) {
        best[i] = { widest, spread, option: o };
      }
    }
  }

  const rows = [];
  for (let i = 0; i < n; ) {
    const { end, lines } = best[i].option;
    rows.push(
      info
        .slice(i, end)
        .map((m) => ({ s: m.s, cols: colsAt(m, lines), width: groupWidth(m, lines) })),
    );
    i = end;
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
  const key = modelKey + JSON.stringify(rows.map((r) => r.map((x) => x.cols)));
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
  layout();

  // Keep an open overlay in step with the bookmarks.
  if (overlay.open) {
    stack = stack.filter((s) => byId.has(s.id));
    if (stack.length) renderOverlay();
    else overlay.close();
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

function renderOverlay() {
  const top = stack[stack.length - 1];
  const node = byId.get(top.id);
  let items = node.children || [];
  if (top.loose) items = items.filter((n) => n.url);

  overlayTitle.textContent = stack.map((s) => displayTitle(byId.get(s.id))).join(' \u203a ');
  overlayBack.hidden = stack.length < 2;
  overlayGrid.style.setProperty('--cols', Math.min(Math.max(items.length, 3), 8));
  if (items.length) overlayGrid.replaceChildren(...items.map(itemEl));
  else overlayGrid.replaceChildren(el('p', 'empty', 'Empty folder'));
  overlayGrid.scrollTop = 0;
}

function openFolder(button) {
  const entry = { id: button.dataset.id, loose: button.dataset.loose === '1' };
  if (!byId.has(entry.id)) return;
  if (overlay.contains(button)) stack.push(entry);
  else stack = [entry];
  renderOverlay();
  if (!overlay.open) overlay.showModal();
}

overlayBack.addEventListener('click', () => {
  if (stack.length > 1) {
    stack.pop();
    renderOverlay();
  }
});
overlayClose.addEventListener('click', () => overlay.close());
overlay.addEventListener('click', (e) => {
  if (e.target === overlay) overlay.close(); // click on the backdrop
});
// Release the folder's elements once the closing transition has finished.
overlay.addEventListener('close', () => {
  stack = [];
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
  const link = e.target.closest('a.item');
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
  useSettings(await loadSettings());
  if (keys.some((k) => THEME_KEYS.includes(k))) applyTheme(settings);
  if (keys.some((k) => CONTENT_KEYS.includes(k))) scheduleRender();
  else layout();
});

/* ---------- start ---------- */

// 1. Paint the last tab's snapshot with the cached settings: no waiting.
modelKey = JSON.stringify(sections);
layout();

// 2. Ask for settings and bookmarks at the same time, then reconcile. When
//    nothing has changed since the snapshot, nothing is rebuilt.
(async () => {
  const guessedHome = settings.homeFolderId;
  const homePromise = loadHome(guessedHome);
  homePromise.catch(() => {});
  useSettings(await loadSettings());
  applyTheme(settings);
  await render(settings.homeFolderId === guessedHome ? homePromise : undefined);
})().catch(console.error);
