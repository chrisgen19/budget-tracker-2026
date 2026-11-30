/**
 * End-to-end check of the OAuth connector flow Claude uses to reach /api/mcp with only its URL.
 *
 * Walks the whole path over real HTTP against a running dev server: discovery, dynamic client
 * registration, a logged-in consent (Allow), the code exchange with PKCE, an MCP `initialize`
 * plus one read tool through the SDK client, a refresh that must kill the old tokens, and a
 * revoke that must kill the new one. Unit tests stub Prisma and the network, so none of them
 * prove these routes agree with each other.
 *
 * SIDE EFFECT: it creates a real client and a real connection on whichever database the server
 * uses, for the account in VERIFY_EMAIL. The last step revokes the connection, so it ends up
 * listed as revoked under Profile > Connected apps. Nothing is deleted. Because of that it
 * refuses to run against a non-local BASE_URL unless ALLOW_REMOTE=1 is set.
 *
 * The server's NEXTAUTH_URL must be the same origin as BASE_URL (the resource check compares them).
 *
 *   pnpm dev -p 3111
 *   BASE_URL=http://localhost:3111 VERIFY_EMAIL=you@example.com VERIFY_PASSWORD=... \
 *     pnpm exec tsx scripts/verify-mcp-oauth.ts
 *
 * Prints `ok <step>` per step and never prints a token, code, verifier, cookie or password.
 * Exits 1 naming the failing step.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createHash, randomBytes } from "node:crypto";

const BASE_URL = process.env.BASE_URL ?? "http://localhost:3000";
const REDIRECT_URI = "http://127.0.0.1:53682/callback";
const SCOPE = "budget:read";

class StepError extends Error {
  constructor(
    readonly step: string,
    detail: string,
  ) {
    super(detail);
  }
}

const fail = (step: string, detail: string): never => {
  throw new StepError(step, detail);
};
const ok = (step: string): void => console.log(`ok ${step}`);
const expect = (step: string, condition: boolean, detail: string): void => {
  if (!condition) fail(step, detail);
};

const guardTarget = (): void => {
  const { hostname: host, protocol } = new URL(BASE_URL);
  const local = ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
  // Plain http is for this machine only, whatever ALLOW_REMOTE says: it would send the password in clear.
  if (protocol !== "https:" && !(protocol === "http:" && local)) {
    console.error(`FAIL guard: BASE_URL must be https unless its host is local (got ${protocol}//${host}).`);
    process.exit(1);
  }
  if (!local && process.env.ALLOW_REMOTE !== "1") {
    console.error(
      `FAIL guard: BASE_URL host "${host}" is not local. This script writes a connection to the ` +
        `server's database; set ALLOW_REMOTE=1 to run it anyway.`,
    );
    process.exit(1);
  }
};

/** Read a JSON body, failing with the step name and HTTP status when it is not JSON. */
const readJson = async <T>(step: string, res: Response): Promise<T> => {
  try {
    return (await res.json()) as T;
  } catch {
    return fail(step, `HTTP ${res.status} answered a body that is not JSON`);
  }
};

const url = (path: string): string => new URL(path, BASE_URL).toString();

/** Merge Set-Cookie headers into a name -> value jar. Values are never logged. */
const absorb = (jar: Map<string, string>, res: Response): void => {
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
  }
};
const cookieHeader = (jar: Map<string, string>): string =>
  [...jar].map(([name, value]) => `${name}=${value}`).join("; ");

const form = (fields: Record<string, string>): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

/** POST a bare JSON-RPC `initialize` with a bearer token and report the HTTP status. */
const mcpStatus = async (token: string): Promise<number> => {
  const res = await fetch(url("/api/mcp"), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "verify-mcp-oauth", version: "1.0.0" },
      },
    }),
  });
  await res.body?.cancel();
  return res.status;
};

const login = async (): Promise<Map<string, string>> => {
  const email = process.env.VERIFY_EMAIL;
  const password = process.env.VERIFY_PASSWORD;
  if (!email || !password) fail("login", "VERIFY_EMAIL and VERIFY_PASSWORD are required");

  const jar = new Map<string, string>();
  const csrfRes = await fetch(url("/api/auth/csrf"));
  absorb(jar, csrfRes);
  const { csrfToken } = await readJson<{ csrfToken?: string }>("login", csrfRes);
  expect("login", typeof csrfToken === "string", "no csrf token from /api/auth/csrf");

  const res = await fetch(url("/api/auth/callback/credentials"), {
    ...form({ csrfToken: csrfToken as string, email: email as string, password: password as string, json: "true" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: cookieHeader(jar) },
    redirect: "manual",
  });
  absorb(jar, res);
  await res.body?.cancel();

  const session = await fetch(url("/api/auth/session"), { headers: { Cookie: cookieHeader(jar) } });
  const body = await readJson<{ user?: { id?: string } } | null>("login", session);
  expect("login", Boolean(body?.user?.id), `no session after sign-in (callback answered ${res.status})`);
  return jar;
};

/** The consent token travels as a prop of the client component, so it sits in the RSC payload. */
const readConsentCsrf = async (query: URLSearchParams, jar: Map<string, string>): Promise<string> => {
  const res = await fetch(url(`/oauth/authorize?${query}`), {
    headers: { Cookie: cookieHeader(jar) },
    redirect: "manual",
  });
  const html = await res.text();
  expect("authorize page", res.status === 200, `GET /oauth/authorize answered ${res.status}`);
  const match = /\\*"csrf\\*":\\*"([0-9a-f]{64})\\*"/.exec(html);
  if (!match) fail("authorize page", "no 64-hex csrf prop found in the page payload");
  return (match as RegExpExecArray)[1];
};

const tokenRequest = async (step: string, fields: Record<string, string>) => {
  const res = await fetch(url("/api/oauth/token"), form(fields));
  const body = await readJson<Record<string, unknown>>(step, res);
  return { status: res.status, body };
};

const callReadTool = async (accessToken: string): Promise<void> => {
  const client = new Client({ name: "verify-mcp-oauth", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url("/api/mcp")), {
    requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  try {
    try {
      await client.connect(transport);
    } catch (error) {
      fail("mcp initialize", error instanceof Error ? error.message : "connect failed");
    }
    ok("mcp initialize");
    let result: Awaited<ReturnType<typeof client.callTool>>;
    try {
      result = await client.callTool({ name: "get_category_list", arguments: {} });
    } catch (error) {
      return fail("mcp read tool", error instanceof Error ? error.message : "callTool failed");
    }
    expect("mcp read tool", result.isError !== true, "get_category_list returned an error");
    ok("mcp read tool");
  } finally {
    await client.close();
  }
};

async function run(): Promise<void> {
  guardTarget();

  // Discovery: an anonymous call is challenged, and the metadata names this origin.
  const anon = await fetch(url("/api/mcp"), { method: "POST", body: "{}" });
  await anon.body?.cancel();
  expect("discovery", anon.status === 401, `anonymous POST /api/mcp answered ${anon.status}`);
  expect(
    "discovery",
    (anon.headers.get("www-authenticate") ?? "").includes("resource_metadata="),
    "the 401 carries no resource_metadata challenge",
  );
  const resourceMeta = await readJson<{ resource?: string }>(
    "discovery",
    await fetch(url("/.well-known/oauth-protected-resource/api/mcp")),
  );
  const resource = resourceMeta.resource;
  expect("discovery", resource === url("/api/mcp"), "protected resource does not match BASE_URL; set NEXTAUTH_URL to it");
  const asRes = await fetch(url("/.well-known/oauth-authorization-server"));
  expect("discovery", asRes.status === 200, `authorization server metadata answered ${asRes.status}`);
  ok("discovery");

  const reg = await fetch(url("/api/oauth/register"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "verify-mcp-oauth",
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    }),
  });
  const registered = await readJson<{ client_id?: string }>("register", reg);
  expect("register", reg.status === 201 && typeof registered.client_id === "string", `register answered ${reg.status}`);
  const clientId = registered.client_id as string;
  ok("register");

  const jar = await login();
  ok("login");

  // A fresh verifier per run, never printed.
  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(12).toString("hex");
  const query = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: SCOPE,
    resource: resource as string,
  });
  const csrf = await readConsentCsrf(query, jar);
  ok("authorize page");

  const allow = await fetch(url("/api/oauth/authorize"), {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookieHeader(jar) },
    body: JSON.stringify({
      params: {
        clientId,
        redirectUri: REDIRECT_URI,
        state,
        codeChallenge: challenge,
        codeChallengeMethod: "S256",
        scope: SCOPE,
        resource,
      },
      csrf,
      decision: "allow",
      scopes: [SCOPE],
      expiresInDays: null,
    }),
  });
  const allowBody = await readJson<{ redirectTo?: string }>("authorize allow", allow);
  expect("authorize allow", allow.status === 200 && Boolean(allowBody.redirectTo), `consent POST answered ${allow.status}`);
  const redirect = new URL(allowBody.redirectTo as string);
  expect("authorize allow", redirect.origin + redirect.pathname === REDIRECT_URI, "redirectTo is not the registered URI");
  expect("authorize allow", redirect.searchParams.get("state") === state, "state was not echoed back");
  const code = redirect.searchParams.get("code");
  expect("authorize allow", Boolean(code), "redirectTo carries no code");
  ok("authorize allow");

  const exchanged = await tokenRequest("token exchange", {
    grant_type: "authorization_code",
    code: code as string,
    redirect_uri: REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
    resource: resource as string,
  });
  const first = exchanged.body as { access_token?: string; refresh_token?: string };
  expect(
    "token exchange",
    exchanged.status === 200 && Boolean(first.access_token) && Boolean(first.refresh_token),
    `token endpoint answered ${exchanged.status}`,
  );
  ok("token exchange");

  await callReadTool(first.access_token as string);

  const refreshed = await tokenRequest("refresh", {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token as string,
    client_id: clientId,
  });
  const second = refreshed.body as { access_token?: string; refresh_token?: string };
  expect(
    "refresh",
    refreshed.status === 200 && Boolean(second.access_token) && second.access_token !== first.access_token,
    `refresh answered ${refreshed.status}`,
  );
  ok("refresh");

  expect("old access refused", (await mcpStatus(first.access_token as string)) === 401, "old access token still works");
  ok("old access refused");
  const replay = await tokenRequest("old refresh refused", {
    grant_type: "refresh_token",
    refresh_token: first.refresh_token as string,
    client_id: clientId,
  });
  expect("old refresh refused", replay.status === 400 && replay.body.error === "invalid_grant", `replayed refresh answered ${replay.status}`);
  ok("old refresh refused");

  // Reuse inside the grace window does not revoke, so the new token must still be live.
  expect("new access works", (await mcpStatus(second.access_token as string)) === 200, "new access token was refused");
  ok("new access works");

  const revoke = await fetch(url("/api/oauth/revoke"), form({ token: second.access_token as string, client_id: clientId }));
  await revoke.body?.cancel();
  expect("revoke", revoke.status === 200, `revoke answered ${revoke.status}`);
  expect("revoked access refused", (await mcpStatus(second.access_token as string)) === 401, "revoked access token still works");
  ok("revoke");
}

run().then(
  () => {
    console.log("all steps ok (the connection it created is left revoked)");
  },
  (error: unknown) => {
    if (error instanceof StepError) console.error(`FAIL ${error.step}: ${error.message}`);
    else console.error(`FAIL unexpected: ${error instanceof Error ? error.message : "unknown error"}`);
    process.exit(1);
  },
);
