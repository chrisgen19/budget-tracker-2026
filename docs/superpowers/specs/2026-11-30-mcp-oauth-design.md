# MCP OAuth: a grant-access link for Claude

Date: 2026-11-30
Branch: `feature/mcp-oauth`
Status: decisions approved in conversation; builder check done and folded in; pending review of
this document

## Intent

Connecting Claude to the budget app today means minting a static token in Profile > MCP Access
and pasting it into a request header. claude.ai's custom connector dialog only offers request
headers behind a beta, so without it the connector answers the endpoint's 401 by attempting OAuth
dynamic client registration, which fails with "Couldn't register with Budget's sign-in service".
That is what prompted this work (reference `ofid_b60ad2be810274d8`, 2026-11-30).

The goal is the experience other connectors have: click Connect in Claude, log in to the budget
app, tick what Claude may do, click Allow. Behind that link every connection is an ordinary
`McpToken` row, so scopes, expiry, revocation, per-token rate limiting and transaction provenance
keep working unchanged, and the connection can be revoked in Profile > MCP Access.

This reverses the decision in #123 (static tokens only, no authorization server). #123 was a
scoping call, not a technical bar: NextAuth v4 is an OAuth client and cannot be one, so the server
half is written here, small and specific to the flow Claude uses.

## Goals

- Claude (claude.ai web, Desktop, mobile, Cowork) connects with no token copying and no OAuth
  client ID entered by hand.
- Claude Code and `mcp-remote` can use the same flow over a loopback redirect.
- The person granting access chooses scopes and expiry on the Allow screen, under the same rules as
  minting a token by hand.
- A connection renews itself in the background until the expiry the person picked.
- Each connection appears in Profile > MCP Access and can be disconnected there.

## Non-goals

- Other OAuth clients (Cursor, ChatGPT connectors, arbitrary HTTPS redirect URIs).
- Client ID Metadata Documents (CIMD). Dynamic client registration only.
- OpenID Connect, ID tokens, "Sign in with Google", or making the app a general login provider.
- Changes to the Telegram Mini App or the Telegram bot's token.
- Replacing static tokens. `x-api-key` and `Authorization: Bearer btmcp_...` keep working.

## Anti-goals (failure even if it technically works)

- A connection that grants write access without the person ticking a write box.
- A code or token delivered anywhere other than Claude's callback or a loopback address.
- Refresh churn that adds a new row to Profile > MCP Access every hour. (A *reconnect* does add a
  row, deliberately: see decision 14.)
- The Allow screen changing the write switch, which is the "nothing writes right now" control
  and must only ever be changed from Profile.
- A connection whose writes are labelled as anything other than an assistant (`created_via` must
  stay `MCP`).
- The unknown looping client on the office network (see "The office client") filling the
  database with registered clients.
- Breaking any existing static-token client: Claude Code with a header, the Telegram bot,
  `mcp-remote` with `x-api-key`.

## Constraints

### What Claude requires (Anthropic connector docs, read 2026-11-30)

Source: https://claude.com/docs/connectors/building/authentication.md

- Hosted callback: exactly `https://claude.ai/api/mcp/auth_callback`. A help-center snippet says it
  may move to `https://claude.com/api/mcp/auth_callback`; both are allowed (decided).
- Claude Code: loopback redirect on an ephemeral port, declared as `http://localhost/callback` and
  `http://127.0.0.1/callback`; match both with the port ignored. `mcp-remote` and MCP Inspector
  register `/oauth/callback` instead, so that path is allowed too.
- Discovery: the 401 must carry `WWW-Authenticate: Bearer resource_metadata="<url>"`. Without it,
  Claude probes `/.well-known/oauth-protected-resource/<mcp-path>` then
  `/.well-known/oauth-protected-resource`.
- Protected resource metadata `resource` must equal the MCP URL exactly as the user enters it:
  `https://budget.cgdev.site/api/mcp`. Claude uses only the first `authorization_servers` entry.
- Authorization server metadata (RFC 8414) at `/.well-known/oauth-authorization-server`, reachable
  from Anthropic's egress range (`160.79.104.0/21`). Nothing in front of the app blocks it today.
- Claude uses CIMD only if AS metadata advertises `client_id_metadata_document_supported: true`
  **and** `none` auth. We do not advertise CIMD, so Claude uses DCR.
- PKCE S256 on every authorization request; metadata lists `code_challenge_methods_supported:
  ["S256"]`.
- Scope: Claude sends `scope` only if the 401 challenge includes one, else it requests the
  protected resource metadata's `scopes_supported`, and appends `offline_access` if the AS
  metadata lists it.
- Refresh: reactive on 401 and proactive up to 5 minutes before expiry. An invalid refresh token
  must return `invalid_grant`. Rotate refresh tokens for public clients, returning the new one in
  the same response that invalidates the old.
- Latency: 10 s for discovery, registration and token exchange; 30 s for refresh.

### Project constraints

- Next.js 15 App Router route handlers; NextAuth v4 credentials provider; Prisma + PostgreSQL.
- No new packages. The MCP SDK 1.30.0 already in the tree exports the wire-format schemas
  (`OAuthClientMetadataSchema`, `OAuthMetadataSchema`, `OAuthProtectedResourceMetadataSchema`,
  `OAuthTokensSchema`, `OAuthTokenRevocationRequestSchema` in `shared/auth.js`). They are written
  against `zod/v4`; the installed zod is 3.25.76, which ships that subpath. Its Express-based
  `server/auth` router is **not** used (see Approaches).
- Migrations are expand-only (`.claude/rules/deploys.md`): the old release serves while
  `build:deploy` migrates, so every new column is nullable or defaulted and no existing column
  changes meaning.
- One release of API backward compatibility for open tabs: `GET /api/mcp/tokens` gains fields, it
  does not rename or drop any.
- Touch targets at least 44x44px; a failed action says so (AGENTS.md Design).
- `MAX_WRITE_TOKEN_EXPIRY_DAYS` (90, `src/lib/validations.ts:167`) and `tokenExpiryRefusal` apply
  to OAuth grants exactly as to minted tokens.

## Approaches

Considered in conversation; **A was chosen**.

- **A. Hand-written route handlers, SDK schemas for the wire format (chosen).** The well-known
  documents, register, token and revoke endpoints as route handlers, the consent screen as a page
  built from the app's components, rules in `src/lib/oauth/`. Validates requests and shapes
  responses with the SDK's zod schemas so field names match the MCP spec. Cost: the security
  rules (single-use codes, PKCE, rotation, `invalid_grant`) are ours and need thorough tests. It
  is the only option that fits the deploy, adds no package, and keeps connections as `McpToken`
  rows.
- **B. The SDK's `mcpAuthRouter` with our own `OAuthServerProvider`.** Least security code, but it
  is Express (`server/auth/router.js:1`) and App Router route handlers cannot host it. That means
  a custom server (giving up the standalone build the `Dockerfile` ships) or a per-handler shim.
  Rejected.
- **C. `oidc-provider`.** Spec-complete, but a new package with its own storage adapter and
  configuration surface, built for Express/Koa, so the same hosting problem as B. Sized for a
  multi-app login provider. Rejected.
- **Hosted authorization server (WorkOS, Auth0, Clerk).** Ruled out by keeping connections as
  `McpToken` rows: scopes and revocation would live in two systems, plus an account link.

## Decisions made in conversation

1. Allow screen: checkboxes like Profile > MCP Access. Read scopes start ticked, write scopes start
   unticked, expiry picker (30 days / 90 days / 1 year / Never), with "1 year" and "Never"
   disabled while any write scope is ticked.
2. `McpToken.source` stays `MCP`. "Came from OAuth" is recorded separately, as a link to the
   registered client.
3. One row per connection. A refresh swaps the row's secrets in place.
4. Redirect allowlist: `https://claude.ai/api/mcp/auth_callback` and
   `https://claude.com/api/mcp/auth_callback` (exact), plus `http://localhost` or
   `http://127.0.0.1` on any port with path exactly `/callback` or `/oauth/callback`. Everything else is refused at
   registration.
5. Dynamic client registration only; no CIMD.
6. Allow screen layout: option A (everything on one card) with option C's return-address panel on
   top. Green panel for claude.ai/claude.com ("Returns to claude.ai, Anthropic's official
   address"); amber panel for loopback ("Returns to an app on this computer, `localhost:3118`.
   Only Allow if you just started it.").
7. Profile > MCP Access: option B. A "Connected apps" section first, each row showing its scopes as
   chips, then "Tokens" (manual tokens and the create form, unchanged).
8. Access tokens last 1 hour. The expiry chosen on the Allow screen is the connection deadline;
   after it, refresh returns `invalid_grant` and Claude asks to Allow again.
9. Disconnect revokes the row (`revoked_at`), never deletes it, because
   `transactions.mcp_token_id` points at it. Revoked connections go to the existing "revoked" fold.
10. Whoever is logged in grants access to their own account only. Unverified users cannot log in
    at all (`src/lib/auth.ts:34`), so verification is already enforced.
11. Static tokens keep working. The 401 challenge changes back to `Bearer` with
    `resource_metadata`.
12. Registration is rate limited per client address, and a registered client that never completes
    an Allow is deleted after 24 hours.
13. The write switch (`users.mcp_writes_enabled_until`, checked alongside the scope by
    `resolveWritePermission`, `src/lib/mcp/tokens.ts:62-88`) is shown on the Allow screen and
    **never changed by it**. When any write box is ticked and the switch is off, the screen warns
    that Claude cannot write until writes are turned on in Profile > MCP Access. The grant still
    records the write scopes, so turning the switch on later just works. Neither the page nor
    `POST /api/oauth/authorize` writes to `users`.
14. Reconnecting never touches earlier connections. Claude registers a new client on every
    reconnect, so "the same Claude" cannot be detected, and matching on the return address would
    let connecting one Claude account (all of them return to `claude.ai`) silently disconnect
    another. Each connection lives until its own deadline or a Disconnect, and all of them are
    listed under Connected apps.

The Allow screen and Profile mockups are kept in
`.superpowers/brainstorm/1362798-1796005632/content/oauth-ui.html` (git-ignored, local only).

## Design

### URLs

The issuer and every URL below derive from one helper reading `NEXTAUTH_URL` (production:
`https://budget.cgdev.site`), trailing slashes stripped, the way `appBaseUrl` does in
`src/lib/telegram/app-link.ts`.

| Path | Kind | Purpose |
|---|---|---|
| `/.well-known/oauth-protected-resource/api/mcp` | GET route | RFC 9728 metadata for `/api/mcp` |
| `/.well-known/oauth-protected-resource` | GET route | Same document, the fallback Claude probes |
| `/.well-known/oauth-authorization-server` | GET route | RFC 8414 metadata |
| `/api/oauth/register` | POST route | RFC 7591 dynamic client registration |
| `/oauth/authorize` | Page (GET) | Login redirect, then the Allow screen |
| `/api/oauth/authorize` | POST route | Allow / Deny submission; issues the code and redirects |
| `/api/oauth/token` | POST route | `authorization_code` and `refresh_token` grants |
| `/api/oauth/revoke` | POST route | RFC 7009 revocation |

`/register` cannot be used: it is the sign-up page (`src/app/(auth)/register`). Clients find these
endpoints through the metadata, so the paths are ours to choose.

### Discovery documents

Protected resource metadata (both paths, identical body, `Cache-Control: no-store`):

```json
{
  "resource": "https://budget.cgdev.site/api/mcp",
  "authorization_servers": ["https://budget.cgdev.site"],
  "scopes_supported": ["budget:read", "transactions:read", "...every McpScope"],
  "bearer_methods_supported": ["header"]
}
```

Authorization server metadata:

```json
{
  "issuer": "https://budget.cgdev.site",
  "authorization_endpoint": "https://budget.cgdev.site/oauth/authorize",
  "token_endpoint": "https://budget.cgdev.site/api/oauth/token",
  "registration_endpoint": "https://budget.cgdev.site/api/oauth/register",
  "revocation_endpoint": "https://budget.cgdev.site/api/oauth/revoke",
  "response_types_supported": ["code"],
  "grant_types_supported": ["authorization_code", "refresh_token"],
  "code_challenge_methods_supported": ["S256"],
  "token_endpoint_auth_methods_supported": ["none"],
  "revocation_endpoint_auth_methods_supported": ["none"],
  "scopes_supported": ["...every McpScope", "offline_access"],
  "authorization_response_iss_parameter_supported": true
}
```

`client_id_metadata_document_supported` is deliberately absent, so Claude uses DCR.
`offline_access` is listed so Claude asks for it; refresh tokens are issued whether or not it is
requested, and it is never stored as a scope on the row.

### The 401 challenge

`WWW_AUTHENTICATE` in `src/app/api/mcp/route.ts` becomes:

```
Bearer resource_metadata="https://budget.cgdev.site/.well-known/oauth-protected-resource/api/mcp"
```

It stays one constant for every failure reason (same reason as today: varying it would leak
whether a presented token exists). No `scope` parameter, so Claude requests `scopes_supported`.
The long comment above it, the `not.toMatch(/bearer/i)` assertion in `route.test.ts`, and
`scripts/verify-mcp-endpoint.ts` are rewritten to pin the new value. The rejected-alternatives
reasoning (no authorization server exists) no longer holds and is replaced with a pointer here.

Effect on static-token clients: a client that sends a valid `x-api-key` or `Bearer btmcp_...` on
its first request never sees a 401, so nothing changes for it. An expired static token through
`mcp-remote` already started OAuth discovery today (it does so on any 401); now that flow can
succeed instead of dead-ending.

If the issuer (`NEXTAUTH_URL`) is unset, building the challenge would throw; a 401 must never
become a 500, so the route answers the plain `Bearer` challenge and logs one warn event,
`mcp_challenge_issuer_missing`. The discovery routes still throw, since they have nothing useful
to say without an issuer.

### Redirect URI rules (`src/lib/oauth/redirect-uris.ts`)

A pure function, `isAllowedRedirectUri(uri: string): boolean`:

- `https://claude.ai/api/mcp/auth_callback` and `https://claude.com/api/mcp/auth_callback`:
  exact string match after parsing (no query, no fragment, default port).
- Loopback: scheme `http`, hostname exactly `localhost` or `127.0.0.1`, any port (or none), path
  exactly `/callback` or `/oauth/callback` (matching a registered URI compares the path exactly,
  ignoring only the port), no query, no fragment, no userinfo.
- Everything else, including `https://localhost`, `[::1]`, `claude.ai.evil.test`, a trailing
  slash or a different path, is refused.

At authorization time the presented `redirect_uri` must equal one of the client's registered URIs
exactly, except that for a loopback URI the port is ignored (RFC 8252 section 7.3), so a Claude Code
session that registered on one port and authorizes on another still works.

### Dynamic client registration (`POST /api/oauth/register`)

- Throttled per client address with `readClientKey` from `src/lib/mcp/auth-throttle.ts`, on its
  own budget separate from the MCP auth-failure budget, counting only **accepted** registrations,
  since those are the writes. Over budget: 429 with `Retry-After`. Ceiling: 10 per hour per
  address. It first charged every request that reached validation, and on the first production
  day that let ten refused attempts lock an address out for an hour behind a 429 that hid the
  real 400; a refusal writes nothing, so it is not charged. The slot is reserved after
  validation and before the insert, with the check and the charge adjacent and no `await`
  between them: charging after the insert let a concurrent burst all pass the check first.
- Body capped with the existing request-size helper (`src/lib/request-size.ts`); a few KB is
  plenty.
- Parsed with `OAuthClientMetadataSchema`. Refusals answer 400 with RFC 7591
  `{ "error": "invalid_redirect_uri" | "invalid_client_metadata", "error_description": ... }`:
  - no `redirect_uris`, or any one failing `isAllowedRedirectUri`;
  - `grant_types` outside `authorization_code` / `refresh_token`;
  - `response_types` other than `code`;
  - `token_endpoint_auth_method` other than `none`, `client_secret_post` or `client_secret_basic`
    (absent means `none`). The two secret methods are accepted but the client is still registered
    public and answered `none` with no secret, as RFC 7591 section 3.2.1 allows the server to
    replace requested metadata. Refusing them stopped such clients before the Allow screen.
  - Every refusal logs `oauth_register_refused` with the error, the client key, and a clipped
    description of the body: client name, redirect **hosts** only, auth method, grant and
    response types. A refusal was previously silent, which left a day of failed connects with no
    trace of their reason.
- `client_name` is kept, trimmed to 100 characters, and shown on the Allow screen as the app's
  claim about itself; the return-address panel is what the person should trust. Absent means
  "Unnamed app".
- Response 201: `client_id` (random, prefixed `btoc_`), `client_id_issued_at`, and the registered
  metadata with `token_endpoint_auth_method: "none"`. No secret.
- Each registration also prunes: clients older than 24 hours with no `McpToken` row that were
  never authorized (`last_authorized_at` null; Claude caches its `client_id`, so a client that
  was ever allowed is kept even once its connection is gone), and
  authorization codes expired more than a day ago. Cheap indexed deletes; no new cron.

### Authorization (`GET /oauth/authorize` page)

A server component under the `(auth)` layout (centered card, decorative blobs), outside the
middleware matcher, which drops the query string when it builds `callbackUrl`.

1. **Validate before anything else.** Look up `client_id`; check `redirect_uri` against the
   client's registered URIs (rules above). If either fails, render an error card on our own page
   and **never redirect** (RFC 6749 section 4.1.2.1): the redirect target is not trustworthy yet.
2. **Other parameter errors redirect back** with `error=invalid_request` (or
   `unsupported_response_type`), `state` and `iss`: `response_type` must be `code`;
   `code_challenge` must be present and `code_challenge_method` must be `S256`; `resource`, if
   sent, must equal the MCP resource URL exactly (else `invalid_target`).
3. **Not logged in:** redirect to `/login?callbackUrl=<this path + full query>`.
4. **Logged in:** render the Allow screen.

`scope` in the request is advisory. The checkboxes start at the default (every read scope ticked,
every write scope unticked) regardless of what was requested, since the person chooses.

Response headers for the page: `Content-Security-Policy: frame-ancestors 'none'` (or
`X-Frame-Options: DENY`) so it cannot be framed and click-jacked into an Allow.

### Login honours `callbackUrl`

`src/app/(auth)/login/page.tsx:57` always pushes `/dashboard`, so today a `callbackUrl` is ignored.
Change it to follow `callbackUrl` when it is a same-origin path: starts with `/`, does not start
with `//`, does not start with `/api/`, and parses to this origin. Otherwise `/dashboard`. This
also fixes the existing middleware redirect for everyone, which sets `callbackUrl` today and has
it ignored.

### The Allow screen

Layout per decision 6. Top to bottom:

1. Brand row, title "**{client_name}** wants to use your budget", "Signed in as {name}" with a
   "Not you?" link (sign out with `callbackUrl` back to this same authorize URL).
2. Return-address panel: green for the two Claude hosts, amber for loopback showing
   `host:port`.
3. "Can read" checkboxes, every read scope ticked, label plus the description from
   `MCP_SCOPE_LABELS`.
4. "Can change" checkboxes, every write scope unticked (`transactions:write`, `bills:write`,
   `labels:write`, `receipts:scan`).
   When any write box is ticked and the write switch is off (read server-side by the page from
   `users.mcp_writes_enabled_until`, decision 13), an amber note appears under this group:
   "Writes are switched off. Claude can't write until you turn them on in Profile > MCP Access."
   It is information only: no control on this screen changes the switch.
5. "Connection expires" chips from `TOKEN_EXPIRY_OPTIONS`, default 90 days, with the same disable
   and pull-back behaviour as `mcp-token-create.tsx` (ticking a write box while "1 year" or
   "Never" is selected moves the selection back to 90 days).
6. A note that after expiry Claude will ask again, and disconnecting is in Profile > MCP Access.
7. Deny and Allow buttons, 44px tall. Allow is disabled with no scope ticked.

The interactive part is a client component; it can share the checkbox and chip pieces with
`mcp-token-create.tsx` rather than copying them (builder's call how).

### Allow / Deny submission (`POST /api/oauth/authorize`)

The form posts every authorization parameter plus the person's choices. The handler:

- Requires a NextAuth session (`getServerSession`); none means 401, not a redirect.
- Requires a CSRF token: an HMAC (keyed with `NEXTAUTH_SECRET`) over the user id and the
  authorization parameters, rendered into the form by the page. The session cookie is
  `SameSite=Lax`, which already keeps it off a cross-site POST; the HMAC also stops a same-site
  form from being replayed with altered parameters.
- Re-runs **every** validation from the page (client, redirect URI, PKCE fields, resource), since
  nothing from the browser is trusted.
- Validates the choices: scopes must be known `McpScope`s, at least one;
  `tokenExpiryRefusal({ scopes, source: "MCP", expiresInDays })` must return null.
- **Deny:** 303 to `redirect_uri?error=access_denied&state=...&iss=...`.
- **Allow:** creates an authorization code and 303s to
  `redirect_uri?code=...&state=...&iss=...`. Updates the client's `last_authorized_at`.

### Authorization codes

- 32 random bytes, base64url; only the SHA-256 is stored (same approach as `hashMcpToken`).
- Stored with: client, user, exact `redirect_uri` presented, `code_challenge`, granted scopes,
  chosen expiry days (nullable for Never), `expires_at` = now + 60 s, `used_at`.
- Single use, enforced by a conditional update (`id`, `used_at IS NULL AND expires_at > now()`)
  that runs only after the client, `redirect_uri` and PKCE checks pass, so two concurrent correct
  exchanges cannot both win and a wrong attempt never burns the code for the real client.

### Token endpoint (`POST /api/oauth/token`)

`application/x-www-form-urlencoded` (also accept JSON; some clients send it). Every response has
`Cache-Control: no-store`. Errors are `{ "error", "error_description" }` with status 400, or 401
for `invalid_client`. Unknown or mismatched `client_id` is `invalid_client`.

**Throttling (builder-check call).** The token endpoint has its **own** per-address failure
limiter, keyed with `readClientKey`, separate from the `/api/mcp` budget. Claude's token and MCP
calls both leave Anthropic's shared egress range, so sharing one budget would let ordinary
refresh failures 429 that address's MCP traffic. Only failures that look like guessing charge it:
unknown `client_id`, unknown or already-used code, wrong `code_verifier`, and a refresh token that
matches no row at all. Refusals of a row that exists (revoked, past its deadline, the 60-second
concurrent-refresh case) do not charge it: they are expected in normal use and cannot be reached
by guessing. Over budget: 429 with `Retry-After`.

**`resource` (builder-check call).** If a token request carries `resource`, it must equal the MCP
resource URL, else `invalid_target`. Absent is fine.

**`grant_type=authorization_code`** (`client_id`, `code`, `redirect_uri`, `code_verifier`):

1. Look the code up by its hash. Unknown is `invalid_grant`, charged.
2. A code already used is always refused with `invalid_grant`. It revokes the
   connection it already produced (RFC 6749 section 4.1.2, via the code's `issued_token_id`) only
   after validation (OAuth 2.1 draft section 7.5.3): the presenter must be the code's client,
   send the exact stored `redirect_uri` and a `code_verifier` matching the stored challenge.
   Otherwise nothing is revoked, `oauth_code_reuse` is logged with `revoked: false`, and the
   attempt is charged to the address budget, so someone who merely saw a code cannot disconnect
   the user.
3. An expired code is `invalid_grant`, charged, not consumed. `client_id` and `redirect_uri` must
   equal what the code was issued for (`redirect_uri` compared exactly, including port); a
   mismatch is `invalid_grant`, charged, and the code is **not** consumed.
4. `BASE64URL(SHA256(code_verifier))` must equal `code_challenge` (constant-time compare);
   verifier length 43 to 128 per RFC 7636. A failure is `invalid_grant`, charged, and the code
   is not consumed.
5. Only when every check passes, consume the code with one conditional update (`id`,
   `used_at IS NULL`, `expires_at > now`). A count of 0 means a concurrent exchange won: answer
   `invalid_grant` (uncharged) and revoke nothing. Then create the connection's `McpToken` row (see Data model) and record its id on the code.
6. Respond:

```json
{
  "access_token": "btoa_...",
  "token_type": "Bearer",
  "expires_in": 3600,
  "refresh_token": "btor_...",
  "scope": "budget:read transactions:read ..."
}
```

`expires_in` is `min(3600, seconds until the connection deadline)`.

**`grant_type=refresh_token`** (`client_id`, `refresh_token`, optional `scope`):

1. Look up by `refresh_token_hash`. The connection must belong to this client, not be revoked,
   and its deadline (`expires_at`) must not have passed. Any failure is `invalid_grant`.
2. `scope`, if sent, is ignored. The stored grant is always issued and reported: the access token
   *is* the row, so it cannot carry a narrower set, and the stored grant can never be widened by a
   refresh. The response's `scope` reports the full stored grant, which RFC 6749 section 5.1
   requires whenever it differs from the request. There is no `invalid_scope` on refresh.
3. Rotate in one conditional update keyed on the old refresh hash: new access token hash, new
   refresh token hash, old refresh hash moved to `previous_refresh_token_hash`,
   `refreshed_at = now`, `access_expires_at = now + 1 h` (capped at the deadline).
4. Respond with the same shape as above.

**Refresh token reuse.** A presented refresh token matching a row's
`previous_refresh_token_hash`:

- within 60 seconds of `refreshed_at`: `invalid_grant`, nothing else. This is the case of two
  concurrent refreshes or a lost response retried; revoking there would disconnect a legitimate
  client.
- after that: `invalid_grant` **and** revoke the connection, since an old refresh token showing
  up later means it was copied. Logged as a structured event.

### Revocation (`POST /api/oauth/revoke`)

RFC 7009: accepts an access or refresh token (with optional hint), revokes the connection row if
found and owned by the presenting `client_id`, and answers 200 in every case, including unknown
tokens.

### `/api/mcp` authentication

`authenticateMcpRequest` (`src/lib/mcp/tokens.ts:276`) changes in one place: after the existing
`expiresAt` check, an OAuth row whose `access_expires_at` has passed is `EXPIRED`. Claude reads
the resulting 401 as "refresh now". Everything else, including the per-token rate limit charged
before the revoked/expired checks, is unchanged. Refresh tokens live in a different column and
can never authenticate `/api/mcp`.

Token prefixes: access `btoa_`, refresh `btor_`, client id `btoc_`; static tokens keep `btmcp_`.
The row's `prefix` column holds the access token's leading characters as today, and is rewritten
on every rotation to match the current access token (builder-check call). The UI shows the return
address instead for OAuth rows, so the changing prefix is never visible.

### Data model (one migration, additive)

New `OAuthClient` (`oauth_clients`):

| Column | Type | Notes |
|---|---|---|
| `id` | text PK (cuid) | |
| `client_id` | text, unique | `btoc_...`, what the client sends |
| `client_name` | text | trimmed to 100 |
| `redirect_uris` | text[] | each passed `isAllowedRedirectUri` |
| `created_at` | timestamp | |
| `last_authorized_at` | timestamp, nullable | set on Allow |

New `OAuthAuthorizationCode` (`oauth_authorization_codes`):

| Column | Type | Notes |
|---|---|---|
| `id` | text PK | |
| `code_hash` | text, unique | SHA-256 |
| `client_id` | FK to `oauth_clients.id`, cascade | |
| `user_id` | FK to `users.id`, cascade | |
| `redirect_uri` | text | exactly as presented |
| `code_challenge` | text | S256 only |
| `scopes` | text[] | granted |
| `expiry_days` | int, nullable | null = Never |
| `expires_at` | timestamp | now + 60 s |
| `used_at` | timestamp, nullable | |
| `issued_token_id` | FK to `mcp_tokens.id`, nullable, set null | for code-reuse revocation |
| `created_at` | timestamp | |

`McpToken` (`mcp_tokens`) gains, all nullable:

| Column | Notes |
|---|---|
| `oauth_client_id` | FK to `oauth_clients.id`, `onDelete: Restrict`. Non-null marks an OAuth connection |
| `refresh_token_hash` | unique |
| `previous_refresh_token_hash` | indexed, for reuse detection |
| `refreshed_at` | last rotation |
| `access_expires_at` | the 1-hour access token deadline; null on static tokens |

`expires_at` keeps its meaning, "when this credential stops working entirely", which for an OAuth
row is the connection deadline the person picked. That keeps `isTokenDead`, the expiry editor and
the existing list logic correct without branching. `Restrict` on `oauth_client_id` means the prune
can only ever delete a client with no connection row, which is the rule anyway.

Rows are created through Prisma, never raw SQL, for the `rate_window_start` reason documented on
the model.

### Connection row contents

- `source`: `MCP`.
- `name`: `client_name`, plus the return host in parentheses when it is loopback (e.g.
  "Claude Code (localhost)"), so two connections are distinguishable.
- `scopes`: what was ticked; `offline_access` never stored.
- `expires_at`: now + chosen days, or null for Never.
- `token_hash` / `prefix`: from the access token, as `mintMcpToken` does.

Creation goes through a sibling of `mintMcpToken` in `src/lib/mcp/tokens.ts` (or an extension of
it) so the hashing and prefix rules stay in one file.

### Profile > MCP Access

Per decision 7, in `mcp-tokens-form.tsx` / `mcp-token-list.tsx`:

- `GET /api/mcp/tokens` adds, per row, `oauthClient: { name, redirectHost } | null` (additive).
- **Connected apps** section first: rows with `oauthClient`. Link icon on the green tile, name,
  return host, "Connected {date} · used {relative} · expires {date}", scope chips (write scopes in
  amber), and a "Disconnect" action. Empty state: "Click Connect in Claude to add one. Each
  renews itself until it expires."
- **Tokens** section second: manual tokens and the create form, unchanged.
- Disconnect uses the existing revoke route (`/api/mcp/tokens/[id]`) behind the existing
  `ConfirmModal`, with connection-appropriate wording. Revoked connections fall into the existing
  revoked fold.
- The expiry editor stays available on connection rows; it edits `expires_at`, which is the
  connection deadline, under the same rules.
- **Permanent delete (builder-check call).** A dead connection gets the same Delete as a dead
  manual token (`DELETE /api/mcp/tokens/[id]?permanent=true`, `route.ts:102-117`). Decision 9
  is about Disconnect: it revokes so provenance survives by default. Deleting a dead row is a
  separate deliberate action that already exists for manual tokens, with the same consequence
  (`transactions.mcp_token_id` set null), and connections should not behave differently. Once the
  row is gone, its client has no connection left and the 24-hour prune removes it. `Restrict` on
  `oauth_client_id` is there so the prune can never remove a client that still has a row, not to
  pin provenance.

### The office client

An unidentified client on the office network (`103.163.143.135`) has been requesting the two
`oauth-protected-resource` paths about 60 times an hour for two months, each after a 401 on
`/api/mcp`. Once those documents exist it will likely proceed to register. The register
throttle bounds it to the per-address ceiling, the 24-hour prune removes what it registers, and
it cannot get further than the Allow screen without someone's login and click. Two structured
log events make it visible: `oauth_client_registered` (client name, redirect hosts, client key),
`oauth_register_refused` and `oauth_register_throttled`. A refused registration is not charged
against the throttle, so a client looping on a 400 is bounded only by its own retry rate.

### Service worker and middleware

- Add `/oauth` to `src/lib/protected-paths.ts` so the service worker never caches the Allow
  screen (and update `protected-paths.test.ts`).
- The middleware matcher is not changed: the page and routes do their own session handling, and
  the matcher drops query strings.

### Logging

Structured JSON lines in the style of the existing `analytics_request` and
`mcp_auth_throttle_saturated` events: `oauth_client_registered`, `oauth_register_refused`, `oauth_register_throttled`,
`oauth_authorized` (client, scopes, expiry), `oauth_denied`, `oauth_code_reuse`,
`oauth_refresh_reuse_revoked`, `oauth_refresh_reuse_in_grace` (token id only). Never log a code, token or verifier.

## Testing

Unit (Vitest), each rule pinned by its own test:

- `isAllowedRedirectUri`: both Claude hosts; loopback on several ports; refusals for https
  loopback, `[::1]`, wrong path, trailing slash, query, fragment, userinfo, look-alike hosts.
- Registration: refusals per field; `none` default; throttle 429 with `Retry-After`; prune deletes
  only unused clients older than 24 h.
- Authorize page validation: unknown client and bad redirect render the error card and never
  redirect; other errors redirect with `state` and `iss`.
- Consent POST: no session, bad CSRF, tampered parameters, no scopes, write scope with "Never".
- Token: code single use under concurrency; expired code; wrong verifier; wrong client; wrong
  redirect; code reuse revokes the issued connection.
- Refresh: rotation returns new tokens and kills the old; previous token within 60 s is
  `invalid_grant` without revoking; after 60 s revokes; revoked or past-deadline connection is
  `invalid_grant`; a refresh ignores `scope` and reports the stored grant; `expires_in` capped at deadline.
- `/api/mcp`: access token past `access_expires_at` is 401 with the new challenge; refresh token
  presented as a bearer is 401; static tokens unaffected.
- Login `callbackUrl`: same-origin path followed; `//evil`, absolute URL and `/api/...` fall back
  to `/dashboard`.

End to end: a `scripts/verify-mcp-oauth.ts` in the style of `scripts/verify-mcp-endpoint.ts` that,
against a running dev server, registers a client, completes authorize with a real session, swaps
the code, calls `/api/mcp` `initialize` and one read tool, refreshes, and confirms the old tokens
are dead. Documented in `.claude/rules/testing.md`.

Manual, after deploy: remove the current Budget connector in Claude, add
`https://budget.cgdev.site/api/mcp` with no client ID and no header, click Connect, Allow, run a
read tool. Then Disconnect in Profile and confirm Claude's next call fails and offers to
reconnect.

## Docs to update

- `README.md` remote MCP section: the connector now needs only the URL; the `x-api-key` and
  `mcp-remote` paths stay as alternatives.
- `.claude/rules/mcp.md` "Remote MCP auth": replace the "no authorization server" reasoning and the
  rejected-alternatives paragraph.
- `.claude/rules/api-routes.md`: the new routes.
- `.claude/rules/deploys.md` is unaffected; the migration is plainly additive.
- `CHANGELOG.md`.
- `src/app/api/mcp/route.ts` comments.

## Rollout

Additive migration, deployed through the normal merge to `main` and Coolify. The old release
ignores the new tables and columns. No backfill. After the deploy, the manual check above; if
the flow fails, static tokens are unaffected and the connector can be added back with an
`x-api-key` header while it is fixed.

Rollback: the pre-OAuth release ignores `access_expires_at`, so after a code rollback an OAuth
connection's access token would no longer expire on its hour. Revoke the OAuth connections
deliberately, against production only on purpose:
`UPDATE mcp_tokens SET revoked_at = now() WHERE oauth_client_id IS NOT NULL AND revoked_at IS NULL;`

## Left to the builder

- Module layout inside `src/lib/oauth/` and how the Allow screen shares pieces with
  `mcp-token-create.tsx`.
- Exact register throttle numbers (start at 10 per hour per address) and whether the per-address
  limiter in `auth-throttle.ts` is generalised into named instances or a second small limiter is
  written beside it.
- Confirming that a `src/app/.well-known/...` folder is routed by Next.js 15.5 as expected, and
  falling back to a rewrite in `next.config.ts` if not.
- CSRF token format details, as long as it binds the user and the parameters.
- Wording of the error card and the Disconnect confirmation.
