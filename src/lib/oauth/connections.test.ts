// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

type TokenRow = Record<string, unknown> & { id: string };
const store = vi.hoisted(() => ({ tokens: [] as Record<string, unknown>[], codes: [] as Record<string, unknown>[] }));
const tokens = () => store.tokens as TokenRow[];

/** The `where` subset these functions use: equality, `{ gt }` on dates, and `OR`. */
const matches = (row: Record<string, unknown>, where: Record<string, unknown>): boolean =>
  Object.entries(where).every(([k, v]) => {
    if (k === "OR") return (v as Record<string, unknown>[]).some((alt) => matches(row, alt));
    if (v && typeof v === "object" && "gt" in v) {
      const cell = row[k];
      return cell instanceof Date && cell > (v as { gt: Date }).gt;
    }
    return row[k] === v;
  });

/** Yield once so two concurrent callers interleave the way two requests would. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

vi.mock("@/lib/prisma", () => {
  const client = {
    mcpToken: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        await tick();
        const row = { id: `t${store.tokens.length}`, revokedAt: null, refreshedAt: null, previousRefreshTokenHash: null, ...data };
        store.tokens.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: Record<string, unknown> }) => {
        await tick();
        return store.tokens.find((r) => matches(r, where)) ?? null;
      },
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        await tick();
        return store.tokens.find((r) => matches(r, where)) ?? null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        await tick();
        const hits = store.tokens.filter((r) => matches(r, where));
        for (const hit of hits) Object.assign(hit, data);
        return { count: hits.length };
      },
    },
    oAuthAuthorizationCode: {
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = store.codes.find((c) => c.id === where.id);
        if (!row) throw new Error("no code");
        Object.assign(row, data);
        return row;
      },
    },
    $transaction: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> => fn(client),
  };
  return { prisma: client };
});

import {
  accessDeadline,
  connectionName,
  createConnection,
  revokeConnection,
  rotateConnection,
} from "@/lib/oauth/connections";
import { prisma } from "@/lib/prisma";
import { sha256Hex } from "@/lib/oauth/secrets";

const T0 = new Date("2026-11-30T00:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const DAY = 86_400_000;

const base = {
  userId: "u1",
  clientDbId: "c1",
  clientName: "Claude",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  scopes: ["budget:read" as const, "transactions:read" as const],
  expiryDays: 30 as number | null,
  now: T0,
};

beforeEach(() => {
  store.tokens = [];
  store.codes = [{ id: "code1", issuedTokenId: null }];
});

describe("connectionName", () => {
  it("adds (localhost) for a loopback return address only", () => {
    expect(connectionName("Claude Code", "http://localhost:4022/callback")).toBe("Claude Code (localhost)");
    expect(connectionName("Claude", "https://claude.ai/api/mcp/auth_callback")).toBe("Claude");
  });
});

describe("accessDeadline", () => {
  it("is an hour when the connection never expires", () => {
    expect(accessDeadline(T0, null)).toEqual({ accessExpiresAt: at(3_600_000), expiresIn: 3600 });
  });

  it("is capped at the connection deadline (10 minutes left gives 600)", () => {
    expect(accessDeadline(T0, at(600_000))).toEqual({ accessExpiresAt: at(600_000), expiresIn: 600 });
  });
});

describe("createConnection", () => {
  it("stores an MCP-source OAuth row keyed by the access token, and records it on the code", async () => {
    const out = await createConnection({ ...base, codeId: "code1" });
    expect(out.accessToken).toMatch(/^btoa_/);
    expect(out.refreshToken).toMatch(/^btor_/);
    expect(out.expiresIn).toBe(3600);
    const row = tokens()[0];
    expect(row).toMatchObject({
      userId: "u1",
      name: "Claude",
      source: "MCP",
      oauthClientId: "c1",
      tokenHash: sha256Hex(out.accessToken),
      refreshTokenHash: sha256Hex(out.refreshToken),
      prefix: out.accessToken.slice(0, 11),
      scopes: base.scopes,
      accessExpiresAt: at(3_600_000),
      expiresAt: at(30 * DAY),
    });
    expect(store.codes[0].issuedTokenId).toBe(out.tokenId);
  });

  it("stores a null deadline for Never", async () => {
    await createConnection({ ...base, expiryDays: null });
    expect(tokens()[0].expiresAt).toBeNull();
  });
});

describe("rotateConnection", () => {
  it("returns a new pair, rewrites the prefix, and the old refresh token then fails", async () => {
    const first = await createConnection(base);
    const now = at(1000);
    const next = await rotateConnection(first.refreshToken, "c1", now);
    if (next.status !== "ok") throw new Error(next.status);
    expect(next.accessToken).toMatch(/^btoa_/);
    expect(next.refreshToken).not.toBe(first.refreshToken);
    expect(next.scopes).toEqual(base.scopes);
    const row = tokens()[0];
    expect(row.tokenHash).toBe(sha256Hex(next.accessToken));
    expect(row.prefix).toBe(next.accessToken.slice(0, 11));
    expect(row.previousRefreshTokenHash).toBe(sha256Hex(first.refreshToken));
    expect(row.refreshedAt).toEqual(now);
    expect(await rotateConnection(first.refreshToken, "c1", at(2000))).toEqual({
      status: "invalid_grant",
      charge: false,
    });
    expect(row.revokedAt).toBeNull();
  });

  it("caps the access token at the connection deadline (Review Focus 5)", async () => {
    const first = await createConnection(base);
    const late = at(30 * DAY - 600_000);
    const next = await rotateConnection(first.refreshToken, "c1", late);
    expect(next).toMatchObject({ status: "ok", expiresIn: 600 });
    expect(tokens()[0].accessExpiresAt).toEqual(at(30 * DAY));
  });

  it("leaves the row live for an old token within 60 s, and revokes after", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = await createConnection(base);
    await rotateConnection(first.refreshToken, "c1", at(0));
    expect(await rotateConnection(first.refreshToken, "c1", at(60_000))).toEqual({
      status: "invalid_grant",
      charge: false,
    });
    expect(tokens()[0].revokedAt).toBeNull();
    expect(warn).not.toHaveBeenCalled();

    expect(await rotateConnection(first.refreshToken, "c1", at(61_000))).toEqual({
      status: "invalid_grant",
      charge: false,
    });
    expect(tokens()[0].revokedAt).toEqual(at(61_000));
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toContain("oauth_refresh_reuse_revoked");
    expect(line).not.toContain(first.refreshToken);
    warn.mockRestore();
  });

  it("lets exactly one of two concurrent refreshes win, and the row stays live (Review Focus 4)", async () => {
    const first = await createConnection(base);
    const results = await Promise.all([
      rotateConnection(first.refreshToken, "c1", at(5000)),
      rotateConnection(first.refreshToken, "c1", at(5000)),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual(["invalid_grant", "ok"]);
    expect(results.find((r) => r.status === "invalid_grant")).toEqual({ status: "invalid_grant", charge: false });
    expect(tokens()[0].revokedAt).toBeNull();
    const winner = results.find((r) => r.status === "ok");
    if (winner?.status !== "ok") throw new Error("no winner");
    expect(tokens()[0].tokenHash).toBe(sha256Hex(winner.accessToken));
  });

  it("keys the rotation on the old hash, live rows only, and the deadline (defence in depth)", async () => {
    const first = await createConnection(base);
    const spy = vi.spyOn(prisma.mcpToken, "updateMany");
    const now = at(1000);
    await rotateConnection(first.refreshToken, "c1", now);
    expect(spy.mock.calls[0]?.[0]?.where).toEqual({
      id: "t0",
      refreshTokenHash: sha256Hex(first.refreshToken),
      revokedAt: null,
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    });
    spy.mockRestore();
  });

  it("charges a refresh token that matches no row at all", async () => {
    expect(await rotateConnection("btor_nothing", "c1", T0)).toEqual({ status: "invalid_grant", charge: true });
  });

  it("refuses a revoked row or one past its deadline without charging", async () => {
    const a = await createConnection(base);
    await revokeConnection(tokens()[0].id, at(1));
    expect(await rotateConnection(a.refreshToken, "c1", at(2))).toEqual({ status: "invalid_grant", charge: false });

    const b = await createConnection(base);
    expect(await rotateConnection(b.refreshToken, "c1", at(30 * DAY + 1))).toEqual({
      status: "invalid_grant",
      charge: false,
    });
  });

  it("refuses another client's connection", async () => {
    const a = await createConnection(base);
    expect(await rotateConnection(a.refreshToken, "c2", at(1))).toEqual({ status: "invalid_grant", charge: false });
    expect(tokens()[0].refreshTokenHash).toBe(sha256Hex(a.refreshToken));
  });

  it("refuses an ungranted scope with invalid_scope and does not rotate", async () => {
    const a = await createConnection(base);
    expect(await rotateConnection(a.refreshToken, "c1", at(1), ["budget:read", "bills:write"])).toEqual({
      status: "invalid_scope",
    });
    expect(tokens()[0].refreshTokenHash).toBe(sha256Hex(a.refreshToken));
  });

  it("answers a narrower scope with the full stored grant", async () => {
    const a = await createConnection(base);
    const next = await rotateConnection(a.refreshToken, "c1", at(1), ["budget:read", "offline_access"]);
    expect(next).toMatchObject({ status: "ok", scopes: base.scopes });
  });
});

describe("revokeConnection", () => {
  it("sets revokedAt once and leaves an earlier revocation alone", async () => {
    await createConnection(base);
    await revokeConnection("t0", at(5));
    await revokeConnection("t0", at(9));
    expect(tokens()[0].revokedAt).toEqual(at(5));
  });
});
