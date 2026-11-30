import { NextResponse } from "next/server";
import { findClient } from "@/lib/oauth/clients";
import { revokeConnection } from "@/lib/oauth/connections";
import { NO_STORE, oauthError, readFields } from "@/lib/oauth/http";
import { sha256Hex } from "@/lib/oauth/secrets";
import { prisma } from "@/lib/prisma";

const SINGLE_VALUED = ["token", "token_type_hint", "client_id"] as const;

const handleRevoke = async (request: Request): Promise<Response> => {
  const fields = await readFields(request, SINGLE_VALUED);
  if (fields instanceof Response) return fields;

  if (!fields.client_id) return oauthError("invalid_request", "client_id is required.");
  const client = await findClient(fields.client_id);
  if (!client) return oauthError("invalid_client", "Unknown client_id.", 401);

  // RFC 7009 section 2.2: an unusable token is not an error, and neither is a missing one here.
  if (fields.token) {
    const digest = sha256Hex(fields.token);
    // Matching on the client's own id is what keeps a static token, or another client's, out
    // of reach: a `btmcp_` row has no `oauthClientId` at all.
    const row = await prisma.mcpToken.findFirst({
      where: { oauthClientId: client.id, OR: [{ tokenHash: digest }, { refreshTokenHash: digest }] },
      select: { id: true },
    });
    if (row) await revokeConnection(row.id, new Date());
  }
  return new NextResponse(null, { status: 200, headers: NO_STORE });
};

/**
 * OAuth token revocation (RFC 7009). Answers 200 whether or not the token matched, so it cannot
 * be used to probe for live tokens. Revokes the whole connection, access and refresh alike.
 */
export async function POST(request: Request): Promise<Response> {
  try {
    return await handleRevoke(request);
  } catch (error) {
    console.warn(
      JSON.stringify({ event: "oauth_revoke_failed", message: error instanceof Error ? error.message : "unknown" }),
    );
    return oauthError("server_error", "The revocation request could not be completed.", 500);
  }
}
