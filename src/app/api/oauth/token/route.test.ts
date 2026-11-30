// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";

const store = vi.hoisted(() => ({
  tokens: [] as Record<string, unknown>[],
  codes: [] as Record<string, unknown>[],
}));
const mocks = vi.hoisted(() => ({ findClient: vi.fn(), find: vi.fn(), consume: vi.fn() }));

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

vi.mock("@/lib/prisma", () => {
  const client = {
    mcpToken: {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        const row = { id: `t${store.tokens.length}`, revokedAt: null, refreshedAt: null, previousRefreshTokenHash: null, ...data };
        store.tokens.push(row);
        return row;
      },
      findUnique: async ({ where }: { where: Record<string, unknown> }) =>
        store.tokens.find((r) => matches(r, where)) ?? null,
      findFirst: async ({ where }: { where: Record<string, unknown> }) =>
        store.tokens.find((r) => matches(r, where)) ?? null,
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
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

vi.mock("@/lib/oauth/clients", () => ({ findClient: mocks.findClient }));
vi.mock("@/lib/oauth/codes", () => ({
  findAuthorizationCode: mocks.find,
  consumeAuthorizationCode: mocks.consume,
}));

import { prisma } from "@/lib/prisma";
import { tokenLimiter } from "@/lib/oauth/connections";
import { s256Challenge } from "@/lib/oauth/secrets";
import { POST } from "./route";

const VERIFIER = "v".repeat(43);
const HOSTED = "https://claude.ai/api/mcp/auth_callback";
const LOOPBACK = "http://localhost:4022/callback";
const CLIENT = { id: "c1", clientId: "btoc_one", clientName: "Claude", redirectUris: [HOSTED, LOOPBACK] };
const OTHER = { id: "c2", clientId: "btoc_two", clientName: "Other", redirectUris: [HOSTED] };

const codeRow = (over: Record<string, unknown> = {}) => ({
  id: "code1",
  codeHash: "h",
  clientId: "c1",
  userId: "u1",
  redirectUri: HOSTED,
  codeChallenge: s256Challenge(VERIFIER),
  scopes: ["budget:read", "transactions:read"],
  expiryDays: 30,
  expiresAt: new Date(Date.now() + 60_000),
  usedAt: null,
  issuedTokenId: null,
  createdAt: new Date(),
  ...over,
});

const form = (fields: Record<string, string>, ip = "203.0.113.7") =>
  new Request("http://localhost/api/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": ip },
    body: new URLSearchParams(fields).toString(),
  });

const jsonReq = (fields: Record<string, string>) =>
  new Request("http://localhost/api/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "203.0.113.7" },
    body: JSON.stringify(fields),
  });

const codeGrant = (over: Record<string, string> = {}) => ({
  grant_type: "authorization_code",
  client_id: "btoc_one",
  code: "the-code",
  redirect_uri: HOSTED,
  code_verifier: VERIFIER,
  ...over,
});

const exchange = async () => {
  store.codes = [codeRow()];
  const res = await POST(form(codeGrant()));
  return OAuthTokensSchema.parse(await res.json());
};

let info: ReturnType<typeof vi.spyOn>;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_URL", "https://budget.example");
  tokenLimiter.reset();
  store.tokens = [];
  store.codes = [codeRow()];
  mocks.findClient.mockReset();
  mocks.find.mockReset();
  mocks.consume.mockReset();
  mocks.findClient.mockImplementation(async (id: string) =>
    id === CLIENT.clientId ? CLIENT : id === OTHER.clientId ? OTHER : null,
  );
  // A stateful fake with the real semantics: find reads the row, consume wins at most once.
  mocks.find.mockImplementation(async () => store.codes[0] ?? null);
  mocks.consume.mockImplementation(async (_id: string, now: Date) => {
    const row = store.codes[0] as { usedAt: Date | null; expiresAt: Date };
    if (row.usedAt !== null || row.expiresAt <= now) return false;
    row.usedAt = now;
    return true;
  });
  info = vi.spyOn(console, "info").mockImplementation(() => {});
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  info.mockRestore();
  warn.mockRestore();
});

const loggedLines = () => [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0]));

const expectError = async (res: Response, status: number, error: string) => {
  expect(res.status).toBe(status);
  expect(res.headers.get("cache-control")).toBe("no-store");
  const body = await res.json();
  expect(body.error).toBe(error);
  expect(typeof body.error_description).toBe("string");
};

describe("authorization_code grant", () => {
  it("issues a token pair in the spec's shape and stores the connection", async () => {
    const res = await POST(form(codeGrant()));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = OAuthTokensSchema.parse(await res.json());
    expect(body.access_token).toMatch(/^btoa_/);
    expect(body.refresh_token).toMatch(/^btor_/);
    expect(body.token_type).toBe("Bearer");
    expect(body.expires_in).toBe(3600);
    expect(body.scope).toBe("budget:read transactions:read");
    const row = store.tokens[0];
    expect(row).toMatchObject({ source: "MCP", oauthClientId: "c1", userId: "u1", name: "Claude" });
    const issuedAt = (row.accessExpiresAt as Date).getTime() - 3_600_000;
    expect(Math.abs(issuedAt - Date.now())).toBeLessThan(5000);
    expect(store.codes[0].issuedTokenId).toBe(row.id);
  });

  it("names a loopback connection (localhost)", async () => {
    store.codes = [codeRow({ redirectUri: LOOPBACK })];
    await POST(form(codeGrant({ redirect_uri: LOOPBACK })));
    expect(store.tokens[0].name).toBe("Claude (localhost)");
  });

  it("accepts a JSON body too", async () => {
    const res = await POST(jsonReq(codeGrant()));
    expect(res.status).toBe(200);
  });

  it("refuses a wrong verifier", async () => {
    await expectError(await POST(form(codeGrant({ code_verifier: "w".repeat(43) }))), 400, "invalid_grant");
    expect(store.tokens).toHaveLength(0);
  });

  it("refuses a malformed verifier", async () => {
    await expectError(await POST(form(codeGrant({ code_verifier: "short" }))), 400, "invalid_grant");
  });

  it("refuses a code issued to another client", async () => {
    await expectError(await POST(form(codeGrant({ client_id: "btoc_two" }))), 400, "invalid_grant");
    expect(store.tokens).toHaveLength(0);
  });

  it("refuses a redirect_uri differing only by port (Review Focus 1)", async () => {
    store.codes = [codeRow({ redirectUri: LOOPBACK })];
    const res = await POST(form(codeGrant({ redirect_uri: "http://localhost:3118/callback" })));
    await expectError(res, 400, "invalid_grant");
    expect(store.tokens).toHaveLength(0);
  });

  it("refuses an unknown code", async () => {
    mocks.find.mockResolvedValue(null);
    await expectError(await POST(form(codeGrant())), 400, "invalid_grant");
    expect(mocks.consume).not.toHaveBeenCalled();
  });

  it("refuses an expired code without consuming it", async () => {
    store.codes = [codeRow({ expiresAt: new Date(Date.now() - 1000) })];
    await expectError(await POST(form(codeGrant())), 400, "invalid_grant");
    expect(mocks.consume).not.toHaveBeenCalled();
    expect(store.tokens).toHaveLength(0);
  });

  describe("a wrong attempt does not burn the code", () => {
    it.each([
      ["verifier", () => codeGrant({ code_verifier: "w".repeat(43) })],
      ["client", () => codeGrant({ client_id: "btoc_two" })],
      ["redirect_uri", () => codeGrant({ redirect_uri: LOOPBACK })],
    ])("a wrong %s, then the right one, succeeds", async (_label, wrong) => {
      await expectError(await POST(form(wrong())), 400, "invalid_grant");
      expect(mocks.consume).not.toHaveBeenCalled();
      expect(store.codes[0].usedAt).toBeNull();
      const res = await POST(form(codeGrant()));
      expect(res.status).toBe(200);
      expect(store.tokens).toHaveLength(1);
    });
  });

  it("gives exactly one of two concurrent correct exchanges a token", async () => {
    const results = await Promise.all([POST(form(codeGrant())), POST(form(codeGrant()))]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
    expect(store.tokens).toHaveLength(1);
    expect(store.tokens[0].revokedAt).toBeNull();
  });

  describe("a reused code", () => {
    const reused = (tokenId: string | null, over: Record<string, unknown> = {}) => {
      store.codes = [codeRow({ usedAt: new Date(), issuedTokenId: tokenId, ...over })];
    };
    const reuseLine = () => JSON.parse(loggedLines().find((l) => l.includes("oauth_code_reuse")) ?? "{}");

    it("revokes the connection when client, redirect_uri and verifier all match", async () => {
      await exchange();
      const tokenId = store.tokens[0].id;
      reused(tokenId as string);
      await expectError(await POST(form(codeGrant())), 400, "invalid_grant");
      expect(store.tokens[0].revokedAt).toBeInstanceOf(Date);
      expect(reuseLine()).toMatchObject({ revoked: true, tokenId, presentingClientId: "c1" });
    });

    it.each([
      ["client", () => codeGrant({ client_id: "btoc_two" })],
      ["redirect_uri", () => codeGrant({ redirect_uri: LOOPBACK })],
      ["verifier", () => codeGrant({ code_verifier: "w".repeat(43) })],
    ])("refuses without revoking when the %s does not match", async (_label, fields) => {
      await exchange();
      reused(store.tokens[0].id as string);
      await expectError(await POST(form(fields())), 400, "invalid_grant");
      expect(store.tokens[0].revokedAt).toBeNull();
      expect(reuseLine()).toMatchObject({ revoked: false });
    });

    it("answers a reuse inside the race window without revoking anything (R6)", async () => {
      await exchange();
      reused(null);
      await expectError(await POST(form(codeGrant())), 400, "invalid_grant");
      expect(store.tokens[0].revokedAt).toBeNull();
      expect(reuseLine()).toMatchObject({ revoked: false });
    });
  });

  it("refuses a mismatched resource with invalid_target and burns no code", async () => {
    await expectError(await POST(form(codeGrant({ resource: "https://evil.example/api/mcp" }))), 400, "invalid_target");
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it("accepts the MCP resource URL", async () => {
    const res = await POST(form(codeGrant({ resource: "https://budget.example/api/mcp" })));
    expect(res.status).toBe(200);
  });

  it("answers an unknown client with 401 invalid_client", async () => {
    await expectError(await POST(form(codeGrant({ client_id: "btoc_nobody" }))), 401, "invalid_client");
    expect(mocks.find).not.toHaveBeenCalled();
  });

  it("refuses a missing parameter with invalid_request", async () => {
    const { code_verifier: _omit, ...rest } = codeGrant();
    await expectError(await POST(form(rest)), 400, "invalid_request");
  });

  it("never logs the code, verifier or tokens", async () => {
    const body = await exchange();
    store.codes = [codeRow({ usedAt: new Date(), issuedTokenId: store.tokens[0].id })];
    await POST(form(codeGrant()));
    const all = loggedLines().join("\n");
    for (const secret of ["the-code", VERIFIER, body.access_token, body.refresh_token ?? "x"]) {
      expect(all).not.toContain(secret);
    }
  });
});

describe("refresh_token grant", () => {
  const refresh = (token: string, over: Record<string, string> = {}) =>
    form({ grant_type: "refresh_token", client_id: "btoc_one", refresh_token: token, ...over });

  it("returns a new pair and the old refresh token then fails", async () => {
    const first = await exchange();
    const res = await POST(refresh(first.refresh_token ?? ""));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const next = OAuthTokensSchema.parse(await res.json());
    expect(next.access_token).not.toBe(first.access_token);
    expect(next.refresh_token).not.toBe(first.refresh_token);
    expect(next.token_type).toBe("Bearer");
    expect(next.scope).toBe("budget:read transactions:read");
    await expectError(await POST(refresh(first.refresh_token ?? "")), 400, "invalid_grant");
  });

  it("ignores a requested scope and reports the stored grant (every scope sent)", async () => {
    const first = await exchange();
    const all = "budget:read transactions:read bills:write labels:write transactions:write offline_access";
    const res = await POST(refresh(first.refresh_token ?? "", { scope: all }));
    expect(res.status).toBe(200);
    expect((await res.json()).scope).toBe("budget:read transactions:read");
  });

  it("refuses another client's refresh token", async () => {
    const first = await exchange();
    const res = await POST(refresh(first.refresh_token ?? "", { client_id: "btoc_two" }));
    await expectError(res, 400, "invalid_grant");
  });

  it("refuses a missing refresh_token with invalid_request", async () => {
    await expectError(await POST(form({ grant_type: "refresh_token", client_id: "btoc_one" })), 400, "invalid_request");
  });
});

describe("throttle", () => {
  const exhaust = async (make: () => Request, times = 20) => {
    for (let i = 0; i < times; i += 1) await POST(make());
  };
  const isThrottled = async () => {
    const res = await POST(form(codeGrant()));
    return res.status === 429;
  };

  it.each([
    ["unknown client", () => form(codeGrant({ client_id: "btoc_nobody" }))],
    ["bad verifier", () => form(codeGrant({ code_verifier: "w".repeat(43) }))],
    ["code issued to another client", () => form(codeGrant({ client_id: "btoc_two" }))],
    ["mismatched redirect_uri", () => form(codeGrant({ redirect_uri: LOOPBACK }))],
    ["unmatched refresh", () => form({ grant_type: "refresh_token", client_id: "btoc_one", refresh_token: "btor_none" })],
  ])("charges %s, and the 21st charged failure is 429", async (_label, make) => {
    await exhaust(make);
    const res = await POST(form(codeGrant()));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect((await res.json()).error).toBe("temporarily_unavailable");
    expect((await POST(form(codeGrant(), "198.51.100.1"))).status).toBe(200);
  });

  it("charges a bad or reused code", async () => {
    mocks.find.mockResolvedValue(null);
    await exhaust(() => form(codeGrant()), 10);
    mocks.find.mockResolvedValue(codeRow({ usedAt: new Date(), codeChallenge: s256Challenge("x".repeat(43)) }));
    await exhaust(() => form(codeGrant()), 10);
    mocks.find.mockResolvedValue(codeRow());
    expect(await isThrottled()).toBe(true);
  });

  it("charges an expired code", async () => {
    store.codes = [codeRow({ expiresAt: new Date(Date.now() - 1000) })];
    await exhaust(() => form(codeGrant()), 20);
    expect(await isThrottled()).toBe(true);
  });

  it("does not charge a lost race between two correct exchanges", async () => {
    await POST(form(codeGrant()));
    mocks.find.mockResolvedValue(codeRow());
    mocks.consume.mockResolvedValue(false);
    await exhaust(() => form(codeGrant()), 25);
    mocks.consume.mockResolvedValue(true);
    expect(await isThrottled()).toBe(false);
  });

  it("checks the budget before any database work", async () => {
    await exhaust(() => form(codeGrant({ client_id: "btoc_nobody" })));
    mocks.findClient.mockClear();
    await POST(form(codeGrant()));
    expect(mocks.findClient).not.toHaveBeenCalled();
  });

  it("does not charge revoked, past-deadline or grace refusals", async () => {
    const first = await exchange();
    const old = first.refresh_token ?? "";
    await POST(form({ grant_type: "refresh_token", client_id: "btoc_one", refresh_token: old }));
    // Grace refusals of the replaced token, well over the budget.
    await exhaust(() => form({ grant_type: "refresh_token", client_id: "btoc_one", refresh_token: old }), 25);
    expect(await isThrottled()).toBe(false);

    const second = await exchange();
    store.tokens[1].revokedAt = new Date();
    await exhaust(() => form({ grant_type: "refresh_token", client_id: "btoc_one", refresh_token: second.refresh_token ?? "" }), 25);
    expect(await isThrottled()).toBe(false);

    const third = await exchange();
    store.tokens[2].expiresAt = new Date(Date.now() - 1000);
    await exhaust(() => form({ grant_type: "refresh_token", client_id: "btoc_one", refresh_token: third.refresh_token ?? "" }), 25);
    expect(await isThrottled()).toBe(false);
  });
});

describe("failures", () => {
  it("answers a thrown error with 500 server_error, uncached, logging no message text", async () => {
    const spy = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(new Error("db down"));
    const res = await POST(form(codeGrant()));
    await expectError(res, 500, "server_error");
    const line = loggedLines().find((l) => l.includes("oauth_token_failed"));
    expect(JSON.parse(line ?? "{}")).toEqual({ event: "oauth_token_failed", name: "Error" });
    expect(loggedLines().join("\n")).not.toContain("db down");
    expect(loggedLines().join("\n")).not.toContain(VERIFIER);
    spy.mockRestore();
  });
});

describe("parsing", () => {
  it.each(["grant_type", "code", "code_verifier", "redirect_uri", "client_id", "refresh_token", "scope", "resource"])(
    "refuses a repeated %s with invalid_request, uncharged",
    async (key) => {
      const params = new URLSearchParams(codeGrant());
      if (!params.has(key)) params.append(key, "first");
      params.append(key, "again");
      const make = () =>
        new Request("http://localhost/api/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", "x-forwarded-for": "203.0.113.7" },
          body: params.toString(),
        });
      await expectError(await POST(make()), 400, "invalid_request");
      expect(mocks.find).not.toHaveBeenCalled();
      for (let i = 0; i < 25; i += 1) await POST(make());
      expect((await POST(form(codeGrant()))).status).toBe(200);
    },
  );

  it("refuses an unsupported grant_type", async () => {
    await expectError(await POST(form({ grant_type: "client_credentials", client_id: "btoc_one" })), 400, "unsupported_grant_type");
  });

  it("refuses an unsupported content type", async () => {
    const req = new Request("http://localhost/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "grant_type=authorization_code",
    });
    await expectError(await POST(req), 400, "invalid_request");
  });

  it("refuses malformed JSON", async () => {
    const req = new Request("http://localhost/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{nope",
    });
    await expectError(await POST(req), 400, "invalid_request");
  });

  it("refuses an oversized body", async () => {
    const res = await POST(form({ ...codeGrant(), padding: "x".repeat(9000) }));
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("accepts a content type with a charset parameter", async () => {
    const req = new Request("http://localhost/api/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded; charset=UTF-8" },
      body: new URLSearchParams(codeGrant()).toString(),
    });
    expect((await POST(req)).status).toBe(200);
  });
});
