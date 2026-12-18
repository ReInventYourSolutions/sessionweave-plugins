export interface TranscriptEntry {
    role: "user" | "assistant" | "tool" | "note";
    text: string;
    ts_ms?: number;
}
export declare const MAX_ENTRIES_PER_POST = 50;
/**
 * Coalesces transcript entries: at most one post per `intervalMs`. The first entry after a quiet
 * period posts at once (synchronously from add()); entries arriving inside the window are sent
 * together when it ends. add() resolves when its entries are posted, rejects if that post failed.
 */
export declare class TranscriptBatcher {
    private pending;
    private lastPostAt;
    private timer;
    private chain;
    private readonly post;
    private readonly intervalMs;
    constructor(post: (entries: TranscriptEntry[]) => Promise<void>, intervalMs?: number);
    add(entries: TranscriptEntry[]): Promise<void>;
    /** Post whatever is pending now (ignores the interval). Resolves when everything is posted. */
    flush(): Promise<void>;
    private schedule;
    private drain;
}
