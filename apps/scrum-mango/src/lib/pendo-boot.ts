// The page's index.html snippet loads pendo.js, so booting is one anonymous
// initialize. apps/all has no snippet: scripts/materialize.mjs replaces this file
// with scripts/fanout/pendo-boot.ts there.
// `npm run build` generates src/pendo-build.js with `pendo build create`, so
// every artifact reports its own build ID.
import { buildId } from "../pendo-build.js";

export async function bootPendo(): Promise<void> {
  // An env folder before its first Novus install has no snippet: nothing to boot.
  if (typeof pendo === "undefined") return;
  pendo.initialize({
    buildId,
    visitor: {
      id: '',
    },
  })
}
