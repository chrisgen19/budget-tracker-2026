import { NextResponse } from "next/server";
import { OAuthClientMetadataSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { prisma } from "@/lib/prisma";
import { readClientKey } from "@/lib/mcp/auth-throttle";
import { describeRefusedBody, findRegistrationProblem } from "@/lib/oauth/registration";
import { pruneStaleOAuthState, registerLimiter } from "@/lib/oauth/clients";
import { isAllowedRedirectUri } from "@/lib/oauth/redirect-uris";
import { logFailure, oauthError } from "@/lib/oauth/http";
import { newSecret } from "@/lib/oauth/secrets";
import { readJsonWithinLimit } from "@/lib/request-size";

const MAX_BODY_BYTES = 8 * 1024;
const MAX_NAME_LENGTH = 100;
const DEFAULT_NAME = "Unnamed app";

const refuse = (error: "invalid_redirect_uri" | "invalid_client_metadata", description: string) =>
  NextResponse.json(
    { error, error_description: description },
    { status: 400, headers: { "Cache-Control": "no-store" } },
  );

/** Logs why a registration was refused, then refuses it. The body is described, never echoed. */
const refuseLogged = (
  clientKey: string,
  body: unknown,
  error: "invalid_redirect_uri" | "invalid_client_metadata",
  description: string,
) => {
  log("warn", { event: "oauth_register_refused", error, description, clientKey, ...describeRefusedBody(body) });
  return refuse(error, description);
};

/** Hosts only: the full URIs are not logged. */
const hostsOf = (uris: string[]): string[] => uris.map((uri) => new URL(uri).host);

const log = (level: "info" | "warn", fields: Record<string, unknown>): void => {
  console[level](JSON.stringify(fields));
};

const tooMany = (clientKey: string, retryAfterSeconds: number): Response => {
  log("warn", { event: "oauth_register_throttled", clientKey });
  return NextResponse.json(
    { error: "temporarily_unavailable", error_description: "Too many registrations. Try again later." },
    { status: 429, headers: { "Retry-After": String(retryAfterSeconds), "Cache-Control": "no-store" } },
  );
};

/**
 * Reserve one registration for this address, or answer 429 when it has none left. The check and
 * the charge run with no `await` between them, so concurrent requests cannot all pass the check
 * before any of them is charged.
 */
const reserveRegistration = (clientKey: string, now: number): Response | null => {
  const budget = registerLimiter.budget(clientKey, now);
  if (budget.exhausted) return tooMany(clientKey, budget.retryAfterSeconds);
  registerLimiter.record(clientKey, now);
  return null;
};

/** RFC 7591 dynamic client registration. Public clients only, so no secret is ever issued. */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleRegister(request);
  } catch (error) {
    logFailure("oauth_register_failed", error);
    return oauthError("server_error", "The registration could not be completed.", 500);
  }
}

const handleRegister = async (request: Request): Promise<Response> => {
  const now = Date.now();
  const clientKey = readClientKey(request.headers);

  // A read-only early answer for an address already over budget. The charge comes later.
  const early = registerLimiter.budget(clientKey, now);
  if (early.exhausted) return tooMany(clientKey, early.retryAfterSeconds);
  let parsed: Awaited<ReturnType<typeof readJsonWithinLimit>>;
  try {
    parsed = await readJsonWithinLimit(request, MAX_BODY_BYTES);
  } catch {
    return refuseLogged(clientKey, undefined, "invalid_client_metadata", "The request body is not valid JSON.");
  }
  if (!parsed.ok) {
    log("warn", { event: "oauth_register_refused", error: "invalid_client_metadata", description: "too large", clientKey });
    return NextResponse.json(
      { error: "invalid_client_metadata", error_description: "Client metadata is larger than 8 KB." },
      { status: 413, headers: { "Cache-Control": "no-store" } },
    );
  }

  const problem = findRegistrationProblem(parsed.value, isAllowedRedirectUri);
  if (problem) return refuseLogged(clientKey, parsed.value, problem.error, problem.description);

  const metadata = OAuthClientMetadataSchema.safeParse(parsed.value);
  if (!metadata.success) {
    return refuseLogged(clientKey, parsed.value, "invalid_client_metadata", "The client metadata is malformed.");
  }

  // Stored exactly as received: they passed the canonical-form check above.
  const redirectUris = metadata.data.redirect_uris;
  const clientName = (metadata.data.client_name ?? "").trim().slice(0, MAX_NAME_LENGTH) || DEFAULT_NAME;
  // Charged only for a body that passed validation: a refusal writes nothing, and charging it let
  // ten refused attempts lock an address out for an hour behind a 429 that hid the real error.
  // Reserved before the insert, never after it: charging after the await let a concurrent burst
  // all pass the check first and create unbounded clients. A failed insert keeps its charge.
  const throttled = reserveRegistration(clientKey, now);
  if (throttled) return throttled;
  const created = await prisma.oAuthClient.create({
    data: { clientId: newSecret("btoc_"), clientName, redirectUris },
  });
  try {
    await pruneStaleOAuthState(new Date(now));
  } catch (error) {
    // The client exists already: failing here would make the caller retry and leave orphans.
    logFailure("oauth_prune_failed", error);
  }

  log("info", {
    event: "oauth_client_registered",
    clientName,
    redirectHosts: hostsOf(redirectUris),
    clientKey,
  });
  return NextResponse.json(
    {
      client_id: created.clientId,
      client_id_issued_at: Math.floor(created.createdAt.getTime() / 1000),
      client_name: created.clientName,
      redirect_uris: created.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    { status: 201, headers: { "Cache-Control": "no-store" } },
  );
};
