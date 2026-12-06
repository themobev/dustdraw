// Heads-up display: names, the gun ladder (each player's rung and gun name, and a card when you are promoted),
// health, gun-ready ring, the spread ring (how far off the dot the next shot may go, for guns that are only true
// standing still), dash, hit marker, hurt flash, round banners, spectating line, in-match chat, the "click to
// play" / pause menu, the result screen and the "shot blocked" cross on the dot (pistol.blocked()).
// Contract: createHud(game) -> { update(dt) }. Listens to game events for anything momentary.
// Optional extras: openChat(), closeChat() (used by tests).
// The markup lives in index.html (#hud); the centre dot (#dot) is never moved, and is hidden only between rounds
// (while the round's winner is being shown) and on the result screen.
import { CFG } from './config.js';
import { settings, saveSettings } from './settings.js';
import { GUNS, gunOf } from './guns.js';

export const TUNE = {
  GO_WORD: 'Draw!',        // shown when the countdown ends
  GO_MS: 900,              // how long that word stays up
  HITMARK_MS: 170,
  HURT_MS: 140,            // red edge at full strength this long, then it fades (CSS)
  CHAT_LINE_MS: 7000,
  CHAT_LINES: 4,
  UI_MIN: 0.75, UI_MAX: 2, // limits of the on-screen scale (1 = designed size, at 1280 x 720)
  PROTECT_NOTE: 'hits count in a moment',  // shown under the go word while spawn protection lasts ('' for nothing)
  CUE_EVERY: 0.07,         // seconds between "would my shot be blocked" checks
  CUE_ON_SAMPLES: 2,       // checks in a row that must agree before the cue appears ...
  CUE_OFF_SAMPLES: 3,      // ... and before it goes away
  PROMO_MS: 2800,          // how long the "new gun" card stays up at the start of the round after a kill
  SPREAD_MIN_PX: 7,        // radius of the spread ring when the shot is true (it sits just outside the dot)
  // One line per trait on the "new gun" card (at most two are shown, in this order).
  TRAITS: [
    [(g) => g.delay > 0, 'Fires a beat after the trigger'],
    [(g) => !!g.spread, 'True only standing still: watch the ring'],
    [(g) => g.drop > 0, 'The bullet drops: aim high at range'],
    [(g) => g.range < 60, 'Short range'],
    [(g) => g.speed < 90, 'Slow bullet: lead a moving target'],
    [(g) => g.recoil[0] > 0.15, 'Kicks hard'],
    [(g) => g.cooldown > 1.2, 'Slow to ready'],
  ],
};
const traits = (g) => TUNE.TRAITS.filter(([test]) => test(g)).slice(0, 2).map(([, text]) => text).join(' · ');

export function createHud(game) {
  const $ = (id) => document.getElementById(id);
  const { me, foe, match } = game;
  const root = $('hud'), ring = $('ring'), ringFill = $('ring-fill'), hitmark = $('hitmark'), hurt = $('hurt');
  const banner = $('banner'), bMain = $('banner-main'), bSub = $('banner-sub'), watching = $('watching');
  const pause = $('pause'), result = $('result'), talkIn = $('talk-in'), talkLines = $('talk-lines'), blocked = $('blocked');
  const CIRC = 2 * Math.PI * 17;
  ringFill.style.strokeDasharray = CIRC.toFixed(2);

  // Scale of everything on screen (see style.css): 1 at 1280 x 720, following the smaller of width and height.
  const fit = () => { const s = Math.min(window.innerWidth / 1280, window.innerHeight / 720); document.documentElement.style.setProperty('--ui', Math.max(TUNE.UI_MIN, Math.min(TUNE.UI_MAX, s || 1)).toFixed(3)); };
  window.addEventListener('resize', fit); fit();

  // Only touch the page when a value actually changes. The functions that do the touching are made once, below
  // (`apply`), and nothing in update() builds a string or a function unless what it shows has changed: the HUD
  // runs every frame and must not leave garbage behind.
  const seen = {};
  const put = (key, value) => { if (seen[key] !== value) { seen[key] = value; apply[key](value); } };
  // Has any of these values changed since the last call with this name? (Up to 12 values; no arrays are made.)
  const memo = {}, NONE = {};
  function differs(name, a, b, c, d, e, f, g, h, i, j, k, l) {
    let m = memo[name]; if (!m) m = memo[name] = [NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE, NONE];
    if (m[0] === a && m[1] === b && m[2] === c && m[3] === d && m[4] === e && m[5] === f && m[6] === g && m[7] === h && m[8] === i && m[9] === j && m[10] === k && m[11] === l) return false;
    m[0] = a; m[1] = b; m[2] = c; m[3] = d; m[4] = e; m[5] = f; m[6] = g; m[7] = h; m[8] = i; m[9] = j; m[10] = k; m[11] = l;
    return true;
  }
  const hex = (n) => '#' + (n >>> 0).toString(16).padStart(6, '0').slice(-6);
  const pips = (el, n) => { el.textContent = ''; for (let i = 0; i < n; i++) el.append(document.createElement('i')); };
  const light = (el, n, fromEnd) => { const c = el.children; for (let i = 0; i < c.length; i++) c[i].classList.toggle('on', fromEnd ? i >= c.length - n : i < n); };

  // ---- momentary things ----
  let goAt = -1e9, hitT = 0, hurtT = 0, promoT = 0;
  const promo = $('promo');
  game.on('promote', ({ who, to }) => { // my new gun, announced as the next round counts down
    if (who !== me) return;
    const g = GUNS[to]; if (!g) return;
    $('promo-name').textContent = g.name; $('promo-rung').textContent = 'Gun ' + (to + 1) + ' of ' + GUNS.length;
    $('promo-sub').textContent = traits(g);
    promo.classList.remove('on'); void promo.offsetWidth; promo.classList.add('on');   // restart the animation
    clearTimeout(promoT); promoT = setTimeout(() => promo.classList.remove('on'), TUNE.PROMO_MS);
    game.sfx('promote');
  });
  game.on('roundStart', () => { goAt = performance.now(); });
  game.on('hit', ({ victim }) => {
    if (victim === foe) {
      hitmark.className = 'on' + (foe.hp <= 0 ? ' kill' : ''); clearTimeout(hitT);
      hitT = setTimeout(() => { hitmark.className = 'fade' + (foe.hp <= 0 ? ' kill' : ''); }, TUNE.HITMARK_MS);
    } else if (victim === me) {
      hurt.className = 'on'; clearTimeout(hurtT);
      hurtT = setTimeout(() => { hurt.className = 'fade'; }, TUNE.HURT_MS);
    }
  });
  game.on('chat', ({ who, text }) => {
    const d = document.createElement('div'), b = document.createElement('b');
    b.textContent = (who === me ? 'You' : who.name || 'Opponent') + ': ';
    d.append(b, document.createTextNode(text)); talkLines.append(d);
    while (talkLines.children.length > TUNE.CHAT_LINES) talkLines.firstChild.remove();
    setTimeout(() => d.remove(), TUNE.CHAT_LINE_MS);
  });

  // ---- in-match chat: Enter opens, Enter sends, Esc cancels ----
  const running = () => game.inMatch && (match.phase === 'countdown' || match.phase === 'play' || match.phase === 'end');
  function openChat() { if (!running() || match.typing) return; match.typing = true; talkIn.value = ''; talkIn.classList.remove('hidden'); talkIn.focus(); }
  function closeChat() { if (!match.typing && talkIn.classList.contains('hidden')) return; match.typing = false; talkIn.classList.add('hidden'); talkIn.blur(); }
  document.addEventListener('keydown', (e) => {
    if ((e.code !== 'Enter' && e.code !== 'NumpadEnter') || !running()) return;
    const t = e.target && e.target.tagName;
    if (t === 'INPUT' || t === 'BUTTON' || t === 'TEXTAREA') return;
    e.preventDefault(); openChat();
  });
  talkIn.addEventListener('keydown', (e) => {
    e.stopPropagation(); // typing must not reach the movement keys
    if (e.code === 'Enter' || e.code === 'NumpadEnter') { match.say(talkIn.value); closeChat(); }
    else if (e.code === 'Escape') closeChat();
  });
  talkIn.addEventListener('blur', closeChat);
  // Esc with the pointer captured releases the pointer without the page seeing the key: treat it as cancel.
  document.addEventListener('pointerlockchange', () => { if (!document.pointerLockElement) closeChat(); });

  // ---- menu shown whenever a match is running and the pointer is free ----
  const ctrl = game.controller, audio = game.audio;
  const baseSens = typeof ctrl.sensitivity === 'number' && isFinite(ctrl.sensitivity) ? ctrl.sensitivity : null;
  const hasVol = typeof audio.setVolume === 'function', hasMute = typeof audio.setMuted === 'function';
  const applySens = () => { if (baseSens !== null) ctrl.sensitivity = baseSens * settings.sens; $('sens-val').textContent = settings.sens.toFixed(2) + '×'; };
  const applyVol = () => { if (hasVol) audio.setVolume(settings.vol); if (hasMute) audio.setMuted(settings.muted); $('vol-val').textContent = Math.round(settings.vol * 100) + '%'; };
  $('sens-row').classList.toggle('hidden', baseSens === null);
  $('vol-row').classList.toggle('hidden', !hasVol);
  $('mute-row').classList.toggle('hidden', !hasMute);
  $('sens').value = settings.sens; $('vol').value = settings.vol; $('mute').checked = settings.muted;
  applySens(); applyVol();
  $('sens').addEventListener('input', () => { settings.sens = +$('sens').value || 1; applySens(); saveSettings(); });
  $('vol').addEventListener('input', () => { settings.vol = Math.max(0, Math.min(1, +$('vol').value)); applyVol(); saveSettings(); });
  $('mute').addEventListener('change', () => { settings.muted = $('mute').checked; applyVol(); saveSettings(); });
  const lock = () => { if (ctrl.lock) ctrl.lock(); };
  pause.addEventListener('click', (e) => { if (e.target === pause) { audio.unlock(); lock(); } }); // click outside the card
  $('pause-resume').addEventListener('click', () => { audio.unlock(); game.sfx('click'); lock(); });
  $('pause-leave').addEventListener('click', () => { game.sfx('click'); match.leave(); });
  $('res-again').addEventListener('click', () => { game.sfx('click'); match.askRematch(); });
  $('res-lobby').addEventListener('click', () => { game.sfx('click'); match.leave(); });

  let hadMouse = false;                                   // has the mouse been captured since this match began
  let cueOn = false, cueLast = false, cueRun = 0, cueT = 0;
  let bannerMain = '', bannerSub = '', watchText = '';
  const sbMe = $('sb-me'), sbFoe = $('sb-foe'), pipsMe = $('pips-me'), pipsFoe = $('pips-foe'), sbRound = $('sb-round'), hp = $('hp');
  const gunMe = $('gun-me'), gunFoe = $('gun-foe'), gunName = $('gun-name'), gunRung = $('gun-rung'), spreadEl = $('spread');
  const mark = (el, i) => { const c = el.children; for (let k = 0; k < c.length; k++) c[k].classList.toggle('cur', k === i); };
  const dashFill = $('dash-fill'), pauseTitle = $('pause-title'), pauseSub = $('pause-sub'), pauseResume = $('pause-resume');
  const apply = {
    title: (v) => { document.title = v; },
    on: (v) => {
      root.classList.toggle('hidden', !v); document.body.classList.toggle('playing', v);
      if (!v) { clearTimeout(promoT); promo.classList.remove('on'); }
      if (!v) { document.body.classList.remove('noaim'); seen.noaim = false; closeChat(); talkLines.textContent = ''; }
      hadMouse = false;
      // whatever had the keyboard in the lobby (the name box, the chat box, a button) gives it up: keys now play the game
      const a = document.activeElement; if (v && a && a !== document.body && a.blur) a.blur();
    },
    nm: (v) => { sbMe.textContent = v; },
    nf: (v) => { sbFoe.textContent = v; },
    W: (v) => { pips(pipsMe, v); pips(pipsFoe, v); seen.sm = seen.sf = -1; },
    tint: () => { pipsMe.style.setProperty('--tint', hex(CFG.TINTS[me.side])); pipsFoe.style.setProperty('--tint', hex(CFG.TINTS[foe.side])); },
    // the pips are the rungs of the ladder: filled = guns already used for a kill, ringed = the gun in hand
    // (mine run right to left, so both ladders climb towards the middle of the bar)
    sm: (v) => { light(pipsMe, v, true); mark(pipsMe, pipsMe.children.length - 1 - v); },
    sf: (v) => { light(pipsFoe, v, false); mark(pipsFoe, v); },
    gm: (v) => { const g = GUNS[v]; gunMe.textContent = g.name; gunName.textContent = g.name; gunRung.textContent = (v + 1) + '/' + GUNS.length; },
    gf: (v) => { gunFoe.textContent = GUNS[v].name; },
    // spread ring: -1 hidden (a gun that is always true), otherwise its radius in pixels
    spr: (v) => {
      spreadEl.classList.toggle('on', v >= 0); if (v < 0) return;
      spreadEl.style.width = spreadEl.style.height = (2 * v) + 'px'; spreadEl.classList.toggle('true', v <= TUNE.SPREAD_MIN_PX);
    },
    rd: (v) => { sbRound.textContent = 'Round ' + v; },
    H: (v) => { pips(hp, v); seen.hp = -1; },
    hp: (v) => light(hp, v, false),
    dash: (v) => { dashFill.style.transform = 'scaleX(' + (v / 50) + ')'; dashFill.parentNode.classList.toggle('ready', v >= 50); },
    ring: (v) => { ringFill.style.strokeDashoffset = (CIRC * (1 - v / 60)).toFixed(2); ring.classList.toggle('ready', v >= 60); },
    ringoff: (v) => ring.classList.toggle('off', v),
    noaim: (v) => document.body.classList.toggle('noaim', v),
    tick: (v) => { if (v) game.sfx('tick'); },                // one knock per second counted
    bm: (v) => { if (v) bMain.textContent = v; banner.classList.toggle('on', !!v); },
    bs: (v) => { bSub.textContent = v || ''; },
    watch: (v) => { watching.textContent = v; watching.classList.toggle('hidden', !v); },
    pause: (v) => pause.classList.toggle('hidden', !v),
    ptitle: (v) => {
      pauseTitle.textContent = v === 'x' ? 'Mouse capture unavailable' : v === 'r' ? 'Paused' : 'Click to play';
      pauseSub.textContent = v === 'x' ? 'This browser cannot capture the mouse (pointer lock), which Dustdraw needs for looking around. Try a desktop version of Chrome, Firefox, Edge or Safari.'
        : v === 'r' ? 'Click to carry on. The duel keeps running while this is open.' : 'Click to take the reins: the game needs your mouse. The duel is already under way.';
      pauseResume.textContent = v === 'r' ? 'Resume' : 'Play';
      pauseResume.classList.toggle('hidden', v === 'x');
    },
    cue: (v) => blocked.classList.toggle('on', v),
    over: (v) => result.classList.toggle('hidden', !v),
  };

  function update(dt = 0.016) {
    const on = game.inMatch;
    // a duel found while the player was looking at another tab: say so where they can see it, in the tab's title
    put('title', on && document.hidden && match.mode === 'net' ? '\u25CF Your duel has started \u2013 Dustdraw' : 'Dustdraw');
    put('on', on);
    if (!on) return;
    const phase = match.phase;

    // names, round, score
    put('nm', me.name); put('nf', foe.name);
    put('W', GUNS.length);
    put('tint', me.side);
    put('sm', match.score.me); put('sf', match.score.foe);
    put('rd', match.round);
    const gun = gunOf(me);
    put('gm', GUNS.indexOf(gun)); put('gf', GUNS.indexOf(gunOf(foe)));

    // health and dash
    put('H', CFG.HITS_TO_KILL);
    put('hp', me.alive ? me.hp : 0);
    put('dash', Math.round(Math.max(0, Math.min(1, 1 - me.dashCd / CFG.DASH_COOLDOWN)) * 50));

    // pistol-ready ring around the fixed dot: fills as the gun readies, turns brass when ready
    put('ring', Math.round(Math.max(0, Math.min(1, 1 - (me.nextFireAt - game.time) / gun.cooldown)) * 60));
    // the spread ring: the circle the shot will land inside, at the scale of the view
    let spr = -1;
    if (gun.spread && phase === 'play' && me.alive) {
      const px = Math.tan(Math.min(1.2, me.spread || 0)) / Math.tan(game.camera.fov * Math.PI / 360) * window.innerHeight / 2;
      spr = Math.max(TUNE.SPREAD_MIN_PX, Math.round(px));
    }
    put('spr', spr);
    put('ringoff', !(phase === 'play' && me.alive));
    // no dot or ring over the emote / spectate view: there is nothing to aim at until the next round
    put('noaim', phase === 'end' || phase === 'over');

    // banners (the words are rebuilt only when what they say changes)
    let secs = 0;
    if (phase === 'countdown') {
      secs = Math.max(1, Math.ceil(match.countdownLeft()));
      if (differs('banner', 1, match.round, secs)) { bannerMain = 'Round ' + match.round; bannerSub = String(secs); }
    } else if (phase === 'play' && performance.now() - goAt < TUNE.GO_MS) {
      const prot = match.protectLeft() > 0;
      if (differs('banner', 2, prot)) { bannerMain = TUNE.GO_WORD; bannerSub = prot ? TUNE.PROTECT_NOTE : ''; }
    } else if (phase === 'end' && match.outcome) {
      if (differs('banner', 3, match.outcome, match.score.me, match.score.foe, foe.name)) {
        bannerMain = match.outcome === 'me' ? 'Round to you' : match.outcome === 'foe' ? 'Round to ' + foe.name : 'Both down';
        // what the kill earned: the winner's next gun (unless that was the last one: then the match is over)
        const sc = match.outcome === 'me' ? match.score.me : match.score.foe, next = GUNS[sc];
        bannerSub = match.outcome === 'draw' ? 'Nobody moves up. Play it again.'
          : !next ? 'The last gun did it'
          : match.outcome === 'me' ? 'Next gun: ' + next.name + ' (' + (sc + 1) + ' of ' + GUNS.length + ')'
          : foe.name + ' moves up to the ' + next.name;
      }
    } else if (differs('banner', 0)) bannerMain = bannerSub = '';
    put('tick', secs);
    put('bm', bannerMain);
    if (bannerMain) put('bs', bannerSub);
    const watch = phase === 'end' && match.spectating() && foe.alive;
    if (differs('watch', watch, foe.name)) watchText = watch ? 'Watching ' + foe.name : '';
    put('watch', watchText);

    // menu and result screen
    const locked = !!ctrl.input.locked;
    if (locked) hadMouse = true;
    put('pause', running() && !locked && !match.typing);
    put('ptitle', ctrl.canLock === false ? 'x' : hadMouse ? 'r' : 'p');

    // "shot blocked" cue: sampled a few times a second, and it takes two samples in a row to switch on and three
    // to switch off, so it cannot flicker while the aim sweeps along an edge.
    const cueOk = phase === 'play' && me.alive && typeof game.pistol.blocked === 'function';
    if (!cueOk) { cueOn = false; cueRun = 0; cueT = 0; }
    else if ((cueT -= dt) <= 0) {
      cueT = TUNE.CUE_EVERY;
      const b = game.pistol.blocked(me, ctrl.aim || ctrl.aimRay());
      cueRun = b === cueLast ? cueRun + 1 : 1; cueLast = b;
      if (b && cueRun >= TUNE.CUE_ON_SAMPLES) cueOn = true; else if (!b && cueRun >= TUNE.CUE_OFF_SAMPLES) cueOn = false;
    }
    put('cue', cueOn);
    put('over', phase === 'over');
    if (phase === 'over' && match.result) {
      const r = match.result, rm = match.rematch, bot = match.mode === 'bot';
      if (differs('res', r.won, r.forfeit, r.why, match.peerGone, rm.mine, rm.theirs, rm.possible, bot, match.score.me, match.score.foe, foe.name)) {
        const subText = r.forfeit ? foe.name + (r.why === 'left' ? ' left the match, so the win is yours.' : ' dropped out of the match, so the win is yours.')
          : r.won ? 'You climbed the whole ladder and outdrew ' + foe.name + ' with the ' + GUNS[GUNS.length - 1].name + '.'
          : foe.name + ' outdrew you with the last gun on the ladder.';
        const note = bot ? '' : match.peerGone ? (r.forfeit ? '' : foe.name + ' has left.')
          : rm.mine ? 'Waiting for ' + foe.name + ' to agree\u2026' : rm.theirs ? foe.name + ' wants a rematch.' : '';
        result.classList.toggle('won', r.won); result.classList.toggle('lost', !r.won);
        $('res-title').textContent = r.won ? 'Victory' : 'Defeat';
        $('res-score').textContent = match.score.me + ' : ' + match.score.foe;
        $('res-sub').textContent = subText; $('res-note').textContent = note;
        $('res-again').textContent = bot ? 'Play again' : 'Rematch';
        $('res-again').disabled = !rm.possible || rm.mine;
      }
    } else if (memo.res) memo.res[0] = NONE;
  }

  return { update, openChat, closeChat };
}
