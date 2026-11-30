const HOSTED_CALLBACKS: readonly string[] = [
  "https://claude.ai/api/mcp/auth_callback",
  "https://claude.com/api/mcp/auth_callback",
];
const LOOPBACK_HOSTS: readonly string[] = ["localhost", "127.0.0.1"];
/** `/oauth/callback` is what mcp-remote and MCP Inspector register. */
const LOOPBACK_PATHS: readonly string[] = ["/callback", "/oauth/callback"];

const parse = (uri: string): URL | null => {
  try {
    return new URL(uri);
  } catch {
    return null;
  }
};

const isBare = (url: URL): boolean =>
  url.search === "" && url.hash === "" && url.username === "" && url.password === "";

const isLoopbackUrl = (url: URL): boolean =>
  url.protocol === "http:" &&
  LOOPBACK_HOSTS.includes(url.hostname) &&
  LOOPBACK_PATHS.includes(url.pathname) &&
  isBare(url);

/** True for `http://localhost` or `http://127.0.0.1` on `/callback` or `/oauth/callback`, any port. */
export const isLoopbackRedirect = (uri: string): boolean => {
  const url = parse(uri);
  return url !== null && isLoopbackUrl(url);
};

/**
 * The registration-time allowlist: Claude's two hosted callbacks, or a loopback callback. The raw
 * string must already be in canonical form (`new URL(uri).href === uri`), because the URI is
 * stored exactly as received and later compared by string: the parser would otherwise let
 * whitespace, an upper-case host, an explicit default port or dot segments through.
 */
export const isAllowedRedirectUri = (uri: string): boolean => {
  const url = parse(uri);
  if (!url || url.href !== uri) return false;
  if (isLoopbackUrl(url)) return true;
  return (
    url.protocol === "https:" &&
    url.port === "" &&
    isBare(url) &&
    HOSTED_CALLBACKS.includes(`${url.protocol}//${url.hostname}${url.pathname}`)
  );
};

/**
 * Authorization-time check: exact match against a registered URI, except that a loopback URI
 * ignores the port (RFC 8252 section 7.3). The host and the path are still compared, so
 * `localhost` and `127.0.0.1` are different, and so are `/callback` and `/oauth/callback`.
 */
export const redirectUriMatches = (registered: readonly string[], presented: string): boolean => {
  if (registered.includes(presented)) return true;
  const presentedUrl = parse(presented);
  if (!presentedUrl || !isLoopbackUrl(presentedUrl)) return false;
  return registered.some((uri) => {
    const url = parse(uri);
    return url !== null && isLoopbackUrl(url) && url.hostname === presentedUrl.hostname && url.pathname === presentedUrl.pathname;
  });
};
