import { findClient } from "@/lib/oauth/clients";
import { mcpResourceUrl, oauthIssuer } from "@/lib/oauth/config";
import { redirectUriMatches } from "@/lib/oauth/redirect-uris";

export type AuthorizeParams = {
  clientId: string;
  redirectUri: string;
  state: string | null;
  codeChallenge: string;
  codeChallengeMethod: "S256";
  scope: string | null;
  resource: string | null;
};

export type AuthorizeRedirectError = "invalid_request" | "unsupported_response_type" | "invalid_target";

export type AuthorizeValidation =
  | { kind: "show-error"; message: string }
  | { kind: "redirect-error"; redirectUri: string; error: AuthorizeRedirectError; state: string | null }
  | { kind: "ok"; params: AuthorizeParams; client: { id: string; clientName: string } };

const SINGLE_VALUED = [
  "client_id",
  "redirect_uri",
  "response_type",
  "state",
  "code_challenge",
  "code_challenge_method",
  "scope",
  "resource",
] as const;
/** Length caps shared with the consent POST, so the page and the POST agree. */
const MAX_VALUE_LENGTH = 2048;
const MAX_CLIENT_ID_LENGTH = 200;
const CODE_CHALLENGE_SHAPE = /^[A-Za-z0-9_-]{43}$/;

const BAD_CLIENT = "This connection link is no longer valid. In Claude, remove the Budget connector and add it again.";

/**
 * Validate `/oauth/authorize` query parameters against the database.
 *
 * The client and the redirect URI are checked first and always fail with `show-error`: until both
 * are trusted the redirect target cannot be used (RFC 6749 section 4.1.2.1). Every later problem
 * redirects back to the client carrying `state`.
 */
export const validateAuthorizeRequest = async (query: URLSearchParams): Promise<AuthorizeValidation> => {
  const clientId = query.get("client_id");
  const redirectUri = query.get("redirect_uri");
  if (!clientId || !redirectUri) return { kind: "show-error", message: BAD_CLIENT };
  // A repeated identity parameter leaves it unclear which value is meant: never redirect on it.
  if (query.getAll("client_id").length > 1 || query.getAll("redirect_uri").length > 1) {
    return { kind: "show-error", message: BAD_CLIENT };
  }
  if (clientId.length > MAX_CLIENT_ID_LENGTH || redirectUri.length > MAX_VALUE_LENGTH) {
    return { kind: "show-error", message: BAD_CLIENT };
  }

  const client = await findClient(clientId);
  if (!client || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return { kind: "show-error", message: BAD_CLIENT };
  }

  const rawState = query.get("state");
  const fail = (error: AuthorizeRedirectError): AuthorizeValidation => ({
    kind: "redirect-error",
    redirectUri,
    error,
    // An over-long or repeated state is not echoed back.
    state: rawState !== null && rawState.length <= MAX_VALUE_LENGTH && query.getAll("state").length === 1 ? rawState : null,
  });

  if (SINGLE_VALUED.some((name) => query.getAll(name).length > 1)) return fail("invalid_request");
  const state = rawState;
  const scope = query.get("scope");
  const resourceParam = query.get("resource");
  if ([state, scope, resourceParam].some((v) => v !== null && v.length > MAX_VALUE_LENGTH)) {
    return fail("invalid_request");
  }
  if (query.get("response_type") !== "code") return fail("unsupported_response_type");
  const codeChallenge = query.get("code_challenge");
  if (!codeChallenge || !CODE_CHALLENGE_SHAPE.test(codeChallenge) || query.get("code_challenge_method") !== "S256") {
    return fail("invalid_request");
  }
  const resource = query.get("resource");
  if (resource !== null && resource !== mcpResourceUrl()) return fail("invalid_target");

  return {
    kind: "ok",
    client: { id: client.id, clientName: client.clientName },
    params: {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod: "S256",
      scope,
      resource,
    },
  };
};

/** The redirect back to the client: keeps any query already on the URI, adds `iss`, drops nulls. */
export const authorizeRedirect = (redirectUri: string, values: Record<string, string | null>): string => {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(values)) {
    if (value !== null) url.searchParams.set(key, value);
  }
  url.searchParams.set("iss", oauthIssuer());
  return url.toString();
};
