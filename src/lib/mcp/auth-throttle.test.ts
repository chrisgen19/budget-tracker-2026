import { beforeEach, describe, expect, it } from "vitest";
import {
  authFailureBudget,
  authThrottleSize,
  MCP_AUTH_THROTTLE,
  readClientKey,
  recordAuthFailure,
  resetAuthThrottle,
  UNKNOWN_CLIENT_KEY,
} from "@/lib/mcp/auth-throttle";

const T0 = 1_700_000_000_000;

/** Spend the whole budget for one client, so the next failure is refused. */
const exhaust = (key: string, now = T0) => {
  for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures; attempt += 1) {
    recordAuthFailure(key, now);
  }
};

beforeEach(() => {
  resetAuthThrottle();
});

describe("readClientKey", () => {
  /**
   * The rightmost entry is the one the proxy appended and therefore the only one it vouches for.
   * Reading the leftmost -- the usual convention, and what this deliberately does not do -- lets
   * a caller forge a new address per request and never meet the ceiling.
   */
  it("takes the last X-Forwarded-For entry, not the first", () => {
    const headers = new Headers({ "x-forwarded-for": "9.9.9.9, 203.0.113.7" });
    expect(readClientKey(headers)).toBe("203.0.113.7");
  });

  it("meters a client that forges a different leading entry each time as one client", () => {
    const first = readClientKey(new Headers({ "x-forwarded-for": "1.1.1.1, 203.0.113.7" }));
    const second = readClientKey(new Headers({ "x-forwarded-for": "2.2.2.2, 203.0.113.7" }));
    expect(first).toBe(second);
  });

  it("handles a single-entry header and surrounding whitespace", () => {
    expect(readClientKey(new Headers({ "x-forwarded-for": "  203.0.113.7  " }))).toBe(
      "203.0.113.7"
    );
  });

  it("falls back to X-Real-IP when no forwarded chain is present", () => {
    expect(readClientKey(new Headers({ "x-real-ip": "203.0.113.9" }))).toBe("203.0.113.9");
  });

  it("prefers the forwarded chain over X-Real-IP", () => {
    const headers = new Headers({
      "x-forwarded-for": "203.0.113.7",
      "x-real-ip": "203.0.113.9",
    });
    expect(readClientKey(headers)).toBe("203.0.113.7");
  });

  /**
   * The /64 is the smallest block a client is routinely delegated, and many get a /56 or /48.
   * Keying on all 128 bits lets one client change the low half per request and meet a fresh
   * budget every time, which is no ceiling at all.
   */
  it("collapses IPv6 addresses to their /64 prefix", () => {
    const first = readClientKey(new Headers({ "x-forwarded-for": "2001:db8:1234:5678::1" }));
    const second = readClientKey(
      new Headers({ "x-forwarded-for": "2001:db8:1234:5678:aaaa:bbbb:cccc:dddd" })
    );

    expect(first).toBe("2001:db8:1234:5678");
    expect(second).toBe(first);
  });

  it("keeps different /64s apart", () => {
    const first = readClientKey(new Headers({ "x-forwarded-for": "2001:db8:1234:5678::1" }));
    const second = readClientKey(new Headers({ "x-forwarded-for": "2001:db8:1234:9999::1" }));
    expect(first).not.toBe(second);
  });

  it("expands a compressed prefix the same way however it is written", () => {
    expect(readClientKey(new Headers({ "x-forwarded-for": "2001:db8::1" }))).toBe("2001:db8:0:0");
    expect(readClientKey(new Headers({ "x-forwarded-for": "2001:0db8:0000:0000::1" }))).toBe(
      "2001:db8:0:0"
    );
    expect(readClientKey(new Headers({ "x-forwarded-for": "::1" }))).toBe("0:0:0:0");
  });

  /** One client must not hold two budgets by switching representation. */
  it("collapses an IPv4-mapped address to its IPv4 form", () => {
    expect(readClientKey(new Headers({ "x-forwarded-for": "::ffff:203.0.113.7" }))).toBe(
      "203.0.113.7"
    );
    expect(readClientKey(new Headers({ "x-forwarded-for": "203.0.113.7" }))).toBe("203.0.113.7");
  });

  it("strips a port and a zone id", () => {
    expect(readClientKey(new Headers({ "x-forwarded-for": "203.0.113.7:51324" }))).toBe(
      "203.0.113.7"
    );
    expect(readClientKey(new Headers({ "x-forwarded-for": "[2001:db8:1:2::1]:443" }))).toBe(
      "2001:db8:1:2"
    );
    expect(readClientKey(new Headers({ "x-forwarded-for": "fe80::1%eth0" }))).toBe("fe80:0:0:0");
  });

  /** An unparseable value is still a stable identifier, so it buckets rather than escaping. */
  it("passes through anything that is not an address", () => {
    expect(readClientKey(new Headers({ "x-forwarded-for": "not-an-address" }))).toBe(
      "not-an-address"
    );
    expect(readClientKey(new Headers({ "x-forwarded-for": "2001:db8:::1" }))).toBe("2001:db8:::1");
  });

  /** A shared bucket, never an exemption: a proxy that stops forwarding must not unmeter it. */
  it("buckets a request with no address headers rather than skipping the limit", () => {
    expect(readClientKey(new Headers())).toBe(UNKNOWN_CLIENT_KEY);
    expect(readClientKey(new Headers({ "x-forwarded-for": "  ,  " }))).toBe(UNKNOWN_CLIENT_KEY);
    expect(readClientKey(new Headers({ "x-real-ip": "   " }))).toBe(UNKNOWN_CLIENT_KEY);
  });
});

describe("authFailureBudget", () => {
  it("is open for a client that has never failed", () => {
    expect(authFailureBudget("203.0.113.7", T0)).toEqual({ exhausted: false });
  });

  it("stays open for the whole budget and closes on the attempt after it", () => {
    const key = "203.0.113.7";
    for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures; attempt += 1) {
      expect(authFailureBudget(key, T0).exhausted).toBe(false);
      recordAuthFailure(key, T0);
    }
    expect(authFailureBudget(key, T0).exhausted).toBe(true);
  });

  it("reports a Retry-After covering the rest of the window", () => {
    const key = "203.0.113.7";
    exhaust(key, T0);

    const budget = authFailureBudget(key, T0 + 60_000);
    expect(budget.exhausted).toBe(true);
    if (!budget.exhausted) return;
    expect(budget.retryAfterSeconds).toBe((MCP_AUTH_THROTTLE.windowMs - 60_000) / 1000);
  });

  /** `Retry-After: 0` reads as "now", which is how a refusal turns back into the loop it refused. */
  it("never reports a Retry-After below one second", () => {
    const key = "203.0.113.7";
    exhaust(key, T0);

    const budget = authFailureBudget(key, T0 + MCP_AUTH_THROTTLE.windowMs - 1);
    expect(budget.exhausted).toBe(true);
    if (!budget.exhausted) return;
    expect(budget.retryAfterSeconds).toBe(1);
  });

  it("reopens once the window lapses", () => {
    const key = "203.0.113.7";
    exhaust(key, T0);

    expect(authFailureBudget(key, T0 + MCP_AUTH_THROTTLE.windowMs - 1).exhausted).toBe(true);
    expect(authFailureBudget(key, T0 + MCP_AUTH_THROTTLE.windowMs).exhausted).toBe(false);
  });

  it("starts a fresh window on the first failure after one lapses", () => {
    const key = "203.0.113.7";
    exhaust(key, T0);

    const later = T0 + MCP_AUTH_THROTTLE.windowMs;
    recordAuthFailure(key, later);
    expect(authFailureBudget(key, later).exhausted).toBe(false);

    exhaust(key, later);
    expect(authFailureBudget(key, later).exhausted).toBe(true);
  });

  it("meters each client separately", () => {
    exhaust("203.0.113.7", T0);

    expect(authFailureBudget("203.0.113.7", T0).exhausted).toBe(true);
    expect(authFailureBudget("203.0.113.8", T0).exhausted).toBe(false);
  });

  /** Reading must not extend a window, or a client polling its own refusal never recovers. */
  it("does not open or extend a window by being read", () => {
    const key = "203.0.113.7";
    exhaust(key, T0);

    for (let at = T0; at < T0 + MCP_AUTH_THROTTLE.windowMs; at += 60_000) {
      authFailureBudget(key, at);
    }
    expect(authFailureBudget(key, T0 + MCP_AUTH_THROTTLE.windowMs).exhausted).toBe(false);
  });
});

describe("tracked client ceiling", () => {
  /** Spray one failure each from `count` distinct addresses, none repeating. */
  const spray = (count: number, now: number) => {
    for (let client = 0; client < count; client += 1) {
      recordAuthFailure(`10.${(client >> 16) & 255}.${(client >> 8) & 255}.${client & 255}`, now);
    }
  };

  it("keeps the map at or below the ceiling", () => {
    spray(MCP_AUTH_THROTTLE.maxTrackedClients + 500, T0);
    expect(authThrottleSize()).toBeLessThanOrEqual(MCP_AUTH_THROTTLE.maxTrackedClients);
  });

  /**
   * The property an eviction policy has to preserve, and the one "evict the oldest" destroys.
   * The oldest window belongs to whoever started failing first, which is the flooder, so
   * spraying cheap addresses bought it a fresh budget. Measured at 0 of 20 before the fix.
   */
  it("does not return an exhausted client to a fresh budget when the map fills", () => {
    const flooder = "203.0.113.7";
    exhaust(flooder, T0);
    expect(authFailureBudget(flooder, T0).exhausted).toBe(true);

    spray(MCP_AUTH_THROTTLE.maxTrackedClients, T0 + 1);

    expect(authFailureBudget(flooder, T0 + 1).exhausted).toBe(true);
  });

  /** Saturation stops metering *new* addresses. Stated so a change to it is deliberate. */
  it("leaves a new client untracked while saturated rather than displacing a live one", () => {
    spray(MCP_AUTH_THROTTLE.maxTrackedClients, T0);

    const latecomer = "203.0.113.9";
    exhaust(latecomer, T0);

    expect(authFailureBudget(latecomer, T0).exhausted).toBe(false);
    expect(authThrottleSize()).toBe(MCP_AUTH_THROTTLE.maxTrackedClients);
  });

  it("reclaims capacity once windows lapse", () => {
    spray(MCP_AUTH_THROTTLE.maxTrackedClients, T0);

    // Past the window, so every sprayed entry is dead, and past the sweep interval, so a
    // saturated map is allowed to collect them.
    const later = T0 + MCP_AUTH_THROTTLE.windowMs + MCP_AUTH_THROTTLE.sweepIntervalMs;
    const latecomer = "203.0.113.9";
    exhaust(latecomer, later);

    expect(authFailureBudget(latecomer, later).exhausted).toBe(true);
  });

  /** A key already holding a slot restarts its own window; capacity is not in question. */
  it("lets a tracked client restart its window even while saturated", () => {
    const tracked = "10.0.0.0";
    spray(MCP_AUTH_THROTTLE.maxTrackedClients, T0);

    const later = T0 + MCP_AUTH_THROTTLE.windowMs;
    exhaust(tracked, later);

    expect(authFailureBudget(tracked, later).exhausted).toBe(true);
  });
});
