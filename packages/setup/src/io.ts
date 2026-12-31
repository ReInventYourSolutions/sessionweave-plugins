// Everything the command touches outside itself, and the small helpers that use it.
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

export interface Io {
  env: Record<string, string | undefined>;
  home: string;
  platform: string;
  hostname: string;
  stdin: NodeJS.ReadableStream & { setRawMode?: (raw: boolean) => unknown };
  stdout: { write(data: string | Uint8Array): unknown };
  stderr: { write(data: string | Uint8Array): unknown };
  /** stdin is a terminal: a person can be asked. */
  isTTY: boolean;
  /** The guided way: the texts speak to that person. */
  guided?: boolean;
  fetch: typeof fetch;
  spawn: typeof spawn;
  now(): number;
  sleep(ms: number): Promise<void>;
}

// Whatever a broker or a program says, a token or a device code does not reach the conversation.
const SECRET_RE = /sw[ad]_[A-Za-z0-9_-]{16,}/g;

export function say(io: Io, ...lines: string[]): void {
  for (const line of lines) io.stdout.write(`${line.replace(SECRET_RE, "[hidden]")}\n`);
}

export function complain(io: Io, ...lines: string[]): void {
  for (const line of lines) io.stderr.write(`${line.replace(SECRET_RE, "[hidden]")}\n`);
}

/** Text from outside, safe to print: no control or formatting characters, bounded. */
export function clean(value: unknown, max = 200): string {
  return String(value ?? "").replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, " ").trim().slice(0, max);
}

/** Such text as one quoted value, which it cannot leave. */
export function quoted(value: unknown, max = 200): string {
  return `"${clean(value, max).replaceAll('"', "")}"`;
}

/** The absolute path of a program, looked up in this PATH only. Relative entries are skipped. */
export function findProgram(io: Io, name: string): string | null {
  for (const dir of (io.env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch { /* not here */ }
  }
  return null;
}

export interface Ran { code: number | null; output: string }

/** No shell, nothing on stdin. With `show` the program's output is passed through as it comes. */
export function run(io: Io, file: string, args: string[], opts: { timeout: number; show?: boolean }): Promise<Ran> {
  const env = { ...io.env };
  delete env.SW_ACCOUNT_TOKEN;
  return new Promise((resolve) => {
    const child = io.spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: opts.timeout });
    let output = "";
    const take = (to: Io["stdout"]) => (chunk: Buffer) => {
      if (opts.show) to.write(chunk);
      else if (output.length < 1_000_000) output += chunk.toString("utf8");
    };
    child.stdout?.on("data", take(io.stdout));
    child.stderr?.on("data", take(io.stderr));
    child.on("error", () => resolve({ code: null, output }));
    child.on("close", (code) => resolve({ code, output }));
  });
}

export class Cancelled extends Error {}

/** Lines typed at the terminal, one at a time; `hidden` turns the echo off. */
export class Input {
  private buffered = "";
  private readonly io: Io;
  constructor(io: Io) { this.io = io; }

  async line(prompt: string, hidden = false): Promise<string> {
    const { stdin } = this.io;
    // The echo goes off first: what is typed as soon as the prompt shows stays hidden.
    if (hidden) stdin.setRawMode?.(true);
    this.io.stderr.write(prompt);
    let typed = "";
    try {
      for (;;) {
        while (this.buffered) {
          const c = this.buffered[0]!;
          this.buffered = this.buffered.slice(1);
          if (c === "\r" || c === "\n") return typed;
          if (c === "\u0003") throw new Cancelled();
          if (c === "\u007f" || c === "\b") typed = typed.slice(0, -1);
          else if (typed.length <= 1024) typed += c;
        }
        const more = await this.chunk();
        if (more === null) return typed;
        this.buffered = more;
      }
    } finally {
      if (hidden) {
        stdin.setRawMode?.(false);
        this.io.stderr.write("\n");
      }
      stdin.pause();
    }
  }

  private chunk(): Promise<string | null> {
    const { stdin } = this.io;
    return new Promise((resolve) => {
      if ((stdin as { readableEnded?: boolean }).readableEnded) return resolve(null);
      const done = (value: string | null) => {
        stdin.off("data", onData);
        stdin.off("end", onEnd);
        stdin.pause();
        resolve(value);
      };
      const onData = (data: Buffer | string) => done(data.toString());
      const onEnd = () => done(null);
      stdin.on("data", onData);
      stdin.on("end", onEnd);
      stdin.resume();
    });
  }
}

/** All of stdin, or null when it is longer than `max` bytes. */
export async function readAll(io: Io, max: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of io.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > max) return null;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}
