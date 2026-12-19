'use strict';

const $ = (id) => document.getElementById(id);

async function fillFolders(selectedId) {
  const tree = await chrome.bookmarks.getTree();
  const select = $('home');
  select.replaceChildren(new Option('Bookmarks bar (default)', ''));
  (function walk(nodes, depth) {
    for (const n of nodes) {
      if (n.url) continue;
      const indent = '\u2003'.repeat(depth);
      select.add(new Option(indent + (n.title || 'Untitled folder'), n.id));
      walk(n.children || [], depth + 1);
    }
  })(tree[0]?.children || [], 0);
  select.value = selectedId || '';
  if (select.selectedIndex < 0) select.value = ''; // chosen folder was deleted
}

async function load() {
  const s = await loadSettings();
  await applyTheme(s);
  await fillFolders(s.homeFolderId);
  $('accent').value = s.accent || NEUTRAL_ACCENT;
  $('openIn').value = s.openIn;
  $('shape').value = s.shape;
  $('rowAlign').value = s.rowAlign;
  $('twoLines').value = String(s.twoLines !== false);
  $('maxCols').value = s.maxCols;
  $('maxRows').value = s.maxRows;
}

async function saveSync(patch) {
  await chrome.storage.sync.set(patch);
  await applyTheme(await loadSettings());
}

$('home').addEventListener('change', (e) =>
  chrome.storage.local.set({ homeFolderId: e.target.value || null }),
);
$('accent').addEventListener('input', (e) => {
  // Live preview while dragging in the picker; stored on change below.
  document.documentElement.style.setProperty('--accent', e.target.value);
});
$('accent').addEventListener('change', (e) => saveSync({ accent: e.target.value }));
$('accent-reset').addEventListener('click', () => {
  $('accent').value = NEUTRAL_ACCENT;
  saveSync({ accent: null });
});
$('openIn').addEventListener('change', (e) => saveSync({ openIn: e.target.value }));
$('shape').addEventListener('change', (e) => saveSync({ shape: e.target.value }));
$('rowAlign').addEventListener('change', (e) => saveSync({ rowAlign: e.target.value }));
$('twoLines').addEventListener('change', (e) => saveSync({ twoLines: e.target.value === 'true' }));
$('maxCols').addEventListener('change', (e) => {
  e.target.value = clampInt(e.target.value, 1, 12, SYNC_DEFAULTS.maxCols);
  saveSync({ maxCols: Number(e.target.value) });
});
$('maxRows').addEventListener('change', (e) => {
  e.target.value = clampInt(e.target.value, 1, 10, SYNC_DEFAULTS.maxRows);
  saveSync({ maxRows: Number(e.target.value) });
});

load().catch(console.error);
