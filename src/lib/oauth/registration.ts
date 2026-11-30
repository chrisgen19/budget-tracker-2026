const GRANTS: readonly string[] = ["authorization_code", "refresh_token"];

export type RegistrationProblem = {
  error: "invalid_redirect_uri" | "invalid_client_metadata";
  description: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === "string");

/**
 * The first reason a registration body must be refused under RFC 7591, or null. Redirect URIs
 * come first so a bad address reports `invalid_redirect_uri` whatever else is wrong.
 */
export const findRegistrationProblem = (
  body: unknown,
  isAllowedRedirectUri: (uri: string) => boolean,
): RegistrationProblem | null => {
  if (!isRecord(body)) {
    return { error: "invalid_client_metadata", description: "The body must be a JSON object." };
  }
  const uris = body.redirect_uris;
  if (!isStringArray(uris) || uris.length === 0 || !uris.every(isAllowedRedirectUri)) {
    return {
      error: "invalid_redirect_uri",
      description: "redirect_uris must list only the allowed callback addresses.",
    };
  }
  const grants = body.grant_types;
  if (grants !== undefined && (!isStringArray(grants) || !grants.every((g) => GRANTS.includes(g)))) {
    return {
      error: "invalid_client_metadata",
      description: "grant_types may only contain authorization_code and refresh_token.",
    };
  }
  const responses = body.response_types;
  if (responses !== undefined && (!isStringArray(responses) || responses.some((r) => r !== "code"))) {
    return { error: "invalid_client_metadata", description: "response_types may only be code." };
  }
  const method = body.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") {
    return {
      error: "invalid_client_metadata",
      description: "token_endpoint_auth_method must be none.",
    };
  }
  return null;
};
