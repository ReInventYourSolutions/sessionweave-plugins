/** The broker rejects summaries over 2000 characters; stay below with room for the marker. */
export declare const SUMMARY_CAP = 1900;
/**
 * Lossless, unambiguous rendering: a real newline is shown as ⏎, a literal ⏎ as \u23ce, a backslash as
 * \\, and every control / format / bidi / default-ignorable / unassigned code point, every non-ASCII
 * space and the blank-looking fillers as \xNN, \uNNNN or \u{...}. Never folds whitespace.
 */
export declare function visible(text: string): string;
/** What the broker gets: the whole text when short, else head + explicit marker + tail, so the end of a long command is always visible. */
export declare function brokerSummary(full: string): string;
