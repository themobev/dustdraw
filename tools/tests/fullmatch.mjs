// A whole match up the gun ladder (one kill per gun) over a real data channel (with shortened round timings so it finishes
// quickly), the result screen, the wins board, and a rematch over the same connection.
// Usage: node tools/tests/fullmatch.mjs [port]
import { setup, check, note, until, sleep, snap, events, quick, queueTogether, findSpots, playRound } from './lib.mjs';

const env = await setup(+process.argv[2] || 8817);
const a = await env.player('Ada'), b = await env.player('Buck');
await quick([a, b]);
check('connected through the queue', await queueTogether(a, b));
const spots = await findSpots(a);
const text = (p, sel) => p.evaluate((s) => document.querySelector(s).textContent, sel);
const board = (p) => p.evaluate(async () => (await __duel.game.lobby.api.call({ op: 'board' })).rows);

// A wins N:2 (N = guns on the ladder). B takes rounds 2 and 4.
const N = await a.evaluate(() => __duel.game.match.ladder);
const plan = ['a', 'b', 'a', 'b']; while (plan.filter((x) => x === 'a').length < N) plan.push('a');
let ok = true, wa = 0, wb = 0;
for (let i = 0; i < plan.length && ok; i++) {
  const w = plan[i] === 'a' ? a : b, l = plan[i] === 'a' ? b : a;
  ok = (await until(a, (r) => __duel.game.match.round === r, i + 1, 10000)) && (await until(b, (r) => __duel.game.match.round === r, i + 1, 10000)) && (await playRound(w, l, spots));
  if (plan[i] === 'a') wa++; else wb++;
  const sa = await snap(a), sb = await snap(b);
  ok = check(`round ${i + 1}: score ${wa}:${wb} in both browsers`, ok && sa.score.me === wa && sa.score.foe === wb && sb.score.me === wb && sb.score.foe === wa, [sa.round, sa.score, sb.round, sb.score]) && ok;
}
const over = (p) => until(p, () => __duel.game.match.phase === 'over', null, 10000);
check('the match ends in both browsers on the kill with the last gun', (await over(a)) && (await over(b)));
let sa = await snap(a), sb = await snap(b);
check('the winner and loser agree on the result', sa.result && sa.result.won === true && !sa.result.forfeit && sb.result && sb.result.won === false, [sa.result, sb.result]);
check('final score is ' + N + ':2 on both sides', sa.score.me === N && sa.score.foe === 2 && sb.score.me === 2 && sb.score.foe === N, [sa.score, sb.score]);
check('matchEnd fired once on each side with the right flag', (await events(a, 'matchEnd')).map((e) => e.won).join() === 'true' && (await events(b, 'matchEnd')).map((e) => e.won).join() === 'false');
check('every round was played, each ending exactly once', (await events(a, 'roundEnd')).length === N + 2 && (await events(b, 'roundEnd')).length === N + 2 && sa.round === N + 2 && sb.round === N + 2);
check('the result screen shows on both, with the right words', (await a.isVisible('#result')) && (await b.isVisible('#result'))
  && (await text(a, '#res-title')) === 'Victory' && (await text(b, '#res-title')) === 'Defeat' && (await text(a, '#res-score')) === N + ' : 2' && (await text(b, '#res-score')) === '2 : ' + N, [await text(a, '#res-title'), await text(b, '#res-title'), await text(a, '#res-score'), await text(b, '#res-score')]);
check('the pause menu is not shown over the result', !(await a.isVisible('#pause')) && !(await b.isVisible('#pause')));
check('nobody can act on the result screen', !sa.canAct && !sb.canAct);

// ---- wins board ----
const row = async (p, name) => (await board(p)).find((r) => r.name === name);
check('the server\'s wins board shows the result', await (async () => { for (let i = 0; i < 20; i++) { const r = await row(a, 'Ada'); if (r && r.w === 1) return true; await sleep(250); } return false; })(), await board(a));
let rows = await board(b);
check('one win for Ada, one loss for Buck, counted once', rows.length === 2 && rows.find((r) => r.name === 'Ada').w === 1 && rows.find((r) => r.name === 'Ada').l === 0 && rows.find((r) => r.name === 'Buck').l === 1 && rows.find((r) => r.name === 'Buck').w === 0, rows);
check('the board marks which row is you', (await board(a)).find((r) => r.me).name === 'Ada' && rows.find((r) => r.me).name === 'Buck');

// ---- rematch: both must agree ----
check('rematch is offered to both', !(await a.isDisabled('#res-again')) && !(await b.isDisabled('#res-again')) && (await text(a, '#res-again')) === 'Rematch');
await b.click('#res-again');
check('the one who asked is told they are waiting', (await until(b, () => /Waiting for Ada/.test(document.getElementById('res-note').textContent))) && (await b.isDisabled('#res-again')));
check('the other is told a rematch is wanted', await until(a, () => /Buck wants a rematch/.test(document.getElementById('res-note').textContent), null, 5000), await text(a, '#res-note'));
await sleep(600);
check('one player asking does not start a match', (await snap(a)).phase === 'over' && (await snap(b)).phase === 'over');
await a.click('#res-again');
const fresh = (p) => until(p, () => { const m = __duel.game.match; return m.phase !== 'over' && m.round === 1 && m.score.me === 0 && m.score.foe === 0; }, null, 8000);
check('when both agree a fresh match starts over the same connection', (await fresh(a)) && (await fresh(b)));
sa = await snap(a); sb = await snap(b);
check('the link is still the open data channel and sides are unchanged', sa.linkOpen && sb.linkOpen && sa.me.side + sb.me.side === 1, [sa.me.side, sb.me.side]);
check('the result screen is gone', !(await a.isVisible('#result')) && !(await b.isVisible('#result')));

// B wins the rematch N:0
ok = true;
for (let i = 0; i < N && ok; i++) {
  ok = (await until(a, (r) => __duel.game.match.round === r, i + 1, 10000)) && (await until(b, (r) => __duel.game.match.round === r, i + 1, 10000)) && (await playRound(b, a, spots));
}
check('the rematch is played to the top of the ladder', ok && (await over(a)) && (await over(b)));
sa = await snap(a); sb = await snap(b);
check('B wins the rematch ' + N + ':0 on both screens', sb.result.won && !sa.result.won && sb.score.me === N && sa.score.foe === N && sa.score.me === 0, [sa.score, sb.score]);
check('the rematch reaches the wins board too (one win each)', await (async () => { for (let i = 0; i < 24; i++) { const r = await board(a); const x = r.find((v) => v.name === 'Ada'), y = r.find((v) => v.name === 'Buck'); if (x && y && x.w === 1 && x.l === 1 && y.w === 1 && y.l === 1) return true; await sleep(250); } return false; })(), await board(a));
check('the quiet invite used to make the rematch room was cleared', await b.evaluate(async () => { const l = __duel.game.lobby, r = await l.api.call({ op: 'hub', name: 'Buck', state: 'duel', since: 0 }); return r.invite === null; }));

// ---- back to the lobby ----
await a.click('#res-lobby');
check('the one who goes back sees the lobby with the board', (await until(a, () => !__duel.game.inMatch && !document.getElementById('lobby').classList.contains('hidden'))) && (await until(a, () => /Ada \(you\)/.test(document.getElementById('wins').textContent) && /Buck/.test(document.getElementById('wins').textContent), null, 8000)), await text(a, '#wins'));
check('the one still on the result screen is told the other has left, and rematch is off', (await until(b, () => /Ada has left/.test(document.getElementById('res-note').textContent), null, 5000)) && (await b.isDisabled('#res-again')), await text(b, '#res-note'));
check('that is not counted as another win', (await board(b)).find((r) => r.name === 'Buck').w === 1);
await b.click('#res-lobby');
check('no invite prompt is left over in either lobby', (await until(b, () => !__duel.game.inMatch)) && !(await a.isVisible('#invite')) && !(await b.isVisible('#invite')));

await env.finish();
