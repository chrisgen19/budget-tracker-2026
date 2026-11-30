import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthUserId: vi.fn(),
  findUnique: vi.fn(),
  clientUpdate: vi.fn(),
  codeCreate: vi.fn(),
  userUpdate: vi.fn(),
}));

vi.mock("@/lib/session", () => ({ getAuthUserId: mocks.getAuthUserId }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    oAuthClient: { findUnique: mocks.findUnique, update: mocks.clientUpdate },
    oAuthAuthorizationCode: { create: mocks.codeCreate },
    user: { update: mocks.userUpdate },
  },
}));

import { signConsent } from "@/lib/oauth/consent-csrf";
import type { AuthorizeParams } from "@/lib/oauth/authorize-request";
import { POST } from "./route";

const HOSTED = "https://claude.ai/api/mcp/auth_callback";
const params: AuthorizeParams = {
  clientId: "btoc_abc",
  redirectUri: HOSTED,
  state: "st",
  codeChallenge: "c".repeat(43),
  codeChallengeMethod: "S256",
  scope: null,
  resource: null,
};

const post = (over: Record<string, unknown> = {}, p: AuthorizeParams = params) =>
  POST(
    new Request("http://localhost/api/oauth/authorize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        params: p,
        csrf: signConsent("u1", p),
        decision: "allow",
        scopes: ["transactions:read"],
        expiresInDays: 90,
        ...over,
      }),
    }),
  );

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_URL", "https://budget.test");
  vi.stubEnv("NEXTAUTH_SECRET", "test-secret");
  for (const m of Object.values(mocks)) m.mockReset();
  mocks.getAuthUserId.mockResolvedValue("u1");
  mocks.findUnique.mockResolvedValue({
    id: "row1",
    clientId: "btoc_abc",
    clientName: "Claude",
    redirectUris: [HOSTED],
  });
  mocks.codeCreate.mockResolvedValue({});
  mocks.clientUpdate.mockResolvedValue({});
  vi.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/oauth/authorize", () => {
  it("answers 401 SESSION_EXPIRED with no session", async () => {
    mocks.getAuthUserId.mockResolvedValue(
      NextResponse.json({ error: "Unauthorized" }, { status: 401 }),
    );
    const res = await post();
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({ error: "SESSION_EXPIRED" });
  });

  it("answers an oversized body with 413 INVALID_REQUEST, uncached", async () => {
    const res = await post({ padding: "x".repeat(9000) });
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "INVALID_REQUEST" });
  });

  it("refuses a bad CSRF token with 403", async () => {
    expect((await post({ csrf: "deadbeef" })).status).toBe(403);
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("re-validates params: a tampered redirectUri is refused", async () => {
    const tampered = { ...params, redirectUri: "https://evil.test/cb" };
    const res = await post({}, tampered);
    expect(res.status).toBe(400);
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("refuses empty scopes", async () => {
    expect((await post({ scopes: [] })).status).toBe(400);
  });

  it("refuses a write scope with Never", async () => {
    expect((await post({ scopes: ["transactions:write"], expiresInDays: null })).status).toBe(400);
  });

  it("refuses an expiry that is not an offered option", async () => {
    expect((await post({ expiresInDays: 7 })).status).toBe(400);
  });

  it("stores duplicate scopes once", async () => {
    await post({ scopes: ["transactions:read", "transactions:read"] });
    expect(mocks.codeCreate.mock.calls[0][0].data.scopes).toEqual(["transactions:read"]);
  });

  it("deny redirects with access_denied, state and iss", async () => {
    const res = await post({ decision: "deny" });
    expect(res.status).toBe(200);
    const url = new URL((await res.json()).redirectTo);
    expect(url.origin + url.pathname).toBe(HOSTED);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("iss")).toBe("https://budget.test");
    expect(mocks.codeCreate).not.toHaveBeenCalled();
  });

  it("allow issues a code, stamps lastAuthorizedAt and never writes users", async () => {
    const res = await post();
    expect(res.status).toBe(200);
    const url = new URL((await res.json()).redirectTo);
    expect(url.searchParams.get("code")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(url.searchParams.get("state")).toBe("st");
    expect(url.searchParams.get("iss")).toBe("https://budget.test");
    expect(mocks.codeCreate.mock.calls[0][0].data).toMatchObject({
      userId: "u1",
      redirectUri: HOSTED,
      scopes: ["transactions:read"],
      expiryDays: 90,
    });
    expect(mocks.clientUpdate.mock.calls[0][0].data.lastAuthorizedAt).toBeInstanceOf(Date);
    expect(mocks.userUpdate).not.toHaveBeenCalled();
  });

  it("answers 500 SERVER_ERROR on a thrown Prisma error, logging no message text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.codeCreate.mockRejectedValue(
      Object.assign(new Error("Unique constraint failed on btoc_secret"), { name: "PrismaClientKnownRequestError", code: "P2002" }),
    );
    const res = await post();
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({ error: "SERVER_ERROR" });
    const line = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({ event: "oauth_authorize_failed", name: "PrismaClientKnownRequestError", code: "P2002" });
    expect(line).not.toContain("btoc_secret");
  });
});
