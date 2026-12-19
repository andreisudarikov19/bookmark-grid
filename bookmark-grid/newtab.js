'use strict';

const sectionsEl = document.getElementById('sections');
const overlay = document.getElementById('overlay');
const overlayTitle = document.getElementById('overlay-title');
const overlayBack = document.getElementById('overlay-back');
const overlayClose = document.getElementById('overlay-close');
const overlayGrid = document.getElementById('overlay-grid');

let settings = { ...SYNC_DEFAULTS, ...LOCAL_DEFAULTS };
let byId = new Map();
let home = null;
// Path of folders shown in the overlay. `loose` marks the home folder's own
// section, whose overlay lists only its bookmarks (its subfolders are sections).
let stack = [];
let importing = false;
let renderTimer = 0;

/* ---------- favicons ---------- */

function faviconUrl(pageUrl) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', pageUrl);
  u.searchParams.set('size', '32');
  return u.toString();
}

async function fetchBytes(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(String(res.status));
  const blob = await res.blob();
  return { blob, bytes: new Uint8Array(await blob.arrayBuffer()) };
}

function sameBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Chrome answers every /_favicon/ request with some image. To tell a real
// favicon from the generic placeholder, fetch the icon of a URL that cannot
// have one and treat byte-identical answers as "no favicon".
let placeholderBytes;
const iconCache = new Map(); // page URL -> Promise<blob URL | null>

function icon(pageUrl) {
  let p = iconCache.get(pageUrl);
  if (!p) {
    p = (async () => {
      try {
        placeholderBytes ??= fetchBytes(faviconUrl('https://no-favicon.invalid/'))
          .then((r) => r.bytes)
          .catch(() => null);
        const [placeholder, got] = await Promise.all([
          placeholderBytes,
          fetchBytes(faviconUrl(pageUrl)),
        ]);
        if (placeholder && sameBytes(placeholder, got.bytes)) return null;
        return URL.createObjectURL(got.blob);
      } catch {
        return null;
      }
    })();
    iconCache.set(pageUrl, p);
  }
  return p;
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

// Favicon, or the bookmark's initial when Chrome has no icon for it.
// `letterHost` is the element that takes the accent background in that case.
function favEl(node, letterHost) {
  const fav = el('span', 'fav');
  icon(node.url).then((src) => {
    if (src) {
      const img = new Image();
      img.alt = '';
      img.draggable = false;
      img.src = src;
      fav.append(img);
    } else {
      fav.textContent = initial(node);
      (letterHost || fav).classList.add('letter');
    }
  });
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

function restEl(folderId, loose, rest) {
  const b = el('button', 'item folder');
  b.type = 'button';
  b.dataset.id = folderId;
  if (loose) b.dataset.loose = '1';
  b.title = 'Show all';
  b.append(miniTile(rest), el('span', 'label', `${rest.length} more`));
  return b;
}

function itemEl(node) {
  return node.url ? bookmarkEl(node) : folderEl(node);
}

/* ---------- page ---------- */

function findDefaultHome(tree) {
  const tops = tree[0]?.children || [];
  const bars = tops.filter((n) => n.folderType === 'bookmarks-bar');
  return bars.find((n) => n.children?.length) || bars[0] || byId.get('1') || tops[0] || tree[0];
}

// Splits a folder's items into the cells its group shows and the overflow
// that goes behind the "N more" tile.
function describe(section) {
  const cap = settings.maxCols * settings.maxRows;
  const over = section.items.length > cap;
  const shown = over ? section.items.slice(0, cap - 1) : section.items;
  return { ...section, shown, rest: section.items.slice(shown.length) };
}

function sectionEl(s, cols) {
  const section = el('section', 'section');
  section.append(el('h2', 'section-title', s.title));
  section.firstChild.title = s.title;

  if (!s.items.length) {
    section.append(el('p', 'empty', 'Empty folder'));
    return section;
  }

  const grid = el('div', 'grid');
  grid.style.setProperty('--cols', cols);
  grid.append(...s.shown.map(itemEl));
  if (s.rest.length) grid.append(restEl(s.id, s.loose, s.rest));
  section.append(grid);
  return section;
}

/* Row layout.
   Groups are packed into rows here rather than by CSS wrapping, because of
   one rule CSS cannot express: when any group in a row needs several lines of
   icons, every group in that row rewraps its icons onto as many lines
   (3 icons become 2 + 1), which narrows them and may let more groups in.
   With the "two lines" setting on, every row starts at two lines. */

const SECTION_PAD_X = 24; // .section horizontal padding, both sides
const ROW_GAP = 16; // gap between groups in a row
const EMPTY_COLS = 2; // width of an empty group, in cells

let sections = [];
let layoutKey = '';

function planRows() {
  const rootStyle = getComputedStyle(document.documentElement);
  const cell = parseFloat(rootStyle.getPropertyValue('--cell')) || 80;
  const cs = getComputedStyle(sectionsEl);
  const avail =
    document.documentElement.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const fitCols = Math.max(1, Math.floor((avail - SECTION_PAD_X) / cell));

  const info = sections.map((s) => {
    const n = s.shown.length + (s.rest.length ? 1 : 0);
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

function layout() {
  const align = ['center', 'justify'].includes(settings.rowAlign) ? settings.rowAlign : 'left';
  sectionsEl.dataset.align = align;

  if (!sections.length) {
    layoutKey = '';
    sectionsEl.replaceChildren(el('p', 'empty', 'No bookmarks in this folder yet.'));
    return;
  }

  const rows = planRows();
  // Rebuild only when the arrangement actually changes (e.g. not on every resize pixel).
  const key = JSON.stringify(rows.map((r) => r.map((x) => [x.s.id, x.cols])));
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

window.addEventListener('resize', layout);

async function render() {
  const tree = await chrome.bookmarks.getTree();
  byId = new Map();
  (function walk(nodes) {
    for (const n of nodes) {
      byId.set(n.id, n);
      if (n.children) walk(n.children);
    }
  })(tree);

  const chosen = settings.homeFolderId && byId.get(settings.homeFolderId);
  home = chosen && !chosen.url ? chosen : findDefaultHome(tree);

  const kids = home?.children || [];
  const loose = kids.filter((n) => n.url);
  const found = [];
  if (loose.length) {
    found.push({ id: home.id, title: displayTitle(home), items: loose, loose: true });
  }
  for (const f of kids.filter((n) => !n.url)) {
    found.push({ id: f.id, title: displayTitle(f), items: f.children || [] });
  }
  sections = found.map(describe);
  layoutKey = ''; // bookmarks or settings changed: always rebuild
  layout();

  // Keep an open overlay in step with the bookmarks.
  if (overlay.open) {
    stack = stack.filter((s) => byId.has(s.id));
    if (stack.length) renderOverlay();
    else overlay.close();
  }
}

function scheduleRender() {
  if (importing) return;
  clearTimeout(renderTimer);
  renderTimer = setTimeout(() => render().catch(console.error), 60);
}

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

chrome.storage.onChanged.addListener(() => init().catch(console.error));

async function init() {
  settings = await loadSettings();
  await applyTheme(settings);
  await render();
}

init().catch(console.error);
