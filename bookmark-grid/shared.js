'use strict';

// Settings that follow the Google account (chrome.storage.sync).
const SYNC_DEFAULTS = {
  accent: null, // null = neutral grey
  openIn: 'same', // 'same' | 'new'
  shape: 'auto', // 'auto' | 'squircle' | 'circle'
  maxCols: 6,
  maxRows: 2,
  rowAlign: 'left', // 'left' | 'center' | 'justify'
  twoLines: true, // groups use two lines of icons even when none in the row needs to
};
// Settings that stay on this computer (bookmark ids are per profile).
const LOCAL_DEFAULTS = { homeFolderId: null };

const NEUTRAL_ACCENT = '#808080';

// Paint the last known theme before anything renders, so there is no flash
// while chrome.storage is read asynchronously.
(function applyCachedTheme() {
  try {
    const el = document.documentElement;
    el.style.setProperty('--accent', localStorage.getItem('accent') || NEUTRAL_ACCENT);
    el.dataset.shape = localStorage.getItem('shape') || 'circle';
  } catch {}
})();

async function loadSettings() {
  const [sync, local] = await Promise.all([
    chrome.storage.sync.get(SYNC_DEFAULTS),
    chrome.storage.local.get(LOCAL_DEFAULTS),
  ]);
  const s = { ...sync, ...local };
  s.maxCols = clampInt(s.maxCols, 1, 12, SYNC_DEFAULTS.maxCols);
  s.maxRows = clampInt(s.maxRows, 1, 10, SYNC_DEFAULTS.maxRows);
  return s;
}

function clampInt(v, min, max, fallback) {
  if (v == null || String(v).trim() === '') return fallback; // an emptied field
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

// The operating system never changes, so it is asked for once and remembered.
async function platformOs() {
  try {
    let os = localStorage.getItem('os');
    if (!os) {
      ({ os } = await chrome.runtime.getPlatformInfo());
      localStorage.setItem('os', os);
    }
    return os;
  } catch {
    return '';
  }
}

async function resolveShape(setting) {
  if (setting === 'squircle' || setting === 'circle') return setting;
  return (await platformOs()) === 'mac' ? 'squircle' : 'circle';
}

async function applyTheme(settings) {
  const accent = settings.accent || NEUTRAL_ACCENT;
  const shape = await resolveShape(settings.shape);
  const el = document.documentElement;
  if (el.style.getPropertyValue('--accent') !== accent) el.style.setProperty('--accent', accent);
  if (el.dataset.shape !== shape) el.dataset.shape = shape;
  try {
    if (localStorage.getItem('accent') !== accent) localStorage.setItem('accent', accent);
    if (localStorage.getItem('shape') !== shape) localStorage.setItem('shape', shape);
  } catch {}
}
