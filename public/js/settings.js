// Dustdraw's per-browser settings: display name, player id, mouse sensitivity, volume, practice bot level,
// graphics quality.
// Stored in localStorage under `dustdraw.v1`. On the very first visit the name and player id are
// adopted from the older game on the same site (`lanternfall.v1`), which is only ever read here.
const KEY = 'dustdraw.v1', OLD_KEY = 'lanternfall.v1';
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const cleanName = (v) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, 20) : '');
const num = (v, lo, hi, dflt) => (typeof v === 'number' && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : dflt);
export const BOT_LEVELS = ['easy', 'normal', 'hard'];
const GFX_MODES = ['auto', 'low', 'medium', 'high'];
const newId = () => (window.crypto && crypto.randomUUID
  ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/x/g, () => (Math.random() * 16 | 0).toString(16)));
const read = (key) => { try { const s = JSON.parse(localStorage.getItem(key)); return s && typeof s === 'object' ? s : null; } catch (e) { return null; } };

function load() {
  const s = { name: '', pid: '', sens: 1, vol: 0.7, muted: false, bot: 'normal', gfx: 'auto', gfxAuto: -1 };
  const mine = read(KEY);
  if (mine) {
    s.name = cleanName(mine.name); s.pid = typeof mine.pid === 'string' ? mine.pid : '';
    s.sens = num(mine.sens, 0.2, 3, 1); s.vol = num(mine.vol, 0, 1, 0.7); s.muted = !!mine.muted;
    if (BOT_LEVELS.includes(mine.bot)) s.bot = mine.bot;
    if (GFX_MODES.includes(mine.gfx)) s.gfx = mine.gfx;                 // graphics quality (quality.js)
    if (Number.isInteger(mine.gfxAuto)) s.gfxAuto = mine.gfxAuto;       // where the automatic mode last settled
  } else {
    const old = read(OLD_KEY);
    if (old) { s.name = cleanName(old.name); s.pid = typeof old.pid === 'string' ? old.pid : ''; }
  }
  if (!UUID_RE.test(s.pid)) s.pid = newId();
  s.pid = s.pid.toLowerCase();
  return s;
}

// One shared object; every module that imports it sees the same values.
export const settings = load();
export function saveSettings() {
  try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (e) { /* private mode: settings last for this visit only */ }
}
saveSettings();
