// What happens when the opponent disappears: closing the page mid-match, going silent, and a
// connection that can never be made.
// Usage: node tools/tests/forfeit.mjs [port]
import { setup, check, until, sleep, snap, events, quick, queueTogether, findSpots, playRound } from './lib.mjs';

const env = await setup(+process.argv[2] || 8818);
const text = (p, sel) => p.evaluate((s) => document.querySelector(s).textContent, sel);
const board = (p) => p.evaluate(async () => (await __duel.game.lobby.api.call({ op: 'board' })).rows);

// ---- the opponent closes the page mid-match ----
{
  const a = await env.player('Ada'), b = await env.player('Buck');
  await quick([a, b]);
  check('connected through the queue', await queueTogether(a, b));
  const spots = await findSpots(a);
  check('B takes a round first', await playRound(b, a, spots));
  await until(a, () => __duel.game.match.round === 2 && __duel.game.match.phase === 'play', null, 10000);
  const t0 = Date.now();
  await b.context().close(); // the page goes away without pressing anything
  check('the remaining player wins by forfeit', await until(a, () => __duel.game.match.phase === 'over', null, 30000));
  const s = await snap(a), took = Date.now() - t0;
  check('it is a forfeit win although the score was 0:1', s.result && s.result.won && s.result.forfeit && s.score.me === 0 && s.score.foe === 1, s);
  console.log('      forfeit noticed after ' + took + ' ms (reason: ' + (s.result && s.result.why) + ')');
  check('the message is in plain words', /Buck (left|dropped out of) the match, so the win is yours\./.test(await text(a, '#res-sub')), await text(a, '#res-sub'));
  check('matchEnd fired with won = true', (await events(a, 'matchEnd')).map((e) => e.won).join() === 'true');
  check('rematch is not offered', await a.isDisabled('#res-again'));
  check('the forfeit counts on the wins board', await (async () => { for (let i = 0; i < 20; i++) { const r = (await board(a)).find((v) => v.name === 'Ada'); if (r && r.w === 1) return true; await sleep(250); } return false; })(), await board(a));
  await a.click('#res-lobby');
  check('back in the lobby afterwards', await until(a, () => !__duel.game.inMatch && !document.getElementById('lobby').classList.contains('hidden')));
  await a.context().close();
}

// ---- the opponent goes silent (connection up, nothing arriving) ----
{
  const a = await env.player('Cora'), b = await env.player('Dell');
  check('second pair connected', await queueTogether(a, b));
  await until(a, () => __duel.game.match.phase === 'play', null, 10000);
  await b.evaluate(() => { __duel.game.match.link.send = () => false; }); // B stops sending anything at all
  const t0 = Date.now();
  await sleep(4000);
  check('four seconds of silence is not yet a forfeit', (await snap(a)).phase !== 'over');
  check('about nine seconds of silence is', await until(a, () => __duel.game.match.phase === 'over', null, 12000));
  const took = Date.now() - t0, s = await snap(a);
  check('it took roughly nine seconds', took > 7000 && took < 13000, took);
  check('the silent player forfeits', s.result && s.result.won && s.result.forfeit && s.result.why === 'silent' && /dropped out/.test(await text(a, '#res-sub')), s.result);
  await a.context().close(); await b.context().close();
}

// ---- the opponent navigates away (the page gets a chance to say goodbye) ----
{
  const a = await env.player('Gus'), b = await env.player('Hal');
  check('third pair connected', await queueTogether(a, b));
  await until(a, () => __duel.game.match.phase === 'play', null, 10000);
  const t0 = Date.now();
  await b.goto('about:blank');
  check('the remaining player is told at once', await until(a, () => __duel.game.match.phase === 'over', null, 4000), Date.now() - t0);
  const s = await snap(a);
  check('it says the opponent left', s.result && s.result.won && s.result.forfeit && s.result.why === 'left' && /Hal left the match/.test(await text(a, '#res-sub')), s.result);
  await a.context().close(); await b.context().close();
}

// ---- a player whose page stops drawing (as a background tab does) is NOT treated as gone ----
{
  const a = await env.player('Ida'), b = await env.player('Jeb', { noPump: true });
  check('fourth pair connected', await queueTogether(a, b));
  // Stop B's frame loop entirely: from here on only timers run in B, as in a hidden tab.
  await b.evaluate(() => { window.requestAnimationFrame = () => 0; });
  await sleep(300);
  const frozen = await b.evaluate(() => __duel.game.time);
  await sleep(11000);
  const sa = await snap(a), sb = await snap(b);
  check('B\'s frame loop really is stopped', (await b.evaluate(() => __duel.game.time)) === frozen);
  check('after 11 s without frames the match is still on for both', sa.phase !== 'over' && sb.phase !== 'over' && sa.inMatch && !sa.peerGone && !sb.peerGone, [sa.phase, sb.phase]);
  check('B\'s round timer ran without frames (countdown finished)', sb.phase === 'play', sb.phase);
  await b.evaluate(() => { __duel.game.me.pos.x += 2; });
  const want = (await snap(b)).me.pos;
  check('B\'s state updates still reach A from the timer', await until(a, (w) => Math.abs(__duel.game.foe.pos.x - w[0]) < 0.1, want, 4000), [want, (await snap(a)).foe.pos]);
  await a.context().close(); await b.context().close();
}

// ---- a direct connection that cannot be made ----
{
  // Both browsers get a WebRTC that never produces a channel, as on a network that blocks it.
  const broken = () => { window.RTCPeerConnection = undefined; };
  const mk = async (name) => { const p = await env.player(name, { noPump: true }); return p; };
  const a = await mk('Eli'), b = await mk('Fay');
  for (const p of [a, b]) await p.evaluate(broken);
  await a.click('#find'); await sleep(300); await b.click('#find');
  const said = (p) => until(p, () => /Could not make a direct connection/.test(document.getElementById('status').textContent), null, 60000);
  check('a failed connection is explained in plain words to both', (await said(a)) && (await said(b)), [await text(a, '#status'), await text(b, '#status')]);
  check('both are back in an idle lobby and can try again', !(await snap(a)).inMatch && (await a.isVisible('#find')) && !(await a.isDisabled('#find')) && (await b.isVisible('#find')));
}

await env.finish();
