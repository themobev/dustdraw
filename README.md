# Dustdraw

A 1v1 over-the-shoulder cowboy duel for the browser. First to 5 rounds; two hits win a round.

- `public/` is the site (no build step; three.js r187 is vendored in `public/vendor/`).
- `netlify/functions/duel.mjs` is the matchmaking function (`/api/duel`, Netlify Blobs).

## Run locally
    npm install
    node tools/dev-server.mjs        # http://localhost:8788/

## Tests (need Playwright with Chromium)
    node tools/tests/run-all.mjs

## Deploy
Import the repo in Netlify. `netlify.toml` already sets the publish folder (`public`) and the functions folder.
