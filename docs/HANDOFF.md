# Handoff for a new session

Read this first, then [`../CLAUDE.md`](../CLAUDE.md) (rules), [`architecture.md`](architecture.md) and [`flows.md`](flows.md) (how it works), and
[`reference.md`](reference.md) (generated lists). Everything here was true when it was written: **Last updated 2026-12-28** (see "Keep this file current").

> **Never put secrets in this file or anywhere in the repo** (the repo is public): no GitHub tokens, PINs, API keys, signing secrets, the site address, or
> student data. See "GitHub access" for how to get a token instead.

## 1. The project in one paragraph

A money-management website for a small **school co-op** in Thailand: about 40 student members, a shop, and member shares. Thai UI, must work well on an **Android
phone**, very little training. Website = plain HTML/CSS/JS (no build step) served by a **Cloudflare Worker**, which owns every rule; **Google Apps Script** is a
generic reader/writer in front of a **Google Sheet**. Repository: `p02273-creator/wrbl0111` (public). The Worker builds from `main` on Cloudflare
(Workers Builds). The owner pastes `apps-script/Code.gs` into Apps Script by hand (this is what the in-progress "auto update" work removes, see section 6).

## 2. The owner and how to work with them

- The owner is a teacher/administrator at the school and is not a developer. They message in short, informal English (sometimes Thai or mistyped); when a request
  is ambiguous, ask one focused question (they answer quickly) rather than guessing, but otherwise **do the work and show the result**.
- They read on a **phone** (GitHub Android app): keep chat answers short and plain, lead with what changed and what they must do, and use links to PRs.
  The GitHub app does not draw Mermaid, hence the PNG pictures in `docs/img`.
- **They merge PRs themselves.** Never merge or push to `main`. Open a PR and say what to do next. Always check a PR's state (`merged`?) before pushing more to its
  branch: pushes after a merge are lost (this happened twice). If a PR merged, start a new branch from the latest `main`.
- They do **not** want heavy security ("PIN doesn't need that level of encryption"): sensible, zero-setup protections only. Do not add things they must configure
  unless asked.
- They want the **docs always updated** (diagrams, reference) with every change, and a handoff like this file kept current.
- **Go-live (Phase 6) is deliberately not started**: they said "do everything but don't do go-live yet". Wait for them to say so.
- Treat the owner's personal details as private: do not put them in the repo, PRs, or outside requests.

## 3. Decisions the owner made (override the original plan)

- Hosting is a **Cloudflare Worker** (not Pages). Money rules live in the Worker. Data stays in a **Google Sheet**; Apps Script only reads and writes it.
- **Roles became permissions.** Roles: `admin` (a finance student, all permissions), `user`/`staff` (permissions from a group plus extras), `member` (own login,
  id is the username). The **teacher has no tier**: they only read printed reports. Admins create permission groups; every action declares a permission
  (default deny); changes apply immediately. Account type is shown in the Members tab.
- Co-op runs **only the shop and member shares** (savings exists but can be switched off). **Two cash boxes**: shop money and share money, counted and closed
  separately; a payout cannot be covered by the other box. Two finance students hold the money; the two sellers of the day record sales; they are different people.
- **Share refunds need a second person** (requester and approver must differ, admins included). Only a request, then approval, creates cash movement.
- The expected-cash figure is hidden from people who cannot close the day (so a seller cannot adjust the count).
- **Dividends / reserves / patronage refund are not built**: the school bylaws and percentages are still unknown; never assume them. Ask the owner before building.
- Feature switches (admin): savings, shares, shop, API, outgoing messages (webhooks), member login, and (in progress) auto-update of the Apps Script.
- External API with admin-managed **API keys** and scopes; **two-way sync** with another app through signed webhooks in the **same format** as the inbound API.
- The request log has **raw request data** in one column and a **human-readable** column; the old audit tab is archived.
- Barcode scanning with the phone camera for sellers (Shop > Scan).

The original rules still apply (also in `CLAUDE.md`): never delete/overwrite a money entry (reverse it); satang only; balances from entries; block over-withdrawal per
box; check on the server; lock every write and make it repeat-safe; no secrets in the repo; branch + owner approval.

## 4. What exists on `main` (110 tests, 20 diagrams)

- Money: members, deposits/withdrawals, shares, income/expense, receipt numbers + UUIDs, voids by reversing entries, per-box daily close/reopen, monthly report.
- Accounts: PIN login (slow salted hash, lockout per name+machine and overall, same work for unknown names), forced first PIN change, bulk member accounts with
  one-time PINs, groups, per-user permissions, member own-account permissions.
- Shop: products (price, reorder level, barcode), stock as the sum of append-only movements, sales (server computes price, one atomic save), buying stock paid in the
  same save, member purchase totals, low-stock marks, shop section in the report, web screens (sell, scan, stock, products).
- Shares: refund request/approve/reject/cancel as append-only events.
- `/v1` external API + admin screen for keys; outgoing signed webhooks with outbox, retries (cron every 5 min), echo suppression; `POST /v1/sales/void`.
- Request log with hash chain + viewer; generic Apps Script adapter (v7) where the **Worker owns the schema** (`worker/schema.js`, migrate on change).
- Docs (`docs/`), generated reference, diagram pictures, doc-freshness tests, `CLAUDE.md`, PR template.

## 5. What has and has NOT been verified

- Verified in automated tests: the Worker with the **real** `Code.gs` against a **fake Google** (`test/app.test.js`, 110 tests), the UI end to end in jsdom
  (`scripts/ui-e2e.mjs`), and the barcode scanner in real Chromium with a fake camera (`scripts/scan-e2e.mjs`).
- Verified once on the **real Sheet** (2026-12-25 to 12-27, with a test login): sign-in, deposit/withdraw/void/close, UUIDs, the request log and its tamper check.
  Many features were added **after** that (shop, boxes, refund approval, API, webhooks, feature switches, scanner) and were **never run on the real Sheet or on a
  real phone**. The first thing to do once the owner has deployed is a live smoke test (see section 8).
- Not verified: the Chrome-on-Android built-in barcode detector and the torch button; real printed barcodes; the Apps Script `UrlFetch`/quota behaviour under real use;
  Cloudflare cron triggers in production; whether the owner has pasted Code.gs **version 7** (ask: the Worker works with older versions but skips newer features).
- The live site had a leftover **test admin login** and made-up members/entries from testing. They must be cleared in go-live. Ask the owner for credentials
  if you need to test; never store them.

## 6. In progress when this was written: automatic Apps Script updates

Goal: stop pasting `Code.gs` by hand. Design (branch `claude/script-auto-update` is **pushed to GitHub as work in progress, no PR, not merged, not finished**;
it currently holds only `scripts/gen-script-source.mjs`, the generated `worker/script-source.js`, `worker/script-sync.js`, and the `script:build` npm script):

- `worker/script-source.js` is **generated** from `apps-script/Code.gs` (`npm run script:build`); a freshness test must be added (like `docs/reference.md`).
- `worker/script-sync.js` (written, untested) calls the Google Apps Script API with the owner's OAuth refresh token: read deployment, replace only the `Code` file,
  create a version whose description is `wrbl:<hash>`, point the **same** deployment at it (the `/exec` address stays), verify the new `ADAPTER`, roll back if not.
- To do: wire it into `worker/index.js` (feature switch `autoUpdate`, admin actions `scriptStatus` and `syncScript`, a lock in Script Properties, cron check every
  ~30 min, system log rows), an admin screen, mock-Google tests (token failure, not configured, current, updated, rollback, lock, admin only), `scripts/google-auth.mjs`
  (one-time OAuth loopback helper that prints the refresh token), docs (flow diagram + README Thai steps), and update `docs/reference.md`/diagrams/this file.
- Cloudflare secrets it needs (owner sets them, never in the repo): `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REFRESH_TOKEN`, `APPS_SCRIPT_ID`,
  `APPS_SCRIPT_DEPLOYMENT_ID`. The owner must also enable the Apps Script API (script.google.com/home/usersettings) and create an OAuth client in Google Cloud.
  Scopes: `script.projects`, `script.deployments`. A refresh token that can change the script is powerful: say so plainly. If the owner hasn't done the Google
  setup, the feature stays inactive and nothing breaks.

## 7. Other open items

- **CI workflow not added:** GitHub refuses workflow files from a token without the `workflow` permission. The owner can paste this as `.github/workflows/test.yml`
  in the GitHub web editor (runs the tests and validates the diagrams on every PR):

  ```yaml
  name: test
  on:
    pull_request:
    push:
      branches: [main]
  jobs:
    test:
      runs-on: ubuntu-latest
      steps:
        - uses: actions/checkout@v4
        - uses: actions/setup-node@v4
          with:
            node-version: 22
        - name: Tests (includes the docs freshness checks)
          run: npm test
        - name: Diagrams are valid Mermaid
          run: |
            npm i --no-save mermaid@11 jsdom@26
            npm run docs:check
  ```

- **Go-live (Phase 6), not started:** back up the Sheet; write the one-page Thai daily guide; clear test data and the test login; enter real members and the opening cash
  (shop box and share box separately); decide who holds the admin account (a student; PINs must be 6+ digits, not shared, changed when the student changes).
- **Phase 5 questions still open:** bylaws for shares/dividends/reserves (percentages); exact product list and prices; whether sales/stock will really be pushed from another app.
- Known limits: a 6-digit PIN has only a million possibilities (anyone who can open the Apps Script project's properties can guess PINs offline, so keep edit access to
  that project to very few people); every read triggers one extra background call to Apps Script (executions roughly double); the Worker file is large (`worker/index.js`,
  about 1,750 lines) and could be split if it grows; `docs/img` PNGs make diffs large.

## 8. First steps for a new session

1. `git fetch`, check open PRs and which branches are merged (`gh`-less: use the REST API with a token). Branch from the latest `origin/main`.
2. `npm test` (should be all green, ~110 tests). Read `CLAUDE.md`.
3. Ask the owner (briefly) whether Apps Script version 7 is deployed and whether they want to continue the auto-update work, the go-live, or something new.
4. Live smoke test after any deploy (only with credentials the owner gives you for that purpose): sign in, add a made-up member, deposit, withdraw, void, over-withdraw (must
   be refused), close a box, a shop sale, stock, the request log check. Report faithfully what passed.

## 9. Tools and environment notes

- **Commands:** `npm test` · `npm run docs` (regenerate `docs/reference.md`) · `npm run docs:images` (redraw diagram PNGs; needs Chromium + `playwright` + `mermaid`) ·
  `npm run docs:check` (validate diagrams; `npm i --no-save mermaid@11 jsdom@26`) · `npm run script:build` (after editing `Code.gs`, once the in-progress work lands) ·
  `node scripts/ui-e2e.mjs` (needs `jsdom@26`) · `node scripts/scan-e2e.mjs` (needs `playwright bwip-js pngjs` and Chromium).
- **Generated files** (never edit by hand): `docs/reference.md`, `docs/img/*.png` + `manifest.json`, and (in progress) `worker/script-source.js`. Tests fail if stale.
- **Node:** this sandbox had no system Node when the project started; Node 24 was available under nvm later. Tests use `node --test`.
- **Chromium in a sandbox without system libraries:** Playwright's Chromium was present but missing ~19 shared libraries and had no fonts. It worked after downloading the Debian
  packages with `apt-get download` (no root needed) into a private folder, unpacking with `dpkg -x`, and setting `LD_LIBRARY_PATH` and a `FONTCONFIG_FILE` that lists the font
  folder (DejaVu plus the `fonts-tlwg-*-ttf` Thai fonts). Packages: libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 libasound2 (+data) libatk1.0-0
  libatk-bridge2.0-0 libatspi2.0-0 libgbm1 libglib2.0-0 libnspr4 libnss3 libxcb1 libxkbcommon0 libxau6 libxdmcp6 libffi8 libpcre2-8-0 libdrm2 libwayland-server0 libbsd0 libmd0.
  The cloud sandbox for Claude Code on the web already has Chromium working; use that if you can.
- **Git identity** used for commits: the owner's GitHub no-reply address; commit messages end with the `Co-Authored-By` line given by the harness. Git needs `-c user.name/email`
  if no identity is configured.
- **PR bodies:** write them to a JSON file and POST it; inline shell quoting of long Thai/English text broke twice.
- **Test conventions:** Thai strings in tests are real; use the `shop()`, `connected()`, `userWith()` helpers; the fake Google (`fakeGoogle()` in `test/app.test.js`) runs the real `Code.gs`.
  When a test simulates an older script it must change **both** `read` and `info` replies (the Worker asks `info` before extra reads).

## 10. GitHub access (no token is stored anywhere)

- The owner pastes a **short-lived GitHub personal access token** into the chat when work needs pushing. Tokens expire in about a day and **are never saved in the repo, in
  these notes, or in memory**. Ask for a new one if a call returns `Bad credentials`.
- A token needs, on repo `p02273-creator/wrbl0111`: **Contents: read and write** and **Pull requests: read and write**. It has **not** had Workflows permission.
- Better than pasting each time: the owner can put the token in the Claude Code environment settings as a secret (for example `GH_TOKEN`) so sessions can use it without it
  appearing in a chat or file.
- Push with a one-off header so the token is not written to git config: `git -c http.extraheader="Authorization: Basic $(printf 'x-access-token:%s' "$T" | base64 -w0)" push ...`.
- Use the REST API for PRs (`gh` was not installed). The session may not be linked to GitHub (`add_repo` fails), so rely on the token.
- After each session remind the owner to **revoke** any token that was pasted into chat.

## 11. Keep this file current

Update this file in the same PR as any work that changes the state above (what exists, what is verified, what is in progress, decisions, open items), and set the
"Last updated" date. A new session depends on it. The diagrams and tables in the other docs are covered by tests; this file is not, so it is on you.
