const FALLBACK = "/dashboard";

/**
 * The in-app path a login should return to, or `/dashboard` when `raw` is not safe to follow.
 *
 * `raw` is the `callbackUrl` query value, which anyone can craft, so it is resolved against `origin`
 * and refused unless it stays on this origin. A same-origin absolute URL (NextAuth's middleware sets
 * one) is reduced to its path, query and hash. Like `getInAppHref`, it also refuses `/api/` (a JSON
 * response, not a page) and a pathname starting `//`, which whoever navigates with it reads as a
 * host. `/\evil.test` and `\\evil.test` parse as `//evil.test` and fail the origin check.
 */
export const safeCallbackPath = (raw: string | null, origin: string): string => {
  if (!raw) return FALLBACK;
  try {
    const url = new URL(raw, origin);
    if (url.origin !== origin) return FALLBACK;
    if (url.pathname.startsWith("/api/")) return FALLBACK;
    if (url.pathname.startsWith("//")) return FALLBACK;
    return url.pathname + url.search + url.hash;
  } catch {
    return FALLBACK;
  }
};
