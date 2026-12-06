// The shared tunables. Numbers that belong to one module are in the TUNE block at the top of that module:
//   controller.js  mouse, movement, camera, recoil recovery, shake      pistol.js  aiming rules, tracer, flash
//   character.js   animation                                            match.js   netcode, emote delay
//   hud.js         banners, cue timing, UI scale                        audio.js   levels      world.js  map, light
export const CFG = {
  ROUNDS_TO_WIN: 5,
  HITS_TO_KILL: 2,
  END_SECONDS: 3,          // loser spectates the winner's emote this long
  COUNTDOWN_SECONDS: 2,    // look-only pause before each round
  SPAWN_PROTECT: 1,        // seconds after a round starts during which hits do not count

  PLAYER_RADIUS: 0.38,     // movement collision
  PLAYER_HEIGHT: 1.8,
  HIT_RADIUS: 0.42,        // bullet hit cylinder
  EYE_HEIGHT: 1.5,         // camera pivot height above the feet
  WALK_SPEED: 5.2,
  DASH_SPEED: 17,
  DASH_TIME: 0.16,
  DASH_COOLDOWN: 1.6,

  FIRE_COOLDOWN: 1.0,      // seconds between shots
  BULLET_SPEED: 110,       // m/s; the street is ~32 m between house fronts, so a shot takes up to ~0.3 s to arrive
  BULLET_RANGE: 90,        // metres before a bullet that hit nothing is dropped
  // Recoil. How the kick is applied and how much of it settles back by itself is in controller.js TUNE
  // (KICK_RATE, RECOVER_PITCH, RECOVER_YAW, RECOVER_RATE); screen shake per shot is pistol.js TUNE.SHAKE_FIRE.
  RECOIL_PITCH: 0.11,      // radians of upward camera kick per shot (6.3 degrees; ~72% of it settles back)
  RECOIL_YAW: 0.045,       // radians: each shot also kicks sideways by a random amount up to this, either way
                           // (2.6 degrees; half settles back, so the view ends up to ~0.55 m off at 25 m)

  NET_HZ: 20,
  TINTS: [0xb5412f, 0x2f6fb5], // bandana colour for the 'offer' and 'answer' player
};
