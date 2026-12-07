// Practice mode: rounds and scoring run in one browser with no network. The bot's brain is a
// separate module (game.bot / game.startBot / game.stopBot); here a stand-in records the hooks and
// "shoots" by spawning the opponent's bullets through the pistol's contract.
// Usage: node tools/tests/bot.mjs [port]
import { setup, check, until, sleep, snap, events, quick, recordEvents, findSpots, aim, fireOnce, waitPlay } from './lib.mjs';

const env = await setup(+process.argv[2] || 8815);
const text = (p, sel) => p.evaluate((s) => document.querySelector(s).textContent, sel);
const p = await env.player(''); // no name: practice must still work
await quick([p]);
await p.evaluate(() => { window.__hooks = []; __duel.game.startBot = () => __hooks.push('start'); __duel.game.stopBot = () => __hooks.push('stop'); });
let fetches = 0; p.on('request', (r) => { if (/\/api\/duel/.test(r.url())) fetches++; });
await recordEvents(p);
await p.click('#sandbox');
check('practice starts from the button without a name', await until(p, () => __duel.game.inMatch && __duel.game.match.mode === 'bot'));
let s = await snap(p);
check('the opponent is called "Bot (normal)" and this browser decides hits on it', s.foe.name === 'Bot (normal)' && (await p.evaluate(() => __duel.game.foe.authoritative === true && __duel.game.me.authoritative === true)));
check('the player is side 0 and the bot side 1, there is no link', s.me.side === 0 && s.foe.side === 1 && s.linkKind === null);
check('game.startBot was called once at the start', (await p.evaluate(() => __hooks.join())) === 'start');
check('round 1 begins with a countdown at the spawns', s.round === 1 && ['countdown', 'play'].includes(s.phase) && (await p.evaluate(() => { const g = __duel.game; return g.me.pos.distanceTo(g.world.spawns[0].pos) < 0.5 && g.foe.pos.distanceTo(g.world.spawns[1].pos) < 0.5; })));
check('the pointer was captured by the button click', await until(p, () => __duel.game.controller.input.locked === true, null, 3000));

const spots = await findSpots(p);
const N = await p.evaluate(() => __duel.game.match.ladder);   // guns on the ladder = kills needed
const gunsNow = () => p.evaluate(() => [__duel.game.me.gun, __duel.game.foe.gun]);
const put = () => p.evaluate((sp) => { const g = __duel.game; g.me.pos.set(...sp[0]); g.foe.pos.set(...sp[1]); g.foe.yaw = Math.PI; }, spots);

// The player wins a round by really shooting the bot twice.
async function winRound() {
  await until(p, () => ['countdown', 'play'].includes(__duel.game.match.phase), null, 8000);
  const r = await p.evaluate(() => __duel.game.match.round);
  await put(); await waitPlay(p);
  for (let i = 0; i < 10; i++) {
    if (await p.evaluate((rr) => __duel.game.match.round !== rr || !!__duel.game.match.outcome || __duel.game.match.phase === 'over', r)) break;
    await aim(p); await fireOnce(p);
    await until(p, () => __duel.game.time >= __duel.game.me.nextFireAt || __duel.game.match.phase !== 'play', null, 4000); await sleep(150);
  }
  return until(p, (rr) => { const m = __duel.game.match; return (m.round === rr && m.outcome === 'me') || m.round > rr || m.phase === 'over'; }, r, 8000);
}
// The bot wins a round: its bullets are spawned the way a bot module would (pistol.spawnRemote from the bot).
async function loseRound() {
  await until(p, () => ['countdown', 'play'].includes(__duel.game.match.phase), null, 8000);
  const r = await p.evaluate(() => __duel.game.match.round);
  await put(); await waitPlay(p);
  for (let i = 0; i < 6; i++) {
    if (await p.evaluate((rr) => __duel.game.match.round !== rr || !!__duel.game.match.outcome || __duel.game.match.phase === 'over', r)) break;
    await p.evaluate(() => { const g = __duel.game, o = g.foe.pos.clone(); o.y += 1.3; const d = g.me.pos.clone(); d.y += 1.0; d.sub(o).normalize(); o.addScaledVector(d, 0.6); g.pistol.spawnRemote({ o: o.toArray(), d: d.toArray() }, g.foe); });
    await sleep(350);
  }
  return until(p, (rr) => { const m = __duel.game.match; return (m.round === rr && m.outcome === 'foe') || m.round > rr || m.phase === 'over'; }, r, 5000);
}

check('both start on gun 1', (await gunsNow()).join() === '0,0', await gunsNow());
check('shooting the bot twice wins round 1', await winRound());
await until(p, () => __duel.game.me.emote || __duel.game.match.round > 1, null, 3000); // the emote starts a moment after the kill
s = await snap(p);
check('score 1:0, the bot is down, the player emotes and does not spectate', s.score.me === 1 && s.score.foe === 0 && (s.round > 1 || (!s.foe.alive && s.me.emote && !s.spectating)), s);
check('hit events and a hit marker for the bot', (await events(p, 'hit')).filter((e) => e.victim === 'foe').length === 2);
await until(p, () => __duel.game.match.round === 2, null, 8000);
check('the kill moved the player to gun 2 for round 2; the bot stays on gun 1', (await gunsNow()).join() === '1,0', await gunsNow());
check('the bot wins round 2 with its own bullets', await loseRound());
await until(p, () => __duel.game.match.spectating() || __duel.game.match.round > 2, null, 3000); // the view stays on the fall for a moment first
s = await snap(p);
check('score 1:1; the player was hit twice and spectates while down', s.score.me === 1 && s.score.foe === 1 && (await events(p, 'hit')).filter((e) => e.victim === 'me').length === 2 && (s.round > 2 || (s.spectating && s.foe.emote)), s);
check('round 3 starts with everyone up at full health', await until(p, () => { const g = __duel.game; return g.match.round === 3 && g.me.alive && g.foe.alive && g.me.hp === __duel.CFG.HITS_TO_KILL && g.foe.hp === __duel.CFG.HITS_TO_KILL && !g.me.emote && !g.foe.emote; }, null, 8000));
check('in round 3 both hold gun 2: the bot climbs the same ladder', (await gunsNow()).join() === '1,1', await gunsNow());
// (a round that takes more shots than expected on a busy machine is simply carried on with)
const myScore = () => p.evaluate(() => __duel.game.match.score.me);
for (let guard = 0; guard < 3 * N && (await myScore()) < N - 1; guard++) await winRound();
check('the player wins rounds up to the last gun', (await myScore()) === N - 1, await myScore());
await until(p, (n) => __duel.game.match.round === n + 1 || __duel.game.match.phase === 'over', N, 8000);
s = await snap(p);
check('one kill short of the ladder the match goes on, the player holding the last gun', s.phase !== 'over' && s.score.me === N - 1 && s.me.gun === N - 1 && s.foe.gun === 1, s);
check('a kill with the last gun', await winRound());
check('ends the match', await until(p, () => __duel.game.match.phase === 'over', null, 8000));
s = await snap(p);
check('result: won ' + N + ':1, with matchEnd {won: true}', s.result && s.result.won && s.score.me === N && s.score.foe === 1 && (await events(p, 'matchEnd')).map((e) => e.won).join() === 'true', s);
check('game.stopBot was called when the match ended', (await p.evaluate(() => __hooks.join())) === 'start,stop');
check('the result screen offers "Play again"', (await p.isVisible('#result')) && (await text(p, '#res-again')) === 'Play again' && (await text(p, '#res-title')) === 'Victory' && /outdrew Bot/.test(await text(p, '#res-sub')));
check('the pointer is released for the result screen', await p.evaluate(() => !document.pointerLockElement));
await p.click('#res-again');
check('"Play again" starts a fresh match straight away, both back on gun 1', await until(p, () => { const g = __duel.game, m = g.match; return m.phase !== 'over' && m.round === 1 && m.score.me === 0 && m.score.foe === 0 && g.me.gun === 0 && g.foe.gun === 0; }, null, 5000));
check('the bot hooks ran again for the new match', (await p.evaluate(() => __hooks.join())) === 'start,stop,start');

// the pause menu, then leaving
await p.evaluate(() => document.exitPointerLock());
check('with the pointer free the pause menu shows', (await until(p, () => !document.getElementById('pause').classList.contains('hidden'), null, 3000)) && /Paused|Click to play/.test(await text(p, '#pause h2')));
await p.click('#pause-resume');
check('Resume captures the pointer and hides the menu', await until(p, () => __duel.game.controller.input.locked && document.getElementById('pause').classList.contains('hidden'), null, 3000));
await p.evaluate(() => document.exitPointerLock()); await until(p, () => !document.getElementById('pause').classList.contains('hidden'));
await p.evaluate(() => { const v = document.getElementById('vol'); v.value = '0.35'; v.dispatchEvent(new Event('input')); const s2 = document.getElementById('sens'); s2.value = '1.5'; s2.dispatchEvent(new Event('input')); });
check('volume and sensitivity are saved in dustdraw.v1', await p.evaluate(() => { const s2 = JSON.parse(localStorage.getItem('dustdraw.v1')); return s2.vol === 0.35 && s2.sens === 1.5; }));
await p.click('#pause-leave');
check('leaving returns to the lobby and stops the bot', (await until(p, () => !__duel.game.inMatch && !document.getElementById('lobby').classList.contains('hidden'))) && (await p.evaluate(() => __hooks.join())) === 'start,stop,start,stop');
check('the in-match display is hidden in the lobby', await until(p, () => document.getElementById('hud').classList.contains('hidden') && !document.body.classList.contains('playing')));
check('practice never asked the server to record a result', await p.evaluate(async () => (await __duel.game.lobby.api.call({ op: 'board' })).rows.length === 0));

await env.finish();
