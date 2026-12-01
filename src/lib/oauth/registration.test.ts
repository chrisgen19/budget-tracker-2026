import { describe, expect, it } from "vitest";
import { describeRefusedBody, findRegistrationProblem } from "./registration";
import { isAllowedRedirectUri } from "./redirect-uris";

const HOSTED = "https://claude.ai/api/mcp/auth_callback";

describe("findRegistrationProblem", () => {
  it.each(["none", "client_secret_post", "client_secret_basic", undefined])(
    "accepts token_endpoint_auth_method %s",
    (method) => {
      expect(
        findRegistrationProblem({ redirect_uris: [HOSTED], token_endpoint_auth_method: method }, isAllowedRedirectUri),
      ).toBeNull();
    },
  );

  it.each(["private_key_jwt", "client_secret_jwt", "", 7, null])("refuses token_endpoint_auth_method %j", (method) => {
    expect(
      findRegistrationProblem({ redirect_uris: [HOSTED], token_endpoint_auth_method: method }, isAllowedRedirectUri)
        ?.error,
    ).toBe("invalid_client_metadata");
  });
});

describe("describeRefusedBody", () => {
  it("names the body type when it is not an object", () => {
    expect(describeRefusedBody([1])).toEqual({ bodyType: "array" });
    expect(describeRefusedBody("x")).toEqual({ bodyType: "string" });
  });

  it("logs redirect hosts, never paths or queries, and marks unparseable entries", () => {
    const fields = describeRefusedBody({ redirect_uris: ["http://localhost:3334/oauth/callback?code=abc", "nope", 3] });
    expect(fields.redirectHosts).toEqual(["http://localhost:3334", "<unparseable>", "<number>"]);
    expect(JSON.stringify(fields)).not.toContain("abc");
  });

  it("clips long strings and long arrays", () => {
    const fields = describeRefusedBody({
      client_name: "n".repeat(500),
      grant_types: Array.from({ length: 50 }, (_, i) => `g${i}`),
      redirect_uris: Array.from({ length: 50 }, () => HOSTED),
    });
    expect(String(fields.clientName)).toHaveLength(64);
    expect(fields.grantTypes).toHaveLength(5);
    expect(fields.redirectHosts).toHaveLength(5);
  });

  it("logs only the host of a redirect_uris sent as a single string", () => {
    const fields = describeRefusedBody({ redirect_uris: "http://localhost:3334/oauth/callback?state=SECRET" });
    expect(fields.redirectHosts).toBe("http://localhost:3334");
    expect(JSON.stringify(fields)).not.toContain("SECRET");
    expect(describeRefusedBody({ redirect_uris: 5 }).redirectHosts).toBe("<number>");
    expect(describeRefusedBody({}).redirectHosts).toBeUndefined();
  });

  it("describes ~4,000 nested arrays without recursing", () => {
    const depth = 4000;
    const nested: unknown = JSON.parse("[".repeat(depth) + "]".repeat(depth));
    expect(describeRefusedBody({ grant_types: nested }).grantTypes).toEqual(["<array>"]);
  });

  it("reports the type of a non-string auth method rather than its value", () => {
    expect(describeRefusedBody({ token_endpoint_auth_method: { a: 1 } }).tokenEndpointAuthMethod).toBe("object");
  });
});
