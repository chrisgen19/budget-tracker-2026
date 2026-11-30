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
        where: { codeHash: string; usedAt: null; expiresAt: { gt: Date } };
        data: { usedAt: Date };
      }) => {
        const hit = rows().find(
          (r) => r.codeHash === where.codeHash && r.usedAt === null && r.expiresAt > where.expiresAt.gt,
        );
        if (hit) hit.usedAt = data.usedAt;
        return { count: hit ? 1 : 0 };
      },
      findUnique: async ({ where }: { where: { codeHash: string } }) =>
        rows().find((r) => r.codeHash === where.codeHash) ?? null,
    },
  },
}));

import { claimAuthorizationCode, issueAuthorizationCode } from "@/lib/oauth/codes";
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

  it("claims once, then reports reuse", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    const first = await claimAuthorizationCode(code, new Date(T0.getTime() + 1000));
    expect(first.status).toBe("ok");
    rows()[0].issuedTokenId = "tok1";
    expect(await claimAuthorizationCode(code, new Date(T0.getTime() + 2000))).toEqual({
      status: "reused",
      issuedTokenId: "tok1",
      clientId: "c1",
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
    });
  });

  it("treats an expired code as invalid", async () => {
    vi.useFakeTimers({ now: T0 });
    const code = await issueAuthorizationCode(input);
    expect(await claimAuthorizationCode(code, new Date(T0.getTime() + 61_000))).toEqual({
      status: "invalid",
    });
  });

  it("treats an unknown code as invalid", async () => {
    expect(await claimAuthorizationCode("nope", T0)).toEqual({ status: "invalid" });
  });
});
