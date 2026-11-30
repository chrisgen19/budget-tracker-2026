import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_BASE64_LENGTH } from "@/lib/receipt-limits";

const mocks = vi.hoisted(() => ({
  authenticateMcpRequest: vi.fn(),
  findUnique: vi.fn(),
  createBudgetMcpServer: vi.fn(),
  connect: vi.fn(),
  handleRequest: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({ prisma: { user: { findUnique: mocks.findUnique } } }));
vi.mock("@/lib/mcp/tokens", () => ({ authenticateMcpRequest: mocks.authenticateMcpRequest }));
vi.mock("@/lib/mcp/server", () => ({ createBudgetMcpServer: mocks.createBudgetMcpServer }));
vi.mock("@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js", () => ({
  WebStandardStreamableHTTPServerTransport: class {
    handleRequest = mocks.handleRequest;
  },
}));

import { DELETE, POST } from "@/app/api/mcp/route";
import { protectedResourceMetadataUrl } from "@/lib/oauth/config";

/** The ceiling the route derives: a full-size base64 image plus envelope headroom. */
const LIMIT = MAX_BASE64_LENGTH + 2 * 1024 * 1024;

const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
  authorization: "Bearer token",
};

const call = (method: string, params: unknown) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: method, arguments: params },
});

const postRequest = (body: unknown) =>
  new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: MCP_HEADERS,
    body: JSON.stringify(body),
  });

/** No `content-length`, so only a metered read can bound it. */
const chunkedRequest = (body: unknown, method = "POST") =>
  new Request("http://localhost/api/mcp", {
    method,
    headers: MCP_HEADERS,
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(JSON.stringify(body));
        for (let at = 0; at < bytes.byteLength; at += 256 * 1024) {
          controller.enqueue(bytes.slice(at, at + 256 * 1024));
        }
        controller.close();
      },
    }),
    duplex: "half",
  } as RequestInit & { duplex: "half" });

const declaredRequest = (body: unknown) => {
  const payload = JSON.stringify(body);
  return new Request("http://localhost/api/mcp", {
    method: "POST",
    headers: { ...MCP_HEADERS, "content-length": String(payload.length) },
    body: payload,
  });
};

describe("POST /api/mcp body ceiling", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.authenticateMcpRequest.mockResolvedValue({
      ok: true,
      userId: "user-1",
      scopes: ["budget:read"],
      tokenId: "tok-1",
      source: "AI",
    });
    mocks.findUnique.mockResolvedValue({ timezoneOffset: -480, mcpWritesEnabledUntil: null });
    mocks.createBudgetMcpServer.mockReturnValue({ connect: mocks.connect });
    mocks.handleRequest.mockResolvedValue(new Response("{}", { status: 200 }));
  });

  it("passes an ordinary call through to the transport as a pre-parsed body", async () => {
    const body = call("get_budget_overview", {});
    const response = await POST(postRequest(body));

    expect(response.status).toBe(200);
    // The transport must be handed the parsed body, not left to re-read a consumed stream.
    expect(mocks.handleRequest).toHaveBeenCalledWith(expect.anything(), { parsedBody: body });
  });

  it("admits a full-size base64 image, which the batch route's 5 MB ceiling would refuse", async () => {
    // The trap this constant exists to avoid: scan_receipt legitimately carries MAX_BASE64_LENGTH
    // (5.33 MB) of base64, so copying MAX_BATCH_BODY_BYTES would break every scan over MCP.
    const body = call("scan_receipt", {
      imageBase64: "A".repeat(MAX_BASE64_LENGTH),
      mimeType: "image/jpeg",
    });

    const response = await POST(chunkedRequest(body));

    expect(response.status).toBe(200);
    expect(mocks.handleRequest).toHaveBeenCalledOnce();
  });

  it("refuses a declared oversize without reading the body or building a server", async () => {
    const request = declaredRequest(call("scan_receipt", { pad: "A".repeat(LIMIT) }));

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32600 },
    });
    expect(request.bodyUsed).toBe(false);
    expect(mocks.handleRequest).not.toHaveBeenCalled();
  });

  it("refuses an oversized body that declares no content-length", async () => {
    // The half a header check cannot do: the transport's own read is a bare req.json().
    const response = await POST(chunkedRequest(call("scan_receipt", { pad: "A".repeat(LIMIT) })));

    expect(response.status).toBe(413);
    expect(mocks.handleRequest).not.toHaveBeenCalled();
  });

  it("refuses before the body is read even for a read-only token", async () => {
    // Scope does not narrow this: the body is parsed before any tool is dispatched, so every
    // valid token reaches the same read.
    mocks.authenticateMcpRequest.mockResolvedValue({
      ok: true,
      userId: "user-1",
      scopes: ["budget:read"],
      tokenId: "tok-1",
      source: "AI",
    });

    const response = await POST(chunkedRequest(call("get_budget_overview", { pad: "A".repeat(LIMIT) })));

    expect(response.status).toBe(413);
  });

  it("returns the transport's own parse error for a malformed body, not a 500", async () => {
    const response = await POST(
      new Request("http://localhost/api/mcp", {
        method: "POST",
        headers: MCP_HEADERS,
        body: "{not json",
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: -32700 } });
    expect(mocks.handleRequest).not.toHaveBeenCalled();
  });

  it("leaves DELETE alone, since a session termination carries no body", async () => {
    const response = await DELETE(
      new Request("http://localhost/api/mcp", { method: "DELETE", headers: MCP_HEADERS }),
    );

    expect(response.status).toBe(200);
    // No parsedBody: metering a bodyless request would throw where the transport reads nothing.
    expect(mocks.handleRequest).toHaveBeenCalledWith(expect.anything());
  });

  it("refuses an unauthenticated request before reading anything", async () => {
    vi.stubEnv("NEXTAUTH_URL", "https://budget.example.test");
    mocks.authenticateMcpRequest.mockResolvedValue({ ok: false, failure: { reason: "INVALID" } });

    const request = declaredRequest(call("get_budget_overview", {}));
    const response = await POST(request);

    expect(response.status).toBe(401);
    expect(request.bodyUsed).toBe(false);
    expect(mocks.handleRequest).not.toHaveBeenCalled();
  });
});

/**
 * The 401 challenge points at the OAuth protected resource metadata, and is the same string for
 * every failure reason, so it cannot reveal which one applied. See `wwwAuthenticate` in `route.ts`.
 */
describe("POST /api/mcp 401 challenge", () => {
  const EXPECTED = `Bearer resource_metadata="${"https://budget.example.test"}/.well-known/oauth-protected-resource/api/mcp"`;

  beforeEach(() => {
    vi.stubEnv("NEXTAUTH_URL", "https://budget.example.test");
    vi.clearAllMocks();
    mocks.findUnique.mockResolvedValue({ timezoneOffset: -480, mcpWritesEnabledUntil: null });
    mocks.createBudgetMcpServer.mockReturnValue({ connect: mocks.connect });
    mocks.handleRequest.mockResolvedValue(new Response("{}", { status: 200 }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("points the challenge at the protected resource metadata", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({ ok: false, failure: { reason: "MISSING" } });

    const response = await POST(postRequest(call("get_budget_overview", {})));
    const challenge = response.headers.get("www-authenticate");

    expect(response.status).toBe(401);
    expect(challenge).toBe(`Bearer resource_metadata="${protectedResourceMetadataUrl()}"`);
    expect(challenge).toBe(EXPECTED);
  });

  it("answers a plain Bearer challenge, not a 500, when NEXTAUTH_URL is unset", async () => {
    vi.stubEnv("NEXTAUTH_URL", "");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.authenticateMcpRequest.mockResolvedValue({ ok: false, failure: { reason: "MISSING" } });

    const response = await POST(postRequest(call("get_budget_overview", {})));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe("Bearer");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toEqual({ event: "mcp_challenge_issuer_missing" });
    warn.mockRestore();
  });

  it("still carries a challenge, which RFC 9110 requires on a 401", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({ ok: false, failure: { reason: "MISSING" } });

    const response = await POST(postRequest(call("get_budget_overview", {})));

    expect(response.headers.has("www-authenticate")).toBe(true);
  });

  // Expiry and revocation are how a *working* connector breaks -- write tokens are capped at 90
  // days -- so a fix that only covered a missing credential would miss the real case.
  it.each(["MISSING", "INVALID", "REVOKED", "EXPIRED"] as const)(
    "sends the same challenge for a %s credential",
    async (reason) => {
      mocks.authenticateMcpRequest.mockResolvedValue({ ok: false, failure: { reason } });

      const response = await POST(postRequest(call("get_budget_overview", {})));

      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe(EXPECTED);
    },
  );

  it("reports a bad credential in the body", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({ ok: false, failure: { reason: "EXPIRED" } });

    const response = await POST(postRequest(call("get_budget_overview", {})));

    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Invalid or missing MCP token." },
    });
  });

  it("challenges on a 401 for a deleted owner too, since that path shares the response", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({
      ok: true,
      userId: "user-1",
      scopes: ["budget:read"],
      tokenId: "tok-1",
      source: "AI",
    });
    mocks.findUnique.mockResolvedValue(null);

    const response = await POST(postRequest(call("get_budget_overview", {})));

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toBe(EXPECTED);
  });

  it("leaves the rate limit a 429 with no challenge, since the credential may be fine", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({
      ok: false,
      failure: { reason: "RATE_LIMITED", retryAfterSeconds: 42, scope: "token" },
    });

    const response = await POST(postRequest(call("get_budget_overview", {})));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("42");
    expect(response.headers.has("www-authenticate")).toBe(false);
  });

  it("names the token when the per-token window is what refused", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({
      ok: false,
      failure: { reason: "RATE_LIMITED", retryAfterSeconds: 42, scope: "token" },
    });

    const response = await POST(postRequest(call("get_budget_overview", {})));

    expect((await response.json()).error.message).toBe("Rate limit exceeded for this token.");
  });

  /**
   * The per-address budget is reached by requests that sent no credential at all, so the
   * per-token wording would send a client that never configured one looking for the wrong thing.
   */
  it("does not blame a token when the per-address budget is what refused", async () => {
    mocks.authenticateMcpRequest.mockResolvedValue({
      ok: false,
      failure: { reason: "RATE_LIMITED", retryAfterSeconds: 42, scope: "client" },
    });

    const response = await POST(postRequest(call("get_budget_overview", {})));
    const message = (await response.json()).error.message;

    expect(response.status).toBe(429);
    expect(message).toContain("Too many failed authentication attempts");
    expect(message).not.toBe("Rate limit exceeded for this token.");
  });
});
