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

function sectionEl({ id, title, items, loose }) {
  const section = el('section', 'section');
  section.append(el('h2', 'section-title', title));
  section.firstChild.title = title;

  if (!items.length) {
    section.append(el('p', 'empty', 'Empty folder'));
    return section;
  }

  const cap = settings.maxCols * settings.maxRows;
  const over = items.length > cap;
  const shown = over ? items.slice(0, cap - 1) : items;
  const grid = el('div', 'grid');
  grid.style.setProperty('--cols', Math.min(items.length, settings.maxCols));
  grid.append(...shown.map(itemEl));
  if (over) grid.append(restEl(id, loose, items.slice(shown.length)));
  section.append(grid);
  return section;
}

// For flush-left and justified rows the block must be exactly as wide as its
// widest row, which CSS cannot express for wrapped content: measure and set it.
function fitRows() {
  const mode = ['center', 'justify'].includes(settings.rowAlign) ? settings.rowAlign : 'left';
  sectionsEl.dataset.align = mode;
  sectionsEl.style.width = '';
  if (mode === 'center') return;
  const pad = parseFloat(getComputedStyle(sectionsEl).paddingLeft);
  const left = sectionsEl.getBoundingClientRect().left + pad;
  let widest = 0;
  for (const s of sectionsEl.children) {
    widest = Math.max(widest, s.getBoundingClientRect().right - left);
  }
  sectionsEl.style.width = `${Math.ceil(widest) + pad * 2}px`;
}

window.addEventListener('resize', fitRows);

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
  const sections = [];
  if (loose.length) {
    sections.push({ id: home.id, title: displayTitle(home), items: loose, loose: true });
  }
  for (const f of kids.filter((n) => !n.url)) {
    sections.push({ id: f.id, title: displayTitle(f), items: f.children || [] });
  }

  if (sections.length) {
    sectionsEl.replaceChildren(...sections.map(sectionEl));
  } else {
    sectionsEl.replaceChildren(el('p', 'empty', 'No bookmarks in this folder yet.'));
  }
  fitRows();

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
