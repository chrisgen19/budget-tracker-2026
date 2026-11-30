import { describe, expect, it } from "vitest";
import { isAllowedRedirectUri, isLoopbackRedirect, redirectUriMatches } from "./redirect-uris";

describe("isAllowedRedirectUri", () => {
  it.each([
    "https://claude.ai/api/mcp/auth_callback",
    "https://claude.com/api/mcp/auth_callback",
    "http://localhost:3118/callback",
    "http://127.0.0.1/callback",
    "http://localhost:3334/oauth/callback",
    "http://127.0.0.1/oauth/callback",
  ])("accepts %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true);
  });

  it.each([
    "https://localhost:3118/callback",
    "http://[::1]:3118/callback",
    "http://localhost:3118/callback/",
    "http://localhost:3118/cb",
    "http://localhost/oauth/callback/",
    "http://localhost/oauth/cb",
    "https://localhost/oauth/callback",
    "http://localhost/callback?x=1",
    "http://localhost/callback#f",
    "http://u:p@localhost/callback",
    "https://claude.ai.evil.test/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback/",
    "https://claude.ai:8443/api/mcp/auth_callback",
    "https://claude.ai/api/mcp/auth_callback?x=1",
    "https://claude.ai/api/mcp/auth_callback#f",
    "not a url",
    "",
    "https://claude.ai/api/mcp/auth_callback\n",
    "https://claude.ai/api/mcp/auth_callback ",
    " https://claude.ai/api/mcp/auth_callback",
    "https://CLAUDE.AI/api/mcp/auth_callback",
    "https://claude.ai:443/api/mcp/auth_callback",
    "http://localhost/x/../callback",
    "http://localhost/%63allback",
    "http://localhost./callback",
  ])("refuses %s", (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false);
  });
});

describe("isLoopbackRedirect", () => {
  it("is true only for loopback http URIs", () => {
    expect(isLoopbackRedirect("http://localhost:3118/callback")).toBe(true);
    expect(isLoopbackRedirect("http://127.0.0.1:1/callback")).toBe(true);
    expect(isLoopbackRedirect("https://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(isLoopbackRedirect("nope")).toBe(false);
  });
});

describe("redirectUriMatches", () => {
  it("ignores the port for loopback URIs", () => {
    expect(
      redirectUriMatches(["http://localhost:3118/callback"], "http://localhost:4022/callback"),
    ).toBe(true);
  });

  it("compares the path exactly", () => {
    expect(redirectUriMatches(["http://localhost:3118/callback"], "http://localhost:3118/oauth/callback")).toBe(false);
    expect(redirectUriMatches(["http://localhost:3118/oauth/callback"], "http://localhost:4000/oauth/callback")).toBe(true);
  });

  it("does not treat localhost and 127.0.0.1 as the same host", () => {
    expect(
      redirectUriMatches(["http://localhost:3118/callback"], "http://127.0.0.1:3118/callback"),
    ).toBe(false);
  });

  it("is exact for hosted URIs", () => {
    const claudeAi = ["https://claude.ai/api/mcp/auth_callback"];
    expect(redirectUriMatches(claudeAi, "https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(redirectUriMatches(claudeAi, "https://claude.com/api/mcp/auth_callback")).toBe(false);
    expect(redirectUriMatches(claudeAi, "https://claude.ai/api/mcp/auth_callback?x=1")).toBe(false);
  });

  it("refuses an unparseable presented URI", () => {
    expect(redirectUriMatches(["http://localhost/callback"], "not a url")).toBe(false);
  });
});
