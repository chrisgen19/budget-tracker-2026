import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { readClientKey } from "@/lib/mcp/auth-throttle";
import { parseScopes, type McpScope } from "@/lib/mcp/scopes";
import { findClient, type OAuthClientSummary } from "@/lib/oauth/clients";
import { consumeAuthorizationCode, findAuthorizationCode, type CodeRow } from "@/lib/oauth/codes";
import { mcpResourceUrl } from "@/lib/oauth/config";
import { createConnection, revokeConnection, rotateConnection, tokenLimiter } from "@/lib/oauth/connections";
import { isValidVerifier, s256Challenge } from "@/lib/oauth/secrets";
import { NO_STORE, logFailure, oauthError, readFields, type Fields } from "@/lib/oauth/http";

/** What one request's handlers share: its clock and a way to charge the address budget. */
type Context = { now: Date; client: OAuthClientSummary; charge: () => void };

const log = (level: "info" | "warn", fields: Record<string, unknown>): void => {
  console[level](JSON.stringify(fields));
};

const tokenResponse = (t: { accessToken: string; refreshToken: string; expiresIn: number; scopes: McpScope[] }) =>
  NextResponse.json(
    {
      access_token: t.accessToken,
      token_type: "Bearer",
      expires_in: t.expiresIn,
      refresh_token: t.refreshToken,
      scope: t.scopes.join(" "),
    },
    { status: 200, headers: NO_STORE },
  );

/** Parameters that must not repeat (RFC 6749 section 3.2). */
const SINGLE_VALUED = [
  "grant_type",
  "code",
  "code_verifier",
  "redirect_uri",
  "client_id",
  "refresh_token",
  "scope",
  "resource",
] as const;

/**
 * PKCE S256 (RFC 7636): the verifier's shape first, then a constant-time compare of its
 * transform against the stored challenge. False, never a throw, when the lengths differ.
 */
const verifierMatches = (verifier: string, challenge: string): boolean => {
  if (!isValidVerifier(verifier)) return false;
  const presented = Buffer.from(s256Challenge(verifier));
  const stored = Buffer.from(challenge);
  return presented.length === stored.length && timingSafeEqual(presented, stored);
};

/**
 * A code presented again. Every reuse is refused, but the connection it produced is revoked only
 * when the presenter proves it holds the code's bindings: the same client, the exact
 * `redirect_uri` and the PKCE verifier (OAuth 2.1 draft section 7.5.3: validate, then revoke).
 * Anyone else could otherwise disconnect a user by replaying a code they saw. A reuse that fails
 * the proof is charged to the address budget. Inside the race window before the winning exchange
 * records its token there is nothing to revoke yet.
 */
const refuseReusedCode = async (
  claim: CodeRow,
  redirectUri: string,
  verifier: string,
  ctx: Context,
): Promise<Response> => {
  const proven =
    claim.clientId === ctx.client.id &&
    claim.redirectUri === redirectUri &&
    verifierMatches(verifier, claim.codeChallenge);
  if (!proven) ctx.charge();
  const revoke = proven && claim.issuedTokenId !== null;
  if (revoke && claim.issuedTokenId) await revokeConnection(claim.issuedTokenId, ctx.now);
  log("warn", {
    event: "oauth_code_reuse",
    // The client presenting the code, which need not be the one it was issued to.
    presentingClientId: ctx.client.id,
    presentingClientName: ctx.client.clientName,
    tokenId: claim.issuedTokenId,
    revoked: revoke,
  });
  return oauthError("invalid_grant", "The authorization code has already been used.");
};

const exchangeCode = async (fields: Fields, ctx: Context): Promise<Response> => {
  const { code, redirect_uri: redirectUri, code_verifier: verifier } = fields;
  if (!code || !redirectUri || !verifier) {
    return oauthError("invalid_request", "code, redirect_uri and code_verifier are required.");
  }

  const row = await findAuthorizationCode(code);
  if (!row) {
    ctx.charge();
    return oauthError("invalid_grant", "The authorization code is invalid or expired.");
  }
  if (row.usedAt) return refuseReusedCode(row, redirectUri, verifier, ctx);
  if (row.expiresAt <= ctx.now) {
    ctx.charge();
    return oauthError("invalid_grant", "The authorization code is invalid or expired.");
  }
  if (row.clientId !== ctx.client.id) {
    ctx.charge();
    return oauthError("invalid_grant", "The authorization code was issued to another client.");
  }
  // Exact, port included: authorize accepted any loopback port, the exchange must repeat it.
  if (row.redirectUri !== redirectUri) {
    ctx.charge();
    return oauthError("invalid_grant", "redirect_uri does not match the authorization request.");
  }
  if (!verifierMatches(verifier, row.codeChallenge)) {
    ctx.charge();
    return oauthError("invalid_grant", "code_verifier does not match the code challenge.");
  }
  // Consumed only now, so a wrong attempt cannot burn the code the real client still holds. A
  // lost race is a concurrent correct exchange: refuse it without revoking what the winner made.
  if (!(await consumeAuthorizationCode(row.id, ctx.now))) {
    return oauthError("invalid_grant", "The authorization code has already been used.");
  }

  const issued = await createConnection({
    userId: row.userId,
    clientDbId: ctx.client.id,
    clientName: ctx.client.clientName,
    redirectUri: row.redirectUri,
    scopes: parseScopes(row.scopes),
    expiryDays: row.expiryDays,
    now: ctx.now,
    codeId: row.id,
  });
  return tokenResponse(issued);
};

const refreshGrant = async (fields: Fields, ctx: Context): Promise<Response> => {
  const refreshToken = fields.refresh_token;
  if (!refreshToken) return oauthError("invalid_request", "refresh_token is required.");
  // A `scope` on refresh is ignored: the stored grant is always what is issued and reported.
  const result = await rotateConnection(refreshToken, ctx.client.id, ctx.now);
  if (result.status === "invalid_grant") {
    if (result.charge) ctx.charge();
    return oauthError("invalid_grant", "The refresh token is invalid, expired or revoked.");
  }
  return tokenResponse(result);
};

const handleTokenRequest = async (request: Request): Promise<Response> => {
  const now = new Date();
  const clientKey = readClientKey(request.headers);

  const budget = tokenLimiter.budget(clientKey, now.getTime());
  if (budget.exhausted) {
    return oauthError("temporarily_unavailable", "Too many failed token requests. Try again later.", 429, {
      "Retry-After": String(budget.retryAfterSeconds),
    });
  }
  // No re-check before recording: `record` already stops counting at the ceiling, so concurrent
  // bad requests cannot push it past the limit. The overshoot is bounded by the requests in
  // flight, each of which charges at most once.
  const charge = () => tokenLimiter.record(clientKey, now.getTime());

  const fields = await readFields(request, SINGLE_VALUED);
  if (fields instanceof Response) return fields;

  const grantType = fields.grant_type;
  if (!grantType) return oauthError("invalid_request", "grant_type is required.");
  if (grantType !== "authorization_code" && grantType !== "refresh_token") {
    return oauthError("unsupported_grant_type", "Only authorization_code and refresh_token are supported.");
  }
  if (fields.resource !== undefined && fields.resource !== mcpResourceUrl()) {
    return oauthError("invalid_target", "resource must be this server's MCP endpoint.");
  }
  if (!fields.client_id) return oauthError("invalid_request", "client_id is required.");

  const client = await findClient(fields.client_id);
  if (!client) {
    charge();
    return oauthError("invalid_client", "Unknown client_id.", 401);
  }

  const ctx: Context = { now, client, charge };
  return grantType === "authorization_code" ? exchangeCode(fields, ctx) : refreshGrant(fields, ctx);
};

/**
 * OAuth 2.1 token endpoint for public clients: code exchange with PKCE, and refresh rotation.
 * A thrown error still answers in OAuth's shape and uncached, logging only its type and code.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleTokenRequest(request);
  } catch (error) {
    logFailure("oauth_token_failed", error);
    return oauthError("server_error", "The token request could not be completed.", 500);
  }
}
