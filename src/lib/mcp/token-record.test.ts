import { describe, expect, it } from "vitest";
import { oauthClientView } from "@/lib/mcp/token-record";

describe("oauthClientView", () => {
  it("is null for a manual token", () => {
    expect(oauthClientView(null)).toBeNull();
  });

  it("reduces the client to its name and the host of its first redirect", () => {
    expect(
      oauthClientView({ clientName: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] })
    ).toEqual({ name: "Claude", redirectHost: "claude.ai" });
  });

  it("keeps the port of a loopback redirect", () => {
    expect(
      oauthClientView({ clientName: "Claude Code", redirectUris: ["http://localhost:54321/callback"] })
    ).toEqual({ name: "Claude Code", redirectHost: "localhost:54321" });
    expect(
      oauthClientView({ clientName: "Claude Code", redirectUris: ["http://127.0.0.1:8080/cb"] })
        ?.redirectHost
    ).toBe("127.0.0.1:8080");
  });

  it("falls back to an empty host for a malformed or missing redirect, never throwing", () => {
    expect(oauthClientView({ clientName: "X", redirectUris: ["not a url"] })).toEqual({
      name: "X",
      redirectHost: "",
    });
    expect(oauthClientView({ clientName: "X", redirectUris: [] })?.redirectHost).toBe("");
  });

  it("never carries the raw redirect URIs", () => {
    const view = oauthClientView({ clientName: "X", redirectUris: ["https://claude.ai/cb"] });
    expect(JSON.stringify(view)).not.toContain("/cb");
  });
});
