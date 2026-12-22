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
}

export function createPendoRouter(agents: PendoAgent[]): PendoSDK {
  const fanOut = (method: string, call: (agent: PendoAgent) => void) => {
    for (const agent of agents) {
      try {
        call(agent);
      } catch (error) {
        console.warn(`Pendo ${method} failed for one agent`, error);
      }
    }
  };

  return {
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
