# Dustdraw pass 3 — where things stand

Base: `main` at 8dd55f8 (the playable duel, deployed from this repo). Nothing from pass 3 is on `main` yet.

Two halves are in progress, each a snapshot branch off 8dd55f8 (work in progress, tests not confirmed):
- `wip/gameplay`: Space = jump, Shift = dash (air dash once per jump), six-gun ladder replacing first-to-5
  (kill -> next gun, kill with last gun wins, round flow and emote beat kept), guns 4+ only accurate standing still,
  bot and tests updated. New suite `tools/tests/ladder.mjs`.
- `wip/graphics`: quality levels (low/medium/high/auto) in `public/js/quality.js`, colour grading in
  `public/js/grade.js`, world look and draw cost in `world.js`, `tools/tests/perf.mjs`. Map colliders/nav must not change.

To finish: complete each half per `PASS3-BRIEF.md`, merge both into one branch (shared files: main.js, index.html,
style.css, settings.js, lobby.js, tools/tests/run-all.mjs, lobby.mjs), run `node tools/tests/run-all.mjs`
(needs `npm install` and Playwright Chromium), then push to `main`.
Rules: original content only (no copying any commercial game's map, weapons or names); do not touch the
lanternfall repo's `main`.
