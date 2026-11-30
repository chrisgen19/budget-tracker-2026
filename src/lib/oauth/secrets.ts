import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * A fresh secret: 32 random bytes as base64url (43 chars) behind a prefix that says what it is
 * (`btoa_` access token, `btor_` refresh token, `btoc_` client id). Only its hash is ever stored.
 */
export const newSecret = (prefix: "btoa_" | "btor_" | "btoc_" | ""): string =>
  prefix + randomBytes(32).toString("base64url");

export const sha256Hex = (value: string): string =>
  createHash("sha256").update(value).digest("hex");

/** PKCE S256 transform (RFC 7636): base64url of the SHA-256 of the verifier. */
export const s256Challenge = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");

/** RFC 7636 verifier shape: 43 to 128 unreserved characters. */
export const isValidVerifier = (v: string): boolean => /^[A-Za-z0-9\-._~]{43,128}$/.test(v);

/** Constant-time comparison of two hex digests. False, never a throw, on a length mismatch. */
export const safeEqualHex = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};
