// The gun ladder over a real data channel: both start on gun 1, a kill promotes the killer from the next round on,
// a draw promotes nobody, the match ends only on a kill with the last gun, a rematch starts both at gun 1 again.
// Also what crosses the wire for it: each side knows the other's gun, both browsers draw the same bullet (the
// shooter's moving spread included), height is sent and interpolated, and a player in the air is hit where they are.
// Usage: node tools/tests/ladder.mjs [port]
import { setup, check, note, until, sleep, snap, events, quick, queueTogether, findSpots, place, aim, fireOnce, waitPlay, playRound } from './lib.mjs';

const env = await setup(+process.argv[2] || 8824);
const a = await env.player('Ada'), b = await env.player('Buck');
await quick([a, b], { END_SECONDS: 1.2 });
check('connected through the queue', await queueTogether(a, b));
const spots = await findSpots(a);
const GUNS = await a.evaluate(async () => (await import('/js/guns.js')).GUNS.map((g) => ({ name: g.name, spread: !!g.spread, drop: g.drop, delay: g.delay, speed: g.speed })));
const N = GUNS.length, LAST = N - 1;
const text = (p, sel) => p.evaluate((s) => document.querySelector(s).textContent, sel);
const view = (p) => p.evaluate(() => {
  const g = __duel.game, $ = (id) => document.getElementById(id);
  return { me: g.me.gun, foe: g.foe.gun, peer: g.match.peerGun, round: g.match.round, phase: g.match.phase, score: { ...g.match.score },
    hudMe: $('gun-name').textContent, barMe: $('gun-me').textContent, barFoe: $('gun-foe').textContent, rung: $('gun-rung').textContent,
    pipsMe: document.querySelectorAll('#pips-me i.on').length, pipsFoe: document.querySelectorAll('#pips-foe i.on').length, pips: document.querySelectorAll('#pips-me i').length,
    promo: $('promo').classList.contains('on'), promoName: $('promo-name').textContent, promoRung: $('promo-rung').textContent, sub: $('banner-sub').textContent };
});
const inRound = async (r) => (await until(a, (rr) => __duel.game.match.round === rr && __duel.game.match.phase !== 'end', r, 12000)) && (await until(b, (rr) => __duel.game.match.round === rr && __duel.game.match.phase !== 'end', r, 12000));
const promos = async (p) => (await events(p, 'promote')).map((e) => e.who + ':' + e.from + '>' + e.to + '@' + e.round);
// each side's guns as both browsers see them, once the state messages have caught up
async function gunsAre(ga, gb, label) {
  await until(b, (g) => __duel.game.match.peerGun === g, ga, 4000); await until(a, (g) => __duel.game.match.peerGun === g, gb, 4000);
  const va = await view(a), vb = await view(b);
  return check(label, va.me === ga && va.foe === gb && vb.me === gb && vb.foe === ga && va.peer === gb && vb.peer === ga
    && va.hudMe === GUNS[ga].name && va.barMe === GUNS[ga].name && va.barFoe === GUNS[gb].name && vb.hudMe === GUNS[gb].name && vb.barFoe === GUNS[ga].name
    && va.rung === (ga + 1) + '/' + N && vb.rung === (gb + 1) + '/' + N && va.pipsMe === ga && va.pipsFoe === gb && vb.pipsMe === gb && vb.pipsFoe === ga && va.pips === N,
  [va, vb]);
}
const notOver = async (label) => check(label, (await snap(a)).phase !== 'over' && (await snap(b)).phase !== 'over');
let round = 1;
// what each browser held and showed at the end of every round (the end phase is short, so it is recorded in the page)
for (const p of [a, b]) await p.evaluate(() => { const g = __duel.game; window.__ends = []; window.__cards = []; window.__subs = [];
  // every line the banner shows under its headline, with the round it was shown in
  new MutationObserver(() => { const t = document.getElementById('banner-sub').textContent; if (t && !/^\d+$/.test(t)) __subs.push({ round: g.match.round, text: t }); })
    .observe(document.getElementById('banner-sub'), { childList: true, characterData: true, subtree: true });
  g.on('promote', ({ who, to }) => { const round = g.match.round; setTimeout(() => { const $ = (id) => document.getElementById(id);
    __cards.push({ round, who: who === g.me ? 'me' : 'foe', to, on: $('promo').classList.contains('on'), name: $('promo-name').textContent, rung: $('promo-rung').textContent }); }, 80); });
  g.on('roundEnd', ({ round, draw }) => { const e = { round, draw: !!draw, me: g.me.gun, foe: g.foe.gun, sub: null, later: null }; __ends.push(e);
    setTimeout(() => { e.sub = document.getElementById('banner-sub').textContent; e.later = [g.me.gun, g.foe.gun, g.match.phase]; }, 350); }); });
const ends = (p, r) => p.evaluate((rr) => window.__ends.find((e) => e.round === rr), r);
const subs = (p, r) => p.evaluate((rr) => window.__subs.filter((e) => e.round === rr).map((e) => e.text), r);

// ---------------------------------------------------------------------------------------------- round 1: A kills B
check('the ladder is five to seven guns long and the match needs one kill per gun', N >= 5 && N <= 7 && (await a.evaluate(() => __duel.game.match.ladder)) === N, N);
await gunsAre(0, 0, 'both players start on gun 1, and both browsers and both HUDs say so');
check('round 1: A shoots B down', await playRound(a, b, spots));
await sleep(500);
const ea = await ends(a, 1), eb = await ends(b, 1);
check('the winner still holds the old gun when the round ends (the new one comes with the next round)', ea && eb && ea.me === 0 && eb.foe === 0 && (!ea.later || ea.later[2] !== 'end' || ea.later[0] === 0), [ea, eb]);
check('the round-end banner names the gun the kill earned, on both screens', (await subs(a, 1)).includes('Next gun: ' + GUNS[1].name + ' (2 of ' + N + ')') && (await subs(b, 1)).includes('Ada moves up to the ' + GUNS[1].name), [await subs(a, 1), await subs(b, 1)]);
let va, vb;
check('round 2 starts', await inRound(++round));
await gunsAre(1, 0, 'from the next round the killer holds gun 2; the loser keeps gun 1');
check('a promote event fired on both sides, for the right player', (await promos(a)).join() === 'me:0>1@2' && (await promos(b)).join() === 'foe:0>1@2', [await promos(a), await promos(b)]);
await sleep(300);
const ca = await a.evaluate(() => window.__cards), cb = await b.evaluate(() => window.__cards);
check('the promoted player gets the "new gun" card; the other does not', ca.length === 1 && ca[0].who === 'me' && ca[0].on && ca[0].name === GUNS[1].name && ca[0].rung === 'Gun 2 of ' + N && cb.length === 1 && cb[0].who === 'foe' && !cb[0].on, [ca, cb]);

// ---------------------------------------------------------------------------------------------- round 2: a draw
for (const p of [a, b]) await p.evaluate(() => { const l = __duel.game.match.link; window.__send0 = l.send; l.send = (o) => { setTimeout(() => window.__send0.call(l, o), 300); return true; }; });
await waitPlay(a); await waitPlay(b);
for (const p of [a, b]) await p.evaluate(() => { __duel.game.me.hp = 1; });
await Promise.all([a, b].map((p) => p.evaluate(() => { const g = __duel.game; g.match.playerHit(g.me, {}); })));
const ended2 = (p) => until(p, () => window.__ends.some((e) => e.round === 2), null, 8000);
check('round 2: both go down, and both browsers call it a draw', (await ended2(a)) && (await ended2(b)) && (await ends(a, 2)).draw && (await ends(b, 2)).draw, [await ends(a, 2), await ends(b, 2)]);
await sleep(600);
check('the banner says nobody moves up, on both screens', (await subs(a, 2)).some((t) => /Nobody moves up/.test(t)) && (await subs(b, 2)).some((t) => /Nobody moves up/.test(t)), [await subs(a, 2), await subs(b, 2)]);
for (const p of [a, b]) await p.evaluate(() => { __duel.game.match.link.send = window.__send0; });
check('round 3 starts (the draw is replayed)', await inRound(++round));
await gunsAre(1, 0, 'a draw promotes nobody: the guns are as they were');
check('no promote event came from the draw', (await promos(a)).length === 1 && (await promos(b)).length === 1, [await promos(a), await promos(b)]);

// ---------------------------------------------------------------------------------------------- round 3: height
check('players on their spots', await place(a, b, spots));
await waitPlay(a); await waitPlay(b);
const watchY = (p, expectAir = true) => p.evaluate(async (expectAir) => { const g = __duel.game; let maxY = 0, air = 0, n = 0, maxStep = 0, last = g.foe.pos.y, lastT = performance.now(), rose = false; const t0 = lastT;
  while (performance.now() - t0 < 7000) {
    await new Promise((r) => setTimeout(r, 16)); const y = g.foe.pos.y, t = performance.now();
    maxStep = Math.max(maxStep, Math.abs(y - last) / Math.max(0.016, (t - lastT) / 1000)); last = y; lastT = t; maxY = Math.max(maxY, y); if (g.foe.grounded === false) air++; n++;
    if (y > 0.3) rose = true;
    if (rose && y < 0.005 && (g.foe.grounded !== false)) break;          // up and back down: seen it all
  }
  await new Promise((r) => setTimeout(r, 150));
  return { maxY, air, n, maxStep, endY: g.foe.pos.y, grounded: g.foe.grounded, charY: g.chars.foe.group.position.y }; }, expectAir);
let seen = watchY(b); await sleep(200);
await a.evaluate(() => { __duel.game.controller.input.jump = true; });
seen = await seen;
const JH = await a.evaluate(() => __duel.CFG.JUMP_HEIGHT);
check('a jump is seen by the opponent: the other player rises, is marked airborne, and comes back down', seen.maxY > JH * 0.6 && seen.maxY < JH + 0.05 && seen.air >= 2 && seen.endY < 0.02 && seen.grounded === true, seen);
check('the height is interpolated between updates, not stepped (it never moves faster than a jump does)', seen.maxStep < 11, seen.maxStep);
// a peer from before this pass: it sends a position (so the height still arrives) but none of the new fields
await a.evaluate(() => { const l = __duel.game.match.link; window.__send1 = l.send; l.send = (o) => { if (o && o.k === 's') { o = { ...o }; delete o.a; delete o.vy; delete o.gn; } return window.__send1.call(l, o); }; });
await sleep(400);
seen = watchY(b); await sleep(200);
await a.evaluate(() => { __duel.game.controller.input.jump = true; });
seen = await seen;
check('a peer that does not send the new fields is still shown at its height, and treated as on the ground', seen.maxY > JH * 0.6 && seen.air === 0 && seen.grounded === true && seen.endY < 0.02, seen);
await a.evaluate(() => { __duel.game.match.link.send = window.__send1; });
check('round 3: B shoots A down', await playRound(b, a, spots));
check('round 4 starts', await inRound(++round));
await gunsAre(1, 1, 'B is promoted too: both on gun 2');

// ---------------------------------------------------------------------------------------------- round 4: a player in the air is hit where they are
check('players on their spots', await place(a, b, spots));
await waitPlay(a); await waitPlay(b);
// B hangs 2.2 m up (its own gravity switched off for the test), so there is time to aim at it
await b.evaluate(() => { const g = __duel.game; window.__grav = __duel.CFG.GRAVITY; __duel.CFG.GRAVITY = 0; g.me.pos.y = 2.2; g.me.vy = 0; g.me.grounded = false; });
check('A sees B up in the air', await until(a, () => Math.abs(__duel.game.foe.pos.y - 2.2) < 0.05 && __duel.game.foe.grounded === false, null, 5000));
const hpB = () => b.evaluate(() => __duel.game.me.hp);
const hp0 = await hpB();
// first a shot at where B would be standing: it passes underneath
await a.evaluate(() => { const g = __duel.game, me = g.me, foe = g.foe; me.yaw = Math.atan2(-(foe.pos.x - me.pos.x), -(foe.pos.z - me.pos.z)); me.pitch = -0.06; });
await sleep(250);
check('A fires level, at where B would be on the ground', await fireOnce(a));
await sleep(900);
check('that shot passes under the airborne player: no hit', (await hpB()) === hp0, await hpB());
await until(a, () => __duel.game.time >= __duel.game.me.nextFireAt, null, 5000);
const up = await aim(a);
check('A puts the dot on B in the air', up.ok && (await a.evaluate(() => __duel.game.me.pitch)) > 0.1, [up, await a.evaluate(() => __duel.game.me.pitch)]);
check('A fires', await fireOnce(a));
check('the victim, in the air, decides the hit: B loses a health', await until(b, (h) => __duel.game.me.hp === h - 1, hp0, 4000), await hpB());
await b.evaluate(() => { __duel.CFG.GRAVITY = window.__grav; });
check('B falls back to the ground when its gravity returns', await until(b, () => __duel.game.me.grounded && __duel.game.me.pos.y === 0, null, 4000));
check('round 4: A shoots B down', await playRound(a, b, spots));
check('round 5 starts', await inRound(++round));
await gunsAre(2, 1, 'A on gun 3, B on gun 2');
check('round 5: A shoots B down', await playRound(a, b, spots));
check('round 6 starts', await inRound(++round));
await gunsAre(3, 1, 'A on gun 4 (the first that is only true standing still), B on gun 2');

// ---------------------------------------------------------------------------------------------- round 6: both browsers draw the same bullet
// B records every opponent bullet as it is spawned; A records every shot it fires and where the dot said it would go.
await b.evaluate(() => { const g = __duel.game, sr = g.pistol.spawnRemote; window.__in = [];
  g.pistol.spawnRemote = (shot, who) => { const ok = sr.call(g.pistol, shot, who); const bl = g.pistol.debugBullets().filter((x) => !x.mine).pop(); __in.push({ shot, bullet: bl || null }); return ok; }; });
await a.evaluate(() => { const g = __duel.game; window.__out = [];
  g.on('shot', ({ who, shot }) => { if (who !== g.me) return; const s = g.pistol.solve(g.me, g.controller.aim), T = g.THREE;
    __out.push({ shot, gun: g.me.gun, spread: g.me.spread, off: new T.Vector3().fromArray(shot.d).angleTo(new T.Vector3().fromArray(s.d)) }); }); });
check('players on their spots', await place(a, b, spots));
await waitPlay(a); await waitPlay(b);
// A shoots on the move, three times, aiming well over B's head so nobody is hurt
const movingShots = [];
for (let i = 0; i < 3; i++) {
  await a.evaluate(() => { const g = __duel.game, me = g.me, foe = g.foe; me.yaw = Math.atan2(-(foe.pos.x - me.pos.x), -(foe.pos.z - me.pos.z)); me.pitch = 0.5; });
  await a.evaluate((k) => { __duel.game.controller.input.keys[k] = true; }, i % 2 ? 'KeyA' : 'KeyD');
  await sleep(350);
  const n = await b.evaluate(() => __in.length);
  check('A fires while walking (shot ' + (i + 1) + ')', await fireOnce(a));
  await until(b, (k) => __in.length > k, n, 3000);
  await a.evaluate(() => { const k = __duel.game.controller.input.keys; k.KeyA = k.KeyD = false; });
  await until(a, () => __duel.game.time >= __duel.game.me.nextFireAt, null, 5000); await sleep(150);
}
const agree = async () => {
  const out = await a.evaluate(() => __out), inn = await b.evaluate(() => __in);
  return out.map((o, i) => {
    const r = inn[i]; if (!r) return { missing: true };
    const ang = (u, v) => Math.acos(Math.min(1, (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / (Math.hypot(...u) * Math.hypot(...v))));
    return { gun: o.gun, spread: o.spread, off: o.off, dirDiff: ang(o.shot.d, r.shot.d), orgDiff: Math.hypot(o.shot.o[0] - r.shot.o[0], o.shot.o[1] - r.shot.o[1], o.shot.o[2] - r.shot.o[2]),
      bulletGun: r.bullet && r.bullet.gun, bulletDir: r.bullet ? ang(o.shot.d, r.bullet.vel) : 9, bulletSpeed: r.bullet ? Math.hypot(...r.bullet.vel) : 0 };
  });
};
let ag = await agree();
check('with gun 4 on the move the shooter\'s shots really are thrown off the dot', ag.length === 3 && ag.every((r) => r.gun === 3 && r.spread > 0.02) && ag.filter((r) => r.off > 1e-3).length >= 2, ag);
check('... and the opponent\'s browser draws each of them in the same direction from the same place (not along the dot)', ag.every((r) => !r.missing && r.dirDiff < 2e-4 && r.orgDiff < 2e-3 && r.bulletDir < 2e-4), ag);
check('... as that gun\'s bullet (its speed)', ag.every((r) => r.bulletGun === 3 && Math.abs(r.bulletSpeed - GUNS[3].speed) < 1e-6), ag);
check('nobody was hurt by the shots over the head', (await hpB()) === (await b.evaluate(() => __duel.CFG.HITS_TO_KILL)));
check('round 6: A shoots B down (standing still, the gun is true)', await playRound(a, b, spots));
check('round 7 starts', await inRound(++round));
await gunsAre(4, 1, 'A on gun 5, B on gun 2');
await notOver('nobody has won yet');
check('round 7: A shoots B down', await playRound(a, b, spots));
check('round 8 starts: five kills do not end the match', (await inRound(++round)) && (await snap(a)).phase !== 'over');
await gunsAre(LAST, 1, 'A holds the last gun; B, five kills behind, still holds gun 2');
ag = (await agree()).slice(3);
check('every shot of rounds 6 and 7 was drawn alike in both browsers, each as its own gun', ag.length >= 4 && ag.every((r) => !r.missing && r.dirDiff < 2e-4 && r.orgDiff < 2e-3 && r.bulletGun === r.gun && Math.abs(r.bulletSpeed - GUNS[r.gun].speed) < 1e-6), ag);

// ---------------------------------------------------------------------------------------------- round 8: the leader loses one
check('round 8: B shoots A down', await playRound(b, a, spots));
check('round 9 starts', await inRound(++round));
await gunsAre(LAST, 2, 'the loser of a round keeps their gun: A still holds the last one, B moves to gun 3');
await notOver('still nobody has won');

// ---------------------------------------------------------------------------------------------- round 9: a kill with the last gun
check('round 9: A shoots B down with the last gun', await playRound(a, b, spots));
const over = (p) => until(p, () => __duel.game.match.phase === 'over', null, 10000);
check('that kill ends the match in both browsers', (await over(a)) && (await over(b)));
let sa = await snap(a), sb = await snap(b);
check('winner and loser agree; the score is the kills: ' + N + ' : 2', sa.result && sa.result.won && !sa.result.forfeit && sb.result && !sb.result.won && sa.score.me === N && sa.score.foe === 2 && sb.score.me === 2 && sb.score.foe === N, [sa.score, sb.score, sa.result, sb.result]);
check('the result screen shows it', (await text(a, '#res-title')) === 'Victory' && (await text(b, '#res-title')) === 'Defeat' && (await text(a, '#res-score')) === N + ' : 2' && (await text(b, '#res-score')) === '2 : ' + N
  && new RegExp(GUNS[LAST].name).test(await text(a, '#res-sub')), [await text(a, '#res-sub'), await text(b, '#res-sub')]);
check('nine rounds were played and matchEnd fired once on each side', sa.round === 9 && sb.round === 9 && (await events(a, 'matchEnd')).length === 1 && (await events(b, 'matchEnd')).length === 1);
check('the promotions seen by both browsers are the same, one per kill but the last', (await promos(a)).length === N - 1 + 2 && (await promos(a)).map((s) => s.replace(/^me/, 'X').replace(/^foe/, 'me').replace(/^X/, 'foe')).join() === (await promos(b)).join(), [await promos(a), await promos(b)]);

// ---------------------------------------------------------------------------------------------- rematch
await a.click('#res-again'); await b.click('#res-again');
const fresh = (p) => until(p, () => { const m = __duel.game.match; return m.phase !== 'over' && m.round === 1 && m.score.me === 0 && m.score.foe === 0; }, null, 8000);
check('a rematch starts', (await fresh(a)) && (await fresh(b)));
await gunsAre(0, 0, 'the rematch starts both players at gun 1 again, in both browsers and both HUDs');
check('and its first kill promotes as before', (await playRound(b, a, spots)) && (await until(a, () => __duel.game.match.round === 2 && __duel.game.match.phase !== 'end', null, 12000)) && (await until(b, () => __duel.game.match.round === 2, null, 12000)));
await gunsAre(0, 1, 'B on gun 2, A on gun 1');

await env.finish();
