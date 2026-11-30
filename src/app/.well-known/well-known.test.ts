import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  authorizationServerMetadata,
  protectedResourceMetadata,
} from "@/lib/oauth/config";
import { GET as getResource } from "@/app/.well-known/oauth-protected-resource/route";
import { GET as getResourceMcp } from "@/app/.well-known/oauth-protected-resource/api/mcp/route";
import { GET as getServer } from "@/app/.well-known/oauth-authorization-server/route";

describe("OAuth discovery documents", () => {
  beforeEach(() => {
    vi.stubEnv("NEXTAUTH_URL", "https://budget.example.test/");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("serves protected resource metadata with a one hour cache", async () => {
    const res = await getResource();
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/application\/json/);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await res.json()).toEqual(protectedResourceMetadata());
  });

  it("serves the identical body at the path-suffixed URL", async () => {
    const a = await (await getResource()).json();
    const b = await (await getResourceMcp()).json();
    expect(b).toEqual(a);
  });

  it("serves authorization server metadata", async () => {
    const res = await getServer();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=3600");
    expect(await res.json()).toEqual(authorizationServerMetadata());
  });
});
