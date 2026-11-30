import type { OAuthAuthorizationCode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { McpScope } from "@/lib/mcp/scopes";
import { OAUTH_LIMITS } from "@/lib/oauth/config";
import { newSecret, sha256Hex } from "@/lib/oauth/secrets";

export type CodeRow = OAuthAuthorizationCode;

export type ClaimResult =
  | { status: "ok"; row: CodeRow }
  | {
      status: "reused";
      issuedTokenId: string | null;
      /** The code row's bindings, so the caller can prove the presenter before revoking. */
      clientId: string;
      redirectUri: string;
      codeChallenge: string;
    }
  | { status: "invalid" };

/** Create a single-use code valid for `OAUTH_LIMITS.codeSeconds`. Only its SHA-256 is stored. */
export const issueAuthorizationCode = async (input: {
  clientDbId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scopes: McpScope[];
  expiryDays: number | null;
}): Promise<string> => {
  const code = newSecret("");
  await prisma.oAuthAuthorizationCode.create({
    data: {
      codeHash: sha256Hex(code),
      clientId: input.clientDbId,
      userId: input.userId,
      redirectUri: input.redirectUri,
      codeChallenge: input.codeChallenge,
      scopes: input.scopes,
      expiryDays: input.expiryDays,
      expiresAt: new Date(Date.now() + OAUTH_LIMITS.codeSeconds * 1000),
    },
  });
  return code;
};

/**
 * Redeem a code. One conditional update decides the winner, so two concurrent exchanges cannot
 * both succeed. On a miss, a second read tells a replay (`reused`) from an unknown or expired
 * code (`invalid`).
 */
export const claimAuthorizationCode = async (code: string, now: Date): Promise<ClaimResult> => {
  const codeHash = sha256Hex(code);
  const { count } = await prisma.oAuthAuthorizationCode.updateMany({
    where: { codeHash, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  const row = await prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash } });
  if (count === 1 && row) return { status: "ok", row };
  if (row?.usedAt) return {
      status: "reused",
      issuedTokenId: row.issuedTokenId,
      clientId: row.clientId,
      redirectUri: row.redirectUri,
      codeChallenge: row.codeChallenge,
    };
  return { status: "invalid" };
};
