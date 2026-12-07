// The lobby: identity, who is online, lobby chat, invites (decline and accept), cancelling the
// queue, and what happens when the server function is missing.
// Usage: node tools/tests/lobby.mjs [port]
import { setup, check, until, sleep, snap } from './lib.mjs';

const env = await setup(+process.argv[2] || 8815);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const text = (p, sel) => p.evaluate((s) => document.querySelector(s).textContent, sel);
const stored = (p, key = 'dustdraw.v1') => p.evaluate((k) => JSON.parse(localStorage.getItem(k)), key);

// ---- identity ----
const nobody = await env.player('');
check('a fresh browser gets a generated player id and no name', UUID.test((await stored(nobody)).pid) && (await stored(nobody)).name === '');
check('without a name, "Find a match" is disabled and practice is not', (await nobody.isDisabled('#find')) && !(await nobody.isDisabled('#sandbox')));
check('the lobby explains that a name is needed', /name/i.test(await text(nobody, '#status')), await text(nobody, '#status'));
await nobody.fill('#name', '  Calamity   Jane  ');
check('the name is trimmed, single-spaced and saved', (await stored(nobody)).name === 'Calamity Jane', (await stored(nobody)).name);
check('the name box takes at most 20 characters', (await nobody.getAttribute('#name', 'maxlength')) === '20');
check('with a name, "Find a match" is enabled', await until(nobody, () => !document.getElementById('find').disabled, null, 5000));
await nobody.context().close();

const oldPid = '11111111-2222-4333-8444-555555555555', oldRaw = JSON.stringify({ name: 'Old Hand', pid: oldPid, dread: 3, vol: 0.2 });
const vet = await env.player('', { storage: { 'lanternfall.v1': oldRaw } });
check('name and id are adopted from the older game on first visit', (await stored(vet)).name === 'Old Hand' && (await stored(vet)).pid === oldPid, await stored(vet));
check('the name box shows the adopted name', (await vet.inputValue('#name')) === 'Old Hand');
await vet.fill('#name', 'New Hand');
check('the older game\'s saved data is never written to', (await vet.evaluate(() => localStorage.getItem('lanternfall.v1'))) === oldRaw);
await vet.reload(); await vet.waitForFunction(() => window.__duel && window.__duel.game.lobby);
check('Dustdraw keeps its own name afterwards', (await stored(vet)).name === 'New Hand' && (await stored(vet)).pid === oldPid && (await vet.inputValue('#name')) === 'New Hand');
await vet.context().close();

// ---- who is online, chat ----
const a = await env.player('Ada'), b = await env.player('Buck');
const sees = (p, name) => until(p, (n) => [...document.querySelectorAll('#online > div')].some((d) => d.textContent.includes(n)), name, 20000);
check('each player sees the other in the online list', (await sees(a, 'Buck')) && (await sees(b, 'Ada')));
check('a player does not list themselves', !(await a.evaluate(() => [...document.querySelectorAll('#online > div')].some((d) => d.textContent.includes('Ada')))));
check('players in the lobby are reported as "camp" and can be invited', await a.evaluate(() => __duel.game.lobby.hub.online.every((u) => u.state === 'camp') && !!document.querySelector('#online button')));
await a.fill('#chatin', 'anyone for a duel?'); await a.press('#chatin', 'Enter');
const chatSeen = (p) => until(p, () => [...document.querySelectorAll('#chatlog div')].some((d) => d.textContent === 'Ada: anyone for a duel?'), null, 20000);
check('lobby chat appears for the other player', await chatSeen(b));
check('lobby chat appears for the sender too', await chatSeen(a));
check('typing in the lobby did not press game keys', await a.evaluate(() => Object.values(__duel.game.controller.input.keys).every((v) => !v)));

// ---- queue then cancel ----
await a.click('#find');
check('queueing shows a status and a cancel button', (await until(a, () => /Looking/.test(document.getElementById('status').textContent))) && (await a.isVisible('#cancel')) && !(await a.isVisible('#find')));
await a.click('#cancel');
check('cancel returns to the idle lobby', (await a.isVisible('#find')) && !(await a.isVisible('#cancel')));
await sleep(2500);
await b.click('#find'); await sleep(4500);
check('a cancelled player is not matched', !(await snap(a)).inMatch && !(await snap(b)).inMatch);
await b.click('#cancel');

// ---- invite: decline ----
// (players who closed their page a moment ago can still be listed, so the button is picked by name)
const inviteButton = (name) => `#online div:has(span:text-is("${name}")) button`;
await a.click(inviteButton('Buck'));
check('the inviter is told they are waiting', await until(a, () => /Waiting for Buck/.test(document.getElementById('status').textContent)));
check('the invited player gets a prompt naming the inviter', (await until(b, () => !document.getElementById('invite').classList.contains('hidden'), null, 20000)) && /Ada/.test(await text(b, '#invite-text')), await text(b, '#invite-text'));
await b.click('#inv-no');
check('declining hides the prompt', await b.evaluate(() => document.getElementById('invite').classList.contains('hidden')));
check('the inviter is told the invite was declined', await until(a, () => /Buck declined/.test(document.getElementById('status').textContent), null, 10000), await text(a, '#status'));
check('nobody is in a match after a decline', !(await snap(a)).inMatch && !(await snap(b)).inMatch && !(await a.isVisible('#cancel')));
await sleep(1500);
check('the declined invite does not come back', await b.evaluate(() => document.getElementById('invite').classList.contains('hidden')));

// ---- invite: accept ----
await b.click(inviteButton('Ada'));
check('the second invite arrives', await until(a, () => !document.getElementById('invite').classList.contains('hidden'), null, 20000));
await a.click('#inv-yes');
const inNet = (p) => until(p, () => __duel.game.inMatch && __duel.game.match.mode === 'net', null, 30000);
check('accepting an invite connects both players', (await inNet(a)) && (await inNet(b)));
const sa = await snap(a), sb = await snap(b);
check('the data channel is open on both sides', sa.linkOpen && sb.linkOpen && sa.linkKind === 'webrtc');
check('the inviter is the "offer" player (side 0), the invited player side 1', sb.me.side === 0 && sa.me.side === 1, [sa.me.side, sb.me.side]);
check('names crossed over', (await until(a, () => __duel.game.foe.name === 'Buck')) && (await until(b, () => __duel.game.foe.name === 'Ada')));

// a third player sees them as busy
const c = await env.player('Cole');
check('others see both as in a duel, with no invite button', await until(c, () => { const rows = [...document.querySelectorAll('#online > div')].filter((r) => /Ada|Buck/.test(r.textContent)); return rows.length === 2 && rows.every((r) => /in a duel/.test(r.textContent) && !r.querySelector('button')); }, null, 20000), await text(c, '#online'));

// leaving from the menu returns to the lobby and tells the opponent
await a.evaluate(() => { if (document.pointerLockElement) document.exitPointerLock(); });
check('with the pointer free, the menu with "Leave the match" shows', await until(a, () => !document.getElementById('pause').classList.contains('hidden'), null, 5000));
await a.click('#pause-leave');
check('leaving returns the leaver to the lobby', await until(a, () => !__duel.game.inMatch && !document.getElementById('lobby').classList.contains('hidden')));
check('the other player wins by forfeit and is told the opponent left', (await until(b, () => __duel.game.match.phase === 'over', null, 5000)) && /Ada left the match/.test(await text(b, '#res-sub')), await text(b, '#res-sub'));
await b.click('#res-lobby');
check('"Back to the lobby" works', await until(b, () => !__duel.game.inMatch && !document.getElementById('lobby').classList.contains('hidden')));
check('both show as available again', await until(c, () => { const rows = [...document.querySelectorAll('#online > div')].filter((r) => /Ada|Buck/.test(r.textContent)); return rows.length === 2 && rows.every((r) => !!r.querySelector('button')); }, null, 20000), await text(c, '#online'));
await a.screenshot({ path: process.env.SHOTS ? process.env.SHOTS + '/lobby.png' : undefined }).catch(() => {});

// ---- no server function ----
const lone = await env.player('Lone', { route: (page) => page.route('**/api/duel', (r) => r.fulfill({ status: 404, body: 'not found' })) });
check('with no server function the lobby says online duels are unavailable', await until(lone, () => /unavailable/i.test(document.getElementById('status').textContent), null, 8000), await text(lone, '#status'));
check('"Find a match" is disabled then', await lone.isDisabled('#find'));
await lone.click('#sandbox');
check('practice still works there', await until(lone, () => __duel.game.inMatch && __duel.game.match.mode === 'bot'));
await lone.screenshot({ path: process.env.SHOTS ? process.env.SHOTS + '/practice-start.png' : undefined }).catch(() => {});

await env.finish();
