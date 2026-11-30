import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = {
  id: string;
  codeHash: string;
  usedAt: Date | null;
  expiresAt: Date;
  issuedTokenId: string | null;
  [k: string]: unknown;
};
const store = vi.hoisted(() => ({ rows: [] as unknown[] }));
const rows = () => store.rows as Row[];

vi.mock("@/lib/prisma", () => ({
  prisma: {
    oAuthAuthorizationCode: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `r${store.rows.length}`, usedAt: null, issuedTokenId: null, ...data };
        store.rows.push(row);
        return row;
      },
      updateMany: async ({
        where,
        data,
      }: {
        where: { id: string; usedAt: null; expiresAt: { gt: Date } };
        data: { usedAt: Date };
      }) => {
        const hit = rows().find(
          (r) => r.id === where.id && r.usedAt === null && r.expiresAt > where.expiresAt.gt,
        );
        if (hit) hit.usedAt = data.usedAt;
        return { count: hit ? 1 : 0 };
      },
      findUnique: async ({ where }: { where: { codeHash: string } }) =>
        rows().find((r) => r.codeHash === where.codeHash) ?? null,
    },
  },
}));

import { consumeAuthorizationCode, findAuthorizationCode, issueAuthorizationCode } from "@/lib/oauth/codes";
import { sha256Hex } from "@/lib/oauth/secrets";

const input = {
  clientDbId: "c1",
  userId: "u1",
  redirectUri: "https://claude.ai/cb",
  codeChallenge: "x".repeat(43),
  scopes: ["transactions:read" as const],
  expiryDays: 90,
};
const T0 = new Date("2026-11-30T00:00:00Z");

beforeEach(() => {
  store.rows = [];
  vi.useRealTimers();
});

describe("authorization codes", () => {
  it("stores only the hash with a 60 second life", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rows()[0].codeHash).toBe(sha256Hex(code));
    expect(JSON.stringify(rows()[0])).not.toContain(code);
    expect(rows()[0].expiresAt.getTime()).toBe(T0.getTime() + 60_000);
  });

  it("finds a code without consuming it", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    const row = await findAuthorizationCode(code);
    expect(row).toMatchObject({ clientId: "c1", redirectUri: input.redirectUri, usedAt: null });
    expect((await findAuthorizationCode(code))?.usedAt).toBeNull();
  });

  it("returns null for an unknown code", async () => {
    expect(await findAuthorizationCode("nope")).toBeNull();
  });

  it("consumes once, then refuses", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    const row = await findAuthorizationCode(code);
    expect(await consumeAuthorizationCode(row?.id ?? "", new Date(T0.getTime() + 1000))).toBe(true);
    expect(await consumeAuthorizationCode(row?.id ?? "", new Date(T0.getTime() + 2000))).toBe(false);
  });

  it("lets exactly one of two concurrent consumes win", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    const id = (await findAuthorizationCode(code))?.id ?? "";
    const now = new Date(T0.getTime() + 1000);
    const wins = await Promise.all([consumeAuthorizationCode(id, now), consumeAuthorizationCode(id, now)]);
    expect(wins.filter(Boolean)).toHaveLength(1);
  });

  it("does not consume an expired code", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    const id = (await findAuthorizationCode(code))?.id ?? "";
    expect(await consumeAuthorizationCode(id, new Date(T0.getTime() + 61_000))).toBe(false);
    expect(rows()[0].usedAt).toBeNull();
  });
});
