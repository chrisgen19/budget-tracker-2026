import { describe, expect, it, vi } from "vitest";
import { createAddressLimiter } from "@/lib/mcp/auth-throttle";

const T0 = 1_700_000_000_000;
const WINDOW_MS = 60_000;

const make = (name: string, overrides: Partial<{ max: number; maxTracked: number }> = {}) =>
  createAddressLimiter({ name, windowMs: WINDOW_MS, max: 3, maxTracked: 100, ...overrides });

describe("createAddressLimiter", () => {
  it("does not share counts between two instances", () => {
    const first = make("first");
    const second = make("second");

    for (let attempt = 0; attempt < 3; attempt += 1) first.record("203.0.113.7", T0);

    expect(first.budget("203.0.113.7", T0).exhausted).toBe(true);
    expect(second.budget("203.0.113.7", T0)).toEqual({ exhausted: false });
    expect(second.size()).toBe(0);
  });

  it("closes at max with a Retry-After of at least one second", () => {
    const limiter = make("limiter");
    for (let attempt = 0; attempt < 3; attempt += 1) limiter.record("a", T0);

    const budget = limiter.budget("a", T0 + WINDOW_MS - 1);
    expect(budget.exhausted).toBe(true);
    if (!budget.exhausted) return;
    expect(budget.retryAfterSeconds).toBe(1);
  });

  it("reopens once the window lapses", () => {
    const limiter = make("limiter");
    for (let attempt = 0; attempt < 3; attempt += 1) limiter.record("a", T0);

    expect(limiter.budget("a", T0 + WINDOW_MS - 1).exhausted).toBe(true);
    expect(limiter.budget("a", T0 + WINDOW_MS)).toEqual({ exhausted: false });
  });

  it("reset drops all state", () => {
    const limiter = make("limiter");
    limiter.record("a", T0);
    limiter.reset();
    expect(limiter.size()).toBe(0);
  });

  it("logs saturation under its own name", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const limiter = make("oauth_register", { maxTracked: 2 });

    limiter.record("a", T0);
    limiter.record("b", T0);
    limiter.record("c", T0);

    expect(String(warn.mock.calls[0]?.[0])).toContain("oauth_register_saturated");
    warn.mockRestore();
  });
});
