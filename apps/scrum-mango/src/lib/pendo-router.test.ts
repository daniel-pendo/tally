import { afterEach, describe, expect, it, vi } from "vitest";
import { createPendoRouter, registerGlobalPendo, type PendoAgent } from "./pendo-router";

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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("createPendoRouter", () => {
  it("fans identify/updateOptions/track/trackAgent/clearSession/pageLoad to every agent", () => {
    const agents = [spyAgent(), spyAgent()];
    const router = createPendoRouter(agents);
    const options = { visitor: { id: "v1" } };

    router.identify(options);
    router.updateOptions(options);
    router.track("goal_created", { amount: 5 });
    router.trackAgent("prompt", { agentId: "a" }, { extra: 1 });
    router.clearSession();
    router.pageLoad();

    for (const agent of agents) {
      expect(agent.identify).toHaveBeenCalledExactlyOnceWith(options);
      expect(agent.updateOptions).toHaveBeenCalledExactlyOnceWith(options);
      expect(agent.track).toHaveBeenCalledExactlyOnceWith("goal_created", { amount: 5 });
      expect(agent.trackAgent).toHaveBeenCalledExactlyOnceWith("prompt", { agentId: "a" }, { extra: 1 });
      expect(agent.clearSession).toHaveBeenCalledOnce();
      expect(agent.pageLoad).toHaveBeenCalledOnce();
    }
  });

  it("gives each agent its own env's agentId and leaves other props alone", () => {
    const agents = [spyAgent(), spyAgent()];
    const router = createPendoRouter(agents, 2, ["dev-agent", "scrum-agent"]);

    router.trackAgent("prompt", { agentId: "passed", content: "hi" }, { extra: 1 });
    router.track("assistant_error", { agentId: "passed", code: "x" });
    router.track("goal_created", { amount: 5 });

    for (const [index, agentId] of ["dev-agent", "scrum-agent"].entries()) {
      expect(agents[index].trackAgent).toHaveBeenCalledExactlyOnceWith(
        "prompt",
        { agentId, content: "hi" },
        { extra: 1 },
      );
      expect(agents[index].track.mock.calls).toEqual([
        ["assistant_error", { agentId, code: "x" }],
        ["goal_created", { amount: 5 }],
      ]);
    }
  });

  it("keeps the passed agentId for an env that has none", () => {
    const agents = [spyAgent(), spyAgent()];
    const router = createPendoRouter(agents, 2, ["", "scrum-agent"]);

    router.trackAgent("prompt", { agentId: "passed" });
    router.track("assistant_error", { agentId: "passed" });

    expect(agents[0].trackAgent).toHaveBeenCalledExactlyOnceWith("prompt", { agentId: "passed" }, undefined);
    expect(agents[0].track).toHaveBeenCalledExactlyOnceWith("assistant_error", { agentId: "passed" });
    expect(agents[1].track).toHaveBeenCalledExactlyOnceWith("assistant_error", { agentId: "scrum-agent" });
  });

  it("a failing agent does not stop the others", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failing = spyAgent();
    const healthy = spyAgent();
    failing.track.mockImplementation(() => {
      throw new Error("boom");
    });

    expect(() => createPendoRouter([failing, healthy]).track("goal_created")).not.toThrow();

    expect(healthy.track).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledOnce();
  });

  it("does not forward initialize, because agents are initialized at boot", () => {
    const initialize = vi.fn();
    const router = createPendoRouter([{ ...spyAgent(), initialize } as PendoAgent]);

    router.initialize({ visitor: { id: "" } });

    expect(initialize).not.toHaveBeenCalled();
  });

  it("calls each method with the agent as its receiver", () => {
    const agent = { ...spyAgent(), name: "dev", seen: "" };
    agent.pageLoad = vi.fn(function (this: typeof agent) {
      this.seen = this.name;
    });

    createPendoRouter([agent]).pageLoad();

    expect(agent.seen).toBe("dev");
  });
});

describe("the router's read-only getters", () => {
  it("is ready only when every configured agent started and is ready", () => {
    const loading = spyAgent();
    loading.isReady.mockReturnValue(false);

    expect(createPendoRouter([spyAgent(), spyAgent()], 2).isReady()).toBe(true);
    expect(createPendoRouter([spyAgent(), loading], 2).isReady()).toBe(false);
    expect(createPendoRouter([spyAgent()], 2).isReady()).toBe(false);
    expect(createPendoRouter([], 0).isReady()).toBe(false);
  });

  it("reports how many agents it routes to", () => {
    expect(createPendoRouter([spyAgent(), spyAgent()]).agentCount).toBe(2);
  });

  it("returns an id only when every agent holds the same one", () => {
    const other = spyAgent();
    other.getVisitorId.mockReturnValue("v2");
    const router = createPendoRouter([spyAgent(), other]);

    expect(router.getVisitorId()).toBe("");
    expect(router.getAccountId()).toBe("a1");
    expect(createPendoRouter([]).getVisitorId()).toBe("");
  });
});

describe("registerGlobalPendo", () => {
  it("exposes the router on globalThis.pendo", () => {
    vi.stubGlobal("pendo", undefined);
    const router = createPendoRouter([]);

    registerGlobalPendo(router);

    expect((globalThis as { pendo?: unknown }).pendo).toBe(router);
  });
});
