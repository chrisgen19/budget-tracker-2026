import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getAuthUserId } from "@/lib/session";
import { mcpScopeSchema } from "@/lib/mcp/scopes";
import { TOKEN_EXPIRY_DAYS, tokenExpiryRefusal } from "@/lib/validations";
import { bodyTooLargeResponse, readJsonWithinLimit } from "@/lib/request-size";
import { authorizeRedirect, validateAuthorizeRequest } from "@/lib/oauth/authorize-request";
import { issueAuthorizationCode } from "@/lib/oauth/codes";
import { logFailure } from "@/lib/oauth/http";
import { verifyConsent } from "@/lib/oauth/consent-csrf";

const MAX_BODY_BYTES = 8 * 1024;

const bodySchema = z.object({
  params: z.object({
    clientId: z.string().max(200),
    redirectUri: z.string().max(2048),
    state: z.string().max(2048).nullable(),
    codeChallenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    codeChallengeMethod: z.literal("S256"),
    scope: z.string().max(2048).nullable(),
    resource: z.string().max(2048).nullable(),
  }),
  csrf: z.string().max(200),
  decision: z.enum(["allow", "deny"]),
  scopes: z.array(mcpScopeSchema).max(32),
  expiresInDays: z
    .number()
    .nullable()
    .refine((v) => TOKEN_EXPIRY_DAYS.includes(v)),
});

const json = (body: unknown, status: number) =>
  NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });

const log = (fields: Record<string, unknown>): void => {
  console.info(JSON.stringify(fields));
};

/** Rebuild the query the page validated, so the POST re-runs the very same checks. */
const toQuery = (p: z.infer<typeof bodySchema>["params"]): URLSearchParams => {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    code_challenge: p.codeChallenge,
    code_challenge_method: p.codeChallengeMethod,
  });
  if (p.state !== null) q.set("state", p.state);
  if (p.scope !== null) q.set("scope", p.scope);
  if (p.resource !== null) q.set("resource", p.resource);
  return q;
};

/**
 * Allow / Deny from the consent screen. Answers 200 `{ redirectTo }` and the page navigates, since
 * a fetch cannot usefully follow a cross-origin redirect to the client.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleAuthorize(request);
  } catch (e) {
    logFailure("oauth_authorize_failed", e);
    return json({ error: "SERVER_ERROR" }, 500);
  }
}

const handleAuthorize = async (request: Request): Promise<Response> => {
  const userId = await getAuthUserId();
  if (typeof userId !== "string") return json({ error: "SESSION_EXPIRED" }, 401);

  let raw: Awaited<ReturnType<typeof readJsonWithinLimit>>;
  try {
    raw = await readJsonWithinLimit(request, MAX_BODY_BYTES);
  } catch {
    return json({ error: "INVALID_REQUEST" }, 400);
  }
  if (!raw.ok) return bodyTooLargeResponse();
  const parsed = bodySchema.safeParse(raw.value);
  if (!parsed.success) return json({ error: "INVALID_REQUEST" }, 400);
  const body = parsed.data;

  const checked = await validateAuthorizeRequest(toQuery(body.params));
  if (checked.kind !== "ok") return json({ error: "INVALID_REQUEST" }, 400);
  if (!verifyConsent(userId, checked.params, body.csrf)) return json({ error: "INVALID_CSRF" }, 403);
  const { params } = checked;

  if (body.decision === "deny") {
    log({ event: "oauth_denied", clientName: checked.client.clientName });
    return json(
      { redirectTo: authorizeRedirect(params.redirectUri, { error: "access_denied", state: params.state }) },
      200,
    );
  }

  const scopes = [...new Set(body.scopes)];
  if (scopes.length === 0) return json({ error: "NO_SCOPES" }, 400);
  const refusal = tokenExpiryRefusal({ scopes, source: "MCP", expiresInDays: body.expiresInDays });
  if (refusal) return json({ error: "EXPIRY_REFUSED", message: refusal }, 400);

  const { client } = checked;
  const code = await issueAuthorizationCode({
    clientDbId: client.id,
    userId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    scopes,
    expiryDays: body.expiresInDays,
  });
  await prisma.oAuthClient.update({ where: { id: client.id }, data: { lastAuthorizedAt: new Date() } });
  log({
    event: "oauth_authorized",
    clientName: client.clientName,
    scopes,
    expiryDays: body.expiresInDays,
  });
  return json({ redirectTo: authorizeRedirect(params.redirectUri, { code, state: params.state }) }, 200);
};
