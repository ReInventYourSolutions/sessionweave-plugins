import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { hostname } from "node:os";
import { RemoteClient, loadConfig } from "@sessionweave/remote-core";
import { createChannel } from "./channel.ts";
import { startIpcServerWithRetry } from "./ipc.ts";
import { channelsActiveFor, cleanStale, ensureDir, findClaudePid, readCurrent, readTail, socketPath } from "./paths.ts";

// stdout belongs to the MCP protocol; everything we say goes to stderr (never tokens).
const log = (m: string) => process.stderr.write(`[sessionweave] ${m}\n`);

const claudePid = findClaudePid(process.ppid);
const channelsActive = channelsActiveFor(claudePid);
if (!channelsActive) {
  log("this Claude Code was not started with the SessionWeave channel: remote control will be outbound only " +
    "(restart with --dangerously-load-development-channels plugin:sessionweave@sessionweave to receive messages)");
}

const ch = createChannel({
  claudePid,
  createClient: (o) => new RemoteClient(o),
  loadConfig: () => loadConfig(),
  hostname: () => hostname(),
  channelsActive: () => channelsActive,
  readCurrent: () => readCurrent(claudePid),
  readTranscript: (path) => readTail(path),
  sessionWaitMs: 15_000,
  log,
});

async function main(): Promise<void> {
  cleanStale();
  // The directory may not exist on a first run (only the SessionStart hook created it, racing this start):
  // create it here, and keep retrying in the background instead of staying without a hook socket for good.
  let ipc: { close(): Promise<void> } | null = null;
  let stopping = false;
  void startIpcServerWithRetry(socketPath(claudePid), ch.handleHook, { ensureDir: () => { ensureDir(); }, log }).then((srv) => {
    ipc = srv;
    if (stopping) void srv?.close();
  });
  const stop = () => { stopping = true; void ch.shutdown().finally(() => { void ipc?.close(); process.exit(0); }); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdin.on("end", stop);
  await ch.server.connect(new StdioServerTransport());
  void ch.bootstrap();
}

main().catch((e) => { log(`fatal: ${(e as Error).message}`); process.exit(1); });
