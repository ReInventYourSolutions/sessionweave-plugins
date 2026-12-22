/** `mcp__<server>__<tool>` shown as `tool (server)`; any other name unchanged. */
export function displayTool(name: unknown): string {
  if (typeof name !== "string" || !name) return "tool";
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[2]} (${m[1]})` : name;
}

const OWN = /^(?:mcp__(?:plugin_sessionweave_sessionweave|sessionweave)__)?remote_(?:send|control)$/;

/** This plugin's own tools (`remote_send`, `remote_control`): their calls are plumbing, never mirrored to the transcript. */
export function isOwnRemoteTool(name: unknown): boolean {
  return typeof name === "string" && OWN.test(name);
}
