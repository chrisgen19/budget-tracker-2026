import { createHmac } from "node:crypto";
import type { AuthorizeParams } from "@/lib/oauth/authorize-request";
import { safeEqualHex } from "@/lib/oauth/secrets";

/** Explicit key order, so equal params always serialise (and sign) identically. */
const canonical = (userId: string, p: AuthorizeParams): string =>
  JSON.stringify([
    "oauth-consent-v1",
    userId,
    p.clientId,
    p.redirectUri,
    p.state,
    p.codeChallenge,
    p.codeChallengeMethod,
    p.scope,
    p.resource,
  ]);

const secret = (): string => {
  const value = process.env.NEXTAUTH_SECRET;
  if (!value) throw new Error("NEXTAUTH_SECRET is not set");
  return value;
};

/** CSRF token for the Allow screen: HMAC-SHA256 over the user id and the authorization params. */
export const signConsent = (userId: string, params: AuthorizeParams): string =>
  createHmac("sha256", secret()).update(canonical(userId, params)).digest("hex");

/** Constant-time check. A wrong-length or garbage token is `false`, never a throw. */
export const verifyConsent = (userId: string, params: AuthorizeParams, token: string): boolean =>
  typeof token === "string" && safeEqualHex(signConsent(userId, params), token);
