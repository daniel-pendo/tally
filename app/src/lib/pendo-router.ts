// Sends every explicit Pendo call to several web SDK agents. With more than one
// agent on a page `window.pendo` is last-one-wins, so only one of them would see
// the app's identify/track calls without this.

export interface PendoAgent {
  identify(o: PendoOptions): void;
  updateOptions(o: PendoOptions): void;
  clearSession(): void;
  track(name: string, props?: Record<string, unknown>): void;
  trackAgent(type: string, props: Record<string, unknown>, eventProps?: Record<string, unknown>): void;
  pageLoad(): void;
  isReady(): boolean;
  getVisitorId(): string;
  getAccountId(): string;
}

// The read-only members are what the usage bot checks; the snippet's agent has
// the three getters itself, so only the router adds agentCount.
export type PendoRouter = PendoSDK &
  Pick<PendoAgent, "isReady" | "getVisitorId" | "getAccountId"> & { agentCount: number };

/** `expected` is how many agents should have started; with fewer the router never reports ready. */
export function createPendoRouter(agents: PendoAgent[], expected = agents.length): PendoRouter {
  const fanOut = (method: string, call: (agent: PendoAgent) => void) => {
    for (const agent of agents) {
      try {
        call(agent);
      } catch (error) {
        console.warn(`Pendo ${method} failed for one agent`, error);
      }
    }
  };

  // "" when the agents disagree, so one env holding the wrong id is not hidden.
  const sharedId = (read: (agent: PendoAgent) => string) => {
    const ids = new Set(agents.map(read));
    return ids.size === 1 ? [...ids][0] : "";
  };

  return {
    agentCount: agents.length,
    isReady: () => agents.length > 0 && agents.length === expected && agents.every((agent) => agent.isReady()),
    getVisitorId: () => sharedId((agent) => agent.getVisitorId()),
    getAccountId: () => sharedId((agent) => agent.getAccountId()),
    // Agents are initialized once, at boot, each with its own key.
    initialize: () => {},
    identify: (o) => fanOut("identify", (agent) => agent.identify(o)),
    updateOptions: (o) => fanOut("updateOptions", (agent) => agent.updateOptions(o)),
    clearSession: () => fanOut("clearSession", (agent) => agent.clearSession()),
    track: (name, props) => fanOut("track", (agent) => agent.track(name, props)),
    trackAgent: (type, props, eventProps) =>
      fanOut("trackAgent", (agent) => agent.trackAgent(type, props, eventProps)),
    pageLoad: () => fanOut("pageLoad", (agent) => agent.pageLoad()),
  };
}

export function registerGlobalPendo(router: PendoSDK): void {
  (globalThis as typeof globalThis & { pendo: PendoSDK }).pendo = router;
}
