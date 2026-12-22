/**
 * Text injected into the agent's conversation. The broker delivers the raw body; the plugin
 * wraps it here. Escaping scheme (one, documented in the README):
 *  - the body is kept intact except that these are removed: C0/C1 control characters other than
 *    \n and \t, the Unicode TAG block U+E0000-E007F (hidden ASCII), bidi embeddings/overrides/
 *    isolates U+202A-202E and U+2066-2069, interlinear annotation U+FFF9-FFFB; U+2028/2029 become
 *    \n. ZWJ, ZWNJ and variation selectors are kept (emoji sequences, Persian, ...);
 *  - detection uses a folded copy of each body line (see fold()). If the folded line contains
 *    `[sessionweave` ANYWHERE, the line is escaped by prefixing it with a backslash;
 *  - the Cockpit header may also carry from_rsid/from_label (message written in another session's chat); same rules;
 *  - header fields: from_rsid must be a valid remote session id (else `unknown`); from_label is
 *    restricted to [A-Za-z0-9 ._·-] (anything else becomes `_`), at most 80 characters.
 */
declare const MARKER = "[SessionWeave";
/** Folded form used only to detect marker look-alikes; never delivered. */
export declare function fold(line: string): string;
export declare function escapeBody(text: string): string;
export interface PeerMessage {
    from_rsid: string;
    from_label?: string;
    text: string;
}
/**
 * A Cockpit (owner) message. When the owner wrote it in another remote session's chat the broker
 * adds from_rsid/from_label; the header then names that chat so the agent knows whom to answer.
 * Without a valid from_rsid the text is the plain Cockpit header. Cockpit authority is kept: the
 * peer wording is never used here.
 */
export declare function wrapCockpit(text: string, from?: {
    from_rsid?: unknown;
    from_label?: unknown;
}): string;
export declare function wrapPeer(msg: PeerMessage): string;
/**
 * One entry point for an inbound `remote.message`: owner (Cockpit) wording ONLY for `origin === "cockpit"`.
 * Any other origin (unknown, missing, a future one) is wrapped as a peer message; without a valid `from_rsid`
 * the peer is `@unknown`. Never dropped, never given owner authority.
 */
export declare function wrapInbound(msg: {
    origin?: unknown;
    text: string;
    from_rsid?: unknown;
    from_label?: unknown;
}): string;
/**
 * Informational record for the SENDER's own conversation: the owner wrote `@rs-x ...` in this chat in the
 * Cockpit and the broker delivered it to x (event `remote.sent`). Owner authority, but no action is requested:
 * it only tells the agent what was sent and where the reply will come from, and says so (one text for every
 * runtime, since Claude Code delivers it as a turn-starting message).
 */
export declare function wrapRemoteSent(sent: {
    to: unknown;
    text: string;
}): string;
/** Note shown in the sender's own conversation after a peer send. */
export declare function wrapSent(rsid: string): string;
/** True for a well-formed remote session ID (`rs-…`, lower case). Use before putting an ID into model-visible attributes. */
export declare function isRemoteSessionId(s: unknown): s is string;
export { MARKER };
