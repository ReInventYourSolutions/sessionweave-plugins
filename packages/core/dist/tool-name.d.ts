/** `mcp__<server>__<tool>` shown as `tool (server)`; any other name unchanged. */
export declare function displayTool(name: unknown): string;
/** This plugin's own tools (`remote_send`, `remote_control`): their calls are plumbing, never mirrored to the transcript. */
export declare function isOwnRemoteTool(name: unknown): boolean;
