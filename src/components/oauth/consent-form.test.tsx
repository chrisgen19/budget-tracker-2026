import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConsentForm } from "@/components/oauth/consent-form";
import { MCP_SCOPES, READ_ONLY_SCOPES, isPrivilegedScope } from "@/lib/mcp/scopes";

const signOut = vi.fn();
vi.mock("next-auth/react", () => ({ signOut: (...args: unknown[]) => signOut(...args) }));

const PARAMS = {
  clientId: "btoc_abc",
  redirectUri: "https://claude.ai/api/mcp/auth_callback",
  state: "xyz",
  codeChallenge: "a".repeat(43),
  codeChallengeMethod: "S256" as const,
  scope: null,
  resource: null,
};

const renderForm = (writesEnabled = true) =>
  render(
    <ConsentForm
      clientName="Claude"
      redirectUri={PARAMS.redirectUri}
      userName="Christian"
      params={PARAMS}
      csrf="token"
      writesEnabled={writesEnabled}
    />,
  );

const box = (scope: string) => screen.getByRole("checkbox", { name: new RegExp(scope) });

beforeEach(() => {
  window.history.replaceState(null, "", "/oauth/authorize?client_id=btoc_abc&state=xyz");
});
afterEach(() => {
  vi.unstubAllGlobals();
  signOut.mockReset();
});

describe("ConsentForm", () => {
  it("shows no Profile-only copy and ends the write description with the expiry rule", () => {
    const { container } = renderForm();
    expect(container.textContent).not.toMatch(/below|Used by/);
    expect(container.textContent).toContain("Cannot delete a transaction. Replacing a receipt photo deletes the old photo once no transaction uses it. Must expire within 90 days.");
  });

  it("shows who is asking and who is signed in", () => {
    renderForm();
    expect(screen.getByRole("heading", { name: "Claude wants to use your budget" })).not.toBeNull();
    expect(screen.getByText("Signed in as Christian")).not.toBeNull();
  });

  it("Not you? signs out and returns to this authorize URL", () => {
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Not you?" }));
    expect(signOut).toHaveBeenCalledWith({
      callbackUrl: "/login?callbackUrl=" + encodeURIComponent("/oauth/authorize?client_id=btoc_abc&state=xyz"),
    });
  });

  it("starts with read scopes ticked and privileged scopes unticked", () => {
    renderForm();
    for (const scope of MCP_SCOPES) {
      const expected = READ_ONLY_SCOPES.includes(scope);
      expect((box(scope) as HTMLInputElement).checked).toBe(expected);
      expect(isPrivilegedScope(scope)).toBe(!expected);
    }
  });

  it("pulls Never back to 90 days when a write scope is ticked", () => {
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Never" }));
    fireEvent.click(box("transactions:write"));
    expect(screen.getByRole("button", { name: "90 days" }).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByRole("button", { name: "1 year" }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Never" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("warns when writes are switched off and a write box is ticked", () => {
    renderForm(false);
    const note = "Writes are switched off. Claude can't write until you turn them on in Profile > MCP Access.";
    expect(screen.queryByText(note)).toBeNull();
    fireEvent.click(box("labels:write"));
    expect(screen.getByText(note)).not.toBeNull();
    fireEvent.click(box("labels:write"));
    expect(screen.queryByText(note)).toBeNull();
  });

  it("does not warn when writes are on", () => {
    renderForm(true);
    fireEvent.click(box("labels:write"));
    expect(screen.queryByText(/Writes are switched off/)).toBeNull();
  });

  it("disables Allow with nothing ticked, and both buttons are 44px tall", () => {
    renderForm();
    const allow = screen.getByRole("button", { name: "Allow" });
    const deny = screen.getByRole("button", { name: "Deny" });
    expect((allow as HTMLButtonElement).disabled).toBe(false);
    expect(allow.className).toContain("min-h-11");
    expect(deny.className).toContain("min-h-11");
    for (const scope of READ_ONLY_SCOPES) fireEvent.click(box(scope));
    expect((allow as HTMLButtonElement).disabled).toBe(true);
  });

  it("posts the choice and navigates to redirectTo", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ redirectTo: "https://claude.ai/cb?code=1" }),
    });
    vi.stubGlobal("fetch", fetchMock);
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect((screen.getByRole("button", { name: "Deny" }) as HTMLButtonElement).disabled).toBe(true);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://claude.ai/cb?code=1"));
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({ decision: "allow", csrf: "token", expiresInDays: 90, params: PARAMS });
    expect(body.scopes).toEqual([...READ_ONLY_SCOPES]);
  });

  it("shows a session message with a link back here on 401", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({ error: "SESSION_EXPIRED" }) }),
    );
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByText("Your session ended. Log in again to continue.")).not.toBeNull();
    expect(screen.getByRole("link", { name: "Log in again" }).getAttribute("href")).toBe(
      "/login?callbackUrl=" + encodeURIComponent("/oauth/authorize?client_id=btoc_abc&state=xyz"),
    );
  });

  it("shows a generic message for other refusals and re-enables the buttons", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ ok: false, status: 400, json: async () => ({ error: "INVALID_REQUEST" }) }),
    );
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByText(/Something went wrong/)).not.toBeNull();
    expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("shows a retry message on a network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    renderForm();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(await screen.findByText(/Check your connection and try again/)).not.toBeNull();
    expect((screen.getByRole("button", { name: "Allow" }) as HTMLButtonElement).disabled).toBe(false);
  });
});
