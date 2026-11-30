import { NextResponse } from "next/server";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { getAuthUserId } from "@/lib/session";
import { mcpScopeSchema } from "@/lib/mcp/scopes";
import { tokenExpiryRefusal } from "@/lib/validations";
import { bodyTooLargeResponse, readJsonWithinLimit } from "@/lib/request-size";
import { authorizeRedirect, validateAuthorizeRequest } from "@/lib/oauth/authorize-request";
import { issueAuthorizationCode } from "@/lib/oauth/codes";
import { verifyConsent } from "@/lib/oauth/consent-csrf";
import { findClient } from "@/lib/oauth/clients";

const MAX_BODY_BYTES = 8 * 1024;
/** Mirrors `TOKEN_EXPIRY_OPTIONS` in `mcp-token-create.tsx`. */
const EXPIRY_DAYS = [30, 90, 365] as const;

const bodySchema = z.object({
  params: z.object({
    clientId: z.string().max(200),
    redirectUri: z.string().max(2048),
    state: z.string().max(2048).nullable(),
    codeChallenge: z.string().max(200),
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
    .refine((v) => v === null || (EXPIRY_DAYS as readonly number[]).includes(v)),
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

  if (body.scopes.length === 0) return json({ error: "NO_SCOPES" }, 400);
  const refusal = tokenExpiryRefusal({ scopes: body.scopes, source: "MCP", expiresInDays: body.expiresInDays });
  if (refusal) return json({ error: "EXPIRY_REFUSED", message: refusal }, 400);

  const client = await findClient(params.clientId);
  if (!client) return json({ error: "INVALID_REQUEST" }, 400);
  const code = await issueAuthorizationCode({
    clientDbId: client.id,
    userId,
    redirectUri: params.redirectUri,
    codeChallenge: params.codeChallenge,
    scopes: body.scopes,
    expiryDays: body.expiresInDays,
  });
  await prisma.oAuthClient.update({ where: { id: client.id }, data: { lastAuthorizedAt: new Date() } });
  log({
    event: "oauth_authorized",
    clientName: client.clientName,
    scopes: body.scopes,
    expiryDays: body.expiresInDays,
  });
  return json({ redirectTo: authorizeRedirect(params.redirectUri, { code, state: params.state }) }, 200);
}
