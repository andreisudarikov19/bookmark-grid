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

// url -> day number of the verdict
const verdicts = { none: {}, ok: {}, ...cacheGet('bg.fav', {}) };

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
      for (const map of [verdicts.none, verdicts.ok]) {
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
// instead of mid-word.
function labelText(node) {
  return displayTitle(node).replace(/([./_])(?=\S)/g, '$1\u200b');
}

function initial(node) {
  const m = displayTitle(node).match(/[\p{L}\p{N}]/u);
  return m ? m[0].toUpperCase() : '?';
}

// Shows the favicon, or the bookmark's initial when Chrome has none for it.
function paintFav(fav) {
  const host = fav._letterHost || fav;
  if (fav._url in verdicts.none) {
    fav.textContent = fav._initial;
    host.classList.add('letter');
    return;
  }
  host.classList.remove('letter');
  const img = new Image();
  img.alt = '';
  img.draggable = false;
  img.decoding = 'async';
  img.loading = 'lazy';
  img.src = faviconUrl(fav._url);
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
  b.append(miniTile(s.rest), el('span', 'label', `${s.restCount} more`));
  return b;
}

function itemEl(node) {
  return node.url ? bookmarkEl(node) : folderEl(node);
}

function sectionEl(s, cols) {
  const section = el('section', 'section');
  section.append(el('h2', 'section-title', s.title));
  section.firstChild.title = s.title;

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
   screen: per group, the items shown and a four-item preview of the overflow.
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
      empty: !items.length,
      shown: shown.map(slim),
      rest: items.slice(shown.length, shown.length + 4).map(slim),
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

const SECTION_PAD_X = 24; // .section horizontal padding, both sides
const ROW_GAP = 16; // gap between groups in a row
const EMPTY_COLS = 2; // width of an empty group, in cells

let metrics; // { cell, padX }: constants read from CSS once

function planRows(viewportWidth) {
  if (!metrics) {
    const cs = getComputedStyle(sectionsEl);
    metrics = {
      cell: parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--cell')) || 80,
      padX: parseFloat(cs.paddingLeft) + parseFloat(cs.paddingRight),
    };
  }
  const { cell } = metrics;
  const avail = viewportWidth - metrics.padX;
  const fitCols = Math.max(1, Math.floor((avail - SECTION_PAD_X) / cell));

  const info = sections.map((s) => {
    const n = s.shown.length + (s.restCount ? 1 : 0);
    const cols = Math.max(1, Math.min(n, settings.maxCols, fitCols));
    return { s, n, cols, lines: n ? Math.ceil(n / cols) : 1 };
  });
  // Columns a group uses in a row that is `lines` lines of icons tall.
  const colsAt = (m, lines) => (m.n ? Math.min(m.cols, Math.ceil(m.n / lines)) : EMPTY_COLS);
  const widthAt = (members, lines) =>
    members.reduce((w, m) => w + colsAt(m, lines) * cell + SECTION_PAD_X, 0) +
    ROW_GAP * (members.length - 1);

  const minLines = settings.twoLines ? Math.min(2, settings.maxRows) : 1;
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
    rows.push(members.map((m) => ({ s: m.s, cols: colsAt(m, lines) })));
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
      row.append(...r.map((x) => sectionEl(x.s, x.cols)));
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
