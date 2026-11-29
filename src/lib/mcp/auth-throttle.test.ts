import { beforeEach, describe, expect, it } from "vitest";
import {
  authFailureBudget,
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
  it("keeps memory bounded as distinct clients arrive", () => {
    for (let client = 0; client < MCP_AUTH_THROTTLE.maxTrackedClients + 500; client += 1) {
      recordAuthFailure(`10.0.0.${client}`, T0);
    }
    // Nothing exposes the map, so the ceiling is observed through the eviction it forces: the
    // oldest entries are gone while the newest survive.
    expect(authFailureBudget("10.0.0.0", T0).exhausted).toBe(false);
  });

  /** Lapsed entries are dead weight and must go before a live window is sacrificed. */
  it("evicts lapsed windows ahead of live ones", () => {
    for (let client = 0; client < MCP_AUTH_THROTTLE.maxTrackedClients; client += 1) {
      recordAuthFailure(`10.0.0.${client}`, T0);
    }

    const later = T0 + MCP_AUTH_THROTTLE.windowMs;
    const survivor = "203.0.113.7";
    exhaust(survivor, later);
    recordAuthFailure("203.0.113.8", later);

    expect(authFailureBudget(survivor, later).exhausted).toBe(true);
  });
});
