const GRANTS: readonly string[] = ["authorization_code", "refresh_token"];

/**
 * Auth methods a client may ask for. Every client is registered public regardless: RFC 7591
 * section 3.2.1 lets the server replace requested metadata, and the 201 answers `none` with no
 * secret. A client that asks for a secret method and is refused never reaches the Allow screen,
 * while one answered `none` can carry on as a public client.
 */
const ACCEPTED_AUTH_METHODS: readonly string[] = ["none", "client_secret_post", "client_secret_basic"];
const MAX_LOGGED_ITEMS = 5;
const MAX_LOGGED_LENGTH = 64;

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
  if (method !== undefined && (typeof method !== "string" || !ACCEPTED_AUTH_METHODS.includes(method))) {
    return {
      error: "invalid_client_metadata",
      description: "token_endpoint_auth_method must be none, client_secret_post or client_secret_basic.",
    };
  }
  return null;
};

/** A string clipped, anything else as a type marker. Never recurses. */
const clipScalar = (value: unknown): string =>
  typeof value === "string" ? value.slice(0, MAX_LOGGED_LENGTH) : `<${Array.isArray(value) ? "array" : typeof value}>`;

/**
 * One level only: a nested array becomes `<array>`. Recursing let an 8 KB body of ~4,000 nested
 * arrays overflow the stack and turn a 400 into a 500.
 */
const clip = (value: unknown): unknown => {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.slice(0, MAX_LOGGED_ITEMS).map(clipScalar);
  return typeof value === "string" ? clipScalar(value) : typeof value;
};

/** A redirect URI's host only, or a marker for one that does not parse. Never the full URI. */
const hostOf = (uri: unknown): string => {
  if (typeof uri !== "string") return `<${typeof uri}>`;
  try {
    const url = new URL(uri);
    return `${url.protocol}//${url.host}`.slice(0, MAX_LOGGED_LENGTH);
  } catch {
    return "<unparseable>";
  }
};

/**
 * The fields a refused registration is logged with, so the reason can be read from the logs.
 * Hosts only for redirect URIs (a loopback path or query could carry a client's state), and every
 * value is clipped so a hostile body cannot flood the log line.
 */
export const describeRefusedBody = (body: unknown): Record<string, unknown> => {
  if (!isRecord(body)) return { bodyType: Array.isArray(body) ? "array" : typeof body };
  const uris = body.redirect_uris;
  return {
    clientName: clip(body.client_name),
    redirectHosts: Array.isArray(uris)
      ? uris.slice(0, MAX_LOGGED_ITEMS).map(hostOf)
      : uris === undefined
        ? undefined
        : hostOf(uris),
    tokenEndpointAuthMethod: clip(body.token_endpoint_auth_method),
    grantTypes: clip(body.grant_types),
    responseTypes: clip(body.response_types),
  };
};
