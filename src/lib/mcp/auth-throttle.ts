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
 * What it buys is a `Retry-After` a conformant client backs off on, and a cheap refusal for a
 * credential-less flood. It is **not** a bound on credential guessing: a throttled address still
 * has its presented credential looked up, and a correct one still authenticates (see
 * `tokens.ts`, where refusing a valid token on a throttled address is deliberately avoided).
 * Only the misses change, from 401 to 429. It also does nothing about the
 * `/.well-known/oauth-protected-resource` 404s, which are a different path and a different fix.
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
 * this caps the map at roughly 1 MB.
 */
const MAX_TRACKED_CLIENTS = 10_000;

/**
 * How often a saturated map may be swept for lapsed windows.
 *
 * Sweeping on *every* insert while full is what made the first cut of this cost 0.53 ms per
 * anonymous request (two full 10,000-entry scans), on the one path this module exists to make
 * cheap. Lapsed entries are not urgent -- they free capacity, they do not change any answer --
 * so a minute of staleness buys an O(1) insert the rest of the time.
 */
const SWEEP_INTERVAL_MS = 60 * 1000;

/** The bucket for a request that arrived with no usable forwarded address. See `readClientKey`. */
export const UNKNOWN_CLIENT_KEY = "unknown";

type FailureWindow = { windowStart: number; failures: number };

const windows = new Map<string, FailureWindow>();
let lastSweepAt = 0;

const hasLapsed = (window: FailureWindow, now: number): boolean =>
  now - window.windowStart >= FAILURE_WINDOW_MS;

const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** Expand an IPv6 address to its eight hextets, or null if it does not parse as one. */
const expandIpv6 = (address: string): string[] | null => {
  const halves = address.split("::");
  if (halves.length > 2) return null;

  const toHextets = (part: string) => (part.length === 0 ? [] : part.split(":"));
  const head = toHextets(halves[0] ?? "");
  const tail = halves.length === 2 ? toHextets(halves[1] ?? "") : [];

  const filler = 8 - head.length - tail.length;
  if (halves.length === 2 && filler < 0) return null;

  const hextets =
    halves.length === 2
      ? [...head, ...(Array(filler).fill("0") as string[]), ...tail]
      : head;

  if (hextets.length !== 8) return null;
  if (!hextets.every((hextet) => /^[0-9a-f]{1,4}$/i.test(hextet))) return null;

  return hextets;
};

/**
 * Reduce an address to the unit this ceiling should meter.
 *
 * IPv4 is left exactly as it is. **IPv6 collapses to its /64 prefix**, because the smallest
 * block a client is routinely delegated is a /64 and many are given a /56 or /48: keying on the
 * full 128 bits lets one client change the low half on every request, meet a fresh budget each
 * time, and never be throttled at all. An IPv4-mapped address (`::ffff:1.2.3.4`) collapses to
 * its IPv4 form so one client cannot hold two budgets by switching representation.
 *
 * `budget.cgdev.site` resolves to no AAAA record today, so nothing can reach this over IPv6 and
 * the rule is currently inert. It is here because the day that changes -- an AAAA record, or
 * Cloudflare in front, which always presents the client's IPv6 address -- the ceiling would stop
 * holding silently, with no error and no failing test to notice it.
 *
 * Anything that parses as neither is returned trimmed and used as an opaque bucket key: it is
 * still a stable identifier for whatever sent it, which is all this needs.
 */
const normalizeAddress = (raw: string): string => {
  let address = raw.trim();

  // `[::1]:443` and `[::1]` both appear in forwarded chains; the brackets exist to separate the
  // port from the address's own colons.
  const bracketed = address.match(/^\[(.+)\](?::\d+)?$/);
  if (bracketed?.[1]) address = bracketed[1];

  // A scope id (`fe80::1%eth0`) names a local interface, never a remote client.
  const zoneAt = address.indexOf("%");
  if (zoneAt !== -1) address = address.slice(0, zoneAt);

  if (IPV4.test(address)) return address;

  // `1.2.3.4:5678`: one colon, with a dotted quad to its left.
  const withPort = address.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  if (withPort?.[1]) return withPort[1];

  if (!address.includes(":")) return address;

  // A trailing dotted quad means an IPv4-mapped or IPv4-compatible address. Both name an IPv4
  // client, so they collapse to it rather than earning a second budget.
  const embedded = address.match(/(\d{1,3}(?:\.\d{1,3}){3})$/);
  if (embedded?.[1] && IPV4.test(embedded[1])) return embedded[1];

  const hextets = expandIpv6(address);
  if (!hextets) return address;

  return hextets
    .slice(0, 4)
    .map((hextet) => hextet.toLowerCase().replace(/^0+(?=.)/, ""))
    .join(":");
};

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
    if (nearest) return normalizeAddress(nearest);
  }

  const real = headers.get("x-real-ip")?.trim();
  return real && real.length > 0 ? normalizeAddress(real) : UNKNOWN_CLIENT_KEY;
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

/**
 * Decide whether a client not yet tracked can be given a slot.
 *
 * A full map **never gives up a live window**. The obvious policy -- evict the oldest -- is
 * actively harmful here, because the oldest window belongs to whichever client started failing
 * first, which is the flooder. Measured against the first cut of this file: burning the budget
 * and then spraying one failure each from 10,000 fresh addresses returned the flooder to 0 of
 * 20. An attacker could buy an unlimited budget for the price of some cheap extra addresses,
 * which inverts the point of the ceiling.
 *
 * So a new client arriving at saturation simply goes untracked, and its refusal stays a 401. The
 * trade is deliberate and worth stating: under saturation this stops metering *new* addresses,
 * while every address that has already exhausted its budget stays exhausted. Saturation needs
 * 10,000 distinct addresses failing inside one 15-minute window, which is an attack rather than
 * a Sunday, and the attacker gains nothing by causing it.
 */
const admitNewClient = (now: number): boolean => {
  if (windows.size < MAX_TRACKED_CLIENTS) return true;

  if (now - lastSweepAt >= SWEEP_INTERVAL_MS) {
    for (const [key, window] of windows) {
      if (hasLapsed(window, now)) windows.delete(key);
    }
    lastSweepAt = now;
  }

  return windows.size < MAX_TRACKED_CLIENTS;
};

/** Charge one failed attempt, opening a window or restarting a lapsed one as needed. */
export const recordAuthFailure = (key: string, now: number): void => {
  const window = windows.get(key);

  if (window) {
    if (hasLapsed(window, now)) {
      // Reusing a slot this key already holds, so capacity is not in question.
      windows.set(key, { windowStart: now, failures: 1 });
      return;
    }
    // Stop counting at the ceiling. The number above it is never read, and letting it climb
    // through a sustained flood is an unbounded integer for no gain.
    if (window.failures < MAX_FAILURES_PER_WINDOW) window.failures += 1;
    return;
  }

  if (!admitNewClient(now)) return;
  windows.set(key, { windowStart: now, failures: 1 });
};

/** Drop all state. For tests, which must not inherit counters from each other. */
export const resetAuthThrottle = (): void => {
  windows.clear();
  lastSweepAt = 0;
};

/**
 * How many clients are tracked right now. Exported for the capacity tests, which otherwise
 * cannot tell a ceiling that holds from one that was never applied -- which is exactly how the
 * first version of those tests passed with eviction deleted.
 */
export const authThrottleSize = (): number => windows.size;

export const MCP_AUTH_THROTTLE = {
  windowMs: FAILURE_WINDOW_MS,
  maxFailures: MAX_FAILURES_PER_WINDOW,
  maxTrackedClients: MAX_TRACKED_CLIENTS,
  sweepIntervalMs: SWEEP_INTERVAL_MS,
} as const;
