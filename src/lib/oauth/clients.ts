import { prisma } from "@/lib/prisma";
import { createAddressLimiter } from "@/lib/mcp/auth-throttle";
import { OAUTH_LIMITS } from "@/lib/oauth/config";

const HOUR_MS = 3_600_000;
/** Same memory bound as the `/api/mcp` failure throttle. */
const MAX_TRACKED_ADDRESSES = 10_000;

/** Per-address ceiling on registrations. Only bodies that pass validation are charged, reserved before the insert. */
export const registerLimiter = createAddressLimiter({
  name: "oauth_register",
  windowMs: HOUR_MS,
  max: OAUTH_LIMITS.registerPerHour,
  maxTracked: MAX_TRACKED_ADDRESSES,
});

/**
 * Drop clients that registered more than a day ago and never got a connection, and codes that
 * expired more than a day ago. Run on each registration, so there is no cron to maintain.
 */
export const pruneStaleOAuthState = async (now: Date): Promise<void> => {
  const cutoff = new Date(now.getTime() - OAUTH_LIMITS.unusedClientMaxAgeMs);
  await prisma.oAuthClient.deleteMany({
    where: {
      createdAt: { lt: cutoff },
      tokens: { none: {} },
      // A client that was ever allowed stays: Claude caches its client_id, so deleting it strands the connector.
      lastAuthorizedAt: null,
      // A client mid-authorization holds a live code, and deleting it would cascade to the code.
      codes: { none: { expiresAt: { gt: now } } },
    },
  });
  await prisma.oAuthAuthorizationCode.deleteMany({ where: { expiresAt: { lt: cutoff } } });
};

export type OAuthClientSummary = {
  id: string;
  clientId: string;
  clientName: string;
  redirectUris: string[];
};

export const findClient = (clientId: string): Promise<OAuthClientSummary | null> =>
  prisma.oAuthClient.findUnique({
    where: { clientId },
    select: { id: true, clientId: true, clientName: true, redirectUris: true },
  });
