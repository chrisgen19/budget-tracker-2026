import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findClient: vi.fn() }));
vi.mock("@/lib/oauth/clients", () => ({ findClient: mocks.findClient }));

import { authorizeRedirect, validateAuthorizeRequest } from "@/lib/oauth/authorize-request";

const HOSTED = "https://claude.ai/api/mcp/auth_callback";
const base = {
  response_type: "code",
  client_id: "btoc_abc",
  redirect_uri: HOSTED,
  code_challenge: "c".repeat(43),
  code_challenge_method: "S256",
  state: "st",
};
const q = (over: Record<string, string | undefined> = {}) => {
  const out = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...base, ...over })) if (v !== undefined) out.set(k, v);
  return out;
};

beforeEach(() => {
  vi.stubEnv("NEXTAUTH_URL", "https://budget.test");
  mocks.findClient.mockReset();
  mocks.findClient.mockResolvedValue({
    id: "row1",
    clientId: "btoc_abc",
    clientName: "Claude",
    redirectUris: [HOSTED, "http://127.0.0.1:5000/callback"],
  });
});
afterEach(() => vi.unstubAllEnvs());

describe("validateAuthorizeRequest", () => {
  it("accepts a valid request", async () => {
    const r = await validateAuthorizeRequest(q());
    expect(r).toEqual({
      kind: "ok",
      client: { id: "row1", clientName: "Claude" },
      params: {
        clientId: "btoc_abc",
        redirectUri: HOSTED,
        state: "st",
        codeChallenge: "c".repeat(43),
        codeChallengeMethod: "S256",
        scope: null,
        resource: null,
      },
    });
  });

  it("shows an error for an unknown client", async () => {
    mocks.findClient.mockResolvedValue(null);
    expect((await validateAuthorizeRequest(q())).kind).toBe("show-error");
  });

  it("shows an error for a missing client_id or redirect_uri", async () => {
    expect((await validateAuthorizeRequest(q({ client_id: undefined }))).kind).toBe("show-error");
    expect((await validateAuthorizeRequest(q({ redirect_uri: undefined }))).kind).toBe("show-error");
  });

  it("shows an error for an unregistered redirect", async () => {
    expect((await validateAuthorizeRequest(q({ redirect_uri: "https://evil.test/cb" }))).kind).toBe(
      "show-error",
    );
  });

  it("redirects unsupported_response_type with state", async () => {
    expect(await validateAuthorizeRequest(q({ response_type: "token" }))).toEqual({
      kind: "redirect-error",
      redirectUri: HOSTED,
      error: "unsupported_response_type",
      state: "st",
    });
  });

  it("redirects invalid_request for a missing challenge or plain method", async () => {
    for (const over of [
      { code_challenge: undefined },
      { code_challenge_method: "plain" },
      { code_challenge_method: undefined },
    ]) {
      const r = await validateAuthorizeRequest(q(over));
      expect(r).toMatchObject({ kind: "redirect-error", error: "invalid_request", state: "st" });
    }
  });

  it("redirects invalid_target for a foreign resource", async () => {
    const r = await validateAuthorizeRequest(q({ resource: "https://other.test/api/mcp" }));
    expect(r).toMatchObject({ kind: "redirect-error", error: "invalid_target" });
  });

  it("accepts the exact resource", async () => {
    const r = await validateAuthorizeRequest(
      q({ resource: "https://budget.test/api/mcp", scope: "a b" }),
    );
    expect(r).toMatchObject({
      kind: "ok",
      params: { resource: "https://budget.test/api/mcp", scope: "a b" },
    });
  });

  it("accepts a loopback redirect on another port", async () => {
    const r = await validateAuthorizeRequest(q({ redirect_uri: "http://127.0.0.1:9999/callback" }));
    expect(r).toMatchObject({ kind: "ok", params: { redirectUri: "http://127.0.0.1:9999/callback" } });
  });
});

describe("validateAuthorizeRequest hardening", () => {
  it("shows an error when client_id or redirect_uri repeats", async () => {
    const a = q();
    a.append("client_id", "btoc_other");
    expect((await validateAuthorizeRequest(a)).kind).toBe("show-error");
    const b = q();
    b.append("redirect_uri", "https://evil.test/cb");
    expect((await validateAuthorizeRequest(b)).kind).toBe("show-error");
  });

  it.each(["response_type", "state", "code_challenge", "code_challenge_method", "scope", "resource"])(
    "redirects invalid_request when %s repeats",
    async (name) => {
      const query = q({ scope: "a", resource: "https://budget.test/api/mcp" });
      query.append(name, query.get(name) as string);
      expect(await validateAuthorizeRequest(query)).toMatchObject({
        kind: "redirect-error",
        error: "invalid_request",
      });
    },
  );

  it("refuses a code_challenge that is not 43 base64url characters", async () => {
    for (const bad of ["c".repeat(42), "c".repeat(44), "c".repeat(42) + "+"]) {
      expect(await validateAuthorizeRequest(q({ code_challenge: bad }))).toMatchObject({
        kind: "redirect-error",
        error: "invalid_request",
      });
    }
  });

  it("refuses over-long state, scope and resource", async () => {
    const long = "x".repeat(2049);
    for (const over of [{ state: long }, { scope: long }, { resource: long }]) {
      expect(await validateAuthorizeRequest(q(over))).toMatchObject({
        kind: "redirect-error",
        error: "invalid_request",
      });
    }
  });
});

describe("authorizeRedirect", () => {
  it("adds iss, drops nulls and keeps an existing query", () => {
    const url = new URL(authorizeRedirect("https://claude.ai/cb?x=1", { code: "abc", state: null }));
    expect(url.searchParams.get("x")).toBe("1");
    expect(url.searchParams.get("code")).toBe("abc");
    expect(url.searchParams.has("state")).toBe(false);
    expect(url.searchParams.get("iss")).toBe("https://budget.test");
  });
});
