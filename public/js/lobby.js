// The lobby: name, matchmaking, invites, who is online, chat, wins board, practice (with the bot's difficulty).
// Contract: createLobby(game) -> { show(), hide() }. It starts matches through game.match.start(...).
// Optional extras: poke() (check in with the server soon, e.g. after a match starts or ends),
//   api (the server API from net.js), hub (what the last check-in returned; read-only, for tests).
// The markup lives in index.html (#lobby); the server side is /api/duel (see net.js).
import { createApi, openLink, TUNE as NET } from './net.js';
import { settings, saveSettings, cleanName, BOT_LEVELS } from './settings.js';

export const TUNE = {
  QUEUE_POLL_MS: 2000,      // how often a waiting player asks the server for an opponent (server allows 7 s)
  QUEUE_TRIES: 45,          // attempts to fetch the opponent's connection description (x 700 ms)
  INVITE_TRIES: 70,         // the same while waiting for an invited player to accept (x 1000 ms)
  HUB_FAST_MS: 4000,        // check-in rate while the chat is active
  HUB_SLOW_MS: 12000,       // check-in rate in a quiet lobby
  HUB_MATCH_MS: 45000,      // check-in rate during a match (keeps "in a duel" showing for others)
  CHAT_ACTIVE_MS: 60000,    // chat counts as active this long after the last message
  BOARD_MS: 30000,          // wins board refresh while the lobby is open
};

export function createLobby(game) {
  const $ = (id) => document.getElementById(id);
  const el = $('lobby'), nameIn = $('name'), statusEl = $('status');
  const api = createApi(() => settings.pid);
  const hub = { online: [], chat: [], invite: null, since: 0, me: '', fast: 0, next: 0, busy: false, boardNext: 0 };
  let run = 0;            // bumping this cancels whatever connection attempt is in progress
  let busy = false;       // looking for or connecting to an opponent
  let available = api.online ? null : false; // null until the server has answered once
  let visible = true;

  const short = (v) => String(v || 'Someone').slice(0, 20);
  const text = (tag, cls, t) => { const e = document.createElement(tag); if (cls) e.className = cls; e.textContent = t; return e; };
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  function status(t, kind) { statusEl.textContent = t || ''; statusEl.className = kind || ''; }
  function refresh() {
    const named = !!settings.name, can = available !== false && named;
    $('find').disabled = busy || !can;
    $('find').classList.toggle('hidden', busy);
    $('cancel').classList.toggle('hidden', !busy);
    $('sandbox').disabled = busy;
    $('chatin').disabled = !can;
    $('hub').classList.toggle('off', !can);
    for (const b of $('online').querySelectorAll('button')) b.disabled = busy;
  }
  function idleStatus() {
    if (busy) return;
    if (available === false) status(api.online ? 'Online duels are unavailable on this site right now. You can still practice against the bot.' : 'Online duels need the website version. You can still practice against the bot.', 'bad');
    else if (!settings.name) status('Enter a name to play online. Practice works without one.');
    else status('');
  }
  function unavailable() { available = false; hub.online = []; hub.invite = null; busy = false; renderHub(); refresh(); idleStatus(); }

  const failText = (e, who, invited) => {
    if (e && e.status === 404) return null; // handled by unavailable()
    if (e && e.reason === 'declined') return who + ' declined the duel.';
    if (e && e.reason === 'timeout' && invited) return who + ' did not answer the invite.';
    if (e && (e.reason === 'timeout' || e.reason === 'failed')) return 'Could not make a direct connection to ' + who + '. Some networks block them. Try again, or try from a different network.';
    return 'Could not reach the server. Check your connection and try again.';
  };

  // ---- getting into a match ----
  async function connect(mt, myRun, tries, pollMs) {
    const peerName = short(cleanName(mt.peer && mt.peer.name) || 'Opponent');
    const role = mt.role === 'offer' ? 'offer' : 'answer';
    if (!(role === 'offer' && tries > 60)) status('Found ' + peerName + '. Connecting…');
    const link = await openLink({ api, room: mt.room, role, tries, pollMs, alive: () => myRun === run });
    if (myRun !== run) { link.close(); return; }
    api.call({ op: 'leave' }).catch(() => {});
    busy = false; refresh(); status('');
    game.match.start({ mode: 'net', link, api, room: mt.room, role, name: settings.name, peerName, pub: hub.me });
  }
  function begin(msg) { const myRun = ++run; busy = true; refresh(); status(msg); return myRun; }
  function failed(myRun, e, who, invited) {
    if (myRun !== run) return;
    busy = false; api.call({ op: 'leave' }).catch(() => {});
    if (e && e.status === 404) { unavailable(); return; }
    refresh(); status(failText(e, who, invited), 'bad');
  }

  async function queue() {
    if (available === false || !settings.name || busy) return;
    const myRun = begin('Looking for an opponent…');
    let who = 'the other player';
    try {
      let mt = null, first = true;
      while (myRun === run) {
        mt = await api.call({ op: 'queue', name: settings.name, fresh: first }); first = false;
        if (mt.room) break;
        await wait(TUNE.QUEUE_POLL_MS);
      }
      if (myRun !== run) return;
      who = short(cleanName(mt.peer && mt.peer.name) || who);
      await connect(mt, myRun, TUNE.QUEUE_TRIES, 700);
    } catch (e) { failed(myRun, e, who, false); }
  }

  async function invite(pub, name) {
    if (available === false || !settings.name || busy) return;
    const myRun = begin('Waiting for ' + name + ' to accept…');
    try {
      const r = await api.call({ op: 'invite', to: pub, name: settings.name });
      if (myRun !== run) return;
      if (!r.room) { busy = false; refresh(); status(name + ' is not available right now.', 'bad'); return; }
      await connect({ room: r.room, role: 'offer', peer: { name } }, myRun, TUNE.INVITE_TRIES, 1000);
    } catch (e) { failed(myRun, e, name, true); }
  }

  async function accept() {
    const inv = hub.invite; if (!inv || busy) return;
    hub.invite = null; renderHub();
    const myRun = begin('Joining ' + inv.name + '…');
    try {
      await api.call({ op: 'accept' });
      await connect({ room: inv.room, role: 'answer', peer: { name: inv.name } }, myRun, TUNE.QUEUE_TRIES, 700);
    } catch (e) { failed(myRun, e, inv.name, false); }
  }

  function decline() {
    const inv = hub.invite; if (!inv) return;
    hub.invite = null; renderHub();
    api.call({ op: 'decline' }).catch(() => {});
    // The server has no "declined" answer of its own, so one is left where the inviter is waiting for ours.
    api.call({ op: 'put', room: inv.room, what: 'answer', sdp: NET.DECLINED }).catch(() => {});
  }

  function cancel() {
    if (!busy) return;
    run++; busy = false; refresh(); status('');
    api.call({ op: 'leave' }).catch(() => {});
  }

  function practice() {
    run++; busy = false; refresh(); status('');
    api.online && available && api.call({ op: 'leave' }).catch(() => {});
    game.match.start({ mode: 'bot', name: settings.name, level: settings.bot });
  }

  // ---- who is online, chat, invites, wins ----
  function renderHub() {
    const on = $('online'); on.textContent = '';
    const others = hub.online.filter((u) => u && u.pub !== hub.me);
    if (available === false) on.append(text('div', 'dim', 'Online play is unavailable.'));
    else if (!settings.name) on.append(text('div', 'dim', 'Enter a name to see who is around.'));
    else if (!others.length) on.append(text('div', 'dim', 'Nobody else is in town right now.'));
    for (const u of others) {
      const row = document.createElement('div'), nm = short(u.name);
      row.append(text('span', '', nm + (u.state === 'duel' ? ' (in a duel)' : '')));
      if (u.state === 'camp') {
        const b = text('button', '', 'Invite to duel'); b.type = 'button'; b.disabled = busy; b.dataset.pub = String(u.pub);
        b.addEventListener('click', () => invite(String(u.pub), nm));
        row.append(b);
      }
      on.append(row);
    }
    const cl = $('chatlog'), stick = cl.scrollTop + cl.clientHeight >= cl.scrollHeight - 4;
    cl.textContent = '';
    for (const c of hub.chat) { const d = document.createElement('div'); d.append(text('b', '', short(c.n) + ': '), document.createTextNode(String(c.t || '').slice(0, 140))); cl.append(d); }
    if (!hub.chat.length) cl.append(text('div', 'dim', 'Quiet in here.'));
    if (stick) cl.scrollTop = cl.scrollHeight;
    const show = !!hub.invite && !game.inMatch && !busy;
    $('invite').classList.toggle('hidden', !show);
    if (show) $('invite-text').textContent = short(hub.invite.name) + ' calls you out for a duel.';
  }

  async function board() {
    if (available === false) return;
    hub.boardNext = Date.now() + TUNE.BOARD_MS;
    try {
      const r = await api.call({ op: 'board' }), w = $('wins');
      if (available === null) { available = true; refresh(); idleStatus(); }
      w.textContent = '';
      (Array.isArray(r.rows) ? r.rows : []).slice(0, 20).forEach((v, i) => {
        const cls = v.me ? ' me' : '', n = (x) => (typeof x === 'number' && isFinite(x) ? Math.max(0, Math.min(1e6, Math.floor(x))) : 0);
        w.append(text('span', 'r' + cls, (i + 1) + '.'), text('span', 'n' + cls, short(v.name) + (v.me ? ' (you)' : '')),
          text('span', 't' + cls, n(v.w) + (n(v.w) === 1 ? ' win' : ' wins')), text('span', 'x' + cls, n(v.l) + (n(v.l) === 1 ? ' loss' : ' losses')));
      });
      if (!w.children.length) { const s = text('span', 'x', 'No duels finished yet.'); s.style.gridColumn = '1/-1'; w.append(s); }
    } catch (e) { if (e && e.status === 404) unavailable(); }
  }

  async function ping() {
    if (available === false || !settings.name || hub.busy) return;
    hub.busy = true;
    try {
      const r = await api.call({ op: 'hub', name: settings.name, state: game.inMatch ? 'duel' : 'camp', since: hub.since });
      if (available === null) { available = true; refresh(); idleStatus(); }
      hub.me = String(r.me || '');
      hub.online = Array.isArray(r.online) ? r.online.slice(0, 40) : [];
      for (const c of (Array.isArray(r.chat) ? r.chat : [])) {
        if (c && typeof c.ts === 'number' && c.ts > hub.since) { hub.since = c.ts; hub.chat.push(c); hub.fast = Date.now() + TUNE.CHAT_ACTIVE_MS; }
      }
      hub.chat = hub.chat.slice(-40);
      hub.invite = r.invite && typeof r.invite.room === 'string' ? { name: short(cleanName(r.invite.name)), room: r.invite.room } : null;
      renderHub();
    } catch (e) { if (e && e.status === 404) unavailable(); }
    hub.busy = false;
  }

  setInterval(() => {
    if (available === false) return;
    if (document.hidden && !game.inMatch) return; // nobody is looking: stop asking (a match keeps its slow check-in)
    const now = Date.now();
    if (visible && now >= hub.boardNext) board();
    if (now < hub.next) return;
    hub.next = now + (game.inMatch ? TUNE.HUB_MATCH_MS : now < hub.fast ? TUNE.HUB_FAST_MS : TUNE.HUB_SLOW_MS);
    ping();
  }, 1000);

  // ---- wiring ----
  nameIn.value = settings.name;
  nameIn.addEventListener('input', () => {
    const n = cleanName(nameIn.value);
    if (n === settings.name) return;
    settings.name = n; saveSettings(); hub.next = 0;
    if (!n) { hub.online = []; hub.invite = null; cancel(); }
    renderHub(); refresh(); idleStatus();
  });
  nameIn.addEventListener('keydown', (e) => { if (e.code === 'Enter') nameIn.blur(); });
  const click = (id, fn) => $(id).addEventListener('click', () => { game.audio.unlock(); game.sfx('click'); fn(); });
  click('find', queue); click('cancel', cancel); click('sandbox', practice); click('inv-yes', accept); click('inv-no', decline);
  $('chatin').addEventListener('keydown', (e) => {
    if (e.code !== 'Enter' && e.code !== 'NumpadEnter') return;
    const t = $('chatin').value.trim();
    if (!t || !settings.name || available === false) return;
    $('chatin').value = ''; hub.fast = Date.now() + TUNE.CHAT_ACTIVE_MS;
    api.call({ op: 'say', name: settings.name, text: t }).then(() => { hub.next = 0; }).catch(() => {});
  });
  // practice difficulty: remembered; `?bot=easy` in the address chooses it for this visit
  const levelSel = $('bot-level');
  try { const q = new URLSearchParams(location.search).get('bot'); if (BOT_LEVELS.includes(q)) settings.bot = q; } catch (e) { /* no address */ }
  levelSel.value = settings.bot;
  levelSel.addEventListener('change', () => { if (BOT_LEVELS.includes(levelSel.value)) { settings.bot = levelSel.value; saveSettings(); } });
  // Keys typed in the lobby's boxes must not reach the game's movement keys.
  for (const id of ['name', 'chatin']) $(id).addEventListener('keydown', (e) => e.stopPropagation());
  const unlockOnce = () => { game.audio.unlock(); window.removeEventListener('pointerdown', unlockOnce, true); window.removeEventListener('keydown', unlockOnce, true); };
  window.addEventListener('pointerdown', unlockOnce, true); window.addEventListener('keydown', unlockOnce, true);

  const lobby = {
    api, hub,
    show() { visible = true; el.classList.remove('hidden'); hub.invite = null; hub.next = 0; hub.boardNext = 0; renderHub(); refresh(); idleStatus(); },
    hide() { visible = false; el.classList.add('hidden'); },
    poke() { hub.next = 0; },
  };
  renderHub(); refresh(); idleStatus(); board();
  return lobby;
}
