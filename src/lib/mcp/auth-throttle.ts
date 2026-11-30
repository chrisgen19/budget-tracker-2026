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
 * Lowered from 20 to 10 after measuring the client this was built for. Twenty was picked from
 * the 30-day average of ~3,700 failures a day, which is ~38 per window and comfortably over the
 * line. The surviving client runs far slower: measured over 30 minutes on 2026-11-30 it looped
 * at **~1 failure a minute, 15 per window**, and sat just under the ceiling without ever
 * tripping it. A guard set above the thing it guards against is not a guard.
 *
 * Ten still leaves room for the legitimate ways to reach this at all, and there are fewer of
 * them than it looks. Only `MISSING` and `INVALID` are charged here, so a working client spends
 * nothing, and a **revoked or expired** credential spends nothing either -- those find their row
 * and are metered by the per-token limiter instead (`tokens.ts` returns from both branches
 * without calling `chargeAuthFailure`). What is left is a credential matching no row at all: a
 * mistyped or truncated paste, a token that has since been re-minted, or one hard-deleted with
 * `?permanent=true`. Ten of those inside a quarter of an hour is already well past fumbling.
 *
 * The cost of being wrong is also mild in a way the per-token limiter's is not: this refusal is
 * a 429 with `Retry-After` on a request that was already going to be refused, never a lost write.
 */
const MAX_FAILURES_PER_WINDOW = 10;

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

/**
 * The bucket for a request whose forwarded address is present but empty.
 *
 * Rarer than it looks, and deliberately not described as "a request with no forwarded header":
 * Next.js fills that header in itself from the socket when it is absent
 * (`base-server.js:567` in 15.5.12, `req.headers['x-forwarded-for'] ??= socket.remoteAddress`),
 * so a direct in-container call or a local dev request is keyed by its socket address rather
 * than landing here. This catches an empty or whitespace-only header with no `X-Real-IP`.
 */
export const UNKNOWN_CLIENT_KEY = "unknown";

const IPV4 = /^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/;

/** An IPv6 address written with its last 32 bits as a dotted quad (`::ffff:1.2.3.4`). */
const MIXED_NOTATION = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/;

/** Rewrite a dotted quad as the two hextets it occupies, or null if it is not one. */
const quadToHextets = (quad: string): string | null => {
  const octets = quad.split(".").map(Number);
  if (octets.length !== 4) return null;
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return null;

  const pair = (high: number, low: number) => (((high << 8) | low) >>> 0).toString(16);
  return `${pair(octets[0] ?? 0, octets[1] ?? 0)}:${pair(octets[2] ?? 0, octets[3] ?? 0)}`;
};

/**
 * The IPv4 address an IPv4-**mapped** form carries, or null for any other address.
 *
 * Only `::ffff:a.b.c.d` qualifies. A trailing dotted quad is *not* on its own enough: mixed
 * notation is legal for any IPv6 address, so `2001:db8:1:2::192.0.2.1` ends in one while naming
 * a perfectly ordinary /64. Collapsing on the quad alone threw that prefix away and handed the
 * client back the per-request key the /64 rule exists to deny it.
 *
 * IPv4-compatible addresses (`::a.b.c.d`) are deliberately left out. They are deprecated, and
 * the rule that would catch them -- six leading zero hextets -- also catches `::1`, which is
 * loopback and not an IPv4 address at all.
 */
const mappedIpv4 = (hextets: string[]): string | null => {
  const leadingZeros = hextets.slice(0, 5).every((hextet) => Number.parseInt(hextet, 16) === 0);
  if (!leadingZeros || Number.parseInt(hextets[5] ?? "", 16) !== 0xffff) return null;

  const high = Number.parseInt(hextets[6] ?? "0", 16);
  const low = Number.parseInt(hextets[7] ?? "0", 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
};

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

  // Mixed notation is rewritten into plain hextets first, so one expansion handles both forms
  // and the mapped check below judges the whole address rather than its last 32 bits.
  let candidate = address;
  const mixed = address.match(MIXED_NOTATION);
  if (mixed?.[2]) {
    const hextetPair = quadToHextets(mixed[2]);
    if (!hextetPair) return address;
    candidate = `${mixed[1]}${hextetPair}`;
  }

  const hextets = expandIpv6(candidate);
  if (!hextets) return address;

  // An IPv4-mapped address names an IPv4 client, so it collapses to that form rather than
  // earning a second budget alongside the client's plain IPv4 key.
  const mapped = mappedIpv4(hextets);
  if (mapped) return mapped;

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
 * `X-Real-IP` is accepted as a fallback for a proxy that sets only that. Note that a request
 * arriving with *no* forwarded header does not reach `UNKNOWN_CLIENT_KEY`: Next.js fills the
 * header from the socket before a route handler sees it, so such a request is keyed by its
 * socket address. The shared bucket catches a present-but-empty header, and exists so that even
 * then the ceiling applies rather than lapsing.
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

type FailureWindow = { windowStart: number; failures: number };

export type AddressBudget = { exhausted: false } | { exhausted: true; retryAfterSeconds: number };

export type AddressLimiter = {
  /**
   * Report whether this client has already spent its budget.
   *
   * Read-only: it never opens or extends a window, so a client that stops failing stops being
   * tracked when its window lapses. The caller records a failure only once it has one.
   */
  budget: (key: string, now: number) => AddressBudget;
  /** Charge one failed attempt, opening a window or restarting a lapsed one as needed. */
  record: (key: string, now: number) => void;
  /** Drop all state. For tests, which must not inherit counters from each other. */
  reset: () => void;
  /**
   * How many clients are tracked right now. Exported for the capacity tests, which otherwise
   * cannot tell a ceiling that holds from one that was never applied -- which is exactly how the
   * first version of those tests passed with eviction deleted.
   */
  size: () => number;
};

export type AddressLimiterOptions = {
  /** Names the instance in its saturation log, as `${name}_saturated`. */
  name: string;
  windowMs: number;
  /** Failures per client per window before `budget` reports exhausted. */
  max: number;
  /** Distinct clients tracked at once. A bound on memory, not on policy. */
  maxTracked: number;
};

/**
 * Build an independent per-address failure limiter.
 *
 * Each instance owns its own window map, sweep clock and saturation report, so two limiters
 * (this one for `/api/mcp`, another for OAuth registration) never share a count or a budget.
 */
export const createAddressLimiter = (options: AddressLimiterOptions): AddressLimiter => {
  const { name, windowMs, max, maxTracked } = options;

  const windows = new Map<string, FailureWindow>();
  let lastSweepAt = 0;
  let lastSaturationReportAt = 0;
  let untrackedSinceReport = 0;

  const hasLapsed = (window: FailureWindow, now: number): boolean =>
    now - window.windowStart >= windowMs;

  const budget = (key: string, now: number): AddressBudget => {
    const window = windows.get(key);
    if (!window || hasLapsed(window, now)) return { exhausted: false };
    if (window.failures < max) return { exhausted: false };

    const resetsAt = window.windowStart + windowMs;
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
   *
   * It is reported rather than suffered in silence, at most once per sweep interval. Whoever keeps
   * the map full gets unmetered 401s from fresh addresses for as long as they keep it up, and a
   * ceiling that has quietly stopped applying looks exactly like one that was never reached.
   */
  const admitNewClient = (now: number): boolean => {
    if (windows.size < maxTracked) return true;

    if (now - lastSweepAt >= SWEEP_INTERVAL_MS) {
      for (const [key, window] of windows) {
        if (hasLapsed(window, now)) windows.delete(key);
      }
      lastSweepAt = now;
    }

    if (windows.size < maxTracked) return true;

    untrackedSinceReport += 1;
    if (now - lastSaturationReportAt >= SWEEP_INTERVAL_MS) {
      console.warn(
        JSON.stringify({
          event: `${name}_saturated`,
          trackedClients: windows.size,
          untrackedSinceReport,
        })
      );
      lastSaturationReportAt = now;
      untrackedSinceReport = 0;
    }

    return false;
  };

  const record = (key: string, now: number): void => {
    const window = windows.get(key);

    if (window) {
      if (hasLapsed(window, now)) {
        // Reusing a slot this key already holds, so capacity is not in question.
        windows.set(key, { windowStart: now, failures: 1 });
        return;
      }
      // Stop counting at the ceiling. The number above it is never read, and letting it climb
      // through a sustained flood is an unbounded integer for no gain.
      if (window.failures < max) window.failures += 1;
      return;
    }

    if (!admitNewClient(now)) return;
    windows.set(key, { windowStart: now, failures: 1 });
  };

  const reset = (): void => {
    windows.clear();
    lastSweepAt = 0;
    lastSaturationReportAt = 0;
    untrackedSinceReport = 0;
  };

  return { budget, record, reset, size: () => windows.size };
};

const mcpAuthThrottle = createAddressLimiter({
  name: "mcp_auth_throttle",
  windowMs: FAILURE_WINDOW_MS,
  max: MAX_FAILURES_PER_WINDOW,
  maxTracked: MAX_TRACKED_CLIENTS,
});

/** Whether this client has already spent its failure budget on `/api/mcp`. See `AddressLimiter`. */
export const authFailureBudget = (key: string, now: number): AddressBudget =>
  mcpAuthThrottle.budget(key, now);

/** Charge one failed `/api/mcp` authentication attempt. */
export const recordAuthFailure = (key: string, now: number): void =>
  mcpAuthThrottle.record(key, now);

/** Drop all state. For tests, which must not inherit counters from each other. */
export const resetAuthThrottle = (): void => mcpAuthThrottle.reset();

/** How many clients the `/api/mcp` throttle tracks right now. For the capacity tests. */
export const authThrottleSize = (): number => mcpAuthThrottle.size();

export const MCP_AUTH_THROTTLE = {
  windowMs: FAILURE_WINDOW_MS,
  maxFailures: MAX_FAILURES_PER_WINDOW,
  maxTrackedClients: MAX_TRACKED_CLIENTS,
  sweepIntervalMs: SWEEP_INTERVAL_MS,
} as const;
