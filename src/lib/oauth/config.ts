import { MCP_SCOPES } from "@/lib/mcp/scopes";

type Env = Record<string, string | undefined>;

/** Tunables for the OAuth authorization server. */
export const OAUTH_LIMITS = {
  accessTokenSeconds: 3600,
  codeSeconds: 60,
  refreshReuseGraceMs: 60_000,
  unusedClientMaxAgeMs: 86_400_000,
  registerPerHour: 10,
} as const;

/**
 * The public origin in canonical form (lower-case host, default port dropped, no trailing
 * slashes), so the issuer string is the same however NEXTAUTH_URL was typed. Doubles as the
 * OAuth issuer identifier.
 */
export const oauthIssuer = (env: Env = process.env): string => {
  const raw = env.NEXTAUTH_URL?.trim();
  if (!raw) throw new Error("NEXTAUTH_URL is not set");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("NEXTAUTH_URL is not a valid URL");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${path}`;
};

export const mcpResourceUrl = (env: Env = process.env): string => `${oauthIssuer(env)}/api/mcp`;

export const protectedResourceMetadataUrl = (env: Env = process.env): string =>
  `${oauthIssuer(env)}/.well-known/oauth-protected-resource/api/mcp`;

/** RFC 9728 protected resource metadata for the MCP endpoint. */
export const protectedResourceMetadata = (env: Env = process.env) => ({
  resource: mcpResourceUrl(env),
  authorization_servers: [oauthIssuer(env)],
  scopes_supported: [...MCP_SCOPES] as string[],
  bearer_methods_supported: ["header"],
});

/**
 * RFC 8414 authorization server metadata. `client_id_metadata_document_supported` is left out on
 * purpose so clients fall back to dynamic registration. `offline_access` is advertised so Claude
 * asks for it, but it is never stored as a scope on a token row.
 */
export const authorizationServerMetadata = (env: Env = process.env) => {
  const issuer = oauthIssuer(env);
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/api/oauth/token`,
    registration_endpoint: `${issuer}/api/oauth/register`,
    revocation_endpoint: `${issuer}/api/oauth/revoke`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...MCP_SCOPES, "offline_access"] as string[],
    authorization_response_iss_parameter_supported: true,
  };
};
