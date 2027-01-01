// A temporary home, a temporary PATH with recording stand-ins, and a run of main() that never leaks a secret.
import assert from "node:assert/strict";
import { spawn, type SpawnOptions } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after } from "node:test";
import { main } from "../src/main.ts";
import type { Io } from "../src/io.ts";
import { FakeBroker } from "./fake-broker.ts";

const brokers: FakeBroker[] = [];
const REAL_FETCH = globalThis.fetch;
/** The real network is only ever used towards 127.0.0.1. */
const loopbackOnly: typeof fetch = (input, init) => {
  if (new URL(String(input)).hostname !== "127.0.0.1") return Promise.reject(new TypeError("the tests do not leave this machine"));
  return REAL_FETCH(input, init);
};
after(() => { for (const b of brokers) b.stop(); });

export async function broker(): Promise<FakeBroker> {
  const b = await new FakeBroker().start();
  brokers.push(b);
  return b;
}

export class Harness {
  home = mkdtempSync(join(tmpdir(), "sws-home-"));
  bin = mkdtempSync(join(tmpdir(), "sws-bin-"));
  log = join(this.bin, "calls.log");
  env: Record<string, string | undefined> = { PATH: this.bin, CALLS: this.log };
  clock = 1_000_000;
  hostname = "test-host";
  onSleep: () => void = () => {};
  /** Called with everything written, as it is written: to change things between a question and its answer. */
  onWrite: (text: string) => void = () => {};
  /** The stdin of the last run. */
  stdin: Readable = Readable.from([]);
  spawned: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  /** Secrets the brokers do not know about (tokens typed by hand). */
  extraSecrets: string[] = [];

  /** A stand-in that records its arguments, then runs `body` (sh builtins only: the PATH holds nothing else). */
  fake(name: string, body = ""): void {
    const file = join(this.bin, name);
    writeFileSync(file, `#!/bin/sh\nprintf '%s' ${name} >> "$CALLS"\nfor a in "$@"; do printf '\\t%s' "$a" >> "$CALLS"; done\nprintf '\\n' >> "$CALLS"\n${body}\n`);
    chmodSync(file, 0o755);
  }

  calls(): string[][] {
    return existsSync(this.log) ? readFileSync(this.log, "utf8").split("\n").filter(Boolean).map((l) => l.split("\t")) : [];
  }

  dir(): string { return join(this.home, ".sessionweave", "remote"); }
  configFile(): string { return join(this.dir(), "config.json"); }
  pendingFile(): string { return join(this.dir(), "pending-login.json"); }
  config(): any { return JSON.parse(readFileSync(this.configFile(), "utf8")); }
  pending(): any { return existsSync(this.pendingFile()) ? JSON.parse(readFileSync(this.pendingFile(), "utf8")) : null; }
  files(): string[] { return existsSync(this.dir()) ? readdirSync(this.dir()).sort() : []; }
  writeConfig(text: string): void {
    mkdirSync(this.dir(), { recursive: true, mode: 0o700 });
    writeFileSync(this.configFile(), text, { mode: 0o600 });
  }
  save(url: string, token: string): void { this.writeConfig(JSON.stringify({ broker_url: url, account_token: token })); }

  /** The command as its own process, with the real clock and network. `preload` is imported before it. */
  cli(argv: string[], env: Record<string, string> = {}, preload?: string): Promise<{ code: number | null; signal: string | null; out: string; err: string }> {
    const entry = new URL("../src/cli.ts", import.meta.url).pathname;
    const flags = ["--experimental-strip-types", "--no-warnings", ...(preload ? ["--import", preload] : [])];
    const child = spawn(process.execPath, [...flags, entry, ...argv], {
      env: { HOME: this.home, PATH: this.bin, ...env }, stdio: ["ignore", "pipe", "pipe"], timeout: 20_000, killSignal: "SIGKILL",
    });
    let out = "";
    let err = "";
    child.stdout!.on("data", (d) => (out += d));
    child.stderr!.on("data", (d) => (err += d));
    return new Promise((resolve) => child.on("close", (code, signal) => {
      for (const secret of brokers.flatMap((b) => b.secrets)) assert.ok(!out.includes(secret) && !err.includes(secret), "a secret was printed");
      resolve({ code, signal, out, err });
    }));
  }

  async run(argv: string[], opts: { stdin?: string; isTTY?: boolean; platform?: string } = {}): Promise<{ code: number; out: string; err: string }> {
    let out = "";
    let err = "";
    const io: Io = {
      env: this.env,
      home: this.home,
      platform: opts.platform ?? "linux",
      hostname: this.hostname,
      stdin: (this.stdin = Readable.from(opts.stdin === undefined ? [] : [Buffer.from(opts.stdin)])),
      stdout: { write: (s: string | Uint8Array) => { out += String(s); this.onWrite(String(s)); return true; } },
      stderr: { write: (s: string | Uint8Array) => { err += String(s); this.onWrite(String(s)); return true; } },
      isTTY: opts.isTTY ?? false,
      fetch: globalThis.fetch === REAL_FETCH ? loopbackOnly : globalThis.fetch,
      spawn: ((command: string, args: string[], options: SpawnOptions) => {
        this.spawned.push({ command, args, options });
        return spawn(command, args, options);
      }) as Io["spawn"],
      now: () => this.clock,
      sleep: async (ms: number) => { this.clock += ms; this.onSleep(); },
    };
    const code = await main(argv, io);
    for (const secret of [...brokers.flatMap((b) => b.secrets), ...this.extraSecrets]) {
      assert.ok(!out.includes(secret), `stdout of "${argv.join(" ")}" contains a secret`);
      assert.ok(!err.includes(secret), `stderr of "${argv.join(" ")}" contains a secret`);
    }
    return { code, out, err };
  }
}

export const mode = async (path: string): Promise<number> => (await import("node:fs")).statSync(path).mode & 0o777;
