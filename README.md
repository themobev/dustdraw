# Dustdraw

A 1v1 over-the-shoulder cowboy duel for the browser. Two hits win a round; every kill hands the killer the next,
harder gun on a ladder of six single-shot hip-fire guns, and a kill with the last one wins the match. Space jumps,
Shift dashes (also once in the air). The whole ladder is one table: `public/js/guns.js`.

- `public/` is the site (no build step; three.js r187 is vendored in `public/vendor/`).
- `netlify/functions/duel.mjs` is the matchmaking function (`/api/duel`, Netlify Blobs).

## Run locally
    npm install
    node tools/dev-server.mjs        # http://localhost:8788/

## Tests (need Playwright with Chromium)
    node tools/tests/run-all.mjs
    node tools/tests/botplay.mjs 8821 --bench 8     # bot win rates per level and per gun (tuning aid, not a pass/fail test)

## Deploy
Import the repo in Netlify. `netlify.toml` already sets the publish folder (`public`) and the functions folder.
