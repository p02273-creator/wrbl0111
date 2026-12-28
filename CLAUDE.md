# Working rules for this repository

School co-op money system (WRBL). Thai UI, used on Android phones, very little training. Read `docs/architecture.md` first.

## Keep the documentation current (always)

The diagrams and tables in `docs/` are part of the product. **Every change that alters behaviour must update them in the same pull request:**

1. Change the matching diagram in `docs/flows.md` and/or `docs/architecture.md` when you add, remove or change a component, sheet tab, route, feature switch,
   permission flow, money rule, outgoing/incoming message or deployment step. Add a new diagram for a new flow.
2. Run `npm run docs` to regenerate `docs/reference.md` (actions, permissions, features, routes, sheets, script operations). Never edit that file by hand.
3. Run `npm test`. `test/docs.test.js` fails if `docs/reference.md` is stale, or if a sheet tab, API route, outgoing event or feature switch is not mentioned in the
   diagrams.
4. Run `npm run docs:check` to validate the Mermaid syntax (needs `npm i --no-save mermaid@11 jsdom@26` once; CI does this for you). A broken diagram shows as an
   error box on GitHub.
5. Run `npm run docs:images` to redraw the pictures of the diagrams (`docs/img/*.png`) and commit them. The GitHub phone app cannot draw Mermaid and shows raw code,
   so every diagram has a PNG above it. Give each new diagram a first line `%% name: short-name`. The test fails if a diagram changed and its picture did not.
   Needs Chromium plus `npm i --no-save playwright@1 mermaid@11` (the cloud sandbox already has Chromium; on a machine without it, run `npx playwright install chromium`).
   Keep diagrams narrow and vertical (phone friendly): one idea per diagram, merge repeated "Refuse" boxes, avoid wide side-by-side rows.
6. Mention in the PR description which docs changed. The PR template has a checklist.

Keep diagrams readable: short labels, one idea per diagram, English text with Thai names only where they are real names (sheet tabs, labels).

## Commands

- `npm test` runs every test (Worker with the real Apps Script code and a fake Google, plus the docs checks).
- `npm run docs` regenerates `docs/reference.md`.
- `npm run docs:check` validates the diagrams.
- `npm run docs:images` redraws the diagram pictures.
- `npm run script:build` rebuilds `worker/script-source.js` from `apps-script/Code.gs`. Run it after every edit of `Code.gs` (a test fails if you forget). The Worker uses that copy to update Apps Script automatically.

## Rules of the system (do not break)

1. Never delete or overwrite a money entry; correct it with a reversing entry. Money, stock and log tabs are append-only (the script enforces it).
2. Calculate in satang (whole numbers), never decimal baht.
3. Balances and stock come from entries; never store an editable balance.
4. Block withdrawals, refunds and purchases larger than the balance of their own cash box (shop box, share box).
5. Check permissions, feature switches and amounts on the server; the browser only hides buttons.
6. Every write is locked and repeat-safe (a repeated request id saves once).
7. Never put student data, PINs, tokens, secrets or the setup code in the repository (including tests and docs).
8. Work on a branch. Do not push to `main` or merge without the owner's approval.

## Where things are

- `index.html`, `app.js`, `style.css`: the website (plain JavaScript, no build step). Thai text. `scanner.js`: camera barcode scanning (native `BarcodeDetector`, otherwise
  the Apache-2.0 ZXing decoder in `vendor/`, loaded only when needed). The camera is allowed by `_headers` (`Permissions-Policy: camera=(self)`).
- `worker/index.js`: all rules (logins, permissions, amounts, balances, stock, refunds, API, webhooks). `worker/schema.js`: the Sheet tabs and columns.
- `apps-script/Code.gs`: generic reader/writer for the Google Sheet (pasted by the owner into Apps Script). Bump `ADAPTER` when it gains an ability, and keep the
  Worker working with older versions.
- `test/`: tests. `docs/`: documentation. `scripts/`: documentation tools, and `scripts/scan-e2e.mjs`, an optional check of the scanner in a real Chromium with a fake camera
  (`npm i --no-save playwright bwip-js pngjs`, then `node scripts/scan-e2e.mjs`; not part of `npm test`). Run it after changing `scanner.js` or the scan screens.
  `scripts/ui-e2e.mjs` drives the whole web app in jsdom against the real Worker and Apps Script code (`npm i --no-save jsdom@26`, then `node scripts/ui-e2e.mjs`; prints what each screen does and
  `errors: []` at the end). Run it after changing `app.js` or screens. `test/secrets.test.js` fails if a token or key is ever committed. `_headers`: browser security headers. `wrangler.jsonc`: Cloudflare config.

## Style

- Code comments and user-facing text in Thai; documentation in `docs/` in English.
- Prefer small, reviewable changes with tests. Say plainly what was and was not verified (nothing has been tried on a real Sheet unless the owner says so).
