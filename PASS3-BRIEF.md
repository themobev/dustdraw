# Dustdraw — shared brief, pass 3 (gun ladder, jump, graphics/performance)

## The game today
Dustdraw is a finished, playable 1v1 over-the-shoulder third-person cowboy duel for the browser, in the repo
`/home/user/dustdraw` (branch `main`, commit `8dd55f8`). The owner has played it and likes it, in particular how the
over-the-shoulder camera makes aiming "the perfect amount harder". Do not change that feel except where asked.

- `public/` is the site (no build step, ES modules, three.js r187 vendored in `public/vendor/`, `import * as THREE from 'three'`).
- `public/js/`: `main.js` (creates everything, frame loop, `game` object and event bus), `config.js` (`CFG`), `state.js`
  (player state), `physics.js`, `controller.js` (input, movement, camera), `pistol.js` + `audio.js` (firing, bullets,
  tracers, hits, all synthesised sound), `world.js` (map, lighting, dust, colliders, `nav`), `character.js` (procedural
  cowboy + animation), `match.js` / `net.js` / `lobby.js` / `hud.js` / `settings.js` (rounds, WebRTC, lobby, HUD),
  `bot.js` (practice bot).
- `netlify/functions/duel.mjs` is the matchmaking function. Do not change it.
- `tools/dev-server.mjs [port]` serves the site with a local stand-in for the function. `tools/tests/` holds eight
  scripted suites; `node tools/tests/run-all.mjs [firstPort]` runs them all (uses firstPort..firstPort+4).
- Read the header comment of every file in `public/js/` first: each states its contract. Every module has a `TUNE`
  block for feel numbers; shared ones are in `CFG`.

Conventions: Y up, ground y = 0, metres, street along Z. Side 0 has the house at +Z and faces -Z (yaw 0). Forward is
`(-sin yaw, 0, -cos yaw)`; pitch positive looks up. `game.time` is frame-clamped animation time only; network and
round timers use `performance.now()`. Hits are decided by the victim's browser. The page exposes
`window.__duel = { game, step, CFG, TUNE }` for tests.

## What the owner asked for now (their words)
"the end goal should be being quite similar to a ... gungame. Add a jump and being able to dash in the air but no
jetpack, make it so the only weapons are increasingly harder single shot guns with no scoping at all. Only give the
first 3 guns any accuracy while moving. Do a overall polish pass to update graphics and overhaul performance
especially on lower end setups"

They named a commercial shooter and one of its maps as the reference. We take only the generic mode idea (a kill
moves you to the next weapon; a kill with the last weapon wins). **Do not copy that game or any other: no names,
weapons, characters, map layout, props or look from it.** Keep our own western street and original, generic gun
names. All art, models and sounds stay original and generated in code: no image, audio or model files, no CDN, no new
npm dependencies.

Two people work in parallel on this pass:
1. **Gameplay**: jump and air dash, the gun ladder and its rules, HUD, bot, tests.
2. **Graphics and performance**: look of the world and rendering cost, quality levels for low-end machines.

## Working rules
- Make your own git worktree and branch from commit `8dd55f8` (the command is in your task). Work only there. Then
  `ln -s /home/user/lanternfall/node_modules node_modules` in the worktree root (the dev server needs it).
- Stay inside your file ownership (in your task). Where you must touch a file the other person owns, keep the edit to
  a few clearly separated lines so the two branches merge cleanly, and list every such edit in your report.
- Never touch the repo `/home/user/lanternfall`, never push, never create pull requests, never commit to `main`.
- Performance matters: few draw calls, shared geometries/materials, no per-frame allocations in hot paths.
- Chromium and Playwright are preinstalled; do not install anything. In an `.mjs` script:
  `import { createRequire } from 'node:module'; const { chromium } = createRequire(import.meta.url)('playwright');`
  launched with `args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']`.
  `tools/tests/lib.mjs` has the helpers the existing suites use. Headless rendering is software and slow, so drive
  `__duel.step(dt)` in loops rather than waiting in real time.
- Look at screenshots (Read tool on the PNG) to check anything visual. Temporary scripts and screenshots go in a
  folder of your own under `/tmp/claude-0/s/701507461218/scratchpad/`, not in the repo.
- `node tools/tests/run-all.mjs <your port>` must pass on your final commit. Update tests whose expectations you
  changed on purpose, and add tests for what you built.

## When you finish
Commit on your branch (normal commits, no push). End each commit message with these two lines:

    Co-Authored-By: Claude Fable 5.2 <noreply@anthropic.com>
    Claude-Session: https://claude.ai/code/session_01QeLvC91HrShUoDGQq2zcDg

Report back briefly and factually: branch and head commit; what you built; what you tested and the result; what is
unverified; every edit outside your ownership; the tunables a person will most likely adjust after playing and where
they are; the weakest points, worst first. Do not claim something works unless you ran it.
