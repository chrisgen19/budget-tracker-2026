import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  prune: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: { oAuthClient: { create: mocks.create } },
}));

vi.mock("@/lib/oauth/clients", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/oauth/clients")>();
  return { ...actual, pruneStaleOAuthState: mocks.prune };
});

import { registerLimiter } from "@/lib/oauth/clients";
import { POST } from "./route";

const HOSTED = "https://claude.ai/api/mcp/auth_callback";

const post = (body: unknown, forwardedFor = "203.0.113.7") =>
  new Request("http://localhost/api/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": forwardedFor },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

beforeEach(() => {
  registerLimiter.reset();
  mocks.create.mockReset();
  mocks.prune.mockReset();
  mocks.prune.mockResolvedValue(undefined);
  mocks.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "row-1",
    createdAt: new Date("2026-11-30T00:00:00.000Z"),
    ...data,
  }));
});

describe("POST /api/oauth/register", () => {
  it("registers a public client and echoes the metadata without a secret", async () => {
    const res = await POST(post({ redirect_uris: [HOSTED], client_name: "Claude" }));
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.client_id).toMatch(/^btoc_/);
    expect(body.token_endpoint_auth_method).toBe("none");
    expect(body.redirect_uris).toEqual([HOSTED]);
    expect(body.client_name).toBe("Claude");
    expect(body.grant_types).toEqual(["authorization_code", "refresh_token"]);
    expect(body.response_types).toEqual(["code"]);
    expect(typeof body.client_id_issued_at).toBe("number");
    expect(body).not.toHaveProperty("client_secret");
  });

  it.each([
    [["https://evil.test/cb"]],
    [[]],
  ])("refuses redirect_uris %j with invalid_redirect_uri", async (uris) => {
    const res = await POST(post({ redirect_uris: uris }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_redirect_uri");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("refuses a missing redirect_uris with invalid_redirect_uri", async () => {
    const res = await POST(post({ client_name: "x" }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_redirect_uri");
  });

  it.each([
    { grant_types: ["client_credentials"] },
    { response_types: ["token"] },
    { token_endpoint_auth_method: "private_key_jwt" },
  ])("refuses %j with invalid_client_metadata", async (extra) => {
    const res = await POST(post({ redirect_uris: [HOSTED], ...extra }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe("invalid_client_metadata");
    expect(typeof body.error_description).toBe("string");
  });

  it.each(["client_secret_post", "client_secret_basic"])(
    "registers a client asking for %s as public, answering none with no secret",
    async (method) => {
      const res = await POST(post({ redirect_uris: [HOSTED], token_endpoint_auth_method: method }));
      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.token_endpoint_auth_method).toBe("none");
      expect(body).not.toHaveProperty("client_secret");
    },
  );

  it("logs why a registration was refused, with hosts only", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await POST(
      post({ redirect_uris: ["http://[::1]:3334/oauth/callback?state=secret"], client_name: "Desktop" }),
    );
    const line = String(warn.mock.calls.find((c) => String(c[0]).includes("oauth_register_refused"))?.[0]);
    const logged = JSON.parse(line);
    expect(logged).toMatchObject({
      event: "oauth_register_refused",
      error: "invalid_redirect_uri",
      clientKey: "203.0.113.7",
      clientName: "Desktop",
      redirectHosts: ["http://[::1]:3334"],
    });
    expect(line).not.toContain("state=secret");
    warn.mockRestore();
  });

  it("logs the requested auth method when it is refused", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await POST(post({ redirect_uris: [HOSTED], token_endpoint_auth_method: "private_key_jwt" }));
    const line = String(warn.mock.calls.find((c) => String(c[0]).includes("oauth_register_refused"))?.[0]);
    expect(JSON.parse(line)).toMatchObject({
      error: "invalid_client_metadata",
      tokenEndpointAuthMethod: "private_key_jwt",
      redirectHosts: ["https://claude.ai"],
    });
    warn.mockRestore();
  });

  it("answers malformed JSON with invalid_client_metadata", async () => {
    const res = await POST(post("{nope"));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_client_metadata");
  });

  it("answers an oversized body with the too-large response", async () => {
    const res = await POST(post({ redirect_uris: [HOSTED], client_name: "x".repeat(9000) }));
    expect(res.status).toBe(413);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "invalid_client_metadata",
      error_description: "Client metadata is larger than 8 KB.",
    });
  });

  it("answers a thrown create in RFC 7591 shape with server_error", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.create.mockRejectedValue(new Error("db down"));
    const res = await POST(post({ redirect_uris: [HOSTED] }));
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: "server_error",
      error_description: "The registration could not be completed.",
    });
    expect(String(warn.mock.calls[0]?.[0])).toContain("oauth_register_failed");
    warn.mockRestore();
  });

  it("stores a 300 character name as 100", async () => {
    await POST(post({ redirect_uris: [HOSTED], client_name: "a".repeat(300) }));
    expect(mocks.create.mock.calls[0][0].data.clientName).toBe("a".repeat(100));
  });

  it("stores a missing name as Unnamed app", async () => {
    await POST(post({ redirect_uris: [HOSTED] }));
    expect(mocks.create.mock.calls[0][0].data.clientName).toBe("Unnamed app");
  });

  it("throttles the 11th registration from one address with Retry-After", async () => {
    for (let i = 0; i < 10; i += 1) {
      expect((await POST(post({ redirect_uris: [HOSTED] }))).status).toBe(201);
    }
    const res = await POST(post({ redirect_uris: [HOSTED] }));
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await POST(post({ redirect_uris: [HOSTED] }, "198.51.100.1"))).status).toBe(201);
  });

  it("does not count refused registrations, so the real error keeps reaching the client", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 15; i += 1) {
      expect((await POST(post({ redirect_uris: ["https://evil.test/cb"] }))).status).toBe(400);
    }
    expect((await POST(post({ redirect_uris: [HOSTED] }))).status).toBe(201);
    warn.mockRestore();
  });

  it("caps a concurrent burst of valid registrations at the ceiling", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    mocks.create.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { id: "row-1", createdAt: new Date("2026-11-30T00:00:00.000Z"), ...data };
    });
    const results = await Promise.all(Array.from({ length: 30 }, () => POST(post({ redirect_uris: [HOSTED] }))));
    const statuses = results.map((res) => res.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(20);
    expect(mocks.create).toHaveBeenCalledTimes(10);
    warn.mockRestore();
    info.mockRestore();
  });

  it("answers a deeply nested refused body with 400, not a stack overflow", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const depth = 4000;
    const nested = "[".repeat(depth) + "]".repeat(depth);
    const res = await POST(post(`{"redirect_uris":["${HOSTED}"],"grant_types":${nested}}`));
    expect(res.status).toBe(400);
    expect(warn.mock.calls.some((c) => String(c[0]).includes("oauth_register_failed"))).toBe(false);
    warn.mockRestore();
  });

  it("prunes on every successful registration", async () => {
    await POST(post({ redirect_uris: [HOSTED] }));
    expect(mocks.prune).toHaveBeenCalledTimes(1);
    expect(mocks.prune.mock.calls[0][0]).toBeInstanceOf(Date);
  });

  it("still answers 201 when the prune fails", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mocks.prune.mockRejectedValue(new Error("db down"));
    const res = await POST(post({ redirect_uris: [HOSTED] }));
    expect(res.status).toBe(201);
    expect(String(warn.mock.calls[0]?.[0])).toContain("oauth_prune_failed");
    expect(String(warn.mock.calls[0]?.[0])).not.toContain("db down");
    warn.mockRestore();
  });

  it("logs registration and throttling without secrets or full redirect URIs", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await POST(post({ redirect_uris: [HOSTED], client_name: "Claude" }));
    for (let i = 0; i < 10; i += 1) await POST(post({ redirect_uris: [HOSTED] }));
    const lines = [...info.mock.calls, ...warn.mock.calls].map((c) => String(c[0]));
    const registered = lines.find((l) => l.includes("oauth_client_registered"));
    expect(registered).toContain("claude.ai");
    expect(registered).not.toContain(HOSTED);
    expect(registered).not.toMatch(/btoc_/);
    expect(lines.some((l) => l.includes("oauth_register_throttled"))).toBe(true);
    info.mockRestore();
    warn.mockRestore();
  });
});
