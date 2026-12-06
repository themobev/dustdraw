// Match flow for Dustdraw: rounds, the gun ladder, and everything exchanged with the opponent.
//
// The gun ladder (the table is guns.js). A round is still: a kill, CFG.END_SECONDS in which the loser watches the
// winner's emote, then both reset. What a kill earns is the next gun: both players start on GUNS[0]; the winner of
// a round holds the next row from the next round on, the loser keeps theirs; a kill with the last row wins the
// match. A draw (both down) is replayed and promotes nobody. So score.me is at once "rounds I have won" and "the
// row of my gun", and the match is over when a score reaches GUNS.length. Because both browsers already agree on
// the score (see below), they agree on both guns without sending anything more; the state message carries the
// sender's gun all the same (`gn`) so a disagreement would be visible (m.peerGun), and a rematch starts both at 0.
// Contract: createMatch(game) -> {
//   start(opts), stop()
//   update(dt)
//   canAct() -> boolean        // may the local player walk and shoot right now
//   spectating() -> boolean    // should the camera follow the opponent (I lost the round, and have had a moment
//                              // to see myself fall: see TUNE.EMOTE_DELAY_MS)
//   localShot(shot)            // I fired; tell the opponent
//   playerHit(victim, info)    // a bullet reached `victim` and this browser is the one that decides
//   phase: 'idle'|'countdown'|'play'|'end'|'over', score: {me, foe}
// }
// start(opts): { mode: 'bot', level }  practice, everything decided in this browser, no network. level is the bot's
//                difficulty ('easy'|'normal'|'hard', default: the saved setting); the bot is named after it
//              { mode: 'net', link, api, room, role, name, peerName, pub }  link comes from net.js
//
// Optional extras beyond the contract (used by hud.js, lobby.js and the tests):
//   ladder (number of guns = kills needed), peerGun (the gun row the opponent last said they hold, or null),
//   localFuse() (I pulled the trigger of a delayed gun; tells the opponent so they hear it),
//   botLevel (the practice bot's difficulty in this match, or null), round, mode, outcome ('me'|'foe'|'draw'|null for the current round), result ({won, forfeit, why}|null),
//   rematch {mine, theirs, possible}, peerGone, typing (set by the HUD while the chat box is open),
//   countdownLeft(), protectLeft(), say(text), askRematch(), leave(), link (the current link or null)
// Extra events: countdown {round}, chat {who, text}; roundEnd also carries {draw, round}; hit carries {info};
//   promote {who, from, to} when a player starts a round on a higher gun than the round before.
//
// How a round is decided (same as the older 2D duel): the VICTIM decides. Bullets fly in both
// browsers, but only the browser of the player being shot at says "that hit me". It tells the
// shooter at once ('hit'), and when its health runs out it says 'lost'. The shooter answers 'won'.
//
// Both down in the same round (bullets crossing): each browser has already said 'lost' when the
// other's 'lost' arrives. Rule: that round is a DRAW, nobody scores, and it is played again as the
// next round. Both browsers reach this the same way: a player who has died does not count the round
// until the opponent's reply arrives, and that reply is either 'won' (the opponent was still standing:
// their round) or 'lost' (they went down too: draw). A player who is still standing when 'lost'
// arrives takes the round at once and can no longer be hit, so the two views never disagree.
// Every message carries the match number and round number; anything from another round is ignored,
// and the score is always recomputed from the score at the start of the round, so a repeated or
// late message cannot count twice.
import { CFG } from './config.js';
import { placeAtSpawn } from './state.js';
import { settings, cleanName, UUID_RE, BOT_LEVELS } from './settings.js';
import { GUNS, gunOf } from './guns.js';

export const TUNE = {
  INTERP_MS: 100,        // the opponent is drawn this far in the past, between two received updates
  SNAP_DIST: 5,          // metres between two updates beyond which the opponent jumps instead of sliding
  STALE_MS: 250,         // with no fresh update for this long the opponent stops "walking"
  SILENCE_MS: 9000,      // no word from the opponent for this long mid-match: they forfeit
  STALL_MS: 2000,        // if our own timers stalled this long (sleep, debugger) do not blame the opponent
  BYE_FLUSH_MS: 300,     // time given to the goodbye message before the connection is closed
  MAX_CHAT: 100,
  MIN_SHOT_GAP: 0.5,     // fraction of the opponent's gun's cooldown; shots of theirs arriving faster are dropped
  BUFFER_MAX: 40,
  RESULT_RETRY_MS: 2500,
  EMOTE_DELAY_MS: 550,   // the winner's emote (and the camera swinging round to show it) starts this long after the
                         // kill, so the winner sees the last shot land and the loser fall first. The loser's view
                         // stays on their own falling character for the same beat and then goes to the winner, as
                         // the emote begins. Never more than a quarter of CFG.END_SECONDS (which is not lengthened).
};

const fin = (...a) => a.every((v) => typeof v === 'number' && isFinite(v));
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r3 = (v) => Math.round(v * 1000) / 1000;
const vec3 = (a) => Array.isArray(a) && a.length === 3 && fin(a[0], a[1], a[2]);

export function createMatch(game) {
  const { me, foe } = game;
  const now = () => performance.now();
  let link = null, api = null, room = null, role = 'offer', peerPub = '', myPub = '';
  let g = 0;                    // match number on this connection (rematches count up)
  let until = 0;                // real time (ms) at which the current phase ends
  let protectUntil = 0;         // real time until which hits do not count
  let iDied = false, foeDied = false;
  let base = { me: 0, foe: 0 }; // score when the current round began
  let lastHeard = 0, lastTick = 0, lastShotIn = 0, reported = false, botOn = false;
  let emoteWho = null, emoteAt = 0; // the round's winner, and the real time at which their emote begins
  let watchAt = 0;              // real time at which my view leaves my fallen character for the winner
  const beat = () => Math.min(TUNE.EMOTE_DELAY_MS, CFG.END_SECONDS * 250);
  const buf = [];               // received opponent states, oldest first

  const send = (o) => (link ? link.send(o) : false);
  // Works when we got here from a click (practice, rematch button); otherwise the HUD shows "click to play".
  const requestLock = () => { if (game.controller.lock) game.controller.lock(); };
  const releaseLock = () => { try { if (document.pointerLockElement) document.exitPointerLock(); } catch (e) { /* ignore */ } };
  const stopBot = () => { if (botOn) { botOn = false; if (game.stopBot) game.stopBot(); } };

  // ---- rounds ----
  function newMatch() {
    g++;
    m.score.me = m.score.foe = 0; m.round = 0; m.result = null; m.outcome = null; m.peerGun = null;
    me.gun = foe.gun = 0;                              // every match, and every rematch, starts at the bottom of the ladder
    m.rematch.mine = m.rematch.theirs = false; m.rematch.possible = false;
    if (m.mode === 'bot') { stopBot(); botOn = true; if (game.startBot) game.startBot(); }
    else if (g > 1) { room = null; reported = false; if (role === 'offer') freshRoom(); }
    beginRound();
  }

  function beginRound() {
    m.round++; iDied = foeDied = false; m.outcome = null; emoteWho = null;
    base = { me: m.score.me, foe: m.score.foe };
    // The ladder: each player's gun is the row of the rounds they have won.
    const top = GUNS.length - 1, gm = Math.min(m.score.me, top), gf = Math.min(m.score.foe, top), wasM = me.gun, wasF = foe.gun;
    me.gun = gm; foe.gun = gf;
    placeAtSpawn(me, game.world.spawns[me.side]); placeAtSpawn(foe, game.world.spawns[foe.side]);
    me.nextFireAt = foe.nextFireAt = 0;
    game.pistol.clear(); buf.length = 0;
    m.phase = 'countdown'; until = now() + CFG.COUNTDOWN_SECONDS * 1000;
    game.emit('countdown', { round: m.round });
    if (m.round > 1 && gm > wasM) game.emit('promote', { who: me, from: wasM, to: gm });
    if (m.round > 1 && gf > wasF) game.emit('promote', { who: foe, from: wasF, to: gf });
    sendState(); // lets the opponent's browser snap us to our spawn straight away
  }

  function enterEnd() { m.phase = 'end'; until = now() + CFG.END_SECONDS * 1000; game.pistol.clear(); }

  // The round's outcome is known. Idempotent: the score is rebuilt from the round's starting score.
  function settle(outcome) {
    if (m.outcome) return;
    m.outcome = outcome;
    m.score.me = base.me + (outcome === 'me' ? 1 : 0); m.score.foe = base.foe + (outcome === 'foe' ? 1 : 0);
    const winner = outcome === 'me' ? me : outcome === 'foe' ? foe : null, loser = winner === me ? foe : winner === foe ? me : null;
    // (when I lost, the emote is timed from my fall, not from the opponent's reply, so the view arrives as it starts)
    if (winner) { emoteWho = winner; emoteAt = winner === foe && iDied ? watchAt : now() + beat(); }
    game.emit('roundEnd', { winner, loser, draw: !winner, round: m.round });
    game.sfx(outcome === 'me' ? 'roundwin' : 'roundlose');
  }

  function died(victim) {
    victim.alive = false; victim.hp = 0; victim.diedAt = game.time;
    if (victim === me) {
      iDied = true; watchAt = now() + beat(); enterEnd();
      if (link) send({ k: 'lost', g, r: m.round }); else settle('foe'); // online: wait for 'won' or 'lost' back
    } else { foeDied = true; enterEnd(); settle('me'); }
  }

  function foeLost() { // the opponent says they went down this round
    if (foeDied) return;
    if (m.phase === 'play' || m.phase === 'countdown') {
      foeDied = true; markFoeDead(); enterEnd(); send({ k: 'won', g, r: m.round }); settle('me');
    } else if (m.phase === 'end' && iDied && !m.outcome) {
      foeDied = true; markFoeDead(); settle('draw');
    }
  }
  function markFoeDead() { foe.alive = false; foe.hp = 0; foe.diedAt = game.time; }

  function foeWasHit(hp) {
    if (!(hp < foe.hp)) return;
    foe.hp = hp; foe.hitAt = game.time;
    game.emit('hit', { victim: foe }); game.sfx('hitmark');
  }

  function finish(won, forfeit, why) {
    if (m.phase === 'over' || m.phase === 'idle') return;
    m.phase = 'over'; m.result = { won, forfeit: !!forfeit, why: why || null };
    if (forfeit) { me.emote = me.alive; foe.emote = false; emoteWho = null; }
    game.pistol.clear(); stopBot(); m.typing = false;
    m.rematch.possible = m.mode === 'bot' || (!!link && link.open && !m.peerGone);
    game.emit('matchEnd', { won });
    game.sfx(won ? 'matchwin' : 'matchlose');
    releaseLock();
    if (won) report();
    if (game.lobby && game.lobby.poke) game.lobby.poke();
  }

  // The winner tells the server once per room, so the wins board counts each match once.
  function report(retry) {
    if (m.mode !== 'net' || !api || !room || reported) return;
    reported = true;
    const forRoom = room;
    api.call({ op: 'result', room, name: me.name }).catch(() => {
      if (!retry) setTimeout(() => { if (room === forRoom) { reported = false; report(true); } }, TUNE.RESULT_RETRY_MS);
    });
  }

  // A rematch needs a room of its own, because the server counts one result per room. The server
  // makes a room when one player invites another, so the 'offer' player sends a quiet invite to the
  // opponent, passes the room along the direct link, and the opponent clears the invite again.
  function freshRoom() {
    if (!api || !peerPub) return;
    const forG = g;
    api.call({ op: 'invite', to: peerPub, name: me.name }).then((r) => {
      if (!r || typeof r.room !== 'string' || !UUID_RE.test(r.room) || forG !== g || !link || !link.open) return;
      room = r.room; reported = false; send({ k: 'room', g, room });
    }).catch(() => { /* this rematch will simply not reach the wins board */ });
  }

  function peerLost(why) { // 'left' | 'silent' | 'closed'
    if (m.peerGone || m.mode !== 'net' || m.phase === 'idle') return;
    m.peerGone = true; m.rematch.possible = false; m.rematch.theirs = false;
    if (link) link.close();
    if (m.phase === 'over') return;
    const W = GUNS.length;
    if (m.outcome && (m.score.me >= W || m.score.foe >= W)) finish(m.score.me >= W); // the match was already decided
    else finish(true, true, why);
  }

  // ---- messages ----
  function sendState() {
    if (!link || !link.open || m.phase === 'idle') return;
    send({
      k: 's', g, r: m.round, p: [r3(me.pos.x), r3(me.pos.y), r3(me.pos.z)], y: r3(me.yaw), t: r3(me.pitch),
      h: me.hp, al: me.alive ? 1 : 0, em: me.emote ? 1 : 0, d: r3(Math.max(0, me.dashT)), v: [r3(me.moveX), r3(me.moveZ)],
      hd: me.hand === -1 ? -1 : 1,   // gun hand (a peer from before this field does not send it: taken as right)
      // Height is p[1]. These three are optional for the receiver (a peer that does not send them is on the ground):
      a: me.grounded ? 0 : 1, vy: r3(me.vy), gn: me.gun,
    });
  }

  function onState(s) {
    if (s.g !== g || s.r !== m.round) return; // from before a reset, or the opponent is a moment ahead of us
    if (!vec3(s.p) || !fin(s.y, s.t)) return;
    const b = game.world.bounds;
    const e = {
      t: now(), x: clamp(s.p[0], b.minX, b.maxX), y: clamp(s.p[1], -5, 30), z: clamp(s.p[2], b.minZ, b.maxZ),
      yaw: Math.atan2(Math.sin(s.y), Math.cos(s.y)), pitch: clamp(s.t, -1.6, 1.6),
      vx: Array.isArray(s.v) && fin(s.v[0]) ? clamp(s.v[0], -40, 40) : 0, vz: Array.isArray(s.v) && fin(s.v[1]) ? clamp(s.v[1], -40, 40) : 0,
      dash: fin(s.d) ? clamp(s.d, 0, 1) : 0, hand: s.hd === -1 ? -1 : 1,
      air: s.a === 1, vy: fin(s.vy) ? clamp(s.vy, -60, 60) : 0,
    };
    if (Number.isInteger(s.gn) && s.gn >= 0 && s.gn < GUNS.length) m.peerGun = s.gn;
    const last = buf[buf.length - 1];
    if (last && Math.hypot(e.x - last.x, e.y - last.y, e.z - last.z) > TUNE.SNAP_DIST) buf.length = 0; // teleport: do not slide
    buf.push(e); if (buf.length > TUNE.BUFFER_MAX) buf.shift();
    if (m.phase === 'play' && fin(s.h)) foeWasHit(clamp(Math.round(s.h), 0, CFG.HITS_TO_KILL)); // backup for the 'hit' message
    if (!s.al) foeLost();                                                                      // backup for the 'lost' message
    if (m.phase === 'end' && m.outcome === 'foe' && s.em) foe.emote = true; // (their own delay has run out; ours follows within a moment anyway)
  }

  function onShot(s) {
    if (s.g !== g || s.r !== m.round || (m.phase !== 'play' && m.phase !== 'countdown')) return;
    if (!vec3(s.o) || !vec3(s.d)) return;
    const len = Math.hypot(s.d[0], s.d[1], s.d[2]);
    if (!(len > 1e-6) || !foe.alive) return;
    const t = now();
    if (t - lastShotIn < gunOf(foe).cooldown * 1000 * TUNE.MIN_SHOT_GAP) return;
    lastShotIn = t;
    const b = game.world.bounds, pad = 2;
    game.pistol.spawnRemote({
      o: [clamp(s.o[0], b.minX - pad, b.maxX + pad), clamp(s.o[1], -1, 30), clamp(s.o[2], b.minZ - pad, b.maxZ + pad)],
      d: [s.d[0] / len, s.d[1] / len, s.d[2] / len],
    }, foe);   // flies as foe.gun, the row both browsers derive from the score (the message's own `w` is not trusted)
  }

  function onMessage(msg) {
    if (m.phase === 'idle' || !msg || typeof msg.k !== 'string') return;
    lastHeard = now();
    switch (msg.k) {
      case 'hi': {
        const n = cleanName(msg.name); if (n) foe.name = n;
        if (typeof msg.pub === 'string' && /^[0-9a-f]{12}$/.test(msg.pub)) peerPub = msg.pub;
        break;
      }
      case 's': onState(msg); break;
      case 'b': onShot(msg); break;
      case 'fz': if (msg.g === g && msg.r === m.round && m.phase === 'play' && foe.alive && gunOf(foe).delay > 0) game.pistol.remoteFuse(foe); break;
      case 'hit':
        if (msg.g === g && msg.r === m.round && (m.phase === 'play' || m.phase === 'end') && fin(msg.h)) foeWasHit(clamp(Math.round(msg.h), 0, CFG.HITS_TO_KILL));
        break;
      case 'lost': if (msg.g === g && msg.r === m.round) foeLost(); break;
      case 'won': if (msg.g === g && msg.r === m.round && iDied && m.phase === 'end') settle('foe'); break;
      case 'c': {
        const text = typeof msg.t === 'string' ? msg.t.trim().slice(0, TUNE.MAX_CHAT) : '';
        if (text) game.emit('chat', { who: foe, text });
        break;
      }
      case 'again': if (msg.g === g) { m.rematch.theirs = true; maybeRematch(); } break;
      case 'room':
        if (msg.g === g && role === 'answer' && typeof msg.room === 'string' && UUID_RE.test(msg.room)) {
          room = msg.room.toLowerCase(); reported = false;
          if (api) api.call({ op: 'accept' }).catch(() => {});
        }
        break;
      case 'bye': peerLost('left'); break;
      default: break;
    }
  }

  function maybeRematch() {
    if (m.phase === 'over' && m.rematch.mine && m.rematch.theirs && !m.peerGone && link && link.open) { newMatch(); requestLock(); }
  }

  // ---- timers: real time, and from an interval as well as the frame loop, so a hidden tab keeps going ----
  function tick() {
    if (m.phase === 'idle') return;
    const t = now();
    if (t - lastTick > TUNE.STALL_MS) lastHeard = t; // we were the one asleep
    lastTick = t;
    if (emoteWho && t >= emoteAt) { if (m.phase === 'end' || m.phase === 'over') emoteWho.emote = true; emoteWho = null; }
    if (m.phase === 'countdown' && t >= until) {
      m.phase = 'play'; protectUntil = t + CFG.SPAWN_PROTECT * 1000;
      me.protectedUntil = foe.protectedUntil = game.time + CFG.SPAWN_PROTECT;
      game.emit('roundStart', { round: m.round }); game.sfx('roundstart');
    } else if (m.phase === 'end' && t >= until && m.outcome) {
      const W = GUNS.length;   // a kill with the last gun on the ladder is the kill that takes the score to W
      if (m.score.me >= W || m.score.foe >= W) finish(m.score.me >= W); else beginRound();
    }
    if (m.mode === 'net' && !m.peerGone) {
      if (!link || !link.open) peerLost('closed');
      else if (t - lastHeard > TUNE.SILENCE_MS) peerLost('silent');
    }
  }
  let sendAcc = 0, lastBeat = now();
  setInterval(() => {
    tick();
    const t = now(); sendAcc += t - lastBeat; lastBeat = t;
    const period = 1000 / CFG.NET_HZ;
    if (sendAcc >= period - 2) { sendAcc = Math.min(sendAcc - period, period); sendState(); }
  }, 16);
  window.addEventListener('pagehide', () => { if (link && link.open && m.phase !== 'idle') send({ k: 'bye' }); });

  function interpolate() {
    if (!buf.length) return;
    const rt = now() - TUNE.INTERP_MS;
    while (buf.length > 2 && buf[1].t <= rt) buf.shift();
    const a = buf[0], b = buf[1];
    let s = a;
    if (b && rt > a.t) {
      const k = clamp((rt - a.t) / Math.max(1, b.t - a.t), 0, 1);
      let dy = b.yaw - a.yaw; dy = Math.atan2(Math.sin(dy), Math.cos(dy)); // the short way round
      foe.pos.set(a.x + (b.x - a.x) * k, a.y + (b.y - a.y) * k, a.z + (b.z - a.z) * k);
      foe.yaw = a.yaw + dy * k; foe.pitch = a.pitch + (b.pitch - a.pitch) * k;
      s = k < 0.5 ? a : b;
    } else { foe.pos.set(a.x, a.y, a.z); foe.yaw = a.yaw; foe.pitch = a.pitch; }
    const stale = rt - buf[buf.length - 1].t > TUNE.STALE_MS || !foe.alive;
    foe.moveX = stale ? 0 : s.vx; foe.moveZ = stale ? 0 : s.vz; foe.speed = Math.hypot(foe.moveX, foe.moveZ);
    foe.dashT = stale ? 0 : s.dash; foe.hand = s.hand;
    foe.grounded = !s.air; foe.vy = s.air ? s.vy : 0;
  }

  const m = {
    phase: 'idle', score: { me: 0, foe: 0 },
    get ladder() { return GUNS.length; }, peerGun: null,
    round: 0, mode: 'bot', botLevel: null, outcome: null, result: null, peerGone: false, typing: false,
    rematch: { mine: false, theirs: false, possible: false },
    get link() { return link; },

    start(opts = {}) {
      if (m.phase !== 'idle') m.stop(true);
      m.mode = opts.mode === 'net' && opts.link ? 'net' : 'bot';
      link = m.mode === 'net' ? opts.link : null; api = opts.api || null;
      room = typeof opts.room === 'string' && UUID_RE.test(opts.room) ? opts.room.toLowerCase() : null;
      role = m.mode === 'net' && opts.role === 'answer' ? 'answer' : 'offer';
      myPub = typeof opts.pub === 'string' ? opts.pub : ''; peerPub = '';
      me.name = cleanName(opts.name) || settings.name || 'You';
      if (m.mode === 'net') foe.name = cleanName(opts.peerName) || 'Opponent';
      else { // practice: set the bot's difficulty and say which it is on the scoreboard
        const level = game.setBotLevel ? game.setBotLevel(BOT_LEVELS.includes(opts.level) ? opts.level : settings.bot) : '';
        m.botLevel = level || null; foe.name = level ? 'Bot (' + level + ')' : 'Bot';
      }
      me.side = role === 'offer' ? 0 : 1; foe.side = 1 - me.side;
      me.authoritative = true; foe.authoritative = m.mode === 'bot'; foe.hand = 1;
      game.chars.me.setTint(CFG.TINTS[me.side]); game.chars.foe.setTint(CFG.TINTS[foe.side]);
      g = 0; reported = false; m.peerGone = false; m.typing = false;
      lastHeard = lastTick = now(); lastShotIn = 0;
      game.inMatch = true;
      if (game.lobby) game.lobby.hide();
      if (link) {
        link.onclose = () => peerLost('closed');
        send({ k: 'hi', name: me.name, pub: myPub });
      }
      newMatch();
      if (link) link.onmessage = onMessage; // after the first round is set up, so early messages land in it
      requestLock();
      if (game.lobby && game.lobby.poke) game.lobby.poke();
    },

    // Ends the match and returns to the lobby, telling the opponent first.
    stop(quiet) {
      if (link) { if (link.open) send({ k: 'bye' }); link.close(TUNE.BYE_FLUSH_MS); }
      link = null; stopBot();
      m.phase = 'idle'; m.result = null; m.outcome = null; m.typing = false; m.peerGone = false; emoteWho = null;
      m.rematch.mine = m.rematch.theirs = m.rematch.possible = false;
      me.emote = foe.emote = false; buf.length = 0;
      game.pistol.clear(); game.inMatch = false; releaseLock();
      if (!quiet && game.lobby) { game.lobby.show(); if (game.lobby.poke) game.lobby.poke(); }
    },
    leave() { m.stop(); },

    update() { tick(); if (m.mode === 'net' && m.phase !== 'idle') interpolate(); },
    canAct() { return m.phase === 'play' && me.alive && !m.typing; },
    spectating() { return (m.phase === 'end' || m.phase === 'over') && !me.alive && now() >= watchAt; },
    countdownLeft() { return m.phase === 'countdown' ? Math.max(0, (until - now()) / 1000) : 0; },
    protectLeft() { return m.phase === 'play' ? Math.max(0, (protectUntil - now()) / 1000) : 0; },

    localShot(shot) {
      if (!link || m.phase !== 'play' || !shot || !vec3(shot.o) || !vec3(shot.d)) return;
      send({ k: 'b', g, r: m.round, o: shot.o.map(r3), d: shot.d.map((v) => Math.round(v * 1e5) / 1e5), w: me.gun });
    },
    localFuse() { if (link && m.phase === 'play') send({ k: 'fz', g, r: m.round }); },

    playerHit(victim, info) {
      if (m.phase !== 'play' || now() < protectUntil) return;
      if (victim !== me && !(victim === foe && foe.authoritative)) return;
      if (!victim.alive) return;
      const dmg = info && Number.isFinite(info.damage) ? Math.max(1, Math.round(info.damage)) : 1;
      victim.hp = Math.max(0, victim.hp - dmg); victim.hitAt = game.time;
      game.emit('hit', { victim, info });
      game.sfx(victim === me ? 'hit' : 'hitmark');
      if (victim === me && link) send({ k: 'hit', g, r: m.round, h: me.hp });
      if (victim.hp <= 0) died(victim);
    },

    say(text) {
      const t = typeof text === 'string' ? text.trim().slice(0, TUNE.MAX_CHAT) : '';
      if (!t || m.phase === 'idle') return;
      send({ k: 'c', t }); game.emit('chat', { who: me, text: t });
    },

    askRematch() {
      if (m.phase !== 'over' || !m.rematch.possible) return;
      if (m.mode === 'bot') { newMatch(); requestLock(); return; }
      if (!m.rematch.mine) { m.rematch.mine = true; send({ k: 'again', g }); }
      maybeRematch();
    },
  };
  return m;
}
