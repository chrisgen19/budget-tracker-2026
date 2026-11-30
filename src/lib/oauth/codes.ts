import type { OAuthAuthorizationCode } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { McpScope } from "@/lib/mcp/scopes";
import { OAUTH_LIMITS } from "@/lib/oauth/config";
import { newSecret, sha256Hex } from "@/lib/oauth/secrets";

export type CodeRow = OAuthAuthorizationCode;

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

/** Look a code up by its hash, without consuming it. Null when unknown. */
export const findAuthorizationCode = (code: string): Promise<CodeRow | null> =>
  prisma.oAuthAuthorizationCode.findUnique({ where: { codeHash: sha256Hex(code) } });

/**
 * Consume a code that already passed every check. One conditional update decides the winner, so
 * two concurrent correct exchanges cannot both succeed: false means another one got there first
 * (or the code expired in between).
 */
export const consumeAuthorizationCode = async (id: string, now: Date): Promise<boolean> => {
  const { count } = await prisma.oAuthAuthorizationCode.updateMany({
    where: { id, usedAt: null, expiresAt: { gt: now } },
    data: { usedAt: now },
  });
  return count === 1;
};
