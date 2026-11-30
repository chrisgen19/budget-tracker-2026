/** What the browser may know about the OAuth client behind a connection. */
export interface OAuthClientView {
  name: string;
  /** Host (with port) of the first registered redirect, so two "Claude Code" rows differ. */
  redirectHost: string;
}

/**
 * Reduce a stored OAuth client to the two fields the Profile page shows.
 *
 * `redirectUris` never leaves the server: the host is enough to tell connections apart, and the
 * full URI (path, query) is not the user's business. A malformed stored value yields an empty
 * host rather than throwing, so one bad row cannot take the whole token list down.
 */
export const oauthClientView = (
  client: { clientName: string; redirectUris: string[] } | null
): OAuthClientView | null => {
  if (!client) return null;
  let redirectHost = "";
  try {
    redirectHost = new URL(client.redirectUris[0] ?? "").host;
  } catch {
    redirectHost = "";
  }
  return { name: client.clientName, redirectHost };
};

/** Replace the raw `oauthClient` relation on a selected `McpToken` row with its safe view. */
export const toMcpTokenRecord = <
  T extends { oauthClient: { clientName: string; redirectUris: string[] } | null },
>(
  row: T
): Omit<T, "oauthClient"> & { oauthClient: OAuthClientView | null } => ({
  ...row,
  oauthClient: oauthClientView(row.oauthClient),
});
