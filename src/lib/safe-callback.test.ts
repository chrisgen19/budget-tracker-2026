import { describe, expect, it } from "vitest";
import { safeCallbackPath } from "./safe-callback";

const ORIGIN = "https://app.test";

describe("safeCallbackPath", () => {
  it("keeps a same-origin path with its query whole", () => {
    expect(safeCallbackPath("/oauth/authorize?client_id=x&state=y", ORIGIN)).toBe(
      "/oauth/authorize?client_id=x&state=y",
    );
  });

  it("keeps the hash", () => {
    expect(safeCallbackPath("/transactions?a=1#top", ORIGIN)).toBe("/transactions?a=1#top");
  });

  it("reduces a same-origin absolute URL (what NextAuth middleware sets) to its path", () => {
    expect(safeCallbackPath("https://app.test/dashboard?x=1#h", ORIGIN)).toBe("/dashboard?x=1#h");
  });

  it.each([
    ["protocol-relative", "//evil.test/x"],
    ["other origin", "https://evil.test"],
    ["other origin with path", "https://evil.test/dashboard"],
    ["api route", "/api/mcp"],
    ["javascript scheme", "javascript:alert(1)"],
    ["slash-backslash host", "/\\evil.test"],
    ["double backslash host", "\\\\evil.test"],
    ["pathname starting //", "https://app.test//evil.test/x"],
    ["null", null],
    ["empty", ""],
  ])("falls back to /dashboard for %s", (_label, raw) => {
    expect(safeCallbackPath(raw, ORIGIN)).toBe("/dashboard");
  });

  it("falls back to /dashboard when the URL cannot be parsed", () => {
    expect(safeCallbackPath("http://", ORIGIN)).toBe("/dashboard");
  });
});
