import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AGENT_START_TIMEOUT_MS, startFanout } from "./pendo-fanout";
import type { PendoAgent, PendoRouter } from "./pendo-router";

const env = (name: string) => ({ contentHost: `${name}.example.com`, agentId: `${name}-agent` });

function spyAgent() {
  return {
    identify: vi.fn(),
    updateOptions: vi.fn(),
    clearSession: vi.fn(),
    track: vi.fn(),
    trackAgent: vi.fn(),
    pageLoad: vi.fn(),
    isReady: vi.fn(() => true),
    getVisitorId: vi.fn(() => "v1"),
    getAccountId: vi.fn(() => "a1"),
  } satisfies PendoAgent;
}

const router = () => (globalThis as unknown as { pendo: PendoRouter }).pendo;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("pendo", undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("startFanout", () => {
  it("registers the healthy agents when one hangs and one rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = spyAgent();
    const last = spyAgent();
    const starts: Record<string, () => Promise<PendoAgent>> = {
      "first.example.com": () => Promise.resolve(first),
      "hangs.example.com": () => new Promise<PendoAgent>(() => {}),
      "rejects.example.com": () => Promise.reject(new Error("boom")),
      "last.example.com": () => Promise.resolve(last),
    };
    const done = vi.fn();

    void startFanout(["first", "hangs", "rejects", "last"].map(env), (e) => starts[e.contentHost]()).then(done);
    await vi.advanceTimersByTimeAsync(AGENT_START_TIMEOUT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(done).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(router().agentCount).toBe(2);
    // Two of the four configured envs are missing, so the router is not ready.
    expect(router().isReady()).toBe(false);
    // Each surviving agent keeps its own env's id despite the gap between them.
    router().trackAgent("prompt", { agentId: "passed" });
    expect(first.trackAgent).toHaveBeenCalledExactlyOnceWith("prompt", { agentId: "first-agent" }, undefined);
    expect(last.trackAgent).toHaveBeenCalledExactlyOnceWith("prompt", { agentId: "last-agent" }, undefined);
  });

  it("is ready when every env started, without waiting for the timeout", async () => {
    await startFanout([env("first"), env("last")], () => Promise.resolve(spyAgent()));

    expect(router().agentCount).toBe(2);
    expect(router().isReady()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});
