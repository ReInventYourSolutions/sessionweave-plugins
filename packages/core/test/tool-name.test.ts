import assert from "node:assert/strict";
import { test } from "node:test";
import { displayTool, isOwnRemoteTool } from "../src/tool-name.ts";

test("displayTool shows an MCP tool as `tool (server)`, other names unchanged", () => {
  assert.equal(displayTool("mcp__plugin_sessionweave_sessionweave__remote_control"), "remote_control (plugin_sessionweave_sessionweave)");
  assert.equal(displayTool("mcp__github__create_issue"), "create_issue (github)");
  assert.equal(displayTool("Bash"), "Bash");
  assert.equal(displayTool("mcp__broken"), "mcp__broken");
  assert.equal(displayTool("mcp__a__"), "mcp__a__");
  assert.equal(displayTool(undefined), "tool");
});

test("isOwnRemoteTool is true only for this plugin's remote_send / remote_control", () => {
  for (const n of ["remote_send", "remote_control", "mcp__plugin_sessionweave_sessionweave__remote_control", "mcp__plugin_sessionweave_sessionweave__remote_send", "mcp__sessionweave__remote_send"]) {
    assert.equal(isOwnRemoteTool(n), true, n);
  }
  for (const n of ["Bash", "remote_sendx", "mcp__github__remote_send", "mcp__plugin_sessionweave_sessionweave__session_send", "mcp__sessionweave__remote_list", undefined]) {
    assert.equal(isOwnRemoteTool(n), false, String(n));
  }
});
