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
  | { kind: "ok"; params: AuthorizeParams; client: { clientName: string } };

const BAD_CLIENT = "This authorization link is not valid. Go back to the app and try connecting again.";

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

  const client = await findClient(clientId);
  if (!client || !redirectUriMatches(client.redirectUris, redirectUri)) {
    return { kind: "show-error", message: BAD_CLIENT };
  }

  const state = query.get("state");
  const fail = (error: AuthorizeRedirectError): AuthorizeValidation => ({
    kind: "redirect-error",
    redirectUri,
    error,
    state,
  });

  if (query.get("response_type") !== "code") return fail("unsupported_response_type");
  const codeChallenge = query.get("code_challenge");
  if (!codeChallenge || query.get("code_challenge_method") !== "S256") return fail("invalid_request");
  const resource = query.get("resource");
  if (resource !== null && resource !== mcpResourceUrl()) return fail("invalid_target");

  return {
    kind: "ok",
    client: { clientName: client.clientName },
    params: {
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod: "S256",
      scope: query.get("scope"),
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
