import { describe, expect, it } from "vitest";
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { MCP_SCOPES } from "@/lib/mcp/scopes";
import {
  OAUTH_LIMITS,
  authorizationServerMetadata,
  mcpResourceUrl,
  oauthIssuer,
  protectedResourceMetadata,
  protectedResourceMetadataUrl,
} from "./config";

const env = { NEXTAUTH_URL: "https://b.test/" };

describe("oauth config", () => {
  it("strips trailing slashes from the issuer", () => {
    expect(oauthIssuer({ NEXTAUTH_URL: "https://b.test///" })).toBe("https://b.test");
  });

  it("canonicalises the origin", () => {
    expect(oauthIssuer({ NEXTAUTH_URL: "https://Budget.Example.test:443/" })).toBe("https://budget.example.test");
    expect(oauthIssuer({ NEXTAUTH_URL: "https://b.test/base//" })).toBe("https://b.test/base");
  });

  it("throws when NEXTAUTH_URL is not a URL", () => {
    expect(() => oauthIssuer({ NEXTAUTH_URL: "not a url" })).toThrow("NEXTAUTH_URL is not a valid URL");
  });

  it("throws when NEXTAUTH_URL is blank or missing", () => {
    expect(() => oauthIssuer({})).toThrow("NEXTAUTH_URL is not set");
    expect(() => oauthIssuer({ NEXTAUTH_URL: "  " })).toThrow("NEXTAUTH_URL is not set");
  });

  it("derives the resource and metadata URLs", () => {
    expect(mcpResourceUrl(env)).toBe("https://b.test/api/mcp");
    expect(protectedResourceMetadataUrl(env)).toBe(
      "https://b.test/.well-known/oauth-protected-resource/api/mcp",
    );
  });

  it("serves protected resource metadata that the SDK schema accepts", () => {
    const doc = protectedResourceMetadata(env);
    expect(OAuthProtectedResourceMetadataSchema.safeParse(doc).success).toBe(true);
    expect(doc.resource).toBe("https://b.test/api/mcp");
    expect(doc.authorization_servers).toEqual(["https://b.test"]);
    expect(doc.scopes_supported).toEqual([...MCP_SCOPES]);
    expect(doc.scopes_supported).not.toContain("offline_access");
    expect(doc.bearer_methods_supported).toEqual(["header"]);
  });

  it("serves authorization server metadata that the SDK schema accepts", () => {
    const doc = authorizationServerMetadata(env);
    expect(OAuthMetadataSchema.safeParse(doc).success).toBe(true);
    expect(doc.issuer).toBe("https://b.test");
    expect(doc.authorization_endpoint).toBe("https://b.test/oauth/authorize");
    expect(doc.token_endpoint).toBe("https://b.test/api/oauth/token");
    expect(doc.registration_endpoint).toBe("https://b.test/api/oauth/register");
    expect(doc.revocation_endpoint).toBe("https://b.test/api/oauth/revoke");
    expect(doc.response_types_supported).toEqual(["code"]);
    expect(doc.grant_types_supported).toEqual(["authorization_code", "refresh_token"]);
    expect(doc.code_challenge_methods_supported).toEqual(["S256"]);
    expect(doc.token_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(doc.revocation_endpoint_auth_methods_supported).toEqual(["none"]);
    expect(doc.scopes_supported).toEqual([...MCP_SCOPES, "offline_access"]);
    expect(doc.authorization_response_iss_parameter_supported).toBe(true);
    expect(doc).not.toHaveProperty("client_id_metadata_document_supported");
  });

  it("pins the limits", () => {
    expect(OAUTH_LIMITS).toEqual({
      accessTokenSeconds: 3600,
      codeSeconds: 60,
      refreshReuseGraceMs: 60_000,
      unusedClientMaxAgeMs: 86_400_000,
      registerPerHour: 10,
    });
  });
});
