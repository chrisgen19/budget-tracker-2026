import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ReturnAddressPanel } from "@/components/oauth/return-address-panel";

describe("ReturnAddressPanel", () => {
  it("names the Claude host", () => {
    render(<ReturnAddressPanel redirectUri="https://claude.ai/api/mcp/auth_callback" />);
    expect(screen.getByText("Returns to claude.ai")).not.toBeNull();
    expect(screen.getByText(/Only Allow if you just clicked Connect in Claude\./)).not.toBeNull();
  });

  it("names claude.com too", () => {
    render(<ReturnAddressPanel redirectUri="https://claude.com/api/mcp/auth_callback" />);
    expect(screen.getByText("Returns to claude.com")).not.toBeNull();
  });

  it("shows host and port for a loopback app", () => {
    render(<ReturnAddressPanel redirectUri="http://localhost:3118/callback" />);
    expect(screen.getByText("Returns to an app on this computer")).not.toBeNull();
    expect(screen.getByText("localhost:3118")).not.toBeNull();
  });
});
