// Fan-out boot, copied over src/lib/pendo-boot.ts in apps/all only (edit it in
// scripts/fanout/). Starts one web SDK agent per env and routes the app's Pendo
// calls to all of them.
import { initialize } from "@pendo/web-sdk";
import { PENDO_ENVS } from "./pendo-envs.generated";
import { startFanout } from "./pendo-fanout";

function startAgent({ apiKey, env, dataHost, contentHost }: (typeof PENDO_ENVS)[number], index: number) {
  return initialize({
    publicAppId: apiKey,
    env,
    contentHost,
    // When unset, the dataHost in the env's config.json applies.
    ...(dataHost ? { dataHost } : {}),
    // Each agent needs its own global; window.pendo belongs to the router.
    globalKey: `pendo_agent_${index}`,
    visitor: { id: "" },
  });
}

export function bootPendo(): Promise<void> {
  return startFanout(PENDO_ENVS, startAgent);
}
