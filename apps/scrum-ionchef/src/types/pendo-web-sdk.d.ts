// @pendo/web-sdk ships no types. Only apps/all imports it.
declare module "@pendo/web-sdk" {
  export function initialize(
    options: PendoOptions & {
      publicAppId: string;
      env: string;
      contentHost?: string;
      dataHost?: string;
      globalKey?: string;
    },
  ): Promise<import("../lib/pendo-router").PendoAgent>;
}
