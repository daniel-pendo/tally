// Starts one agent per env and registers the router over those that started.
// Used by the fan-out boot (scripts/fanout/pendo-boot.ts).
import { createPendoRouter, registerGlobalPendo, type PendoAgent } from "./pendo-router";

/** How long one agent may take to start. The app does not render until boot ends. */
export const AGENT_START_TIMEOUT_MS = 5000;

export interface FanoutEnv {
  contentHost: string;
  agentId: string;
}

// initialize() waits on a config.json download that has no timeout of its own.
function withTimeout<T>(start: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`No start after ${AGENT_START_TIMEOUT_MS} ms`)),
      AGENT_START_TIMEOUT_MS,
    );
    start.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

export async function startFanout<E extends FanoutEnv>(
  envs: E[],
  startAgent: (env: E, index: number) => Promise<PendoAgent>,
): Promise<void> {
  const results = await Promise.allSettled(envs.map((env, index) => withTimeout(startAgent(env, index))));
  const agents: PendoAgent[] = [];
  const agentIds: string[] = [];
  results.forEach((result, index) => {
    if (result.status === "fulfilled") {
      agents.push(result.value);
      agentIds.push(envs[index].agentId);
    } else {
      console.warn(`Pendo agent for ${envs[index].contentHost} failed to start`, result.reason);
    }
  });
  registerGlobalPendo(createPendoRouter(agents, envs.length, agentIds));
}
