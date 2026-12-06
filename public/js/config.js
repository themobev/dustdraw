// The shared tunables. Numbers that belong to one module are in the TUNE block at the top of that module:
//   controller.js  mouse, movement, camera, recoil recovery, shake      pistol.js  aiming rules, tracer, flash
//   character.js   animation                                            match.js   netcode, emote delay
//   hud.js         banners, cue timing, UI scale                        audio.js   levels      world.js  map, light
export const CFG = {
  // (There is no "rounds to win": a match is the gun ladder in guns.js, one kill per gun, a kill with the last one wins.)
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

  // Jump and air dash (controller.js and bot.js both move by these).
  JUMP_HEIGHT: 1.15,       // metres a jump lifts the feet. 1.15 just clears a low bale (1.1 m), the barrels, the trough and
                           //   the furniture; below 1.05 the low bales can no longer be climbed (and nothing taller reached)
  GRAVITY: 22,             // m/s^2 on players (a jump lasts ~0.65 s; real gravity felt floaty at this camera distance)
  AIR_CONTROL: 0.35,       // fraction of the ground acceleration available in the air
  AIR_DRAG: 0.08,          // fraction of the ground deceleration applied in the air when no direction is held
  AIR_DASH_GRAVITY: 0.35,  // fraction of gravity felt during the 0.16 s of an air dash (1 = no help; 0 would be a hover)
  AIR_DASH_VY: 0.4,        // fraction of the vertical speed kept when an air dash begins (flattens the arc a little)
  // One jump per time on the ground, no double jump. The dash works in the air too, on the same cooldown, at most
  // once per airtime.

  // Everything about the guns (time between shots, bullet speed, drop, range, recoil, moving spread) is per gun:
  // see the table in guns.js. How the kick is applied and how much settles back is in controller.js TUNE.

  NET_HZ: 20,
  TINTS: [0xb5412f, 0x2f6fb5], // bandana colour for the 'offer' and 'answer' player
};
