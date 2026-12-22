/** The broker rejects summaries over 2000 characters; stay below with room for the marker. */
export const SUMMARY_CAP = 1900;
const SUMMARY_HEAD = 1200;
const SUMMARY_TAIL = 600;
const INVISIBLE = /[\p{C}\p{Default_Ignorable_Code_Point}\p{Bidi_Control}]/u;
const ANY_SEPARATOR = /\p{Z}/u; // Zs, Zl (U+2028), Zp (U+2029)
const MARK = /\p{M}/u;
/** At most this many combining marks stay raw after a base character; more could overlay or hide text. */
const MAX_MARKS = 2;
const FILLERS = new Set([0x3164, 0xffa0, 0x115f, 0x1160, 0x2800]);
const esc = (c) => c < 0x100 ? `\\x${c.toString(16).padStart(2, "0")}` : c > 0xffff ? `\\u{${c.toString(16)}}` : `\\u${c.toString(16).padStart(4, "0")}`;
/**
 * Lossless, unambiguous rendering: a real newline is shown as ⏎, a literal ⏎ as \u23ce, a backslash as
 * \\, and every control / format / bidi / default-ignorable / unassigned code point, every non-ASCII
 * space and the blank-looking fillers as \xNN, \uNNNN or \u{...}. Never folds whitespace.
 */
export function visible(text) {
    let out = "";
    let marks = 0;
    for (const ch of text) {
        const c = ch.codePointAt(0);
        const isMark = MARK.test(ch);
        marks = isMark ? marks + 1 : 0;
        if (ch === "\n")
            out += "⏎";
        else if (ch === "\\")
            out += "\\\\";
        else if (c === 0x23ce)
            out += "\\u23ce";
        else if (INVISIBLE.test(ch) || (c !== 0x20 && ANY_SEPARATOR.test(ch)) || FILLERS.has(c) || (isMark && marks > MAX_MARKS))
            out += esc(c);
        else
            out += ch;
    }
    return out;
}
/** What the broker gets: the whole text when short, else head + explicit marker + tail, so the end of a long command is always visible. */
export function brokerSummary(full) {
    const chars = [...full];
    if (chars.length <= SUMMARY_CAP)
        return full;
    const omitted = chars.length - SUMMARY_HEAD - SUMMARY_TAIL;
    return `${chars.slice(0, SUMMARY_HEAD).join("")}[… ${omitted} characters omitted — see the terminal …]${chars.slice(chars.length - SUMMARY_TAIL).join("")}`;
}
