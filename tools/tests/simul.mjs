// Both players going down in the same round (bullets crossing) must be resolved the same way in
// both browsers: a draw, nobody scores, the round is played again. The data channel is real; to
// make the crossing certain, each browser's outgoing messages are held back 300 ms (a slow link).
// Usage: node tools/tests/simul.mjs [port]
import { setup, check, note, until, sleep, snap, events, quick, queueTogether, findSpots, place, aim, fireOnce, waitPlay, playRound } from './lib.mjs';

const env = await setup(+process.argv[2] || 8819);
const a = await env.player('Ada'), b = await env.player('Buck');
await quick([a, b], { END_SECONDS: 3 });   // long enough to look at both browsers while a round is ending, even on a busy machine
check('connected through the queue', await queueTogether(a, b));
const spots = await findSpots(a);
const LAG = 300;
for (const p of [a, b]) await p.evaluate((lag) => { const l = __duel.game.match.link, send = l.send; l.send = (o) => { setTimeout(() => send(o), lag); return true; }; }, LAG);
const text = (p, sel) => p.evaluate((s) => document.querySelector(s).textContent, sel);
const settled = (p, r) => until(p, (rr) => { const m = __duel.game.match; return m.round === rr && !!m.outcome; }, r, 8000);
const lastEnd = async (p, r) => (await events(p, 'roundEnd')).filter((e) => e.round === r);

// ---- round 1: real bullets, fired at the same moment, each player one hit from going down ----
check('players on their spots', await place(a, b, spots));
await waitPlay(a); await waitPlay(b);
for (const p of [a, b]) await p.evaluate(() => { __duel.game.me.hp = 1; });
const aa = await aim(a), ab = await aim(b);
check('each has the other under the dot', aa.ok && ab.ok, [aa, ab]);
const fired = await Promise.all([fireOnce(a), fireOnce(b)]);
check('both fire at the same moment', fired[0] && fired[1]);
check('both go down', (await until(a, () => !__duel.game.me.alive, null, 5000)) && (await until(b, () => !__duel.game.me.alive, null, 5000)));
const early = [await snap(a), await snap(b)];
check('the round resolves in both browsers', (await settled(a, 1)) && (await settled(b, 1)));
let sa = await snap(a), sb = await snap(b);
check('both browsers call it a draw', sa.outcome === 'draw' && sb.outcome === 'draw', [sa.outcome, sb.outcome]);
check('nobody scores, in either browser', sa.score.me === 0 && sa.score.foe === 0 && sb.score.me === 0 && sb.score.foe === 0, [sa.score, sb.score]);
check('each browser shows both players down and nobody celebrating', !sa.me.alive && !sa.foe.alive && !sb.me.alive && !sb.foe.alive && !sa.me.emote && !sa.foe.emote && !sb.me.emote && !sb.foe.emote);
check('roundEnd fired once on each side, marked as a draw with no winner', (await lastEnd(a, 1)).length === 1 && (await lastEnd(b, 1)).length === 1 && (await lastEnd(a, 1))[0].draw === true && (await lastEnd(a, 1))[0].winner === null && (await lastEnd(b, 1))[0].draw === true);
check('the HUD says so', (await text(a, '#banner-main')) === 'Both down' && (await text(b, '#banner-main')) === 'Both down', [await text(a, '#banner-main'), await text(b, '#banner-main')]);
const r2 = (p) => until(p, () => { const g = __duel.game, m = g.match; return m.round === 2 && g.me.alive && g.foe.alive && g.me.hp === __duel.CFG.HITS_TO_KILL && g.foe.hp === __duel.CFG.HITS_TO_KILL; }, null, 10000);
check('the round is played again: round 2, everyone up with full health, still 0:0', (await r2(a)) && (await r2(b)) && (await snap(a)).score.foe === 0 && (await snap(b)).score.foe === 0);

// ---- round 2: the same thing decided directly (playerHit on both at once) ----
await waitPlay(a); await waitPlay(b);
for (const p of [a, b]) await p.evaluate(() => { __duel.game.me.hp = 1; });
await Promise.all([a, b].map((p) => p.evaluate(() => { const g = __duel.game; g.match.playerHit(g.me, {}); })));
check('round 2 resolves in both browsers', (await settled(a, 2)) && (await settled(b, 2)));
sa = await snap(a); sb = await snap(b);
check('a draw moves nobody up the gun ladder', sa.me.gun === 0 && sa.foe.gun === 0 && sb.me.gun === 0 && sb.foe.gun === 0, [sa.me.gun, sa.foe.gun, sb.me.gun, sb.foe.gun]);
check('again a draw with no score on both sides', sa.outcome === 'draw' && sb.outcome === 'draw' && sa.score.me + sa.score.foe + sb.score.me + sb.score.foe === 0, [sa.outcome, sb.outcome, sa.score, sb.score]);

// ---- round 3: only one goes down, over the same slow link ----
check('round 3 starts for both', (await until(a, () => __duel.game.match.round === 3, null, 10000)) && (await until(b, () => __duel.game.match.round === 3, null, 10000)));
await waitPlay(a); await waitPlay(b);
await b.evaluate(() => { const g = __duel.game; g.me.hp = 1; g.match.playerHit(g.me, {}); });
const pending = await snap(b);
check('the player who went down waits for the opponent\'s word before counting the round', pending.phase === 'end' && !pending.me.alive && pending.outcome === null && pending.score.foe === 0, pending);
check('then both agree the round went to the one left standing', (await settled(a, 3)) && (await settled(b, 3)) && (await snap(a)).outcome === 'me' && (await snap(b)).outcome === 'foe');
sa = await snap(a); sb = await snap(b);
check('score 1:0 on both sides', sa.score.me === 1 && sa.score.foe === 0 && sb.score.me === 0 && sb.score.foe === 1, [sa.score, sb.score]);
// The survivor took the round the moment the news arrived, so a bullet still in the air cannot hurt them.
check('the survivor cannot go down after taking the round', await a.evaluate(() => { const g = __duel.game; g.me.hp = 1; g.match.playerHit(g.me, {}); const ok = g.me.alive && g.match.outcome === 'me'; g.me.hp = __duel.CFG.HITS_TO_KILL; return ok; }));

// ---- and a normal round still works over the slow link, through the real trigger ----
check('round 4 starts for both', (await until(a, () => __duel.game.match.round === 4, null, 10000)) && (await until(b, () => __duel.game.match.round === 4, null, 10000)));
check('B wins round 4 by shooting', await playRound(b, a, spots));
sa = await snap(a); sb = await snap(b);
check('score 1:1 on both sides', sa.score.me === 1 && sa.score.foe === 1 && sb.score.me === 1 && sb.score.foe === 1, [sa.score, sb.score]);
note('early views after both went down: ' + JSON.stringify(early.map((s) => ({ outcome: s.outcome, score: s.score }))));

await env.finish();
