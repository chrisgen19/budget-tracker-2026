import { describe, expect, it } from "vitest";
import { isValidVerifier, newSecret, s256Challenge, safeEqualHex, sha256Hex } from "./secrets";

describe("newSecret", () => {
  it("is 32 random bytes in base64url behind the prefix", () => {
    expect(newSecret("btoa_")).toMatch(/^btoa_[A-Za-z0-9_-]{43}$/);
    expect(newSecret("btor_")).toMatch(/^btor_[A-Za-z0-9_-]{43}$/);
    expect(newSecret("btoc_")).toMatch(/^btoc_[A-Za-z0-9_-]{43}$/);
    expect(newSecret("")).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("does not repeat", () => {
    expect(newSecret("")).not.toBe(newSecret(""));
  });
});

describe("sha256Hex", () => {
  it("hashes to lowercase hex", () => {
    expect(sha256Hex("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });
});

describe("s256Challenge", () => {
  it("matches the RFC 7636 appendix B vector", () => {
    expect(s256Challenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).toBe(
      "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    );
  });
});

describe("isValidVerifier", () => {
  it("accepts 43 to 128 unreserved characters", () => {
    expect(isValidVerifier("a".repeat(43))).toBe(true);
    expect(isValidVerifier("A1-._~".repeat(21) + "ab")).toBe(true);
    expect(isValidVerifier("a".repeat(128))).toBe(true);
  });

  it("refuses bad length or characters", () => {
    expect(isValidVerifier("a".repeat(42))).toBe(false);
    expect(isValidVerifier("a".repeat(129))).toBe(false);
    expect(isValidVerifier("a".repeat(42) + "+")).toBe(false);
    expect(isValidVerifier("a".repeat(42) + "\n")).toBe(false);
  });
});

describe("safeEqualHex", () => {
  it("compares equal and unequal values", () => {
    const h = sha256Hex("x");
    expect(safeEqualHex(h, h)).toBe(true);
    expect(safeEqualHex(h, sha256Hex("y"))).toBe(false);
  });

  it("returns false for different lengths instead of throwing", () => {
    expect(safeEqualHex("ab", "abcd")).toBe(false);
  });
});
