import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { hostname } from "node:os";
import { RemoteClient, loadConfig } from "@sessionweave/remote-core";
import { createChannel } from "./channel.ts";
import { startIpcServer } from "./ipc.ts";
import { channelsActiveFor, cleanStale, findClaudePid, readCurrent, socketPath } from "./paths.ts";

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
  sessionWaitMs: 15_000,
  log,
});

async function main(): Promise<void> {
  cleanStale();
  const ipc = await startIpcServer(socketPath(claudePid), ch.handleHook).catch((e) => { log(`hook socket unavailable: ${(e as Error).message}`); return null; });
  const stop = () => { void ch.shutdown().finally(() => { void ipc?.close(); process.exit(0); }); };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdin.on("end", stop);
  await ch.server.connect(new StdioServerTransport());
  void ch.bootstrap();
}

main().catch((e) => { log(`fatal: ${(e as Error).message}`); process.exit(1); });
