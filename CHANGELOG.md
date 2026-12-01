# Changelog

All notable development history for the Budget Tracker app.

## 2026-12-01 - OAuth client registration says why it refused, and refusals no longer lock you out

- **No connect attempt had ever registered a client.** On the first production day,
  `oauth_clients` and `oauth_authorization_codes` were both empty, and the logs held 810
  `oauth_register_throttled` lines and nothing else. Every registration had been refused with
  an unlogged 400, and after ten of them the address got a 429 for an hour.
- **Refusals are logged** as `oauth_register_refused` with the error, the client key, and a
  clipped description of the body: client name, redirect hosts (never full URIs), auth method,
  grant and response types.
- **`client_secret_post` and `client_secret_basic` are accepted.** The client is still
  registered public and answered `token_endpoint_auth_method: "none"` with no secret, which
  RFC 7591 section 3.2.1 allows.
- **Only registrations that pass validation count against the per-address limit** (10 an
  hour). A refusal writes nothing, so it is no longer charged, and a misconfigured client keeps
  seeing its real error. The slot is reserved before the insert, with no `await` between the
  check and the charge, so a concurrent burst cannot pass the check together.

## 2026-11-30 - Claude connects to the MCP endpoint with only its URL (OAuth)

- **The app is now an OAuth 2.1 authorization server for `/api/mcp`.** Adding the connector in
  Claude needs only `https://<domain>/api/mcp`: click Connect, log in, tick the scopes and an
  expiry on the Allow screen, click Allow. It replaces the "Couldn't register with this connector's
  sign-in service" failure that a bare URL used to produce, and reverses the static-tokens-only
  decision from #123.
- **New routes:** `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`
  (and its `/api/mcp` spelling), `POST /api/oauth/register`, the `/oauth/authorize` page,
  `POST /api/oauth/authorize`, `POST /api/oauth/token` and `POST /api/oauth/revoke`. Public clients
  only, PKCE S256, redirect URIs limited to Claude's hosts and loopback.
- **A connection is an ordinary `McpToken` row**, so scopes, the write lease, per-token rate
  limiting and provenance work unchanged. Access tokens last an hour and refresh tokens rotate,
  to the expiry the person chose; a replayed authorization code revokes the connection it made, and
  refresh reuse is detected one rotation back. Connections are listed and disconnected under
  Profile > MCP Access > Connected apps.
- **The `/api/mcp` 401 challenge is now `Bearer resource_metadata=...`** (it was `ApiKey`, which
  existed only while there was no authorization server). Static tokens, `x-api-key` and the
  `mcp-remote` bridge are unchanged and still work. Login now honours a same-origin `callbackUrl`.
- **Deploy:** one additive migration, no backfill, no new environment variable beyond
  `NEXTAUTH_URL` being the public origin. If the flow misbehaves, re-add the connector with an
  `x-api-key` header while it is fixed.
- `scripts/verify-mcp-oauth.ts` proves the flow end to end; see `.claude/rules/testing.md`.
  Design: `docs/superpowers/specs/2026-11-30-mcp-oauth-design.md`.

## 2026-11-30 - Unauthenticated MCP requests are rate limited per client address

- **`/api/mcp` now answers 429 with `Retry-After` after 10 failed authentication attempts from
  one address in 15 minutes.** (Shipped at 20; lowered to 10 the same day after the deployed
  throttle did not fire -- the surviving client loops at ~1 failure a minute, 15 per window,
  which sat just under the original ceiling.) The per-token limiter can only charge a request whose credential
  matches a row, so the `MISSING` and `INVALID` branches ahead of it were unbounded: the 30 days
  to 2026-11-29 carried 111.99K free 401s from a single looping client, with 109.31K 404s from
  the OAuth discovery cascade each one provoked. The 404s are a separate path and are unchanged.
- **Only failures are counted, never requests.** A budget charged per request would refuse a
  working token that shares an egress address with a broken client, which is the actual incident:
  a usable Claude Code token and the flood came from one NAT address. A valid credential is never
  refused by this ceiling, so it is deliberately **not** a bound on credential guessing.
- **The client address is the last `X-Forwarded-For` entry, collapsed to its /64 for IPv6.**
  Traefik appends the connection it accepted, so the rightmost hop is the only trustworthy one;
  reading the leftmost would let a flooder forge an address per request. Adding a second proxy
  in front (Cloudflare included) means taking the second entry from the right.
- **Counters live in memory, not a table**, so an unauthenticated flood costs no write. They are
  per container and reset on deploy, which is exact while one container serves the app.

## 2026-11-28 - Railpack config removed

- **`railpack.json` is deleted, with the three tests that guarded it.** Production builds from the
  `Dockerfile`: the first Coolify deploy from it (`806a8f5`) is live and healthy, so the Railpack
  fallback kept by #444 is no longer needed, as `nixpacks.toml` was dropped once Railpack was live.
- **Switching Coolify's Build Pack is no longer a way back.** With no build pack config in the
  repo, Railpack or Nixpacks would auto-detect and run plain `pnpm build`, with no migrations and
  no drift check (#192). Back out a bad deploy with Coolify's rollback or a revert instead.
  `.claude/rules/deploys.md` says so in place of its Railpack apt-list section.

## 2026-11-28 - CI builds the Docker image

- **A new `Docker image` workflow builds the production `Dockerfile` in CI** against an empty
  Postgres 17 service, so every migration and the drift check run inside the build as they do on
  Coolify. It then checks that no build-arg value reached the image metadata and that `/app` holds
  no env file, waits for `/api/health`, and smoke-tests a Prisma query, `sharp`, the `nextjs` user
  writing `.next/cache`, and `curl`, `wget` and `openssl`. Until now every Dockerfile guard was a
  text check, so a broken build surfaced only on Coolify, after the migrations had already run.
- **It runs only when a file that decides the image changes** (`Dockerfile`, `.dockerignore`,
  `.npmrc`, `package.json`, the lockfile, `next.config.ts`, `prisma/**`, the drift check script or
  the workflow itself), and it is not a required check.

## 2026-11-28 - Production builds from a Dockerfile

- **Production now builds from a multi-stage `Dockerfile` instead of Railpack.** Railpack kept
  every layer and cost about 4 GB of disk per deploy, which took the VPS to 84% and set off
  Coolify's 80% alert. The image is 497 MB (uncompressed, `docker images`) against 1.51 GB for the
  Railpack one. It builds on `node:24-bookworm-slim`, runs the standalone server as a non-root
  user, and keeps `curl` and `wget` for the Scheduled Tasks and the health check.
- **Migrations and the drift check still run inside the build.** The build stage calls
  `pnpm build:deploy` (55 migrations applied in the local proof). Its ARGs are `DATABASE_URL` and
  `COOLIFY_BUILD_SECRETS_HASH` (Coolify's keyed hash of the build-time variables), so changing a
  variable and redeploying runs the migrations and the drift check again instead of reusing the
  cached layer, as Railpack's `secrets-hash` did. No build-arg value shows in `docker history` or
  `docker inspect`, and `.dockerignore` keeps `.env` and `.env.*` out so the image carries no env
  file. The `pnpm install` layer stays cached after a source-only change.
- **`next build` no longer needs `GEMINI_API_KEY`.** `src/lib/gemini.ts` creates its client on
  first use instead of when the module loads, so the build can import every route without
  secrets. A missing key now fails on the first Gemini call, not at import.
- **Coolify settings to change:** Build Pack to **Dockerfile**, and **Inject Build Args to
  Dockerfile** off. Coolify passes every build-time variable as `--build-arg` either way; the
  toggle only decides whether it inserts an `ARG` after every `FROM`, and with it on every later
  `RUN` records all build-time values in the image history.
- **To revert,** set Build Pack back to Railpack, turn injection back on and redeploy.
  `railpack.json` stays as the fallback build pack and is removed in a follow-up.
- **The redesign-scope check counts `Dockerfile` and `.dockerignore` as backend files.**

## 2026-11-28 - Dashboard widgets match Transactions and Analytics

- **Recent transactions show the same badges as the Transactions page.** Each row now shows the
  Photo badge, the card the expense was paid with, and the source badge (Claude, Telegram or the
  desktop app). They are the ledger's own `TransactionListRow`, now usable without selection, so
  the dashboard also gets its phone layout: badges shrink to icons and only the first label shows.
- **Spending by Category is the Analytics chart.** Rows carry category icons and transaction counts,
  the donut shows the total, every category is listed, and each row links to `/transactions`
  filtered to the selected month.
- **Monthly Trend respects hide-amounts and the theme.** Tooltips, axis, footer and totals are
  masked when amounts are hidden. Selecting a month and opening the footer link drills down to
  that month's transactions.
- **Dashboard rows show up to 3 labels from `sm` up** (it was 2), and only the first on phones.
- **Spending by Category lists every category** in a scrolling list instead of the top 5 with
  "+N more".
- **The Monthly Trend ends at the selected month** rather than at today, so stepping back to an
  earlier month shows the six months up to it.
- **The dashboard shows a retry state when it fails to load**, with a "Try again" button, instead
  of a blank page.
- **`/api/dashboard` gains additive fields:** `recentTransactions[].creditAccount`,
  `categoryBreakdown[].id`, `categoryBreakdown[].type`, `categoryBreakdown[].transactionCount`,
  `monthlyTrend[].monthKey` and `monthlyTrend[].transactionCount`. Nothing was renamed or removed.

## 2026-11-28 - The transaction sheet makes room for the category tiles while you type

- **On a phone, with the keyboard up, typing the amount and no category picked yet, the sticky
  footer steps aside.** Add cannot succeed without a category, so the height it costs is height
  the tiles need: on the Android screenshot this change came from there are about 210px between
  the sheet header and the keyboard, and the amount block plus the Category heading plus the
  tiles needed about 245px, so the tiles were cut off. The amount block also compacts (`py-1`,
  the "Amount" caption `sr-only`), and the form drops from `space-y-6` to `space-y-3` while
  compact, which is what makes them fit. The gap belongs on the **parent**: a `-mt-3` on the
  Category block loses to `.space-y-6 > :not([hidden]) ~ :not([hidden])` (0,3,0 against 0,1,0)
  and silently did nothing -- measured at 24px in Chromium, and 12px once the parent switched.
  Note `cn` is a plain join rather than tailwind-merge, so the two `space-y-*` classes have to
  be a ternary; emitting both would leave stylesheet order to decide.
- **The sheet now scrolls the tiles into view rather than centring the field.** A text field may
  carry `data-keyboard-reveal-until="<id>"`, and `Modal`'s keyboard handler scrolls that element
  to the bottom of the visible area instead. An id naming nothing falls back to centring the
  field, so a stale id costs no reveal. `ModalKeyboardContext` (new) is how the sheet tells its
  children the keyboard is up; it is `false` on desktop and outside a `Modal`, so nothing outside
  the sheet changes.
- **Tapping a tile sets the category and closes the keyboard**, on both platforms: iOS does not
  close it on a button press, so the tile does it. The footer is back immediately, because Add
  now works.
- **Enter on the amount with no category closes the keyboard** instead of submitting into
  "Category is required", and `enterKeyHint="done"` labels the key accordingly. Both halves are
  gated on the keyboard actually being up: off a phone there is nothing to close, and
  intercepting Enter there swallowed the error message the form was relying on.
- **The category section cancels the focus change a press would make** (`onPointerDown` /
  `onMouseDown` `preventDefault`) while compact, and a blur whose `relatedTarget` is inside that
  section keeps the compact layout. Otherwise the keyboard closes and the layout expands between
  the press and the click, moving the tile out from under the finger.
- **`More categories...` releases the amount before opening the picker**, and coming back from
  the picker no longer re-autofocuses the amount, so the keyboard does not pop up a second time.
- **The compact state follows focus rather than a click.** The amount hands the category section
  that state when focus moves in without a click, and at first only a tile or `More...` click took
  it back -- so focus leaving another way (a screen reader stepping through the form) left the
  footer hidden and the Amount caption `sr-only` while typing the note. The section now clears it
  on any focus-out that lands outside itself.
- **The reveal never costs the field its own visibility.** The span from the amount down to the
  tiles can be taller than what the keyboard leaves -- a smaller phone, landscape, or a validation
  message under the amount -- and bringing the tiles' bottom edge into view would then push the
  amount off the top. `Modal` now re-reveals the focused field when that happens, so the digits
  being typed always win.
- **Known limitation:** `More categories...` sits below the tiles and so below the reveal target,
  which means reaching a category that is not a quick tile still means closing the keyboard first.
  Including it in the reveal would add about 44px to a budget of about 210px and risk pushing the
  amount off the top, which is the worse trade.
- **Unchanged:** editing a transaction, a prefilled scan or a bill's Pay & Edit all arrive with a
  category, so the footer never hides for them. Desktop and the Note field are untouched -- on
  desktop Enter still submits and still surfaces "Category is required".
- Covered by `transaction-form.keyboard.test.tsx` (new, 12 cases) and four new cases in
  `modal.keyboard.test.tsx`; each was confirmed to fail without its fix.

## 2026-11-27 - Production builds with Railpack; nixpacks.toml removed

- **Coolify's Build Pack is now Railpack**, on Node 24.22.3. The first Railpack deploy (`eb0a12a`)
  ran `pnpm build:deploy`, applied no pending migrations, passed the drift check and went healthy.
- **`nixpacks.toml` is deleted.** It was kept only as the fallback until a Railpack deploy
  succeeded on production. Setting the Build Pack back to Nixpacks now falls back to
  auto-detection and plain `pnpm build`, which skips migrations, so do not switch it back without
  restoring the file.
- `scripts/build-scripts.test.ts` drops the Nixpacks wiring and Node-pin assertions; the Railpack
  ones are unchanged.

## 2026-11-27 - Receipt photos pulse while they load

- **The mobile strip and the full-screen viewer now show a skeleton and fade the photo in**, as
  the desktop panel already did. An AVIF is painted only once it has fully decoded, so a slow
  connection used to show an empty box and then a sudden photo.
- **Pinch and wheel zoom start once the photo has loaded**, rather than being live over an empty
  frame.
- **A photo that failed before the page hydrated says so** instead of pulsing forever: the
  skeleton gives way to "The photo couldn't load."

## 2026-11-27 - App updates apply on the next in-app navigation

- **A new build is taken on the next in-app link tap or profile-menu pick**, as one full load of
  the page being opened, so nobody has to tap "A new version is available. Reload". Before this,
  most open tabs kept running the old bundle against the new API until they were closed (#306).
- **Never while a receipt scan is pending.** The multi-scan queue lives only in memory and its
  scan credits are already spent, so while it holds items, or a scan or save-all is running, the
  tap stays an ordinary client navigation and the banner waits.
- **Other open tabs no longer reload the moment one tab updates.** They are marked stale, show the
  banner (Reload is a plain refresh there) and update on their own next safe navigation, so a tab
  mid-scan or mid-form is not reloaded out from under the user.
- **The banner stays as the fallback** for back/forward, other programmatic navigations, offline
  taps and a tab that never navigates. Tapping it during a link hand-off is ignored, so the
  destination is not lost, and a Reload that never takes over can no longer leave the tab's links
  cancelled.
- **A page restored by Back after a hand-off is marked stale**, since its worker is already the
  controller by then and there is nothing left to ask to take over.
- **A scan that starts during the hand-off keeps its queue.** The scan check is read again when
  the hand-off finishes, up to 3s after the tap, and not only when the tap is handled. Busy by
  then, the load is abandoned and the tap is dropped: the page stays where it is, with the queue
  intact. Starting a scan seconds after tapping a link is a change of mind, and the scan sheet is
  on screen, so any navigation would have closed it.
- **The update banner stays hidden while a scan is in memory**, because its Reload is a plain page
  reload and would destroy the queue the rest of this protects. It returns as soon as nothing is
  held in memory, and Reload refuses on its own while busy rather than trusting the banner to be
  gone: it stays clickable through its 0.4s exit animation.
- **The banner's Reload waits the same way a link tap does.** It asks the worker to take over and
  the reload follows whenever that lands, with no 3s bound, so a scan started inside that wait is
  kept and the tab is marked stale instead.

## 2026-11-27 - Node 24 in production

- **`railpack.json` pins Node 24.** Node 20 reached end of life in April 2026.
- **`nixpacks.toml` stays on `nodejs_20`.** It is the fallback for the deploy that happens before
  Railpack is confirmed, so it has to be the configuration production is known to build with, not
  a newer one nothing has tried. Nixpacks also picks its nixpkgs archive from the *detected* Node
  version (`engines.node`, via `AVAILABLE_NODE_VERSIONS`) rather than from the `nixPkgs` override,
  and Node 24 is in that table only on recent nixpacks — on an older one `nodejs_24` is a missing
  attribute that fails the setup phase. Coolify chooses the nixpacks version, which is the same
  outside-the-repo unknown as the Build Pack setting.
- **`nixpacks.toml` stays until a Railpack deploy has succeeded on production.** The Build Pack
  setting lives in Coolify's General settings, outside this repo, so nothing here can tell which
  one the next deploy uses. Deleting it while Nixpacks is still selected does not fail the build:
  Nixpacks falls back to auto-detection, which runs plain `pnpm build` with no
  `prisma migrate deploy` and no drift check, skips the two static copies, and starts `next start`
  against an `output: "standalone"` build it does not own. That is #192 inverted - code shipped
  ahead of its schema, silently and green. Deleting the file is a one-line follow-up once a
  Railpack deploy is confirmed.
- **CI runs Node 20 and Node 24.** The matrix legs report as `checks (20)` and `checks (24)`, and a
  separate `ci` job aggregates them. That job exists only to keep the required check's name stable:
  "Protect main" requires a status check named exactly `ci`, and putting the matrix on a job called
  `ci` would rename it to `ci (20)` / `ci (24)`, leaving the required name reporting nothing and
  every PR unmergeable. The aggregator uses `if: ${{ !cancelled() }}`, not `always()`: a status
  function is needed or a failed leg skips the job and a skipped required check reports neutral,
  but `always()` also runs through cancellation, which `cancel-in-progress: true` makes routine -
  a superseded run would then report `ci` as failed rather than cancelled.
- **`scripts/build-scripts.test.ts` now asserts each build pack's Node pin is a major the CI
  matrix lists**, reading the matrix out of the `checks` job rather than the first `node: [...]` in
  the workflow, comparing majors so a patch pin still matches, and stripping comments before
  reading `nixpacks.toml`'s pin. The two build packs are deliberately not required to agree; what
  matters is that CI runs both versions. The numbers previously sat in three files with nothing
  tying them together, which is how a builder switch could have moved production to a Node version
  CI never ran.
- **Node 20 stays in the matrix** until `package.json` engines moves off `>=20.19.0`. Dropping it
  from CI and leaving the floor declared would mean shipping a version nothing tests.
- **`check-redesign-scope.sh` counts both build-pack files as backend.** It listed only
  `nixpacks.toml`, so a redesign branch could change `railpack.json` - the production build
  command, Node version and runtime apt list - and be reported as containing no backend changes.

## 2026-11-27 - Railpack build config alongside Nixpacks

- **`railpack.json` added** so the Coolify app can move off Nixpacks, which is deprecated upstream
  and flagged in Coolify. It mirrors `nixpacks.toml`: the build step calls `pnpm build:deploy` by
  name (Railpack's Node provider would otherwise run plain `pnpm build`, which does not migrate),
  copies `.next/static` and `public` into the standalone output, and starts
  `node .next/standalone/server.js` on `0.0.0.0:3000`.
- **`openssl` is installed in both the build and the runtime image**, so `prisma generate` picks
  the engine for the OpenSSL the container actually runs with.
- **Both apt lists start with `"..."`**, which is how Railpack extends its generated package list
  instead of replacing it. The runtime list also names `curl` and `wget`: Coolify appends those two
  itself, both Coolify Scheduled Tasks (bill reminders, the Telegram evening prompt) call `curl`
  inside the container, and Railpack does not document whether this file or Coolify's
  `RAILPACK_DEPLOY_APT_PACKAGES` wins when both set the list. A replaced list would not fail the
  deploy - the crons would just stop running.
- **Node stays on 20**, the version `nixpacks.toml` and CI already run, so switching builders
  changes only the builder. Moving to Node 24 is a separate step that has to move CI with it.
- **Nothing changes until the Build Pack is switched in Coolify.** `nixpacks.toml` stays until a
  Railpack deploy has succeeded. `scripts/build-scripts.test.ts` pins `build:deploy` in both files.

## 2026-11-27 - Receipt photos stored as AVIF at 1200px

- **New receipt photos are stored as AVIF at quality 50, longest side 1200px**, instead of JPEG at
  quality 80 and 1500px. Measured on the production photos: about a quarter of the size (roughly
  60 KB against 250 KB) with the smallest receipt print still legible zoomed in.
- **Scanning is unchanged.** Storage has its own cap, `STORED_PHOTO_MAX_DIMENSION`, so the 1500px
  `MAX_IMAGE_DIMENSION` that Gemini reads stays where it was.
- **Existing JPEG photos keep working.** `GET /api/receipt-photos/[id]` now serves each row's own
  `content_type` rather than a fixed `image/jpeg`, object keys take the extension of the stored
  format, and the viewer names a download `.avif` or `.jpg` to match. No migration: the type, size
  and dimensions were already stored per row.
- **Encoded at AVIF effort 2**, not sharp's default 4: the same size and legibility at about a fifth
  of the CPU (155 ms against 1,170 ms per photo on one thread).
- **A failed encode is a server error, not an unreadable photo.** Decode and encode are separate
  steps, so a sharp build that cannot write AVIF answers 500 and logs the cause, instead of telling
  the user their photo is unreadable (422) with nothing in the log.

## 2026-11-27 - Receipt photo uploads work in production (R2 answered 411)

- **Every production photo upload failed with `R2 PUT returned 411`** (Length Required), which the
  log line added the same day named on its first real failure. The storage client sent the
  `Request` that `aws4fetch` signed straight to `fetch`. Next's patched server `fetch` rebuilds a
  `Request` input from its `body`, a stream of unknown length, so the PUT went out
  `transfer-encoding: chunked` with no `Content-Length`, and R2 refuses that. Reproduced on Node 20,
  22 and 24 alike: the Node version was not the cause.
- **`sendTo` now signs, then sends the original bytes as `init.body`**, which keeps its length
  through Next's rebuild. The signature is unchanged, since `aws4fetch` signs S3 requests as
  `UNSIGNED-PAYLOAD`. A unit test pins that `fetch` receives the raw bytes rather than a `Request`,
  and fails against the old code.

## 2026-11-27 - A failed receipt photo upload says why, in the log and in the verify script

- **`POST /api/receipt-photos` logs R2's reason on a 502.** The first run of
  `scripts/verify-receipt-photos.ts` against a real dev bucket hit one 502 in twenty uploads, and
  the server log held only the status: nothing said whether R2 refused the token, could not find
  the bucket, or simply blinked. The route now warns with the storage error's message (the method
  and status, or the network error, never a credential). The client still gets the generic
  `Photo storage failed.`
- **`verify-receipt-photos.ts` checks every upload a later step depends on.** It used to carry on
  with an empty photo id, so that one storage hiccup surfaced as a failed *replace*: the edit sent
  `receiptPhotoId: ""`, which validation refuses with a 400. A failed upload is now its own FAIL
  naming the status, and the run stops there.

## 2026-11-26 - Receipt photos are kept, in R2, on the transactions they belong to

A scanned or attached receipt photo is now stored and shown on its transaction, from the web app,
the multi-scan review and the Telegram bot.

- **Storage is a private Cloudflare R2 bucket** (`src/lib/receipt-photo-storage.ts`), signed with
  `aws4fetch`. Four new variables, `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and
  `R2_BUCKET`; any blank one turns the feature off, the photo routes answer **503**
  `PHOTOS_DISABLED` and no attach UI renders. Object keys are `receipts/{userId}/{photoId}.jpg`,
  never a description or an amount.
- **Every photo is re-encoded and stripped of metadata** before it is stored: JPEG at quality 80,
  upright, longest side at most 1500px and never enlarged, with EXIF (GPS included), ICC and XMP
  dropped.
- **Upload first, link at save.** `POST /api/receipt-photos` stores a photo, idempotent on a
  `photoKey`; transaction writes name it as `receiptPhotoId`. Replacing a photo moves every row of
  the same split receipt with it; removing it unlinks one row. A photo no row uses any more is
  deleted after the write commits, row first and object second, behind a `FOR UPDATE` that keeps a
  concurrent link from being wiped. A failed upload still saves the transaction and says so.
- **New routes:** `POST /api/receipt-photos`, `GET /api/receipt-photos/[id]` (`private, no-store`)
  and `GET /api/receipt-photos/[id]/info`. Another user's photo is a 404, never a 403.
- **The transaction form and the row list** show the photo: a full-screen viewer with zoom and pan,
  a photo badge on the row, and attach, replace and remove in the form.
- **New MCP tool `attach_receipt_photo`** (`transactions:write`, destructive and idempotent), 23
  tools in all. It attaches one photo to transactions that already exist, refuses the whole call
  naming any id that is not the user's, and replays on the same `photoKey`. With R2 unconfigured it
  stays listed and refuses with `Receipt photos are not configured on this server.`
- **The Telegram bot keeps the photo it scanned.** The image rides on the pending draft and, once
  the save lands, is attached under the save's own batch key. If that fails the confirmation adds
  "The photo didn't upload: attach it from the app." and the transaction stays saved.
- **New scripts.** `scripts/prune-orphan-receipt-photos.ts` removes photo rows no transaction uses
  and R2 objects with no row, older than 24 hours only; dry run by default, `--apply` to delete,
  and `--allow-remote` required for a non-local database. `scripts/verify-receipt-photos.ts` checks
  the whole lifecycle against a dev bucket, and the cleanup lock on two real connections
  (`LOCK_ONLY=1` runs that half without a bucket).
- **Migration** `20261126120000_add_receipt_photos` is expand-only: a new table and a nullable
  `transactions.receipt_photo_id` with an index.
- **Review fixes before merge.** The form waits for a photo still compressing before it saves,
  ignores a compression a later choice or Remove replaced, locks the photo controls during the
  save, and writes nothing when Cancel is pressed mid-upload. Editing or deleting a transaction
  refreshes the viewer's linked rows. The viewer's Replace works while the category picker is open.
  Upload bodies on `/api/receipt-photos` and the receipt scan routes are now metered as they
  arrive (`readUploadForm`), so a chunked request cannot skip the 5 MB ceiling. A photo whose row
  insert had an unknown outcome keeps its object, `attach_receipt_photo` links under the batch
  timeout, a zoomed photo re-clamps on resize and pans with the arrow keys, expired Telegram drafts
  release their image, and `verify-receipt-photos.ts` fails instead of passing when it never sees
  the lock wait.
- **Second review round.** Editing a transaction decides a photo change against the photo the row
  holds under its lock, so a concurrent replace cannot leave a split receipt on two photos, and
  bulk delete reads its rows' photos under `FOR UPDATE` so none escapes cleanup. Attaching or
  removing a photo no longer remounts the form. A retried multi-scan save retries failed photo
  uploads, and its "photo didn't upload" toast is read from the saved rows. Cleanup carries on
  past a failed R2 delete, the receipt total nets out income, a blurred photo no longer zooms on
  the wheel, and `sharp` moved to `dependencies`, since the upload route loads it at runtime.

## 2026-11-26 - The UI talks to the API only through `src/hooks`, and redesigns cannot change the backend

Groundwork for redesigning the web app repeatedly without the redesigns leaking into the API that
MCP, the Telegram bot, the Mini App and a planned mobile app all depend on.

- **Every `/api` request from the web UI now lives in `src/hooks`.** Seven files called `fetch`
  directly (18 calls): `privacy-provider.tsx`, `assessment-provider.tsx`,
  `admin/credit-cards-access-card.tsx`, `profile/mcp-tokens-form.tsx`, and the `/profile`,
  `/admin` and `/admin/settings` pages. Their requests moved to `profile-api.ts`, `admin-api.ts`,
  `mcp-tokens-api.ts`, and into the existing `use-preferences.ts` and `use-assessment.ts`. A
  redesign can now replace components and pages without touching a URL, a request body or an
  error message. Behaviour is unchanged on purpose: the components keep their own optimistic
  state, write queues and wording, and moving any of them onto React Query is a separate change.
- **`ApiRefusedError`** (`src/hooks/api-error.ts`) keeps "the server refused" apart from "the
  request never arrived". The privacy toggle and `/admin/settings` give different advice for the
  two, and that distinction would otherwise have been lost when the `res.ok` check moved out of
  the component. `api-error.test.ts` pins it.
- **New `Redesign scope` workflow.** A PR from a `feature/redesign-*` branch fails if it changes
  backend code: `src/app/api/`, `prisma/`, `mcp-server/`, `src/lib/mcp/`, `src/lib/telegram/`,
  `src/lib/validations.ts`, middleware, instrumentation, `nixpacks.toml`, `.github/`, or any
  `src/lib` module that is server code by content: it imports the Prisma client (either quote
  style, alias or relative path), a server-only package (`next/server`, `next-auth`, `resend`,
  `@google/genai`, ...), or one of `session`/`auth`/`email`/`gemini`. Matching by content means a
  new `*-writes.ts` is covered without editing a list, and it is what catches `session.ts`, where
  a change rewrites API access control without touching the database. The backend half goes in
  its own PR, merged first. Other branches skip the job. Run it locally with
  `.github/scripts/check-redesign-scope.sh origin/main HEAD`; a missing base ref now fails rather
  than reporting an empty diff as clean. Checked against history: it flags `7891c2c`, the
  filter-bar redesign that also changed `/api/transactions` search, and passes the UI-only
  redesigns `fec180c` and `e2a61bc`.
- **The check runs from `main`, not from the PR** (`pull_request_target`). Under `pull_request`
  a redesign PR could rewrite the script to `exit 0` or delete the step and pass its own check.
  Safe under this trigger because nothing from the PR is checked out or executed: the head is
  fetched as git objects and read with `git diff`/`git show`, with a read-only token that is not
  persisted. The workflow therefore takes effect only once it is on `main`.

## 2026-11-23 - The MCP 401 stops advertising OAuth (effect on clients unverified)

`POST /api/mcp` answered an auth failure with `WWW-Authenticate: Bearer realm="budgettracker"`.
That is RFC 6750's OAuth challenge, for an app that is not an authorization server and has no
`/register` (#123). claude.ai's connector answered the 401 by attempting dynamic client
registration and reported **"Couldn't register with this connector's sign-in service"** for a
token that had merely expired, so a bad credential read as a sign-in failure.

**This is a hedge, not a fix, and its effect on clients is unverified.** The MCP SDK's client
(read against 1.30.0) enters its OAuth flow on *any* 401 when it has an `authProvider`, and reads
the challenge only afterwards, and only a `Bearer` one, to find `resource_metadata` and `scope`.
So `mcp-remote`, which supplies a provider, still goes 401, discovery, `/register` for an expired
`x-api-key`, whatever the header says. Whether claude.ai's own client keyed on the `Bearer` scheme
is unknown: its client is not open source, and attributing the symptom to this header was an
inference. **An expired or revoked token is fixed by re-minting it** under Profile > MCP Access and
re-adding the connector with an `x-api-key` header.

- The challenge is now `ApiKey realm="budgettracker", header="x-api-key"`. It withholds the one
  signal (`Bearer`) that a scheme-reading client acts on, stays RFC 9110 conformant, and names the
  header that works in every client. `Authorization: Bearer <token>` is still accepted and still
  preferred when both arrive; nothing about what the endpoint accepts changed.
- Applies to **every** auth failure, not just a missing credential, since expiry and revocation
  return the same 401 and expiry is how a working connector breaks (write tokens are capped at
  `MAX_WRITE_TOKEN_EXPIRY_DAYS`).
- Serving `/.well-known/oauth-protected-resource` (RFC 9728) was considered and rejected: it
  exists to point a client at the authorization servers protecting a resource, and there are
  none. Published without `authorization_servers` it invites the legacy fallback, published with
  one it names a server that does not exist. Omitting the header was rejected too, since RFC 9110
  15.5.2 makes a challenge mandatory on a 401.
- The 429 is untouched and still carries no challenge: a rate-limited credential may be fine.
- Tests and `scripts/verify-mcp-endpoint.ts` pin the header **value** only.

## 2026-11-19 - Pick category and labels straight from the receipt review

**Review Scanned Receipts** shows two chip rows under each receipt, so fixing the category or
adding a label is one tap instead of pencil, full Edit Transaction form, save.

- **Category:** the receipt's quick categories for its type (the same four as the form), with the
  current pick leading when it is not one of them. **Labels:** the same quick labels the form
  offers, now resolved by `resolveQuickLabels` in `src/lib/quick-labels.ts`, which `LabelPicker`
  also uses so the two cannot drift.
- A **More** chip on either row swaps the list for a searchable picker in the same sheet, and the
  sheet's title names it. Escape, the backdrop, the X and the mobile drag-down close the picker
  back to the list rather than asking to discard every receipt: the picker state lives in the app
  shell (`useScanReviewPicker`), beside the Modal whose `onClose` all four gestures share.
- An untouched receipt still saves with no `labelIds`, so label schedules keep running. Its
  scheduled label shows selected with a clock, and the first tap seeds from it rather than
  dropping it.
- Chips are disabled while saving and on rows frozen by an unconfirmed batch.

## 2026-11-15 - A fourth transaction source, DENSE

`TransactionSource` gains `DENSE`, for rows typed into budgettrackerdense: a second, desktop
review app on the same database whose quick-entry line writes through this repo's
`createTransactionBatch`. This release only teaches the app to read and filter such rows;
nothing here writes one.

- Expand-only migration (`20261115144000_add_dense_transaction_source`), one
  `ALTER TYPE ... ADD VALUE`. Hand-written, because `prisma migrate dev` also offers a plain
  unique on `labels(name, user_id)` that the `LOWER(name)` index from `20260405120000` already
  enforces.
- Every list of sources accepts it: the transactions filter (a "Dense" option and chip), the
  `GET /api/transactions` and MCP `search_transactions` provenance filters, and a row badge,
  "Added from the desktop review app".
- A row saved in the app is now spliced only into caches filtered to All or In app. It was
  "anything but MCP or Telegram", so it would have appeared under "Source: Dense"; an allow-list
  keeps the next source out by default.
- The MCP test for "every source a row can carry" reads the generated enum, so the next new
  source fails it until the filter accepts it.

**Order:** this must be live in production before budgettrackerdense writes a single DENSE row.
A Prisma client generated without the value throws while reading one, the failure #192 describes.

## 2026-11-09 - Pay & Edit records when the bill was really paid

**Enter amount** and **Pay & Edit** on the bill reminder now pre-fill the date with now rather than
the due date, matching one-tap Pay. A bill paid two months late no longer lands in the month it
was due.

- The link step used to refuse any payment more than 14 days from the due date, which left the
  transaction saved, the reminder still firing, and paying again recording the money twice. A
  payment created by this flow now settles its occurrence however far from the due date it is.
  The server honours this only for a transaction created in the last 5 minutes.
- MCP and the bills page's link-a-payment panel keep the 14-day limit.

## 2026-10-01 - Ride Hailing is its own category

Grab, inDrive, GSM Green, Angkas and taxis move out of Transportation into a new default
category, **Ride Hailing** (`CarTaxiFront`, `#6366F1`). An audit of the owner's ledger through
the MCP found 132 rides tracked only by the optional TNVS label, ₱32,191.70 of Transportation's
₱44,022.70 (73%). With a ₱38 jeep fare and a ₱250 car ride in one category, Transportation's
trend, its Watchlist outliers and any budget allocation described neither: July's ₱10,662 of
Transportation was ₱10,411 of rides and ₱251 of fares.

- `DEFAULT_CATEGORIES` gains Ride Hailing (20 defaults: 15 expense, 5 income).
- `matchCategory` checks a ride hint ahead of the transport hint. The transport hint keeps the
  ride apps too, so an account without Ride Hailing still files a ride under Transportation
  rather than Other Expense. A GrabFood order still reaches Food & Dining, since the food hint
  runs first.
- The receipt scan prompt gets a Ride Hailing rule. The Transportation rule keeps ride-hailing and
  taxis only for an account with no Ride Hailing, the same fallback the matcher has, so a Grab
  receipt scanned before the seed runs still has a rule to follow.
- The evening prompt counts a Ride Hailing expense as the day's fare, so a Grab commute no longer
  draws "Fare today?".

**After deploying, run `pnpm db:seed` from a Coolify terminal**, or rides keep filing under
Transportation. The same run also creates Interest & Fees, which is
missing from production for the same reason. Moving existing rides is a data change, not a
migration: re-file the TNVS rows with the MCP `update_transactions` tool, and point the GSM
Green quick-log button at Ride Hailing on `/quick-log`.

## 2026-09-30 - Balance Trend compares this month with last month

The dashboard's Balance Trend card gains a "vs Aug" toggle that overlays the previous month.
While it is on, both months are drawn as the change since their own 1st, lined up by day of
month, and the header says how far ahead or behind last month you are at the same day (a
finished month is compared with the whole of the one before it). The toggle is remembered on
the device in localStorage.

The card itself was reworked, because several of its figures were wrong:

- **The window was mislabeled.** It plotted the 30 days ending at the end of the selected
  month under a "Last 30 Days" heading, so mid-month half of it was in the future. It now
  plots the selected calendar month.
- **The "projected" line was not a projection.** It was today's balance copied forward, moving
  only for future-dated rows. The line now stops at a today marker, and a "See forecast" link
  opens `/analytics?tab=forecast`, which includes bills and card payments.
- **Today was the UTC day.** From 00:00 to 07:59 in Manila, today was drawn as projected and
  "Today" showed yesterday's balance. It now uses the saved timezone offset.
- **A percentage of a running balance** (₱1,000 to ₱20,000 read "+1900%") is replaced with the
  change in pesos since the 1st. A past month is labeled "End of Aug" rather than "Today".
- **Hide amounts leaked the balance** through the Y axis (`193.4K`). The axis labels are now
  dropped while amounts are hidden.
- The Y axis no longer stretches a ₱200 wobble to full height, and its ticks fall on round
  numbers. The line uses the app's amber instead of an off-palette blue.

`GET /api/dashboard` adds `balanceMonths: { current, previous }`, one `BalanceMonth` each
(`month`, `openingBalance`, `days`), built by `buildBalanceMonths` in
`src/lib/balance-trend.ts` from one query over both months. `balanceTrend` keeps its old meaning,
the 30 days ending on the selected month's last day (`legacyBalanceTrend`), because a tab open on
the previous build still computes its "Last 30 Days" figure from its first entry; drop it in the
next release.

## 2026-09-29 - The assessment finds thin months, clock-applied labels and AM/PM slips

A manual audit of the owner's data found three problems the assessment could not see. July
passed the coverage gate at 80% of days logged while holding 18 meals against a usual 52,
because it was backfilled from ride history. Its totals counted toward every rate as if
complete. A Work Budget schedule (Mon–Fri 05:00–17:00) had tagged Netflix, maintenance
medicine and flowers, because half of all rows carry the time they were logged rather than
when they were spent. And two commutes were saved as 04:36 and 04:58 when they happened in
the afternoon.

`computeHygiene` now reports all three, in `scripts/assess.ts` section 6, the Data quality
card, the AI assessment's input and the MCP `get_assessment_facts` output:

- **Under-logged categories**: a steady category whose rows and total both fall to 40% of
  its usual month, inside a month the gate trusts. Lumpy categories are left out, since a
  quiet month there is behaviour, not a gap.
- **Scheduled-label audit**: for each label with an auto-apply schedule, how many of its rows
  fall inside the window, and which categories it reaches only there. It is worded as a
  question, since nothing records whether the clock or the user applied a label.
- **AM/PM slips**: rows timed before 05:00 but written about twelve hours later the same day.

The audit decides "inside the window" with `getScheduledLabelId`, the function auto-apply
itself runs, so overlapping schedules follow the same first-created priority. The schedule
audit and the AM/PM check read only the report's own window, never the later rows the loader
fetches for bills. The `/finance-assess` report template gains dark-mode `color-scheme` and a
text-table style for recommendation sections.

## 2026-09-29 - The Telegram bot's token can be set to never expire, without replacing it

A token with a write scope could last at most 90 days, and the bot writes with one, so the bot was
due to stop logging again on the day its token lapsed. Fixing that meant minting a new token,
pasting it into `TELEGRAM_MCP_TOKEN` in Coolify and redeploying, every 90 days.

A token whose **Used by** is **Telegram bot** may now last a year or never expire. Every other
write token keeps the 90-day cap, since those live in a laptop's config where a leak is likeliest
to go unnoticed. One rule, `tokenExpiryRefusal`, now decides this for minting, for the new
endpoint below, and for which buttons the form enables, replacing a schema check and a separate
copy of the limit in the form.

Each live token now has **Change expiry**, backed by `PATCH /api/mcp/tokens/[id]`. It sets a new
lifetime counted from today and keeps the same secret, so the bot's existing token can be moved
to Never in place with nothing to change in Coolify. A revoked or expired token is refused with
409 rather than revived, since bringing a dead credential back is what expiry and revocation
exist to prevent.

## 2026-09-29 - MCP write access can stay on for 90 days, a year, or until turned off

Profile > MCP Access > Write access offered 1 hour, 8 hours and 30 days, and the server refused
anything longer. The Telegram bot writes through `/api/mcp`, so the bot stopped saving anything
every time a lease lapsed and logged only `Writes are currently switched off for this account`
until someone reopened the profile page.

The panel now also offers 90 days, 1 year and forever. The timed ceiling rises from 30 days to 365.
Forever is sent as the literal `"forever"`, never as a large number, and stored as
9999-12-31T23:59:59.999Z, so the write gate and "Turn off now" need no change and no migration.
The panel says "until you turn it off" for it rather than printing the year 9999. A numeric lease
above a year is still refused, so a mis-sent value cannot quietly become forever.

Forever gives up the lease's main protection: a leaked write-scoped token stays useful until you
notice and switch writes off. A write-scoped token is still capped at 90 days by itself, so the
bot's token has to be re-minted on that schedule regardless.

## 2026-09-29 - MCP totals are rounded, and the server instructions match the token

Transaction amounts are stored as `Float`, and every total in `budget-queries.ts` was a bare
`.reduce()` returned as-is, so float noise reached clients: `get_budget_overview` reported
September's expenses as `81578.35000000002` and the net as `-1624.6900000000169`. Totals are now
rounded to centavos by a shared `roundMoney` (`src/lib/money.ts`) at the point each one leaves the
query layer: the overview, monthly summary, category spending, trends, search totals, upcoming
bills, label breakdown and receipt items. Stored amounts are not rounded (they already hold what
was typed), and neither are running sums mid-loop, which would compound the error. The same
queries feed Telegram and the AI tip, which now see the rounded figures too.

`roundMoney` rounds the magnitude and restores the sign, since `Math.round` sends halves toward
+Infinity: -1.005 became -1 while 1.005 became 1.01, so a net stopped equalling income minus
expenses. It also returns 0 rather than -0 for negative noise. Amounts are not limited to two
decimals by any schema, so `getSpendingTrends` now sums raw per-category figures and rounds only
its outputs. Summing categories already rounded lost up to half a centavo each: two at 0.004
totalled 0 rather than 0.01.

The Telegram bot had a visible bug from this. It formats with `toLocaleString`, which hid the noise
in most replies, but `handleTrends` tests `change === 0`. A category whose rows summed to
300.29999999999995 one month and 300.3 the next came out as a change of -5.7e-14, so the bot listed
it under "Biggest changes" as "₱0.00 less". Rounding the trend figures on the server fixes that.
The bot's `/monthly` reply also rounds its own sum of the monthly nets, since adding already-rounded
figures brings the noise back, and a break-even period would otherwise read "₱0.00 overspent".

The server instructions were one fixed string. They opened with "Read-only access" for tokens that
can write, and told every client to settle bills with `pay_bill`, including a
`transactions:write`-only token that never has that tool, since out-of-scope tools are removed
before serving. That left a client falling back on `create_transactions`, the loose row the same
sentence warns against. `buildInstructions(scopes)` now writes the text from the grant: it names
only the write tools the token has, and when a token can log transactions but not settle bills it
says so and points the user at the app or the `bills:write` scope. The opening sentence lists only
the subjects the grant can read (one per read scope), and a grant with no read scope is told it
cannot read the budget, rather than being promised transactions, bills and monthly summaries.

## 2026-09-29 - A transaction's date and time open in one tap on mobile

Below `sm`, the transaction form hid its Date and Time inputs behind a collapsed "Date & time"
summary row, so changing either one cost a tap to expand the row before the native picker could
even open. The inputs are now always shown side by side at every width: one tap on Date opens the
calendar, one tap on Time opens the time picker. The field grows from 48px to 72px, and desktop is
unchanged apart from the legend it already showed.

A button that opens the picker was ruled out rather than overlooked: iOS Safari does not implement
`HTMLInputElement.showPicker()`, so the picker only opens when the input itself is touched, and
anything in front of it is a step paid on every edit. Removing the collapse also removes the
machinery it needed. The summary formatter and the `submitCount` effect existed to reopen the
editor, so a validation error or the receipt-year warning never reported into a hidden panel. Both
are now simply visible beside the inputs.

## 2026-09-28 - A card payment retried after a lost response is recorded once

Purchases on a card were already protected against a lost response; payments were not. If a payment
committed and its response never arrived, the Pay form showed "Failed to fetch" with the fields
still filled in, and pressing Record again saved it a second time, leaving the card owing less than
it did.

The form now sends an idempotency key, `clientRequestId`, and keeps it until the server answers with
a saved payment, including across closing and reopening the form. A key that already saved one is
answered 200 with that payment instead of 201, looked up before the body is validated so a retry is
never refused over inputs it will not use. Two attempts racing past that lookup are settled by a
unique index on `(user_id, client_request_id)`: the loser gets the winner's row, not a 500.

A failed save now says what happened. A refusal shows the server's reason and leaves the fields to
correct. No response, or a 5xx, **pins** the payment the way an unconfirmed purchase already was:
the form is replaced with Retry, which sends exactly the same payment under the same key, and
Discard, which drops the key. Pinned survives closing Pay, so reopening it shows the same retry. A
first cut kept the fields editable instead, and review caught what that allowed: the key stayed
armed behind a blank form, so the next payment entered, even a genuinely different one, was
answered with the old one, and the notice told the user to edit that one from the list.

Migration `20260928120000` adds the nullable column and the index. Expand only: every existing row
is NULL, which Postgres treats as distinct, and the release still serving during the deploy writes no
key. A tab open from before the deploy keeps working, since the key is optional.
`scripts/verify-card-payment-idempotency.ts` proves the race against a real database.

## 2026-09-28 - The Debt tab and the forecast follow a card payment

Recording a payment on a card left the Debt tab showing what was owed before it. Its cached read
was keyed `["debt-analytics", ...]`, a root nothing ever invalidated -- not a payment, not a
purchase, not an edit on /transactions -- so it kept the old total for as long as the five-minute
stale time ran. Measured on a real card: ₱76,566.08 on the tab after a payment that took the card
to ₱76,565.08, with no request made. The key now sits under the card root, `["credit-accounts",
"debt", ...]`, so every write that already refreshes the cards refreshes the tab with them, the
seven on /transactions included, and a future writer cannot forget it.

Payments and a card's own edits also refresh the cash-flow forecast now. They invalidated only the
dashboard, while the forecast subtracts payments already made and schedules the next one from the
card's due day, plan and balance.

Correcting a payment's date into another month now follows it there, as recording one already did.
It used to vanish from the list with only "Payment updated" to say where it went.

## 2026-09-23 - An open tab is told when the app behind it has changed

A deploy swaps the server while an open tab keeps running the bundle it loaded, and `/api/*` is
never cached, so the old code starts reading new JSON. On #304 that was a TypeError on the labels
page. Nothing reloaded, because `skipWaiting` swaps the service *worker*, not the script a tab is
already running.

A new build now waits instead of taking over silently, and the page offers a reload: "A new version
is available." Accepting it lets the waiting worker activate and reloads once it is actually in
charge, rather than the moment it is asked. A first-ever visit is not mistaken for an update, a tab
left open overnight polls rather than waiting for an event it already missed, and the prompt stays
hidden while offline, where the offline banner sits.

This shortens the skew window rather than closing it, since a prompt can be ignored. The
backward-compatibility rule for API response shapes still stands.

## 2026-09-23 - The host guard reads a failover list the way libpq does

Two more measurements, both from review. The guard applied libpq's last-wins rule to a repeated
`host=` but still read only the first `hostaddr`, which had been reasoned by analogy rather than
measured. It does follow the same rule: `?hostaddr=203.0.113.5&hostaddr=127.0.0.1` connected to
`127.0.0.1`, so a string whose authority and first address both looked remote agreed that it was
remote while libpq landed on this machine.

libpq has also accepted a comma-separated failover list in `host` and `hostaddr` since PostgreSQL
10, and the guard was classifying the whole list as one name. `?host=nonexistent.invalid,127.0.0.1`
matched none of its patterns, read as an ordinary remote host, and connected here. Every entry is
now classified, and a list whose entries disagree is refused like any other ambiguous string.

Removing a `password` query parameter no longer rewrites the rest of the query. Mutating
`URLSearchParams` re-serialises the whole thing with form-encoding, which is not URI encoding:
`?password=x&options=-c%20statement_timeout%3D0` came back as `options=-c+statement_timeout%3D0`,
which a URI reader decodes to a literal `+` rather than a space, handing `pg_dump` a different
`options` than the guards checked.

## 2026-09-23 - The guards stop reading connection strings differently from libpq

Two more places where WHATWG `URL` and libpq disagreed about the same string, found by review on
the backup script and measured on PostgreSQL 17.9.

`URL` puts everything after a raw `#` into the fragment, where `searchParams` cannot see it. libpq
has no fragment and keeps reading parameters to the end, keeping the last value for each keyword.
So `?sslmode=require#&sslmode=disable` connected in cleartext while the guard saw only `require`,
and `?...#&host=127.0.0.1` moved the destination itself while the guard still named the authority.
A string carrying a raw `#` is now refused rather than read: Prisma rejects one outright, and a `#`
in a password has to be written `%23`, which produces no fragment and is unaffected.

`password` is also an ordinary libpq connection keyword, so it can be given as a query parameter -
and it beats both the userinfo password and `PGPASSWORD`. Such a string did not merely leave the
secret in `argv` for `ps` to show; it overrode the environment variable that exists to keep it out
of `argv`. Both passwords now move into `PGPASSWORD`.

Both guards and both scripts read connection strings through one module now, since each of these
bugs was found in two copies of the same code at once.

## 2026-09-23 - The local-database guard stops answering when it cannot know

`databaseHost` decided where a connection string lands by reading the first `host=` parameter and
ignoring `hostaddr`, on a measurement taken against Prisma. The `psql` and `pg_dump` callers use
libpq, which honours `hostaddr` and takes the **last** `host=`. Measured on PostgreSQL 17.9,
`postgres://u@nonexistent.invalid:5432/db?hostaddr=127.0.0.1` connects to `127.0.0.1` while the
guard answered `nonexistent.invalid`. The worse direction is the local-looking one: a destination
reading as this machine while libpq aims at production, which `refresh-local-mirror.ts` would then
DROP and recreate.

Prisma and libpq disagree about such a string, so no single answer is right for every caller.
Instead of picking one, a string whose possible destinations disagree about being on this machine
is now refused, which every caller already fails closed on. Disagreement, not mere presence:
`?host=localhost&hostaddr=127.0.0.1` is an ordinary local setup and is still answered normally,
because a guard that misfires teaches people to reach for `ALLOW_REMOTE_DB=1` by reflex.

A production backup is also no longer published until it has been read back. It is written under a
`.partial` name and renamed only after validation, so a dump interrupted by a lost connection or a
full disk cannot leave a file that looks like the backup you are about to migrate against.

## 2026-09-23 - A production backup you can take before you migrate

Coolify's nightly dump is the safety net for the accident nobody saw coming. `backup-prod-db.ts` is
the other thing: the deliberate snapshot taken immediately before a migration reaches production,
when last night is not good enough. It refuses to run against this machine, refuses a connection
string that permits cleartext, keeps the password out of `ps`, writes owner-only outside the
repository, and reads every block of the dump back with `pg_restore -f` rather than trusting its
size, because a truncated dump has a plausible size and restores into a half-populated database.
`pg_restore -l` is not that check and was the first attempt at it: the table of contents sits ahead
of the data, so it answers happily from a dump whose data never arrived.

It also refuses a server newer than the local `pg_dump`, which cannot read one and would otherwise
fail at the worst possible moment with a message naming neither version.

## 2026-09-23 - The review sandbox can reach GitHub again

The actual reason no automatic review has posted since 2026-09-21. Enforcing the Bash sandbox for
the reviewer was right, but the sandbox allows no network host until someone approves it, and an
unattended review has no one to approve anything. Every `gh` call it made, to read the pull
request, its diff, or to post the review, was refused on the way to GitHub. None of it appeared as
a denied call, because a blocked connection is not a permission denial, so two earlier fixes went
after the symptoms: the `2>&1` the model kept adding was most likely it trying to see why `gh`
failed. It came to light on the first run after the report step began quoting the session's own
closing words, which said in as many words that access to `api.github.com` had been denied. The
sandbox now allows that one host and still blocks every other.

## 2026-09-23 - Automatic reviews start at the review, not at the question of whether to review

From 2026-09-22 on, no automatic review of an ordinary pull request posted anything: eight runs
across six pull requests stopped within nine turns, which is as far as the review command's first
step gets: the Haiku agent that decides whether a pull request is worth reviewing at all. The first fault was a `2>&1` that agent kept
adding to `gh pr view`, which the redirect hook correctly refuses; both prompts now say not to, and
the next run on #388 had no denied call. It stopped anyway, after five turns, for a reason the log
could not show.

Three of the four questions that step asks are facts, not judgment, so they moved out of the agent
into a plain step that asks the API before anything is installed: is the pull request still open,
still out of draft, and free of any comment or review by Claude. They cannot simply be dropped,
because the same "opened" or "ready for review" event arrives again on a rerun, on every
draft-then-ready toggle, and late from the review queue, and each of those would otherwise be
another full review. The fourth question, whether a change is too trivial to review, is the one
that is gone. The session is told all of this and to begin at the review itself. A copy of the
command with that step removed would have been firmer, and is ruled out by its licence, which is
all rights reserved, in a public repository. Because an instruction can still be ignored, a review
that posts nothing now quotes the session's own closing message on the run, so the next skip
names its reason instead of leaving it to be guessed.

## 2026-09-23 - A review that did not happen stops reporting as one that did

Two blind spots in the step that reports what an automatic review did, both found by watching it
run rather than by reading it. A denied call was counted from a field the action no longer emits,
so a review cut short by a missing tool reported zero denials, printed no warning, and then told
the reader in as many words that nothing had been denied. The count it does emit is now read, and
a count with no per-call detail says so instead of going quiet.

Separately, the action refuses to run a reviewer that the pull request has edited, which means
every change to the review workflow itself produced a green `claude-review` that had reviewed
nothing. That cannot be an error, since such a pull request can never be reviewed automatically,
but it no longer passes silently: it now annotates the pull request and says on the run summary
that no review took place, and why.

## 2026-09-23 - Every workflow action is pinned to a commit

`claude.yml` passed the shared Anthropic credential to `anthropics/claude-code-action@v1`, a major
tag, while `claude-code-review.yml` pinned the same action to an exact commit and the review
plugin's marketplace behind it was pinned too. A major tag is a movable pointer its maintainer
re-points on every release, so that job's code could change with no diff and no review here. Both
remaining workflows now pin every action to a full commit SHA. `ci.yml` is pinned for the same
reason at lower stakes: it holds no secrets, but a compromised action there could still report
lint, type-check and test as green on a change that is not.

## 2026-09-22 - Automatic reviews skip bot pull requests

The first Dependabot pull request failed the review job in 19 seconds, and every weekly one after
it would have. The action refuses a non-human actor that is not in `allowed_bots`, and behind that
a Dependabot-triggered run reads GitHub's separate Dependabot secret store, where the Anthropic
credential does not exist. Allowing both would put a shared credential in the one context GitHub
deliberately isolates from repository secrets, in order to review a diff that is a version string.
Bot-authored pull requests are now skipped before the job starts, so the rule that every automatic
review must leave evidence of its own keeps failing only for reviews that were actually expected.
Commenting `@claude review this PR` still runs one on demand, under the commenter's own identity.

## 2026-09-22 - Claude's eligibility check works inside the strict tool boundary

The first ordinary review after enabling the explicit tool boundary stopped after six turns when
its eligibility agent made one compound `gh pr view` call. The reviewer now tells every subagent to
prefer separate commands and `gh --jq`, and pre-approves the read-only `jq` filter without weakening
the existing ban on redirects or command substitution. Even `/dev/null` is not exempt: quoted path
concatenation and a PR-supplied symlink can make a path that looks like the device to a textual check
resolve inside the workspace instead.

Denied compound calls now report the executable in each segment without exposing their arguments,
so a future compatibility gap identifies the missing tool instead of only the first command.

## 2026-09-22 - Claude's review plugin is reproducibly pinned

The automatic reviewer now installs Anthropic's `code-review` plugin through a trusted local
marketplace whose upstream `git-subdir` source is pinned to an exact commit. Review behavior can no
longer change merely because Anthropic's marketplace branch moved. The plugin remains upstream
rather than being copied into this repository, and advancing the pin now requires a documented,
reviewable pull request with marketplace validation and a subsequent live application-PR check.

## 2026-09-22 - Watchlist alerts on Telegram

A daily Telegram digest of the Watchlist findings that need action: bills and card payments due or
missed, untracked card interest, subscriptions about to renew, expected income that has not
arrived, a projected cash shortfall, and budget limits reached or forecast. Off by default and
switched on, with its own send time, in Profile > Features, for the account that owns the bot.
One message a day at most, only findings not sent before, and nothing at all on a day with
nothing new. Resolving or snoozing a finding on the Watchlist silences it on Telegram too, and the
message links straight to the Watchlist tab. Spending-pattern observations stay in the app.

## 2026-09-22 - Claude reviews use an explicit tool boundary

The automatic reviewer now separates sandbox containment from tool authorization. Sandboxed Bash
commands are no longer auto-approved: only the reviewer's named read-only commands and PR comment
paths run, while every other permission request is denied without waiting for an unavailable human.
Write, edit, notebook-edit and web tools are removed from the session entirely, and broad GitHub
issue listing and search are denied and no longer pre-approved. Targeted issue reads remain available
for pull requests that explicitly reference an issue.

## 2026-09-22 - Claude reviews fail closed without their sandbox

The automatic Claude reviewer now explicitly enables its sandbox, refuses to start when the
sandbox is unavailable, and prevents a blocked command from retrying unsandboxed on the host. The
existing Ubuntu 24.04 pin, bubblewrap/socat installation, AppArmor adjustment and subprocess
environment scrub remain the mechanisms that make the sandbox available; the new settings turn
their absence or failure into a hard boundary instead of Claude Code's default warning and
unsandboxed fallback.

## 2026-09-21 - Claude reviews queue on pinned infrastructure

Automatic Claude reviews now share a repository-wide `queue: max` concurrency group. A burst of
pull requests therefore runs one review at a time instead of exhausting the shared Anthropic
credential's rate limit, while retaining up to 100 pending reviews rather than silently replacing
all but the newest one.

The review job is pinned to Ubuntu 24.04 because its sandbox setup depends on that image's AppArmor
behavior. `actions/checkout` and `anthropics/claude-code-action` are pinned to verified full commit
SHAs, checkout no longer persists its workflow credential in Git configuration, and Dependabot now
proposes grouped weekly GitHub Actions updates so immutable pins can still be maintained.

## 2026-09-21 - Code review policy is trusted and route-aware

Automatic Claude reviews now restore `AGENTS.md` and `REVIEW.md` from the pull request's base
commit before the reviewer starts. The action already protects `.claude/`, but
`.claude/CLAUDE.md` imports the previously unprotected `AGENTS.md`, and the review agents consume
the previously unprotected `REVIEW.md`; a pull request could therefore change the policy applied
to its own review. Restoring the working copies does not hide those changes from `gh pr diff`.

The review policy now recognizes each supported authentication boundary rather than requiring a
NextAuth helper in every route, reviews migration SQL and affected MCP consumers instead of
skipping them, and requires concrete evidence while capping low-value nits. Workflow configuration
and reviewer instructions are explicitly security-sensitive changes. The reporting documentation
also distinguishes an intentional plugin eligibility skip from this repository's stricter rule
that every automatic review must leave evidence.

## 2026-09-18 - A finished code review no longer fails its own job

`anthropics/claude-code-action` exits 1 whenever the Claude session ends on `is_error: true`, and
that says nothing about whether the review happened. On run 35194924893 (PR #353) the four inline
findings were posted between 07:42:08 and 07:42:30 and the session died at 07:42:31, so a review
that did its job was reported as a failed one. The action step is now `continue-on-error`, and
**Report what the review did** decides the job's colour on its own: it already reads the transcript
for the comment ids this run created and confirms each one exists on this PR. A review that posted
passes and records the session error as a warning; a review that posted nothing still fails. A
setup failure, meaning no transcript *and* a failed step, fails too, since `continue-on-error`
would otherwise have turned a broken action green.

The session error itself was not this repository's doing. Seven PRs opened within 39 seconds
started seven concurrent sessions on one `CLAUDE_CODE_OAUTH_TOKEN`, and four of them died between
07:42:17 and 07:42:35 at 14, 14, 32 and 43 turns. Turn counts that far apart ending in the same
wall-clock second is a shared account limit, not four per-session faults; the two 14-turn sessions
spent over ten minutes and $7-$10 to reach 14 turns, which is what throttling looks like from the
inside. Bounding concurrency was considered and rejected: GitHub keeps only one *pending* run per
concurrency group, so a burst of seven would cancel five reviews outright, and a silently dropped
review is worse than a red job whose findings are already on the PR.

Denied tool calls, running at 30-48 per review, made that limit likelier by spending turns on calls
that could never succeed. Every entry added to `--allowedTools` comes from that batch's own denial
warnings rather than from a guess about how matching works:

- `Skill(code-review:code-review)` was denied in six of the seven runs. The prompt *is* that
  command, so the first thing each session tried was the one thing it was not allowed to do. The
  runs that produced findings anyway improvised a review of their own
- A compound command is checked per sub-command, so an entry only covers a call that is not piped.
  `Bash(gh pr diff:*)` was already listed and `gh pr diff ... | head` was still denied seven times,
  because `head` was not. The pager and filter entries exist for the right-hand side of those pipes
- Read-only `git` is not free after all. `git ls-tree -r` and `git fetch origin` were both denied,
  so the read-only verbs are listed explicitly, correcting the note that claimed otherwise

`fetch-depth` moved from `1` to `0` for the same reason: with a single commit the reviewer has no
base to diff against, so it cannot answer "what did this PR change?" from the checkout and goes
looking for the diff over the network instead, spending denials on `git fetch origin`,
`gh api .../contents/...`, `curl raw.githubusercontent.com` and `gh pr diff | head`. With the base
on disk, `git diff` and `git log` answer all of it.

Still deliberately excluded: `Bash(gh api:*)` and `Bash(gh:*)`, since `gh` runs with the Claude
app's token and that token can write to the repository; `Write` and `Bash(cat:*)`, since a reviewer
has nothing to write and `cat >` writes; and the package managers, because `pnpm type-check` and
`npx vitest` were denied several times in that batch and allowing them would not have helped, as no
step in this job installs dependencies.

`CLAUDE_CODE_SUBPROCESS_ENV_SCRUB` is now set, which keeps `CLAUDE_CODE_OAUTH_TOKEN` out of the
environment Claude's Bash calls inherit. That token is the one secret on the runner Claude is not
handed on purpose, and the only long-lived one; the app token is short-lived and is what
`gh pr comment` runs on regardless. It matters because the reviewer reads issues, anyone can open
an issue on a public repository, and `gh pr comment` publishes, so untrusted text has both a way in
and a way out, and Actions log masking does not cover a PR comment. The action enables the scrub on
its own only alongside `allowed_non_write_users`, which this job does not set.

Reading `.git/config` was raised as a separate risk and is not one: the action removes the
credential `actions/checkout` persisted and installs its own, 46 log lines before the session
starts.

A second review then found the real problem, and it was one this PR's own earlier commit had
introduced. `Bash(git diff:*)`, `Bash(git log:*)` and `Bash(git show:*)` each accept
`--output=<path>`, which writes any file the runner can write, and `--ext-diff`, which runs the
`command` from a `[diff "name"]` section of `.git/config`. Using only the first two - both of which
those commits had added - a prompt-injected reviewer can run `git log --output=.git/config
--format=...` to plant a diff driver and then `git diff --ext-diff` to execute it, as arbitrary
shell under the action's write-capable `GH_TOKEN`. This was reproduced end to end. `sort --output`
and `uniq <in> <out>` are the same kind of write primitive and were added in the same commit. All
five are removed. The exec chain needs a write primitive to seed the config, so removing the file
writers closes it at the first step, not only at the last.

The reviewer loses nothing it needs: the diff comes from `gh pr diff`, and file contents from
Read/Grep/Glob over the `fetch-depth: 0` checkout. The read-only git plumbing that was genuinely
denied in the batch - `ls-tree`, `ls-files`, `merge-base`, `rev-parse` - stays, since none of it
writes a file or runs a config command, and the kept text filters (head, tail, wc, cut, nl, ls)
have no write-to-file flag. A `:*` allowlist rule is a prefix glob and cannot forbid a flag once its
verb is allowed, so the only way to bar `--output` and `--ext-diff` is to not allow the verb.

A third review found that removing the writers had not in fact closed the chain at its first step.
A `:*` rule is a prefix glob over the *whole* command, and a redirection is not a sub-command, so
`Bash(head:*)` also permits `head payload > .git/config`. "No write-to-file flag" is true about
flags and beside the point: `>` hands the same write primitive to every filter that was kept, the
target sits inside the workspace, and a planted `[core] fsmonitor = ./x.sh` executes on the next
`git ls-files`, which is allowed. The chain was reproduced end to end.

Pruning verbs does not generalize, because the next filter anyone adds reopens it, so the shell
syntax itself is now denied, for every Bash call and whatever the allowlist says, by a `PreToolUse`
hook passed through the action's `settings` input.

A fourth review then broke the hook's first version, which stripped every quoted span and then
looked for `>`. `head "$(gh issue view 1 --jq .body > .git/config)"` walks through that: the
substitution sits inside the double-quoted span the check had already discarded, while the shell
still runs the redirection inside it. Verified, the payload landed. The hook now checks command
substitution, `$(...)` or backticks, *before* it strips anything but single-quoted spans, and only
then looks for `>` in what remains. Single quotes are safe to strip first because the shell does
not expand inside them either.

The quote-stripping stays, because the reviewer posts findings with `gh pr comment --body` and
finding text is full of `=>`, `Array<string>` and markdown quotes; matching the raw command denied
all three, which would have left the job unable to post the review it had just written. `<` is
still allowed: reading is not the primitive in the chain, Read already does it, and banning `<`
would break the heredoc that carries a multi-line comment body. Pipes are untouched, so
`gh pr diff | head` still works while `head x | sh` stays denied on its own merits.

The substitution route turned out to be closed one layer up as well: Claude Code's own static
analyzer refuses a command it cannot parse, and both `head "$(... ; ...)"` and `head "$(... > f)"`
came back "Contains shell syntax that cannot be statically analyzed" against 2.1.278. That
behaviour is undocumented, so the hook does not lean on it, and neither guard depends on the other.

## 2026-09-18 - Resolving a Watchlist finding no longer hides the ones behind it

Each kind of finding shows at most three rows, and that limit used to be applied before the app
checked what you had already resolved or snoozed. So resolving the three on screen left an empty
group rather than revealing the fourth - and since a resolved finding never comes back, the fourth
was hidden for good. Four consistently under-budgeted bills with three resolved meant never being
told about the fourth.

The limit now applies to what is left *after* your resolved and snoozed findings are taken out, so
dealing with the ones on screen brings the next ones up. Findings about savings goals and budgets
were outside the limit altogether and are now covered by the same rule.

One visible consequence beyond the Watchlist: the AI Assessment tab reads the same findings, so a
finding you have resolved no longer appears there either.

## 2026-09-17 - Unusual-charge rules can be set per account

Three settings under **Profile > Preferences**: how many times a category's typical charge counts
as unusual, an absolute figure that is a lot of money whatever the category has cost before, and
whether possible duplicates are worth a Watchlist row at all. These are the only Watchlist rules
that are preferences rather than arithmetic - everything else is measured against your own history.
The defaults are the figures the detectors already used, so nothing changes until you change it.
The duplicate switch turns off the *alert*, not the detection: duplicates are still found and still
listed in the assessment's data-quality card.

## 2026-09-17 - Watchlist warns when the balance is projected to run short

The tracked balance is now projected forward day by day to the next expected deposit, subtracting
the bills and recurring charges due in between, and a finding appears when the low point crosses
zero. It is walked in date order rather than netted, because three bills in one week and a deposit
the week after net out to comfortable and still bounce.

**This is directional and the finding says so in its own words.** The opening figure is every
income logged minus every expense - not a bank balance. It knows nothing about money in the account
before tracking began, anything spent without being logged, or a card's opening balance. With no
opening balance available it stays silent rather than assuming zero.

## 2026-09-17 - Savings goals and sinking funds

A new **Goals** page for money set aside on purpose. Each goal has a target, an optional deadline,
and contributions you log deliberately - putting money in, or taking it back out. A contribution is
never written as a transaction, so saving is not counted as spending anywhere in the app, and a
quiet month is not mistaken for a month where the deposit got closer.

Each goal shows what is funded, what is left, the rate it needs, the rate it is actually getting,
and where that rate lands it. The observed rate is measured from the **first contribution**, not
from when the goal was created: a goal set up in January and first funded in June has been running
one month. A goal with no deadline shows progress and stays honest about not knowing its pace.

Goals behind their required rate, and goals with a deadline and nothing in them yet, appear on the
Watchlist with a link to the page. Funded and overdue goals stay quiet - an alert no amount of
saving can act on is one you learn to ignore. Delete is offered only for a goal with no
contributions; archiving is the answer for one with history.

## 2026-09-17 - Watchlist says when the data is too thin to conclude anything

Two new findings. **Data coverage** appears when most of the days in the selected period have
nothing logged: the totals are a floor and the budget, pace and forecast readings are not worth
acting on. **Not enough history** appears when fewer than three earlier months are logged well
enough to form a baseline, since two months have no notion of what is ordinary.

The coverage gate has always been enforced and was always silent unless the missing days happened
to fall in one long run. Thirty days each missing half their rows produced no warning at all.
Coverage is measured against days *elapsed*, so a month three days old is not reported as 90%
missing. The existing logging-gap finding no longer escalates itself: it is the evidence and stays
informational, and the coverage finding carries the weight.

## 2026-09-17 - Watchlist chases an expected deposit that was never logged

"No income logged this period" only fired when a period had *no* income at all. A month with one of
three expected deposits recorded passed that check and was still short by two.

The Watchlist now tracks each income source's own rhythm and says when one is overdue by name and
by date: "Acme Payroll has not been logged since 15 July". The allowance scales with how often the
deposit normally arrives, so a monthly salary is not chased because payday fell on a Sunday, and a
weekly wage is not ignored for a fortnight.

## 2026-09-17 - Watchlist covers bill behaviour beyond missed occurrences

Three new findings, all from figures the app already computed and showed nowhere:

- **Due soon** - what is committed in the next 14 days, before anything discretionary. Aggregated
  into one row, since five bills in a fortnight is one trip to the Bills page.
- **Put off repeatedly** - one occurrence snoozed three times or more and still neither paid nor
  skipped. Counted per occurrence, so a bill snoozed once a month for a year is not flagged; an
  occurrence later paid or skipped drops out however many times it was deferred first.
- **Costs more than budgeted** - a bill whose payments run consistently above its configured
  figure, which quietly shortens every forecast that reads it. Seasonal bills are excluded, as they
  already are on the Bill Accuracy card.

## 2026-09-17 - Watchlist covers recurring-charge changes

Four new findings about repeating charges: one that has just appeared, one that has stopped
charging, one that renews within a week, and one whose price has moved by a fifth or more against
its own average.

Each charge's cadence is measured from the gaps between the days it actually landed on, not assumed
to be monthly, and a lapse is counted in cycles - a yearly charge four days late is not news, a
weekly one is. All four are grouped under **Outstanding**, since a subscription renewing on Friday
renews on Friday whichever month's report is open. The AI Assessment tab gained an **Open, whichever
period is shown** card so these appear there too.

## 2026-09-17 - Watchlist findings can be resolved or snoozed

Each live Watchlist finding now has **View transactions** (or **Go to Bills**), **Resolve**, and
**Snooze 7 days** actions. Decisions are stored separately from the deterministic facts, keyed by
a SHA-256 digest rather than a description, amount, or other financial detail. Resolving hides the
same finding until its evidence changes; snoozes return automatically after seven days. Per-finding
transaction links use the narrowest available category, type, date, or search filter.

## 2026-09-17 - Cash-flow forecast calendar

Analytics now includes a 30-, 60-, or 90-day projection from a user-entered, dated tracked-balance baseline. It combines future transactions, settled recurring occurrences, active scheduled income and bills, and daily flexible/savings budget pace, while clearly identifying estimates and assumptions. It is a directional ledger forecast, not a reconciled account balance.

## 2026-09-17 - Watchlist links each group to where it is acted on

**View transactions in this period** moved from the foot of the Watchlist into the **In this
period** group, since it opens the selected dates. Below the **Outstanding** group it read as the
way to deal with an overdue bill, and on a month with nothing logged it opened an empty list. A
missed bill now carries its own **Go to Bills** link, where it can be paid, skipped or snoozed.
The "Nothing needs attention" state keeps the period link.

## 2026-09-17 - Watchlist no longer dates an overdue bill to the period on screen

The Watchlist listed every finding under "findings from this period", but a missed bill is judged
against the bill's own payment history, not the selected dates. Opening February 2019, a month with
no transactions, reported a live 2026 overdue bill as though it belonged there. Findings now carry
a `scope` (`period` or `outstanding`) and the Watchlist groups them under **In this period** and
**Outstanding**. The period group is always shown, so a clean period says so even while a bill is
overdue. The AI Assessment tab's "What changed this period" card had the same fault and now lists
only period findings; the bill stays on that tab in **Missed bills**. The AI prompt,
`get_assessment_facts` (MCP) and `scripts/assess.ts` all carry the distinction too.

## 2026-09-16 - Analytics Watchlist makes measured findings always available

Analytics now has a **Watchlist** tab that surfaces live deterministic findings without requiring
an AI generation: missed bills, possible duplicates, logging gaps, unusual transactions, spending
pace, cash-flow, income, and category changes. Every finding explains why it appeared and names
its severity.

## 2026-09-16 - Analytics route telemetry is privacy-safe and measurable

Every Analytics API request now emits one allowlisted JSON record to the application log. It records
the route and database durations, fetched-row and chart-bucket counts, response size, and a coarse
outcome/error code. It deliberately excludes user identifiers, dates, amounts, descriptions,
categories, labels, balances, and response content. The app stores and forwards none of it; Coolify
log retention controls its lifetime. See [analytics telemetry](docs/analytics-telemetry.md).

## 2026-09-16 - Analytics API rejects oversized reports before querying

`GET /api/analytics` now accepts at most 3,660 inclusive calendar days (about ten years) and 260
chart buckets. The limits are checked after request validation and before either transaction query,
so a direct caller cannot turn a dense daily series or an overly granular chart into an unbounded
database read. The picker blocks custom ranges over the day limit, and the API rejects excessive
bucket counts.

## 2026-09-16 - Analytics makes the transaction-type filter's scope explicit

The Income / Expense / All control now sits inside a **Transaction breakdowns** section containing
only the three reports it changes: By Category, By Label, and Top Transactions. Category Trends and
the Spending Heatmap have moved into a separate **Expense patterns** section marked **Expenses
only**, while Cash Flow and the period comparison state that they continue to use all transaction
types. The filter buttons also expose their selected state to assistive technology and retain a
44px touch target.

## 2026-09-15 - Monthly Budget Plan and Budget vs Actual

Analytics now has a Budget Performance tab for calendar months. A user can assign planned income
and expense amounts by category, classify expense allocations as Fixed, Flexible, or Savings, and
choose which categories explicitly roll their remaining amount into the next month. Every save is
an immutable revision; the report names the exact revision and save time used.

What rolls into a month is derived on every read from the earlier months' plans and what was
actually spent in them, never stored. A plan is usually saved before the month it follows has
ended, and a remainder frozen at that moment would never see the rest of that month's spending.

The report shows planned, actual, remaining, variance percentage, projected month-end actual, and
rollover in/out for every allocation. Flexible spending is projected from its average across the
same elapsed calendar days introduced by the partial-period analytics fix; fixed costs and savings
contributions are never multiplied as though they recur daily. Actual amounts link to the exact
category/month transaction ledger, and totals separately identify unbudgeted spending so they
reconcile with the ledger.

Safe-to-spend guidance reserves Fixed and Savings allocations, subtracts unbudgeted expenses, and
spreads only the remaining Flexible pool over the days left. When an active scheduled income falls
inside the month it also shows the proportional allowance until that date, counted from the first
of the month when the month has not started. The UI states how refunds, reimbursements, transfers,
and savings contributions are treated, and all amounts, including editor inputs, honor Hide
Amounts. The editor accepts thousands separators, and an amount it cannot read stops the save and
names the category rather than being left out of the revision.

## 2026-09-15 - Analytics compares only periods that can be compared

An in-progress month used to put its first few days beside the whole preceding month. September
1–15 therefore appeared to have sharply lower income and spending than all 31 days of August, and
Daily Spend divided the subtotal by future days that could not contain actuals yet.

Analytics now clips the selected period at the user’s local today and clips the automatic previous
period to the matching calendar position. A running September through day 15 compares with August
1–15; completed periods still compare in full. Cash-flow buckets, heatmap days, records, category
totals and averages all stop at the effective day, and running-period labels explicitly say “so
far.” A range that has not started returns no invented actual window.

Period-over-period deltas also use the Assessment Facts coverage gate. When either window has
transactions on fewer than 60% of its elapsed days, the UI keeps the recorded totals visible but
withholds percentage changes and explains the two coverage figures. The same calendar-progress
implementation now backs Analytics, Assessment Facts and the MCP budget-query layer, so Budget vs
Actual can build on one definition of elapsed days. Analytics also reuses the bounded timezone
validator instead of accepting offsets outside UTC-14 through UTC+14.

Today joins the coverage window only once something has been logged on it, since the day is still
under way. Counted regardless, someone who logs every evening read as 50% covered on the morning of
the 2nd (or a Tuesday, in the weekly view) and lost every comparison to an amber warning. A first
day with nothing logged yet gets a new `too-early` status and a neutral note instead. The AI
Assessment snapshot also withholds the previous period's totals along with the percentages whenever
the comparison is withheld, so the model cannot work out the change the page is hiding.

## 2026-09-15 - Credit cards: purchases are spending, and the Cards pages

The first card model (below) counted only the payment as an expense and kept what the card bought
in `credit_charges`. Testing it showed the cost: after paying BPI, the Transactions list held a
single "BPI payment", and categories, labels, search, analytics, the assessment and Claude never saw
what the card was spent on. It is turned the other way round here, before any card UI shipped.

- **A purchase on a card is an ordinary expense** carrying `credit_account_id`, counted on the day
  it was bought, so it appears in every category and label report with no card-specific code in any
  of them. The transaction form's **Paid with** field (collapsed, and it fetches cards only when
  opened) sets it for any expense; switching to income clears it
- **Paying the card is not an expense.** It is a `credit_payments` row (`PAYMENT`, or `CREDIT` for
  a refund) that only lowers what the card owes, kept out of `transactions` so nothing counts the
  same money twice
- **The rule** for linking a row to a card is `checkCardPurchases` (`src/lib/card-purchase-rule.ts`):
  an expense, on the caller's own card, with no new purchases on an archived card. It runs in `POST`
  and `PUT /api/transactions`, `createTransactionBatch` (`CARD_NOT_USABLE`) and `updateTransactions`,
  which refuses to turn a card purchase into income (`CARD_PURCHASE_INVALID`)
- **Cards pages:** Cards in the sidebar after Bills and in the mobile More menu. `/cards` lists what
  each card owes, its limit used and its due day. `/cards/[id]` shows one month:
  - what it owes, what was bought, paid and refunded
  - **Where it went**, by Category or by Label (a purchase counts in full under each label)
  - one list of purchases and payments. A purchase opens in Transactions, a payment edits in place
  - **Add Purchases** takes several lines at once with labels and a running total, saved as one
    idempotent batch; **Pay** records a payment or refund; **View in Transactions** filters the list
    by the card for that month
- **Transactions list:** a card chip on purchases, and a `creditAccountId` filter carried in the URL
- **Dashboard:** "Owed on cards" under Running Balance, since a purchase lowers the balance before
  the money leaves the bank
- Migration `20260915120000_card_purchases_are_transactions` moves any card payment rows out of
  `transactions`, turns charges into transactions (a foreign amount is kept in the description) and
  refunds into card credits, drops `credit_charges`, and removes the unused "Credit Card Payment"
  default. No seed is needed
- `/cards` is on the service worker's denylist (`PROTECTED_PAGE_PATHS`)
- **Admin switch:** Admin > Settings > Features > Credit Cards, **Admin only** (the default) or
  **Everyone**. Stored in the new one-row `site_settings` table (migration
  `20260915130000_add_site_settings`). Without access, Cards, Paid with, card chips and Owed on
  cards are hidden, `/cards` redirects to the dashboard, and the card API answers 403. Nothing is
  deleted: card purchases stay ordinary expenses, and switching back restores it all

Not yet: card due reminders (paying one would have to write a card payment, which bills cannot do),
and "Paid with" on Telegram, receipt scans, quick-log tiles and MCP.

## 2026-09-14 - Credit cards as debts: data model and API

A credit card could only be logged as ordinary expenses, so every swipe counted as spending the
moment it happened, and paying the card either went unlogged or counted the same money twice. The
August BPI statement is the case that prompted it: 7,295.28 charged, 5,000 paid, 2,295.28 carried.

Cards are now tracked as debts. `CreditAccount` is the card and `CreditCharge` holds its statement
lines, in their own table so they never reach `transactions`, which every expense total reads. Only
the payment is an expense: an ordinary EXPENSE transaction under the new default "Credit Card
Payment" category, carrying `transactions.credit_account_id`. The balance is derived from the
ledger on every read rather than stored. Charges keep their category, so a card's month can still
be broken down into what it was spent on.

- `src/lib/card-payment-rule.ts`: the one rule for what may link to a card (an expense, under the
  payment category, on an active card the caller owns). Enforced by `POST` and `PUT
  /api/transactions`, and by `updateTransactions`, which refuses to reclassify a linked payment
  (`CARD_PAYMENT_INVALID`). The batch schema strips the field, so the batch route, MCP and Telegram
  cannot link a payment at all
- `PUT /api/transactions/[id]` keeps a stored link when the request omits the field, since the
  current form never sends it; `null` unlinks
- New routes under `/api/credit-accounts` (list and create, one card's month, archive, charges).
  Deleting a card with any charge or payment archives it instead
- `DELETE /api/categories/[id]` counts charges too, since they reference categories through a
  Restrict foreign key
- Migration `20260914120000_add_credit_accounts` is additive only. After deploying, run
  `pnpm db:seed` for the new default category

No UI yet: the Cards pages, the payment picker on the transaction form and the bill link follow.

## 2026-09-14 - Analytics stops grading financial health from transaction activity

The Analytics page no longer presents a 0–100 Financial Health score. Its formula treated spending
across more categories and spending on more days as inherently healthier, called a single
period-over-period income change “stability,” and assigned confident labels without knowing account
balances, liquid savings, assets, debt, goals, insurance, or the user’s circumstances. Those inputs
cannot support an overall financial-wellbeing grade.

The existing bookmarked `tab=health` URL still opens the same tab, now named **Cash Flow Signals**.
It shows only auditable transaction-ledger facts: net cash flow, income kept, income and expense
change against the preceding period, and days with a logged expense. Zero baselines and periods with
no prior transactions show no comparison instead of manufacturing a percentage. A visible scope
note explains what the ledger does not measure, and Hide Amounts now applies to the tab’s net figure.

The AI Assessment payload and prompt no longer receive or discuss the discarded score. New reports
use `cashFlowCommentary` and are explicitly forbidden from implying an overall grade. Cached reports
with the old `scoreCommentary` field remain readable through a one-way compatibility normalization;
no database migration is required.

## 2026-09-14 - The Telegram keyboard fills spare spots from Frequent

With fewer than six saved Quick Log buttons, `/keyboard` used to leave the spare spots empty. It
now fills them with **Frequent** entries, the same "what you log most often" the Mini App grid
shows, after your saved buttons.

- A Frequent button shows its usual amount only when that amount is stable, `Jollibee · ₱180`, and
  logs in one tap. Otherwise it shows `Lunch · ₱?` and asks how much, like a saved button with no
  amount
- It logs with the entry's usual category and no labels, so your label schedules decide, exactly as
  a Mini App tap on the same entry does
- Frequent entries move as your habits change. Tapping one that has dropped out or changed its
  usual amount logs nothing and replies with the current keyboard
- Anything a saved button already covers is left out, and a Frequent button never takes a saved
  button's text
- New read-only MCP tool `get_frequent_tiles` (`budget:read` + `transactions:read`, both in the
  default grant)

No schema or data change. Send `/keyboard` once after deploying.

## 2026-09-14 - The Telegram keyboard is your Quick Log buttons

`/keyboard` used to pin three hardcoded fares. It now pins the first six Quick Log buttons, in the
order set on `/quick-log`, with a `/summary` `/recent` row underneath. Editing a button in the app
changes the keyboard too; there is no second list to maintain.

- A button shows its label and amount, `Office · ₱38`. One tap logs it with the button's own
  category and pinned labels, exactly as a Mini App tap does
- A button with no fixed amount shows `Grab · ₱?`. Tapping it asks "How much for Grab?", and the
  next message that is only a number logs it. Anything else cancels the question, and it expires
  after five minutes
- Tapping a button that was renamed, re-priced or deleted in the app since the keyboard was sent
  logs nothing and replies with the current keyboard
- New read-only MCP tool `get_quick_tiles` (`budget:read` + `labels:read`, both in the default
  grant), which is how the bot, holding no database credentials, reads the buttons

No schema or data change. Send `/keyboard` once after deploying to replace the old fare buttons.

## 2026-09-14 - A bare label name logs from Telegram shorthand

`250 tnvs` names a label and nothing else, and the shorthand logger could not write it. A clause
that is only a label name is applied as that label and cut out of the description, the rule that
lets `150 court fee, pickleball` apply Pickleball, so this entry was left with no description, and
the shorthand path writes no row without one. The whole message went to Gemini instead: a model
call to log a ride that was already described, and no log at all on a deployment with no
`GEMINI_API_KEY`. It surfaced when the `TNVC` label was renamed `TNVS`, since `tnvs` had until then
been only a transport keyword and logged instantly.

`shorthandDescription` (`src/lib/telegram/caption-labels.ts`) now uses the resolved label names as
the description when nothing else is left, so `250 tnvs` writes "TNVS" under Transportation with
the TNVS label and no model call. Only names that resolved stand in: `250 label it foo` still
leaves nothing and reaches the classifier as before. Two knock-on effects, both deliberate:
- A multi-entry message such as `250 tnvs, 180 lunch` now logs both rows instantly. The empty first
  entry used to send the whole message to the classifier, which returns a single transaction
- A label-only entry with no transport or food keyword (`100 work budget`) is still handed to
  Gemini when a key is set. With no key it now files under `Other Expense` with the label applied,
  the fallback every other unmatched shorthand entry already takes, where before it logged nothing

The transport keywords in `matchCategory` (`src/lib/telegram/category-match.ts`) now also name the
ride-hailing services in use here: `green gsm` (in either order), `indrive` and `joyride`.
`150 green gsm` matched nothing, since neither word was a keyword, so it cost a Gemini call to
recognise a car ride and filed under `Other Expense` with no key. GSM is matched by the service's
name rather than the bare acronym, because `gsm` is also a paper weight (`300 gsm cardstock`) and
a mobile standard, and a keyword match is final; every GSM ride in the ledger is written "GSM
Green" or "Green GSM". Like every keyword they match whole words only. The label is still applied
only when named (`150 green gsm, tnvs`): keywords choose a category, never a label.

## 2026-09-14 - Labels count a transaction in full

A label is a tag, and the label breakdown now treats it as one: a transaction counts its full
amount under every label it carries. It used to divide the amount evenly across them, so a 500
ride tagged `Work Budget` and `TNVC` showed 250 under each. That was added the day the analytics
page shipped, to keep the By Label percentages from adding past 100%, and it quietly halved every
label on a multi-labelled row: on production data, year to date, `TNVC` showed 17,818 against
23,047 of actual rides and `Credit Card` showed exactly half of its 8,187. It also made the chart
disagree with its own drill-down, since the transactions list beneath each bar sums full amounts.

The arithmetic now lives once, in `buildLabelBreakdown` (`src/lib/budget-queries.ts`), shared by
`/api/analytics` and `getLabelBreakdown`, which serves MCP's `get_label_breakdown` and the Telegram
`/labels` reply. There were two hand-kept copies before, and keeping them in step was a convention.

What changes for a reader:
- **Label amounts can add to more than the period total, and percentages to more than 100%,**
  when labels overlap. `total` is unchanged and is still the figure to use for spending; the MCP tool description says so, since
  an assistant summing label amounts would now double count
- **Unlabeled** is unchanged, and percentages are still against the whole period
- The By Label card gets a one-line note when it lists more than one label, and the Telegram reply
  explains the overlap only when the labels actually add to more than the total. Its old "counts
  half to each, so these add to 100%" note is gone, and so is the search reply's warning that the
  label breakdown "will show less", since both now count in full

No schema or data change. The comments that justified other decisions by the split (provenance as
a column, pinned labels over schedules, exact label matching) are reworded: their conclusions
stand, since a wrong label now inflates one instead of diverting half an amount.

## 2026-09-14 - The heatmap's drill-down says it is one

The Spending Heatmap has linked into `/transactions` since #277, but it reads as a caption rather
than a control, and it takes two taps where the By Category and By Label cards take one. The second
tap is now a full-width row at the 44px minimum, with a border and an amber ground, instead of a
line of text with a small arrow at the end of it.

The two taps stay. Both reasons point the same way. A day cell is roughly 40px in calendar mode and
between 3 and 20px in weeks mode, all under the minimum #212 adopted, so the cell cannot be the
control that navigates. And on touch there is no hover, which makes tapping a cell the only way to
read what a day cost: a cell that navigated would spend the chart's only inspect gesture on leaving
it. That is the argument `category-breakdown-chart.tsx` already makes for why the donut slices are
deliberately not links. The cell selects, the row navigates.

Multi-year ranges are unchanged. A weekday cell is an average across many dates, so there is no
single day to open, and `filterSearchParams` cannot express "every Tuesday" without a new filter
param reaching the API and the bulk-selection endpoint.

The label is `text-amber-dark`, not the `text-amber` the rest of the palette reaches for first. At
14px it is normal text, so the bar is 4.5:1 rather than the 3:1 an icon answers to, and `text-amber`
gives 3.40:1 on this ground -- 3.33:1 once the shared hover tint lands, so hovering makes it slightly
worse. The old footer had amber only on the arrow, where 3:1 governs and 3.40:1 was fine: promoting
the row to a text label is what made the ratio start mattering.

The footer moved to `heatmap-footer.tsx`, which puts `spending-heatmap.tsx` back under the component
size guideline and gives the drill-down a unit test it did not have. A day cell also reports
`aria-pressed`, which it had communicated only through colour. `e2e/analytics-drilldown.spec.ts`
passes unchanged: the cell keeps its `formatDayLabel` name and the link keeps its `drillDownLabel`
one, which is what that spec locates them by.
## 2026-09-12 - A carried-over total says so

Second finding from review on #296, and the deeper half of the one above. Echoing the type fixed how
a carried-over summary is *read*; it did nothing about where the summary came from. `placeholderData`
hands back the previous filter set's answer for every filter — another month, another search, another
category — and a single number gives the reader no way to notice.

Worse, the error path ran the wrong way round. `isError` was only allowed to produce "Totals
unavailable" when there was no data at all, on the reasoning that stale totals beat none. That is
true of data cached under the *current* filters, which is the last real answer to the question being
asked. It is false of placeholder data: if the request it stands in for fails, another window's
figure sits there indefinitely, indistinguishable from an answer.

`isPlaceholderData` separates the two cleanly. While it is set the line is dimmed and marked
`aria-busy`, and a failure gives way to the refusal instead of keeping the stand-in. Data cached
under the current filters still survives a failed refetch, which is what the original reasoning
actually described.

## 2026-09-12 - The totals carry the type they were computed under

Caught in review on #296. `useTransactionSummaryQuery` uses `placeholderData`, so the previous
summary stays on screen while a filter change is in flight — and the summary line was reading the
figures under the *live* filter. Those two disagree for the length of a request.

That would be ordinary staleness for most fields, but not for the type. The aggregate runs over a
WHERE that has already applied the type, so an expense summary always reports `income: 0`, meaning
"excluded" rather than "none". Press Income and the line rendered that as `₱0.00 received · 10
transactions` — a confident wrong answer, held for as long as the request took, built from the old
type's count and the new type's empty subtotal.

`GET /api/transactions/summary` now echoes the effective type it answered about, and
`TransactionSummaryLine` reads that instead of the live filter, so the figures and their
interpretation cannot come apart. The previous line stays on screen until the new one lands, which is
what stale data should look like. Guarding it in the hook's `placeholderData` instead would have
worked, but leaves the field readable under the wrong type by anything that later consumes it.

An unreadable `type` is still refused with a 400 rather than defaulting to ALL — a silent widening
would make the summary describe more rows than the list shows while echoing a type the caller trusts.

## 2026-09-12 - The way back becomes an arrow

The drill-down back link was a bordered row above the toolbar controls reading
"Analytics · September 2026". It is now an arrow at the head of the first row, immediately left of
the search box, with the destination carried as its accessible name instead of as pixels.

Two problems, one of them substantive. The row spent a whole line of a phone screen on one 16px
arrow. And the period it named was the *analytics* span, which a drill-down deliberately does not
share with the ledger's own filter: a heatmap day drill-down filters the list to that one day while
the link returns to the whole span. Step the transactions period to another month and the back link
confidently named a third one. The old code was right that the label could not be built from the
page's filters; the conclusion it drew was to name the destination anyway, and naming neither is
better. Two periods on one screen that disagree read as a bug in whichever the reader trusts less.

So `analyticsReturnTarget` no longer returns `periodLabel`, and `AnalyticsReturnTarget` is just an
href. The property that field's tests were really demonstrating — that a day drill-down returns to
the span, not the day — is now asserted on the href.

It stays inside the toolbar. That was reconsidered and put back: the toolbar is this page's one
sticky element, and on the page heading the arrow would scroll away from a long list. An installed
PWA opened cold on this URL has no browser back button to fall back on, which is the case the
component exists for.

`TOUCH_HIT_AREA_CENTERED` in `utils.ts` is the square variant of the 44px rule, for the 36px arrow.
Unlike the vertical-only spelling it reaches past the button horizontally, so it is only safe where
nothing interactive sits within the 4px overhang — here the search box is 10px away.

## 2026-09-12 - One filter rail, and a total the list never had

The transactions toolbar was four stacked rows on a phone and rendered the same type toggle three
times. A mobile row carried the period picker and a compact toggle; a second row, `sm:flex lg:hidden`,
carried the toggle again with full labels; a third carried the count and the chips. Only the compact
copy had an `aria-label`, so the screen-reader name of one control changed with the viewport.

Rows two through four are now one horizontally scrollable rail
(`transaction-filter-rail.tsx`). Which controls appear is still a breakpoint question, answered by
hiding items inside one row rather than by stacking rows. The toggle exists once, with both
spellings on the same button and the full word as its accessible name at every width.

The rail's scroll container carries 2px of vertical padding, and removing it breaks something
invisible: `overflow-x: auto` forces the other axis to `auto` too, so the rail clips vertically, and
the 44px hit areas on the 36px chips overhang by exactly 4px at each end. The pseudo-elements have no
paint, so the clipped targets look fine and simply stop responding near their edges. `TOUCH_HIT_AREA`
in `utils.ts` is the shared spelling of that pattern, which had been hand-repeated in about ten
places.

The toolbar's bare count is gone. It repeated the number the page header was already showing, and it
was the least useful thing that could occupy a row. In its place is what the header cannot show:
what the filtered rows add up to. `GET /api/transactions/summary` answers `{ count, income, expense,
net }` over the same `buildTransactionWhere` the list uses, and the line signs the figure only where
the sign carries information — a type filter has already picked a side, so `spent` and `received`
take no sign, while All shows a signed net. The case that prompted it is the analytics drill-down,
where a label and a type are both pinned and the total of what was selected was unavailable
anywhere.

The endpoint is separate from the list rather than a field on it because the list is fetched page by
page in infinite mode, and a total riding along would re-run the aggregate on every scroll to produce
the same answer. Keyed on the filters alone, it runs once per filter change; every existing mutation
already invalidates the `transactions` root, so it refreshes with the list.

One thing fixed on the way past: an active filter that shows no chip — a category whose name has not
loaded yet — used to hide Clear all along with the empty chip row, leaving no way out of it. Clear
all is now pinned outside the scroller and rendered independently of the chips.

## 2026-09-11 - One owner for the highlight link (#291)

No behaviour change. `?highlight=<id>` resolution moved out of `transactions/page.tsx` into
`useHighlightedTransaction` (`src/hooks/use-highlighted-transaction.ts`). It had been two refs, a
piece of state and two effects in the page, coordinated with the URL mirror, and three review rounds
on #289 each found a bug in the previous round's fix. No single place answered "what state is this
link in?", so each fix had to reason about several variables at once and missed one.

The hook holds one reducer with three states (`idle`, `fetching`, `spent`) and reports `pending`, which
the mirror waits on. It still never writes the URL: the mirror stays the only writer.

The lookup is now cancelled by an effect cleanup, which #289 had ruled out. That rule was about the
effect's dependencies rather than about cleanups: the request shared an effect with the loaded rows,
which change on their own as pages arrive, so the cleanup dropped a reply that was still wanted. The
request now lives in an effect keyed on the id being fetched and nothing else, so a cleanup runs only
for a newer id, a dropped parameter or an unmount. Those are exactly the replies nobody wants, and
that makes the separate lookup ref unnecessary. It also covers asking for the same id again while
the first request is still out, which the id comparison let through as if the old reply were the new
one. One visible difference follows: a lookup that fails after the page has unmounted no longer
shows its error toast on whatever page the user moved to. A dropped parameter already behaved that way.

Review on #292 found one bug the move carried over rather than introduced. A newer id that arrived
while the list was loading waited for the list before anything released the older one, so the older
lookup's reply was still wanted and opened the row that had been replaced. #289's code had the same
early return. Nothing reaches it today, since both producers sit on another route, but any claim on
a different id is now released before the loading check.

`use-highlighted-transaction.test.tsx` covers the guards `e2e/transaction-highlight.spec.ts` cannot
reach, and each test was confirmed to fail with its guard removed. The Playwright spec passes
unchanged.

## 2026-09-10 - Drilling down from a breakdown (#277, #279)

Every breakdown on `/analytics` answered *how much* and none of them answered *on what*. The By
Category rows, the By Label bars and a selected day in the Spending Heatmap now link into
`/transactions` filtered to the rows that produced the number. The Breakdowns card also opens on
Expenses instead of All, which mixed income categories into the same donut ring as the spending the
card exists to explain.

### The window had to exist before the link could be honest

`TransactionFilters` could only say `month`. Analytics works in arbitrary periods -- "last 90 days",
a custom span, one heatmap day -- so a drill-down would have snapped to the containing month and
shown a different set of rows than the number the user tapped. #282 landed the window on the server
(`period` / `from` / `to`, refusing a half-specified or backwards range because
`/api/transactions/selection` materialises bulk edits from these same filters) and #283 gave the
ledger its picker, and #284 put the selected period in the address bar; this change is the caller
that arrives with a window already chosen.

That last one had to be reconciled rather than merged around. #284 mirrors the page's period back
to the URL on every change, and a mirror that writes only the period **removes** the category a
drill-down arrived with -- at which point the reader, seeing the URL change, takes it off the
filters too and widens the list the user had just narrowed by tapping a row. So
`transaction-period-url.ts` now carries the narrowings as well, and `buildTransactionsHref`
serialises through the same function the page mirrors itself with. One place names these params, in
both directions, so a link cannot carry one the page would then drop. The page also claims its own
writes before making them, since a mirror describing the current state is not a navigation asking
it to change -- without that, the advanced filters, which are deliberately not in the URL, would be
reset by the page's own mirror on every edit.

Filters flow one way: **in**. A URL carrying them imposes them; later edits stay in local state, so
typing in the search box does not rewrite history per keystroke. Losing the query resets the list,
because the nav item for this page is a plain link to `/transactions` and renders as *active* while
a drill-down is on screen -- clicking it is how someone asks for the unfiltered list back, and the
route not changing means the page is never unmounted to reset itself.

### Two things the analytics payload forced

A category row's `id` is the composite `<categoryId>:<TYPE>` the API keys the breakdown by, since
one category can carry both income and expense rows. Passing it through whole matches nothing in
the database and lands on an **empty list rather than an error** -- the worst failure shape
available -- so it is split and the type travels with the category.

The heatmap's day count includes income, so its link carries no type filter: narrowing to expenses
would open fewer rows than the line beside the link promises. Weekday mode gets no link at all,
because those cells are averages across many dates and there is no single day to open.

### What is deliberately not clickable

The donut slices. The ring is 27px thick and a 1% category is a sliver of arc, both under the 44px
minimum from #212, and an SVG sector cannot take the pseudo-element hit-area trick the preference
switches use. The stronger reason: the donut has no hover, so a tap on a slice is how the tooltip is
read on touch. Navigating away would spend the chart's only touch interaction on a destination the
row beside it already offers with a real label and a full-size target.

## 2026-09-09 - Quick Log on the dashboard (#275, phase 1)

`/quick-log` had CRUD, one-tap logging, pinned labels and the idempotency machinery, and was a page
you had to go and find. Counting the actions before a thumb reaches a tile: two in the Telegram
Mini App, two on desktop via the sidebar, and **three** on a phone -- land on `/dashboard`, open the
tab bar's More menu, then Quick Log. The web app was slower than Telegram at the one thing the
feature exists for.

`QuickLogStrip` puts the first six buttons on `/dashboard`, which is the manifest `start_url`, so a
tile is one tap from a cold launch of the installed app. Nothing changed server-side: no migration,
no API change, no new dependency. `quick-tile-writes.ts` already accepted `createdVia: "APP"`.

### The extraction came first, and that ordering is the point

The tap logic lived inline in a 426-line page component. The strip could have copied it; every rule
in `pending-taps.ts` was a bug first, so a second hand-written copy of claim/release/replay is a
second chance to reintroduce one. `useQuickTap` (`src/hooks/use-quick-tap.ts`) holds it once and
both surfaces consume it -- the same argument `quick-tile-writes.ts` makes about the server, applied
to the client half. The page drops to 302 lines.

The two surfaces share the one `sessionStorage` store rather than being scoped per page, which is
the correct reading of an unresolved tap: it belongs to the tab, not to whichever page started it,
so a tap begun on the dashboard stays replayable from `/quick-log`.

Because the extraction is meant to change no behaviour, `pending-taps.test.ts` and
`quick-tiles/route.test.ts` were required to pass **untouched**, and did.

### The chrome logs, `/quick-log` manages

The rule any further surface follows. No edit, delete, reorder or overflow menu outside
`/quick-log`: a third caller that can *edit* is a third place the tile cap, the duplicate-label
refusal and the label rules can come to disagree, while one that can only tap adds none of that. It
also bounds a mis-tap on the app's landing screen to a transaction -- visible in the ledger and
deletable -- rather than a deleted button.

Which six show is not a decision the strip makes. Tiles arrive in `sortOrder`, so reorder on
`/quick-log` is already the control over what appears on the dashboard, and no second setting was
built for it.

`QuickTileChip` is a second component rather than a `variant` on `QuickTileCard`. The card carries
category text, label pills, struck-through stale pins and a menu, which is right where you edit and
wrong where you glance; they share `QuickTileView` and nothing else. The `fallsBack` warning
survives the trim even though the category name does not, since a tile whose category was deleted
files somewhere its label does not say.

The strip renders **nothing** when the query errors, which is the case worth having a test for. A
failed fetch leaves `tiles` empty exactly as a new account does, and an "add your first button"
panel would report a network problem as a fact about the account. No shimmer either: the tiles query
resolves alongside the much heavier dashboard read that already gates the page behind a skeleton, so
a placeholder would only be a promise the empty case then breaks.

Riding along: a "Quick Log" entry in the dashboard's add menu and FAB, and one `shortcuts` entry in
the manifest so a long-press on the installed icon lands on the grid. One entry pointing at the page
rather than one per button -- the manifest is static and cached, so per-tile entries would go stale
the moment a button was renamed; Chrome on Android renders only the first three regardless, and iOS
renders none.

### Four fixes out of review, and a sixth tap-key bug

The one that mattered: **claim and release now read-modify-write the shared store rather than a
snapshot.** `useQuickTap` is mounted per surface, but an in-flight `runLog` outlives the page that
started it, so a dashboard tap settling after the user followed the Manage link wrote its own stale
copy back over storage and deleted a key `/quick-log` had claimed in between. The next press of that
button posted a *new* key for a write that may already have committed -- a duplicate, which is the
exact failure `pending-taps.ts` exists to prevent, reached through the very behaviour its comments
already anticipate ("the request failed, let me refresh"). It is the twin of the fourth bug in that
file's list rather than a repeat: that one is about *when* release runs, this about *what it
computes from*, and it only became reachable once a second surface could tap. The read-modify-write
went into `claimPendingTap`/`releasePendingTap` rather than the hook so it could be tested, and the
test was confirmed to fail against the snapshot version. The ref left in the hook is a mirror, which
still earns its place in a browser that refuses storage: there the shared read answers `{}`, and a
retry would otherwise have no key at all.

Three further rounds of review each found a different hole in the *same* fallback, and the fourth
made the shape of the mistake plain rather than the mistake itself:

1. A release computed from a snapshot deleted a slot another surface had claimed since.
2. Merging that snapshot behind storage resurrected a slot storage had **settled** -- a completed
   key reused, the finished transaction replayed, "Already logged" for a purchase never recorded.
   Storage wins every slot it reports; it says nothing about one it has settled.
3. Judging availability on the read alone missed that a store can answer `getItem` and refuse every
   `setItem`. Available-and-empty and cannot-be-written are the same value and opposite facts.
4. A surface mounting after such a failed write started empty and lost the claim outright.

Only the third was a regression against `main`; the rest were new surface area. But four rounds on
six lines is the signal, and all four are one mistake: **a per-instance copy of state that is not
per-instance.** So the record moved to module scope in `pending-taps.ts` and the hook now holds none
of it -- the ref, the mount effect and the parameter all go, and `useQuickTap` gets shorter. Module
scope is the accurate scope rather than a convenience: shared by every surface in the tab, gone on a
reload, never crossing tabs, which is `sessionStorage`'s scope exactly. `writePendingTaps` writes
both copies in one call so they cannot disagree, and neither is ever merged into the other.

The measure of it: bug 2 is now **unrepresentable**. Reinstate the merge and the suite still passes,
because with both copies written together the merge is a no-op. Bugs 1, 3 and 4 are pinned and name
themselves on revert.

The other three: the tile query is now started at the top of `dashboard/page.tsx` so it runs
alongside the dashboard read instead of after it -- the strip mounts inside the `stats` branch, so
the parallelism its own comment claimed was not actually happening, and the strip dropped in late
shoving Upcoming Bills down. Quick Log no longer disappears for accounts with receipt scanning off,
which happened because it joined a menu `canScan` gated wholesale; scan is now the only entry that
gating removes, and the header always renders the dropdown. And the strip's manage link gets the
44px hit area AGENTS.md requires, via the documented pseudo-element rather than by growing the row.

The chip still does not print the fallback category, which was also raised. The warning triangle
stays and the destination is now in the `aria-label` as well as `title`, since a touch user cannot
hover; printing the category name is the density this component deliberately exists without, and the
full picture is one tap away.

Phases 2 (Ctrl/Cmd+K palette, undo in the toast) and 3 (offline tap queue) are described in #275 and
deliberately not built yet.

## 2026-09-09 - AGENTS.md split into path-scoped rule files (#271)

`.claude/CLAUDE.md` imports `AGENTS.md`, so all 803 lines and 25,279 words of it were injected
before the first prompt of every session. Most of it is area-specific: the Telegram Mini App alone
is 4,589 words and Key Patterns is 12,083. A session fixing a Tailwind class paid for the
receipt-scan quota rules, the MCP rate limiter and the bill-date arithmetic.

A file under `.claude/rules/` carrying a `paths:` frontmatter key is held back and injected only
when a file matching one of its patterns is touched. That is the only mechanism that saves
anything, and the part worth writing down is the trap next to it: a rule file **without** `paths:`
loads eagerly, exactly like CLAUDE.md. Splitting content there without the key saves nothing at
all and looks identical from the inside.

**A bare directory entry matches every file beneath it**, so `src/app/api` is a live trigger for
`src/app/api/health/route.ts` and a trailing `/**` adds nothing. That decides whether most of this
works at all, since 31 of the 100 patterns are bare directories, `src/lib/telegram` and
`src/lib/mcp` among them. Review disputed it, reading the documented examples, which are all
explicit globs, as the only form that matches. So it was checked against the running binary rather
than argued: with `api-routes.md` scoped to `src/app/api` and nothing else, a session that read the
health route quoted back a route description appearing nowhere under `src/`, and a session that
read nothing reported it absent. The explicit `src/app/api/**` form was then checked the same way
and also injects, so the two are interchangeable here and the shorter one is kept.

Nine rule files, 100 patterns. Eager load falls from 25,279 words to 3,346, an 87% cut. Across the
repo the mean file now pulls 3,502 words of rules and 37% pull none.

### Every word moved verbatim, and that is checked rather than claimed

Text was cut by line range out of the committed blob with `sed`, never retyped. This file records
decisions and the reasons behind them, and the reasons are the value; a paraphrase would have
destroyed the work while looking like a tidy-up.

The proof is a sorted line-set comparison against the base: zero original lines lost, zero
duplicated, and every line the comparison reports as new is frontmatter, a heading, or an index
entry. It was re-run after each of the seven commits.

### What stays eager

Anything no file path could ever trigger. `pnpm build` versus `pnpm build:deploy` and the account
of #192, because no path triggers a build. Cron Jobs, which is Coolify dashboard configuration.
`ALLOW_REMOTE_DB`, which guards `db:migrate` and `db:push`. The Database seeding operations. Plus
the orientation sections, the UI providers, and the app-wide `timezoneOffset` rule, which belongs
nowhere narrower.

### It also un-truncated the file for Codex

Codex concatenates AGENTS.md from the repository root down and stops once the combined size
reaches `project_doc_max_bytes`, 32 KiB by default. It does not warn, it just stops. This file was
159.8 KiB, so Codex had been reading its first 289 lines of 803 and nothing after: Cron Jobs,
Database, Testing, the whole of Key Patterns, the API route reference, Design, Code Style, Rule
Strictness and the PR checklist never reached it, and the cut landed mid-sentence inside a
paragraph about quick tiles. At 26.0 KiB the file now fits, so Codex reads all of it for the first
time. There is 6.2 KiB of headroom and a test pins it, since the property reverts silently the
moment the file grows back.

Nested AGENTS.md files were considered as the Codex-native alternative to the index and do not fit:
Codex walks root to *current directory*, so a nested file under `src/` is only read when Codex is
launched inside `src/`, and a rule like the Telegram one spans nine directories anyway.

A new **Detailed Rules** index names each file, what it covers and what triggers it. Codex reads
AGENTS.md and cannot discover `.claude/rules/` on its own, so for every reader but Claude Code the
index is the only route in, and its "Loads on" list is the only statement of when to open a rule.
That list is therefore literal and exhaustive rather than a summary, and asserted equal to the
frontmatter it describes: one edit here managed to disagree in both directions at once, adding
`validations.ts` to telegram.md's `paths:` while listing it under mcp.md, so the file that loads it
went unmentioned and a file that does not claimed to.

### The defect this kept producing, five review rounds running

Rules were filed by the feature that motivated them rather than by the file they constrain. Every
round found more of it, each reaching a layer further out than the last: filenames, then symbols,
then client surfaces, then tool mappings and manifests, then the app routes an MCP rule governs.
Twenty-one instances in total, all real.

Three are worth keeping:

- `budget-queries.ts:810` carries the comment "`dayKey(utcDayStart(...))`, never `formatLocalDate`"
  and matched nothing that explained it.
- `mcp/server.ts:1233` **is** the expression `transactions.md` quotes verbatim, and did not load it.
- "Bill dates are calendar days, not instants" and "Local calendar days on read rows" were adjacent
  in AGENTS.md, a rule and its exception, and went to different files. Routing the second to
  `transactions.md` was the error; its own neighbours said so, since it sat between the bills bullet
  and one that went to `mcp.md`. Moved there, verbatim, back beside the bullet that followed it.

The remaining 22 broken adjacencies were audited by looking for pairs sharing a distinctive
identifier. Only that one is a rule and its exception; the rest state the same thing on both sides
or already co-load.

### The test, because none of this fails loudly

`scripts/rule-paths.test.ts` pins what review had been catching by hand. Both ways a rule file
stops working are silent: no `paths:` key and it loads eagerly with correct content and no error,
and a pattern naming a renamed file matches nothing, so the rule stops arriving where it applies,
which from the inside is indistinguishable from there never having been one.

It also asserts that each rule file's index entry lists exactly the paths its frontmatter
declares, and that each opens at `#` rather than `##` -- several are injected one after another,
and a file opening at `##` presents as a subsection of whichever rule came before it, which is how
the whole API route reference once read as bill-scoped material. Every assertion was confirmed to
fail against a deliberate break, the index one against a replay of the real mismatch.

### The rest

- Deliberate path overlaps, because the coupling is real rather than sloppy: `assessment-facts.ts`
  is claimed by telegram, assessment and mcp, and `preferences/route.ts` by mcp, telegram and
  receipts. Those two are the most expensive files in the repo at 13,750 and 14,160 words, still
  roughly half what every session used to pay unconditionally.
- `validations.ts` is named by six rule files and only two claims were taken, `assessmentReportSchema`
  and `HH_MM`, both of which fail silently at the definition rather than at a caller. Taking all six
  would load about 17,000 words on any of its 47 schemas and undo the change.
- Cross-references are not paths. A rule citing `settleBill` or `prisma` as context does not claim
  the file, or `telegram.md` would claim half of `src/lib`.
- `REVIEW.md` is the repo's other instruction file and the split had left it unreconciled. It sent
  reviewers to `src/app/sw.ts` for the `NetworkOnly` list, which has not been there since the list
  moved to `PROTECTED_PAGE_PATHS` in `src/lib/protected-paths.ts` so a test could reach it, `sw.ts`
  not being importable under jsdom. Both mentions corrected; `sw.ts` still applies the strategy, so
  that half of the claim stayed. Every other path it names was checked and is real.
- Its skip list, which tells reviewers to ignore changes only to `CHANGELOG.md`, `README.md` or
  `AGENTS.md`, deliberately does **not** gain `.claude/rules/`. Five review rounds on this PR found
  twenty-one real defects in those files, so exempting them is the opposite of what the evidence
  supports.

## 2026-09-09 - Quick Log: a web editor for the quick-log buttons, and pinned labels

`TelegramQuickTile` already stored the thing a "custom frequent transaction" is -- a named button
carrying a note, an optional amount, a type and a category, which one tap turns into a transaction.
It had no editor outside Telegram. The only ways to change one were `/tg` inside a Telegram webview
and `scripts/seed-telegram-quick-tiles.ts`, which is why the table is named after a client rather
than after what it holds.

`/quick-log` is the missing surface: list, create, edit, reorder, delete, and tap to log. **The same
rows**, not a second table -- a button made on a laptop is on the phone's grid on its next launch,
with nothing to sync and no second set of rules to keep honest. It sits above Bills in the desktop
sidebar and in the mobile More sheet.

### The rules moved down, and that is most of the change

The `/api/tg/*` routes held the rules inline in their bodies: the twelve-tile cap, the duplicate
label refusal, the effective-row category check, the conditional `updateMany` that makes an edit
depend on the world it was judged against, the replay-before-resolve ordering on a tap, the tile
being the authority on its own amount. A session-authenticated door onto the same rows needs every
one of them, and writing them twice is precisely what `assess.sql` and `assessment-facts.ts` did to
each other -- same nine questions, two answers, nothing to catch it, and the gap widening while it
sat.

So `src/lib/quick-tile-writes.ts` owns them, injected with `prisma` and a `userId`, and both route
layers are mappings from a `reason` to a status code through one shared `quickTileStatus`. That
mapping is shared rather than restated because both clients read a 4xx as proof nothing was written
and act on it. The existing `/api/tg` tests were the guard for the extraction and pass with no
assertion changed -- only their Prisma mocks grew the delegates the shared module reads.

### Pinned labels, and why they beat schedules

`TelegramQuickTileLabel` is the additive table the Mini App notes said was coming. A pin **wins over
auto-apply schedules** for that tap, which falls straight out of `createTransactionBatch`'s existing
tri-state: `undefined` runs schedules, `[]` opts out, an explicit list is both an instruction and an
opt-out. The user named these labels on this button, and a schedule guessing over a named one moves
money in `getLabelBreakdown`, which splits one amount across whatever a row carries.

A tile with no pins omits the key **entirely** -- never `[]` -- which is the behaviour every button
had before this existed. That distinction is invisible in every response and lives inside the
function every unit test stubs, so it is asserted on the call arguments in
`quick-tile-writes.test.ts` and proved for real in `verify-telegram-miniapp.ts`.

Three things about a pin that could otherwise go wrong quietly:

- **A label whose type excludes the button's is refused at the edit, not filtered at the write.**
  `createTransactionBatch` type-filters explicit ids silently, so accepting one would show the label
  in the editor and then not write it -- the failure `caption-labels.ts` reports as `incompatible`
  rather than dropping. The check runs against the *effective* row, so a bare `type` flip that
  leaves an incompatible pin behind is caught even though the patch names no labels -- but only
  where the pins actually **move**. Judging an unchanged, unnamed set locks the caller out of a
  button that was already mismatched, which the Mini App's picker-less editor could then never
  rename. That is the rule `updateTransactions` and `updateBill` already follow.
- **A pin can stop applying after it was saved.** `PUT /api/labels/[id]` narrows a label's type and
  knows nothing about buttons. So `applies` is recomputed on every read, the rule
  `resolveTileCategory` already follows for the category, and the tap filters on it rather than
  leaving it to the silent filter downstream. The card renders such a pin struck through.
- **Filtering every pin away returns the button to schedules**, rather than sending an empty
  opt-out nobody asked for.

Pins are edited only from the web page. The Mini App editor gets no label picker: three taps is its
whole premise.

### The rest

- `created_via` names the surface, not the code path -- `TELEGRAM` from the Mini App, `APP` from the
  web page -- and neither carries an `mcp_token_id`. It is passed into `logQuickTile` explicitly.
- The amount prompt is a plain decimal field. The Mini App's custom keypad exists because an OS
  keyboard resizes Telegram's webview mid-entry; a browser has no such problem and a second keypad
  would be a second thing to maintain.
- The Frequent list is offered here too, read-only, with one action: make a button. Tapping it makes
  the entry disappear by itself, since the server excludes a configured tile's description by token
  containment and every spelling goes with it.
- `/quick-log` is in `PROTECTED_PAGE_PATHS`. The list is a denylist that fails open and this page
  renders the same amounts `/tg` does.
- `verify-telegram-miniapp.ts` gained the label checks its own docstring had been claiming, and its
  reorder check now sends the whole id set rather than two ids of a larger grid.

## 2026-09-08 - One habit, one slot in the Frequent grid (#268)

The Frequent section shipped with #259 and spent five of its six slots on two things. Real data,
the same day:

```
9x  uv express & jeep fare    mode=38    (78%)
6x  uv & jeep                 mode=38    (50%)
3x  jeep & uv                 mode=38    (100%)
13x gsm green                 mode=231.5 (15%)
4x  gsm green ride            mode=247   (25%)
```

Three of those are one commute and two are one ride. A grid meant to surface six habits surfaced
two, and `Pandesal` -- a real one -- was pushed off the bottom by a second spelling of a button
already on the grid. `jeep & uv` against `uv & jeep` is the tell: not different words, only a
different order.

`deriveFrequentTiles` grouped by `foldDescription`, an **exact** match once case, typographic
apostrophes and repeated whitespace are normalised. That is all it was ever meant to be -- #250 and
#252 stretched it to apostrophes and deliberately stopped. `excludeKeys` had the same shape, so
configuring `UV Express & Jeep fare` as a tile did not remove `uv & jeep` from Frequent underneath
it: the redundancy survived the one action a user would take to fix it, which is what made this
worth a change rather than a note.

Three layers, and `foldDescription` is not one of them. It also drives duplicate detection,
recurring-charge creep and income concentration, so sorting its tokens would make `Mirea Rent` and
`Rent Mirea` one charge in the assessment and silently move a financial finding. The stronger key
is `frequentKey`, in `frequent-tiles.ts`, built on top of that rule rather than beside it.

**Tokenised in the order written.** A token with no letter or digit is dropped, so the dash in
`UV Express - Office to House` is not a word -- tested with `\p{L}`/`\p{N}` and not `a-z0-9`, or
`Piñata` loses half of itself and `e-load` becomes two words a bare `load` then contains.

**Word order is not sorted away, and the two attempts to sort it are the part worth recording.**
Sorting is the obvious way to collapse `uv & jeep` and `jeep & uv`. It was tried twice and merged a
*direction* both times: unconditionally it merged `Office to House` with `House to Office`, and
gated on a conjunction it merged `Office & House fare` with `House & Office fare`, which carries no
preposition to notice.

Neither is cosmetic. Six 38 trips out and three 80 trips back become nine rows whose modal amount is
38 at a 67% share, which clears `FREQUENT_STABLE_SHARE`, while `description` is the most recent
spelling -- so the tile reads as the *return* trip and one-taps the *outbound* fare. A wrong fare,
written with no confirmation, by the grouping step, in the very change whose argument was that a
wrong merge must never reach a write. The suppression rule was reasoned about carefully and the
grouping rule was not.

The lesson is that **commutativity cannot be read off the text**. `&` joins two things; whether
their order carries meaning is semantics no token test can see, and each guess was breached by a
phrasing the previous one had not considered. A third heuristic would have been a third guess, so
sorting is gone instead.

Nothing was lost by removing it: on the real ledger the output is identical either way, because
`containsEitherWay` already suppresses both variants under the `uv express & jeep fare` that
contains them -- containment does the work without ever deciding whether order carries meaning. The
residual gap is that two *bare* order-variants with no containing superset each keep a slot. That
costs a slot on a grid, where the merge cost a fare in the ledger, and this module already prefers
the visible mistake to the silent one.

`containsEitherWay` needs its own guard for the same reason: it compares token *sets*, and
`{office, to, house}` equals `{house, to, office}`, so two directions would be collapsed at
suppression even with grouping order-aware. Equal-sized sets are therefore never a duplicate.

**Containment suppression** after ranking, and **before** the cap, so a suppressed variant hands
its slot to the next real habit instead of leaving a hole. Both directions, because ranking is by
count and not by length: `gsm green` (13x) survives over the longer `gsm green ride`, while
`uv express & jeep fare` (9x) survives over the shorter `uv & jeep`.

Suppression, deliberately not merging. Merging is the obvious reading of "deduplicate" and is wrong
here: the `gsm green` pair carries modes of 231.5 and 247, so a merge has to pick between two real
amounts, and `description` is deliberately the most recent spelling, so a plain trip could end up
captioned with the longer variant. The two mistakes do not cost the same, the asymmetry
`caption-labels.ts` already argues about labels -- a wrong suppression loses a button, visible on
the grid and recoverable in the editor; a wrong merge offers a wrong amount under a wrong
description and one tap writes it. It also keeps every `count` honest, since an absorbed group's
occurrences never move to the survivor.

Still nothing fuzzy. A set relation, no edit distance, no similarity score, no threshold to tune.
The accepted cost is that a genuinely distinct trip sharing every word loses its slot -- `Grab`
takes it from `Grab to airport` -- and that is pinned by a test so it is recorded here rather than
discovered on somebody's grid. The recovery is to configure the airport trip as a tile, which is
the surface that exists for a thing you want to name yourself.

**`excludeKeys` matched by containment too**, taking raw descriptions folded on the way in rather
than pre-folded keys, so a caller cannot pass one folded by a rule that has since moved on. This is
the layer that makes the grid self-heal: tapping a tile writes one fixed description, so the
variants stop accumulating and age out of the 60-day window on their own.

On the real ledger the same rows now yield three distinct habits instead of five entries for two
things:

```
13x GSM Green              231.5  asks
 9x UV Express & Jeep fare     38  ONE-TAP
 3x Pandesal                   40  ONE-TAP
```

An interim version of this change reported a fourth, `Astra to Mirea` at 4x, and it is worth saying
why it is gone: it was two trips each way over two days in July, merged by the very direction bug
above. Four trips between two places, five weeks ago, is not a current habit, and the honest answer
is that it does not earn a button. That figure is the reason to distrust a merge that looks like a
discovery.

## 2026-09-08 - A quick-log grid inside Telegram (#259)

`quick-keyboard.ts` pins three fares to a `ReplyKeyboardMarkup`, and it works. It also stated its
own ceiling in its own comments, and every part of that ceiling had become the thing in the way.

A reply-keyboard button **sends its label verbatim as an ordinary message**, which is exactly what
made it so cheap -- the button *is* the message, no new write path and no state. It is also why a
button can never ask "how much?", so Grab, taxi and a lunch that is 150 one day and 220 the next
got no button at all, which is most of what actually gets spent. The amounts were hardcoded, and
the file said why: storing them per user means a column, an editor and a settings page, which is
most of the work the approach existed to avoid. And nothing adapted -- the three buttons were the
three somebody guessed at once.

The trade flipped for a different reason than the one anticipated. A Mini App **is** the editor, so
the editor stopped being an additional cost and became the surface being built anyway. Changing 38
to 40 should not be a commit and a deploy.

This supersedes #208 and #209, both specified and then closed undone. The reply keyboard **stays**:
it is zero latency and needs no webview, so nothing regresses when the Mini App is slow or
unreachable.

### Identity, and why it is a new column

`users.telegram_user_id`, not the MCP token's owner. The bot needs no such link because it writes
through a token already bound to a user; a Mini App cannot use that token, because the page runs in
a browser and a credential shipped to a client is a leaked credential. Deriving identity from
`TELEGRAM_MCP_TOKEN` would have coupled the Mini App to the bot's write credential, so rotating the
token would silently break it and `mcp_tokens.revoked_at` would come to mean two things.

The gate is three independent conditions and all are required: the payload is signed by *this* bot
and is fresh, the id is in `TELEGRAM_ALLOWED_IDS`, and it resolves to a linked account. The
allowlist is the operational switch and the column is the identity; either alone answers half the
question, and a link left behind after an allowlist entry is removed would keep working if only the
column were consulted. `parseAllowlist` was lifted out of `bot.ts` and shared, because two parsers
drift in the direction that matters -- a Mini App reading the list more loosely would serve
somebody the bot refuses to talk to.

`verifyInitData` is the whole security boundary, so it is a pure function with no Prisma, no
environment reads beyond the token it is handed, and its own fixed test vector. Three things worth
not relearning: the key/message order in Telegram's algorithm is the reverse of the intuitive
reading (the constant is the key, the token is the message), and getting it the other way round
produces a stable, plausible digest that never matches; the check string covers **every** field
including ones nothing here reads, since Telegram keeps adding them; and the freshness window is
24h rather than the hour that reads as safer, because Telegram does not refresh `initData` while
the app stays open, so a shorter window produces 401s the page cannot recover from. The window
bounds replay. What bounds *use* is the allowlist and the link, both revocable in a second.

No cookie. Telegram re-supplies `initData` on every launch and revalidating it is two HMACs; a
session cookie would be a second auth system beside NextAuth with its own expiry, refresh and
revocation questions, and would not survive the third-party iframe anyway, since NextAuth's cookie
is not `SameSite=None`. `/tg` and `/api/tg` therefore stay **out** of the middleware matcher, and
`middleware.test.ts` pins the absence so it cannot be tidied away as an oversight.

### Tiles as data, and Frequent

`TelegramQuickTile` is a table, not a Json column or a `String[]` of ids. Editing means create,
rename, reorder and delete one at a time, and a JSON array makes each of those a read-modify-write
of the whole list where two edits in flight lose one. A table also gets a real foreign key --
`onDelete: SetNull`, so deleting a category leaves the button working and the log path falls back
to `matchCategory`, which the shorthand path already does.

`label` and `description` are separate fields, because the grid is three columns on a phone and the
ledger is read a year later: "Office" is a good button and a useless description. `amount` is
nullable and NULL *is* the "ask" state; a `kind` enum beside it would state the same fact twice,
and two statements of one fact can disagree.

`resolveTileCategory` is the runtime successor to a compile-time guarantee. `quick-keyboard.test.ts`
could assert `38 fare to office` resolves to Transportation because `QUICK_FARES` was an `as const`
list; once tiles are user data the same property has to be answered at three runtime moments -- on
save, on read, and on the write -- and one function answers all three so the editor's promise and
the write's behaviour cannot drift apart.

Frequent is the half nobody configures. Six rules earned their place:

- **A derived tile never logs an inferred amount on one tap unless it is stable.** The user may
  assert a fixed amount; the system may never infer one. Below 60% modal share the tile still
  appears -- the description is worth not typing -- but the pad opens and asks.
- **The mode, not the mean or the median.** One 3,000 airport trip drags a 60-peso fare to 778. A
  median is worse in the exact case this exists for: a commute logged as one description at 38 out
  and 80 home has a median of 59, a figure never paid. The mode is always a real amount from a real
  row.
- **Grouped by `foldDescription`**, imported rather than re-implemented. A second folding rule is
  drift, and this needs the property that rule exists for: iOS substitutes U+2019, so one merchant
  written two ways would fall below the threshold twice and appear neither time.
- **Bill payments and receipt splits are excluded.** A "Meralco" tile writing a plain transaction
  with no `bill_id` settles no occurrence and manufactures exactly the finding
  `findUnlinkedBillPayments` exists to report.
- **The window is bounded at both ends.** A lower bound alone is "the last 60 days, plus all of the
  future", and nothing stops a row landing there -- `transactionSchema.date` has no ceiling. Such a
  row never ages out of a window whose premise is recency, and sorts first, eating the row cap.
- **`timezoneOffset` comes from `users.timezone_offset`**, never `TELEGRAM_TZ_OFFSET`, which
  describes the bot's prompt clock and would be a second source of truth for the same fact.

### Writing

Through `createTransactionBatch` with `createdVia: TELEGRAM` and no `mcpTokenId` -- not through
`/api/mcp`. That would have meant either a token in browser code or a loopback proxy holding
`TELEGRAM_MCP_TOKEN`, and the proxy would put every tap behind `users.mcp_writes_enabled_until`, a
lease designed to lapse. A button that stops working whenever a kill switch fires is not a button.
The consequence is recorded rather than hidden: `created_via: TELEGRAM` is now ambiguous between
the bot and the Mini App, distinguishable only by `mcp_token_id IS NULL`, and nobody should later
"fix" that null.

`labelIds` is absent rather than `[]`, so auto-apply schedules run: a tap happens *now*, which is
the real clock a schedule's premise needs and a backdated receipt does not have. The tile is loaded
server-side rather than trusted from the payload, so a stale client cannot log a figure that
disagrees with the button it came from -- the rule `settleBill` applies to a fixed bill. And the
`clientBatchId` replay is checked **ahead of** the tile lookup, because a replay creates nothing
and must not be judged on references it will never use: a 404 there is a 4xx, the client reads a
4xx as proof nothing was written, drops its idempotency pin, and a corrected resubmit duplicates a
committed row.

### Getting in

Three doors, all built from one module, because all three fail the same way: Telegram rejects the
**whole** message when a keyboard carries a URL it will not accept. `miniAppUrl` is stricter than
`appBaseUrl` in exactly one way -- **https only** -- since a `web_app` URL is framed inside the
client and an insecure origin is refused outright, where a plain URL button accepts one.

The Menu button is scoped per allowlisted chat with the default cleared, the reasoning
`menuRegistrations` already established: the default scope is what every stranger who finds the bot
sees, and a button there opens a page that 401s them, which is worse than the silent denial because
it confirms the bot is live and hands them a URL. A null URL **clears** the button rather than
leaving it, so a deployment that loses `TELEGRAM_APP_URL` cannot keep one pointing at a host it no
longer controls.

`/quick` is the one door that can be offered to somebody who cannot use it, and review caught it.
The Mini App's gate is stricter than the bot's by exactly one case -- `messageIsAllowed` accepts a
username as a bootstrapping convenience, `getTelegramUserId` refuses one outright -- so a sender
allowlisted only by username could type `/quick` and be handed a button opening a page that 401s.
The other two surfaces cannot express that: both iterate numeric ids and skip everything else, so a
username-only allowlist simply gets neither. `miniAppOffer` now answers it, outside `bot.ts`, which
has no test of its own.

The evening prompt's button was the riskiest change of the lot. A rejected send makes
`/api/cron/telegram-prompts` release its claimed `telegram_prompt_logs` row, so the next tick fails
identically and the prompt disappears **permanently** rather than merely losing a button.
`miniAppButtonRow` yields an empty list on an unusable URL, leaving one fewer row rather than a
hole, so "Nothing today" survives. `sendOne`'s plain-text retry is a backstop and not the guard: it
drops `reply_markup` entirely, so a bad button would take that one and the Markdown with it. Both
https-guard tests were confirmed failable against a build with the protocol check removed.

### Three things that would have bitten later

- **The service worker.** `/tg` would have fallen through to `defaultCache`, which is
  `NetworkFirst`, writing a page of someone's spending to disk. The path list moved out of `sw.ts`
  into `src/lib/protected-paths.ts` so a test can assert it: inside the worker it was unreachable
  from a test, so an omission failed silently -- and the list is a denylist, the shape that fails
  open.
- **`frame-ancestors`.** Telegram Desktop and Web iframe a Mini App, which worked only because
  nothing in this repo set a framing header at all. The day someone adds a blanket
  `X-Frame-Options: DENY` -- the first thing any security-headers pass recommends -- the Mini App
  breaks on Desktop and Web while mobile keeps working, which looks like a Telegram bug rather than
  ours. The requirement is now written down as code in `next.config.ts`.
- **A restored database loses `telegram_user_id`**, and the Mini App then 401s with no clue
  anywhere: the right person, from the right bot, with an allowlisted id, refused by a missing
  column. `getTelegramUserId` now writes one server-side line naming
  `scripts/link-telegram-user.ts`. The response stays byte-identical, since a caller who is refused
  must not learn which half of the gate to work on, and the branch is unreachable without a valid
  signature from this bot, so it cannot be flooded. It lives there and not at bot startup because
  `bot.ts` is an MCP client holding no database credentials, and importing Prisma to answer a
  question would give that up.

### Deliberately not built

The full transaction form from #209 -- the grid answers the routine case, the form answers the
detailed one and is its own change with its own risks. Receipt capture, since `scan_receipt` is not
idempotent and needs the care the bot's path already has. Editing or deleting transactions: #209 is
explicit that the Mini App must not quietly become the delete surface, and there is still no delete
tool for anyone. Per-tile labels, which are an additive `TelegramQuickTileLabel` table later.

`themeParams` is not mapped either. `tailwind.config.ts` has no dark mode and the palette has no
dark counterpart, so mapping means inventing a second design system for one page, and the realistic
outcome is a half-themed page -- the exact failure #209 warned about. `setHeaderColor`,
`setBackgroundColor` and a `MainButton` colour reach the chrome CSS cannot, in three calls.

No new environment variables: it reuses `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_IDS` and
`TELEGRAM_APP_URL`. The bot keeps writing through `TELEGRAM_MCP_TOKEN` as an MCP client, and
`telegramPromptOwnerId` keeps deriving the prompt's owner from that token's hash. Converging the
two -- and with it closing the 409 in `/api/cron/telegram-prompts` that exists because nothing maps
a Telegram account to an app user -- becomes possible after this and is left as its own change
(#132).

Shipped as #260 (identity), #262 (tiles and Frequent), #263 (the API), #264 (the grid, pad and
editor) and #265 (launch surfaces), with the documentation following in its own change.

## 2026-09-08 - Label removal stamps what it removed, not what it planned (#251)

#247 fixed three of the five sites where a bulk edit derived its `updated_via: APP` stamp from a
snapshot taken before the write. The two **removal** branches were left open and said so: the bulk
label-remove branch of `PATCH /api/transactions/batch`, and the stale-link removal in
`POST /api/labels/[id]/apply`.

The insert branches were fixable because `createManyAndReturn` reports the rows really inserted.
There is no `deleteManyAndReturn` in Prisma 6.19.2, and `deleteMany` returns `{ count }` with no
row identity, so both branches planned from a snapshot and stamped every row in the plan. When a
concurrent writer removed the same link first, the delete became a partial no-op while the rows
were stamped anyway -- an `APP` edit recorded over an accurate MCP trail for something that never
happened, with `updated` and `ids` over-reporting by the same amount.

Both now go through one shared `removeTransactionLabels` in `src/lib/label-writes.ts`, which
issues `DELETE ... RETURNING transaction_id`. Postgres re-evaluates the predicate against the
committed rows, so a link somebody else deleted first is simply absent from the result, and the
stamp follows the result.

What was deliberately not done, because the issue asked for it not to be: re-reading the links
inside the transaction immediately before the delete. Under READ COMMITTED that narrows the window
to microseconds without closing it, which reads as fixed and is not.

Three things settled while shaping it:

- **One helper, not two implementations.** The issue's own note -- the two would drift otherwise.
  It matches on `(transaction_id, label_id)` rather than on link-row ids, which is what lets one
  predicate serve both callers, and is the identity they actually mean: `@@unique([transactionId,
  labelId])` allows one row per pair. The apply route therefore collects transaction ids where it
  used to collect link ids.
- **The raw SQL is scoped by owner**, joining `transactions` on `user_id`. Both callers already
  narrow their ids, so this is belt and braces -- but a raw delete is the wrong place to rely on a
  caller's discipline.
- **The `@map` names are restated in application code**, which is the approach's one real cost and
  the reason the issue called it out. `TRANSACTION_LABELS_TABLE` / `TRANSACTION_LABELS_COLUMNS`
  hold them once, and `label-writes.schema.test.ts` asserts they still match `prisma/schema.prisma`
  -- a rename would otherwise leave `pnpm type-check` green and 500 at runtime.

The bulk route also stopped reading `existingLinks` on the remove path: only the insert branch
needs them now, so the removal is one round trip lighter than before the fix.

`scripts/verify-label-removal-stamps.ts` is the honest half, since a stubbed Prisma can show the
route reads its own result but never that the result *differs* from the plan. It reproduces the
race through the real HTTP route: another connection holds `FOR UPDATE` on the link row, the
route's delete blocks on it, the link is deleted and committed underneath, and the route must
report `updated: 0` and leave the trail alone. The release waits until the route is provably
blocked rather than sleeping -- sleeping lets the delete win and the check passes against the
pre-fix code too. Confirmed failing against it, where the route answers `updated: 1` with
`changedLinks: 0` in the same response and stamps `APP` over `MCP`.

## 2026-09-08 - Linking a payment to a bill signs the trail too (#256)

#232 stamped `updated_via` on the app's own edit paths. `settleBill`'s `pay_existing` was the one
write left that changes a transaction nobody had noticed was a change: attaching a payment sets
`billId` on a row that already exists.

Left unstamped it produced the same confidently wrong trail #232 exists to prevent, in a worse
place. Correct a row over MCP, then link it to a bill from the app, and the row still names the
token as its last editor -- while this particular edit settles an occurrence, writes a terminal
`PAID` log, advances the schedule cursor, and cannot be unlinked by anything in the app.

The fix is small because the parameters were already there. `settleBill` takes `createdVia` and
`mcpTokenId` and used them for the transaction `pay` *creates*; the claim now applies the same
values as an update. `createdVia` names the caller rather than the verb, so its doc says so and it
reaches both columns.

Two things fell out of the existing shape rather than needing work:

- The claim is already conditional on `billId: null`, so it only ever touches the row it actually
  claimed. The "stamp only what moved" rule that #247 had to engineer at three separate sites is
  satisfied here by a predicate that was already there for a different reason.
- `pay` creates a row, so `created_via` covers it and `updated_via` correctly stays null -- null
  means "never edited", which is the honest value. `skip` and `snooze` touch no transaction row at
  all. Neither was changed.

`POST /api/bills/[id]/action` now passes `createdVia: "APP"` explicitly instead of leaning on the
column default. The fallback stays as a backstop, but a surface that does not say who it is only
works while it is the only caller that stays quiet.

Three unit tests, and the assertion that matters is in `scripts/verify-mcp-bill-writes.ts`, since
it needs a real row: a payment written straight to the database, then claimed over MCP, must end up
`created_via: APP` and `updated_via: MCP` at once. That is the pair of columns' entire reason for
being separate, and a stubbed Prisma cannot show it.

## 2026-09-08 - The app's own edits sign the audit trail (#232)

#228 added `transactions.updated_via` and `updated_by_mcp_token_id` to record which surface last
changed a row, and then only the MCP `update_transactions` tool ever wrote them. Every app path
that edits a transaction left them exactly as they were, which makes the trail worse than missing:
correct an amount over MCP, then fix the description in the browser, and the row still names a
token as its last editor. That is a confidently wrong answer, and the kind you would act on during
an incident. `updateTransactions`' own parameter doc warned against it -- "pass `null` explicitly
from the app" -- except no app caller existed to do so.

Four routes now stamp `updated_via: APP` and clear `updated_by_mcp_token_id`:
`PUT /api/transactions/[id]`, both branches of `PATCH /api/transactions/batch`,
`POST /api/labels/[id]/apply`, and `DELETE /api/transactions/[id]/labels/[labelId]`.

Writing the columns is the easy half. The part worth the words is that each route stamps **only
rows that actually moved**, compared against what is stored rather than against which keys the
request carried -- the same `scalarsMoved` / `labelsMoved` rule `updateTransactions` already
follows, for the same reason.

The edit form posts all five fields on every save, so "the request named it" is true of every field
on every edit. Opening the modal and pressing Update with nothing changed would have rewritten an
accurate MCP trail to `APP` for an edit that never happened -- and `updatedAt` carries `@updatedAt`,
so Prisma would bump that too and the row would go on looking freshly edited in the one column left
that still says when. That save now writes nothing at all. Its label sync used to delete and
recreate the same link rows on every save regardless; that is gated on the set actually differing.

A bulk recategorise of forty rows where ten are already in the target category must not record an
edit on those ten, so it stamps only the movers. The consequence is visible: `updated` on that
response now counts rows that moved rather than rows selected, matching what the two label branches
already reported, and the page gains the "No categories changed" toast the label branch has had.
The label branches touch no column on `transactions` at all, so folding the stamp into an existing
update would have missed them entirely -- they get their own `updateMany`.

Where this deliberately stops: narrowing a label's type or deleting a label also removes
associations, and those are edits to the **label**. Recording an edit on every transaction that
referenced it would make renaming one thing look like touching hundreds.

All of this shipped once inside #228 and was reverted with the rest of that PR's app-side work when
it was scoped back to the MCP tool. Lifted from that history rather than rewritten, with the
`PUT` left on its own implementation -- routing it through the shared service is what dragged the
transaction form in and caused every regression there, and it is still its own change.

14 tests across four files, two of which had none. Each was confirmed to fail with the fix
reverted, the moved-check gates as well as the stamp itself.

## 2026-09-08 - updateTransactions reads under a row lock (#233)

`updateTransactions` read the rows it was about to edit, checked category ownership and resolved
labels on `prisma`, and only then opened `$transaction`. Everything the write decided came from
that snapshot.

Two reviewers on #228 read this as misreporting: `previous` and `changed` describing a value a
concurrent edit had already replaced. That much is cosmetic, since the writes use partial `data`
and clobber no field they were not given. The third case is not. A patch that flips `type` and
omits `labelIds` preserves the row's labels from the snapshot; `labelsMoved` is then true, because
the type change dropped an incompatible one; and the path runs `deleteMany` + `createMany` with
the stale set. A label added concurrently is deleted, and nothing reports it. That is the kind
nobody notices until a breakdown looks wrong months later.

Moving the read inside the transaction is not sufficient on its own -- under READ COMMITTED a
concurrent transaction can still commit between the read and the write -- so it takes
`SELECT ... FOR UPDATE` as the transaction's first statement, and the read, the category check and
the label resolution all run under it on `tx`.

The part worth writing down is why **no other writer had to change**. There are six others that
write `transaction_labels` -- `PUT /api/transactions/[id]`, the batch `PATCH`,
`POST /api/labels/[id]/apply` and the label routes -- and none of them takes this lock. A lock
nobody else respects protects nothing, and touching all six (one of them a bulk apply over
thousands of rows) would have been a much larger change. They do not need to: inserting a child
row takes a `FOR KEY SHARE` lock on the referenced parent through the foreign key, and `FOR UPDATE`
conflicts with it, so a concurrent label insert blocks on this statement with no cooperation at
all. Measured before relying on it, and it is the same FK interaction `settleBill` documents from
the other side, where taking the row lock *after* an insert deadlocks. Two consequences: the lock
runs first and never after, and it may not be weakened to `FOR NO KEY UPDATE`, which does **not**
conflict with `FOR KEY SHARE` and would silently reopen all of this.

`ORDER BY id` is load-bearing rather than tidy: two concurrent batches naming overlapping ids in
different orders would each hold what the other waits for.

The issue's own fix sketch said `categoriesAreUsable` needed no signature change because it already
takes an injected client. It is typed `PrismaClient`, and `Prisma.TransactionClient` is
`Omit<PrismaClient, ITXClientDenyList>` -- missing `$transaction` and `$connect`, so not assignable.
It now takes either.

The two pure checks (`DUPLICATE_ID`, `NO_FIELDS`) stay outside the transaction: taking a row lock
to reject an argument error buys nothing. The `WRITE_REJECTED` / `WRITE_FAILED` split survives but
its stated cause narrowed -- the check-to-write gap it described is gone, though a `Restrict`
foreign key still refuses at write time.

Verification is the real point here. The unit tests gained an ordered call log, so they pin that
the lock is issued *first*, before the read and before any label insert; four of them fail if the
lock is removed. But a stub cannot make anybody wait, so `scripts/verify-transaction-update.ts`
covers the rest against a real database with two connections: that a label insert from a path
taking no lock still waits, and that a label added during an edit survives it. The second was
written twice. The first version asserted the edit *waited*, which passed with the fix reverted --
`transaction.update` takes its own row lock, so a build reading before the transaction waits at the
write and looks identical from outside. Timing was never the observable difference; which snapshot
the preserved-label set is computed from is. The rewritten check forces the delete-then-create path
(an EXPENSE-only label, flipped to INCOME, no `labelIds`) and lands a concurrent insert inside the
window. It reports the label deleted against the pre-fix code and present with the fix.

## 2026-09-08 - The MCP endpoint has a body-size ceiling too (#245)

#138 gave `POST /api/transactions/batch` a ceiling. `POST /api/mcp` was the one remaining ingress
without one, and the gap was simpler and wider than the follow-up issue claimed. The SDK's
`WebStandardStreamableHTTPServerTransport` reads the body with a bare `await req.json()` and caps
nothing, and the route handed it the `Request` untouched, so any authenticated caller could post a
body of any size. Because the body is materialised *before* any tool schema is consulted, scope
narrowed nothing: a read-only token reached the same unbounded read.

Two things the issue got wrong, corrected while validating it rather than after shipping. It
claimed the MCP path carried the batch route's payload shape and so its ~8.6 MB worst case:
`create_transactions` declares no `receiptBreakdown` in its `inputSchema`, and zod strips the key
before the handler sees it, so that arithmetic never applied. And it suggested reusing
`MAX_BATCH_BODY_BYTES` (5 MB), which would have broken every receipt scan over MCP -- `scan_receipt`
legitimately carries a base64 image bounded by `MAX_BASE64_LENGTH`, which is 5.33 MB.

`MAX_MCP_BODY_BYTES` is therefore **derived**, as `MAX_BASE64_LENGTH + 2 MB`, so a change to
`MAX_FILE_SIZE` carries the ceiling with it instead of silently refusing scans. Metering reuses
`readJsonWithinLimit` from #138 and hands the result to the transport's own documented `parsedBody`
option, so nothing reconstructs a `Request` and nothing parses twice. A malformed body still comes
back as the transport's `-32700` parse error rather than this route's generic 500, and `DELETE` is
left alone because a session termination carries no body.

One deliberate consequence: the size check now runs *ahead* of the transport's `Accept` (406) and
`Content-Type` (415) validation, which it does before touching the body. A ceiling is only a
ceiling if nothing is buffered before it, so refusing on size first is the right order; the cost is
that a request with a bad `Accept` header has its body read, bounded, before the 406.

## 2026-09-08 - The batch save has a body-size ceiling (#138)

`checkBodySize` existed and exactly one route called it. `POST /api/transactions/batch` bounded
rows and nothing else, and `MAX_BATCH_TRANSACTIONS` says how many rows arrive, not how large each
one is: every row may carry a `receiptBreakdown`, and #137 tripled `MAX_BREAKDOWN_LINE_ITEMS` from
50 to 150, taking a schema-legal body from ~2.6 MB to ~8.6 MB. All of it is `request.json()`-ed
into memory, zod-parsed and written to JSONB **inside** the transaction that holds a Postgres
advisory lock for up to 60 seconds, on a VPS where every other Coolify app shares that Postgres.
The guard was missing before #137; that PR only tripled what it failed to guard.

All three verbs of the route now refuse above 5 MB with a 413. The ceiling lives in the new
`src/lib/request-size.ts` rather than in `receipt-guard.ts`, which pulls in the Prisma singleton
and the scan-quota layer -- most of why this route never got one.

Two mechanisms, and neither is decoration. `content-length` is a *claim*: it is absent on a chunked
request, and it turns out `new Request(url, { body })` does not set it either, so a check built on
it alone is advisory. It stays because it refuses an honest oversized client before a single byte
is buffered. `readJsonWithinLimit` is what enforces -- it counts bytes as it reads and cancels the
stream at the limit. A test for each; each fails when the other half is removed.

5 MB is not a round number picked for comfort. It sits about 2.5x above anything the app can
actually produce, because a 413 on a legitimate save is a dead end: there is no UI to split a batch
and the scan credits are already spent, which is precisely the failure #137 raised the item cap to
prevent. It also must not be lowered casually. The refusal is a 4xx, which the client reads as
proof nothing was written, so it drops its idempotency pin and unfreezes the rows -- a body
accepted on one attempt and refused on its retry would let a corrected resubmit duplicate a batch
that had in fact committed. And unlike the schema rejection beneath it, this one cannot be routed
through `rejectUnlessAlreadySaved`: reading `clientBatchId` means reading the body, which is the
thing being refused.

DELETE and PATCH are already byte-bounded by `boundedTransactionIdsSchema` and guard nothing today.
They carry it anyway, because #138 was never a missing limit -- it was a guard one route forgot to
call, and a sibling verb left out is how that happens again. `POST /api/mcp` reaches the same write
path with the same payload shape and still has no ceiling; that is its own issue.

## 2026-09-08 - Editing a bill in the app honours its end date (#240)

`PUT /api/bills/[id]` recalculated `nextDueDate` when the frequency or the start date changed, but
never when the **end date** did. Pulling an end date back before the stored cursor left the bill
active pointing past its own end, and nothing downstream filters on `endDate` -- `getUpcomingBills`,
`/api/bills/upcoming` and `pending-bills.ts` all select on `isActive` alone -- so it sat in Upcoming
Bills as permanently overdue and mailed a reminder every day until somebody settled it by hand.
`updateBill` fixed this on the MCP path in #239; the app route kept its own implementation and the
defect with it.

The rule copied over rather than reinvented: an end date is deliberately *not* part of
`needsRecalculate`, because it says where the recurrence stops and not where it falls, and the walk
only skips terminal logs -- so re-walking would drag a cursor backwards over an edit that had
nothing to do with it. It is checked separately instead: the effective cursor is the recalculated
one where the schedule's shape moved and the stored one otherwise, and a cursor past the new
`endDate` means nothing valid is left to be due, so the bill switches off.

Both halves are derived **under the bill's row lock**, as `updateBill` has done since #239. Read before the transaction it was a read-then-write across an unlocked gap: a `pay_bill` or a payment in the app committing in between is invisible to the walk, which then puts the cursor back on the occurrence just settled -- refused for ever by `alreadySettled`, reminders stuck on it -- and invisible to the cursor check, which then leaves the bill active past its own end. `lockBillRow` is exported from `src/lib/bill-writes.ts` rather than copied, so the two paths cannot disagree about how the row is taken.

Writing the test that pins "do not re-walk on an end-date-only edit" turned up a second gap in the
same three lines. `scheduledTransactionSchema` leaves `customIntervalDays` **absent** on every
non-custom bill while the column holds `null`, so the raw `!==` made `frequencyChanged` true on
*every* save of a monthly or weekly bill: each one re-walked the schedule from `startDate`, pulling
a cursor that a snooze or a manual advance had moved back onto the first occurrence the walk found.
Both sides are normalised with `?? null`, matching what the update statement already writes.

The two implementations remain separate. Converging the form on `updateBill` would mean the browser
posting a patch, and there an absent `endDate` means "cleared" while an absent `labelIds` means
"leave alone" -- reconciling that is a change to what `bill-form.tsx` sends, with its own risk, so
it belongs in its own PR.

## 2026-09-07 - The record and assess loops no longer dead-end in the app (#237)

Four things a person actually does with this app were audited against the MCP tool set. Three of
them ended by opening the browser, and one could not be served at all.

**Settling a bill.** "I paid Meralco, 5,990" had no tool. `create_transactions` writes a loose row:
`nextDueDate` never advances, the reminder keeps firing, and `findUnlinkedBillPayments` later
reports the payment as an integrity problem -- so paying through MCP was *worse* than not logging
it. `billId` stays out of the transaction write path, which was always right; what was missing is
the deliberate action. `pay_bill` now serves `pay`, `pay_existing`, `skip` and `snooze` through
`settleBill`, extracted from `POST /api/bills/[id]/action` into `src/lib/bill-writes.ts`. The route
is now a mapping from its result to a status code and nothing else, so the row lock, the
double-settle guard, the walk to the earliest unsettled occurrence and the end-date deactivation
cannot drift between the two callers.

**Defining a bill.** `create_bill` and `update_bill`. The update is a *patch* merged over the
stored row, not the full replacement the PUT route takes: "PLDT went up to 1,900" is one field, and
a tool demanding every other field back would lose whichever one the caller failed to echo. Its
checks run against the effective row, which catches a bare `type` flip that leaves the category
behind -- the same defect fixed for transactions in the previous release, arriving here before it
could ship. Switching a bill off is the only retirement there is, and it keeps every payment.

**Creating a label.** `create_label`. Every label path in the Telegram bot ended by telling the
user to create it in the app, and so did MCP: a name matching nothing was reported back and then
nothing could act on it.

**Assessing.** `src/lib/assessment-facts.ts` is ~1,200 lines of deterministic analysis that exists
precisely because a model handed five totals invents patterns instead. None of it was reachable
over MCP, so a client asked "how am I doing?" re-derived it all from raw aggregates and reproduced
exactly the failure the two-half split was built to prevent -- a month logged on 16 of its 31 days
reads as a cheap month rather than a gap. `get_assessment_facts` exposes it, on the existing
`budget:read` scope, with no AI call and no new logic. This also unblocks the `finance-assess`
skill dropping `psql` against a local mirror that has already produced a report quoting a balance
22,000 out of date.

Exposing it needed one unrelated change: the `next-auth` module augmentation moved from
`src/types/index.ts` into `src/types/next-auth.d.ts`. `mcp-server/` has no next-auth, so `@/types`
had been unreachable from its type-check -- which is also why `bill-dates.ts` was written with no
imports at all.

**Two new scopes**, `bills:write` and `labels:write`, rather than more work behind
`transactions:write`. Settling an occurrence advances a schedule cursor and writes a terminal log
nothing here can remove; folding it into the existing scope would have granted that to every token
already holding it, the Telegram bot's included, with no re-mint and no notice. `isWriteScope` is
an explicit list for exactly this reason, so both are subject to the write lease and the 90-day
expiry cap.

Six things came out of review and are fixed here rather than deferred, five of them
hardening `settleBill` and so landing on the app's own bill actions too:

- the `dueDate` has to name an occurrence the schedule actually produces. A real but
  wrong date wrote a payment and a PAID log against a month that does not exist, and
  because the walk matches by exact timestamp the cursor never moved and the reminder
  kept firing -- the failure this whole change exists to prevent, through the front door
- `pay_existing` checked ownership and nothing else. It now refuses a row of the wrong
  type or one far from the due date, and *reports* a category mismatch instead of
  refusing it: the candidates list hides those, which makes naming the id the only way
  to attach one, and a miscategorised payment is exactly the mess it exists to clean up.
  The window formula is shared with that list, so the two cannot disagree
- snooze wrote outside a transaction, skipping the write-lease re-check every other
  branch performs, and had no occurrence guard, so a retry stacked a second deferral and
  pushed `snoozeUntil` out -- contradicting the tool's own `idempotentHint`
- an `endDate` moved before the next due date left the bill active past its own end.
  Nothing downstream filters on `endDate`, so it read as permanently overdue
- `update_bill` could set an end date and never clear one, since the schema had no null

Still no delete tool for anything.

## 2026-09-07 - A category's type cannot be flipped out from under its transactions

`PUT /api/categories/[id]` wrote `type` with no check on what already pointed at the category. The
flip succeeded silently and left every transaction using it with a type its category no longer
agreed with -- internally inconsistent rows that distort anything grouping by category.

This is the state the earlier fix in this same release had to *accommodate*: `PUT
/api/transactions/[id]` is a full replace, so the browser re-sends that stale pair on every later
edit, and rejecting it would lock the row out of being edited at all. Removing the source is the
better half of the pair.

It refuses outright rather than confirming, which is where it parts company with the sibling label
route. `PUT /api/labels/[id]` answers 409 and, on confirmation, deletes the affected
`TransactionLabel` rows -- it can, because a label association is an optional join row.
`transactions.category_id` is NOT NULL, so there is no association to delete here. Something would
have to be rewritten instead: either the rows' own `type`, which restates spending history and
every figure derived from it, or their category, a destructive move behind a confirm. Neither is
worth doing on the user's behalf when they can recategorise the rows themselves, or keep the
category and make a second one.

Bills are counted as well as transactions. `ScheduledTransaction.categoryId` is the same NOT NULL
reference, and a bill left pointing at a mismatched category writes a wrong-typed transaction every
time it is paid -- so counting transactions alone would pass a category that is unused today and
scheduled to be wrong tomorrow.

The refusal is *shown*. `handleUpdate` on the categories page awaited the mutation with no catch,
so a rejection reached nobody: the modal stayed open with the toggle displaying the type the server
had just refused, which reads as a UI that ignored the click. Both save handlers now surface the
message, styled to match the delete refusal already in that page, and it is cleared when either
modal closes. Same rule as the preference toggles in #212: a failed save has to say so.

## 2026-09-07 - The edit route checks the category, like the create route already did

`PUT /api/transactions/[id]` verified that the transaction was yours and that any `labelIds` were
yours, then wrote `categoryId` straight through. The foreign key only requires the row to exist --
not that it is the caller's, and not that its type matches -- so two things were accepted that the
create path refuses (#229).

Another user's category could be attached to your transaction, and the route's response `include`s
`category`, so their category name came back and rendered in the list. Separately an EXPENSE could
be filed under an INCOME category: the picker filters by type client-side, so the form cannot
normally produce one, but nothing stopped a request that skipped the form. Such a row is internally
inconsistent and distorts everything that groups by category -- `/api/dashboard`, `/api/analytics`,
`getSpendingByCategory`, and the assessment's category-movement analysis.

The fix calls `categoriesAreUsable`, which `createTransactionBatch` has used since a model could
reach the create path over MCP, rather than restating the rule. That is the whole point: a
predicate written twice disagrees with itself the first time either copy is touched, and this gap
existed precisely because the edit path never got the treatment the create path did. It is now
exported rather than module-private.

It is checked **before** the labels, so a request wrong in both ways names one cause rather than
sending you to fix the labels first. The route passes its validated body directly, with no merge
against the stored row: `transactionSchema` requires `categoryId` and `type` on every PUT, so a
PUT is a full replace and the body already is the effective row -- unlike `updateTransactions`,
whose patches are partial and which therefore has to merge before it can check.

Routing `PUT` through `updateTransactions` was the other option, and is what #228 tried before
reverting to keep that PR scoped. It works, but makes the server stricter than the form currently
is, so it stays its own piece of work.

Low severity in practice -- this is a single-user deployment, so there is no second user's category
to reach for. Worth fixing because the write path is reachable by more than the browser now, and
because the create path already refuses it.

## 2026-09-06 - The MCP server can edit a transaction

Fifteen tools now. `update_transactions` changes an existing transaction's amount, description,
type, date, category or labels. Until now the only way to fix a typo or recategorise a misfiled
expense was to open the app, which is exactly why `src/lib/telegram/app-link.ts` puts an "Edit in
app" button on every row the bot logs.

That absence was load-bearing, and this spends part of it deliberately. Two things keep the spend
as small as possible.

**Editing rides on the existing `transactions:write` scope,** so a token already minted for
logging picks the tool up with no re-mint. It was built the other way first -- `transactions:edit`,
its own grant -- and that is the safer shape on paper: a leaked create-only credential adds junk
that is visible and deletable, while an edit-capable one can quietly rewrite history already
recorded, and one checkbox arguably should not hand over both. It was reversed because the cost
lands on the wrong person. Every existing token is powerless to edit until re-minted, and in this
deployment that is one individual, paying a chore to narrow a credential only they hold. The trade
is recorded rather than hidden: a leaked bot token can now rewrite rows as well as add them.
Splitting the scope back out is tracked as its own issue, worth doing if this ever serves more than
one person.

`resolveWritePermission` still takes the scope for the action attempted, with no default, even
though every caller passes the same value today. "May this token write?" stops being the right
question the moment a second write scope exists, and a default is what would let that go unnoticed.

**`isWriteScope` is an explicit list, not `endsWith(":write")`.** One entry makes the two behave
identically today, but a suffix test decides authority by spelling. `receipts:scan` already slipped
past it once and needed `isPrivilegedScope` to be filed correctly, and a scope named
`transactions:edit` would land in `READ_ONLY_SCOPES` -- the default grant, and what the local stdio
server runs with -- handing every caller that names no scopes the power to rewrite rows. That is
precisely the mistake this feature nearly shipped while the split existed. Enumerating costs one
line and cannot be wrong by accident.

**Every check runs against the effective row, never the patch.** Fields are optional and only what
you send changes, which makes a bare `type` flip the interesting case: `categoryId` is absent from
the patch, so nothing about it looks suspicious, and it is the *stored* category that no longer
matches. Left alone, that files income under a food category and distorts every breakdown that
groups by one. The check runs only on rows whose pair actually *moves*: judging an unchanged pair
prevents nothing, since re-sending it writes what is already there, and would lock the caller out
of rows that were already mismatched -- reachable with no MCP involvement, since
`PUT /api/categories/[id]` lets a custom category's type be flipped under its transactions.

**A bare date keeps the row's existing time of day.** `resolveTransactionDate` fills a bare
`YYYY-MM-DD` with the current wall clock, which is the only sane choice when creating a row and
destructive when editing one -- the row already has a time. Read tools return `localDate`, so a
model correcting an amount and echoing the date back is the *expected* shape of a call, and it
would have moved a 17:00 purchase to whenever the request arrived, then reported
`changed: ["date"]` with an identical before and after. Milliseconds are preserved too: the offset
into the local day is a millisecond count rather than an `HH:mm:ss` string round-tripped through a
parser that leaves the fractional part non-capturing. Rows carrying them are ordinary --
`POST /api/bills/[id]/action` stamps bill payments with a bare `new Date()`. And a change that
stays inside one local day renders both ends with an `HH:mm`, since the calendar day alone cannot
show it.

**Label schedules never re-run on an edit,** so labels chosen by hand survive a description fix.
A label the caller does not get is reported rather than dropped in silence, from either direction:
named explicitly and filtered out by type, or already on the row and excluded by a changed `type`.
Silently dropping the first is the failure this codebase already recorded once, when a Telegram
review promised a label it then did not write. The implicit half is no better -- `changed` and
`previous.labels` show the label leaving but never why.

**Edits are audited separately from creations.** New `updated_via` and `updated_by_mcp_token_id`
columns, stamped server-side like `created_via` is. An edit never touches the creation stamp: a row
typed into the app and later corrected over MCP is both APP-created and MCP-edited, and one column
cannot say that. The columns are nullable with no default; backfilling `APP` would have asserted an
edit that never happened for every row in the table. The stamp follows the *change*, not the
request -- a patch restating stored values moves nothing, and stamping it would rewrite a genuine
trail for something that never happened.

**A whole call is all-or-nothing.** Unlike a create there is no idempotency key, and none is
needed -- a patch describes a destination rather than a delta, so applying it twice lands on the
same row. But that also means a half-applied batch leaves the caller unable to say which rows moved
or to safely resubmit, so one rejected transaction rolls back all of them. A failed write splits
two ways rather than one: the ownership checks run outside the transaction, so a category or label
deleted in that window arrives as a constraint violation that retrying can only reproduce, and
telling an agent to "try the same request again" for that is how it loops.

The tool reports what actually *moved* rather than what the patch listed -- restating a value that
was already there is a success that changed nothing, and saying otherwise has the caller describe
an edit the user cannot find -- along with the previous value of each changed field. It warns,
without refusing, when the row settles a recurring bill or came from a split receipt and the edit
touches its amount, date, type or category — every field that changes what a report makes of the
row, not just its amount. Re-dating one row of a split receipt moves part of one purchase into
another month while its siblings stay put, and nothing in the row says so.

There is still **no delete tool**. A wrong edit is visible in the app and correctable; a wrong
delete is silent.

**Scoped to the MCP path on purpose.** `updateTransactions` is not wired into
`PUT /api/transactions/[id]`, which keeps its own implementation. Sharing it is the obvious next
step and was tried: it hands the browser a stricter server than the form was written against, since
the form posts a stale `categoryId` across a type change, and the form work that follows is a
separate change with its own risks. Two things found along that path are worth recording even
though they are not fixed here -- `PUT /api/transactions/[id]` validates label ownership but never
checks that `categoryId` is the caller's own or matches the transaction's type, and no app edit
path stamps `updated_via`, so a row edited in the browser after an MCP edit still names the token.

`scripts/verify-transaction-update.ts` drives all of it over the real `/api/mcp` route against a
real database, because the unit tests stub Prisma and prove the rules rather than the storage: that
the audit columns actually land, that an edit moving nothing leaves the trail alone, that label
rows are replaced rather than appended, that a refused batch left every row untouched, and that a
create-only token cannot see the tool.

## 2026-09-06 - The AI Assessment stops guessing and starts reading

The tab was built on one period's aggregates, computed in the browser and posted to the server.
Five totals and a health score. A model handed that can produce coaching that would fit anyone,
because it cannot see that July is missing fifteen days of logging, that a bill has had no payment
recorded since June, or that a category has quietly doubled against its own six-month baseline.
So it filled the gap with patterns it inferred from nothing, which is the one thing a report about
money must not do.

The report now has two halves. `src/lib/assessment-facts.ts` computes the findings from the
database - coverage, missed bills, bill accuracy, category movement, recurring spend, duplicates,
fragmentation, income concentration, and the anomalies that fall out of comparing this period with
the months that came before it. The model is given those and told to *explain* them, never to
derive a finding of its own. The page renders both, one under the other, so every claim in the
prose can be checked against the row it came from. The analyses mirror the `finance-assess` skill
(#215) rather than reinventing them, so the in-app report and the SQL one cannot disagree.

The facts are served live from `GET /api/assessment/facts` instead of being cached beside the
narrative. They are cheap aggregates over the user's own rows, and finding out that a bill has gone
unpaid should not cost an AI generation - the tab is useful now before anyone presses Generate.

Everything below was found by running `scripts/verify-assessment-facts.ts` against real data. The
unit tests feed the pure functions hand-built rows and would not have caught any of it.

**Missed bills walk forward from `nextDueDate`, not from the bill's start date.** Walking from the
start date reported every occurrence since January for a bill the app itself says is due in July.
`nextDueDate` is the app's own cursor; occurrences earlier than it were already passed over, and
chasing them contradicts the bills page over payments the app never asked for. That drift is real
and it is `heal-bill-next-due-dates.ts`'s job. "Passed" means strictly before the user's own today
- the same rule `getUpcomingBills` uses for `isOverdue` - so a bill due today is not late. A live
snooze is a deferral the user chose; a lapsed one is a miss again.

**A month still running is compared against the same days of the months before it.** The first
version projected linearly: spend so far, divided by days elapsed, times days in the month. But
spending is front-loaded - rent and the utilities all land in the first week - so on day six that
multiplies one rent payment by five and cries wolf every single month. Clipping both sides to the
same day-of-month removes the problem instead of tuning around it, and the projection it does
report is a ratio between comparable windows.

**A charge's first sighting comes from the whole history, not the window.** Within a six-month
window, the window's own first row is all there is to see, so a subscription running for two years
looked 120 days old and every established charge was reported as creep. The loader now carries a
`groupBy(description) _min(date)` over all of it. A new charge also has to cost at least 1% of a
month's spending to be worth a line - the list was otherwise led by bananas and jeepney fares,
which repeat faithfully and decide nothing.

Three things kept from the skill because they were already learned the hard way. Months under 60%
coverage are excluded from every rate and trend, and the calendar is generated first so a month
with no rows at all still shows at 0% rather than disappearing. Category movements are zero-filled
and ranked by money moved, since averaging only the months a category appeared in measures it
against itself. And `swing` is read before variance: a metered bill whose budget sits inside the
range actually paid is seasonal and must not be told to fix its figure, while one budgeted at 100
and paid 300-600 swings just as much and is simply wrong.

Unlabeled spend is split by cause rather than totalled. Bill payments bypass label auto-apply, so
those rows are the app's behaviour and not the user's carelessness, and saying which it is matters
more than the number.

`outlook`, `patterns`, `trends` and `dataQuality` are new sections on the report itself. Each
defaults to empty in `assessmentReportSchema` and `GET /api/assessment` re-validates stored rows on
the way out, so a report generated last month still renders - minus the sections it was never
asked for.

## 2026-09-01 - One message can describe more than one transaction

Issue #204. The shorthand logger used a single greedy regex - an amount, then "everything after it
is the description" - so `250 grab, 180 lunch` wrote one row of 250 described as
`"grab, 180 lunch"`, and replied with a clean success. The second amount was not rejected, it was
*swallowed*: nothing to notice, nothing to correct, and no sign anything was wrong until the
category breakdown looked off weeks later.

It mattered more the moment the evening prompt shipped, because the prompt asks "fare today?
lunch?" and the natural reply to a question with two halves is a message with two halves.

`parseShorthandEntries` splits on a deliberate separator only - a comma, semicolon, newline, or the
word "and" *followed by an amount* - never bare whitespace before a number. A wrongly split row
invents a transaction, which is worse than an unsplit one merely mis-describing one, so
`1500 internet bill 2026` and `250 grab 2 way` stay whole. A clause carrying no amount of its own is
not a new entry, which keeps `1500 groceries, milk and eggs` together and keeps a trailing
`label it work` attached to the entry it follows.

Three judgement calls worth recording. Label directives are read per entry rather than applied to
all of them, because a wrong label moves money in `getLabelBreakdown` and that is not a guess worth
making. Parsing is all-or-nothing, since logging half a message would recreate the exact failure
being fixed. And for a multi-entry message an uncategorised row falls back to `Other Expense`
instead of stepping aside for Gemini - the classifier returns a *single* transaction, so stepping
aside would silently discard the rest, which is #204 wearing a different hat.

The confirmation had the same bug in miniature: it rendered `transactions[0]` and nothing else,
which was harmless only while one message could never write two rows. It now lists every row with
its own category, and totals them. Extracted to `created-reply.ts` alongside the other render
modules, since it had grown real branching and none of it was testable inside `bot.ts`.

## 2026-09-01 - Logging the daily commute stops depending on remembering to type it

Working on site every weekday means a fare and a lunch every weekday, and neither was getting
logged. Two separate causes, so two separate fixes rather than one bigger one.

**Typing was the friction.** A `ReplyKeyboardMarkup` button sends its own label as an ordinary
message, so a button reading `38 fare to office` sends exactly that, which the shorthand path has
always parsed and logged. `/keyboard` pins the three routine fares; there is no new write path and
no state, because the button *is* the message. The tests enforce what that costs: every label must
parse as `<amount> <description>` and must resolve through the real matcher to Transportation, with
`fare home (UV)` pinned separately since `matchCategory` checks category names first and both
Housing and Home Supplies would otherwise be in play.

Only fixed fares get buttons. Grab, TNVS and taxi vary per trip, and a button that then has to ask
"how much?" is no faster than typing `250 grab`.

**Forgetting was the other.** One weekday prompt, off by default, at a time set per user. It stays
silent when both a fare and a lunch already exist in that user's local day, and narrows to whichever
is missing: a prompt that arrives when nothing is missing teaches you to ignore it, and an ignored
prompt is worth less than none.

Three things were deliberately not built. There is no Mini App and no `initData` identity work
(#208, #209), and no configurable reminder model with its own page (#207) - all three were a lot of
surface for two numbers a day, and they guessed at which of the two causes above actually dominates.
Living with the cheap version answers that first.

Two smaller findings came out of it. `jeep` never reached `jeepney`, and `uv express` matched
nothing at all, so the two most ordinary fares in the country were filed under Other Expense or cost
a Gemini call; both are now keywords. And every time-of-day comparison in this codebase is a string
compare, where `"8:00"` sorts *after* `"20:00"` - an unpadded time does not look wrong, it makes the
prompt never fire - so the stored value is validated as zero-padded and the regex is now shared with
`labelScheduleSchema` instead of written a third time.

Still open: nothing maps a Telegram account to an app user, so the prompt returns 409 rather than
guessing when more than one user enables it.

## 2026-08-31 - Bill dates read the calendar day they were stored as

Issue #158. Bill `startDate`, `endDate` and `nextDueDate` are date-only calendar values stored at
UTC midnight: `2026-09-05T00:00:00.000Z` means "the 5th" for everyone. `bill-dates.ts` has encoded
that for server code since #184, but four places in the browser still read those values as
instants, and each one moves the day backwards west of Greenwich.

One of them wrote. `BillForm` filled its date inputs with `formatDateInput(bill.startDate)`, so a
bill starting the 5th opened showing the 4th in a UTC-7 browser. Pressing Update with nothing else
changed posted that day back; `PUT /api/bills/[id]` saw `startDateChanged`, re-ran
`advanceToNextUnpaidOccurrence`, and moved the whole recurring schedule a day early. A shifted
`endDate` stopped it a day early. Correcting a display bug by hand is one thing; this one was
corrected *by opening the form*.

The other three were display: `getDueDateLabel` truncated the due date with `setHours(0,0,0,0)`
and `formatShortDate` formatted it with no `timeZone`, so a bill due today read "1 day overdue"
and payment-history rows were dated a day early.

The distinction the fix draws is between two things that both look like dates:

- a **stored bill date** is a UTC anchor, read with `utcDayKey` and never converted -- not into
  the browser's zone and not into the account's either, since shifting the anchor is wrong in
  both directions;
- **"today"** is a real instant, and resolves against `users.timezone_offset`. A new bill's
  default start date now comes from `accountDateKey(new Date(), user.timezoneOffset)` rather than
  `toISOString().slice(0, 10)`, which was UTC's day. Due-date labels compare against
  `userToday(tzOffset)`, the same definition reactivation already used.

`getDueDateLabel` and `formatShortDate` moved out of the page into `bill-utils.ts` as
`describeDueDate` and `formatBillDate`, so the comparison is unit-testable without rendering a
page. `BillForm` also renders `errors.endDate`, which nothing did: an end date before the start
date failed validation and then sat there, the button doing nothing and no message explaining why.

Every new test forces `process.env.TZ` west of UTC. This repo is developed in Asia/Manila, where a
browser-local reading of a UTC-midnight anchor lands on the right day anyway, so an unforced test
passes whether or not the bug is there. The `describeDueDate` cases go further and pick clocks
where the browser's calendar day and the account's disagree: truncating both sides in the browser
shifts them together and cancels out, so a case where they agree pins nothing.

## 2026-08-31 - The builder nobody was using migrated production

Issue #192. `pnpm build` was `prisma generate && prisma migrate deploy && … && next build`. That
is the script every CI provider runs by convention, and a Vercel project still connected to this
repo built **every branch push** with a production `DATABASE_URL`. So every migration was applied
to production the moment it was pushed to a branch: before review, before approval, before merge,
and whether or not the PR was ever merged.

Seven migrations, checked against production's own `_prisma_migrations`, all UTC:

| Migration | Branch commit | Applied to prod | Merged to main |
|---|---|---|---|
| `…_add_transaction_client_batch_id` | 08-20 07:05:24 | 07:06:04 (+40s) | 07:46:22 (#99) |
| `…_add_mcp_tokens` | 08-25 00:55:26 | 00:56:37 (+71s) | 02:06:24 (#124) |
| `…_mcp_write_lease` | 08-25 04:18:45 | 04:19:14 (+29s) | 07:12:34 (#127) |
| `…_add_telegram_transaction_source` | 08-26 01:26:55 | 01:27:23 (+28s) | 05:06:29 (#131) |
| `…_add_mcp_token_source` | 08-26 02:35:42 | 02:36:32 (+50s) | 05:06:29 (#131) |
| `…_unique_default_categories` | 08-28 01:11:20 | 01:11:52 (+32s) | 01:24:21 (#146) |
| `…_revert_accounts_and_transfers` | 08-30 14:05:17 | 14:05:45 (+28s) | 15:27:35 (#191) |

Every one lands strictly inside the Vercel build window -- after the branch commit, before the
Vercel deployment record for that SHA -- and before its merge. `add_mcp_tokens` migrated production
seventy minutes before its PR was merged. This was not two incidents; it was how every migration
had reached production for eleven days. #187 was visible only because its migration happened to
break the running code.

**The fix is a name.** `pnpm build` is now `prisma generate && next build` and touches no database.
The migrating chain moved to `pnpm build:deploy`, which `nixpacks.toml` calls and nothing else
does. That fixes it for every builder, present and future, rather than for the one that was found:
a CI provider wired up next year runs `build` by convention and has no reason to guess
`build:deploy`. `scripts/build-scripts.test.ts` pins the property, because a name is exactly what a
later tidy-up removes without noticing what it was for -- it asserts `build` contains no
schema-writing command, that `build:deploy` is `build` plus migrations so the two cannot drift, that
the drift check still runs after the migration and never before, and that `nixpacks.toml` calls the
migrating one.

Left deliberately: `prisma migrate deploy` still runs at *image build* time, so a failing
`next build` can still leave a migrated database behind an undeployed image. That is a property of
building and migrating in one step and is worth its own change, not a rider on this one.

**#191's diagnosis was wrong, and the correction matters more than the fix.** Its migration
comments, `CHANGELOG.md`, `AGENTS.md` and several commit messages say #187's migrations were
"applied from a dev machine ~30 seconds after the commit", and explicitly rule Vercel out because
the deployment record for `e57a094` was stamped *after* the migration. The record is written near
build **completion**, not start, so the migration falling before it is evidence *for* Vercel, not
against. Nobody applies seven migrations by hand at a mean of +40s after commit. The prose is
corrected in `scripts/check-migration-drift.ts`, `scripts/guard-local-db.ts`, `AGENTS.md` and here.

`20260830150000_revert_accounts_and_transfers/migration.sql` keeps its wrong prose on purpose: it
is already applied to production, `_prisma_migrations` stores a checksum of it, and editing an
applied migration is how you turn a documentation fix into a failed deploy. Its comments now
disagree with this entry, and this entry is the correct one.

`scripts/guard-local-db.ts` is kept even though it guarded the wrong thing. Running
`pnpm db:migrate` against production is one keystroke away and still worth refusing; it simply is
not what happened.

Two things this leaves open, both for the Vercel side rather than the repo:

- The Vercel project should be disconnected from the repo. It serves no traffic -- every deployment
  sits behind Vercel Authentication -- and production is Coolify only, so it is a builder with
  production credentials and no purpose.
- Production Postgres answers on a public host:port. That is the precondition for all of this: had
  the database been reachable only on Coolify's internal network, no external builder could have
  migrated it whatever `pnpm build` contained.

## 2026-08-30 - A closed PR that reached production anyway

The Telegram bot answered every message with `Invalid prisma.category.findMany() invocation: Value
'TRANSFER' not found in enum 'TransactionType'`. Nothing in the codebase mentions TRANSFER. The two
migrations from PR #187 (accounts and transfers) had been applied to the production database about
thirty seconds after the commit that generated them, and the PR was then closed without merging.
(This entry originally said "from a dev machine". It was a Vercel preview build -- see the
2026-08-31 entry above.) The schema gained a feature the deployed code had never heard of.

The error is a *read*, not a write. Migration `20260830100001` inserted a category row with
`type = 'TRANSFER'`, and Prisma validates enum values while deserialising a result. So every
`category.findMany()` without a `type` filter threw on a row it had just fetched: `GET
/api/categories`, and through it the transactions-page filter, the categories "All" tab, the
multi-scan review and mixed-type bulk edits; and `getCategoryList`, and through it the MCP
`get_category_list` tool, every Telegram message and every Claude Desktop session. Filtered reads
(`type=EXPENSE`, `type=INCOME`) never saw the row, so receipt scanning and both forms kept working
and the app looked only partly broken.

`20260830150000_revert_accounts_and_transfers` puts the database back: the Transfer category, the
check constraint, the `accounts` table, the two transaction columns, the TRANSFER enum value, and
the two history rows themselves. Every statement is conditional, because the file also runs on
databases built from zero. PostgreSQL has no `ALTER TYPE ... DROP VALUE`, so the enum is recreated
and all three columns sharing it re-pointed; the constraint has to go first, since it names the
literal, and Prisma cannot express CHECK constraints so `migrate diff` does not know it exists. The
`_prisma_migrations` cleanup is guarded on the table existing, because Prisma replays migrations
into a shadow database that has no such table and an unguarded delete breaks every future
`migrate dev`.

The guard's own first draft had the bug it was written to stop. `parseEnvValue` returned the
*first* `DATABASE_URL` in `.env`; dotenv assigns in a loop, so Prisma takes the *last*. A file
keeping a dev URL above a production one -- an ordinary way to keep both to hand -- would have
cleared the guard on localhost while `prisma migrate dev` wrote to production. Two more divergences
sat beside it: an unquoted value ends at the first `#` for dotenv but not for this parser, and
`new URL()` throws on a password containing `#` or `/`, so the guard refused a perfectly good local
database and taught the developer to type `ALLOW_REMOTE_DB=1` by reflex -- which removes the guard
more thoroughly than deleting it would. Each rule is now checked against `prisma migrate status`
reading the same file, rather than against the documentation.

The guard had one more way to be told the wrong host. A Postgres URL can carry a `host` query
parameter, and it beats the authority: measured against Prisma 6.19.2,
`postgres://...@localhost:5432/db?host=nonexistent.invalid` prints `Datasource "db": ... at
"localhost:5432"` and then fails to reach `nonexistent.invalid`. Prisma's own output names the host
it is not using, so `postgresql://localhost/db?host=prod` would have cleared the guard with every
message on screen reading localhost. `hostaddr` and a capitalised `HOST` were measured to be
ignored, so neither moves the verdict.

The revert's refusal check covered transfers and missed accounts, which is the other half of what
PR #187 shipped: an accounts page and an account picker on the ordinary expense form. A database
holding accounts and a year of INCOME/EXPENSE rows assigned to them reports zero transfers, and the
migration would have dropped the table and the column under it. It now counts accounts and account
references too, and names all three figures when it refuses.

The separator grammar was the last of these. dotenv accepts `\s*=\s*` or `:\s+`, and the halves are
not symmetrical: a colon takes no whitespace before it and requires whitespace after. Probed line by
line against `prisma migrate status`, `KEY: v` is read while `KEY:v` and `KEY\t:\tv` are ignored
entirely. Accepting the ignored forms was a bypass rather than a leniency -- a `.env` holding a
remote URL above a typo'd `DATABASE_URL:postgresql://localhost/db` had Prisma use the remote line,
the parser take the localhost one, and the guard clear the migration.

After four rounds of review found four separate divergences from dotenv -- first-vs-last
assignment, the `#` rule, quoting-versus-comment order, and a separator that accepted `KEY:value`,
which dotenv ignores -- the hand-rolled parser was replaced by dotenv itself. Three of the four had
let the guard clear a URL Prisma was not about to use. The lesson was not that any one regex was
wrong but that a component whose only job is to agree with another parser should not be a second
implementation of it. It is pinned to `^16.6.1`, the version Prisma's own chain resolves; the `LINE`
regex in that release and the one bundled into `prisma/build/index.js` are byte-for-byte identical,
and pnpm dedupes to the copy already in the tree rather than installing a second. All twelve
observed cases passed unchanged through the swap, and they stay as a pin against version drift.

The revert also unpins the category from `users.quick_expense_categories` /
`quick_income_categories` before deleting it. Those are plain text arrays with no foreign key, so
the delete would neither fail nor cascade -- it would strand the id, and a stranded id still counts
against QuickCategoryPicker's four-slot limit, putting the fourth slot permanently out of reach
while saving from the picker writes it back. `DELETE /api/categories/[id]` strips it in the same
transaction for that reason. Nothing should have been able to pin the Transfer category and
production reports none, which is worth one statement not to depend on.

One of those review fixes was itself a mistake, and removing it is the last change here. The guard
was reported as refusing `postgres://user:pa#ss@localhost:5432/db`, a local database with an
awkward password, so it grew a repair step that percent-encoded everything before the last `@` and
retried. The premise was never checked: Prisma rejects that string too, with `P1013: The provided
database string is invalid`, and accepts `#` or `/` in a password only percent-encoded -- which
`new URL` parses unaided. So the repair reached no database that existed, and its greedy split took
the last `@` anywhere in the string, which a query value can supply:
`postgres://user:pa/ss@prod.example/db?application_name=dev@localhost` reported `localhost` and
cleared the guard for a URL whose authority is production. The rule now is that if `new URL` will
not parse it, Prisma will not run it, and the guard refuses -- with a message naming P1013 and the
encoding, rather than claiming the database is not on this machine.

Four deploys ran green over this. `prisma migrate deploy` compares the folder to the database in one
direction only -- it reported "33 migrations found... No pending migrations to apply" against a
database holding 35 -- and `prisma migrate status` calls the same database "up to date" and exits 0.
`scripts/check-migration-drift.ts` now runs in `pnpm build`, after `migrate deploy` rather than
before so a revert can still land, and fails the build naming any applied migration this repo does
not contain. `scripts/guard-local-db.ts` fronts `db:migrate` and `db:push` and refuses a
non-localhost `DATABASE_URL` unless `ALLOW_REMOTE_DB=1`; it resolves the URL with `process.env`
winning over `.env`, matching Prisma, because Node's own `--env-file` inverts that precedence and
would have read localhost out of the file while Prisma used the production URL beside it.

## 2026-08-30 - Bulk actions that keep their scope

Transaction selection now survives pagination and infinite-scroll loading, with an explicit
"select all matching" step before an action expands beyond the rows on screen. The contextual
desktop and mobile bars support editing one transaction, changing category, adding or removing
labels, exporting CSV, and confirmed deletion. Selection feedback names the affected count, and
stale asynchronous responses are ignored when the user changes filters or selection while a
request is running.

The server owns the expanded selection and every mutation rechecks ownership. New bounded routes
provide a matching selection snapshot (`POST /api/transactions/selection`) and CSV export
(`POST /api/transactions/export`); `PATCH /api/transactions/batch` applies atomic category or label
changes, while `DELETE` performs bulk deletion. `GET /api/transactions/[id]` loads an off-page
selection for the existing edit form. Spreadsheet-formula prefixes are escaped in exports, and
transaction, dashboard, analytics, and label caches are reconciled after mutations.

## 2026-08-30 - A label that went nowhere

A GCash receipt sent to the Telegram bot with the caption
`Tiendesitas Yosh's Pickleball fee, category fun, label it in pickleball` came back as
"Yosh's Pickleball fee", category Fun, and no label. Two unrelated defects wearing one costume.

The label was never applied because nothing on the receipt path knew what a label was.
`scan_receipt` neither takes nor returns them, `PendingScan` had no field for them, and
`saveConfirmedScan` wrote five fields, none of which was `labelIds`. The directive reached Gemini
inside the caption and had nowhere to go. Underneath that sat a second, quieter reason: omitting
`labelIds` is supposed to mean "let the user's schedules run", but the MCP tool turns an omitted
value into an explicit `[]` for any date `hasTrustworthyTime` rejects — which is every date but
today. So a receipt scanned the morning after the purchase was opted out of labelling entirely,
and would have been even if the caption had been understood. Sending an explicit array is what
gets past that, and it is the right thing to send: the guard exists to stop an *invented* clock
triggering a time-of-day schedule, which has nothing to say about a label the user named
themselves.

The directive is read locally, in `caption-labels.ts`, not by a model. It has to work with no
`GEMINI_API_KEY`, and paying a request to recognise the word "label" is the same trade
`commands.ts` already refuses. Matching is explicit only — `label it X`, `tag as X`, `#X` — and
resolves by exact case-insensitive name against the user's real list, longest name first so
`Work Lunch` is not cut down to `Work`. A bare mention applies nothing: "Pickleball court fee" is
a description, and labelling on it would tag "lunch with the pickleball crew" as a game. A name
that matches nothing the user owns is reported back rather than dropped, because a silently
dropped label is the whole bug, and the bot cannot create one — `create_transactions` is its only
write, which is what stops a leaked token rewriting anything.

Reporting it back needed one more distinction than it first looked. An empty label list means
either "you have no such label" or "I could not read your labels", and `loadLabels` swallows a
failed `get_label_list` into the same `[]` — so the honest-looking reply "create it in the app"
was confidently wrong for a token minted without `labels:read`, and sent the user to the wrong
place to fix it. The lookup now carries whether it succeeded, and every path that can drop a
named label says which of the two happened.

Automated review then found three more of the same shape, and chasing the first turned up a
fourth. The directive parser stopped at the first name it could not resolve, which made *order*
decide the outcome: `label it pickleball and badminton` applied Pickleball, said nothing about
badminton and left "and badminton" behind as the description, while `label it badminton and
pickleball` applied nothing at all and reported the whole tail back as one invented label. It now
parses the list segment by segment. A comma is not treated as a list separator for an unresolved
name, since captions use it to separate clauses — `label it pickleball, category fun` must not
report "category fun" as a missing label.

The classifier path derived labels solely from `transaction.labels`, which Gemini is asked to fill
and is not obliged to, so an omission lost the instruction with nothing saying so; it now parses
the directive locally too and merges the two. And a label whose `applicable_to` excludes the
transaction's type is now its own outcome rather than a silent one: `createTransactionBatch`
type-filters explicit ids without comment, so a receipt caption naming an income-only label showed
it in the review and then did not write it.

That last one then had a tail of its own, caught on the next review pass. The correction branch
decides whether a reply is a label edit or a new description, and it tested only for resolved and
unresolved names — so a type mismatch, which produces neither, fell through to the description
branch and renamed the draft "Label it salary". The warning still rendered, which made it worse
rather than better: the user was told the label was skipped while the description was quietly
replaced underneath. Fixing it exposed a neighbour. Whether `rest` is usable as a description was
being inferred from whether a label resolved, which is merely cautious rather than correct: the
real question is whether the directive was cut out of the text, and "court fee, label it
badminton" leaves a perfectly good "court fee" that was being thrown away. The parser now answers
that question directly.

Then the real label list settled an assumption the whole design had rested on. There is no label
called "Pickleball" — it is "Pickleball Budget", and four of the eight end in that same suffix.
Exact matching answered "label it in pickleball" with "you don't have a label called pickleball",
which is true to the letter and useless: it fixed the silence and left the workflow broken. So an
exact miss now falls back to a whole-word prefix, and only when exactly one label qualifies. Still
nothing fuzzy — "work" reaches "Work Budget" and never "Workshop" — and two candidates are
reported as ambiguous rather than guessed between, since picking one writes a label nobody chose.

Two of its own assumptions broke on the same list. "With Mom and Dad Budget" contains both a
conjunction and a filler word, so the parser ate "with" as filler and split the remainder into
"mom" and "dad"; the whole clause is now tried before the list is split, and the filler scan stops
where a name begins. And the hashtag path applied a shape test meant for prose, which dropped
"#with-mom-and-dad" in silence for being four words long — the exact failure this module exists to
end, reintroduced one branch over.

The last assumption to go was that a label is always introduced by a keyword. It is not: both
"category fun, label it pickleball budget" and "category fun, pickleball budget" get written, and
demanding the keyword meant half of them applied nothing. Bare names were left out originally
because tagging "lunch with the pickleball crew" as a game is worse than tagging nothing, and that
reasoning still holds — but only for a name found *inside* a sentence. A name that is an entire
clause is unambiguous, and cutting such a clause takes no description with it, since it holds a
label name and nothing else. So "Yosh's Pickleball fee" still resolves to nothing while
", pickleball budget" resolves to the label. A bare clause matching nothing stays silent: "category
fun" is not a label anybody was denied, and that is the one place a name goes unreported.

The keyword gate in front of `get_label_list` went with it — there is no keyword to gate on — so
labels are now fetched in parallel with the categories every text message already loads, which
costs the same wall clock as the single round trip the gate was protecting.

Review then caught the same predicate wrong for the third time. Deciding whether a reply is a
label edit or a new description was written as a list of the parser's output buckets, and each new
bucket had to be remembered: `incompatible` was missed, fixed, and then `ambiguous` was added one
commit later and missed in exactly the same way, renaming a receipt draft to "Label it work". The
list is now a `namesLabels` predicate beside the parser, with a test per bucket, so the next one
cannot repeat it. A near-identical split had opened up inside the resolver too — the keyword and
hashtag paths each tested for an exact name before falling back to prefixes, while the bare-clause
path went straight to prefixes, so someone owning both "Work" and "Work Budget" got an exact match
from two forms and an ambiguity report from the third. Exact preference moved into the resolver,
where all three inherit it.

The same hole was in the typed paths, so both were closed: the shorthand logger reads the
directive with no model call, and the classifier may now name labels on a transaction, resolved
against the real list by the same `findByName` the search path uses. A hallucinated label on a
search costs a wrong answer; on a write it lands on the row, and `getLabelBreakdown` splits an
amount across whatever labels it carries, so it quietly moves money.

The dropped "Tiendesitas" was the prompt's own doing. The caption section told the model "the
receipt always wins where the two disagree", which is sound advice about a merchant it can read
and useless about a wallet transfer that prints an account holder and a reference number and
nothing else. Faced with a venue it could not corroborate, the model kept the half it could. The
rule is now scoped to what the receipt actually prints, and says plainly that where there is no
merchant the caption is the only description there is — keep the user's words, place name
included. It also says an instruction in a caption is not description text, and that removing one
must not take the purchase with it.

## 2026-08-29 - Midnight, but whose?

Review of #183 asked what guaranteed a bill due date is stored at midnight UTC, given every
reader assumes it. Nothing did. Twelve server-side sites normalised with `setHours(0, 0, 0, 0)`,
which truncates in the *process* zone — a no-op while the container runs in UTC, and `nixpacks.toml`
pins no `TZ`, so that was luck rather than contract. On a laptop in Asia/Manila, which is the
documented way to run the bot locally, paying a bill due the 5th stores `2026-09-04T16:00:00Z`,
and the field added in #183 then reports the 4th.

The fix is boring where it can be: `utcDayStart` and `addUtcDays`, applied everywhere a due date
is truncated or shifted. What was not boring was `computeNextDueDate`, which turned out to be
wrong in a second way that had nothing to do with timezones. `setMonth(+1)` on 31 January
overflows to 3 March; the clamp that follows then reads *March's* length, finds 31, and returns
31 March. A monthly bill on the 31st skipped February entirely. Building each result from UTC
components removes both problems at once, because a date assembled from `Date.UTC(y, m, d)` never
lands in a month nobody asked for.

That function had no tests at all, which is how a bug like that survives in the scheduling core.
It has fourteen now, including the January case and a check that every result sits exactly on
midnight UTC.

The helpers live in `bill-dates.ts` rather than beside the rest of the bill logic, and the module
imports nothing. `bill-utils.ts` imports `@/types`, which augments `next-auth`; `mcp-server/` has
no such dependency, so the first arrangement type-checked green at the root and failed the MCP
server's own check — the exact split that check exists to catch, caught by it.

One site keeps process-local truncation: the bills page, which runs in the browser, where the
process zone *is* the user's.

## 2026-08-29 - Two kinds of date

#132 asked why `create_transactions` reported "1 September" while the read tools reported
`2026-08-31T17:00:00.000Z` for the same row, and nothing said which convention was which. The
transaction half was settled by adding `localDate` beside the instant. The bill half was left,
deliberately, because it is not the same problem wearing a different hat.

A transaction happens at a moment. A bill due date does not: `nextDueDate` is stored at midnight
UTC and means "the 5th", the way a calendar means it. Running that through `formatLocalDate` looks
like consistency and is a bug -- for anyone west of Greenwich it renders the 4th, and every payment
made on time reads as a day late. So `localDueDate` and `localSnoozeUntil` are produced with
`dayKey(utcDayStart(...))`, which takes the day the value already had and never shifts it, while
`localActionDate` *is* converted, because paying a bill is a moment and 22:30Z on the 4th really is
the 5th in Manila. Three fields, two conventions, and the schemas now say which is which rather
than leaving a model to infer it from a string that looks the same either way.

The tests pin both directions, which matters more than usual here: the plausible mistake is not
forgetting to convert, it is converting the thing that must not be. Reverting the due date to
`formatLocalDate` fails three; leaving the action date unconverted fails one.

`localDay` in `src/lib/telegram/local-time.ts` is deleted. It existed only because the read tools
returned instants, and the bot had to redo the conversion the server could have done; its
docstring said so. With the server naming the day, the workaround is dead code, and the bot now
derives no calendar day at all -- which is what `TELEGRAM_TZ_OFFSET` drifting was ever able to
break.

## 2026-08-29 - The week the server would not name

Asked what a week's spending came to, the only honest answer involved a caveat: the tools filter by
month, so a whole month of rows came back and got bucketed into days by hand -- and since every row
is a UTC instant, a Manila user's 06:00 Wednesday fare, stored as Tuesday 22:00Z, had to be moved
back to the day it actually happened on. Two separate gaps, both of them the client's problem to
solve and both of them easy to solve wrongly.

The second one was already solved, on one side. `formatLocalDate` has existed since
`create_transactions` needed to echo a date back, with a docstring naming this exact failure: a
UTC+8 user's 1 March row is stored as `2026-02-28T16:00:00Z`, so slicing the ISO string claims 28
February for a transaction the app shows on 1 March. It was called in exactly one place, the write
confirmation. Every read query returned `t.date.toISOString()` and left each client to redo the
conversion. So the read rows now carry `localDate` beside `date` -- the instant is still there, for
ordering and for label schedules; the calendar day is no longer a thing each caller derives for
itself.

Ranges are the other half. `parseMonth` already produced a `DateRange`, and every query filters on
`{ gte, lte }`, so `from`/`to` is mostly plumbing -- with one detail that decides whether it works:
both bounds are inclusive, so `to` resolves to 23:59:59.999 of that local day. Resolving it to
midnight would drop everything that happened on the last day of the window while still returning a
confident answer. `month` together with `from`/`to` is refused rather than resolved by precedence,
on the same reasoning that makes the Telegram classifier drop an unresolvable label instead of
passing it through: a filter that applies half of what was asked returns rows indistinguishable
from a complete answer. An impossible day is refused too, because `Date.UTC(2026, 1, 31)` rolls
forward to 3 March rather than failing, and would have quietly queried a window nobody asked for.

Filtering rows was never the whole problem, though. Answering "how much" from a filtered list still
means summing it, and a model summing eighty rows is a model doing arithmetic instead of reasoning.
`search_transactions` now returns `totals` -- income, expenses, net, and per-category subtotals --
computed over every match rather than the returned page. Two `groupBy` queries and a name lookup,
which is cheap next to shipping the rows to be added up.

Two smaller things fell out of the same session. Rows sharing a `receiptGroupId` are one receipt
split across categories, and nothing in the payload said so, leaving a caller to infer it from
matching timestamps and a shared description prefix; the id is now on the row. And `compact` drops
`categoryIcon` and `categoryColor`, which exist for the app's UI, which no analysis reads, and which
are about a fifth of a page's bytes.

Last, nothing in the tool set said what day it was. A client with a shell can work that out; Claude
on a phone cannot, and a model that guesses guesses in UTC, which makes "this week" unanswerable
rather than merely approximate. `get_budget_overview` now reports `today` and `timezoneOffset`. The
tidier option was an MCP resource, and it was deliberately not taken: `MCP_TOOL_SCOPES` gates tools,
so a resource would be a data path no scope narrows, and widening the model to cover resources is a
larger decision than this needed. A field on an existing tool inherits the scope that tool already
has -- which also means no existing token has to be reminted to get any of this.

Five schemas failed `pnpm type-check` the moment the query layer changed, which is `assertExact`
doing precisely what it was written for.

## 2026-08-29 - A way out of the chat

A mistyped shorthand — `1000 breakfast` for a hundred-peso meal — meant opening the app, finding
the row and fixing it. The obvious answer is an undo button, and the obvious answer is wrong.

The bot cannot edit or delete anything. `create_transactions` is the only write among its fourteen
MCP tools, and that absence is a property rather than a gap: a leaked bot token can add junk rows,
but it can never destroy or rewrite financial history. Adding a delete tool to fix occasional typos
would trade that away permanently, and a bug in a delete path is unrecoverable in a way a bug in a
create path is not.

So the confirmation now carries a link instead. `?highlight=<id>` was already a route contract,
used by the bill history: the transactions page clears the month filter, finds that row across all
time and opens its edit modal — which is where editing and deleting already live, with a real UI
for choosing which field was wrong. One tap leaves Telegram; nothing gains destructive power.

The base URL is read from `TELEGRAM_APP_URL` or `NEXTAUTH_URL` and is never hardcoded, on the same
reasoning as `TELEGRAM_MCP_URL`: a fork or a staging deploy must not be handed a link into someone
else's budget. An unusable one omits the button rather than sending a broken URL, because Telegram
rejects the entire message when a keyboard carries one — the failure would cost the confirmation,
not just the link.

The first cut checked that with a prefix pattern, which review caught: it accepts
`https://app.example invalid`, exactly the shape `new URL` refuses. It also used `??` to choose
between the two variables, so a blank `TELEGRAM_APP_URL` — an empty Coolify field — would have been
selected over a perfectly good `NEXTAUTH_URL` and silently disabled the button. That is the same
mistake this file already documents for `TELEGRAM_CURRENCY_SYMBOL` and `TELEGRAM_TZ_OFFSET`, made
again in a new place.

Both are fixed, and the failure they share is now blocked one level lower as well: the plain-text
retries in `sendOne` drop the keyboard. An invalid button fails identically on every attempt, so
the retry loop could not help, and the message it would lose is the confirmation that a
transaction committed — which a user reads as failure and resends, writing a second row under a
new update id. The link is worth less than the receipt.

## 2026-08-29 - Stopping the bot on purpose

Six consecutive deploys produced an identical signature: exactly five `409 Conflict` lines, seven
seconds apart, spanning twenty-eight seconds, then silence. Harmless in themselves — the new
container starts polling before the old one exits, and the loop retries — but the window they
measure was not harmless.

`startTelegramBot` was a bare `while (true)` with no exit path, and nothing in the codebase handled
a signal at all. SIGTERM killed the process wherever it happened to be, including part-way through
a handler. Telegram settles an update only when a *later* `getUpdates` carries a higher offset;
advancing the local variable confirms nothing. So a container killed mid-update left its whole
batch unconfirmed, and the replacement was handed it again.

Replays are survivable for writes, which is what the idempotency work was for: `create_transactions`
keys on the update id and returns the original rows. `scan_receipt` does not, deliberately — it
spends a metered credit and a second read may see the photo differently — so a receipt in flight
during a deploy was scanned and charged twice.

The stop is now deliberate. The flag is checked between updates, never inside one, since a
half-finished update is the state that causes the problem. An idle poll is aborted rather than
waited on: it runs twenty seconds and Docker's default grace period is ten, so waiting is how an
idle bot gets SIGKILLed anyway. A handler in flight is never interrupted — abandoning it is the
thing this exists to prevent. Then one final `getUpdates` at the advanced offset confirms the batch
before the process exits.

Review then found the flaw in doing that only at shutdown. This bot runs inside the Next server,
and Next installs its own SIGTERM handler that calls `process.exit(0)` as soon as the HTTP server
closes — so a confirmation scheduled from our handler is racing that exit, with no guarantee of
winning. The graceful stop was real but its guarantee was not.

So the confirmation moved to where it needs no cooperation from anything: immediately after each
handler returns. That covers SIGTERM, SIGKILL, an OOM kill and a lost race identically, and it
costs one cheap call per handled update, which for a personal bot is nothing. The signal handling
stays, because not abandoning a handler halfway is still worth having, but it is now a courtesy
rather than the mechanism.

What remains unclosed is narrower and architectural: during the handover both containers are
polling, and Telegram hands an update to whichever wins. The replacement can therefore be given an
update the outgoing container is still handling. Closing that needs single-poller ownership or an
idempotent scan, neither of which belongs in this change.

## 2026-08-29 - Buttons on the receipt review

Answering a receipt meant typing "yes", which is the most repeated interaction in the bot and the
most tedious one on a phone. The review now carries Save and Discard buttons.

The bot could not receive them. `if (!update.message) continue` dropped every `callback_query`, so
buttons would have rendered and done nothing at all.

Two things needed care rather than wiring.

A press is not a message: the sender is top-level and the chat hangs off the message the button was
attached to. So it gets `callbackIsAllowed` rather than a widened `messageIsAllowed` — the same two
rules, allowlisted sender and private chat, written separately because reusing the message check
would mean reading `from` off an object that does not carry it, and that fails open. A message
carrying buttons can be forwarded, and the press then arrives from whoever tapped it, so what is
authenticated is the press.

And buttons never expire. A review from an hour ago is still tappable, so `callback_data` carries
the photo's update id and a press whose id does not match the waiting scan is refused. Without
that, scrolling up and tapping Save would confirm whichever scan happens to be pending now —
showing the user one amount and saving another, which is the same failure the frozen-draft rule
exists to prevent.

The typed path still works, and has to: correcting a description needs free text regardless, and
the two now share `saveConfirmedScan` so a button and a typed "yes" cannot drift apart.

That sharing was not enough on its own, as review caught. Clearing the keyboard only happened on
the button path, because the typed path had no idea which message carried it — so answering by
typing left the buttons live on a review that had already been saved, and tapping them later
reported the receipt as expired. True of the draft, misleading about the receipt. `PendingScan` now
holds the review's message id, which is why `sendMessage` returns an id rather than a boolean, and
both terminal paths take the keyboard off. A correction deliberately leaves the buttons in place:
the scan is still waiting under the same update id, so tapping Save then saves the corrected
version, which is what the user would expect.

## 2026-08-29 - The correction the review would not take

The receipt review asked for yes or no and meant it literally. Anything else fell through to
normal handling and was classified as an unrelated message, so answering "groceries at SM" — the
most natural way to fix a description the OCR got wrong — did nothing at all. The scan sat waiting
until its ten-minute TTL, and nothing said the correction had been dropped.

That fall-through was deliberate and is preserved: its comment reads "typing another expense logs
it rather than being refused", and that stays true. So a correction is defined by exclusion rather
than by trying to recognise a description, which has no recognisable shape. A reply corrects the
scan only when it is not a yes or no, does not start with an amount, and is not a command. Both
exclusions are load-bearing and have tests that fail without them: without the first, "100
breakfast" would stop logging while any review was open.

Nothing is re-scanned. The user supplied the words, so there is nothing for the model to read, and
`scan_receipt` is deliberately not idempotent — a second read would spend another scan credit for a
field already known. The category is left alone, which is the honest limit of a description
correction and a separate decision if it turns out to matter.

One state does not accept a correction. When a save fails without settling, the draft is restored
so the user can retry — and the retry replays the same idempotency key. If the first write did
commit, the server returns the original row, so an edit made in between would be shown to the user
and then silently discarded. Such a draft is now marked `frozen` and refuses corrections while
still accepting a yes, which is what actually resolves the ambiguity. This is not a new rule: the
web app's multi-scan review already freezes rows pinned by an unknown outcome, for exactly this
reason, and the first cut of this feature reintroduced the hazard that rule exists to prevent. A
deterministic refusal is different — a lapsed write lease is raised before anything is written — so
those drafts stay editable.

The asymmetry with photo captions is worth stating, since the two look alike and were decided
opposite ways. A caption arrives unbidden and is often not a description at all — "here you go" is
an ordinary thing to send with a photo — so it goes to the model as a hint and is weighed against
what the receipt says. A reply to an explicit invitation is unambiguous, so it is simply used.

## 2026-08-29 - The caption the bot read and threw away

`caption` had been declared on the Telegram message type since photos were supported, with a
comment explaining what it was for, and was read by nothing. Sending a receipt captioned
"groceries at SM" discarded the one piece of context the user had volunteered.

The obvious fix is to use it as the description once the scan returns, and it is the wrong one. A
caption is free text and often is not a description at all — "here you go" is a perfectly ordinary
thing to send with a photo — so a blind substitution would overwrite a correctly-read merchant
name with noise. It also could never reach `categoryId`, which is the field OCR actually gets
wrong and the one a caption is most likely to settle.

So it goes to the model instead, quoted into the prompt as a hint, bounded so a long caption
cannot crowd out the rules that follow it. The model weighs it against what it reads: the receipt
wins wherever the two disagree, because the receipt is evidence and the caption is memory, and the
model is told to read `amount` and `date` from the image alone. A caption that says nothing about
the purchase is ignored rather than forced into the answer.

Two things worth being precise about, both raised in review. The amount/date rule is a steer and
not a guarantee: a prose instruction cannot bind a model, so a caption naming a figure could in
principle be echoed into `amount`. What protects those fields is the confirmation step, which this
flow has always required for exactly that reason — OCR on a crumpled photo is where a wrong amount
comes from, and nothing is written until the user has seen it. And the caption block sits *below*
the category rules rather than above them; the first cut placed it above and told the model to
"follow only the rules above it", which excluded the category list, the category rules and the
response format — an instruction that contradicted itself.

`scan_receipt` grew an optional `caption`, so this is available to every MCP client rather than
only the bot, and every field that comes back is still validated the same way — `amount` positive,
`categoryId` resolved against the user's own list — so a caption cannot talk the scanner into a
bad row.

The review now says "I used your caption as a hint" when one was sent. Same rule as the repaired
receipt year: an inference the user cannot see is one they cannot undo, and the confirmation step
is the moment they can still correct it.

## 2026-08-29 - Two calls, one thinking budget, opposite needs

Phase 1 moved every Gemini call to `gemini-3.6-flash`. The Telegram classifier came back accurate
and, measured in production, "not fast but tolerable" — which is the answer that made the second
step worth taking rather than assuming.

The cause was that `classify.ts` sent no `thinkingConfig` at all, so the model ran at its own
default, `medium`. That is full reasoning effort spent choosing one of eleven action labels from a
prompt that already lists all eleven, paid on the hot path of every free-text message.

The obvious fix is wrong. `GEMINI_THINKING_LEVEL` is shared with receipt scanning, and OCR on a
crumpled phone photo is the one call in this app where deliberation genuinely earns its cost.
Turning it down globally would have bought classifier latency with scan accuracy. So the level is
now per call site: `receiptScanConfig()` keeps the configured level, `classifyConfig()` pins
minimal, and both are built from one `jsonConfig` helper so they cannot drift on anything else.

"Minimal" is not one value, and the first cut of this got it wrong in a way review caught. Picking
the knob by generation — `thinkingBudget` for 1.x/2.x, `thinkingLevel` for 3+ — is necessary but
not sufficient, because the *floor* varies inside a generation. Per Google's support table,
`gemini-3.7-flash` accepts only low/medium/high; `gemini-3-pro-preview` accepts only low/high; and
`gemini-2.5-pro` cannot disable thinking at all, its range starting at 128. Asking any of them for
the cheapest setting a sibling model supports is a 400, which `classifyMessage` catches and turns
into `null`, reaching the user as "I couldn't understand that command" on every free-text message.

So `minimalThinkingFor` resolves per model, and falls back to `low` — the one level present in
every row of the table — rather than to the cheapest one imaginable. The asymmetry is the point:
too much thinking costs latency, an unsupported value costs the whole feature. Note this is not a
Pro-model caveat; the model it would have broken first is a Flash one, and newer than the model
this release moved to. The matrix is now a table-driven test, so a model that ships without
`minimal` degrades instead of taking the bot down.

The subtle half was the fallback. `generateContentWithRetry` rebuilds `thinkingConfig` for whatever
model it switches to, and rebuilt it from the env default regardless of what the caller asked for
— so a deliberate `minimal` was silently restored to `medium` the moment the primary was
overloaded. It now takes a `thinkingFor` callback, defaulted so the four existing callers are
untouched. Rebuilding rather than carrying the caller's config across matters because the two
models need not share a generation: the README suggests `gemini-2.5-flash-lite` as a fast
fallback, and a `thinkingLevel` built for a 3.x primary is the wrong knob for it.

`gemini.ts` had no tests at all, which is how the fallback overwrite survived being written down as
a known trap without being fixed. It has them now, and both reverts were confirmed to fail before
this shipped.

## 2026-08-29 - The model the Telegram bot was actually running

Production sets `GEMINI_MODEL=gemini-3.6-flash`. The Telegram bot was running `gemini-2.5-flash`,
and had been since the day the literal was typed.

It was the only place in the codebase that wrote a model id at a call site. Every other caller —
receipt scanning, itemization, AI Assessment — imports `GEMINI_MODEL`. The literal matched the
default when it was written, so it was correct exactly once, and then the env var moved and
nothing said otherwise. There was no test, because `processNaturalLanguageWithGemini` was a
private function inside an 1,800-line module: nothing could import it to assert anything about it.

The failure mode is why it survived. A worse classifier does not throw. It routes "did I pay
meralco this month" to the wrong handler, or returns a label that resolves to nothing, and the
bot answers something plausible and slightly wrong. Nobody files a bug against a bot for being a
bit dim.

The same function also called the SDK directly rather than `generateContentWithRetry`, so it got
one attempt where receipt scanning gets three plus a fallback model, and a transient 503 was
swallowed and reported to the user as **"I couldn't understand that command."** They rephrase a
message that was already fine. The retry machinery existed; this caller just never reached it.

The classifier now lives in `src/lib/telegram/classify.ts`, reads `GEMINI_MODEL`, and goes through
the retry wrapper. Extraction is the part that matters: it is what allows a test to fail when
either regresses, and both reverts were confirmed to fail the suite before this shipped.

It imports `@/lib/gemini` **dynamically**, and exports `GEMINI_ENABLED` read from the environment
rather than from a constructed client. `gemini.ts` builds `GoogleGenAI` at module scope and throws
without `GEMINI_API_KEY`, so a static import would have turned a graceful degradation — no key,
shorthand-only logging, bot still up — into a crash at boot. The tidier-looking import was the
regression.

The defaults in `gemini.ts` moved to `gemini-3.6-flash` and `gemini-3.5-flash`, so the shipped
default matches what production runs and this class of drift closes for every caller rather than
just this one.

Deliberately unchanged: the thinking level. The classifier is on the hot path of every free-text
message, where latency matters far more than it does for a receipt scan, and a newer model at
`medium` may well be slower at what is fundamentally a routing decision. Changing the model and
the reasoning budget in one step would make a latency regression unattributable, so the model
moved alone and the measurement comes next. Worth knowing before that lands:
`generateContentWithRetry` injects `thinkingConfig` on its fallback path regardless of what the
caller set, so primary and fallback attempts currently reason at different levels, and a per-call
setting would be silently overwritten mid-retry.

## 2026-08-26 - A misread year, and the failures nobody could see

A production scan of a receipt printing `08/26/2026` came back as **2023**-08-26. Month and day
exactly right, year three off. The UI flagged it — `checkReceiptDate` raises `dateWarning`
whenever the year disagrees with today's — so nothing wrong was saved, but the user had to catch
and fix it by hand.

That signature is a misread digit, not a three-year-old receipt: reading a *different* date wrong
almost never lands on today's month and day by accident. So it is now repaired rather than only
flagged, and `dateWarning` stays on afterwards, because the repair is an inference and the person
holding the receipt is the one who can settle it. The guard is deliberately narrow — month and day
must match the photo's exactly. Anything looser would start rewriting dates that were read
correctly, and a wrong date nobody was warned about is worse than a right one they were. A
genuinely old receipt scanned on its own anniversary is the false positive, which needs a 1-in-365
coincidence and costs nothing when it happens, since the warning still shows.

The prompt now also tells the model when the photo was taken and that the year is almost certainly
that year. Measured on its own this was neutral — 3/5 correct dates with it and without — so it is
insurance, not the fix. The repair above is the part that does not depend on the model behaving.

Review found three holes in the first cut of this, and one in the mechanism meant to catch them.

`new Date("2026-02-31T00:00:00")` does not fail — it rolls over to 3 March — so an impossible
date was accepted and handed on verbatim, to be rolled over later by whatever finally parsed it.
`isNaN` only rejects what JS refuses outright, like month 13, which is what the test covering this
actually fed while its comment claimed otherwise. The parsed components are compared back against
the string now.

The repair also ran only when the OCR year disagreed with *today's*, so a receipt dated after its
own photo — impossible, since a receipt cannot be photographed before it exists — returned with no
warning at all. The check is anchored to the photo now, and runs before any same-year shortcut.

And the repair was silent: a corrected date sat behind the same generic "check year" as an
ordinary cross-year receipt, so a wrong correction was indistinguishable from a right one and
could not be undone. `repairedFromYear` now carries the year that was replaced, the review renders
"year corrected from 2023", and `scan_receipt` says so in prose.

The `assertExact` pin that should have caught `repairedFromYear` missing from the MCP schema did
not fire, and the reason generalises: mutual assignability cannot see an added **optional**
property, because `{a}` and `{a; b?}` each extend the other. Every field added to a tool payload
has been optional, so the pin was blind to precisely the drift it exists to catch — including
`breakdownDropped` before this. It compares keys now. The first attempt at that fix was itself
wrong in a way worth recording: a `SameKeys<A, B> extends true` guard always passes, since the
`never` it returns on failure is assignable to `true`.

Separately: `UNREADABLE` was logged nowhere. It reaches the user as "Could not read the receipt.
Please try a clearer photo", which is the wrong advice when the real cause is a receipt heavy
enough to exhaust the output budget — and on a 66-item supermarket receipt that happens often. Both
paths now log `finishReason` and the thinking/output token counts, which separate a blurry photo
(`SAFETY`, or genuinely empty) from a truncated one (`MAX_TOKENS`). Thinking was observed reaching
13.8k tokens against output that never passed ~2.5k.

The log records the response's *shape* — whether it starts as JSON, whether it is terminated —
never its content. Logging the tail was the obvious way to show where a truncated response
stopped, and it would have written merchant names and prices into logs that outlive the request.
`startsAsJson` and `terminated` answer the same question without any of that.

## 2026-08-26 - A supermarket receipt could fail its own scan

Uploading a 56-item supermarket receipt returned `POST /api/receipts/scan 500` and "Failed to
scan receipt. Please try again." The scan had in fact worked: the amount, date, merchant and
category were all read correctly. What failed was `lineItems`, capped at 50 in
`receiptBreakdownItemSchema`, and a single weekly grocery run exceeds that. The whole result was
discarded over the one optional field on it.

Several things were wrong here, so all of them are fixed.

The bound is now `MAX_BREAKDOWN_LINE_ITEMS` (150), one constant shared by the scan-side schema and
the storage-side `receiptBreakdownMetaSchema`. They were separate copies of 50, and raising only
the scan would have produced the worse failure: a receipt that scans cleanly and is then rejected
on save, after the credit is spent. The cap bounds the stored JSON blob rather than describing a
typical receipt, so it sits well above what one realistically holds.

`scanReceipt` no longer discards a scan when only the breakdown is invalid. It retries the parse
without that field and returns the rest, keeping `multiCategory` so the review still offers
Itemize. That is a partial recovery, not a guaranteed one: `/api/receipts/breakdown` validates
against the same `receiptBreakdownItemSchema` and does not degrade, so it can rebuild a breakdown
Gemini merely mis-shaped, but not one whose group genuinely exceeds the item cap. A response
broken anywhere else fails the retry too and still settles as `FAILED`, so this cannot smuggle an
unusable scan through.

Degrading quietly created a second hazard, so the prompt was tightened to match. `lineItems.amount`
is `positive()`, and a "FREE 0.00" or "-25.00 SENIOR DISC" line is ordinary on a supermarket
receipt — the sort of thing that used to fail loudly and *refund* the credit, and would now fail
silently while still spending it. `buildPrompt` never said amounts must be positive, though the
breakdown route's prompt always had; it now does, and states the 150-item and 20-group bounds so
the model stays inside them rather than relying on the drop.

The failure was also invisible: the schema branch returned without logging, so the dev server
showed a bare 500 and nothing else. Both paths now log — the drop and the outright rejection —
with the issue list capped, since it carries one entry per bad line item.

Degrading also changed what a scan costs, which the first pass missed. `use-multi-scan` skips the
second Gemini call when a breakdown is already present — "no second call, no extra credit" — so a
*dropped* breakdown falls through and Itemize spends another scan credit. The button looked
identical either way. `scanReceipt` now reports `breakdownDropped`, the review labels that case as
using another credit, and the MCP output schema carries it too.

`getReceiptItems` needed more than a bigger number. A receipt is several transactions, one per
category, each holding up to the item cap, so any single-blob default truncates an ordinary
itemized grocery run — two 100-item groups returned 150 of 200 while `itemCount` said 200. The
default is now group-aware: a whole receipt's worth when `receiptGroupId` names one, one
transaction's worth otherwise. Truncation is also stated rather than implied, via a new
`truncated` flag, because `itemCount` describes every match and a caller that does not compare
lengths reports a partial receipt as a complete one.

The bounds are named constants in `receipt-limits.ts` — a module with no imports of its own, so
`budget-queries.ts` can read them without pulling zod and the MCP scope schema into the query
layer — and the prompts interpolate them instead of restating 20 and 150 in prose.

Two documentation defects turned out to be real bugs. The `get_receipt_items` tool description
still said "Defaults to 100" after the default moved, and that text is the only contract a model
ever reads. And the `multiCategory` caveat had been written as a JSDoc comment, which is erased at
compile time: `output-schemas.ts` uses no `.describe()` at all, so nothing in it reaches the
client. Both now live in `.describe()`.

`/api/receipts/breakdown` got the same two treatments as the scan path, since it is where a
dropped breakdown is rebuilt: its prompt states the per-group item cap, and its validation
failure logs instead of returning a silent 422. Unifying the two parses outright is issue #139.

A third review pass caught the same defect three times over: a fix written on a channel its
audience cannot read. The `truncated` flag shipped with no `.describe()` — the exact JSDoc trap
fixed for `multiCategory` one field earlier — while the `limit` text still taught the model to
compare `items.length` against `itemCount`. The credit warning on Itemize lived only in `title`
and `aria-label`, neither of which a phone renders, in an app used mostly on phones; it is now a
visible "1 scan" pill. The promo-line rule was added to the scan prompt but not to
`/api/receipts/breakdown`, so the recovery path still failed on the very receipt that triggered
the drop. And `breakdownDropped` was threaded to the client and then never read, with the UI
re-deriving it from `!breakdown?.length`; it drives the pill now, because only the server knows
whether an itemization was lost as opposed to never produced. The `scan_receipt` prose summary
says so too, since prose is what many clients surface.

`scanReceiptOutput` is now pinned to `ScanResultPayload` with `assertExact`, like every read
schema. The file previously declined the pin as describing "AI output rather than a database
shape", but the payload is a repo-local interface, and the failure it guards against is
documented in the same file: a field that reaches `structuredContent` without reaching the
schema is rejected by the SDK client and breaks every scan at the caller.

Smaller: `summarizeIssues` is a shared leaf module rather than two copies; `get_receipt_items`
stops pretty-printing its text channel, since it is the one result whose size scales with a
stored blob and it is already serialized twice; `ReceiptBreakdown` reports `aria-expanded` and
`aria-controls`, which mattered little while it rendered open and matters now that collapsed is
the default.

## 2026-08-26 - Telegram bot runs inside the app

The bot needed somewhere always-on. A second Coolify application would have doubled the build and
the memory on the same VPS to isolate a bot only its owner talks to, so it runs inside the web app
instead, started from `src/instrumentation.ts` on server boot.

That also settled a question the second-application route left open. The deployed image starts
`node .next/standalone/server.js`, and whether `scripts/` and `tsx` survive into it was unverified.
As an imported module the bot is traced into `.next/standalone` at build time, already compiled,
so neither is needed. Confirmed by running the real standalone build: it starts the bot, connects
to production and applies the allowlist.

`TELEGRAM_BOT_ENABLED` gates it, and is set only in the deployed environment. Telegram answers a
second concurrent `getUpdates` for one token with 409 Conflict, so without the flag every
`pnpm dev` would start a poller that fights production. Verified in both directions: the flag on
starts it, the flag absent leaves the server clean.

Nothing in the bot may call `process.exit`: it now shares a process with the budget app, so a
missing token would have taken the app down. Failures throw, and `register()` catches them, so a
misconfigured bot degrades to no bot.

`next.config.ts` ignores the module for non-node runtimes. `instrumentation.ts` is compiled for
edge too, because middleware exists, and the `NEXT_RUNTIME` guard stops the bot *running* there
without stopping webpack tracing `node:https` and `node:dns` into a bundle that cannot resolve
them.

## 2026-08-26 - Telegram bot: authentication and provenance

A Telegram bot (`scripts/telegram-bot.ts`) was generated by an agent and left running against the
production budget. Reviewed and fixed before it goes any further.

### It served anyone who found it
The poller logged the sender then discarded that identity, calling `handleMessage(message, user)`
where `user` was resolved once at startup from `BUDGET_USER_ID`, or failing that the first account
in the database. There was no chat-id allowlist and no `from.id` check anywhere in its 490 lines.
Since bot usernames are searchable and the `t.me` link is public, any stranger could read balances
via `/summary`, `/recent` and `/bills`, and write transactions by texting "100 breakfast".

It now **denies by default**. `TELEGRAM_ALLOWED_IDS` and `TELEGRAM_ALLOWED_USERNAMES` gate every
message; with neither set the bot refuses everything and says so at startup. A denied message is
logged with the sender's numeric id, so the allowlist can be tightened from ids rather than
usernames, which are weaker because a released handle can be claimed by someone else. Denials are
silent to the sender: a reply would confirm the bot is live and whose it is.

### It disabled TLS verification
`rejectUnauthorized: false`, alongside a hardcoded DNS override to Telegram's IP. The override is
a reasonable answer to a sinkholed resolver; skipping certificate verification is not, and it put
the bot token and every message on a connection nothing authenticates. Verification is back on
with an explicit `servername`.

### It bypassed every write control, and lied about provenance
The bot imports `createTransactionBatch` with its own Prisma client, so it never passes through
`/api/mcp`: no token, no scope, no rate limit. It also stamped `createdVia: "APP"`, making its
rows indistinguishable from ones typed into the app by hand.

Now stamps a new `TELEGRAM` source, and honours the same write lease as MCP through
`assertStillPermitted`, so the kill switch in Profile > MCP Access covers this path too.

### Its idempotency key was decorative
`tg-${Date.now()}-${random}`, regenerated per message. The poller advances its offset *before*
handling and keeps it only in memory, so a crash mid-write makes Telegram redeliver that update on
restart and the transaction is written twice. The key is now derived from the update id, so a
redelivery replays instead.

### It talked to the wrong database
`DATABASE_URL` points at local Postgres, so the bot read and wrote the development copy (288 rows)
rather than production (705). Nothing it logged ever reached the real budget, and the data a
stranger could have read was a stale copy rather than the live account.

It is now an MCP client: it calls `/api/mcp` with a scoped token and holds no database credentials
at all. That reverses the direction of the original problem, since it no longer goes *around* the
token scope, the write lease, the rate limit and the audit trail but through them. It also drops
the user lookup entirely, because the token already decides whose budget is being touched.

One consequence worth recording: rows the bot creates now arrive over MCP, so they are stamped
`createdVia: MCP` with the bot's own token id, and the transactions list marks them "Added by
Claude". That is inaccurate. The honest fix is to derive `created_via` from the token rather than
the endpoint, so a token minted for Telegram stamps `TELEGRAM`; the enum value is added here
against that, unused for now.

### Two commands were broken outright
`pnpm type-check` failed with 10 errors in the script. `/summary` called `getMonthlySummary` with
`month` (the parameter is `months`) and read `.totalIncome` off the returned **array**, so it threw
rather than replying. `/bills` read `nextDueDate` and `frequency`, neither of which exists on
`UpcomingBill`. Both also passed `tzOffset`, which is not a parameter name, so `timezoneOffset`
silently fell back to UTC: the same failure mode that took six review rounds to eliminate from the
MCP path. `/summary` now uses `getBudgetOverview`, and both pass the user's real offset.

## 2026-08-26 - MCP respects auto-apply label schedules

`create_transactions` never ran the user's auto-apply schedules: omitted `labelIds` were
normalised to `[]`. That was the right call when it was made, because a bare date became midnight
and a `05:00-17:00` window could never match it. It stopped being right once dates carried a real
clock, leaving the two writers disagreeing: entering the same weekday lunch through the app tagged
it, through MCP did not.

Schedules now run, gated on the timestamp reflecting reality:

| Input | Timestamp | Schedules |
| --- | --- | --- |
| a time was supplied | real, from the user | applied |
| bare date, and it is today | filled with now, which is what the app's form does | applied |
| bare date in the past | fabricated | **not** applied |

The third row is the whole reason for the gate. A bare date is filled with the *current* clock, so
"yesterday's dinner" entered on a Wednesday morning would carry 08:09, land inside a weekday
05:00-17:00 window, and be tagged as work spending on what is typically the busiest label. An
explicit `labelIds: []` still opts out unconditionally.

The decision is made server-side from what was actually supplied, rather than exposed as a tool
parameter: the model has no information the server lacks, and a lever it can get wrong is worse
than no lever.

### Review follow-up
The tool-level description still said "Scheduled labels are never applied automatically here, so
pass labelIds explicitly", directly contradicting the field-level text right below it. Only the
field had been updated. A client reading the tool description would omit `labelIds` expecting no
labels and receive a scheduled one, which is worse than either behaviour on its own: the metadata
was actively wrong. Both now agree, and the tool level also documents the backdating exception,
which the field has no room for. Verified by reading the served metadata back over a real client
connection rather than by inspecting the source.

### Verification
- `hasTrustworthyTime` covers supplied times, today, past and future bare dates, unparseable input,
  and that "today" is decided in the user's zone rather than the server's
- `verify-mcp-endpoint.ts` 51/51, against a real weekday `05:00-17:00` schedule: a stated
  in-window time is tagged, a stated out-of-window time is not, a backdated bare date is not, and
  an explicit empty list opts out
- Both edges pinned by revert: disabling auto-apply fails the in-window check, and removing the
  gate fails the backdated ones, showing the exact mis-tag
- An existing check asserting "omitting labelIds never auto-applies" had become stale, passing for
  a different reason than its name claimed. Rewritten as the stronger case it actually is: a
  backdated row escaping a schedule that matches every hour of every day, so only the gate can
  withhold the label

## 2026-08-26 - MCP transactions no longer default to midnight

Every transaction written through MCP was landing at 12:00 AM, including ones described as
happening at a particular time ("last night"). Not a timezone bug: the resolution was correct, the
time was simply never supplied.

`create_transactions` accepts either a bare date or a timestamp. A bare date carries no time, and
`resolveTransactionDate` was filling it with local midnight, so anything the user said about
*when* was discarded at the write. It also nudged the day: "last night" became the next day at
00:00 rather than that evening.

**Root cause was the tool description.** It read "Calendar date, e.g. 2026-08-25... A full
timestamp is also accepted", which leads with the date form and never says when a time matters, so
a model had no reason to turn "last night" into `T21:00`. It now says so explicitly, with worked
examples, at both the field and the tool level.

**Midnight was also inconsistent with every other writer.** The transaction form uses a
`datetime-local` prefilled with the current clock, and the receipt scanner's `withLocalTime`
attaches the current clock to date-only OCR output. Measured on the dev database: **0 of 288**
app-created rows sit at exactly 00:00 local, while every MCP row did. A bare date now takes the
user's current wall clock, matching the two existing writers. An explicit time, including an
explicit midnight, is still used as given.

### Verification
- `resolveTransactionDate` covers the filled clock, an explicit time surviving unchanged, explicit
  midnight still being expressible, and a property across five offsets that filling in a clock
  never moves a row to a different day
- `verify-mcp-endpoint.ts` 47/47, including a bare date that is not midnight and stays on the named
  day, and `2026-08-25T21:00` stored as 9pm local
- One existing check asserted the old midnight behaviour and was rewritten to pin the day rather
  than the instant

## 2026-08-25 - Show provenance on the row

Follows #126, which added `transactions.created_via` and an "Added by" filter but no per-row
marker. You could filter the list down to what Claude wrote; you could not tell, looking at the
list, which rows those were. The original request was to *see* them, so settling the mechanism
without delivering the visibility left the feature half done.

MCP-created rows now carry a small sparkle beside the description, following the pattern the
`receiptGroupId` "Itemized" and `billId` "Bill" markers already established. Icon-only rather than
a text badge so it does not compete with the amount on a narrow row; the meaning lives in the
accessible name and the tooltip.

No API, schema or type change was needed: `GET /api/transactions` uses `include` rather than
`select`, so `created_via` was already in every payload the client received, and
`TransactionWithCategory` extends the Prisma row, so it was already typed. Only the render was
missing.

### Review follow-up
The markers moved out of the page into `TransactionRowBadges`. The new conditional had no test and
no manual plan, which the repository checklist requires, and arguing it was impractical was the
wrong answer: the markup was only untestable because it sat inline in a route that would have to
be mounted whole, with its providers, router and query client, to assert on one span. Extracting
it made it testable and gave the pre-existing "Itemized" and "Bill" markers their first coverage
too. Both failure directions are pinned: a marker that never appears, and a marker that appears on
every row, which is the one that matters since a false "Added by Claude" is a provenance lie.

Still not a label, for the reasons recorded in #126: `getLabelBreakdown` splits a transaction's
amount evenly across its labels, so a provenance label would divert half of every MCP-written
expense out of its real category, and labels are user-deletable, so the actor could erase the
marker.

## 2026-08-25 - MCP write support

Closes #126. The MCP endpoint could answer questions about the budget but not add to it, so the
receipts workflow still ended with typing everything into the app by hand.

One tool, `create_transactions`, creates a batch in a single write. Editing, deleting, bill
payment and category/label creation are deliberately out of scope; delete in particular is the
only irreversible operation and is a separate decision.

### Three controls, none substituting for another
- **`transactions:write` scope**: least privilege, fixed at mint. Existing tokens carry only
  `:read` scopes so they stay read-only with no migration. A token granted write may not choose
  "Never" and is capped at 90 days, since revocation only helps once a leak is noticed.
- **`users.mcp_writes_enabled_until`**: a lease rather than a boolean. The failure that matters is
  not forgetting to switch writes on, which fails loudly, but forgetting to switch them off, which
  fails silently. A lease returns to the safe state on its own.
- **`transactions.created_via` + `mcp_token_id`**: set server-side, so a compromised token can
  neither forge nor omit them, and not a foreign key, so the record outlives the credential.

Provenance is a column rather than a label because `getLabelBreakdown` splits a transaction's
amount evenly across its labels: a provenance label would divert half of every MCP-written expense
out of its real category, and labels are user-deletable, so the actor could erase the marker.

### A pre-existing gap closed on the way
Neither create path verified that `categoryId` belonged to the caller. Labels were checked;
categories were not, and `Category.userId` is nullable so the foreign key alone is satisfied by any
category that exists, including another user's. Latent while the only caller was the user's own
browser; not latent once a model supplies the id over an internet-facing endpoint.

### Refactor
`createTransactionBatch` in `src/lib/transaction-writes.ts` is now the single create path, injected
with `prisma` and shared by the batch route and the tool. The route keeps its exact HTTP contract:
`scripts/verify-batch-idempotency.ts` passes 24/24 unchanged, including the concurrency and
replay-under-lock cases the client's `committed: "no" | "unknown"` classification depends on.

### Review follow-ups
- The mint form no longer pre-selects `transactions:write`. It initialised from `MCP_SCOPES`, so an
  untouched form would have minted a write-capable token and least privilege would have depended
  on the user noticing a pre-ticked box. `DEFAULT_MINT_SCOPES` is read-only by construction.
- The tool normalises omitted `labelIds` to `[]`. `createTransactionBatch` reads `undefined` as
  "auto-apply a scheduled label", so rows were being tagged despite the tool description promising
  they never are.
- `search_transactions` actually exposes `createdVia` now. The query layer accepted it and the
  docs claimed it worked, but the tool never declared the parameter, so it was unreachable.
- An unparseable date is rejected with a named reason instead of reaching Prisma, failing inside
  the transaction, and surfacing as `UNKNOWN_WHETHER_SAVED`, which tells the caller to retry a
  request that can never succeed.
- `mcpWriteMinutes` is parsed with Zod rather than `Number()`. `Number(true)` is 1 and
  `Number("60")` is 60, so a stray boolean or string could open the write window.
- The write-access panel re-renders when the lease lapses, and its buttons say "Set to" rather
  than "Extend": each option replaces the expiry, so "Extend 1 hour" on a 30-day lease shortened
  it.
- The transactions empty state distinguishes "no matches for this filter" from "no transactions".

### Review follow-ups, second round
- A bare `YYYY-MM-DD` from the model parsed as midnight **UTC**, which is the previous day west of
  Greenwich: a 1 March row from a UTC-5 user landed inside February's range and appeared in the
  wrong month. Every other write path already avoids this (`datetime-local` in the form,
  `withLocalTime` in the scan flow); the tool now resolves bare dates through the same
  `Date.UTC(y, m, d) + tzOffset * 60000` formula the rest of the app uses.
- `2026-02-31` passed validation, because `Date.parse` accepts it and JavaScript rolls it forward
  to 3 March. Storing a different day from the one the user approved is worse than refusing the
  input, so calendar components are now checked to survive the round trip.
- A failed `/api/preferences` read left the write-access panel showing "off". That is the
  safe-looking answer, not the true one: an active lease would have been invisible and the
  "Turn off now" action absent. The unknown state is now distinct from off and offers a retry.
- The stdio entry point advertised `create_transactions`. It passes no scopes and no lease, so
  every call was guaranteed to fail with a message pointing at a remote setting that does not
  apply to a locally spawned server. The default grant is now read-only everywhere, which also
  means a caller that forgets to pass scopes can never receive write authority.
- An `EXPENSE` filed under an `INCOME` category was accepted. The app's picker filters by type so
  its form cannot produce one, but nothing enforced it server-side, and it would distort every
  breakdown that groups by category.

### Review follow-ups, third round
Both of these were holes left by the previous round's date fix.

- The calendar check only covered bare dates, so appending a time bypassed it entirely:
  `2026-02-31T00:00:00Z` was accepted and stored as 3 March. `Date.parse` is also far looser than
  the documented format, accepting `"0"`, `"2026"` and `"Mar 3 2026"`, each of which becomes some
  real instant unrelated to what the user approved. Input is now matched against an anchored ISO
  pattern, with the calendar components round-tripped and the time components range-checked.
- The tool echoed a raw UTC slice of the stored instant. Having just made storage timezone-aware,
  that reported the wrong day *because* of the fix: a UTC+8 user's 1 March row is stored as
  `2026-02-28T16:00:00Z`, so the confirmation claimed 28 February for a transaction the app
  correctly shows on the 1st. The echo now uses the user's own offset, and a test asserts it
  round-trips with the value that was stored.

### Review follow-ups, fourth round
Both again fallout from the previous round's fixes.

- The anchored ISO pattern admitted UTC offsets that cannot exist, such as `+24:00` and `+14:61`,
  and the component checks did not look at the offset at all. Those parse to Invalid Date, which
  reached Prisma, failed inside the transaction, and was reported as `UNKNOWN_WHETHER_SAVED`:
  precisely the failure the date validation was added to prevent two rounds earlier. Rather than
  adding a third per-component rule, `isRealDate` now ends with a parse backstop, so anything the
  shape admits must also resolve to a real instant. A property test asserts that nothing the
  validator accepts can produce an Invalid Date.
- The lease re-render timer passed the 30-day duration straight to `setTimeout`, which truncates
  any delay above 2^31-1 ms (about 24.8 days). It fired immediately and, with `expiresAt`
  unchanged, never re-armed, so a page left open for a long lease would still have claimed writes
  were live. The timer now advances in bounded hops.

### Review follow-ups, fifth round
- A timestamp without `Z` or an offset, such as `2026-08-25T23:30`, was passed through to
  `new Date()`, which resolves it against the **server's** timezone. Production runs UTC, so for a
  UTC+8 user that instant renders as the 26th locally: the wrong day, and dependent on where the
  app happens to run rather than on the user. The bare-date fix two rounds earlier covered only
  `YYYY-MM-DD`; `resolveTransactionDate` now treats any zone-less wall-clock reading as the
  user's local time, and passes through anything that pins its own instant.
- The replay guard moved into the shared writer. Label and category validation ran before the
  existing-batch lookup, so a keyed retry whose label had since been deleted was answered with
  `LABELS_NOT_OWNED` even though the batch was already committed. The HTTP route had always
  guarded this with `rejectUnlessAlreadySaved`, but the MCP tool calls the writer directly and had
  no such cover, and a caller reading that rejection as "nothing was written" would resubmit under
  a fresh key and duplicate the rows.
- The endpoint script asserted that the *previous* case wrote nothing after the invalid-offset
  request, so an offset row would not have been caught. Both are now counted separately.

### Review follow-ups, sixth round
- A committed batch can now be replayed even after the write lease lapses. The idempotency
  contract requires a retry under the same key, and refusing that retry because the lease expired
  in between left the caller unable to tell whether the rows existed, which is the state most
  likely to end in a manual duplicate or a resubmit under a fresh key. Deliberately narrow: only
  a lapsed *lease* is bypassed, never a missing scope, the key must be well formed, and the path
  can only read. A caller with no saved batch under that key still falls through to the refusal,
  so the kill switch remains absolute for anything that would actually write, which the endpoint
  script now asserts in both directions.

### Review follow-ups, seventh round
- The token list and the write lease now fail independently. Sharing one try/catch meant a
  preferences outage hid the token list behind "could not load your tokens" even though
  `/api/mcp/tokens` had answered, removing the ability to revoke a credential: the action most
  likely to be urgent, and a worse failure than the misreported lease state the shared catch was
  added to fix. Each half degrades on its own, neither renders a value it did not fetch, and the
  error banner is left for actions rather than repeating what the inline placeholder already says.

### Review follow-ups, eighth round
- The write lease is re-read **inside the write transaction**, not only when the request arrives.
  A batch can hold a transaction for up to a minute, so "Turn off now" would have watched an
  in-flight batch commit anyway, and a client that pipelined several requests would have had them
  all commit after the switch. That is a request-admission check rather than a kill switch. The
  shared writer takes an optional `assertStillPermitted` callback so the lease stays an MCP
  concern; the app route passes none and is unchanged. A replay is deliberately not gated on it,
  since it writes nothing.
- App-created rows are no longer spliced into a transaction cache filtered to MCP. The infinite
  cache splice orders by date and consults no filters, which predates this PR and shows an extra
  row early under the other filters; under this one it would have rendered an app-created row as
  "Added by Claude", which is exactly the claim `created_via` exists to make trustworthy.
- The replay-beats-validation test now asserts the label and category lookups never ran. Its
  outcome alone did not pin the fix: the locked re-check on the rejection path returns the same
  rows, so it passed even with the early branch removed.

### Verification
- 194 unit tests, 56 of them new: the write service (provenance stamping, category and label
  rejection, dedupe, lock-only-when-keyed, replay, unknown-outcome), `resolveWritePermission`, the
  mint cap, and that the write tool is invisible to a read-only token
- `scripts/verify-mcp-endpoint.ts` 44/44 over real HTTP with the SDK client: refusal while the
  lease is off with nothing written, a create once it is live, a replay creating nothing, the
  provenance columns, a cross-user category refused, and the tool absent for a read-only token
- `scripts/verify-mcp-token-auth.ts` covers the lease in both directions against real rows

## 2026-08-25 - Accept X-Api-Key

Follows #123. The remote endpoint worked from Claude Code but could not be connected from Claude
Desktop by either available route, and both failures had the same cause.

Claude Desktop's connector dialog rejects the header outright: "OAuth already sets the
Authorization header. Choose a different name." And `mcp-remote`, the local bridge that exists
precisely for clients without request-header support, reacts to a 401 on `Authorization` by
abandoning the static credential and starting an OAuth flow:

```
StreamableHTTPClientTransport.send -> auth() -> authInternal -> registerClient
HTTP 405: Invalid OAuth error response ... Raw body: Method Not Allowed
```

It attempts dynamic client registration against a path this app does not serve, gets Next's
plain-text 405, and cannot parse it as an OAuth error. `--transport http-only` fails at the same
point, so this is not the SSE fallback.

Both tools read `Authorization` as "this server speaks OAuth". The endpoint now also accepts
`X-Api-Key: <token>`, carrying the raw token with no scheme. Authenticating on the first request
means the 401 that starts either cascade is never emitted. `Authorization` still works and wins
when both are present, so a client that sets it deliberately is never silently overridden.

A third, unrelated benefit: `mcp-remote` splits `--header` arguments on whitespace and warns
`ignoring invalid header argument` for `Authorization: Bearer <token>`, then proceeds
unauthenticated. `x-api-key:<token>` has no space.

### Verification
Tested against a real `mcp-remote` 0.2.1 on Windows, which is the thing that was broken:

```
Using custom headers: x-api-key
Connected to remote server using StreamableHTTPClientTransport
Proxy established successfully between local STDIO and remote StreamableHTTPClientTransport
```

`verify-mcp-token-auth.ts` covers the new header (raw token accepted, a `Bearer ` prefix rejected,
empty treated as missing, unknown rejected, and `Authorization` winning when both are sent).
`verify-mcp-endpoint.ts` covers it over real HTTP.

## 2026-08-25 - Remote MCP Access

Closes #123. The MCP server only worked on one laptop: it spoke stdio, so a client had to spawn
it as a local process, and it read whatever `DATABASE_URL` pointed at.

### The decision
The issue's option **B** was chosen (a static bearer token) over an in-app chat (A) or a full
OAuth 2.1 provider (C).

Where it works, which is the check the issue asked for: Claude Desktop and Claude Code always,
since both let you set request headers directly. **claude.ai in the browser and the mobile apps
work too, but only where request-header authentication is enabled.** Anthropic documents it for
custom connectors, `authorization` is on the accepted header-name allowlist, and the value is
sent verbatim (so the stored value must include the `Bearer ` prefix). It is in beta and rolled
out on request, so an account without it is limited to the two desktop clients, or needs OAuth.

Older sources say flatly that the connector UI accepts OAuth fields only. That was true and is
no longer.

The trade was made deliberately: NextAuth v4 is an OAuth *client*, not a server, so the SDK's
auth handlers have nothing to plug into, and standing up an authorization server (clients,
authorization codes, PKCE, refresh, revocation, DCR) is hard to justify while this is
single-user. If it stops being single-user, C is the right answer.

### Transport
The 12 tools now live in `src/lib/mcp/server.ts` and are served over two transports from one
definition: `mcp-server/` is a thin stdio entry point, and `POST|GET|DELETE /api/mcp` serves the
same server over Streamable HTTP. A second copy of the registrations would have drifted the
moment a tool changed on either side.

The HTTP transport runs **stateless**. A route handler has no process to pin a session to, and a
server instance kept across requests would hand one caller's transport to the next, so each
request builds its own.

`mcp-server/` now links `@modelcontextprotocol/sdk` and `zod` from the root `node_modules`, the
way it already linked `@prisma/client`. This is what makes the shared file safe: a module under
`src/lib/` resolves its imports from the root regardless of which entry point loaded it, so a
separately installed SDK would have put two different `McpServer` classes in one process.

### Auth
Only the SHA-256 of a token is stored. Not bcrypt: the secret is 256 bits of CSPRNG output, not a
guessable password, and every request has to look the row up *by* the digest, which a salted hash
cannot do without reading and comparing every row.

Tokens carry subject-area scopes (`budget:read`, `transactions:read`, `labels:read`, `bills:read`,
`receipts:read`), an optional expiry (90 days by default; "never" is available but never the
default), and revocation. Out-of-scope tools are **removed** from the server rather than rejected
at call time, so a scoped token never advertises capabilities it cannot use. Revocation marks
`revoked_at` instead of deleting, so the row still answers "what was this allowed to do, and when
was it last used" after you suspect it leaked. Every *authentication* failure renders as the same
bare 401: distinguishing "revoked" from "no such token" would confirm to an unauthenticated
caller that the token it presented is real.

Managed from **Profile > MCP Access**. The plaintext is shown once and never stored.

### A bug the verification script caught
The rate limiter is a fixed window applied in one atomic `UPDATE`, so concurrent requests
serialise on the row lock instead of all reading the same pre-write count. The first version
bound `Date` objects into `$queryRaw` and enforced nothing: Prisma maps `DateTime` to `timestamp
without time zone` holding UTC, but a bound `Date` is sent as `timestamptz` and compared through
the session timezone. Under Asia/Manila every window looked 8 hours stale, so the limiter reset
on each request. Reads have the mirror-image problem, which would have made `Retry-After` wrong
by the same 8 hours. Every instant is now computed and returned inside SQL.

This is the only ceiling on how hard a leaked token can be pulled: every tool is a database read
and nothing else bounds request volume.

### Review follow-ups
- `GET /api/mcp` returns 405 rather than serving the standalone SSE stream. The SDK client opens
  one as soon as `initialized` is acknowledged; in stateless mode that built a `ReadableStream`
  and a keep-alive timer on a per-request transport nothing ever writes to, and nothing closed
  either. Measured before the fix: the request was still open when the probe aborted it at 6s.
- The rate limit is charged before the revoked/expired branches. A revoked token was exempt from
  the only ceiling in the system, which is backwards: revocation is the response to a leak.
- Revoking an already-revoked token succeeds instead of 404ing. Two tabs listing the same token
  is ordinary, and "Failed to revoke" for a credential that *is* revoked is the worst possible
  moment to tell the user the opposite of the truth.
- The scope labels describe what the tools return. `receipts:read` and `bills:read` both carry
  the parent transaction's description and amount, so a token narrowed to either still exposes
  individual transactions; the old copy implied otherwise.
- A failed token fetch no longer renders as "No tokens yet" with a retry-free empty state.
- `rate_window_start`'s UTC invariant is documented on the model and asserted in the verification
  script. The migration's `DEFAULT CURRENT_TIMESTAMP` does resolve to the session zone (measured:
  8h skew when it fires), but Prisma supplies the value on every real insert, and hand-editing
  the default makes `prisma migrate diff` report permanent drift, so the guard is the invariant,
  not the DDL.

### Verification
- `src/lib/mcp/server.test.ts`, `src/lib/mcp/scopes.test.ts`: scope filtering, read-only
  annotations, and a guard that every registered tool has a scope entry
- `scripts/verify-mcp-token-auth.ts`: needs real Postgres for expiry, revocation, the rate limit,
  and a 40-way concurrent burst that admits exactly the remaining allowance
- `scripts/verify-mcp-endpoint.ts`: drives the real route with the SDK's own HTTP client

## 2026-08-25 - Batch Replay Race

Closes #121. The replay pre-check on `POST /api/transactions/batch` was an unlocked read, so a
concurrent attempt holding the advisory lock but not yet committed was invisible to it. The
retry then fell through to a 400 gate, and the client reads a 4xx as proof nothing was written
(`definitelyNotCommitted` in `use-multi-scan.ts`): it drops the idempotency pin and unfreezes
the rows, so a corrected resubmit creates the batch a second time.

The window is real. A batch is bounded at 60s by `BATCH_TX_OPTIONS`, and the retry path exists
precisely because a response can be lost while the server is still working.

Predates the #119/#120 work: on `main` before it, the pre-check was already unlocked and label
ownership validation already sat between it and the lock. The reachable trigger is a label
deleted while a slow batch is in flight, which needs no deployment skew. The sixth review round
of the 2026-08-20 receipt scan work fixed the *sequential* version of this by moving the
existence check ahead of the label query; that fix is correct and still holds, it just cannot
cover a concurrent attempt, because the check it moved is unlocked.

### Approach
The rejection path re-checks under the lock, rather than acquiring the lock before all
validation. `rejectUnlessAlreadySaved` takes the key's advisory lock, which blocks until any
in-flight attempt finishes, turning "no rows yet" into a decision rather than a guess. Only a
request about to be rejected pays for it; the successful path keeps the fast unlocked read, and
the lock is not held across label validation or `getScheduleContext`.

If the lock cannot be obtained in time it returns **500, not the original 4xx**. A 500 reads as
*unknown* to the client, which keeps the rows pinned — the safe direction when the server
genuinely cannot tell whether the batch exists.

Applied to both 4xx exits that can follow the pre-check: label ownership, and the `ZodError`
branch for payload validation. Scoped to `POST`; the `DELETE` handler has no idempotency key
and is unchanged.

### Verification
`scripts/verify-batch-idempotency.ts` gained a genuinely concurrent case, because the existing
"replay survives a label deleted since" check is sequential and passes against the broken code:
A commits before B starts. The new case holds A open — lock taken, rows written, not committed
— fires B, then commits A. Run against a real dev server, 24 checks pass, and reverting the
guard fails it with `got 400, want 200`.

### Review follow-up (#122): the race check was sleep-based
The first version of the concurrent case used two `setTimeout`s, which made it unreliable in
both directions:
- The delay before starting B did not guarantee A held the lock and had written. If B got there first it would take the lock, see nothing, and 400 — **failing a correct implementation**
- The delay before releasing A did not prove B had reached the rejection path. If B started late, A committed first and B's *unlocked* pre-check returned 200 — **passing even with the fix reverted**, which is exactly what the check exists to catch

The second is the serious one: `AGENTS.md` requires that reverting a fix makes its test fail,
and this could silently not. It only worked when first run because the route was warm from
twenty earlier checks. The 2026-08-20 entry already records this lesson from the scan-quota
harness: "a verification script that cries wolf under a supported configuration stops being
trusted."

Both sleeps are gone. A signals once it actually holds the lock and has written, and B is
released only once `pg_locks` shows a session genuinely blocked on an advisory lock (or B has
already answered without reaching one). Confirmed deterministic: two consecutive runs pass with
the fix and two fail without it, at `got 400, want 200`.

### Files
- `src/app/api/transactions/batch/route.ts` -- `rejectUnlessAlreadySaved` on both 4xx exits
- `scripts/verify-batch-idempotency.ts` -- concurrent in-flight replay case, synchronised on real lock state

## 2026-08-24 - Receipt Breakdown Write Validation

Closes #119. `transactions.receipt_breakdown` was persisted with no validation at all: the only
schema covering it was `receiptBreakdown: z.any().optional()` on `batchTransactionSchema`, and
`POST /api/transactions/batch` stored whatever the client sent. The blob is assembled
client-side and posted back, so nothing between Gemini and the database checked its shape.

Not for lack of schemas: `receiptBreakdownLineItemSchema` and `receiptBreakdownItemSchema`
validate the Gemini *scan response* thoroughly, but that is a different structure. The thing
actually stored, `ReceiptBreakdownMeta`, had none.

### Why it mattered
- **The renderer had no guard.** `receipt-breakdown.tsx` reads `breakdown.items.length` with no check, so a stored blob missing `items` was a render-time `TypeError`, not a degraded display. The call site reached it through `as unknown as ReceiptBreakdownMeta` -- a double cast asserting a shape nothing verified, the pattern the 2026-08-20 entry already records as having shipped bugs
- **Nothing bounded the size.** `MAX_BATCH_TRANSACTIONS` caps a request at 200 *rows*, but each row's blob was unbounded, so request size effectively was too
- **It pushed the burden onto readers.** `getReceiptItems` (#114) had to parse defensively precisely because the column carried no guarantee

### Changes
- **`receiptBreakdownMetaSchema`** replaces `z.any()`. Bounds mirror what the client actually produces (`use-multi-scan.ts`): a positive `total`, and 1-50 items reusing `receiptBreakdownLineItemSchema`. `.strict()` keeps unknown keys out, so arbitrary payload cannot ride along inside the JSON column
- **`toReceiptBreakdownMeta`** narrows a value read from the column, replacing the double cast in `transaction-form.tsx`. Tightening the write path does not make *existing* rows safe, so anything already stored still has to be narrowed rather than asserted. Deliberately duplicated rather than shared with `parseReceiptBreakdown` in `budget-queries.ts`, which imports Prisma as a value and must not reach a client bundle

### Deliberately not included
Rejecting non-positive item amounts on the **read** path, raised in review on #115 and declined
there: receipts legitimately carry `0.00` lines (free or promotional items) and negative lines
(discounts, coupons, returns), so dropping them on read would turn unusual-but-real data into
silently missing data. The write schema does require positive amounts, matching what the scan
path already enforces, so representing discounts would be a deliberate future decision on both
sides rather than an accident on one.

### Verification
All 16 existing rows were checked against both halves: the new write schema accepts 16 and
rejects 0, and the renderer narrowing keeps 16 and drops 0. So no stored data regresses.

### Tests
Thirty-eight more (117 total), in two new files. `validations.test.ts` covers the shape the
scan flow produces plus ten malformed blobs that were previously storable, the item-count and
name-length bounds, and unknown-key rejection. `receipt-breakdown.test.ts` covers narrowing
nine unusable shapes to `null`, keeping the valid entries of a partly malformed blob, and the
total fallback. Both were confirmed to fail with their fix reverted.

### Review follow-up (#120)
- **Tightening the payload schema put it ahead of the replay lookup, which could duplicate committed transactions.** `POST /api/transactions/batch` ran `batchSchema.parse(body)` before checking whether the batch already existed. A batch accepted under the old permissive schema, whose response was then lost, would have its exact retry rejected with 400 by the new schema. The client reads a 4xx as proof nothing was written (`definitelyNotCommitted` in `use-multi-scan.ts`), drops the idempotency pin and unfreezes the rows, so a corrected resubmit creates the batch a second time.

  This is the same failure the sixth review round on the 2026-08-20 receipt scan work already fixed once, when it moved the existence check ahead of the *label ownership* query for exactly this reason. The tightened schema reintroduced it one layer up, outside that protection. The replay lookup now runs before `batchSchema.parse`; a key that is absent or malformed cannot match an existing batch, so it falls through to normal validation, and the authoritative dedupe under the advisory lock is unchanged.

  Not reachable with the current client, which only ever builds a conforming blob, and all 16 stored rows pass the new schema. Fixed anyway because `AGENTS.md` documents that a 4xx means nothing was written, and the route can only keep that promise if it never rejects a batch that exists — today that held by luck, and the next schema change need not.

  `scripts/verify-batch-idempotency.ts` gained the case, driven against the real HTTP route: a replay whose payload the current schema rejects still returns 200, while the same payload on a *first* attempt is still rejected with 400. Reverting the ordering fails it with `got 400, want 200`.

### Files
- `src/lib/validations.ts` -- `receiptBreakdownMetaSchema`, wired into `batchTransactionSchema`
- `src/app/api/transactions/batch/route.ts` -- replay lookup moved ahead of payload validation
- `scripts/verify-batch-idempotency.ts` -- stale-payload replay case
- `src/components/transactions/receipt-breakdown.tsx` -- `toReceiptBreakdownMeta`
- `src/components/transactions/transaction-form.tsx` -- narrows instead of casting
- `src/lib/validations.test.ts`, `src/components/transactions/receipt-breakdown.test.ts` -- new

## 2026-08-24 - MCP Structured Output

Closes #116. All 12 tools now declare an `outputSchema` and return `structuredContent`
alongside the existing text, so clients get a declared shape and real structured data instead
of a JSON string to parse. Deliberately last: it touches every tool, so it waited for the tool
set to stop growing (#110, #112 and #114 each added one).

### Two findings that shaped it
- **The SDK does not validate `structuredContent` against `outputSchema`.** Verified against the installed 1.30.0: a tool declaring `{ total: z.number() }` and returning `{ total: "not a number" }` is passed straight through with no error. A schema that drifts from what the tool returns will not fail loudly, it will quietly misinform every client that trusts it
- **`content` is not auto-filled from `structuredContent`.** Returning only the structured half would leave clients that do not support it with nothing, so every tool returns both

### Drift is a build failure, not a silent lie
`mcp-server/src/output-schemas.ts` pins each schema to the type the query layer already
returns:

```ts
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : never) : never;
assertExact<z.infer<typeof categorySpending>, CategorySpending>(true);
```

Confirmed to catch all three directions of drift: a schema dropping a field, a schema retyping
a field, and `budget-query-types.ts` gaining a field the schema lacks. Since #102 made this
package type-checked in CI, each is a failed build. This deliberately avoids rewriting the
app's shared types as zod, which would have pulled `/api/assessment/*` into an MCP-only change.

### Behaviour change: array tools gained a wrapper key
`structuredContent` must be an object, but five tools returned a bare JSON array. They now
return a named key, applied to **both** halves so each tool has one shape rather than two
descriptions of the same data:

| Tool | Key |
|---|---|
| `get_spending_by_category` | `categories` |
| `get_top_expenses` | `expenses` |
| `get_monthly_summary` | `months` |
| `get_category_list` | `categories` |
| `get_label_list` | `labels` |

The eight object-returning tools are unchanged.

### Note
`structuredContent` needs an index signature and interfaces do not get one implicitly, so the
payload is widened through `Object.fromEntries(Object.entries(value))` rather than an `as`
cast, which would assert a shape instead of producing one.

### Verification
All 12 tools answered against the live database with `content` and `structuredContent`
serialising identically, 12 of 12, no mismatches.

### Files
- `mcp-server/src/output-schemas.ts` -- new; 12 schemas with drift assertions
- `mcp-server/src/index.ts` -- schema declarations, dual-payload returns
- `AGENTS.md` -- records why the assertions exist

## 2026-08-24 - MCP Receipt Line Items

Closes #114. Last of the three data gaps from the MCP audit. 11 tools become 12.

Receipt scanning stores Gemini's per-item detail on `transactions.receipt_breakdown`, and
`receipt_group_id` ties together the transactions of one multi-category receipt. Neither was
visible to MCP, so the finest-grained spending data in the app could not be queried at all.
Live on this account: 116 line items across 16 transactions and 7 receipt groups.

### New tool
**`get_receipt_items`** returns line items flattened across transactions, each carrying its
transaction, category, date, and `receiptGroupId`. Filterable by month, by item name
(case-insensitive), or by `receiptGroupId` to pull one whole receipt.

Flat rather than nested by receipt: the common questions aggregate across receipts ("how much
on coffee this month?"), which is far easier over a list than a tree. Returning the group id on
each item still lets a caller drill into a single receipt.

### The blob is validated, not cast
`receipt_breakdown` is `Json?`, so it arrives as `unknown`. The 2026-08-20 entry records this
exact class of bug shipping before: "Every field was cast with `as` and none was checked, so a
200 missing `amount` or `categoryId` produced a `success` row holding `undefined`." Entries are
type-checked individually, so a malformed or partially written blob is skipped rather than
producing items with missing fields, and the valid entries of a partly broken blob survive.

`breakdownTotal` is reported as stored. The app's `ReceiptBreakdown` component displays the
stored total rather than recomputing from items, so the two can legitimately disagree and
neither is silently substituted for the other. It falls back to summing the items only when the
stored total is absent or unusable.

### Verification
All 116 live items were cross-checked against the raw JSON: the tool reports exactly 116, and
every one appears verbatim in the stored blob. Group filtering was confirmed against a real
receipt spanning two transactions.

### Tests
Nine more (79 total), covering the flattening, four shapes of malformed blob, partial
corruption, the total fallback, a stored total disagreeing with the item sum, case-insensitive
search, `limit` capping only the returned rows while counts cover every match, timezone-resolved
months, and group filtering.

### Review follow-up (#115)
- **The JSON null filter used a plain `null`, which Prisma's typed API does not accept.** `NOT: { receiptBreakdown: { equals: null } }` fails to compile when written against the typed client (`Type 'null' is not assignable to 'InputJsonValue | JsonNullValueFilter | ...'`), and the `Record<string, unknown>` shape these where-clauses are built as hid it. Now uses `Prisma.DbNull`.

  The review reported this as a P1 that stopped the tool executing. That part is not true and was checked before changing anything: plain `null`, `Prisma.DbNull`, and `Prisma.AnyNull` all return the same 16 rows on 6.19.2, which matches the tool having returned all 116 items when the feature was verified. The real issue is narrower and still worth fixing: the query relied on behaviour Prisma's own types declare unsupported, with nothing to catch it changing under a version bump. Every other where-clause in the module was checked and type-checks clean, so this was the only one using the escape hatch.

  `budget-queries.ts` now imports the `Prisma` namespace as a value rather than only types, which is a small departure from its dependency-injected design, taken deliberately for the sentinels. A test pins the sentinel, confirmed to fail if it regresses to `null`, and live output is unchanged at 116 items.

- **Row limits fall back instead of silently truncating or reversing.** `slice(0, -1)` quietly drops the last row, `slice(0, NaN)` returns nothing, and Prisma reads a negative `take` as "from the end", reversing the window. All three look like real answers. `safeLimit` sends anything that is not a positive safe integer to the caller's default, applied at all four sites that take a limit (`getTopExpenses`, `searchTransactions`, `getBillHistory`, `getReceiptItems`) rather than only the one raised, since fixing one of several identical call sites is how the `timezoneOffset` drift in #112 happened.

  Not reachable today: the MCP boundary already validates every limit with `.int().min(1).max(N)` and returns `-32602`, and nothing else calls these functions. The guard is a second line, deliberately clamping rather than throwing, so the library never invents data while telling the caller they were wrong stays the boundary's job. The suggested fix would have accepted `limit: 0`, which `slice(0, 0)` turns into an empty result for a parameter documented as a maximum.

### Files
- `src/lib/budget-queries.ts` -- `getReceiptItems`, `parseReceiptBreakdown`
- `src/lib/budget-query-types.ts` -- receipt item types
- `src/lib/budget-queries.test.ts` -- receipt coverage
- `mcp-server/src/index.ts` -- tool registration
- `README.md`, `AGENTS.md` -- tool table and counts

## 2026-08-24 - MCP Bill Payment History

Closes #112. Second feature item from the MCP audit. 10 tools become 11.

`ScheduledTransactionLog` records what actually happened to every bill occurrence -- `PAID`,
`SKIPPED`, or `SNOOZED`, with the `dueDate` it was for and the `actionDate` it was acted on --
and none of the tools could see it. `get_upcoming_bills` only reports what is due next, so the
whole payment-behaviour question ("how often do I pay rent late?", "which bills do I keep
skipping?") was unanswerable.

### New tool
**`get_bill_history`** returns both the individual occurrences and a per-bill summary, so one
call answers "what happened" and "what is the pattern". Per occurrence: description, category,
due date, status, action date, `daysLate`, whether a transaction was created, and any
`snoozeUntil`. Per bill: occurrence count, the split by status, paid-on-time versus paid-late,
and average and worst lateness. Called without a `billId` it covers every bill, so it doubles
as bill-ID discovery and no separate list tool is needed.

### Lateness is measured in local calendar days, and it matters here
`dueDate` is stored at midnight UTC while `actionDate` is a real timestamp, so subtracting them
directly gives fractional days and mis-rounds for anyone off UTC. Both sides are truncated to
the user's local day first.

This is not theoretical on this account. Two of the six real occurrences change answer:

```
BRV   actionUTC=2026-03-09T22:09Z = 2026-03-10 06:09 Manila -> 5 days late, not 4
PLDT  actionUTC=2026-03-19T21:36Z = 2026-03-20 05:36 Manila -> 0, on time, not 1 day early
```

Bills get paid late at night Manila time, which lands on the next UTC day. A first hand-check
of this data using UTC dates produced both of those wrong, which is exactly the failure the
truncation prevents.

Two further decisions:
- **Negative `daysLate` is kept, not clamped.** "Usually two days early" is a real answer
- **`SKIPPED` and `SNOOZED` carry no lateness and are excluded from the averages.** Neither has
  a payment date to be late relative to, so folding them in would make the averages meaningless.
  They still count toward the occurrence total and their own status tallies

### Tests
Ten more (60 total): the late-night Manila case and the same payment for a UTC user (which must
differ), same-local-day reporting 0 rather than negative, early payments keeping their sign,
skipped/snoozed having null lateness, averages excluding them, null rather than `NaN` when
nothing was paid, no bills returning empty, worst-first sort ordering with unmeasurable bills
last, and `limit` capping occurrences while summaries still cover the window.

### Review follow-ups (#113)
All three were confirmed against the code and by running them, not taken on trust.
- **The due date was being shifted into the user's timezone, breaking every user west of UTC.** `dueDate` is date-only: stored at midnight UTC, meaning "the 5th", not an instant. Converting it the same way as `actionDate` moved it to the 4th for a UTC-5 user, so a payment made on the due date reported as one day late, and that error propagated into `paidOnTime`/`paidLate`, the averages, and the summary ordering. Only real instants get the timezone conversion now; the due date is read as its stored calendar day. A UTC+8 account cannot see this bug, which is why testing against production data missed it
- **One scheduled occurrence could be counted several times.** Snoozing deliberately does not settle an occurrence (`bills/[id]/action/route.ts` is the one branch of four that skips `alreadySettled`), so the same bill and due date accumulates a SNOOZED row per snooze plus a final PAID or SKIPPED. Counting per row reported a snoozed-twice-then-paid occurrence as three occurrences with three outcomes. Rows are now collapsed per `(billId, dueDate)`: `status` is the settled outcome, `snoozeCount` records how many times it was snoozed, and the status counts sum to `occurrences`. New `totalSnoozes` keeps the raw snooze volume, which legitimately can exceed the occurrence count. The `status` filter matches the settled outcome, so a snoozed-then-paid occurrence counts as PAID
- **The lookback window overflowed on month-end days.** `Date.UTC(y, m - 6, 31)` for a 31st in a shorter target month rolls forward: six months before Aug 31 became Mar 3, silently trimming three days off the front. Clamped to the target month's last day

Seven more tests, each confirmed to fail with its fix reverted.

### Review follow-ups, second round (#113)
- **Occurrences reported the bill's nominal amount, not what was paid.** `ScheduledTransaction.amount` is the bill's *current* configuration: Pay & Edit can change the amount at pay time, and editing a bill rewrites the apparent cost of all its history. `/api/bills/[id]/history` already resolves this by reading the linked transaction and exposing `paidAmount`, so the MCP tool was contradicting the app's own bill history screen. It now reads the same source and exposes the same field, keeping `amount` as the nominal value. **This was wrong on real data, not hypothetically**: of six production occurrences, two differ — Mirea Rent nominal 22000 against 22010 paid, and Meralco nominal 5500 against 6513 paid
- **The history window had no upper bound.** `/api/bills/upcoming` surfaces bills due up to a week ahead and offers pay and skip on them, which writes a log with a future `dueDate`. With only `gte`, those landed inside a window the response advertises as ending today, and counted into the summaries and averages. Bounded at `today`. Nothing is lost: the window trails, so that due date is picked up once it arrives

Three more tests (70 total), again each confirmed to fail with its fix reverted.

### Files
- `src/lib/budget-queries.ts` -- `getBillHistory`, local-day helpers
- `src/lib/budget-query-types.ts` -- bill history types
- `src/lib/budget-queries.test.ts` -- lateness coverage
- `mcp-server/src/index.ts` -- tool registration
- `README.md`, `AGENTS.md` -- tool table and counts

## 2026-08-24 - MCP Label Support

Closes #110. Labels are a first-class feature of the app and were completely invisible to the
MCP server: `Label`, `LabelSchedule`, `TransactionLabel`, and `BillLabel` all existed, the
analytics page already rendered a LabelBreakdown chart, and none of the 8 tools could see any
of it. "How much did I spend on Work Budget last month?" was unanswerable. Largest remaining
gap in MCP coverage; 8 tools become 10.

### New tools
- **`get_label_breakdown`** — spending (or income) grouped by label for a month, with an `"unlabeled"` entry for untagged transactions
- **`get_label_list`** — labels with transaction counts, `applicableTo`, and any auto-apply schedules. The counterpart to `get_category_list`: without it there was no way to discover label IDs

### `search_transactions` gained labels
- A `labelIds` filter (matches a transaction carrying *any* of the given labels)
- Each returned transaction now carries its labels. The result shape previously had no label information at all
- An empty `labelIds: []` is ignored rather than matching nothing, so "no filter chosen" does not silently return zero rows

### Matching the analytics page, deliberately
`getLabelBreakdown` mirrors `/api/analytics` rather than defining its own arithmetic, so the
same question gets the same answer in both places:
- **A transaction's amount splits evenly across its labels.** A 1000 expense tagged with two labels contributes 500 to each, so label amounts sum to the period total instead of double counting it
- **`transactionCount` counts a transaction once per label**, so the counts deliberately do *not* sum to the transaction total. Documented on the type, since the two fields behaving differently is surprising otherwise
- Percentages are against the period total including unlabeled
- `"unlabeled"` is appended only when something is actually untagged

Verified against production data: across 2026-02, 2026-03, and 2026-04 the label amounts sum
to the period total exactly, and the even-split path is genuinely exercised — 3 real
transactions carry more than one label.

### Tests
Eleven more in `src/lib/budget-queries.test.ts` covering the even split, the per-label count,
the unlabeled bucket, percentages against the full total, sort order, an empty month (no
divide-by-zero), the EXPENSE default, timezone resolution, `BOTH` labels matching either type
filter, and the empty-`labelIds` case.

### Files
- `src/lib/budget-queries.ts` -- `getLabelBreakdown`, `getLabelList`, label filter and output on search
- `src/lib/budget-query-types.ts` -- label types
- `src/lib/budget-queries.test.ts` -- label coverage
- `mcp-server/src/index.ts` -- two tool registrations, `labelIds` on search
- `README.md`, `AGENTS.md` -- tool table and counts

## 2026-08-24 - MCP Tools Declared Read-Only

Closes #108. All 8 tools moved from the deprecated `server.tool()` to `registerTool`.

### Why it is worth more than a deprecation fix
- **Every tool now declares `annotations: { readOnlyHint: true }`.** All 8 are read-only by design (the server has no write path at all), but nothing told the client that. A client that knows a tool is read-only can auto-approve it instead of prompting, which is the difference between asking "what did I spend on food?" and answering a permission prompt per question
- Each tool gained a human-readable `title` for display, separate from its machine name

### Unchanged on purpose
Tool names, input schemas, and returned content are identical. This is a registration-surface
change, not a behaviour change.

### Not done here
`registerTool` also supports `outputSchema`/`structuredContent`, which would replace
`JSON.stringify(result, null, 2)` in a text block with real structured output. That duplicates
the return types from `budget-query-types.ts` as zod schemas and changes what every client
receives, so it belongs in its own change.

### Note
This was blocked until #102. With the package untypecheckable, rewriting all 8 registrations
was unverifiable, and the `TS2589` repro in that issue hit `registerTool` too under zod 4. It
type-checks in ~2.2s now that zod is pinned to the app's 3.x line, which was the specific risk
worth confirming.

### Verification
- `cd mcp-server && pnpm type-check` clean in ~2.2s, no `TS2589`, no heap growth
- Over the wire: all 8 tools list with `readOnlyHint=true`, a title, and byte-identical names and input schemas
- Data still correct against the live database, and validation still rejects `month: "2026-13"` and `limit: 999`

### Files
- `mcp-server/src/index.ts` -- 8 registrations migrated
- `AGENTS.md` -- records the read-only declaration

## 2026-08-24 - MCP Audit Cleanup

Closes #106. Correctness papercuts, dead config, and stale docs left over from the MCP audit.
No user-facing behaviour changes beyond rejecting input that previously produced a silently
wrong answer.

### Correctness
- **`month: "2026-13"` is rejected instead of silently answering for January 2027.** All six month arguments validated with `/^\d{4}-\d{2}$/`, which accepts `00` and `13`-`99`; `parseMonth` then rolled over (`2026-00` became December 2025) and the tool returned `[]`. An LLM caller reads `[]` as "you spent nothing", not "that month does not exist". Tightened to `/^\d{4}-(0[1-9]|1[0-2])$/`. Verified `2026-01` and `2026-12` still pass while `2026-00`, `2026-13`, `2026-1` and `abcd-12` are refused with `-32602`
- `searchTransactions` no longer joins `bill`. `include: { category: true, bill: true }` pulled the relation on every search and every paginated page, and nothing in the mapped result read it
- The MCP server disconnects Prisma on `SIGINT`/`SIGTERM` rather than leaving the pool to process teardown
- The MCP server advertises `instructions`, so clients have a signal about when to reach for it beyond the individual tool descriptions. It states that months resolve in the user's timezone and that every tool is read-only

### Dead config
- **`pnpm.onlyBuiltDependencies` moved from `package.json` to `.npmrc`.** pnpm 10.32 stopped reading the `pnpm` field, so the 16-package build allowlist applied to nothing and every pnpm command printed a warning about it. Checked before assuming breakage and nothing was broken: `sharp` ran, the Prisma query engine binary was present, and `bcrypt` was in the list without being a dependency at all (the app uses `bcryptjs`, pure JS). It was dead config plus noise, not a broken build
- **It deliberately did not move to `pnpm-workspace.yaml`,** the other supported home. Adding that file makes pnpm treat the repo as a workspace root, and `cd mcp-server && pnpm install` then walks up and installs the *root* instead of the MCP package -- which would silently defeat the CI type-check guard added in #102. Confirmed by testing: with the workspace file present the MCP install printed the root's `postinstall`/`prepare`, and scoping it with `packages: ["."]` did not help. The `.npmrc` route keeps the MCP install standalone
- `bcrypt` dropped from the list, since it is not installed

Verified with a real clean install (`rm -rf node_modules && pnpm install --frozen-lockfile`),
not just by the warning disappearing: allowlisted packages now run their build scripts, and
the only remaining `Ignored build scripts` entries are `protobufjs` and `unrs-resolver`, which
are not on the allowlist and are correctly denied. Deny-by-default is the intended posture.

### Docs
- `AGENTS.md` model list corrected. It named a `Bill` model that does not exist; recurring bills are `ScheduledTransaction` (`@@map("scheduled_transactions")`). Added the missing `ScheduledTransactionLog`, `BillEmailLog`, `BillLabel`, `AiAssessment`, and `AiUsageLog`. Same schema-vs-docs drift #102 was about

### Still open
- The 8 `server.tool()` calls remain on the deprecated API; migrating to `registerTool` (with `annotations.readOnlyHint`, which lets clients auto-approve read-only calls) is its own change
- Tools return bare numbers with no currency, though `users.currency` exists
- No MCP coverage for labels, bill payment history, or receipt line items

### Files
- `mcp-server/src/index.ts` -- month validation, `instructions`, shutdown handling
- `src/lib/budget-queries.ts` -- dropped the unread `bill` join
- `.npmrc`, `package.json` -- build allowlist rehomed
- `AGENTS.md` -- model list

## 2026-08-24 - Timezone-Aware Budget Queries

Closes #104. `src/lib/budget-queries.ts` resolved every month boundary in UTC while the rest
of the app resolved them in the user's stored timezone, so the same transaction landed in
different months depending on which surface you looked at.

Confirmed against production data for a UTC+8 account (`timezone_offset: -480`): of 288
transactions, `Apple Subscription` at `2026-02-28T23:45Z` is `2026-03-01T07:45` in Manila.
The dashboard filed it under March; `budget-queries.ts` filed it under February.

### Correctness
- **`parseMonth` and `currentMonth` take a `tzOffset`** and use the same formula as `/api/dashboard` and `analytics-period.ts` (`Date.UTC(...) + tzOffset * 60000`), so there is one convention in the codebase instead of two. The offset threads through `getSpendingByCategory`, `getTopExpenses`, `getBudgetOverview`, `getSpendingTrends`, and `searchTransactions` (which had its own inline UTC range)
- **`getMonthlySummary` buckets by the user's local month**, and derives "now" from their local day rather than the container clock. Previously both the window edges and the per-month bucketing were UTC, so a boundary transaction was attributed to the wrong bar of the trend chart
- **The AI daily tip was internally inconsistent.** `/api/assessment/daily-tip` already computed `monthStr` in local time and already passed `timezoneOffset` to `getUpcomingBills`, then handed that same local month to `getBudgetOverview` and `getSpendingByCategory`, which re-resolved it as UTC. The tip could quote figures that did not match the dashboard the user was reading. Both calls now pass the offset
- `/api/assessment/generate` needed no change: it only calls `getUpcomingBills`, which was already timezone-aware

### MCP server
- Passes the user's offset to all seven date-scoped tools. `get_upcoming_bills` in particular was computing overdue against the container clock, even though `getUpcomingBills` had accepted a `timezoneOffset` since `8465df7` -- the MCP call site was never updated, which is the drift #102 added type-checking to catch
- **An unknown `BUDGET_USER_ID` now fails at startup** with a message naming the id and pointing at `pnpm db:studio`. It previously connected happily and every tool returned zeros and empty arrays, which reads as "you have no transactions" rather than "you are misconfigured". The startup lookup was needed for the timezone offset anyway

### Compatibility
`timezoneOffset` is optional and defaults to 0, so callers without user context keep the
previous UTC behaviour rather than breaking. The tradeoff is that a caller who forgets it
gets silently wrong months instead of a type error, so `AGENTS.md` now says to pass it
explicitly from anything holding a user.

### Tests
`src/lib/budget-queries.test.ts` is new; the module had no coverage at all despite taking
its `PrismaClient` by injection specifically so it can be driven without a database. Ten
tests over the boundary case, using a stub client that captures the `where` Prisma would
have been given. Checked by reverting the fix: 7 of the 10 fail against the old UTC-only
code. The 3 that still pass are the UTC-fallback tests, which are meant to hold in both
states since they guard the backward-compatible default.

### Verification
- End to end through the real MCP server against the live database: searching `2026-03` for a Manila user returns `Apple Subscription`, and `2026-02` returns nothing. Before the fix it was the reverse
- A bogus `BUDGET_USER_ID` exits 1 with the named error; a missing one keeps its existing message
- All 8 MCP tools still answer, and argument validation still rejects `month: "not-a-month"` and `limit: 999` with `-32602`
- `pnpm lint`, `pnpm type-check`, `pnpm test` (39 passing), and `cd mcp-server && pnpm type-check` all pass

### Known gap
`month: "2026-13"` still satisfies the tools' `/^\d{4}-\d{2}$/` and rolls forward to January
2027, returning an empty result rather than an error. Not addressed here.

### Files
- `src/lib/budget-queries.ts` -- timezone-aware month helpers, offset threaded through
- `src/lib/budget-query-types.ts` -- `timezoneOffset` on the month-scoped params
- `src/lib/budget-queries.test.ts` -- new
- `src/app/api/assessment/daily-tip/route.ts` -- passes the user's offset
- `mcp-server/src/index.ts` -- startup user lookup, offset on every date-scoped tool

## 2026-08-24 - MCP Server Dependency Declaration & Type Checking

Closes #102. `mcp-server/src/index.ts` was the only file in the repo with no static
verification of any kind, and it is the glue layer between the 8 MCP tools and
`src/lib/budget-queries.ts`.

### The gap
- **Undeclared dependencies.** `mcp-server/package.json` declared only `@modelcontextprotocol/sdk`, while `index.ts` also imports `zod` and `@prisma/client`. After installing, `mcp-server/node_modules` held only `@modelcontextprotocol`; both other imports resolved by walking up into the app root. That worked only because the server sits inside this repo with the app's dependencies installed, which is not a property of the package
- **zod split brain.** Because `zod` was undeclared, pnpm's `autoInstallPeers` pulled `zod@4.3.6` in to satisfy the SDK's peer range, and that is what TypeScript resolved. The runtime resolved `zod@3.25.76` from the app root. The file was type-checked against a different major version of zod than it ran on
- **Type-checking the package crashed.** `tsc -p mcp-server/tsconfig.json` died with `Ineffective mark-compacts near heap limit` after ~140s. Bisected to a single tool registration: one `server.tool()` (or `registerTool()`) call against SDK 1.27 + zod 4 emits `TS2589: Type instantiation is excessively deep and possibly infinite`, and eight of them exhaust the 4 GB default heap. Isolated repros confirmed SDK 1.27.1 + zod 4.3.6 fails while both SDK 1.27.1 + zod 3.25.76 and SDK 1.12.1 + zod 3.25.76 are clean, so declaring zod at 3.x fixes all three items at once
- Nothing else covered the directory either: root `tsconfig.json` excludes `mcp-server`, `vitest.config.mts` scopes `include` to `src/**`, and CI never entered it

This had already caused a silent regression. `mcp-server/src/index.ts` had one commit, from
the original March feature, while `src/lib/budget-queries.ts` had three since. One of them,
`8465df7 fix(assessment): timezone-aware upcoming bills in AI context`, added a
`timezoneOffset` param to `getUpcomingBills` for the assessment route. The MCP tool never
passed it, so overdue flags there still follow the container clock instead of the user's
local day. That bug is tracked separately; this change is about the reason nobody noticed.

### Changes
- `mcp-server/package.json` declares `zod` (`^3.24.0`, the app's line) and `@prisma/client`, adds `tsx` and `typescript` as devDependencies, and gains a `type-check` script
- **`@prisma/client` is declared as `link:../node_modules/@prisma/client`, not a version range.** Declaring it normally installs a physically separate, *ungenerated* copy into `mcp-server/node_modules`, and the type-check then fails with `Module '"@prisma/client"' has no exported member 'PrismaClient'`. Generating a second client would work but leaves two clients to keep in sync against one schema. The link is also the honest model: this package already imports `../../src/lib/budget-queries.js`, whose functions are typed against the app's generated client, so it was never independent of it
- `packageManager` pinned to `pnpm@10.32.1`, matching the root. Without it, corepack fell through to whatever pnpm is installed globally, which resolved a different dependency set and wrote `allowBuilds` placeholders the pinned pnpm does not use
- **New `mcp-server/.npmrc`.** npm config is read from the install cwd, and this package has its own lockfile and install step, so the root hardening never applied to it. Verified: `minimum-release-age` read as `undefined` in `mcp-server` against `10080` at the root, with no `~/.npmrc` in play. The MCP server was the one dependency tree in the repo installing with no supply-chain quarantine
- CI gained an install and a type-check step scoped to `mcp-server`, ordered after the root install because the root `postinstall` generates the Prisma client this package links to

### Docs
- README setup no longer tells you to run `npx prisma generate --schema=../prisma/schema.prisma` inside `mcp-server`. That step generated the second client this change exists to avoid; the link makes it unnecessary. Installing the app's dependencies first is now an explicit step, since the link depends on it
- The Claude Desktop config example points at `mcp-server/node_modules/.bin/tsx` rather than `npx tsx`, which runs the pinned version and avoids npm printing `Unknown project config` warnings about this package's `.npmrc` on every launch
- `AGENTS.md` records why `zod` is pinned and why `@prisma/client` is linked, so neither reads as an oddity worth "cleaning up", and adds a note to run the MCP type-check when changing `budget-queries.ts` or `budget-query-types.ts`

### Verification
- `cd mcp-server && pnpm type-check` passes in ~2s, against a 140s OOM crash before
- Confirmed it actually catches drift rather than merely passing: adding a required 4th parameter to `getTopExpenses` in `budget-queries.ts` produced `src/index.ts(68,26): error TS2554: Expected 4 arguments, but got 3`, then the change was reverted
- The two new CI steps were run locally as written, from `mcp-server/` (`rm -rf node_modules && pnpm install --frozen-lockfile --engine-strict && pnpm type-check`). Root `pnpm lint`, `pnpm type-check`, and `pnpm test` were run separately and pass
- The server still works end to end: driven over stdio with a real MCP client, all 8 tools returned live data, and argument validation still rejects `month: "not-a-month"` and `limit: 999` with `-32602`
- Regenerating the lockfile floated the SDK from 1.27.1 to 1.30.0. Type-check and the stdio smoke test were both re-run on it

### Files
- `mcp-server/package.json` -- declared dependencies, `packageManager`, `type-check` script
- `mcp-server/.npmrc` -- new; supply-chain hardening mirroring the root
- `mcp-server/pnpm-lock.yaml` -- regenerated under pnpm 10.32.1
- `.github/workflows/ci.yml` -- MCP install + type-check steps
- `README.md`, `AGENTS.md` -- setup and rationale

## 2026-08-20 - Test Infrastructure (Vitest + React Testing Library)

Added because the review rounds on the receipt scan work kept finding the same class of
defect: React lifecycle interactions that lint and `tsc` cannot see. Stale reads after an
`await`, state updates split across renders, and effect cleanup ordering. Four of those
shipped and were caught only by review.

### Setup
- **Vitest 4 + React Testing Library 16** on jsdom. `vitest.config.mts` (`.mts` so Vite loads it as ESM without adding `"type": "module"`), `vitest.setup.ts` for jest-dom matchers, RTL cleanup, and the `matchMedia`/`scrollTo` stubs jsdom does not implement
- `pnpm test` and `pnpm test:watch`; `pnpm test` added to the CI workflow after type-check
- Tests colocated as `src/**/*.test.ts(x)`. Nothing imports them, so they stay out of the Next.js bundle
- Dependency versions were chosen to clear the repo's 7-day `minimum-release-age` quarantine rather than bypassing it, so the newest release of three of them is intentionally not used
- `@testing-library/jest-dom` and `@testing-library/user-event` were dropped rather than downgraded. Neither was used: every matcher in the suite is a vitest built-in. jest-dom 7 floors at Node 22, so removing the unused dependency dissolved the constraint instead of pinning an October 2025 release to work around it
- CI installs with `--engine-strict`, so a dependency whose `engines.node` excludes the CI Node version fails at install naming the package, rather than surfacing later as a crash inside a vitest pool worker
- `jsdom` is pinned to the 29.x line, not 30.x. jsdom 30 requires Node `^22.22.2 || ^24.15.0 || >=26`, and both CI and production run Node 20 (`nixpacks.toml` pins `nodejs_20`). Pinning the test runner rather than moving the runtime keeps the decision to upgrade Node a separate, deliberate one

### Review follow-ups
- **The label-preservation tests asserted their own arithmetic.** They reproduced `input.labelIds ?? current.labelIds` inside the test and passed the already-merged result to `updateItem`, while the real merge lived in `AppShell`. Reverting the production fix left all of them green — the exact failure this suite exists to prevent. The semantics moved into `updateItem`, which now drops keys explicitly set to `undefined` rather than writing them over what is there, so the tests exercise production code. It also fixes the class rather than the one field: any omitted value now leaves the existing one intact, while an explicit `[]` still writes, keeping "opted out" distinct from "never chose"
- `engines.node` raised from `>=20.0.0` to `>=20.19.0`. Vite 8, jsdom and `@vitejs/plugin-react` all floor at `^20.19.0`, so the declared range promised support the test stack could not deliver — on Node 20.0-20.18 it installs with warnings and then dies inside the vitest pool worker

### Coverage
Twenty-nine tests over the two areas that actually regressed. Each was checked by reverting the
fix it covers and confirming it fails:
- `src/components/ui/modal.test.tsx` — the ref-counted body scroll lock, including two modals closing in the same commit (the case that left the page unscrollable) and restoring a pre-existing `overflow` value
- `src/hooks/use-multi-scan.test.tsx` — `scanSingle` returning its outcome instead of reading stale state, unreadable images vs network failures, non-JSON error responses, malformed 200 responses, retained images on failed rows, retry, a failed save leaving the queue intact, failed rows surviving a partial save, itemising being frozen while a save is in flight (which otherwise creates the receipt twice), the batch idempotency key surviving a failed save, staying pinned to the rows it was sent with, and rotating after a successful one, failures being classified as definitive or unknown, rows staying frozen while unconfirmed, labels surviving a second edit, and the discard accounting for retryable rows

`scripts/verify-scan-quota.ts` stays as it is: it exercises Postgres advisory locks and
transaction isolation, which jsdom cannot provide.

## 2026-08-20 - Receipt Scan Save & Recovery

### Data loss
- **A failed Save All no longer destroys the queue.** The catch flipped every reviewed row to `error`, a state whose only action is Delete, stranding the data behind a UI that could not save it -- and taking the already-spent scan credits with it, usually for a transient error. A failure now leaves the queue untouched and surfaces a toast, so pressing Save again is all that is needed
- **Save All could exceed the batch cap and fail every row.** `POST /api/transactions/batch` capped at 50 while one upload can expand well past that once receipts are itemised into per-category children, turning the overflow into a generic `Invalid input` -> "Failed to save." The cap is now a shared `MAX_BATCH_TRANSACTIONS` of 200, and the client checks the count first with a message naming the actual number
- **Closing the review modal confirms first.** Escape, an overlay click, or a mobile swipe-down silently discarded every scanned receipt. It now names how many rows would be lost and that re-scanning spends the allowance again
- **Failed scans can be retried.** Error rows offered only Delete, so a single Gemini 503 in a ten-file batch permanently lost that receipt. The compressed image is now kept on the row as soon as compression finishes rather than only on success, so Retry re-scans the same photo -- and the failed attempt was already refunded server-side

### Review follow-ups
- **Nested modals left the page unscrollable.** Each `Modal` snapshotted and restored `body.style.overflow` itself, so the discard confirmation opening over the review sheet captured the review's own `"hidden"`. Closing both in one commit ran the cleanups in tree order: the review restored the real value, then the confirmation restored `"hidden"` over it, and nothing could scroll until a reload. Scroll locking is now ref-counted across all mounted modals, so only the last unlock restores and the order stops mattering. Affects every modal in the app, not just this flow
- **A partial save discarded the rows that failed.** Save All posted the successful rows and then reset the whole queue, so in a mixed batch the failed scans vanished along with the retry path added in this same change. Only the saved rows are removed now; failures keep their retained image and stay in the review, with a toast naming what still needs attention
- **Closing skipped the confirmation when every scan had failed.** The discard check counted only savable rows, so an all-failed batch reset silently on Escape or a swipe-down and destroyed the retry queue. Retryable rows are counted too, worded separately because their attempts were refunded and re-scanning costs only the trouble of picking the photos again

### Review follow-ups (second round)
- **Itemising during a save created duplicate transactions.** Save All snapshots the rows it submits; expanding a submitted parent into per-category children mid-flight left those children outside `savedIds`, so they survived the save and the next one recreated the same expenses. Queue mutations are now frozen while a save is in flight, guarded in the hook and disabled in the UI
- **A malformed scan response could poison the whole batch.** Every field was cast with `as` and none was checked, so a 200 missing `amount` or `categoryId` produced a `success` row holding `undefined`; `saveAll` then asserted them non-null and the server rejected the entire atomic batch with `Invalid input` — exactly the batch-wide failure this change exists to remove. Required fields are validated and a malformed body becomes a retryable per-row error. It also stops `withLocalTime(undefined)` throwing on `.slice` and being reported as a network problem
- `itemsRef` is synced in an effect rather than written during render. React may discard a render, and a ref written in one can leak a queue that was never committed into `saveAll` and `retryItem`
- The batch path reported compression failures on the row instead of uploading the original, which usually tripped the server's 4 MB limit and reported a misleading cause. Matches what the single-capture path already did. HEIC is unaffected: `compressImage` resolves with the original there rather than rejecting
- The success-row Remove button gained the `aria-label` the changelog already claimed for it, the category-load warning is a `role="status"` live region since it can appear after the modal opens, and the error row uses `gap-2` so Retry is not flush against a destructive Remove
- Removed a dead copy of `withLocalTime` left in `AppShell` when the logic moved to the hook

### Review follow-ups (third round)
- **Retrying an ambiguous save could duplicate every transaction.** `POST /api/transactions/batch` carried no idempotency key and always created new rows, so a batch that committed but whose response was lost (a dropped mobile connection, a proxy timeout) looked exactly like one that never ran — and this change's own failure toast invites the user to retry. The route now accepts a `clientBatchId` and replays instead of re-creating, serialised with a `pg_advisory_xact_lock` on the key so a double submit cannot race the existence check. The client holds the key across a failure and clears it once a save lands. Verified end-to-end in `scripts/verify-batch-idempotency.ts`: without the key a retry of three rows creates six
- **Editing a scanned row twice dropped its labels.** `TransactionForm` omits `labelIds` when the picker was not touched, so a second edit of any other field passed `undefined` straight through and wiped the labels chosen in the first. Save All then omitted the field entirely, and the server auto-applied schedule labels over the user's choice. Restores the `?? existing` fallback that the pre-refactor handler had, keeping an explicit `[]` (opted out) distinct from `undefined` (auto-apply)
- **Not every scan 403 is a spent allowance.** `receipt-guard` also returns 403 when scanning is off for the user or their role, and treating all of them as quota exhaustion pinned the local count to the limit and showed a false, sticky "No scans remaining this month". The 403s now carry a machine-readable `code`, and only `LIMIT_REACHED` mirrors the exhausted allowance

### Review follow-ups (fourth round)
- **A retried save could silently drop a receipt.** The idempotency key survived a failed save but the payload was rebuilt from the live queue, so retrying a failed scan and saving again resent a *grown* batch under the same key. The server replays only what that key already created, while the client marked everything it submitted as saved — so the newly scanned receipt was removed from the review without ever being created. An unacknowledged attempt now pins its rows alongside its key and resends exactly those; anything scanned since stays queued for the next save, which gets a fresh key

### Review follow-ups (fifth round)
- **Pinning the payload made corrections silently ineffective.** Pinning stopped a grown queue losing receipts, but the review still offered Edit and Remove on those rows while the retry replayed the pinned copy — so a corrected amount was discarded without a word, and a removed row was created anyway. Failures are now classified by whether anything could have been written: every 4xx the route returns is raised before it opens a transaction, so nothing was, and the pin is dropped for a corrected resubmission. A 5xx or a lost response is genuinely unknown, so the rows stay pinned, are frozen in the review behind an "Unconfirmed" badge, and the Save button becomes "Finish Saving N Receipts". Editing what a replay would ignore is no longer offered
- **A full 200-row keyed save could exceed Prisma's transaction deadline.** The keyed path awaits each create in turn, so a maximum batch is 200 sequential round trips plus label associations against a default 5s timeout. Blowing it rolls the batch back and returns a generic 500 — the exact failure the raised batch cap exists to allow. Explicit bounds of 10s wait / 60s duration

### Review follow-ups (sixth round)
- **A replay was judged on inputs it never uses.** The route validated explicit-label ownership before checking for an already-committed batch, so a retry whose label had since been deleted returned 400 for a batch that existed. The client reads 400 as proof that nothing was written, which unfroze the rows and let a corrected resubmit duplicate them under a fresh key. The existence check now runs before that validation: a replay creates nothing, so the validity of its creation inputs is irrelevant to it. The authoritative dedupe still happens under the advisory lock, unchanged. `scripts/verify-batch-idempotency.ts` covers a replay whose label was deleted since, and a first attempt with an unknown label still being rejected

### Correctness
- A compression failure reported itself as "Network error. Please check your connection", sending the user to debug a connection over an image that never left the device. It now says the image could not be read
- Error responses are parsed defensively. An unhandled server fault returns HTML, and `res.json()` rejecting on it made every such failure look like a network problem
- A 403 syncs the local remaining-scans count to the enforced limit, instead of leaving the banner claiming scans that the API will refuse
- `scanSingle` returns its outcome rather than reading the row back out of state. `patchItem` only schedules a render, so awaiting it and then inspecting the item saw the stale `scanning` status and opened the review modal even after a failure
- Closing the scan sheet and opening the review modal batch into one render. Split across renders both modals are mounted for a frame, and the sheet's unmount cleanup then restores `body.overflow` and drops the review modal's scroll lock

### Loading and error states
- `MultiScanReview` uses the shared `useCategoriesQuery` instead of a raw `fetch` with no error handling, where an error response would be assigned straight into `categories` and throw on `.find`. It also stops refetching on every open. A failed category load now degrades to a notice and leaves the receipts savable, since categories only drive the per-row icon and name
- Retry, Remove, and Edit buttons carry `aria-label`s

### Structure
- Scan orchestration moved out of `AppShell` (760 lines) into `src/hooks/use-multi-scan.ts`: capture, the review queue, itemisation, retry, and the atomic save. `AppShell` is down to 460 lines

### Files
- `src/hooks/use-multi-scan.ts` -- new; all receipt scan orchestration
- `src/components/app-shell.tsx` -- consumes the hook; adds the discard confirmation
- `src/components/multi-scan-review.tsx` -- retry action, React Query categories, category-load error state
- `src/lib/validations.ts` -- `MAX_BATCH_TRANSACTIONS`
- `src/types/index.ts` -- `MultiScanItem` carries `photoDate`/`photoDateTime` so a retry can rebuild its request

## 2026-08-20 - Receipt Scan Quota Enforcement

### Cost and abuse control
- **Failed scans no longer cost the user a credit, and no longer cost nothing to an abuser.** `scanLog.create` ran only on the success path, so every unreadable image, non-receipt, and malformed Gemini response consumed real API budget while consuming no quota -- and `generateContentWithRetry` can spend up to five Gemini calls per request (three attempts plus a fallback model). Credits are now *reserved* before the Gemini call and refunded on any failure, so the user is only charged for output they can use. Because the monthly limit therefore no longer bounds spend, a rolling per-user rate limit on scan *attempts* now does: 120 attempts per 15 minutes, sized so a 50-image upload plus itemising every one of them stays under it. Rate-limited requests return 429 with `Retry-After`
- **The monthly limit could be overshot by concurrent requests.** The check was `count`, compare, then insert after the Gemini round trip, which is not atomic -- and the client makes it reachable in normal use, since multi-scan uploads run three requests in parallel. Reservations are now serialised per user with a transaction-scoped Postgres advisory lock. An `INSERT ... SELECT ... WHERE (count) < limit` was tried first and silently enforced nothing, because under READ COMMITTED every concurrent statement reads the same pre-insert snapshot
- **Oversized uploads are rejected before they are buffered.** The 4 MB check ran after `request.formData()` had already read the whole multipart body into memory; App Router route handlers have no default body limit. `Content-Length` is now checked up front and refused with 413

### Review follow-ups
- **The rate limit had the same race the monthly limit did.** The attempt count ran before the transaction and outside the advisory lock, and unlimited plans never took the lock at all, so a concurrent burst slipped past the one control that now bounds Gemini spend. Both checks moved inside the locked transaction, and every plan takes the lock -- unlimited plans skip only the monthly check
- **Reservation TTL is derived from the Gemini retry policy** instead of a fixed 10 minutes. Worst case on default settings is ~5m04s (three primary attempts plus two fallback attempts at `GEMINI_TIMEOUT_MS` each, plus backoff), but raising or disabling that timeout could let a live request outlive its own reservation, letting another request take the last credit before the original settled `SUCCESS`. New `src/lib/gemini-limits.ts` holds the timing policy so callers can reason about call duration without importing the Gemini client
- Reservation transactions set explicit `maxWait`/`timeout`. Prisma's 2s/5s defaults are tight once concurrent uploads serialise on one user's advisory lock, and exceeding them throws instead of returning a clean quota denial
- Both routes call the guard inside their `try`. It reads the multipart body and hits the database, so a rejection escaped the handler and returned an HTML 500 the client could not parse as JSON, surfacing as a misleading "Network error"
- `guardReceiptRequest` split into `checkBodySize`, `resolvePermissions`, and `validateUpload`, keeping each unit inside the size target
- **The reservation TTL is no longer capped below the worst case it is meant to exceed.** Capping at an hour held at the 60s default but broke once `GEMINI_TIMEOUT_MS` went above ~12 minutes, where the worst case reaches 75 minutes -- reintroducing the exact expiry-while-running bug the derivation was added to prevent. Uncapped for timed configs; the hour now applies only to untimed ones, where no worst case exists to derive from and a single credit of overshoot is an accepted, documented limit
- The TTL invariant is verified across a sweep of `GEMINI_TIMEOUT_MS` values rather than whichever one the process booted with. The single-config assertion passed while the invariant was violated
- The harness's stale-reservation checks derive their window from `RESERVATION_TTL_MS` instead of a hard-coded 30 minutes, and a matching check confirms a reservation just *inside* the TTL still holds its credit. The fixed window reported false failures on correct code at longer timeouts, which is worse than no check: a verification script that cries wolf under a supported configuration stops being trusted
- `settleScanReservation` retries before giving up. A lost settlement skews the quota in both directions: an unsettled `SUCCESS` expires at the TTL and silently refunds a scan the user did receive, while an unsettled `FAILED` holds a credit until then. It still never throws, since a completed scan becoming a 500 is worse than a miscounted credit

### Access control
- **A deleted account with a live session could scan without limit.** Sessions are JWTs, so the token outlives the user row; both routes gated their entire permission block on `if (!isAdmin && user)`, and a null `user` skipped scan-enabled checks and the monthly limit together. Missing users now get 401
- **The per-user Receipt Scanning toggle is enforced server-side.** Only the role-level `AppSettings` flag was checked, so a user who turned the feature off in Profile > Features could still call both endpoints directly

### Correctness
- The quota month is computed in the user's timezone via `users.timezone_offset`, matching how the rest of the app handles date boundaries. It previously followed the container clock, so an Asia/Manila user's allowance reset at 08:00 local on the 1st
- The scan route and the breakdown route had drifted to *different* month boundaries -- one server-local, one UTC. Both now share one definition, along with the upload validation and permission checks they had each copied, in the new `src/lib/receipt-guard.ts`
- The "N scans remaining" banner counts what the API enforces. `(app)/layout.tsx` had its own third copy of the month-window query, which would have reported refunded failures as spent

### Files
- `src/lib/scan-quota.ts` -- new; reserve/settle/count credits, month window, rate limit
- `src/lib/receipt-guard.ts` -- new; shared upload validation, permission checks, and credit reservation for both receipt routes
- `scripts/verify-scan-quota.ts` -- new; runnable checks for the concurrency, refund, stale-reservation, timezone, and rate-limit rules
- `prisma/migrations/20260820120000_add_scan_log_status/` -- adds `ScanStatus` to `scan_logs` (existing rows backfilled `SUCCESS`)

## 2026-08-20 - Bill Reminder Correctness

### Data integrity
- **Out-of-order pay/skip no longer discards unpaid occurrences.** `getPendingRemindersForUser` only walks forward from `nextDueDate`, but `pay`, `skip`, and `pay_existing` advanced it from the occurrence that was acted on. Paying the third card in the banner jumped `nextDueDate` past the first two, which had no terminal log and could never be regenerated. Each action now resolves `nextDueDate` with `advanceToNextUnpaidOccurrence`, running on the transaction client after the log insert so it sees its own write. Every transaction opens with a `SELECT ... FOR UPDATE` on the bill row so concurrent actions serialise instead of clobbering each other under Postgres READ COMMITTED. The lock is taken *before* any row referencing the bill is inserted: those inserts hold a `FOR KEY SHARE` lock via their foreign keys, and two transactions upgrading KEY SHARE to `FOR UPDATE` would deadlock
- `scripts/heal-bill-next-due-dates.ts` gained a read-only pass reporting occurrences stranded before `nextDueDate` by the old behaviour. It never rewinds automatically: bills whose `startDate` predates their first payment have legitimately unpaid early occurrences

### Correctness
- Pending reminders are computed in the user's timezone. The server used the container clock, so a UTC host showed an Asia/Manila user the previous day for the first eight hours of every local day: `daysPastDue` was off by one and bills due today read "Due tomorrow". The cron path uses the stored `users.timezone_offset` so reminder emails agree with the app
- **Pay & Edit** prefilled a date one day early for anyone behind UTC; it now reads the calendar date directly off the ISO string

### Safety and performance
- **Pay All now confirms first**, naming the count and total. It previously wrote N real transactions on a single unguarded click, while deleting one category shows a `ConfirmModal`
- Pay All invalidates once per run instead of once per payment. A 23-bill run previously fired roughly a hundred refetches that queued against the payments still in flight
- Terminal actions are idempotent per occurrence. There is no unique constraint on `(scheduled_transaction_id, due_date)`, so a resubmit -- a double click, or a click against a reminder list that has not refetched yet -- wrote a second transaction and paid the same occurrence twice. Each action now returns 409 if the occurrence already has a `PAID`/`SKIPPED` log, checked under the row lock so the guard cannot race
- Pay All awaits the refetch before re-enabling its buttons, so the banner stops offering bills that were just paid
- Failed pay/snooze/skip actions surface a toast. They passed only `onSuccess` and the mutation has no global error handler, so failures were entirely silent

### Banner UI
- The dismiss animation runs again: the component returned `null` outside `AnimatePresence`, so the exit transition never played
- Accessibility: the prev/next arrows were unlabelled buttons wrapping an SVG, the position counter is announced, and the snooze trigger gained `aria-haspopup`, `aria-expanded`, menu roles, and Escape to close

## 2026-08-20 - PWA Install Prompt Fixes

### Install prompt reliability
- **Root cause fix**: Chrome fires `beforeinstallprompt` once, shortly after load, and the only listener lived inside a `useEffect`. On the authenticated shell, hydration often finished after the event fired, and the event never replays, so `canInstall` stayed `false` for the whole session and the banner never appeared. The event is now captured by an inline script in the root layout at parse time and adopted by `useInstallPrompt` via a `bip-ready` event
- The stashed prompt is cleared as soon as it is consumed or the app is installed, since `prompt()` throws if called twice
- Banner now hides when the app is installed from the browser's own menu. `appinstalled` previously left a visible banner on screen
- Installed-PWA detection adds `navigator.standalone`, so iOS before 16.4 no longer shows the "Add to Home Screen" guide inside the installed app

### Layout and robustness
- Install banner no longer paints over the bill reminder. Both were fixed to the same corner (install `4.5rem`/`z-40`, bill `5rem`/`z-20`); the install card now offsets by the bill banner height, which is what `MobileFab` already assumed. Clearance passes as a CSS variable so the `lg:` breakpoint keeps its own base offset
- `localStorage` access is guarded. It throws in embedded webviews and when site data is blocked, and these calls run in effects inside `AppShell`, so an uncaught throw took down the whole authenticated shell for a cosmetic nudge

### Accessibility and access
- Banner is a labelled `region` instead of an `aria-live` status: a live region announced the text but gave screen reader users no route to the buttons inside it. Escape now dismisses it, cooldown included
- New **Install App** row in Profile > Features (`src/components/pwa/install-app-card.tsx`), the way back in after the banner's 14-day dismissal. Handles installed / installable / iOS / unsupported states
- `manifest.ts` pins `id: "/dashboard"` (the current implicit value) so future `start_url` changes cannot orphan existing installs

## 2026-07-28 — Container Liveness Endpoint

### Health Check
- Added `GET /api/health` returning `{ status: "ok" }` for the Coolify/Docker container healthcheck
- Probe is shallow by design: no database and no auth. Every app on this host shares one Postgres instance, so a deep check would mark them all unhealthy during a single database blip and restart the lot at once
- `dynamic = "force-dynamic"` pinned so the probe always executes at request time rather than being statically optimized
- Unaffected by `middleware.ts`, whose matcher covers only page routes
- Coolify config: path `/api/health`, port 3000, interval 30s, timeout 5s, retries 3, start period 40s

## 2026-06-15 — AI Assessment tab (Analytics)

### AI-powered financial assessment
- New **AI Assessment** tab on the Analytics page — Gemini analyzes the selected period's already-computed data and returns a personalized report: Summary + score commentary, **Watch list**, **Cut back** (with est. monthly savings), **Boost savings**, **Ways to earn**, and **Quick actions**
- **Tips from the web** section uses **Gemini Google Search grounding** (localized to the user's currency/region) with linked sources
- **Daily tip** card: a lightweight save/earn nudge, lazily generated once per local day and cached
- **On-demand + cached**: a "Generate / Refresh" button calls the AI; results are cached per period (`granularity:from:to`) so revisits don't re-call. Privacy by construction — prose uses relative/percentage terms; numeric fields respect Hide Amounts
- Report = two parallel Gemini calls (structured data analysis + grounded web tips); reuses `generateContentWithRetry`/retry/fallback from `src/lib/gemini.ts`
- New routes: `GET /api/assessment`, `POST /api/assessment/generate`, `GET /api/assessment/daily-tip`
- New models: `AiAssessment` (cache) + `AiUsageLog` (per-day generation cap, default 10 via `AI_ASSESSMENT_DAILY_LIMIT`); migration `20260615120000_add_ai_assessment`
- Available to all signed-in users for v1; role/feature gating (like receipt scan) is a future option

## 2026-06-15 — Analytics Stats & Health mobile redesign

### Stats (Records & Statistics) tab
- Replaced the uniform 3-box grid with a content-fit layout: **Top Records** now shows Biggest Expense & Income as two featured tiles plus a full-width "Most Expensive Day" banner; Averages, Activity, and Category Insights render as clean **list rows** (icon + label left, value right) with dividers
- Tighter card padding on mobile (`p-4 sm:p-5`); long category/description text truncates gracefully

### Health (Financial Health) tab
- Overall score is now a horizontal **gauge + text hero** on mobile (was a tall centered stack); faint band-colored halo behind the ring gauge
- Sub-scores use a **2-up grid** on mobile (5th spans full width) with a **mini progress bar** (score/100, color-banded) under each score and 2-line clamped descriptions
- Privacy masking, empty-state `—` handling, and tablet/desktop layouts unchanged

## 2026-06-15 — Profile Menu

### Account & Quick-Nav Menu
- Tapping the profile icon now opens a menu instead of navigating straight to `/profile`
- **Mobile**: native-style bottom sheet (drag-to-dismiss) built with the `vaul` library
- **Desktop**: anchored dropdown opening upward from the sidebar profile row (Framer Motion)
- Items: My Profile, Admin (admins only), Hide/Show amounts toggle, Log out; plus Bills & Categories on mobile only (desktop already lists them in the sidebar)
- Hide-amounts toggle flips inline via `usePrivacy()` and keeps the menu open for feedback
- Standalone desktop "Sign Out" button folded into the menu
- Mobile bottom nav: Dashboard / Transactions / Analytics (+ Scan) + a **Profile** tab that opens the sheet — Bills & Categories moved into the menu (desktop sidebar unchanged)
- Profile trigger moved out of the top mobile header (now logo/title only) into the bottom nav tab
- New component: `src/components/profile-menu.tsx`; new dependency: `vaul@1.1.2`

## 2026-04-07 — Financial Health Score (Analytics Phase 4)

### Financial Health Tab
- Added third tab to Analytics page: **Financial Health** with composite score (0-100)
- **SVG ring gauge** with animated fill, color-coded by score label
- **5 weighted sub-scores**: Savings Rate (35%), Expense Trend (25%), Income Stability (15%), Category Diversification (15%), Spending Consistency (10%)
- **Score labels**: Excellent (80-100), Good (60-79), Fair (40-59), Needs Attention (20-39), Critical (0-19)
- **Trend indicators**: comparing current vs previous period (improving/declining/stable/new)
- Savings Rate uses income-to-expense ratio with piecewise linear mapping
- Category Diversification uses normalized Shannon entropy
- Expense Trend and Income Stability compare period-over-period changes
- Server-side `computeHealthScore()` — no extra DB queries, reuses existing computed data
- Null-safe: handles zero income, zero expenses, and no previous period data gracefully
- New types: `HealthTrend`, `HealthSubScore`, `AnalyticsHealthScore`

## 2026-04-07 — Records & Statistics (Analytics Phase 3)

### Records & Statistics Tab
- Added tab navigation to Analytics page (Reports / Records & Statistics)
- **Top Records**: Biggest expense, biggest income, most expensive day with transaction details
- **Averages**: Daily spend, per-expense average, per-income average
- **Activity**: Total transactions, active days ratio, longest spending streak
- **Category Insights**: Most used category, most expensive category, categories used count
- Server-side `computeStatistics()` — single-pass over existing transaction query, no extra DB calls
- Spending streak algorithm: consecutive expense-day tracking with O(D+T) complexity
- Privacy mode support — monetary values hidden, counts/streaks always visible
- Null-safe display with "—" fallback for empty periods
- Staggered Framer Motion entrance animations matching existing design
- New types: `AnalyticsTopRecord`, `AnalyticsStatistics` added to `AnalyticsData` response

## 2026-04-06 — Analytics Page (Phase 1)

### Analytics & Reporting
- Added dedicated Analytics page (`/analytics`) with top-level navigation
- Income & Expenses bar chart with period bucketing (weekly/monthly/yearly)
- Cash Flow area chart showing net flow per period (positive/negative fills) with cumulative trend line
- Category Breakdown donut chart with full ranked list, transaction counts, and icons
- Label Breakdown horizontal bar chart with progress bars and percentage
- Summary cards row: total income, total expenses, net cash flow, transaction count
- Time Range Picker: preset toggles (Weekly/Monthly/Yearly) with navigation arrows, plus Custom date range mode
- Type Filter: segmented control (All/Expenses/Income) filters category and label breakdowns
- Auto-granularity for custom ranges (< 3 months = weekly, < 2 years = monthly, else yearly)
- Empty period buckets rendered for visual continuity
- Privacy mode support — all amounts respect hide-amounts toggle
- Loading skeleton matching full page layout
- Staggered Framer Motion entrance animations
- New API endpoint: `GET /api/analytics` with `granularity`, `from`, `to`, `tz`, `type` params
- Single Prisma query with in-memory aggregation for all chart sections
- React Query hook (`useAnalyticsQuery`) with cache invalidation on transaction mutations
- Mobile-responsive: charts stack vertically, compact nav items

### Navigation
- Added Analytics to desktop sidebar and mobile bottom nav (BarChart3 icon)
- Reduced mobile nav item padding to accommodate 5 items + scan button

## 2026-02-17 — Initial Build

### Project Initialization
- Scaffolded Next.js 15 (App Router) project with TypeScript, Tailwind CSS
- Configured Prisma ORM with PostgreSQL (`User`, `Category`, `Transaction` models)
- Set up NextAuth.js v4 with credentials provider (email/password)
- Created Zod validation schemas for all forms
- Seeded 15 default categories (10 expense, 5 income)

### Authentication
- Built login and register pages with React Hook Form + Zod validation
- Auto sign-in after registration
- Route protection via NextAuth middleware
- JWT session strategy with user ID in token

### App Layout & Design
- Designed "Light & Warm" aesthetic — cream/paper backgrounds, warm browns, amber accents
- Typography: Young Serif (headings) + Outfit (body) from Google Fonts
- Desktop: sidebar navigation with animated active indicator
- Mobile: top header + bottom tab navigation
- Framer Motion animations throughout (page transitions, staggered reveals, layout animations)
- Custom warm scrollbar, grain texture overlays, soft shadows

### Dashboard
- Summary cards: total income, total expenses, running balance
- Monthly trend bar chart (last 6 months) using Recharts
- Spending by category donut chart
- Recent transactions list with category icons
- Month navigator to browse historical data

### Transactions (Full CRUD)
- Add/edit/delete transactions via modal forms
- Category picker with visual grid (icons + colors)
- Type toggle (Income/Expense) that filters available categories
- Search transactions by description or category name
- Filter by type (All/Income/Expenses)
- Month navigation and pagination (15 per page)
- Hover-reveal edit/delete actions
- Delete confirmation modal
- Animated list with AnimatePresence

### Categories (Full CRUD)
- 15 pre-seeded default categories (locked, non-editable)
- Create custom categories with name, type, color, and icon
- Color picker with 15 presets + custom color input
- Icon picker from 20 Lucide icons
- Live preview while creating/editing
- Prevents deletion of categories that have transactions
- Separated sections: "Your Categories" vs "Default Categories"

### API Routes
- `POST /api/register` — User registration with bcrypt hashing
- `GET/POST /api/transactions` — List (with filters/pagination) and create
- `PUT/DELETE /api/transactions/[id]` — Update and delete with ownership check
- `GET/POST /api/categories` — List (defaults + user's custom) and create
- `PUT/DELETE /api/categories/[id]` — Update and delete (custom only)
- `GET /api/dashboard` — Aggregated stats, category breakdown, monthly trends

---

## 2026-02-17 — UX Improvements

### Quick-Add Transaction from Dashboard
- Added "Add Transaction" button in the dashboard header (desktop)
- Added floating action button (FAB) on mobile — amber circle with `+` icon, positioned above bottom nav
- Transaction form opens as a modal directly on the dashboard
- Dashboard stats auto-refresh after adding a transaction
- Empty state CTA also opens the modal instead of redirecting

### Privacy Toggle (Hide Amounts)
- Added `hide_amounts` column to `users` table (persisted in database)
- Created `/api/preferences` route (GET to read, PATCH to toggle)
- Eye/EyeOff toggle button next to "Dashboard" title
- When enabled: summary cards show `₱ ••••••`, transaction amounts show `••••`
- Created shared `PrivacyProvider` context wrapping the app layout
- Both Dashboard and Transactions pages respect the toggle consistently
- Preference persists across logout, login, and different devices

---

## 2026-02-17 — Build Fixes & Deploy Prep

### Bug Fixes
- Fixed parsing error caused by stray character in `dashboard/page.tsx` (`return (a` → `return (`)
- Added `outputFileTracingRoot` to `next.config.ts` to fix workspace root detection issue (Next.js was inferring the wrong root due to a lockfile in the home directory, causing module-not-found errors for API routes)

### Deployment Configuration
- Set `output: "standalone"` in `next.config.ts` for Coolify/Docker deployments
- Added `engines.node >= 20` to `package.json`

### UI Improvement
- Moved privacy toggle (Eye/EyeOff) from the page header to the top-right corner of each summary card (Income, Expenses, Balance) for better contextual placement

---

## 2026-02-18 — Dashboard Enhancements & Landing Page

### Cumulative Running Balance
- Balance card now shows **cumulative running balance** (all-time income − all-time expenses up to end of selected month) instead of monthly-only balance
- Added two `aggregate` queries to the dashboard API, running in parallel with existing queries for zero added latency
- Added `runningBalance` field to `DashboardStats` type
- Income and Expenses cards now show "This month" sublabel; Balance card shows "Running Balance" with "Cumulative" sublabel
- Navigating to future months correctly carries over the balance

### Horizontal Scroll Summary Cards
- Converted summary cards from static grid to **horizontal scroll with snap points** on mobile
- Desktop remains a clean grid layout (`sm:grid-cols-3`)
- Each card snaps into place while swiping — peek of the next card hints at scrollability
- Added `.scrollbar-hide` utility to `globals.css` for clean mobile UX
- Layout is ready to accommodate a 4th card in the future (just add a card and bump to `sm:grid-cols-4`)

### Balance Trend Widget
- New **Balance Trend** area chart showing daily running balance over a 30-day window
- API computes daily balances by deriving prior balance from existing aggregates + walking through window transactions day by day (1 new query added to `Promise.all`)
- Chart component (`BalanceTrendChart`) built with Recharts `AreaChart`:
  - Blue gradient fill (`#3b82f6` → transparent)
  - Dashed horizontal grid lines
  - Abbreviated Y-axis labels (e.g., "193.4K")
  - Date-formatted X-axis ticks (e.g., "2/14")
- Key metrics row above chart:
  - **TODAY** — current balance (last data point)
  - **LAST 30 DAYS** — percentage change badge (green/red/gray)
- Tooltip and amounts respect privacy mode (`hideAmounts`)
- Full-width card placed below the existing 2-column charts row
- Added `BalanceTrendItem` type and `balanceTrend` to `DashboardStats`

### Landing Page (Homepage)
- Built a full **landing page** for non-authenticated users at `/`
- Root page (`page.tsx`) now renders the landing page instead of redirecting to `/login`; authenticated users still redirect to `/dashboard`
- Sections:
  - **Navigation** — fixed frosted glass navbar with logo, Sign In, and Get Started CTA
  - **Hero** — "Your Money, Beautifully Organized" headline with amber accent, dual CTAs, badge pill
  - **Dashboard Preview** — realistic browser-frame mockup with summary cards, bar chart, and transaction rows using real design tokens
  - **Features** — 6-card grid: Smart Dashboard, Category Tracking, Balance Trend, Privacy Mode, Monthly Navigation, Quick Transactions
  - **How It Works** — 3-step numbered flow (Create account → Log transactions → See the bigger picture)
  - **CTA** — final sign-up push with large button
  - **Footer** — copyright and navigation links
- Framer Motion `whileInView` scroll-triggered animations with staggered reveals
- Decorative blur circles in background (consistent with auth layout style)
- Fully responsive: single column on mobile, full grid on desktop

---

## 2026-02-18 — Transaction Form UX & Deploy Optimization

### Transaction Form Improvements
- Amount input now **auto-formats with commas** while typing (e.g., `122000` → `122,000.00`) and formats to 2 decimal places on blur
- Switched amount input to `type="text"` with `inputMode="decimal"` for numeric keyboard on mobile (no alphanumeric keys)
- Changed date picker from `type="date"` to `type="datetime-local"` — users can now pick both date and time
- Updated `formatDateInput` utility to output `YYYY-MM-DDTHH:mm` format (local time)
- Updated `formatDate` display utility to include hour and minute (e.g., "Feb 18, 2026, 2:30 PM")
- Fixed `pattern="[0-9]*"` attribute causing browser validation error ("please match the requested format") on decimal values
- Added `min-w-0` to all form inputs and `overflow-hidden` on the form to prevent horizontal scroll on narrow mobile screens

### Deployment Optimization (Coolify / Nixpacks)
- Added `.dockerignore` to exclude `node_modules`, `.next`, `.git`, and other unnecessary files from build context
- Added `nixpacks.toml` with custom build phases — caches pnpm store, `node_modules/.cache`, and `.next/cache` between deploys
- Start command uses `node .next/standalone/server.js` for lightweight standalone output
- Fixed `pnpm: command not found` error during Nixpacks build — replaced `npm i -g pnpm` with `corepack enable` (built into Node 20)
- Disabled ESLint and TypeScript checking during `next build` (`eslint.ignoreDuringBuilds`, `typescript.ignoreBuildErrors`) — now handled by git hooks instead

### Developer Experience
- Added **husky** git hooks with **lint-staged**:
  - **Pre-commit**: runs ESLint on staged `.ts`/`.tsx` files only (fast)
  - **Pre-push**: runs `pnpm type-check` on full codebase (blocks push on type errors)
- Lint and type-check no longer duplicate during deploy — caught earlier in the dev workflow

### Deployment Bug Fixes
- Fixed **Bad Gateway** after deploy — standalone server defaulted to `127.0.0.1` inside Docker; added `HOSTNAME=0.0.0.0 PORT=3000` to nixpacks start command
- Fixed **broken styles** (404 on all `_next/static/*` assets) — standalone output doesn't include static files; added `cp -r .next/static .next/standalone/.next/static` to build phase
- Removed `cp -r public .next/standalone/public` — project has no `public` folder, causing build failure

### UI Enhancements
- Added **dynamic favicon** matching the app logo (generated via Next.js `icon` route)
- **Reordered summary cards** — Balance first, then Expenses, then Income (previously Income first)
- Fixed **recent transactions** ordering — now sorted by date descending, then creation time descending
- Fixed **datetime-local input** cutout/clipping on mobile Safari

---

## 2026-02-18 — Category Picker & Modal UX Overhaul

### Slide-In Category Picker
- Replaced inline category grid in the transaction form with a **slide-in category picker view**
- Selecting a category type or tapping the category field slides to a dedicated picker screen
- Picker shows all categories for the selected type with icon, color swatch, and name
- Back button slides back to the main form — smooth left/right transition

### Transaction Modal Improvements
- Moved **delete action into the edit transaction modal** — no more hover-reveal delete buttons on transaction rows
- Delete button appears alongside Cancel and Update when editing an existing transaction
- Standardized all modal action buttons with **equal sizing and icon + text labels** for consistency
- Added icons to all modal action buttons across the app (Cancel, Delete, Update, Add, etc.)

---

## 2026-02-20 — Profile Settings Page

### Profile Settings (`/profile`)
- New **Profile Settings** page with two sections: Personal Information and Change Password
- **Desktop layout:** left sidebar tab navigation + right content area with tab switching
- **Mobile layout:** both sections stacked vertically, no tab switching needed
- Personal Information form: edit name, email, and preferred currency (dropdown with 10 common currencies)
- Change Password form: current password verification via bcrypt, new password with confirmation
- Sidebar user info (name + email) updates **instantly** after saving — no page refresh needed

### User Provider Context
- Created `UserProvider` context (same pattern as `PrivacyProvider`) to share reactive user info across components
- `AppShell` reads from `useUser()` context instead of static server props
- Profile page calls `setUser()` after successful save — sidebar re-renders immediately

### Database
- Added `currency` column to `users` table (defaults to `"PHP"`, applied via Prisma migration)

### API Routes
- `GET /api/profile` — returns current user's name, email, currency
- `PATCH /api/profile` — updates name, email, currency with Zod validation and email uniqueness check
- `POST /api/profile/password` — verifies current password, hashes and saves new password

### Navigation
- Sidebar user info block (avatar + name + email) is now clickable — navigates to `/profile`
- Mobile header: added user icon (top-right) linking to `/profile`

---

## 2026-02-20 — Currency & Deployment

### Dynamic Currency Across App
- Currency selected in profile settings now **reflects across all app pages** (dashboard, transactions, charts, forms)
- Added `currency` to `UserProvider` context — fetched from DB in the app layout
- Updated `formatCurrency` utility to accept a dynamic currency code
- Added `getCurrencySymbol` helper for input prefixes and privacy-mode placeholders
- Dashboard summary cards, transaction rows, chart tooltips, and the transaction form all use the user's chosen currency

### Deployment
- Build script now auto-runs `prisma migrate deploy` before `next build` — no manual migration step needed on deploy

---

## 2026-02-21 — Transaction Form Redesign & Quick Categories

### Modal Overhaul
- **Mobile:** modals now render as **bottom sheets** that slide up from the screen edge with a drag handle
- **Drag-to-dismiss:** swipe down >100px or with >300px/s velocity to close
- **Desktop:** centered card with spring scale-up animation and rounded corners
- **Sticky header** with title and close button that stays fixed while content scrolls
- **Grain texture overlay** and backdrop blur on the overlay

### Transaction Form Redesign
- **Hero amount input** — large centered numeric input (48px, Plus Jakarta Sans) with dynamic color coding: green for income, red for expenses
- **Quick category tiles** — top 4 personalized categories shown as a grid above the form; swaps between expense and income sets
- **"More categories..." panel** — slide-in picker for the full category list, with smooth left/right spring animation
- **Date quick-picks** — "Today", "Yesterday", and "Custom" buttons replace the raw datetime input
- **Optional note field** — description marked as "(Optional)" to reduce friction
- **Sticky footer** — Cancel, Delete (edit mode only), and Add/Update buttons pinned to the bottom
- **Plus Jakarta Sans** (`font-display`) used for all currency amounts across the app — dashboard summary cards, transaction rows, date group subtotals, and chart values

### Category Form Improvements
- **Color swatches:** larger presets with checkmark indicator and scale-up on selection
- **Icon grid:** improved layout with live color preview on each icon
- **Live preview box:** real-time mockup showing icon + name + type badge, updates as user edits

### Customizable Quick Category Tiles
- Users can **choose their top 4 quick-access categories** per type (expense and income) from the Categories page
- Preferences saved to `quickExpenseCategories` / `quickIncomeCategories` columns on the User model
- **Order badges** (1–4) show selection order; max 4 enforced with disabled state on overflow
- **Quick Access section** on the Categories page: 4 slots per type with `+` placeholders and an "Edit" button to open the picker
- Transaction form reads quick preferences from `/api/preferences` with fallback to first 4 defaults
- Extended `/api/preferences` route to handle GET/PATCH for quick category prefs

### Database
- Added `quick_expense_categories` and `quick_income_categories` JSON columns to `users` table (Prisma migration)

---

## 2026-02-21 — iOS Safari Modal & Keyboard Fixes

### Modal Keyboard Handling
- Fixed **keyboard pushing modal off-screen** on iOS Safari — modal now tracks the visual viewport and repositions dynamically when the keyboard opens
- Created `useVisualViewport` hook that monitors `window.visualViewport` resize and scroll events in real-time
- **Container pinning** — modal container uses `top: offsetTop` and `height: viewport.height` to stay within the visible area above the keyboard
- **Dynamic max-height** — modal card calculates pixel-based max-height from actual viewport height instead of CSS `90vh` (which doesn't account for the keyboard on iOS)
- **Auto-scroll focused inputs** — when a user taps an input inside a scrollable modal, the input smoothly scrolls into view after a 350ms delay (allows keyboard animation to settle)
- Used `useRef` for `onClose` callback to prevent effect re-runs and preserve original `body.overflow` value on cleanup

### iOS Safari Auto-Zoom Fix
- Disabled iOS Safari's automatic zoom on input focus by setting `maximumScale: 1` in the Next.js viewport config
- Prevents the jarring 100% → 200% zoom that occurs when tapping inputs with font-size < 16px

---

## 2026-02-22 — Receipt Scanning with AI

### Receipt Scanner
- New **Receipt Scanning** feature — capture or upload photos of receipts on mobile, and AI automatically extracts transaction details (amount, date, category, merchant)
- Uses **Google Gemini AI** (`gemini-2.5-flash`) for OCR processing with a structured prompt that returns JSON
- **Mobile bottom nav** gains a "Scan" button (conditional — only visible when the feature is enabled)
- Flow: select photo → compress → upload to API → Gemini extracts data → pre-fills transaction form → user reviews and saves
- All scanned fields (amount, date, category, description) remain fully editable before submission

### Image Compression
- Client-side image compression via **Canvas API** before upload
- Resizes to max 1500px dimension, re-encodes as JPEG at 75% quality
- Reduces typical 4 MB phone photos to ~200–400 KB for faster upload
- Graceful fallback to original file if Canvas API is unavailable

### Feature Toggle
- Receipt scanning is an **opt-in feature** — disabled by default
- New "Features" tab in Profile Settings with a toggle switch for receipt scanning
- Toggle uses optimistic UI (updates instantly, reverts on error)
- Setting persisted per-user in the database (`receipt_scan_enabled` column)

### Scan Receipt Sheet (UI)
- Bottom sheet modal with two options: "Take Photo" (rear camera) and "Upload Image" (gallery)
- Shows scanning spinner while processing
- Displays user-friendly error messages with retry guidance on failure
- Accepted file types: JPEG, PNG, WebP, HEIC/HEIF (max 4 MB)

### API & Integration
- `POST /api/receipts/scan` — accepts receipt image via FormData, validates file type/size, sends to Gemini, returns extracted transaction data
- Gemini prompt dynamically includes user's expense categories for accurate category matching
- Zod validation (`receiptScanResultSchema`) ensures AI response conforms to expected shape
- Falls back to "Other" or first available category if extracted category is invalid
- Extended `/api/preferences` to support `receiptScanEnabled` field (GET/PATCH)
- Added `receiptScanEnabled` to `UserProvider` context and app layout

### Database
- Added `receipt_scan_enabled` boolean column to `users` table (defaults to `false`, Prisma migration)

### Environment Variables
- `GEMINI_API_KEY` — required for Gemini API calls
- `GEMINI_MODEL` — optional, defaults to `gemini-2.5-flash`

---

## 2026-02-23 — Infinite Scroll, Landing Page Redesign & Mobile FABs

### Infinite Scroll with Layout Toggle
- Transaction list now supports **infinite scroll** — auto-loads the next 15 transactions as you scroll down, using an `IntersectionObserver` sentinel
- **Layout preference toggle** in Profile Settings — switch between infinite scroll (default) and traditional pagination
- Preference persisted per-user in database (`transactionLayout` column)
- "Loading more..." spinner during fetch; "All transactions loaded" message when list is exhausted
- Both modes fully support search, type filtering, month navigation, and bulk operations

### Landing Page Redesign
- Completely redesigned the landing page with a modern, elevated aesthetic
- **Dashboard mockup preview** — floating 3D perspective preview with mock summary cards, bar chart, and recent transactions; animated floating category pills on desktop
- **Receipt Scanning showcase** — dedicated section with a phone mockup displaying AI-extracted transaction fields (amount, category, date, merchant) and a 3-step visual flow
- Expanded to an **8-card feature grid** — Smart Dashboard, Receipt Scanning, Category Tracking, Balance Trend, Privacy Mode, Quick Transactions, Monthly Navigation, and Multi-Currency
- Refreshed hero section with animated "Now with AI Receipt Scanning" badge

### Labeled Mobile FABs
- Mobile floating action buttons now display **text labels alongside icons** (e.g., `+ Transaction`, `+ Category`) instead of a plain `+` icon
- Added FABs to **Transactions** and **Categories** pages (previously only on Dashboard)
- Desktop "Add" buttons hidden on mobile (`hidden sm:inline-flex`), replaced by the FAB for a cleaner mobile layout

### Receipt Scanning Improvements
- **Smart category matching** — AI uses explicit rules for common categories (Food & Dining, Transportation, Shopping, Bills, Entertainment, Healthcare) with merchant-aware fallbacks
- **Non-receipt detection** — AI detects non-receipt images (random photos, screenshots) and returns a user-friendly error instead of hallucinated data
- Amount extraction now explicitly includes tax, tips, and service charges (grand total)
- Category fallback to "Other" if the AI-extracted category doesn't match any user category

### Bug Fixes
- Transaction list now **refreshes automatically** when navigating back from receipt scan or dashboard quick-add (timestamp query param triggers re-fetch)
- Fixed chart bar wrapper in landing page requiring explicit height for percentage-based child heights

### Database
- Added `transaction_layout` column to `users` table (defaults to `"infinite"`, Prisma migration)

---

## 2026-02-23 — User Roles & Admin Panel

### User Role System
- Added `UserRole` enum with three tiers: **ADMIN**, **FREE**, **PAID**
- New users default to `FREE` on registration (via Prisma `@default(FREE)`)
- Role flows through the full auth chain: `authorize()` → JWT callback → session callback → `UserProvider` context
- Role available everywhere via `useUser()` hook (`user.role`) and server-side via `getAuthUser()` helper

### Admin Panel (`/admin`)
- New admin-only page for user management — lists all users with name, email, role badge, transaction count, and join date
- One-click **FREE ↔ PAID** role toggle per user (admin cannot change own role or other admins)
- Stats cards showing total, paid, and free user counts
- Note displayed: "Role changes take effect on the user's next login"

### Middleware & Route Protection
- Replaced default `next-auth/middleware` re-export with **custom middleware** using `getToken()` from `next-auth/jwt`
- Unauthenticated users redirected to `/login` with `callbackUrl` preserved
- Non-admin users accessing `/admin` routes silently redirected to `/dashboard`
- Added `/profile/:path*` and `/admin/:path*` to middleware matcher

### Session Helpers
- Added `getAuthUser()` — returns `{ id, role }` or 401 response (existing `getAuthUserId()` unchanged)
- Added `requireAdmin()` — returns `{ id, role }` or 403 if not ADMIN; used by all admin API routes

### Feature Gating
- Receipt scanning toggle in Profile > Features now shows **"Paid only"** label for FREE users (toggle disabled)
- PAID and ADMIN users see the toggle as before
- Mobile scan button in bottom nav gated to `receiptScanEnabled && (PAID || ADMIN)`

### UI Changes
- **Sidebar:** "Admin" nav link with Shield icon — conditionally rendered for ADMIN users only
- **Profile header:** role badge (purple for ADMIN, amber for PAID, neutral for FREE)

### API Routes
- `GET /api/admin/users` — list all users with role, transaction count, and join date (admin only)
- `PATCH /api/admin/users/[id]` — update user role (FREE/PAID only, Zod validated, prevents self-modification and admin-to-admin changes)

### Database
- Added `UserRole` enum (`ADMIN`, `FREE`, `PAID`) and `role` column to `users` table (defaults to `FREE`, Prisma migration)
- Seed script updated to always set `chrisgen19@gmail.com` as ADMIN (idempotent, runs regardless of category seed state)

---

## 2026-02-24 — Admin Scan Settings, Multi-Scan & Monthly Limits

### Admin Scan Settings (`/admin/settings`)
- New **Scan Settings** page under the admin panel with per-role configuration cards (FREE and PAID)
- **Receipt Scanning** toggle — enable/disable receipt scanning per role
- **Max Files Per Upload** — configurable limit (1–50) for batch scan uploads per role
- Optimistic UI updates with inline saving indicators
- Admin layout with sidebar navigation between Users and Scan Settings sub-pages

### Multiple Receipt Scanning (Batch Mode)
- Users can now **select multiple receipt images** at once from the upload picker
- Receipts are scanned **sequentially** via the Gemini API — each result streams into a live **review modal**
- Review modal shows all scanned items with status indicators (scanning spinner, success checkmark, error X)
- Each scanned item displays extracted amount, category, date, and description
- **Edit individual items** — tap any scanned receipt to open it in the transaction form for adjustments
- **Remove items** — delete unwanted receipts from the batch before saving
- **Save All** — batch-saves all successful items as transactions in one action, then redirects to transactions list
- Error handling per item — failed scans show error messages without blocking other items
- Modal blocks closing while scans are in progress or batch save is running

### Monthly Scan Limit
- New `ScanLog` table tracks every successful receipt scan per user with timestamp
- New `monthlyScanLimit` field on `AppSettings` — configurable per role (0 = unlimited)
- **API enforcement** — scan API counts `ScanLog` rows for the current calendar month; returns 403 with usage message when limit is reached
- **Admin settings UI** — new "Monthly Scan Limit" number input (0–1000) per role card alongside existing settings
- **Mobile scan button** — shows usage badge (e.g., "3/10") when a limit is active; button disabled when exhausted
- **Scan sheet** — displays "X scans remaining this month" info line; buttons disabled when no scans remain; multi-upload file count capped to remaining scans
- **Desktop sidebar notices** — amber warning when scans are running low (≤10 remaining); red alert when limit is reached
- ADMIN users are always unlimited regardless of role settings
- Scan count resets naturally at the start of each calendar month (no cron needed)
- `UserProvider` updated to support functional updater pattern for real-time scan count increments

### Bug Fixes
- Fixed duplicate React keys in infinite scroll transaction list when transactions from different months shared the same date group header

### Database
- Added `AppSettings` model with `role` (unique), `receiptScanEnabled`, `maxUploadFiles`, `monthlyScanLimit` fields
- Added `ScanLog` model with `userId` and `createdAt` (indexed on `[userId, createdAt]`)
- Seed script updated with default app settings: FREE (scan disabled, 5 uploads, 5 scans/month), PAID (scan enabled, 10 uploads, unlimited)

### API Routes
- `GET /api/admin/settings` — returns per-role scan settings (admin only)
- `PATCH /api/admin/settings` — update individual role settings with Zod validation (admin only)

---

## 2026-02-24 — Desktop Scan, HEIC Support & Advanced Filters

### Desktop Receipt Scanning
- Added **Scan Receipt** option to desktop "Add Transaction" buttons on Dashboard and Transactions pages
- Dropdown button with animation and keyboard support — appears alongside the existing "Add Transaction" action
- Scan limits enforced with disabled state and remaining count sublabel
- Created `ScanProvider` context to expose scan state from `AppShell` to child pages
- Created reusable `DropdownButton` component with Framer Motion animation and outside-click dismiss

### HEIC/HEIF Support
- Fixed receipt uploads failing on non-Safari browsers for HEIC/HEIF files
- Added `isHeicFile()` helper to bypass canvas compression for HEIC files (which browsers can't render to canvas)
- Added `resolveMimeType()` fallback using file extension when browser reports empty MIME type
- Updated error message to explicitly list HEIC as an accepted format

### Advanced Transaction Filters
- Redesigned filter bar with **category dropdown**, **amount range** (min/max), **sort options** (date, amount — asc/desc), and **server-side search**
- New `TransactionFiltersBar` component with expandable mobile layout, filter chips with clear buttons, and "Clear All" reset
- API now supports `categoryId`, `amountMin`, `amountMax`, `sortBy`, `sortDir`, and `search` query parameters
- Type toggle shows colored active states (green for income, red for expenses, amber for all)

### Bug Fixes
- Fixed category selection resetting when editing individual items in multi-scan review modal
- Fixed admin settings page crashing on fresh deploys — API now auto-creates default FREE/PAID settings via upsert when rows don't exist

---

## 2026-02-25 — Receipt Scan Performance & TanStack Query Caching

### Receipt Scanning Performance
- **Parallel multi-scan processing** — batch uploads now process with a concurrency limit of 3 instead of sequentially, significantly reducing total scan time
- **Parallel DB queries** in scan API route — settings, scan count, and categories fetched via `Promise.all` instead of sequentially
- **Parallel client-side compression** — all selected images compressed in parallel before API calls begin
- **Batch transaction creation** — new `POST /api/transactions/batch` endpoint saves all scanned items in a single request instead of N sequential POSTs

### TanStack Query Integration
- Added **TanStack Query** (`@tanstack/react-query`) for client-side data caching with 5-minute stale time and 30-minute garbage collection
- Created shared `QueryClient` instance (`src/lib/query-client.ts`) wrapped in `Providers` component
- `QueryClientProvider` wraps the entire app alongside `SessionProvider`

### Transaction & Dashboard Caching (`src/hooks/use-transactions.ts`)
- Query key factory for transactions (list, infinite, filters) and dashboard (by month)
- `useTransactionsQuery` — paginated query with placeholder data for smooth page transitions
- `useTransactionsInfiniteQuery` — infinite scroll with automatic next-page detection
- `useDashboardQuery` — monthly dashboard stats
- Mutation hooks (`useCreateTransaction`, `useUpdateTransaction`, `useDeleteTransaction`, `useBulkDeleteTransactions`, `useBatchCreateTransactions`) with **in-place cache updates** — new/edited/deleted transactions update the infinite scroll list immediately without a full refetch
- Dashboard and transaction list caches invalidate automatically after mutations

### Category & Preferences Caching (`src/hooks/use-categories.ts`)
- `useCategoriesQuery(type?)` — cached categories by type (EXPENSE, INCOME, or all)
- `useQuickPreferencesQuery()` — cached quick-access category preferences
- Mutation hooks (`useCreateCategory`, `useUpdateCategory`, `useDeleteCategory`, `useSaveQuickPreferences`) with automatic cache invalidation
- **Transaction form** — categories load instantly on re-open (no shimmer re-flash after first load)
- **Categories page** — all fetch/state replaced with query/mutation hooks; Quick Access section uses cached typed queries

### Files Refactored
- `src/app/(app)/transactions/page.tsx` — replaced manual `fetch`/`useEffect`/`useState` with `useTransactionsInfiniteQuery` + mutation hooks
- `src/app/(app)/dashboard/page.tsx` — replaced manual fetch with `useDashboardQuery` + `useCreateTransaction`
- `src/components/app-shell.tsx` — replaced `router.push` redirects with mutation hooks for transaction creation from scan
- `src/components/transactions/transaction-form.tsx` — replaced category/preferences fetch with cached query hooks
- `src/app/(app)/categories/page.tsx` — replaced all state management with query/mutation hooks

### API Routes
- `POST /api/transactions/batch` — atomic batch creation of multiple transactions (used by multi-scan save-all)

---

## 2026-02-25 — Receipt Itemization & Breakdown Viewer

### Receipt Itemization (Split by Category)
- New **"Itemize" button** in the multi-scan review modal — splits a single receipt into multiple transactions grouped by spending category
- `POST /api/receipts/breakdown` — sends the receipt image to Gemini AI with a category-aware prompt that reads every line item, groups them by category, and returns per-category totals with individual product details
- Each itemized transaction is linked via a shared `receiptGroupId` and tagged with an **"Itemized" badge** in the transaction list
- Itemized transactions store `receiptBreakdown` JSON metadata with the individual line items for that category

### Receipt Breakdown Viewer
- New **`ReceiptBreakdown` component** — collapsible read-only section inside the transaction edit modal showing individual line items from the receipt
- Rendered below the Expense/Income type toggle, only for expense transactions with breakdown data
- Each line item shows the product name (as printed on the receipt) and its price
- Footer row shows the category total
- Starts expanded with a header showing item count and chevron toggle
- Styled with the app's warm/cream aesthetic

### Breakdown API Prompt
- Gemini prompt returns `lineItems` array per category group — each entry contains the exact product name and price from the receipt
- Per-transaction breakdown metadata stores only the line items for that specific category (not all categories)
- Category names resolved from IDs before storing in breakdown metadata

### Database
- Added `receipt_group_id` and `receipt_breakdown` columns to `transactions` table (Prisma migration)

### Files Changed
- `src/app/api/receipts/breakdown/route.ts` — new API route for receipt itemization with category-aware Gemini prompt
- `src/components/transactions/receipt-breakdown.tsx` — new collapsible breakdown viewer component
- `src/components/transactions/transaction-form.tsx` — renders breakdown below type toggle for itemized expenses
- `src/components/app-shell.tsx` — `handleItemize` builds per-transaction breakdown with individual line items
- `src/components/multi-scan-review.tsx` — Itemize button and "Itemized" badge per breakdown child
- `src/lib/validations.ts` — added `lineItems` schema to breakdown result validation
- `src/types/index.ts` — `ReceiptBreakdownMeta` type with `name` + `amount` per item

---

## 2026-02-28 — MCP Server (Claude Desktop Integration)

### MCP Server
- New **Model Context Protocol (MCP) server** for querying budget data directly from Claude Desktop using natural language
- Runs locally via `tsx` over stdio — Claude Desktop starts and stops it automatically, no hosted server needed
- Architecture: `Claude Desktop → (stdio) → MCP Server → Prisma → PostgreSQL`
- User ID passed via `BUDGET_USER_ID` environment variable in the Claude Desktop config (no HTTP session needed)
- Standalone `mcp-server/` package with its own `package.json` and `tsconfig.json` — isolated from the Next.js build

### 8 Read-Only MCP Tools
- **`get_spending_by_category`** — spending grouped by category for a given month, sorted by amount with percentages
- **`get_top_expenses`** — largest individual expense transactions, optionally filtered by month (configurable limit, default 10)
- **`get_monthly_summary`** — income, expenses, and net per month for the last N months (default 6, max 24)
- **`get_spending_trends`** — compare spending between two months, broken down by category with absolute and percentage change
- **`search_transactions`** — search and filter by description, category, amount range, type, and month; supports pagination and sorting
- **`get_budget_overview`** — high-level monthly summary with total income, expenses, net, running balance, and transaction count
- **`get_upcoming_bills`** — scheduled transactions due within N days (default 7, max 90), including overdue detection
- **`get_category_list`** — all categories (default + custom) with type filtering; useful for finding category IDs for other tools

### Shared Query Library
- Created `src/lib/budget-queries.ts` — 8 reusable read-only query functions extracted from existing API routes
- Created `src/lib/budget-query-types.ts` — TypeScript types for all query params and return values
- **Dependency injection** pattern — all functions take `(prisma: PrismaClient, userId: string, params)` so both the MCP server and Next.js app can use their own Prisma instance
- Query logic mirrors existing API routes: `get_spending_by_category` from `api/dashboard` lines 104–126, `get_monthly_summary` from lines 128–151, `search_transactions` from `api/transactions` lines 22–71, `get_upcoming_bills` from `api/bills/upcoming`, `get_category_list` from `api/categories` lines 13–26
- Designed for reuse by a future in-app AI chat feature for end users

### Files Added
- `src/lib/budget-query-types.ts` — shared TypeScript types (params + return values for all 8 queries)
- `src/lib/budget-queries.ts` — shared query functions with Prisma dependency injection
- `mcp-server/package.json` — standalone package with `@modelcontextprotocol/sdk` dependency
- `mcp-server/tsconfig.json` — standalone TypeScript config
- `mcp-server/src/index.ts` — MCP server entry point registering 8 tools with Zod input schemas

### Files Modified
- `.gitignore` — added `mcp-server/node_modules/`
- `tsconfig.json` — excluded `mcp-server/` from root type-checking to avoid conflicts with Next.js build

---

## 2026-02-26 — Dashboard Bug Fixes

### Bug Fixes
- Fixed **non-deterministic ordering** of dashboard recent transactions — added `id` as a final sort tiebreaker to prevent inconsistent results when multiple transactions share the same date and creation time (common with batch-created receipt scan transactions)
- Fixed **dashboard loading skeleton** not matching the actual layout on mobile — summary cards skeleton now uses horizontal scroll with snap points (matching the real cards) instead of a vertical stack; card placeholders include title, subtitle, and eye button; recent transactions section uses correct padding, dividers, and 5 rows (matching the real list)

---

## 2026-02-27 — Scheduled Bills & Reminders

### Bill Management
- New **Bills** page (`/bills`) for managing recurring scheduled transactions (rent, subscriptions, utilities, etc.)
- Full CRUD: create, edit, and deactivate bills with description, amount, category, frequency, and next due date
- **Frequency options** — weekly, biweekly, monthly, quarterly, and yearly recurrence
- Active/inactive toggle — deactivated bills stop triggering reminders but preserve payment history
- Bills page shows upcoming due dates, amounts, and category icons

### Bill Reminders
- **Mobile toast reminders** — floating banner stack on the dashboard showing upcoming and overdue bills
- Overdue bills highlighted in red; upcoming bills in amber
- **One-tap pay** — creates the expense transaction from the bill details and advances the next due date automatically
- Pay & Edit modal allows adjusting amount, date, or description before confirming payment
- Bill reminder provider (`BillReminderProvider`) manages pending reminders across the app

### Bill History
- Each bill tracks payment history via linked transactions
- Expandable history section on each bill card showing past payments with dates and amounts
- History entries link directly to the corresponding transaction (opens edit modal via `?highlight=` param)

### Dashboard Integration
- **Upcoming Bills** widget on the dashboard — shows next 5 due bills with days-until-due badges
- Dashboard FAB repositioned to account for bill reminder stack on mobile

### Database
- Added `Bill` model with `amount`, `description`, `frequency` (enum), `nextDueDate`, `isActive`, `categoryId`, `userId`
- Added `billId` optional field on `Transaction` to link payments to their source bill

### API Routes
- `GET/POST /api/bills` — list and create bills
- `PUT/DELETE /api/bills/[id]` — update and deactivate bills
- `GET /api/bills/upcoming` — upcoming bills within 30 days (used by dashboard and MCP server)
- `POST /api/bills/[id]/pay` — mark bill as paid, create transaction, advance next due date

---

## 2026-02-28 — Email Verification & Password Reset

### Email Verification
- New users receive a **verification email** after registration via Resend
- Verification link with secure token expires after 24 hours
- Unverified users see a banner prompting them to check their email
- `GET /api/email/verify?token=` — validates token and marks email as verified

### Password Reset
- **Forgot password** flow on the login page — enter email to receive a reset link
- Reset token expires after 1 hour
- `POST /api/email/forgot-password` — sends reset link via Resend
- `POST /api/email/reset-password` — validates token and updates password

### Database
- Added `email_verified` timestamp column to `users` table
- Added `VerificationToken` model with `token`, `type` (EMAIL_VERIFY/PASSWORD_RESET), `userId`, `expiresAt`

### Environment Variables
- `RESEND_API_KEY` — required for sending verification and reset emails
- `EMAIL_FROM` — sender address (optional; defaults to `Budget Tracker <noreply@resend.dev>` for development)

---

## 2026-03-01 — Timezone-Aware Dates

### Timezone Support
- All date queries now respect the **user's local timezone offset** for accurate day boundaries and month grouping
- Added `timezoneOffset` to `UserProvider` context — detected from `new Date().getTimezoneOffset()` on the client
- Dashboard, transactions, and bill queries pass the timezone offset to API routes
- API routes use the offset to compute correct date ranges for filtering and grouping
- Added `timezone_offset` column to `users` table

---

## 2026-03-12 — Progressive Web App

### PWA Support
- App is now **installable as a PWA** on Android, iOS, and desktop browsers
- **Serwist** service worker for offline support and smart caching of API responses and static assets
- Web app manifest with app name, icons, theme color, and standalone display mode

### Install Prompt
- **Install prompt banner** — appears after 3 visits for eligible users (not already installed)
- Android: native install prompt via `beforeinstallprompt` event
- iOS Safari: guided instructions ("Tap Share, then Add to Home Screen")
- Dismiss persists for 14 days before re-showing
- Banner height measured via `ResizeObserver` for dynamic FAB positioning

### Standalone Mode
- Safe-area inset handling for notched devices in standalone mode
- Mobile FAB positioning accounts for bottom nav, install banner, and bill reminders

### Caching Strategy
- Runtime caching for API routes (NetworkFirst) and static assets (StaleWhileRevalidate)
- Auth routes excluded from caching to prevent stale session data

### Bug Fixes
- Disabled `SerwistProvider` in development to prevent `sw.js` 404 errors
- Fixed iPadOS detection for install banner (reports as Macintosh with multi-touch)
- Modal scroll position preserved on close to prevent scroll jump

---

## 2026-03-13 — UI Component Refactors & Transaction Auto-Scroll

### Shared MobileFab Component
- Extracted **`MobileFab`** component (`src/components/ui/mobile-fab.tsx`) — shared across dashboard, transactions, categories, and bills pages
- Centralizes install banner clearance logic so positioning updates apply everywhere automatically
- Accepts `label`, `icon`, and `onClick` props
- Fixed categories and bills FABs that were missing install banner awareness (static `bottom-20`)

### Shared ConfirmModal Component
- Extracted **`ConfirmModal`** component (`src/components/ui/confirm-modal.tsx`) — reusable confirmation dialog for delete/deactivate actions
- Replaces ~85 lines of duplicated modal markup across transactions (single + bulk delete), bills (deactivate), and categories (delete)
- Accepts `title`, `message` (ReactNode), `confirmLabel`, `confirmIcon`, `loading`, `onConfirm`, and `onClose` props

### Transaction Auto-Scroll
- After creating or updating a transaction, the list **auto-scrolls to the target row** and highlights it with an amber ring animation for 1.6 seconds
- Dashboard scrolls to the Recent Transactions section after quick-add
- Uses refs (`scrollTargetRef`, `highlightTimeoutRef`) instead of state to avoid re-render race conditions that would kill the highlight timeout
- **Paginated mode support** — `locateTransactionPage()` searches through pages to find and navigate to the one containing the target transaction
- Scroll effect depends only on `sourceTransactions` changes, naturally waiting for query refetches before attempting to scroll
- Stale ref cleanup: ref is cleared if the transaction can't be found (e.g., filtered out)
- `useCreateTransaction` invalidation scoped to `queryKeys.transactions.lists` to avoid unnecessary N-page refetches of infinite scroll caches

---

## 2026-03-17 — Receipt Scan Date Fix & Bill Banner PWA Fix

### Receipt Scan Date Validation
- Added `dateWarning` flag to receipt scan API responses when the AI-extracted date appears suspicious (e.g., POS systems returning wrong year)
- Transaction form and multi-scan review surface a warning to the user instead of silently auto-correcting the date
- Scan API normalizes ISO date strings and relaxes the date clamp threshold to avoid false positives

### Bill Reminder Banner — PWA Safe Area
- Fixed bill reminder banner being partially hidden behind the home indicator on notched iPhones in PWA standalone mode
- Added `env(safe-area-inset-bottom)` to banner positioning, matching the pattern already used by the bottom nav, MobileFab, and install prompt banner

### MobileFab — Auto Bill Reminder Offset
- `MobileFab` now consumes `useBillReminders` directly and automatically offsets itself above the bill reminder banner on **all pages** (transactions, categories, bills)
- Previously only the dashboard passed `extraOffsetRem` — other pages had the FAB overlapping the banner
- Removed the `extraOffsetRem` prop; offset logic is now internal to the component

---

## 2026-04-06 — Label Type Restrictions

### Label Type Configuration
- Labels now have `applicableTo` field: "EXPENSE", "INCOME", or "BOTH" (default for existing labels)
- New "Applies To" toggle section in label create/edit form with expense/income buttons
- Labels page shows colored type badge (Expense/Income) when not "BOTH"

### Type-Aware Filtering
- LabelPicker filters dropdown to only show labels matching the current transaction type
- Schedule auto-labeling (client + server) respects type restrictions across all 5 API paths
- Retroactive "Apply to existing" only processes transactions matching the label's type
- Incompatible labels are automatically stripped when switching transaction type in the form

### Type Change Confirmation
- Narrowing a label's type (e.g. BOTH → EXPENSE) triggers a 409 confirmation when income transactions would lose the label
- Confirmation modal shows affected count before proceeding
- On confirm, stale associations are removed in the same transaction as the update

### User Preference
- New "Default Label Type" setting in Profile > Features (Expense / Income / Both)
- Controls the default `applicableTo` value for newly created labels
- Defaults to "EXPENSE" for new users

---

## 2026-04-05 — Label Schedules (Auto-Tagging)

### Label Schedule Configuration
- Labels can now have time-of-day + day-of-week schedules (e.g. Mon-Fri 9am-5pm)
- Multiple schedules per label supported; first-created label wins on overlap
- Schedule UI in label create/edit form with day toggles + time range inputs
- `LabelSchedule` Prisma model: `days` (int[]), `startTime`/`endTime` (HH:mm strings)

### Client-Side Auto-Labeling
- `useScheduledLabel` hook reactively computes matching label as transaction date changes
- Auto-applied labels show clock icon badge in the label picker
- Users can remove auto-applied labels before saving (e.g. holidays)
- Removal tracking via refs prevents re-adding labels the user explicitly removed

### Server-Side Auto-Labeling
- Shared `schedule-server.ts` helper (`getScheduleContext` + `matchScheduledLabel`) used across all API routes
- `POST /api/transactions` — auto-labels when `labelIds` not provided (hidden-label / scan flows)
- `PUT /api/transactions/[id]` — auto-labels on cold-cache edits, preserves manual labels
- `POST /api/transactions/batch` — auto-labels each transaction in batch (receipt scans)
- `POST /api/bills/[id]/action` (pay) — auto-labels bill payment transactions
- Convention: `labelIds: undefined` = server auto-applies; `labelIds: []` = user opted out

### Retroactive Apply
- `POST /api/labels/[id]/apply` — cursor-paginated endpoint to apply schedule to existing transactions
- "Apply to existing" button on label cards with schedules
- Confirmation modal + success toast with count of applied transactions

---

## 2026-04-06 — UI Fixes & Mobile Layout

### Label Pills Overflow Fix
- Fixed label pills overflowing into the time/amount column on mobile when 3+ labels are present
- Added `overflow-hidden` to the category + labels flex container on both dashboard and transactions pages

### Schedule Auto-Labeling Edit Fix
- Scheduled labels no longer re-apply when editing existing transactions
- Previously, editing a transaction would re-add a scheduled label the user had manually removed (e.g. removing "Work" on a holiday)
- `useScheduledLabel` hook now skips matching entirely in edit mode
- Removed dead edit-seeding logic and unused `getScheduleContext`/`matchScheduledLabel` imports from PUT route

### Snooze Dropdown Fix
- Fixed snooze dropdown on upcoming bills widget being invisible due to `overflow-hidden` on the animation container
- Used framer-motion's `transitionEnd` to switch to `overflow: visible` after the expand animation completes

### Bill Reminder Banner Mobile Layout
- Fixed action buttons (Pay All, Pay, Pay & Edit, Snooze, Skip) overflowing on mobile when multiple reminders are present
- Added `flex-wrap` to actions row so buttons wrap to a second line on narrow screens
- Replaced hardcoded FAB offset (`BILL_REMINDER_STACK_OFFSET_REM = 7`) with dynamic `ResizeObserver` measurement
- Banner reports its actual height to `BillReminderProvider` context via callback ref
- `MobileFab` uses the measured height for proper clearance above the banner
- Added `ResizeObserver` fallback for older browsers (mirrors install banner pattern)

---

## 2026-04-04 — Upcoming Bills Timezone Fix

### Server-Side `daysUntilDue` Computation
- Moved `daysUntilDue` calculation from the dashboard client to the `/api/bills/upcoming` API response
- Previously, the dashboard computed `diffDays` client-side using `new Date()`, which could drift from the server's `isOverdue` flag when the user's local timezone differs from UTC — e.g., showing "In -1d" for a bill the server considers not overdue
- Both `isOverdue` and `daysUntilDue` are now derived from the same server-side `today`, guaranteeing consistency

### Timezone-Aware Upcoming Bills API
- `/api/bills/upcoming` now accepts a `tz` query param (user's `getTimezoneOffset()` in minutes), matching the pattern used by `/api/dashboard`
- "Today" is computed as UTC midnight of the user's local date, so `isOverdue`, `daysUntilDue`, and the 7-day query window are all relative to the user's timezone
- Added `daysUntilDue` field to the `UpcomingBill` type in `use-bills.ts`
- `billKeys.upcoming` query key now includes `tz` so the React Query cache invalidates immediately when the user changes their timezone in profile settings
