// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const store = vi.hoisted(() => ({ tokens: [] as Record<string, unknown>[] }));
const mocks = vi.hoisted(() => ({ findClient: vi.fn() }));

vi.mock("@/lib/prisma", () => {
  const client = {
    mcpToken: {
      findFirst: async ({ where }: { where: { oauthClientId: string; OR: Record<string, string>[] } }) =>
        store.tokens.find(
          (r) => r.oauthClientId === where.oauthClientId && where.OR.some((alt) => Object.entries(alt).every(([k, v]) => r[k] === v)),
        ) ?? null,
      updateMany: async ({ where, data }: { where: { id: string; revokedAt: null }; data: Record<string, unknown> }) => {
        const hits = store.tokens.filter((r) => r.id === where.id && r.revokedAt === null);
        for (const hit of hits) Object.assign(hit, data);
        return { count: hits.length };
      },
    },
  };
  return { prisma: client };
});
vi.mock("@/lib/oauth/clients", () => ({ findClient: mocks.findClient }));

import { sha256Hex } from "@/lib/oauth/secrets";
import { POST } from "./route";

const call = (body: Record<string, string>) =>
  POST(
    new Request("http://localhost/api/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(body),
    }),
  );

const seed = () => {
  store.tokens.push(
    { id: "t1", oauthClientId: "db-a", tokenHash: sha256Hex("btoa_one"), refreshTokenHash: sha256Hex("btor_one"), revokedAt: null },
    { id: "t2", oauthClientId: "db-b", tokenHash: sha256Hex("btoa_two"), refreshTokenHash: sha256Hex("btor_two"), revokedAt: null },
    { id: "t3", oauthClientId: null, tokenHash: sha256Hex("btmcp_static"), refreshTokenHash: null, revokedAt: null },
  );
};
const revoked = (id: string) => store.tokens.find((r) => r.id === id)?.revokedAt !== null;

beforeEach(() => {
  store.tokens = [];
  seed();
  mocks.findClient.mockReset();
  mocks.findClient.mockImplementation(async (id: string) =>
    id === "btoc_a" ? { id: "db-a", clientId: "btoc_a", clientName: "A", redirectUris: [] } : null,
  );
});

describe("POST /api/oauth/revoke", () => {
  it("revokes by access token", async () => {
    const res = await call({ client_id: "btoc_a", token: "btoa_one" });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(revoked("t1")).toBe(true);
  });

  it("revokes by refresh token", async () => {
    const res = await call({ client_id: "btoc_a", token: "btor_one", token_type_hint: "refresh_token" });
    expect(res.status).toBe(200);
    expect(revoked("t1")).toBe(true);
  });

  it("answers 200 and changes nothing for an unknown token", async () => {
    const res = await call({ client_id: "btoc_a", token: "btoa_nope" });
    expect(res.status).toBe(200);
    expect(store.tokens.every((r) => r.revokedAt === null)).toBe(true);
  });

  it("answers 200 and changes nothing for another client's token", async () => {
    const res = await call({ client_id: "btoc_a", token: "btoa_two" });
    expect(res.status).toBe(200);
    expect(revoked("t2")).toBe(false);
  });

  it("never revokes a static token", async () => {
    const res = await call({ client_id: "btoc_a", token: "btmcp_static" });
    expect(res.status).toBe(200);
    expect(revoked("t3")).toBe(false);
  });

  it("answers 200 and changes nothing when token is missing", async () => {
    const res = await call({ client_id: "btoc_a" });
    expect(res.status).toBe(200);
    expect(store.tokens.every((r) => r.revokedAt === null)).toBe(true);
  });

  it("answers 401 invalid_client for an unknown client_id", async () => {
    const res = await call({ client_id: "btoc_zzz", token: "btoa_one" });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: "invalid_client" });
    expect(revoked("t1")).toBe(false);
  });

  it("answers 400 invalid_request without client_id", async () => {
    const res = await call({ token: "btoa_one" });
    expect(res.status).toBe(400);
  });

  it("answers 500 server_error on a thrown error, logging no message text", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.findClient.mockRejectedValue(new Error("secret query arg"));
    const res = await call({ client_id: "btoc_a", token: "btoa_one" });
    expect(res.status).toBe(500);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(JSON.parse(line)).toEqual({ event: "oauth_revoke_failed", name: "Error" });
    expect(line).not.toContain("secret query arg");
    warn.mockRestore();
  });
});
