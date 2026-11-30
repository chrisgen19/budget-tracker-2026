import { beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_AUTH_THROTTLE, resetAuthThrottle } from "@/lib/mcp/auth-throttle";

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(),
  queryRaw: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { mcpToken: { findUnique: mocks.findUnique }, $queryRaw: mocks.queryRaw },
}));

import { authenticateMcpRequest, hashMcpToken } from "@/lib/mcp/tokens";

const NOW = new Date("2026-11-30T00:00:00.000Z");
const GOOD_TOKEN = "btmcp_good";
const CLIENT = "203.0.113.7";

/** Headers as Traefik forwards them: the real client appended to whatever the caller sent. */
const headers = (overrides: Record<string, string> = {}) =>
  new Headers({ "x-forwarded-for": CLIENT, ...overrides });

const withToken = (token: string, forwardedFor = CLIENT) =>
  new Headers({ "x-forwarded-for": forwardedFor, authorization: `Bearer ${token}` });

/** The row the good token resolves to, with a rate-limit window that has room in it. */
const liveTokenRow = () => ({
  id: "token-1",
  userId: "user-1",
  scopes: ["budget:read"],
  source: "MCP",
  tokenHash: hashMcpToken(GOOD_TOKEN),
  revokedAt: null,
  expiresAt: null,
});

/** Burn the whole failure budget for one address using credential-less requests. */
const exhaustBudget = async (forwardedFor = CLIENT) => {
  for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures; attempt += 1) {
    const result = await authenticateMcpRequest(new Headers({ "x-forwarded-for": forwardedFor }), NOW);
    expect(result.ok).toBe(false);
  }
};

beforeEach(() => {
  resetAuthThrottle();
  mocks.findUnique.mockReset();
  mocks.queryRaw.mockReset();
  mocks.queryRaw.mockResolvedValue([
    { rate_count: 1, window_start_epoch: NOW.getTime() / 1000 },
  ]);
});

describe("authenticateMcpRequest throttling", () => {
  it("still reports MISSING while the budget has room", async () => {
    const result = await authenticateMcpRequest(headers(), NOW);
    expect(result).toEqual({ ok: false, failure: { reason: "MISSING" } });
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("still reports INVALID while the budget has room", async () => {
    mocks.findUnique.mockResolvedValue(null);

    const result = await authenticateMcpRequest(withToken("btmcp_nope"), NOW);
    expect(result).toEqual({ ok: false, failure: { reason: "INVALID" } });
  });

  it("turns a credential-less flood into RATE_LIMITED once the budget is spent", async () => {
    await exhaustBudget();

    const result = await authenticateMcpRequest(headers(), NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.reason).toBe("RATE_LIMITED");
  });

  /** The point of the branch order: a refusal past the budget costs no database work. */
  it("refuses a credential-less request past the budget without touching the database", async () => {
    await exhaustBudget();
    mocks.findUnique.mockClear();

    await authenticateMcpRequest(headers(), NOW);
    expect(mocks.findUnique).not.toHaveBeenCalled();
  });

  it("turns an unknown-credential flood into RATE_LIMITED once the budget is spent", async () => {
    mocks.findUnique.mockResolvedValue(null);
    for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures; attempt += 1) {
      await authenticateMcpRequest(withToken("btmcp_nope"), NOW);
    }

    const result = await authenticateMcpRequest(withToken("btmcp_nope"), NOW);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.reason).toBe("RATE_LIMITED");
  });

  it("carries a Retry-After a client can back off on", async () => {
    await exhaustBudget();

    const result = await authenticateMcpRequest(headers(), NOW);
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.reason !== "RATE_LIMITED") return;
    expect(result.failure.retryAfterSeconds).toBe(MCP_AUTH_THROTTLE.windowMs / 1000);
  });

  /** The route renders a different message per scope, so the wrong one misdirects a client. */
  it("marks the refusal as the client ceiling, not the token one", async () => {
    await exhaustBudget();

    const result = await authenticateMcpRequest(headers(), NOW);
    expect(result.ok).toBe(false);
    if (result.ok || result.failure.reason !== "RATE_LIMITED") return;
    expect(result.failure.scope).toBe("client");
  });

  /**
   * The case that decided the design. A working token and the looping client shared one NAT
   * address during the incident this guards against, so a budget charged per request rather than
   * per failure would have taken the user's own client down with the flood.
   */
  it("still authenticates a valid token from an address whose budget is spent", async () => {
    await exhaustBudget();
    mocks.findUnique.mockResolvedValue(liveTokenRow());

    const result = await authenticateMcpRequest(withToken(GOOD_TOKEN), NOW);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.userId).toBe("user-1");
  });

  it("does not spend the budget on requests that succeed", async () => {
    mocks.findUnique.mockResolvedValue(liveTokenRow());
    for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures + 5; attempt += 1) {
      const ok = await authenticateMcpRequest(withToken(GOOD_TOKEN), NOW);
      expect(ok.ok).toBe(true);
    }

    const result = await authenticateMcpRequest(headers(), NOW);
    expect(result).toEqual({ ok: false, failure: { reason: "MISSING" } });
  });

  /** Forging a leading forwarded entry must not buy a fresh budget. */
  it("meters a flood that rewrites the leading X-Forwarded-For entry as one client", async () => {
    for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures; attempt += 1) {
      await authenticateMcpRequest(
        new Headers({ "x-forwarded-for": `10.0.0.${attempt}, ${CLIENT}` }),
        NOW
      );
    }

    const result = await authenticateMcpRequest(
      new Headers({ "x-forwarded-for": `10.0.0.99, ${CLIENT}` }),
      NOW
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.failure.reason).toBe("RATE_LIMITED");
  });

  it("leaves another address unthrottled", async () => {
    await exhaustBudget();

    const result = await authenticateMcpRequest(
      new Headers({ "x-forwarded-for": "198.51.100.4" }),
      NOW
    );
    expect(result).toEqual({ ok: false, failure: { reason: "MISSING" } });
  });

  it("lets the client back in once the window lapses", async () => {
    await exhaustBudget();

    const later = new Date(NOW.getTime() + MCP_AUTH_THROTTLE.windowMs);
    const result = await authenticateMcpRequest(headers(), later);
    expect(result).toEqual({ ok: false, failure: { reason: "MISSING" } });
  });

  /**
   * The budget must be read after the lookup, never carried across it. With a snapshot taken
   * before `findUnique`, a burst of 200 concurrent unknown-token requests each saw an open
   * budget and each answered 401: 200 attempts against a ceiling of 20, measured.
   */
  it("holds the ceiling against a concurrent burst of unknown tokens", async () => {
    // Resolve on a later tick, the way a real query does, so every request in the burst is
    // suspended at the await together.
    mocks.findUnique.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(null), 5))
    );

    const BURST = 200;
    const results = await Promise.all(
      Array.from({ length: BURST }, () => authenticateMcpRequest(withToken("btmcp_nope"), NOW))
    );
    const reasons = results.map((result) => (result.ok ? "OK" : result.failure.reason));

    expect(reasons.filter((reason) => reason === "INVALID")).toHaveLength(
      MCP_AUTH_THROTTLE.maxFailures
    );
    expect(reasons.filter((reason) => reason === "RATE_LIMITED")).toHaveLength(
      BURST - MCP_AUTH_THROTTLE.maxFailures
    );
  });

  /** A revoked or expired token is charged to the per-token limiter, not to this one. */
  it("leaves the revoked branch to the per-token limiter", async () => {
    mocks.findUnique.mockResolvedValue({ ...liveTokenRow(), revokedAt: new Date("2026-01-01") });

    for (let attempt = 0; attempt < MCP_AUTH_THROTTLE.maxFailures + 1; attempt += 1) {
      const result = await authenticateMcpRequest(withToken(GOOD_TOKEN), NOW);
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.failure.reason).toBe("REVOKED");
    }
  });
});
