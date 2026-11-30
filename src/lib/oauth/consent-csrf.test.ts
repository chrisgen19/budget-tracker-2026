import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signConsent, verifyConsent } from "@/lib/oauth/consent-csrf";
import type { AuthorizeParams } from "@/lib/oauth/authorize-request";

const params: AuthorizeParams = {
  clientId: "btoc_abc",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  state: "s1",
  codeChallenge: "c".repeat(43),
  codeChallengeMethod: "S256",
  scope: null,
  resource: null,
};

beforeEach(() => vi.stubEnv("NEXTAUTH_SECRET", "test-secret"));
afterEach(() => vi.unstubAllEnvs());

describe("consent csrf", () => {
  it("round-trips", () => {
    expect(verifyConsent("u1", params, signConsent("u1", params))).toBe(true);
  });

  it("signs equal params equally regardless of key order", () => {
    const shuffled = Object.fromEntries(Object.entries(params).reverse()) as AuthorizeParams;
    expect(signConsent("u1", shuffled)).toBe(signConsent("u1", params));
  });

  it.each([
    ["clientId", "btoc_other"],
    ["redirectUri", "https://claude.ai/other"],
    ["state", "s2"],
    ["state", null],
    ["codeChallenge", "d".repeat(43)],
    ["scope", "transactions:read"],
    ["resource", "https://x.test/api/mcp"],
  ])("fails when %s changes", (key, value) => {
    const token = signConsent("u1", params);
    expect(verifyConsent("u1", { ...params, [key]: value }, token)).toBe(false);
  });

  it("fails for another user", () => {
    expect(verifyConsent("u2", params, signConsent("u1", params))).toBe(false);
  });

  it("returns false, never throws, for truncated or garbage tokens", () => {
    const token = signConsent("u1", params);
    expect(verifyConsent("u1", params, token.slice(0, -2))).toBe(false);
    expect(verifyConsent("u1", params, "")).toBe(false);
    expect(verifyConsent("u1", params, "\u0000zz")).toBe(false);
    expect(verifyConsent("u1", params, undefined as unknown as string)).toBe(false);
  });

  it("fails under a different secret", () => {
    const token = signConsent("u1", params);
    vi.stubEnv("NEXTAUTH_SECRET", "other");
    expect(verifyConsent("u1", params, token)).toBe(false);
  });
});
