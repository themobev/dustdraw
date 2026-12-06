// Dustdraw: wires the modules together and runs the frame loop. Each module's contract is
// documented at the top of its file; shared player state is in state.js, tunables in config.js.
import * as THREE from 'three';
import { CFG } from './config.js';
import { makePlayer } from './state.js';
import { buildWorld } from './world.js';
import { createCharacter } from './character.js';
import { createController } from './controller.js';
import { createPistol } from './pistol.js';
import { createAudio } from './audio.js';
import { createMatch } from './match.js';
import { createLobby } from './lobby.js';
import { createHud } from './hud.js';
import { createBot } from './bot.js';
import { gunOf } from './guns.js';

const TUNE = {
  STEP_EVERY: 2.1,        // metres of travel between footfall sounds
  MAX_PIXEL_RATIO: 2,     // never render at more than this many device pixels per CSS pixel
  MAX_PIXELS: 4.2e6,      // ... nor more than this many pixels in all (a 4K or "retina" laptop screen is scaled down to it)
  HIDDEN_CATCHUP: 1.5,    // seconds of simulation at most per timer tick while the tab is hidden
};

// Without WebGL there is no game: say so instead of leaving a blank page.
function fatal(text) {
  const el = document.getElementById('fatal');
  if (el) { el.querySelector('p').textContent = text; el.classList.remove('hidden'); }
  const lobby = document.getElementById('lobby'); if (lobby) lobby.classList.add('hidden');
}

const canvas = document.getElementById('view');
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
} catch (e) {
  fatal('Dustdraw needs WebGL, and this browser could not start it. Try a current version of Chrome, Firefox, Edge or Safari, and check that hardware acceleration is switched on.');
  throw e;
}
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(68, 1, 0.08, 300);

const handlers = {};
const game = {
  THREE, CFG, renderer, scene, camera,
  time: 0,            // seconds of game time; every timestamp in player state uses this clock
  inMatch: false,     // false while the lobby is showing
  me: makePlayer('me'), foe: makePlayer('foe'),
  bot: null,          // set to { update(dt) } while playing the practice bot
  // Events: shot {who, shot} | hit {victim, info} | countdown {round} | roundStart {round} |
  //   roundEnd {winner, loser, draw, round} | matchEnd {won} | dash {who} | chat {who, text} |
  //   jump {who} | land {who, speed} | promote {who, from, to}
  on(name, fn) { (handlers[name] || (handlers[name] = [])).push(fn); },
  // One listener failing must not stop the others (or whoever emitted the event) from doing their part.
  emit(name, data) { const list = handlers[name]; if (list) for (let i = 0; i < list.length; i++) { try { list[i](data || {}); } catch (e) { report(e); } } },
};
game.world = buildWorld(scene, game);
game.audio = createAudio(game);
game.sfx = (name, opts) => game.audio.play(name, opts);
game.chars = { me: createCharacter(), foe: createCharacter() };
scene.add(game.chars.me.group, game.chars.foe.group);
game.controller = createController(game);
game.pistol = createPistol(game);
game.match = createMatch(game);
game.hud = createHud(game);
game.lobby = createLobby(game);
game.pistol.onHit = (victim, info) => game.match.playerHit(victim, info);
// A shot has left a gun (at once, or after its ignition delay): my own kicks the view and is sent to the opponent.
game.pistol.onShot = (who, shot) => {
  if (who === game.me) { const r = gunOf(who).recoil; game.controller.addRecoil(r[0], (Math.random() - 0.5) * 2 * r[1]); game.match.localShot(shot); }
  game.emit('shot', { who, shot });
};
game.pistol.onFuse = (who) => { if (who === game.me) game.match.localFuse(); };
const bot = createBot(game);
game.startBot = () => { bot.start(); game.bot = bot; };   // called by match.js when a practice match begins
game.stopBot = () => { game.bot = null; bot.stop(); };
game.setBotLevel = (name) => bot.setLevel(name);          // 'easy' | 'normal' | 'hard'; returns the level now in force

// Footsteps, jump, landing and dash sounds for both players (the local player's are centred, the opponent's are positioned).
const feet = { me: { d: 0, x: 0, z: 0, dash: 0, air: false, opts: undefined }, foe: { d: 0, x: 0, z: 0, dash: 0, air: false, opts: { pos: game.foe.pos } } };
function footsteps(p) {
  const f = feet[p.id], moved = Math.hypot(p.pos.x - f.x, p.pos.z - f.z);
  f.x = p.pos.x; f.z = p.pos.z;
  if (p.dashT > 0 && f.dash <= 0 && p.alive) game.sfx('dash', f.opts);
  f.dash = p.dashT;
  const air = p.grounded === false;
  if (air !== f.air && p.alive && moved <= 3) { if (!air) game.sfx('land', f.opts); else if (p.vy > 1) game.sfx('jump', f.opts); }
  f.air = air;
  if (!p.alive || moved > 3 || p.dashT > 0 || air) { f.d = 0; return; } // dead, teleported, mid-dash or off the ground
  f.d += moved;
  if (f.d >= TUNE.STEP_EVERY) { f.d = 0; game.sfx('step', f.opts); }
}

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  if (!(w > 0 && h > 0)) return;
  const ratio = Math.min(window.devicePixelRatio || 1, TUNE.MAX_PIXEL_RATIO, Math.sqrt(TUNE.MAX_PIXELS / (w * h)));
  renderer.setPixelRatio(Math.max(0.5, ratio));
  renderer.setSize(w, h, false); camera.aspect = w / h; camera.updateProjectionMatrix();
}
window.addEventListener('resize', resize); resize();

// A trigger that was already held down when the round began must be let go before it fires, so nobody starts a
// round with a shot they did not mean (holding it after that re-fires as soon as the pistol is ready, as before).
let staleTrigger = false;
game.on('roundStart', () => { staleTrigger = !!game.controller.input.fire; });

function tryFire() { game.pistol.fire(game.me, game.controller.aim || game.controller.aimRay()); }   // (what follows a shot: pistol.onShot above)

// ---- the frame, in stages. Each stage is guarded on its own: an error in one (say the HUD) is reported once
// and the rest of the frame, and every later frame, still runs. ----
const reported = new Set();
function report(e) {
  const key = String((e && e.stack) || e).split('\n').slice(0, 2).join(' '); // the message and where it was thrown
  if (reported.has(key) || reported.size > 20) return;
  reported.add(key); console.error('Dustdraw: error in the frame loop (the game carries on):', e);
}
let DT = 0;
const idle = { yaw: 0 };
const stages = [
  function rounds() { game.match.update(DT); },
  function play() {
    if (!game.inMatch) return;
    const { me, foe, match, controller, pistol } = game;
    const act = match.canAct();
    controller.update(DT, me, act);
    if (!controller.input.fire) staleTrigger = false;
    if (act && controller.input.fire && !staleTrigger) tryFire();
    if (game.bot) game.bot.update(DT);
    pistol.update(DT);
    footsteps(me); footsteps(foe);
  },
  function characters() {
    const { me, foe, chars } = game;
    chars.me.group.visible = chars.foe.group.visible = game.inMatch;
    chars.me.update(DT, game.time, me); chars.foe.update(DT, game.time, foe);
    chars.me.group.updateMatrixWorld(true); chars.foe.group.updateMatrixWorld(true);
    chars.me.getMuzzle(me.muzzle); chars.foe.getMuzzle(foe.muzzle);
  },
  function view() {
    const { match, controller } = game;
    if (game.inMatch) controller.updateCamera(DT, match.spectating() ? game.foe : game.me, match.spectating());
    else { // lobby backdrop: slow drift over the street
      idle.yaw = game.time * 0.05;
      camera.position.set(Math.sin(idle.yaw) * 6, 4.5, Math.cos(idle.yaw) * 6); camera.lookAt(0, 1.2, 0);
    }
  },
  function world() { game.world.update(DT, game.time); },
  function sound() { game.audio.update(DT); },
  function hud() { game.hud.update(DT); },
];
function step(dt) {
  game.time += dt; DT = dt;
  for (let i = 0; i < stages.length; i++) { try { stages[i](); } catch (e) { report(e); } }
}

let last = performance.now();
function frame(now) {
  requestAnimationFrame(frame); // first, so nothing below can stop the loop
  const dt = Math.min(0.05, Math.max(0, (now - last) / 1000)); last = now;
  step(dt);
  try { renderer.render(scene, camera); } catch (e) { report(e); }
}
requestAnimationFrame(frame);

// A hidden tab gets no animation frames, but the duel goes on: the opponent's bullets must still fly (and be able
// to hit) and round timers must still turn over. So while hidden, the simulation is stepped from a timer instead
// (browsers slow such timers to about one a second, hence the catch-up loop). Nothing is drawn.
let hiddenLast = 0;
setInterval(() => {
  if (!document.hidden || !game.inMatch) { hiddenLast = 0; return; }
  const now = performance.now(); if (!hiddenLast) hiddenLast = now;
  let owed = Math.min(TUNE.HIDDEN_CATCHUP, (now - hiddenLast) / 1000); hiddenLast = now;
  while (owed > 1e-3) { const dt = Math.min(0.05, owed); step(dt); owed -= dt; }
}, 100);

// For scripted tests and debugging in the console.
window.__duel = { game, step, CFG, TUNE };
