import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  clientDeleteMany: vi.fn(),
  codeDeleteMany: vi.fn(),
  findUnique: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    oAuthClient: { deleteMany: mocks.clientDeleteMany, findUnique: mocks.findUnique },
    oAuthAuthorizationCode: { deleteMany: mocks.codeDeleteMany },
  },
}));

import { findClient, pruneStaleOAuthState } from "./clients";

const NOW = new Date("2026-11-30T12:00:00.000Z");
const DAY_AGO = new Date("2026-11-29T12:00:00.000Z");

beforeEach(() => {
  Object.values(mocks).forEach((m) => m.mockReset());
  mocks.clientDeleteMany.mockResolvedValue({ count: 0 });
  mocks.codeDeleteMany.mockResolvedValue({ count: 0 });
});

describe("pruneStaleOAuthState", () => {
  it("deletes only never-authorized clients older than 24h with no tokens", async () => {
    await pruneStaleOAuthState(NOW);
    expect(mocks.clientDeleteMany).toHaveBeenCalledWith({
      where: {
        createdAt: { lt: DAY_AGO },
        tokens: { none: {} },
        lastAuthorizedAt: null,
        codes: { none: { expiresAt: { gt: NOW } } },
      },
    });
  });

  it("deletes codes that expired more than 24h ago", async () => {
    await pruneStaleOAuthState(NOW);
    expect(mocks.codeDeleteMany).toHaveBeenCalledWith({ where: { expiresAt: { lt: DAY_AGO } } });
  });
});

describe("findClient", () => {
  it("selects only the public fields", async () => {
    const row = { id: "r", clientId: "btoc_x", clientName: "n", redirectUris: ["u"] };
    mocks.findUnique.mockResolvedValue(row);
    expect(await findClient("btoc_x")).toEqual(row);
    expect(mocks.findUnique).toHaveBeenCalledWith({
      where: { clientId: "btoc_x" },
      select: { id: true, clientId: true, clientName: true, redirectUris: true },
    });
  });

  it("returns null for an unknown client", async () => {
    mocks.findUnique.mockResolvedValue(null);
    expect(await findClient("btoc_nope")).toBeNull();
  });
});
