// Two players meet through the queue and play rounds over a real WebRTC data channel, at the
// game's normal timings. Covers: connection, sides, shots and hits (victim decides, shooter gets the
// hit event), round end with spectate and emote, identical scores, round reset, opponent smoothing,
// in-match chat, repeated messages not counting twice, the HUD.
// Usage: node tools/tests/duel.mjs [port]
import { setup, check, note, until, sleep, snap, events, queueTogether, findSpots, place, aim, fireOnce, waitPlay, shootAt, playRound } from './lib.mjs';

const env = await setup(+process.argv[2] || 8816);
const a = await env.player('Ada'), b = await env.player('Buck');

check('players have different ids', (await a.evaluate(() => JSON.parse(localStorage.getItem('dustdraw.v1')).pid)) !== (await b.evaluate(() => JSON.parse(localStorage.getItem('dustdraw.v1')).pid)));
check('both find each other through the queue and the data channel opens', await queueTogether(a, b));
let sa = await snap(a), sb = await snap(b);
check('the link is a real WebRTC data channel in both browsers', sa.linkKind === 'webrtc' && sb.linkKind === 'webrtc' && sa.linkOpen && sb.linkOpen, [sa.linkKind, sb.linkKind]);
check('one player has side 0 and the other side 1', sa.me.side + sb.me.side === 1 && sa.foe.side === sb.me.side && sb.foe.side === sa.me.side, [sa.me.side, sb.me.side]);
await until(a, () => __duel.game.foe.name === 'Buck'); await until(b, () => __duel.game.foe.name === 'Ada');
sa = await snap(a); sb = await snap(b);
check('each sees the other\'s name', sa.foe.name === 'Buck' && sb.foe.name === 'Ada', [sa.foe.name, sb.foe.name]);
check('the lobby is hidden during the match', await a.evaluate(() => document.getElementById('lobby').classList.contains('hidden') && !document.getElementById('hud').classList.contains('hidden')));
check('match starts with a countdown, round 1, 0:0', sa.round === 1 && sb.round === 1 && sa.score.me === 0 && ['countdown', 'play'].includes(sa.phase), sa);
check('no walking or shooting during the countdown', await a.evaluate(async () => {
  const g = __duel.game; if (g.match.phase !== 'countdown') return 'skipped'; return g.match.canAct() === false; }));
const spawnOk = (s) => s.evaluate(() => { const g = __duel.game, sp = g.world.spawns; return g.me.pos.distanceTo(sp[g.me.side].pos) < 0.5 && g.foe.pos.distanceTo(sp[g.foe.side].pos) < 0.5 && g.me.hp === __duel.CFG.HITS_TO_KILL && g.foe.hp === __duel.CFG.HITS_TO_KILL && g.me.alive && g.foe.alive; });
check('both start at their spawns with full health (as seen by A)', await spawnOk(a));
check('both start at their spawns with full health (as seen by B)', await spawnOk(b));

const spots = await findSpots(a);
check('found a clear stretch of street for the test', !!spots, spots);

// ---- hits are ignored during spawn protection ----
await until(a, () => __duel.game.match.phase === 'play');
const prot = await b.evaluate(() => { const g = __duel.game, m = g.match; if (!(m.phase === 'play' && m.protectLeft() > 0)) return 'missed the window'; const hp = g.me.hp; m.playerHit(g.me, {}); return g.me.hp === hp; });
check('a hit during spawn protection does not count', prot === true || prot === 'missed the window', prot);

// ---- opponent smoothing ----
check('each browser shows the opponent where they put themselves', await place(a, b, spots));
await waitPlay(a); await waitPlay(b);
// (Sampled on a timer; if this page stalls for a moment on a busy machine the sample is taken again.)
let walk = null;
for (let attempt = 0; attempt < 5 && !(walk && walk.gap < 120); attempt++) {
  check('players on their spots before walking', await place(a, b, spots));
  await a.evaluate(() => { __duel.game.controller.input.keys.KeyA = true; });
  walk = await b.evaluate(async () => {
    const g = __duel.game, xs = [], sp = []; let gap = 0, last = performance.now();
    for (let i = 0; i < 45; i++) { await new Promise((r) => setTimeout(r, 16)); const t = performance.now(); gap = Math.max(gap, t - last); last = t; xs.push(g.foe.pos.x); sp.push(g.foe.speed); }
    let maxJump = 0; for (let i = 1; i < xs.length; i++) maxJump = Math.max(maxJump, Math.abs(xs[i] - xs[i - 1]));
    return { moved: Math.abs(xs[xs.length - 1] - xs[0]), maxJump, maxSpeed: Math.max(...sp), gap: Math.round(gap) };
  });
  await a.evaluate(() => { __duel.game.controller.input.keys.KeyA = false; });
  await sleep(300);
}
// (if this page stalled in every sample, the jump between two samples says nothing about smoothness and is not judged)
if (walk.gap >= 120) note('the watching page stalled in every sample (' + walk.gap + ' ms): smoothness not judged');
check('a walking opponent moves smoothly on the other screen (no big jumps, walk speed reported)', walk.moved > 1 && (walk.maxJump < 1.5 || walk.gap >= 120) && walk.maxSpeed > 1, walk);
await sleep(400);
check('the opponent comes to rest when they stop', await b.evaluate(() => __duel.game.foe.speed === 0));

// ---- the gun hand follows the shoulder and is shown to the opponent ----
const side = (pg, who) => pg.evaluate((w) => { const g = __duel.game, p = g[w], m = p.muzzle; // metres to the right of the body's axis
  return { hand: p.hand, right: +(((m.x - p.pos.x) * Math.cos(p.yaw) - (m.z - p.pos.z) * Math.sin(p.yaw))).toFixed(2) }; }, who);
await a.evaluate(() => { __duel.game.controller.input.swap = true; });
await until(b, () => __duel.game.foe.hand === -1, null, 5000); await sleep(500);
let hA = await side(a, 'me'), hB = await side(b, 'foe');
check('swapping shoulder moves the revolver to the left hand, on both screens', hA.hand === -1 && hA.right < -0.15 && hB.hand === -1 && hB.right < -0.15, [hA, hB]);
// a peer running the version from before this field: its state messages carry no hand, and it is drawn right-handed
await a.evaluate(() => { const l = __duel.game.match.link, send = l.send.bind(l); window.__oldSend = send; l.send = (o) => { if (o && o.k === 's') { o = { ...o }; delete o.hd; } return send(o); }; });
check('a state message without the hand field is read as right-handed', await until(b, () => __duel.game.foe.hand === 1, null, 5000));
await a.evaluate(() => { __duel.game.match.link.send = window.__oldSend; __duel.game.controller.input.swap = true; });
await until(b, () => __duel.game.foe.hand === 1, null, 5000); await sleep(500);
hA = await side(a, 'me'); hB = await side(b, 'foe');
check('swapping back returns it to the right hand, on both screens', hA.hand === 1 && hA.right > 0.15 && hB.hand === 1 && hB.right > 0.15, [hA, hB]);
const turn = await (async () => {
  await a.evaluate(() => { __duel.game.me.yaw = Math.PI - 0.1; });
  await until(b, () => Math.abs(Math.abs(__duel.game.foe.yaw) - (Math.PI - 0.1)) < 0.02, null, 5000); // B shows the first turn finished
  await a.evaluate(() => { __duel.game.me.yaw = -Math.PI + 0.1; }); // crosses the +-180 degree seam
  return b.evaluate(async () => { const g = __duel.game; let worst = 0; const t0 = performance.now();
    while (performance.now() - t0 < 500) { const y = Math.atan2(Math.sin(g.foe.yaw), Math.cos(g.foe.yaw)); worst = Math.max(worst, Math.PI - Math.abs(y)); await new Promise((r) => setTimeout(r, 16)); }
    return worst; });
})();
check('turning across the +-180 degree seam goes the short way round', turn < 0.5, turn);

// ---- a shot through the real trigger path ----
check('players back on their spots', await place(a, b, spots));
const aimed = await aim(a);
check('A has B under the centre dot', aimed.ok, aimed);
const bulletsBefore = await b.evaluate(() => __duel.game.foe.shotAt);
check('A fires through controller.input.fire', await fireOnce(a));
check('B sees A\'s shot (spawnRemote stamps foe.shotAt)', await until(b, (t) => __duel.game.foe.shotAt !== t, bulletsBefore, 3000));
check('B, the victim, decides the hit and loses one health', await until(b, () => __duel.game.me.hp === __duel.CFG.HITS_TO_KILL - 1, null, 3000));
check('A, the shooter, gets the hit event for the opponent', await until(a, () => (window.__ev || []).some((e) => e.name === 'hit' && e.victim === 'foe'), null, 3000));
check('B gets the hit event for itself', (await events(b, 'hit')).some((e) => e.victim === 'me'));
check('A now shows B on reduced health', await a.evaluate(() => __duel.game.foe.hp === __duel.CFG.HITS_TO_KILL - 1));
check('A did not hurt itself and has exactly one hit event', (await events(a, 'hit')).length === 1 && (await a.evaluate(() => __duel.game.me.hp === __duel.CFG.HITS_TO_KILL)));
check('the hit marker showed on A and the hurt flash on B', (await a.evaluate(() => document.getElementById('hitmark').className !== '')) && (await b.evaluate(() => document.getElementById('hurt').className !== '')));

// ---- in-match chat through the HUD's own input ----
await b.evaluate(() => __duel.game.hud.openChat());
check('opening chat stops the player acting', await b.evaluate(() => __duel.game.match.typing && !__duel.game.match.canAct()));
await b.type('#talk-in', 'nice shot'); await b.keyboard.press('Enter');
check('in-match chat reaches the other player', await until(a, () => [...document.querySelectorAll('#talk-lines div')].some((d) => d.textContent === 'Buck: nice shot'), null, 3000));
check('typing in chat did not move the player or stay open', await b.evaluate(() => !__duel.game.match.typing && !__duel.game.controller.input.keys.KeyN && document.getElementById('talk-in').classList.contains('hidden')));

// ---- second hit ends the round ----
// (the emote starts a moment after the kill and ends with the round, so it is watched for rather than sampled)
for (const pg of [a, b]) await pg.evaluate(() => { window.__emo = { me: false, foe: false }; setInterval(() => { const g = __duel.game; if (g.me.emote) __emo.me = true; if (g.foe.emote) __emo.foe = true; }, 10); });
check('the second hit lands', (await shootAt(a, b, 1)) === 1);
await until(a, () => !!__duel.game.match.outcome); await until(b, () => !!__duel.game.match.outcome);
const ownFall = await b.evaluate(() => ({ spectating: __duel.game.match.spectating(), alive: __duel.game.me.alive, camToMe: +__duel.game.camera.position.distanceTo(__duel.game.me.pos).toFixed(1) }));
check('the loser first sees their own character fall (or the beat has just passed)', !ownFall.alive && (ownFall.spectating || ownFall.camToMe < 5), ownFall);
await until(b, () => __duel.game.match.spectating() && !document.getElementById('watching').classList.contains('hidden'), null, 3000);
const hudEnd = [await a.evaluate(() => document.getElementById('banner-main').textContent), await b.evaluate(() => document.getElementById('banner-main').textContent), await b.evaluate(() => document.getElementById('watching').textContent)];
sa = await snap(a); sb = await snap(b);
check('the HUD says who took the round and who the loser is watching', hudEnd.join('|') === 'Round to you|Round to Ada|Watching Ada', hudEnd);
check('two hits end the round in both browsers', sa.phase === 'end' && sb.phase === 'end', [sa.phase, sb.phase]);
check('the loser is down and spectates', !sb.me.alive && sb.spectating && !sb.canAct && !sa.spectating, sb);
check('the winner emotes, on both screens (a moment after the kill)', (await until(a, () => __emo.me && !__emo.foe, null, 3000)) && (await until(b, () => __emo.foe && !__emo.me, null, 3000)));
check('the score is 1:0 for A in both browsers', sa.score.me === 1 && sa.score.foe === 0 && sb.score.me === 0 && sb.score.foe === 1, [sa.score, sb.score]);
check('roundEnd names the winner and loser on both sides', (await events(a, 'roundEnd')).some((e) => e.winner === 'me' && e.loser === 'foe') && (await events(b, 'roundEnd')).some((e) => e.winner === 'foe' && e.loser === 'me'));
check('nobody can be hit after the round has ended', await a.evaluate(() => { const g = __duel.game, hp = g.me.hp; g.match.playerHit(g.me, {}); return g.me.hp === hp; }));
await a.screenshot({ path: process.env.SHOTS ? process.env.SHOTS + '/round-end-winner.png' : undefined }).catch(() => {});
await b.screenshot({ path: process.env.SHOTS ? process.env.SHOTS + '/round-end-loser.png' : undefined }).catch(() => {});

// ---- the next round ----
check('a new round starts in both browsers', (await until(a, () => __duel.game.match.round === 2, null, 8000)) && (await until(b, () => __duel.game.match.round === 2, null, 8000)));
check('round 2: both at their spawns with full health (A)', await spawnOk(a));
check('round 2: both at their spawns with full health (B)', await until(b, () => { const g = __duel.game, sp = g.world.spawns; return g.me.pos.distanceTo(sp[g.me.side].pos) < 0.5 && g.foe.pos.distanceTo(sp[g.foe.side].pos) < 0.5 && g.me.hp === __duel.CFG.HITS_TO_KILL && g.foe.hp === __duel.CFG.HITS_TO_KILL && g.me.alive && g.foe.alive && !g.foe.emote && !g.me.emote; }, null, 3000));
sa = await snap(a);
check('the countdown event fired for round 2 and the scoreboard shows it', (await events(a, 'countdown')).some((e) => e.round === 2) && (await a.evaluate(() => document.getElementById('sb-round').textContent)) === 'Round 2');
check('score pips show 1 for A', (await a.evaluate(() => document.querySelectorAll('#pips-me i.on').length)) === 1 && (await b.evaluate(() => document.querySelectorAll('#pips-foe i.on').length)) === 1);

// ---- round 2 with every message sent twice: nothing may count double ----
for (const p of [a, b]) await p.evaluate(() => { const l = __duel.game.match.link, send = l.send; l.send = (o) => { send(o); return send(o); }; });
check('B wins round 2 while every message is delivered twice', await playRound(b, a, spots));
sa = await snap(a); sb = await snap(b);
check('the score is exactly 1:1 in both browsers', sa.score.me === 1 && sa.score.foe === 1 && sb.score.me === 1 && sb.score.foe === 1, [sa.score, sb.score]);
check('B got exactly two hit events for round 2', (await events(b, 'hit')).filter((e) => e.round === 2 && e.victim === 'foe').length === 2, await events(b, 'hit'));
check('exactly one roundEnd for round 2 on each side', (await events(a, 'roundEnd')).filter((e) => e.round === 2).length === 1 && (await events(b, 'roundEnd')).filter((e) => e.round === 2).length === 1);

// ---- stale messages from another round are ignored ----
await until(a, () => __duel.game.match.round === 3, null, 8000); await until(b, () => __duel.game.match.round === 3, null, 8000);
await a.evaluate(() => { const l = __duel.game.match.link; l.send({ k: 'lost', g: 1, r: 2 }); l.send({ k: 'hit', g: 1, r: 2, h: 0 }); l.send({ k: 'lost', g: 7, r: 3 }); l.send({ k: 's', g: 1, r: 3, p: [1e9, 'x', NaN], y: 0, t: 0 }); l.send({ k: 'b', g: 1, r: 3, o: [0, 1, 0], d: [0, 0, 0] }); });
await sleep(500);
sb = await snap(b);
check('late and malformed messages change nothing', sb.round === 3 && sb.score.me === 1 && sb.score.foe === 1 && sb.foe.alive && sb.foe.hp === 2 && Number.isFinite(sb.foe.pos[0]), sb);
await a.evaluate(() => { const g = __duel.game, l = g.match.link; l.send({ k: 's', g: 1, r: g.match.round, p: [9999, 0, -9999], y: 0, t: 99, h: 2, al: 1 }); });
await sleep(400);
check('an out-of-range position is clamped to the map', await b.evaluate(() => { const g = __duel.game, w = g.world.bounds; return g.foe.pos.x <= w.maxX && g.foe.pos.z >= w.minZ && Math.abs(g.foe.pitch) <= 1.6; }));

await env.finish();
