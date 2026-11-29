/**
 * A per-client ceiling on *failed* MCP authentication attempts.
 *
 * ## Why this exists at all
 *
 * `consumeRateLimit` in `tokens.ts` is charged against a token row, so it can only meter a
 * request that presented a credential the database recognises. The two branches ahead of it --
 * `MISSING` (no credential) and `INVALID` (a credential matching no row) -- return before any
 * token exists to charge, so nothing bounded them. Production logs for the 30 days to
 * 2026-11-29 carried 111.99K such 401s on `/api/mcp` from one looping client, every one of them
 * free, alongside 109.31K 404s from the OAuth discovery cascade each 401 provoked.
 *
 * What this buys is a `Retry-After` a conformant client backs off on, and a bound on how many
 * times a credential can be guessed. It is defence in depth rather than a resource saving:
 * `MISSING` already short-circuits before the database, and `INVALID` costs one indexed lookup
 * on a hash. It does **not** touch the `/.well-known/oauth-protected-resource` 404s, which are a
 * different path and a different fix.
 *
 * ## Why in memory rather than a table
 *
 * The per-token limiter lives in Postgres because it must be shared per token and survive a
 * deploy. This one guards the path taken *before* a token is known, and its whole purpose is to
 * make an unauthenticated flood cheap: an upsert per anonymous request would add a write for
 * exactly the traffic being refused, reproducing the cost it removes.
 *
 * The trade is that counters are per container and reset on deploy. One container serves this
 * app today, so the ceiling is exact; behind several it becomes per-instance, which weakens the
 * bound by the instance count and never removes it.
 *
 * ## Why only failures are counted
 *
 * A budget charged for *every* request from an address would refuse a good token that happens
 * to share an egress IP with a broken client. That is not hypothetical: during the incident
 * above, a working Claude Code token and the looping client sat behind the same NAT address.
 * Counting failures alone means a request carrying a usable credential is never collateral.
 */

/** Window length, matching the per-token limiter so the two ceilings expire on one rhythm. */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;

/**
 * Failed attempts per client per window before refusals become 429s.
 *
 * Generous for a person pasting a token wrong and ruinous for a loop: the client behind the
 * incident averaged roughly 1.5 failures a minute, so it exhausts this inside the first minute
 * of every window and spends the remaining fourteen being told to wait.
 */
const MAX_FAILURES_PER_WINDOW = 20;

/**
 * Distinct clients tracked at once. A bound on memory, not on policy: an entry is ~100 bytes, so
 * this caps the map at roughly 1 MB. Overflow evicts the oldest window rather than clearing the
 * map, since clearing hands a flooder a fresh budget on demand.
 */
const MAX_TRACKED_CLIENTS = 10_000;

/** The bucket for a request that arrived with no usable forwarded address. See `readClientKey`. */
export const UNKNOWN_CLIENT_KEY = "unknown";

type FailureWindow = { windowStart: number; failures: number };

const windows = new Map<string, FailureWindow>();

const hasLapsed = (window: FailureWindow, now: number): boolean =>
  now - window.windowStart >= FAILURE_WINDOW_MS;

/**
 * Identify the client an attempt came from.
 *
 * Takes the **last** entry of `X-Forwarded-For`, not the first. Traefik appends the address of
 * the connection it accepted, so the rightmost entry is the only one it vouches for and every
 * entry left of it was supplied by the caller. Reading the first entry -- the usual convention,
 * and correct only when the whole chain is trusted -- would let a flooder send a fresh fake
 * address per request and never meet this ceiling at all.
 *
 * That makes the number of trusted proxies load-bearing. One sits in front of this app
 * (Traefik, terminating TLS on the Coolify host, with no Cloudflare above it: responses carry no
 * `cf-ray`). Putting a second proxy in front means taking the second entry from the right, and
 * leaving this alone would meter the first proxy instead of the client.
 *
 * `X-Real-IP` is accepted as a fallback for a proxy that sets only that. A request with neither
 * header did not come through Traefik -- a direct in-container call, or local development -- and
 * falls into one shared bucket rather than going unmetered, so the ceiling holds even if the
 * proxy stops forwarding.
 */
export const readClientKey = (headers: Headers): string => {
  const forwarded = headers.get("x-forwarded-for");
  if (forwarded) {
    const hops = forwarded
      .split(",")
      .map((hop) => hop.trim())
      .filter((hop) => hop.length > 0);
    const nearest = hops.at(-1);
    if (nearest) return nearest;
  }

  const real = headers.get("x-real-ip")?.trim();
  return real && real.length > 0 ? real : UNKNOWN_CLIENT_KEY;
};

/**
 * Report whether this client has already spent its failure budget.
 *
 * Read-only: it never opens or extends a window, so a client that stops failing stops being
 * tracked when its window lapses. The caller records a failure only once it has one.
 */
export const authFailureBudget = (
  key: string,
  now: number
): { exhausted: false } | { exhausted: true; retryAfterSeconds: number } => {
  const window = windows.get(key);
  if (!window || hasLapsed(window, now)) return { exhausted: false };
  if (window.failures < MAX_FAILURES_PER_WINDOW) return { exhausted: false };

  const resetsAt = window.windowStart + FAILURE_WINDOW_MS;
  return {
    exhausted: true,
    // At least a second: a `Retry-After: 0` reads as "immediately" and restarts the loop.
    retryAfterSeconds: Math.max(1, Math.ceil((resetsAt - now) / 1000)),
  };
};

/** Charge one failed attempt, opening a window or restarting a lapsed one as needed. */
export const recordAuthFailure = (key: string, now: number): void => {
  const window = windows.get(key);

  if (window && !hasLapsed(window, now)) {
    // Stop counting at the ceiling. The number above it is never read, and letting it climb
    // through a sustained flood is an unbounded integer for no gain.
    if (window.failures < MAX_FAILURES_PER_WINDOW) window.failures += 1;
    return;
  }

  if (!window) evictIfFull(now);
  windows.set(key, { windowStart: now, failures: 1 });
};

/**
 * Make room for a new client once the map is full.
 *
 * Lapsed entries first, since they are dead weight. Only if that frees nothing does it drop the
 * oldest live window, which is the one closest to expiring anyway.
 */
const evictIfFull = (now: number): void => {
  if (windows.size < MAX_TRACKED_CLIENTS) return;

  for (const [key, window] of windows) {
    if (hasLapsed(window, now)) windows.delete(key);
  }
  if (windows.size < MAX_TRACKED_CLIENTS) return;

  let oldestKey: string | null = null;
  let oldestStart = Number.POSITIVE_INFINITY;
  for (const [key, window] of windows) {
    if (window.windowStart < oldestStart) {
      oldestStart = window.windowStart;
      oldestKey = key;
    }
  }
  if (oldestKey !== null) windows.delete(oldestKey);
};

/** Drop all state. For tests, which must not inherit counters from each other. */
export const resetAuthThrottle = (): void => {
  windows.clear();
};

export const MCP_AUTH_THROTTLE = {
  windowMs: FAILURE_WINDOW_MS,
  maxFailures: MAX_FAILURES_PER_WINDOW,
  maxTrackedClients: MAX_TRACKED_CLIENTS,
} as const;
