// The practice bot playing whole rounds against scripted players, in simulated time.
// The page's own frame loop is held and its clock replaced, so `__duel.step(dt)` is the only thing that advances
// the game: thousands of frames run in a few seconds and the round timers (which use performance.now) follow.
// Usage: node tools/tests/botplay.mjs [port] [--rounds N] [--level easy|normal|hard] [--json file]
//        ... --bench 20       difficulty tuning: only the scripted players who shoot back, 20 rounds each, once per
//                             bot level and per gun (both sides held on that gun), then whole matches up the ladder.
//                             Options: --levels easy,normal,hard  --guns 0,1,2,3,4,5  --matches 6  --react  --sigma
//        ... --trace open     prints what the bot did each second against one scripted player ("open+" = shooting back)
import { writeFileSync } from 'node:fs';
import { setup, check, note } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; };
const port = +(args[0] && !args[0].startsWith('--') ? args[0] : 8821);
const ROUNDS = +opt('rounds', 6), LEVEL = opt('level', 'normal'), JSON_OUT = opt('json', null), TRACE = opt('trace', null);

const env = await setup(port);
const page = await env.player('', {
  noPump: true,
  route: (p) => p.addInitScript(() => { // lets the test hold the game's requestAnimationFrame loop
    const raf = window.requestAnimationFrame.bind(window);
    window.__raf = { off: false, held: null, resume() { this.off = false; if (this.held) { const cb = this.held; this.held = null; raf(cb); } } };
    window.requestAnimationFrame = (cb) => { if (window.__raf.off) { window.__raf.held = cb; return 0; } return raf(cb); };
  }),
});

// ---- everything below runs in the page ----
await page.evaluate(async () => {
  const phys = await import('/js/physics.js'), GUNS = (await import('/js/guns.js')).GUNS;
  window.__guns = GUNS.map((q) => ({ name: q.name, spread: !!q.spread, delay: q.delay }));
  const g = __duel.game, CFG = __duel.CFG, T = g.THREE, me = g.me, foe = g.foe, pts = g.world.nav.points;
  g.renderer.shadowMap.enabled = false;
  window.__raf.off = true;
  let simMs = performance.now(); performance.now = () => simMs;
  const tick = (dt) => { simMs += dt * 1000; __duel.step(dt); };
  const V = (x, y, z) => new T.Vector3(x, y, z);
  const los = (a, b) => { const d = b.clone().sub(a), len = d.length(); return !phys.raycast(g.world.colliders, a, d.multiplyScalar(1 / len), len); };
  const tri = (t, period) => { const p = ((t / period) % 1 + 1) % 1; return p < 0.5 ? p * 4 - 1 : 3 - p * 4; }; // -1..1 triangle wave
  const N = pts.length / 2;

  // Scripted players. Each returns where the player should be at time t (seconds into the round), or moves them.
  const LOOP = [8, 15, N + 25, N + 17, N + 14, 24, 12, 7].map((i) => pts[i].pos);
  const SCRIPTS = {
    open: () => me.pos.set(0, 0, 12.5),                       // standing still in the open, at the spawn
    window: () => me.pos.set(3, 0, 17.05),                    // standing square in their own window
    strafe: (t) => me.pos.set(3 * tri(t, 12 / CFG.WALK_SPEED), 0, 9), // side to side across the street at walking speed
    bales: () => me.pos.set(0, 0, 1.5),                       // hiding behind the centre wall of bales
    bothouse: () => me.pos.set(1.5, 0, -19.5),                // standing inside the bot's house
    yard: () => me.pos.set(7, 0, 19.5),                       // tucked away in the yard beside their own house
    hop: (t) => {                                             // side to side, jumping every 1.3 s
      const G = CFG.GRAVITY, v0 = Math.sqrt(2 * G * CFG.JUMP_HEIGHT), ph = t % 1.3, air = ph < 2 * v0 / G;
      me.pos.set(3 * tri(t, 12 / CFG.WALK_SPEED), air ? Math.max(0, v0 * ph - 0.5 * G * ph * ph) : 0, 9); me.grounded = !air; me.vy = air ? v0 - G * ph : 0;
    },
    airdash: (t) => {                                         // crosses 6 m with a jump and a dash in the air, stands 1.5 s, crosses back
      const G = CFG.GRAVITY, v0 = Math.sqrt(2 * G * CFG.JUMP_HEIGHT), P = 2.4, ph = t % P, dir = Math.floor(t / P) % 2 ? -1 : 1, air = ph < 2 * v0 / G;
      const rel = CFG.WALK_SPEED * Math.min(ph, 0.15) + CFG.DASH_SPEED * Math.min(CFG.DASH_TIME, Math.max(0, ph - 0.15)) + CFG.WALK_SPEED * Math.max(0, ph - 0.15 - CFG.DASH_TIME);
      me.pos.set(dir * (-3 + Math.min(6, rel)), air ? Math.max(0, v0 * ph - 0.5 * G * ph * ph) : 0, 9); me.grounded = !air; me.vy = air ? v0 - G * ph : 0;
    },
    loop: (t, dt, st) => {                                    // walking a circuit of the street
      if (st.i === undefined) { st.i = 0; me.pos.copy(LOOP[0]); }
      const to = LOOP[st.i], dx = to.x - me.pos.x, dz = to.z - me.pos.z, d = Math.hypot(dx, dz), s = CFG.WALK_SPEED * dt;
      if (d < 0.2) { st.i = (st.i + 1) % LOOP.length; return; }
      phys.moveCylinder(g.world.colliders, me.pos, dx / d * Math.min(s, d), dz / d * Math.min(s, d));
    },
  };

  let shots = [], cur = null;
  g.on('shot', ({ who, shot }) => {
    if (who !== foe || !cur) return;
    const dbg = g.bot ? g.bot.debug() : null, eye = dbg ? V(...dbg.eye) : foe.pos.clone().setY(CFG.EYE_HEIGHT);
    const o = V(...shot.o), d = V(...shot.d), dist = o.distanceTo(V(me.pos.x, me.pos.y + 1.15, me.pos.z));
    const w = phys.raycast(g.world.colliders, o, d, 200), tp = phys.rayHitsPlayer(o, d, 200, me);
    const rec = {
      script: cur.script, phase: g.match.phase, alive: foe.alive, dist,
      sight: los(eye, V(me.pos.x, me.pos.y + 1.15, me.pos.z)) || los(eye, V(me.pos.x, me.pos.y + 1.6, me.pos.z)),
      believedOff: dbg ? Math.hypot(dbg.belief[0] - me.pos.x, dbg.belief[1] - me.pos.z) : 0,
      short: !!w && w.t < dist - 2.5 && !(tp !== null && tp < w.t), // stopped by the map well before reaching the player
      onTarget: tp !== null && (!w || tp < w.t), hit: false, botSpeed: foe.speed, t: g.time,
      gun: foe.gun, botSpread: foe.spread, botAir: !foe.grounded, targetAir: me.grounded === false,
    };
    shots.push(rec); cur.lastShot = rec;
  });
  g.on('hit', ({ victim }) => {
    if (!cur) return;
    if (victim === me) { if (cur.lastShot && g.time - cur.lastShot.t < 1.5) cur.lastShot.hit = true; if (cur.immortal) me.hp = CFG.HITS_TO_KILL + 1; }
    else cur.botHit++;
  });
  let dashes = 0; g.on('dash', ({ who }) => { if (who === foe) { dashes++; if (!foe.grounded) airDashes++; } });
  let jumps = 0, airDashes = 0; g.on('jump', ({ who }) => { if (who === foe) jumps++; });
  // a run that holds both sides on one gun (the bench): the ladder is overridden as each round is set up
  g.on('countdown', () => { if (cur && cur.gun !== undefined) me.gun = foe.gun = cur.gun; });

  // Plays `rounds` rounds of a practice match. opts: { script, rounds, level, shooter: {react, sigma} | null,
  //   immortal, maxRound (s) }. Returns everything measured.
  window.__play = (opts) => {
    const dt = opts.dt || 1 / 60, R = { script: opts.script, rounds: [], errors: [], overlap: 0, outOfBounds: 0, nan: 0, kinds: {}, states: {}, subs: {}, plans: {},
      trace: [], matches: [], why: {}, sighted: 0, lineRun: 0, worstLine: 0, worstHoldWindow: 99, worstWindow: 99, worstWindowAt: null, worstBlind: 0, maxTurn: 0, maxReversals: 0, steps: 0, playSteps: 0, score: null, result: null };
    Object.assign(CFG, { COUNTDOWN_SECONDS: 0.5, END_SECONDS: 0.3, SPAWN_PROTECT: 0.3 });
    if (g.match.phase !== 'idle') g.match.stop(true);
    g.match.start({ mode: 'bot' });
    if (!g.bot) { R.errors.push('game.bot was not set'); return R; }
    g.bot.setLevel(opts.level || 'normal');
    cur = { script: opts.script, immortal: !!opts.immortal, botHit: 0, lastShot: null, gun: opts.gun };
    if (opts.gun !== undefined) me.gun = foe.gun = opts.gun;
    let sT = 0, stillT = 9, maxBotY = 0, thinAir = 0;
    const b = g.world.bounds, fields = ['yaw', 'pitch', 'speed', 'moveX', 'moveZ', 'dashT', 'dashCd'];
    const script = SCRIPTS[opts.script];
    let round = 0, st = {}, tRound = 0, hist = [], histT = 0, hLos = 0, hNext = 0, prevYaw = foe.yaw, turnWin = [], revWin = [], pvx = 0, pvz = 0, blindSpot = null, blindT = 0;
    const startShots = shots.length, startDashes = dashes, startJumps = jumps, startAirDashes = airDashes;
    const closeRound = (how) => {
      const m = g.match;
      R.rounds.push({ round, seconds: +tRound.toFixed(2), winner: how || m.outcome, botHit: cur.botHit });
      cur.botHit = 0;
    };
    try {
      for (let guard = 0; guard < 2000000 && R.rounds.length < opts.rounds; guard++) {
        const m = g.match;
        if (m.phase === 'over') { if (opts.oneMatch) break; R.matches.push({ ...m.score }); m.askRematch(); }
        if (m.round !== round) { round = m.round; st = {}; tRound = 0; sT = 0; stillT = 9; hist = []; histT = 0; hLos = 0; hNext = 0; turnWin = []; revWin = []; blindSpot = null; blindT = 0; }
        const phase0 = m.phase;
        const myGun = GUNS[me.gun];
        if (phase0 === 'countdown' || phase0 === 'play') {
          // With a gun that is only true standing still, a person who means to shoot stops first (and stays put
          // while a delayed shot is on its way): the script is held while this one has a target and a gun nearly ready.
          const planted = !!opts.shooter && phase0 === 'play' && ((!!myGun.spread && hLos > 0 && g.time >= hNext - 0.4) || g.pistol.fusing(me));
          const x0 = me.pos.x, z0 = me.pos.z;
          if (!planted && (phase0 === 'play' || opts.script !== 'loop')) { script(sT, dt, st); if (phase0 === 'play') sT += dt; }
          stillT = Math.hypot(me.pos.x - x0, me.pos.z - z0) > 1e-4 || me.grounded === false ? 0 : stillT + dt;
          me.yaw = Math.atan2(-(foe.pos.x - me.pos.x), -(foe.pos.z - me.pos.z)); me.pitch = 0;
        }
        // a crude model of a person shooting back: needs a clear line for `react` seconds, then fires with angular error
        if (opts.shooter && phase0 === 'play' && me.alive && foe.alive) {
          const eye = V(me.pos.x, me.pos.y + CFG.EYE_HEIGHT, me.pos.z), fy = foe.pos.y;
          const dx = foe.pos.x - me.pos.x, dz = foe.pos.z - me.pos.z, dd = Math.hypot(dx, dz) || 1, px = -dz / dd * 0.3, pz = dx / dd * 0.3;
          // whatever part of the bot shows: chest, either shoulder, head
          const aimAt = [V(foe.pos.x, fy + 1.15, foe.pos.z), V(foe.pos.x + px, fy + 1.25, foe.pos.z + pz), V(foe.pos.x - px, fy + 1.25, foe.pos.z - pz), V(foe.pos.x, fy + 1.62, foe.pos.z)].find((p) => los(eye, p));
          if (aimAt) hLos += dt; else hLos = 0;
          const reach = aimAt ? eye.distanceTo(aimAt) : 0, settled = !myGun.spread || stillT >= myGun.spread.settle + 0.1;
          if (aimAt && hLos >= opts.shooter.react && g.time >= hNext && g.time >= foe.protectedUntil && reach < myGun.range - 2 && settled && !g.pistol.fusing(me)) {
            aimAt.y += 0.5 * myGun.drop * (reach / myGun.speed) ** 2;   // holds over for the drop
            const dir = aimAt.sub(eye).normalize(), s = opts.shooter.sigma * (1 + Math.min(1.5, foe.speed / CFG.WALK_SPEED) + (foe.grounded ? 0 : 0.8));
            const yaw = Math.atan2(-dir.x, -dir.z) + (Math.random() + Math.random() + Math.random() - 1.5) * 2 * s, pitch = Math.asin(dir.y) + (Math.random() - 0.5) * s;
            dir.set(-Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
            const ready = me.nextFireAt;
            g.pistol.fire(me, { origin: eye, dir });   // (main.js announces the shot when it leaves, at once or after the gun's delay)
            if (me.nextFireAt !== ready) hNext = me.nextFireAt + 0.1 + Math.random() * 0.3;
          }
        }
        tick(dt); R.steps++;
        if (m.phase === 'play' && foe.alive) {
          R.playSteps++; tRound += dt;
          if (phys.cylinderOverlaps(g.world.colliders, foe.pos, CFG.PLAYER_RADIUS, CFG.PLAYER_HEIGHT, 0.01)) R.overlap++;
          if (foe.pos.x < b.minX || foe.pos.x > b.maxX || foe.pos.z < b.minZ || foe.pos.z > b.maxZ || foe.pos.y < -1e-6 || foe.pos.y > 2.6) R.outOfBounds++;
          // "standing" on thin air (for more than the one frame in which it steps off an edge)
          if (foe.grounded && foe.pos.y > 0 && phys.groundBelow(g.world.colliders, foe.pos) !== foe.pos.y) { if (++thinAir >= 3) R.outOfBounds++; } else thinAir = 0;
          maxBotY = Math.max(maxBotY, foe.pos.y);
          if (!isFinite(foe.pos.x + foe.pos.y + foe.pos.z) || fields.some((f) => !isFinite(foe[f]))) R.nan++;
          const dbg = g.bot.debug();
          R.states[dbg.state] = (R.states[dbg.state] || 0) + 1; R.plans[dbg.plan] = (R.plans[dbg.plan] || 0) + 1;
          if (dbg.sub) R.subs[dbg.sub] = (R.subs[dbg.sub] || 0) + 1;
          // while it sees the player: what, if anything, keeps it from firing ('line' = its own shot would hit the map)
          if (dbg.seen) { R.sighted++; const w = dbg.holdingFire || 'firing'; R.why[w] = (R.why[w] || 0) + 1; }
          if (dbg.seen && dbg.holdingFire === 'line') { R.lineRun += dt; R.worstLine = Math.max(R.worstLine, R.lineRun); } else R.lineRun = 0;
          for (const p of pts) if (Math.hypot(p.pos.x - foe.pos.x, p.pos.z - foe.pos.z) < 0.8) R.kinds[p.kind] = (R.kinds[p.kind] || 0) + 1;
          if (opts.trace && Math.floor(tRound) !== Math.floor(tRound - dt)) R.trace.push(`r${round} ${tRound.toFixed(0).padStart(2)}s ${dbg.state}${dbg.sub ? '/' + dbg.sub : ''} plan ${dbg.plan} stage ${dbg.stage} post ${dbg.post}${dbg.postKind ? ':' + dbg.postKind : ''} at ${foe.pos.x.toFixed(1)},${foe.pos.z.toFixed(1)} hp ${foe.hp} ${dbg.seen ? 'SEES(' + dbg.holdingFire + ' ' + dbg.aimOff.toFixed(3) + '/' + dbg.sigma.toFixed(3) + ')' : 'blind'} belief ${dbg.belief.map((v) => v.toFixed(1))}${dbg.beliefValid ? '' : ' (dropped)'} pair ${dbg.pair}${dbg.watching ? ' watching ' + dbg.watching.map((v) => v.toFixed(0)) : ''} me ${me.pos.x.toFixed(1)},${me.pos.z.toFixed(1)} hp ${me.hp}`);
          // movement over 6 s windows
          histT += dt;
          if (histT >= 0.25) {
            histT = 0; hist.push([foe.pos.x, foe.pos.z, dbg.state === 'hold']); if (hist.length > 24) hist.shift();
            if (hist.length === 24) {
              let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9, held = false; for (const [x, z, h] of hist) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); held = held || h; }
              const span = Math.hypot(x1 - x0, z1 - z0);
              if (held) R.worstHoldWindow = Math.min(R.worstHoldWindow, span); // a peek cycle: judged by `worstBlind` below instead
              else if (span < R.worstWindow) { R.worstWindow = span; R.worstWindowAt = { script: opts.script, round, t: +tRound.toFixed(1), state: dbg.state, pos: [+foe.pos.x.toFixed(2), +foe.pos.z.toFixed(2)], seen: dbg.seen }; }
            }
          }
          // longest time within 0.15 m of one spot while not seeing the player
          if (dbg.seen || !blindSpot || Math.hypot(foe.pos.x - blindSpot[0], foe.pos.z - blindSpot[1]) > 0.15) { blindSpot = [foe.pos.x, foe.pos.z]; blindT = 0; }
          else { blindT += dt; R.worstBlind = Math.max(R.worstBlind, blindT); }
          // spinning: total turning in any 2 s; jitter: velocity reversals in any 2 s
          turnWin.push(Math.abs(foe.yaw - prevYaw)); if (turnWin.length > 2 / dt) turnWin.shift();
          R.maxTurn = Math.max(R.maxTurn, turnWin.reduce((a, c) => a + c, 0));
          revWin.push(foe.moveX * pvx + foe.moveZ * pvz < -1 ? 1 : 0); if (revWin.length > 2 / dt) revWin.shift();
          R.maxReversals = Math.max(R.maxReversals, revWin.reduce((a, c) => a + c, 0));
          if (tRound > (opts.maxRound || 75)) { // nobody won in time: end the round in the player's favour and say so
            g.match.playerHit(foe, {}); g.match.playerHit(foe, {}); closeRound('timeout'); round = -1;
          }
        }
        prevYaw = foe.yaw; pvx = foe.moveX; pvz = foe.moveZ;
        if (round > 0 && phase0 === 'play' && m.phase === 'end') closeRound();
      }
    } catch (e) { R.errors.push(String(e && e.stack || e)); }
    R.score = { ...g.match.score }; R.phase = g.match.phase; R.result = g.match.result;
    R.shots = shots.slice(startShots); R.dashes = dashes - startDashes; R.jumps = jumps - startJumps; R.airDashes = airDashes - startAirDashes; R.maxBotY = maxBotY;
    R.guns = [me.gun, foe.gun];
    cur = null;
    return R;
  };
});

const play = (o) => page.evaluate((opts) => window.__play(opts), Object.assign({ rounds: ROUNDS, level: LEVEL }, o));
const pct = (a, b) => (b ? Math.round(100 * a / b) + '%' : 'n/a');
const mean = (xs) => (xs.length ? xs.reduce((a, c) => a + c, 0) / xs.length : 0);

if (opt('bench', null)) { // only the players who shoot back, many rounds, for tuning the difficulty: per level and per gun
  const n = +opt('bench', 20), shooter = { react: +opt('react', 0.35), sigma: +opt('sigma', 0.012) };
  const names = await page.evaluate(() => window.__guns.map((q) => q.name));
  const levels = opt('levels', 'easy,normal,hard').split(','), gunList = opt('guns', names.map((_, i) => i).join(',')).split(',').map(Number);
  const table = {};
  for (const level of levels) {
    table[level] = {};
    for (const gun of gunList) {
      let w = 0, all = 0, to = 0, secs = [], sh = 0, hit = 0, errs = [];
      for (const s of ['open', 'window', 'strafe', 'loop']) {
        const r = await play({ script: s, rounds: n, level, gun, shooter });
        w += r.rounds.filter((x) => x.winner === 'foe').length; to += r.rounds.filter((x) => x.winner === 'timeout').length; all += r.rounds.length;
        secs.push(...r.rounds.map((x) => x.seconds)); sh += r.shots.length; hit += r.shots.filter((x) => x.hit).length; errs.push(...r.errors);
      }
      table[level][gun] = { won: w, of: all, timeouts: to, meanRound: +mean(secs).toFixed(1), botHitRate: sh ? +(hit / sh).toFixed(2) : null };
      console.log(`${level.padEnd(6)} gun ${gun + 1} ${names[gun].padEnd(15)} bot won ${String(w).padStart(3)}/${all} (${pct(w, all).padStart(4)})  timed out ${to}  mean round ${mean(secs).toFixed(1)} s  bot shots hit ${pct(hit, sh)}`, errs.slice(0, 2));
    }
  }
  // whole matches up the ladder against the same crude player (who climbs it too)
  const M = +opt('matches', 6), matches = {};
  for (const level of levels) {
    let won = 0, kills = [], rounds = [];
    for (let i = 0; i < M; i++) {
      const r = await play({ script: ['strafe', 'loop', 'open', 'window'][i % 4], rounds: 99, oneMatch: true, level, shooter });
      if (r.result && r.result.won === false) won++; kills.push(r.score.foe + ':' + r.score.me); rounds.push(r.rounds.length);
    }
    matches[level] = { botWon: won, of: M, scores: kills };
    console.log(`${level.padEnd(6)} whole matches: bot won ${won}/${M}; bot:player kills ${kills.join(' ')}; rounds per match ${mean(rounds).toFixed(1)}`);
  }
  if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ table, matches, shooter, rounds: n }, null, 1));
  await env.browser.close(); env.server.close(); process.exit(0);
}
if (TRACE) { // print what the bot was doing second by second against one script, then stop
  const r = await play({ script: TRACE.replace(/\+$/, ''), trace: true, shooter: TRACE.endsWith('+') ? { react: 0.35, sigma: 0.012 } : null });
  for (const line of r.trace) console.log(line);
  console.log(JSON.stringify(r.rounds), r.errors);
  await env.browser.close(); env.server.close(); process.exit(0);
}

// ---- 1. targets that do not shoot back: does it find and finish them, and how does it move meanwhile? ----
const SCRIPTS = ['open', 'window', 'strafe', 'bales', 'bothouse', 'yard', 'loop'];
const runs = {};
for (const s of SCRIPTS) runs[s] = await play({ script: s });
// ---- 2. the same players shooting back (a crude model of a decent player) ----
const duels = {};
for (const s of ['open', 'window', 'strafe', 'loop']) duels[s] = await play({ script: s, shooter: { react: 0.35, sigma: 0.012 } });
// ---- 3. accuracy: a strafing player who cannot be killed ----
const acc = await play({ script: 'strafe', immortal: true, rounds: 6, maxRound: 60 });
// ---- 3b. players who leave the ground: hopping while strafing, and crossing with a jump and an air dash ----
const hop = await play({ script: 'hop', immortal: true, rounds: 4, maxRound: 45 });
const adash = await play({ script: 'airdash', immortal: true, rounds: 4, maxRound: 45 });
// ---- 4. slow machine: 20 frames a second ----
const slow = await play({ script: 'loop', dt: 0.05, rounds: 4, shooter: { react: 0.35, sigma: 0.012 } });
// ---- 5. a whole match, to the end ----
const full = await play({ script: 'open', rounds: 99, oneMatch: true });

const all = [...Object.values(runs), ...Object.values(duels), acc, hop, adash, slow, full];
const N = await page.evaluate(() => __duel.game.match.ladder), gunInfo = await page.evaluate(() => window.__guns);
const sum = (f) => all.reduce((a, r) => a + f(r), 0);
const merged = (key) => { const o = {}; for (const r of all) for (const k of Object.keys(r[key])) o[k] = (o[k] || 0) + r[key][k]; return o; };
const allShots = all.flatMap((r) => r.shots);

note(`simulated ${sum((r) => r.steps)} frames, ${Math.round(sum((r) => r.playSteps) / 60)} s of play, ${sum((r) => r.rounds.length)} rounds, level ${LEVEL}`);
for (const [label, set] of [['passive', runs], ['shooting back', duels]]) for (const s of Object.keys(set)) {
  const r = set[s], won = r.rounds.filter((x) => x.winner === 'foe').length, to = r.rounds.filter((x) => x.winner === 'timeout').length;
  note(`${label.padEnd(13)} ${s.padEnd(9)} bot won ${won}/${r.rounds.length}${to ? ' (' + to + ' timed out)' : ''}, mean round ${mean(r.rounds.map((x) => x.seconds)).toFixed(1)} s, bot shots ${r.shots.length}, hit ${pct(r.shots.filter((x) => x.hit).length, r.shots.length)}`);
}
const bucket = (lo, hi) => { const b = allShots.filter((x) => x.dist >= lo && x.dist < hi); return `${lo}-${hi} m: ${b.filter((x) => x.hit).length}/${b.length} (${pct(b.filter((x) => x.hit).length, b.length)})`; };
note('hit rate by range, all runs: ' + [[0, 8], [8, 15], [15, 25], [25, 40]].map(([a, b]) => bucket(a, b)).join(' | '));
note('states (frames): ' + JSON.stringify(merged('states')) + '  peek cycle: ' + JSON.stringify(merged('subs')));
note('plans (frames): ' + JSON.stringify(merged('plans')) + '  near nav kinds: ' + JSON.stringify(merged('kinds')));
note(`dashes ${sum((r) => r.dashes)}, least movement in any 6 s: ${Math.min(...all.map((r) => r.worstWindow)).toFixed(2)} m away from a post, ${Math.min(...all.map((r) => r.worstHoldWindow)).toFixed(2)} m in a peek cycle; longest on one spot unsighted: ${Math.max(...all.map((r) => r.worstBlind)).toFixed(1)} s`);

check('nothing threw while simulating', all.every((r) => r.errors.length === 0), all.flatMap((r) => r.errors).slice(0, 3));
check('no NaN reached game.foe', sum((r) => r.nan) === 0);
check('the bot never overlapped a blocking collider', sum((r) => r.overlap) === 0, sum((r) => r.overlap));
check('the bot never left the bounds, sank into the ground, rose higher than a jump from a bale, or stood on thin air', sum((r) => r.outOfBounds) === 0, [sum((r) => r.outOfBounds), Math.max(...all.map((r) => r.maxBotY))]);
const worst = all.reduce((a, r) => (r.worstWindow < a.worstWindow ? r : a));
check('it is never stuck: outside a peek cycle it covers at least 1 m in every 6 s of play', worst.worstWindow >= 1, worst.worstWindowAt);
check('in a peek cycle or anywhere else it never stays on one spot for more than 6 s without seeing the player', Math.max(...all.map((r) => r.worstBlind)) <= 6, all.map((r) => +r.worstBlind.toFixed(1)));
check('it does not spin (under 2.5 turns in any 2 s) or jitter (under 8 reversals in any 2 s)', Math.max(...all.map((r) => r.maxTurn)) < 2.5 * 2 * Math.PI && Math.max(...all.map((r) => r.maxReversals)) < 8, all.map((r) => [+r.maxTurn.toFixed(1), r.maxReversals]));
const kinds = merged('kinds'), states = merged('states'), subs = merged('subs');
check('it used a window, the doorway and bale cover', kinds.window > 0 && kinds.door_in > 0 && kinds.cover > 0, kinds);
check('it travelled, held posts, duelled and searched', ['travel', 'hold', 'duel', 'search'].every((s) => states[s] > 0), states);
check('at posts it both hid and peeked', subs.hide > 0 && subs.peek > 0 && subs.toPeek > 0 && subs.toHide > 0, subs);
check('it tried more than one opening plan', Object.keys(merged('plans')).length >= 2, merged('plans'));
check('it dashed now and then', sum((r) => r.dashes) > 0);
note(`jumps ${sum((r) => r.jumps)}, dashes in the air ${sum((r) => r.airDashes)}, highest its feet got ${Math.max(...all.map((r) => r.maxBotY)).toFixed(2)} m`);
check('it jumped now and then, and sometimes dashed in the air', sum((r) => r.jumps) > 0 && sum((r) => r.airDashes) > 0, [sum((r) => r.jumps), sum((r) => r.airDashes)]);
check('it fired only during play, while alive', allShots.length > 0 && allShots.every((x) => x.phase === 'play' && x.alive), allShots.filter((x) => x.phase !== 'play').length);
// (a delayed gun's shot leaves a moment after the trigger: the player may have stepped out of sight by then, so those are judged apart)
const prompt = allShots.filter((x) => !gunInfo[x.gun].delay), late = allShots.filter((x) => gunInfo[x.gun].delay);
check('it fired only with a clear line from its eye to the player, at the place it believed them to be', prompt.every((x) => x.sight && x.believedOff < 0.5), prompt.filter((x) => !x.sight || x.believedOff >= 0.5).slice(0, 4).map((x) => [x.script, x.gun, x.sight, +x.believedOff.toFixed(2), +x.dist.toFixed(1)]));
check('most shots of its delayed gun still had the player in sight when they left (it cannot call the shot back)', late.filter((x) => x.sight).length >= late.length * 0.6, `${late.filter((x) => x.sight).length}/${late.length}`);
const short = allShots.filter((x) => x.short).length;
note(`bot shots: ${allShots.length}, on target as fired ${pct(allShots.filter((x) => x.onTarget).length, allShots.length)}, hit ${pct(allShots.filter((x) => x.hit).length, allShots.length)}, stopped by the map well short of the player ${short}`);
const why = merged('why'), sighted = sum((r) => r.sighted), worstLine = Math.max(...all.map((r) => r.worstLine));
note('with the player in sight (' + Math.round(sighted / 60) + ' s): ' + Object.keys(why).map((k) => k + ' ' + pct(why[k], sighted)).join(', ') + '; longest spell kept from firing by its own cover: ' + worstLine.toFixed(1) + ' s');
check('seeing the player, it is seldom kept from firing because its own shot would hit cover (under 25% of the time, never 3 s on end)', (why.line || 0) < sighted * 0.25 && worstLine < 3, [why, worstLine]);
check('its shots rarely stop on the map short of the player (under 6%)', short <= allShots.length * 0.06, `${short}/${allShots.length}`);
const openR = runs.open.rounds;
check('a player standing still in the open loses every round, within 25 s on average', openR.length > 0 && openR.every((x) => x.winner === 'foe') && mean(openR.map((x) => x.seconds)) < 25, openR);
for (const s of ['window', 'strafe', 'bales', 'bothouse', 'yard', 'loop']) {
  const r = runs[s].rounds, won = r.filter((x) => x.winner === 'foe').length;
  check(`passive player "${s}": the bot finds and beats them in most rounds`, won >= Math.ceil(r.length * 0.6), r.map((x) => x.winner + ' ' + x.seconds));
}
const far = allShots.filter((x) => x.script === 'strafe' && x.dist >= 15 && x.dist < 25), farHit = far.filter((x) => x.hit).length;
note(`strafing target at 15-25 m, all runs: ${farHit}/${far.length} hit (${pct(farHit, far.length)}); unkillable strafing target, all ranges: ${acc.shots.filter((x) => x.hit).length}/${acc.shots.length}`);
if (LEVEL === 'normal') check('against a strafing player at about 20 m it hits sometimes, but well under always (5% to 70%)', far.length >= 20 && farHit / far.length > 0.05 && farHit / far.length < 0.7, `${farHit}/${far.length}`);
const dWon = Object.values(duels).reduce((a, r) => a + r.rounds.filter((x) => x.winner === 'foe').length, 0), dAll = Object.values(duels).reduce((a, r) => a + r.rounds.length, 0);
check('against players who shoot back it wins some rounds and loses some', dWon > 0 && dWon < dAll, `${dWon}/${dAll}`);
check('a practice match runs up the whole ladder and ends on the kill with the last gun', full.phase === 'over' && full.result && full.result.won === false && full.score.foe === N && full.rounds.length === N + full.score.me, { phase: full.phase, score: full.score, rounds: full.rounds.length });
const fullGuns = [...new Set(full.shots.map((x) => x.gun))].sort();
check('in that match the bot climbed the ladder: it fired every gun in turn', fullGuns.length === N && full.guns[1] === N - 1, fullGuns);
// guns that are only true standing still: every such shot was fired with its feet planted and its spread closed
const needStill = allShots.filter((x) => gunInfo[x.gun].spread), sloppy = needStill.filter((x) => x.botAir || x.botSpeed > 0.6 || x.botSpread > 0.03);
note(`shots with guns that must be fired standing still: ${needStill.length}, of which on the move or in the air ${sloppy.length}; hit ${pct(needStill.filter((x) => x.hit).length, needStill.length)}`);
check('with a gun that is only true standing still it stops to shoot', needStill.length >= 10 && sloppy.length <= needStill.length * 0.03, sloppy.slice(0, 3));
const byGun = gunInfo.map((q, i) => { const sh = allShots.filter((x) => x.gun === i); return `${i + 1} ${q.name}: ${sh.filter((x) => x.hit).length}/${sh.length}`; });
note('bot hits by gun, all runs: ' + byGun.join(' | '));
// a player in the air
const airShots = [...hop.shots, ...adash.shots], atAir = airShots.filter((x) => x.targetAir);
note(`hopping target: ${hop.shots.filter((x) => x.hit).length}/${hop.shots.length} hit; jump-and-air-dash target: ${adash.shots.filter((x) => x.hit).length}/${adash.shots.length} hit; fired while the target was in the air: ${atAir.length}, hit ${atAir.filter((x) => x.hit).length}`);
check('it copes with a player who jumps and air-dashes: it keeps shooting at them and hits sometimes', hop.shots.length >= 8 && adash.shots.length >= 8 && hop.shots.filter((x) => x.hit).length >= 1 && adash.shots.filter((x) => x.hit).length >= 2, [hop.shots.length, adash.shots.length]);
check('the bot stopped when the match ended', await page.evaluate(() => __duel.game.bot === null));
check('setLevel accepts easy / normal / hard and ignores anything else', await page.evaluate(() => { const g = __duel.game; g.match.askRematch(); const b = g.bot, ok = !!b && b.setLevel('hard') === 'hard' && b.setLevel('nonsense') === 'hard' && b.setLevel('easy') === 'easy' && b.level === 'easy'; g.match.stop(true); return ok && g.bot === null; }));

if (JSON_OUT) writeFileSync(JSON_OUT, JSON.stringify({ runs, duels, acc, full }, null, 1));
await env.finish();
