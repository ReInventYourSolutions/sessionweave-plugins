import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface Call { method: string; path: string; auth: string; body: any; at: number }

/** Minimal stand-in for the broker's remote-session surface (wire shapes taken from the broker code). */
export class MockBroker {
  server: Server;
  wss = new WebSocketServer({ noServer: true });
  calls: Call[] = [];
  sockets: WebSocket[] = [];
  wsUrls: string[] = [];
  acks: number[] = [];
  rsid = "rs-aaaa";
  reclaimToken = "reclaim-1";
  /** An older broker: this status with a body that has no error code (what an unknown route answers). */
  failPlain: number | null = null;
  failNext: { status: number; code: string } | null = null;
  mutePongs = false;
  hang = false; // never answer HTTP requests
  rejectWs: number | null = null; // HTTP status to refuse the upgrade with
  url = "";
  private seq = 0;

  constructor() {
    this.server = createServer((req, res) => void this.handle(req, res));
    this.server.on("upgrade", (req, socket, head) => {
      this.wsUrls.push(req.url ?? "");
      if (this.rejectWs !== null) {
        socket.write(`HTTP/1.1 ${this.rejectWs} X\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.sockets.push(ws);
        if (this.mutePongs) ws.pong = () => {};
        ws.on("message", (d) => {
          try { const m = JSON.parse(String(d)); if (typeof m.ack === "number") this.acks.push(m.ack); } catch { /* ignore */ }
        });
      });
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop(): Promise<void> {
    for (const s of this.sockets) s.terminate();
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
  push(name: string, payload: unknown): void {
    const s = this.sockets.at(-1)!;
    s.send(JSON.stringify({ name, payload, seq: ++this.seq }));
  }
  /** The broker ends the connection on purpose: a clean close with a reason. */
  closeSockets(code: number, reason: string): void { for (const s of this.sockets) s.close(code, reason); this.sockets = []; }
  dropSockets(): void { for (const s of this.sockets) s.terminate(); this.sockets = []; }
  callsTo(method: string, path: string): Call[] { return this.calls.filter((c) => c.method === method && c.path === path); }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const body = raw ? JSON.parse(raw) : undefined;
    const path = (req.url ?? "").split("?")[0]!;
    const call: Call = { method: req.method ?? "", path, auth: String(req.headers.authorization ?? ""), body, at: Date.now() };
    this.calls.push(call);
    if (this.hang) return; // leave the request open
    const json = (status: number, obj: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (this.failPlain !== null) { const st = this.failPlain; this.failPlain = null; return json(st, { detail: "Not Found" }); }
    if (this.failNext) {
      const f = this.failNext; this.failNext = null;
      return json(f.status, { error: { code: f.code, message: `mock ${f.code}` } });
    }
    if (call.method === "POST" && path === "/v1/remote-sessions") {
      if (body.reclaim_token && body.reclaim_token === this.reclaimToken) { /* same id */ } else if (body.name) this.rsid = `rs-${body.name}`;
      this.reclaimToken = `reclaim-${this.calls.length}`;
      return json(201, { remote_session_id: this.rsid, session_id: "sess-1", participant_id: "p-1", participant_token: "ptok", reclaim_token: this.reclaimToken });
    }
    if (call.method === "DELETE") { res.writeHead(204); return void res.end(); }
    if (path.endsWith("/messages")) return json(202, { message_id: "msg_1" });
    if (path.endsWith("/transcript")) return json(200, { seq: 1 });
    if (path.endsWith("/permissions")) return json(201, { status: "pending" });
    if (path.endsWith("/answer")) return json(200, { status: "answered" });
    json(404, { error: { code: "remote_session_not_found", message: "no" } });
  }
}
