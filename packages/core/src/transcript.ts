export interface TranscriptEntry {
  role: "user" | "assistant" | "tool" | "note";
  text: string;
  ts_ms?: number;
}

type Waiter = { resolve: () => void; reject: (e: unknown) => void };
export const MAX_ENTRIES_PER_POST = 50;

/**
 * Coalesces transcript entries: at most one post per `intervalMs`. The first entry after a quiet
 * period posts at once (synchronously from add()); entries arriving inside the window are sent
 * together when it ends. add() resolves when its entries are posted, rejects if that post failed.
 */
export class TranscriptBatcher {
  private pending: { entry: TranscriptEntry; waiter: Waiter }[] = [];
  private lastPostAt = -Infinity;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<void> = Promise.resolve();

  private readonly post: (entries: TranscriptEntry[]) => Promise<void>;
  private readonly intervalMs: number;

  constructor(post: (entries: TranscriptEntry[]) => Promise<void>, intervalMs = 500) {
    this.post = post;
    this.intervalMs = intervalMs;
  }

  add(entries: TranscriptEntry[]): Promise<void> {
    if (entries.length === 0) return Promise.resolve();
    const now = Date.now();
    const stamped = entries.map((e) => ({ ...e, ts_ms: e.ts_ms ?? now }));
    const done = Promise.all(
      stamped.map((entry) => new Promise<void>((resolve, reject) => { this.pending.push({ entry, waiter: { resolve, reject } }); })),
    ).then(() => undefined);
    done.catch(() => undefined);
    this.schedule();
    return done;
  }

  /** Post whatever is pending now (ignores the interval). Resolves when everything is posted. */
  async flush(): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    await this.drain();
  }

  private schedule(): void {
    if (this.timer) return;
    const wait = this.lastPostAt + this.intervalMs - Date.now();
    if (wait <= 0) { void this.drain(); return; }
    this.timer = setTimeout(() => { this.timer = null; void this.drain(); }, wait);
  }

  private drain(): Promise<void> {
    // Take the batch synchronously so the first post leaves within add().
    const batch = this.pending.splice(0);
    if (batch.length === 0) return this.chain;
    this.lastPostAt = Date.now();
    const run = async () => {
      for (let i = 0; i < batch.length; i += MAX_ENTRIES_PER_POST) {
        const chunk = batch.slice(i, i + MAX_ENTRIES_PER_POST);
        try {
          await this.post(chunk.map((c) => c.entry));
          chunk.forEach((c) => c.waiter.resolve());
        } catch (e) {
          chunk.forEach((c) => c.waiter.reject(e));
        }
      }
    };
    this.chain = this.chain.then(run);
    return this.chain;
  }
}
