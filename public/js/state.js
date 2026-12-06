// The shape every module agrees on for a player. Local player and opponent both use it.
import * as THREE from 'three';
import { CFG } from './config.js';

export function makePlayer(id) {
  return {
    id,                      // 'me' | 'foe'
    name: '',
    side: 0,                 // 0 or 1: which house / spawn / tint
    authoritative: id === 'me', // true when this browser decides hits on this player (me, or the bot)
    pos: new THREE.Vector3(),   // feet, world space; ground is y = 0
    yaw: 0,                  // radians; 0 looks down -Z, positive turns left. forward = (-sin yaw, 0, -cos yaw)
    pitch: 0,                // radians; positive looks up
    speed: 0,                // current horizontal speed in m/s (drives the walk animation)
    moveX: 0, moveZ: 0,      // current horizontal velocity, world space
    hp: CFG.HITS_TO_KILL,
    alive: true,
    vy: 0,                   // vertical speed, m/s (positive up)
    grounded: true,          // standing on the ground or on top of something (false while jumping or falling)
    airDashed: false,        // the one air dash of this airtime has been used
    gun: 0,                  // index into GUNS (guns.js): how far up the ladder this player is. Set by match.js
    spread: 0,               // radians: how far off the dot the next shot may go (0 for guns that are always true)
    fuseAt: -99,             // game.time the trigger of a delayed gun was last pulled (drives its animation)
    dashT: 0,                // > 0 while dashing
    dashCd: 0,               // seconds until dash is ready
    nextFireAt: 0,           // game.time when the gun is ready again
    shotAt: -99,             // game.time stamps that drive animation
    hitAt: -99,
    diedAt: -99,
    emote: false,            // true while doing the win emote
    hand: 1,                 // which hand holds the revolver: 1 right, -1 left. The local player's follows the camera
                             // shoulder (controller.js); the opponent's arrives over the network (match.js)
    protectedUntil: 0,
    muzzle: new THREE.Vector3(), // world position of the gun barrel tip, refreshed every frame by main.js
  };
}

export function placeAtSpawn(p, spawn) {
  p.pos.copy(spawn.pos); p.yaw = spawn.yaw; p.pitch = 0; p.speed = 0; p.moveX = p.moveZ = 0;
  p.hp = CFG.HITS_TO_KILL; p.alive = true; p.dashT = 0; p.dashCd = 0; p.emote = false;
  p.vy = 0; p.grounded = true; p.airDashed = false; p.spread = 0; p.fuseAt = -99;
  p.shotAt = p.hitAt = p.diedAt = -99;
}

export function lookDir(yaw, pitch, out) {
  const c = Math.cos(pitch);
  return out.set(-Math.sin(yaw) * c, Math.sin(pitch), -Math.cos(yaw) * c);
}
