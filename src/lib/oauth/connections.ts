import type { McpToken } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { createAddressLimiter } from "@/lib/mcp/auth-throttle";
import { parseScopes, type McpScope } from "@/lib/mcp/scopes";
import { expiryFromDays, hashMcpToken, tokenDisplayPrefix } from "@/lib/mcp/tokens";
import { OAUTH_LIMITS } from "@/lib/oauth/config";
import { isLoopbackRedirect } from "@/lib/oauth/redirect-uris";
import { newSecret } from "@/lib/oauth/secrets";

const ACCESS_PREFIX = "btoa_";
const REFRESH_PREFIX = "btor_";

/**
 * Per-address budget for guess-like token endpoint failures. Its own instance, separate from the
 * `/api/mcp` budget: Claude's token and MCP calls share an egress range, so ordinary refresh
 * failures must not 429 that address's MCP traffic.
 */
export const tokenLimiter = createAddressLimiter({
  name: "oauth_token",
  windowMs: 900_000,
  max: 20,
  maxTracked: 10_000,
});

/** The row name: the client's name, plus `(localhost)` for a loopback return address. */
export const connectionName = (clientName: string, redirectUri: string): string =>
  isLoopbackRedirect(redirectUri) ? `${clientName} (localhost)` : clientName;

/**
 * The access token deadline, `min(now + 1 h, connection deadline)`, and the same cap in whole
 * seconds for `expires_in`.
 */
export const accessDeadline = (
  now: Date,
  expiresAt: Date | null,
): { accessExpiresAt: Date; expiresIn: number } => {
  const hourLater = now.getTime() + OAUTH_LIMITS.accessTokenSeconds * 1000;
  const until = expiresAt ? Math.min(hourLater, expiresAt.getTime()) : hourLater;
  return {
    accessExpiresAt: new Date(until),
    expiresIn: Math.max(0, Math.floor((until - now.getTime()) / 1000)),
  };
};

/** A fresh access/refresh pair and the columns that store them. Only hashes are kept. */
const mintPair = () => {
  const accessToken = newSecret(ACCESS_PREFIX);
  const refreshToken = newSecret(REFRESH_PREFIX);
  return {
    accessToken,
    refreshToken,
    columns: {
      tokenHash: hashMcpToken(accessToken),
      prefix: tokenDisplayPrefix(accessToken, ACCESS_PREFIX),
      refreshTokenHash: hashMcpToken(refreshToken),
    },
  };
};

export type ConnectionInput = {
  userId: string;
  clientDbId: string;
  clientName: string;
  redirectUri: string;
  scopes: McpScope[];
  expiryDays: number | null;
  now: Date;
  /** The code this exchange redeemed. Its `issuedTokenId` is written in the same transaction. */
  codeId?: string;
};

/**
 * Create one OAuth connection: an `McpToken` row with `source: "MCP"` whose `tokenHash` is the
 * access token. Created through Prisma for the `rate_window_start` reason on the model.
 */
export const createConnection = async (
  input: ConnectionInput,
): Promise<{ tokenId: string; accessToken: string; refreshToken: string; expiresIn: number; scopes: McpScope[] }> => {
  const pair = mintPair();
  const expiresAt = expiryFromDays(input.expiryDays, input.now.getTime());
  const { accessExpiresAt, expiresIn } = accessDeadline(input.now, expiresAt);

  const row = await prisma.$transaction(async (tx) => {
    const created = await tx.mcpToken.create({
      data: {
        userId: input.userId,
        name: connectionName(input.clientName, input.redirectUri),
        scopes: input.scopes,
        source: "MCP",
        expiresAt,
        oauthClientId: input.clientDbId,
        accessExpiresAt,
        ...pair.columns,
      },
    });
    if (input.codeId) {
      await tx.oAuthAuthorizationCode.update({
        where: { id: input.codeId },
        data: { issuedTokenId: created.id },
      });
    }
    return created;
  });

  return {
    tokenId: row.id,
    accessToken: pair.accessToken,
    refreshToken: pair.refreshToken,
    expiresIn,
    scopes: input.scopes,
  };
};

/** Revoke a connection. An earlier revocation keeps its timestamp. */
export const revokeConnection = async (tokenId: string, now: Date): Promise<void> => {
  await prisma.mcpToken.updateMany({ where: { id: tokenId, revokedAt: null }, data: { revokedAt: now } });
};

export type RotateResult =
  | { status: "ok"; accessToken: string; refreshToken: string; expiresIn: number; scopes: McpScope[] }
  | { status: "invalid_grant"; charge: boolean }
  | { status: "invalid_scope" };

const REFUSED: RotateResult = { status: "invalid_grant", charge: false };

const isLive = (row: McpToken, clientDbId: string, now: Date): boolean =>
  row.oauthClientId === clientDbId && row.revokedAt === null && (row.expiresAt === null || row.expiresAt > now);

/**
 * A refresh token that is no longer current. Matching no row at all looks like guessing and is
 * charged. Matching a row's previous hash within the grace window is a concurrent refresh or a
 * retried lost response, refused and left alone; later than that it was copied, so the
 * connection is revoked.
 */
const judgeStaleRefresh = async (oldHash: string, clientDbId: string, now: Date): Promise<RotateResult> => {
  const row = await prisma.mcpToken.findFirst({ where: { previousRefreshTokenHash: oldHash } });
  if (!row) return { status: "invalid_grant", charge: true };
  if (!isLive(row, clientDbId, now)) return REFUSED;
  const sinceRotation = row.refreshedAt ? now.getTime() - row.refreshedAt.getTime() : Infinity;
  if (sinceRotation <= OAUTH_LIMITS.refreshReuseGraceMs) return REFUSED;

  await revokeConnection(row.id, now);
  console.warn(
    JSON.stringify({ event: "oauth_refresh_reuse_revoked", tokenId: row.id, oauthClientId: row.oauthClientId }),
  );
  return REFUSED;
};

/** `offline_access` is requested by clients but never stored, so it never widens a request. */
const widensGrant = (requested: readonly string[], granted: readonly string[]): boolean =>
  requested.some((scope) => scope !== "offline_access" && !granted.includes(scope));

/**
 * Swap a connection's secrets for a refresh token. The winner is decided by one conditional
 * `updateMany` keyed on the old refresh hash, so two concurrent calls with the same token cannot
 * both succeed; the loser falls through to the stale-token rules, which see the winner's swap.
 * The read before it only supplies the deadline and grant. A requested scope outside the grant
 * is refused before anything rotates, so the client keeps a working refresh token.
 */
export const rotateConnection = async (
  refreshToken: string,
  clientDbId: string,
  now: Date,
  requestedScopes?: readonly string[],
): Promise<RotateResult> => {
  const oldHash = hashMcpToken(refreshToken);
  const row = await prisma.mcpToken.findUnique({ where: { refreshTokenHash: oldHash } });
  if (!row) return judgeStaleRefresh(oldHash, clientDbId, now);
  if (!isLive(row, clientDbId, now)) return REFUSED;
  if (requestedScopes && widensGrant(requestedScopes, row.scopes)) return { status: "invalid_scope" };

  const pair = mintPair();
  const { accessExpiresAt, expiresIn } = accessDeadline(now, row.expiresAt);
  const { count } = await prisma.mcpToken.updateMany({
    where: {
      id: row.id,
      refreshTokenHash: oldHash,
      revokedAt: null,
      // Defence in depth: the read above already refused a row past its deadline.
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
    },
    data: { ...pair.columns, previousRefreshTokenHash: oldHash, refreshedAt: now, accessExpiresAt },
  });
  if (count !== 1) return judgeStaleRefresh(oldHash, clientDbId, now);

  return {
    status: "ok",
    accessToken: pair.accessToken,
    refreshToken: pair.refreshToken,
    expiresIn,
    scopes: parseScopes(row.scopes),
  };
};
