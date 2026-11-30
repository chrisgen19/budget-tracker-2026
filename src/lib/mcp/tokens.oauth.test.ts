import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetAuthThrottle } from "@/lib/mcp/auth-throttle";

const mocks = vi.hoisted(() => ({ findUnique: vi.fn(), queryRaw: vi.fn() }));

vi.mock("@/lib/prisma", () => ({
  prisma: { mcpToken: { findUnique: mocks.findUnique }, $queryRaw: mocks.queryRaw },
}));

import { authenticateMcpRequest, hashMcpToken } from "@/lib/mcp/tokens";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const HOUR = 3_600_000;

const bearer = (token: string) =>
  new Headers({ "x-forwarded-for": "203.0.113.9", authorization: `Bearer ${token}` });

const row = (token: string, over: Record<string, unknown> = {}) => ({
  id: "token-1",
  userId: "user-1",
  scopes: ["budget:read"],
  source: "MCP",
  tokenHash: hashMcpToken(token),
  revokedAt: null,
  expiresAt: null,
  accessExpiresAt: null,
  ...over,
});

/** Behaves like the unique index: only the row whose `tokenHash` equals the digest is found. */
const store = (record: ReturnType<typeof row>) =>
  mocks.findUnique.mockImplementation(async ({ where }: { where: { tokenHash: string } }) =>
    where.tokenHash === record.tokenHash ? record : null,
  );

beforeEach(() => {
  resetAuthThrottle();
  mocks.findUnique.mockReset();
  mocks.queryRaw.mockReset();
  mocks.queryRaw.mockResolvedValue([{ rate_count: 1, window_start_epoch: NOW.getTime() / 1000 }]);
});

describe("authenticateMcpRequest with OAuth access tokens", () => {
  it("refuses an access token past accessExpiresAt as EXPIRED", async () => {
    store(row("btoa_x", { accessExpiresAt: new Date(NOW.getTime() - 1000) }));
    const result = await authenticateMcpRequest(bearer("btoa_x"), NOW);
    expect(result).toEqual({ ok: false, failure: { reason: "EXPIRED" } });
  });

  it("refuses once the connection deadline passes even if accessExpiresAt is later", async () => {
    store(
      row("btoa_x", {
        accessExpiresAt: new Date(NOW.getTime() + HOUR),
        expiresAt: new Date(NOW.getTime() - 1000),
      }),
    );
    const result = await authenticateMcpRequest(bearer("btoa_x"), NOW);
    expect(result).toEqual({ ok: false, failure: { reason: "EXPIRED" } });
  });

  it("accepts an access token inside its window", async () => {
    store(row("btoa_x", { accessExpiresAt: new Date(NOW.getTime() + HOUR) }));
    const result = await authenticateMcpRequest(bearer("btoa_x"), NOW);
    expect(result.ok).toBe(true);
  });

  it("treats a refresh token presented as a bearer as INVALID", async () => {
    store(row("btoa_x", { refreshTokenHash: hashMcpToken("btor_y"), accessExpiresAt: new Date(NOW.getTime() + HOUR) }));
    const result = await authenticateMcpRequest(bearer("btor_y"), NOW);
    expect(result).toEqual({ ok: false, failure: { reason: "INVALID" } });
    expect(mocks.findUnique.mock.calls[0]?.[0]).toMatchObject({ where: { tokenHash: hashMcpToken("btor_y") } });
  });

  it("still charges the rate limit before refusing an expired access token", async () => {
    store(row("btoa_x", { accessExpiresAt: new Date(NOW.getTime() - 1000) }));
    await authenticateMcpRequest(bearer("btoa_x"), NOW);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
  });

  it("authenticates a static token with no accessExpiresAt as before", async () => {
    store(row("btmcp_static"));
    const result = await authenticateMcpRequest(bearer("btmcp_static"), NOW);
    expect(result).toMatchObject({ ok: true, tokenId: "token-1", userId: "user-1" });
  });
});
