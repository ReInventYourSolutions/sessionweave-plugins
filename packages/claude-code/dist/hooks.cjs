"use strict";

// ../core/src/tool-name.ts
function displayTool(name) {
  if (typeof name !== "string" || !name) return "tool";
  const m = /^mcp__(.+?)__(.+)$/.exec(name);
  return m ? `${m[2]} (${m[1]})` : name;
}
var OWN = /^(?:mcp__(?:plugin_sessionweave_sessionweave|sessionweave)__)?remote_(?:send|control)$/;
function isOwnRemoteTool(name) {
  return typeof name === "string" && OWN.test(name);
}

// src/paths.ts
var import_node_child_process = require("node:child_process");
var import_node_fs = require("node:fs");
var import_node_os = require("node:os");
var import_node_path = require("node:path");
var import_node_crypto = require("node:crypto");
function claudeDir(opts) {
  return (0, import_node_path.join)(opts?.home ?? (0, import_node_os.homedir)(), ".sessionweave", "remote", "claude");
}
function ensureDir(opts) {
  const home = opts?.home ?? (0, import_node_os.homedir)();
  for (const d of [(0, import_node_path.join)(home, ".sessionweave"), (0, import_node_path.join)(home, ".sessionweave", "remote"), claudeDir(opts)]) {
    if (!(0, import_node_fs.existsSync)(d)) (0, import_node_fs.mkdirSync)(d, { mode: 448 });
    (0, import_node_fs.chmodSync)(d, 448);
  }
  return claudeDir(opts);
}
var currentFile = (pid, opts) => (0, import_node_path.join)(claudeDir(opts), `current-${pid}.json`);
var socketPath = (pid, opts) => (0, import_node_path.join)(claudeDir(opts), `sock-${pid}`);
function writeCurrent(pid, data, opts) {
  ensureDir(opts);
  const file = currentFile(pid, opts);
  const tmp = `${file}.${(0, import_node_crypto.randomBytes)(6).toString("hex")}.tmp`;
  (0, import_node_fs.writeFileSync)(tmp, JSON.stringify({ ...data, claude_pid: pid }), { mode: 384 });
  (0, import_node_fs.chmodSync)(tmp, 384);
  (0, import_node_fs.renameSync)(tmp, file);
}
var alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
function cleanStale(opts) {
  let names;
  try {
    names = (0, import_node_fs.readdirSync)(claudeDir(opts));
  } catch {
    return;
  }
  for (const n of names) {
    const m = /^(?:current-(\d+)\.json|sock-(\d+))$/.exec(n);
    const pid = m ? Number(m[1] ?? m[2]) : NaN;
    if (Number.isInteger(pid) && !alive(pid)) (0, import_node_fs.rmSync)((0, import_node_path.join)(claudeDir(opts), n), { force: true });
  }
}
var SHELLS = /* @__PURE__ */ new Set(["sh", "bash", "dash", "zsh", "ash", "fish"]);
function psLookup(pid) {
  try {
    const out = (0, import_node_child_process.execFileSync)("ps", ["-o", "ppid=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 2e3, stdio: ["ignore", "pipe", "ignore"] }).trim();
    const m = /^(\d+)\s+(.+)$/.exec(out);
    if (!m) return null;
    return { ppid: Number(m[1]), comm: m[2].split("/").pop() };
  } catch {
    return null;
  }
}
function findClaudePid(startPid = process.ppid, look = psLookup) {
  let pid = startPid;
  for (let i = 0; i < 4; i++) {
    const info = look(pid);
    if (!info || !SHELLS.has(info.comm.replace(/^-/, ""))) return pid;
    if (info.ppid <= 1) return pid;
    pid = info.ppid;
  }
  return pid;
}

// src/ipc.ts
var import_node_net = require("node:net");
function ipcCall(path, req, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    let buf = "";
    const sock = (0, import_node_net.connect)(path);
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(t);
      sock.destroy();
      resolve(r);
    };
    const t = setTimeout(() => finish(null), timeoutMs);
    sock.setEncoding("utf8");
    sock.on("connect", () => sock.write(JSON.stringify(req) + "\n"));
    sock.on("data", (d) => {
      buf += d;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      try {
        const v = JSON.parse(buf.slice(0, nl));
        finish(
          v?.action === "block" && typeof v.reason === "string" ? { action: "block", reason: v.reason } : typeof v?.notice === "string" ? { action: "pass", notice: v.notice } : { action: "pass" }
        );
      } catch {
        finish(null);
      }
    });
    sock.on("error", () => finish(null));
    sock.on("close", () => finish(null));
  });
}

// src/hooks.ts
var MIRROR_TIMEOUT_MS = 2e3;
var SEND_TIMEOUT_MS = 18e3;
var oneLine = (s, max) => {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}\u2026` : t;
};
function inputSummary(input) {
  if (!input || typeof input !== "object") return "";
  const i = input;
  for (const k of ["command", "file_path", "filePath", "path", "pattern", "query", "url", "description"]) {
    if (typeof i[k] === "string") return oneLine(i[k], 200);
  }
  try {
    return oneLine(JSON.stringify(i), 200);
  } catch {
    return "";
  }
}
function responseSummary(resp) {
  if (resp == null) return "";
  if (typeof resp === "string") return oneLine(resp, 200);
  const r = resp;
  const parts = ["stdout", "stderr", "content", "output", "error"].filter((k) => typeof r[k] === "string" && r[k]).map((k) => r[k]);
  if (parts.length) return oneLine(parts.join(" "), 200);
  try {
    return oneLine(JSON.stringify(resp), 200);
  } catch {
    return "";
  }
}
function toolEntry(p) {
  const args = inputSummary(p.tool_input);
  const res = responseSummary(p.tool_response);
  return { role: "tool", text: `${displayTool(p.tool_name)}${args ? ` ${args}` : ""}${res ? ` \u2192 ${res}` : ""}` };
}
async function handleHook(p, deps) {
  if (!p || typeof p !== "object" || typeof p.hook_event_name !== "string") return null;
  const sid = typeof p.session_id === "string" ? p.session_id : "";
  try {
    switch (p.hook_event_name) {
      case "SessionStart": {
        if (!sid) return null;
        const pid = deps.claudePid();
        cleanStale(deps.paths);
        writeCurrent(pid, {
          session_id: sid,
          ...typeof p.transcript_path === "string" ? { transcript_path: p.transcript_path } : {},
          ...typeof p.cwd === "string" ? { cwd: p.cwd } : {},
          ...typeof p.source === "string" ? { source: p.source } : {}
        }, deps.paths);
        await deps.call({ op: "session_start", session_id: sid, ...typeof p.source === "string" ? { source: p.source } : {} }, MIRROR_TIMEOUT_MS);
        return null;
      }
      case "UserPromptSubmit": {
        if (typeof p.prompt !== "string") return null;
        const typedMention = /^\s*@rs-/i.test(p.prompt);
        const r = await deps.call({ op: "prompt", session_id: sid, prompt: p.prompt }, typedMention ? SEND_TIMEOUT_MS : MIRROR_TIMEOUT_MS);
        if (r?.action === "block") return { decision: "block", reason: r.reason };
        if (r === null && typedMention) {
          return { decision: "block", reason: "[SessionWeave \xB7 not sent?] SessionWeave remote control did not answer, so whether this @rs- message was sent is unknown. It was not passed to the model. Check the Cockpit before sending it again." };
        }
        return r?.action === "pass" && r.notice ? { systemMessage: r.notice } : null;
      }
      case "PostToolUse":
        await deps.call({
          op: "mirror",
          session_id: sid,
          entries: isOwnRemoteTool(p.tool_name) ? [] : [toolEntry(p)],
          ...typeof p.tool_name === "string" ? { tool: { name: p.tool_name, input: p.tool_input } } : {}
        }, MIRROR_TIMEOUT_MS);
        return null;
      case "PostToolUseFailure": {
        const err = typeof p.error === "string" ? p.error : "";
        await deps.call({
          op: "mirror",
          session_id: sid,
          entries: isOwnRemoteTool(p.tool_name) ? [] : [{ role: "tool", text: `${toolEntry({ tool_name: p.tool_name, tool_input: p.tool_input }).text} \u2192 error: ${oneLine(err, 200)}` }],
          ...typeof p.tool_name === "string" ? { tool: { name: p.tool_name, input: p.tool_input, failed: true } } : {}
        }, MIRROR_TIMEOUT_MS);
        return null;
      }
      case "Stop": {
        const text = typeof p.last_assistant_message === "string" ? p.last_assistant_message.trim() : "";
        await deps.call({ op: "mirror", session_id: sid, entries: text ? [{ role: "assistant", text }] : [], turn_end: true }, MIRROR_TIMEOUT_MS);
        return null;
      }
    }
  } catch {
  }
  return null;
}
function realDeps() {
  let pid = null;
  const claudePid = () => pid ??= findClaudePid(process.ppid);
  return { claudePid, call: (req, ms) => ipcCall(socketPath(claudePid()), req, ms) };
}

// src/hooks-main.ts
var raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  raw += d;
});
process.stdin.on("end", () => {
  void (async () => {
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch {
    }
    const out = await handleHook(payload, realDeps());
    if (out) process.stdout.write(JSON.stringify(out) + "\n");
    process.exit(0);
  })();
});
