import { timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { readClientKey } from "@/lib/mcp/auth-throttle";
import { parseScopes, type McpScope } from "@/lib/mcp/scopes";
import { findClient, type OAuthClientSummary } from "@/lib/oauth/clients";
import { claimAuthorizationCode } from "@/lib/oauth/codes";
import { mcpResourceUrl } from "@/lib/oauth/config";
import { createConnection, revokeConnection, rotateConnection, tokenLimiter } from "@/lib/oauth/connections";
import { isValidVerifier, s256Challenge } from "@/lib/oauth/secrets";
import { readFormDataWithinLimit, readJsonWithinLimit } from "@/lib/request-size";

const MAX_BODY_BYTES = 8 * 1024;
const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

type OAuthErrorCode =
  | "invalid_request"
  | "invalid_client"
  | "invalid_grant"
  | "invalid_scope"
  | "invalid_target"
  | "unsupported_grant_type"
  | "temporarily_unavailable"
  | "server_error";

type Fields = Record<string, string>;

/** What one request's handlers share: its clock and a way to charge the address budget. */
type Context = { now: Date; client: OAuthClientSummary; charge: () => void };

const oauthError = (
  error: OAuthErrorCode,
  description: string,
  status = 400,
  extraHeaders: Record<string, string> = {},
): NextResponse =>
  NextResponse.json(
    { error, error_description: description },
    { status, headers: { ...NO_STORE, ...extraHeaders } },
  );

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

/** Only string values survive, from either body format: OAuth parameters are all strings. */
const toFields = (entries: Iterable<[string, unknown]>): Fields => {
  const fields: Fields = {};
  for (const [key, value] of entries) if (typeof value === "string") fields[key] = value;
  return fields;
};

/**
 * Parse the body by `content-type`: form-urlencoded (what OAuth clients send) or JSON (which
 * some send anyway). Both are metered to `MAX_BODY_BYTES`. Answers a `Response` on refusal.
 */
const readFields = async (request: Request): Promise<Fields | Response> => {
  const type = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  try {
    if (type === "application/x-www-form-urlencoded") {
      const read = await readFormDataWithinLimit(request, MAX_BODY_BYTES);
      if (!read.ok) return oauthError("invalid_request", "The request body is too large.", 413);
      const repeated = SINGLE_VALUED.find((key) => read.value.getAll(key).length > 1);
      if (repeated) return oauthError("invalid_request", `${repeated} must not be repeated.`);
      return toFields(read.value.entries());
    }
    if (type === "application/json") {
      const read = await readJsonWithinLimit(request, MAX_BODY_BYTES);
      if (!read.ok) return oauthError("invalid_request", "The request body is too large.", 413);
      const value = read.value;
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        return oauthError("invalid_request", "The request body must be an object.");
      }
      return toFields(Object.entries(value));
    }
  } catch {
    return oauthError("invalid_request", "The request body could not be parsed.");
  }
  return oauthError("invalid_request", "Send the parameters as application/x-www-form-urlencoded.");
};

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
 * A code presented again. Revokes the connection it produced when the winning exchange has
 * recorded one; inside the race window before that write there is nothing to revoke yet.
 */
const refuseReusedCode = async (issuedTokenId: string | null, ctx: Context): Promise<Response> => {
  if (issuedTokenId) await revokeConnection(issuedTokenId, ctx.now);
  log("warn", {
    event: "oauth_code_reuse",
    // The client presenting the code, which need not be the one it was issued to.
    presentingClientId: ctx.client.id,
    presentingClientName: ctx.client.clientName,
    tokenId: issuedTokenId,
    revoked: issuedTokenId !== null,
  });
  return oauthError("invalid_grant", "The authorization code has already been used.");
};

const exchangeCode = async (fields: Fields, ctx: Context): Promise<Response> => {
  const { code, redirect_uri: redirectUri, code_verifier: verifier } = fields;
  if (!code || !redirectUri || !verifier) {
    return oauthError("invalid_request", "code, redirect_uri and code_verifier are required.");
  }

  const claim = await claimAuthorizationCode(code, ctx.now);
  if (claim.status !== "ok") {
    ctx.charge();
    if (claim.status === "reused") return refuseReusedCode(claim.issuedTokenId, ctx);
    return oauthError("invalid_grant", "The authorization code is invalid or expired.");
  }

  const row = claim.row;
  if (row.clientId !== ctx.client.id) {
    return oauthError("invalid_grant", "The authorization code was issued to another client.");
  }
  // Exact, port included: authorize accepted any loopback port, the exchange must repeat it.
  if (row.redirectUri !== redirectUri) {
    return oauthError("invalid_grant", "redirect_uri does not match the authorization request.");
  }
  if (!verifierMatches(verifier, row.codeChallenge)) {
    ctx.charge();
    return oauthError("invalid_grant", "code_verifier does not match the code challenge.");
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
  const requested = fields.scope?.split(" ").filter((scope) => scope.length > 0);

  const result = await rotateConnection(refreshToken, ctx.client.id, ctx.now, requested);
  if (result.status === "invalid_scope") {
    return oauthError("invalid_scope", "The requested scope exceeds what was granted.");
  }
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
  const charge = () => tokenLimiter.record(clientKey, now.getTime());

  const fields = await readFields(request);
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
 * A thrown error still answers in OAuth's shape and uncached, logging only its message.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleTokenRequest(request);
  } catch (error) {
    log("warn", {
      event: "oauth_token_failed",
      message: error instanceof Error ? error.message : "unknown",
    });
    return oauthError("server_error", "The token request could not be completed.", 500);
  }
}
