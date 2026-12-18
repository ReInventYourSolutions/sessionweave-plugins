import { Plugin } from "@opencode/plugin";
import { setupPlugin } from "./remote.ts";

/**
 * SessionWeave remote session control for opencode v2: follow and drive a session from the Cockpit.
 * One server serves many sessions; everything inside is keyed by sessionID.
 */
export default Plugin.define({
  id: "sessionweave",
  setup: (ctx) => setupPlugin(ctx),
});
