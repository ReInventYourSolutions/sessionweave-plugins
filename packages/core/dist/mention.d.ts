/**
 * `@rs-<id> <text>` at the very start of a prompt. Returns the target WITHOUT the leading `@`
 * (RemoteClient.send accepts both) and the text with the separator trimmed; null when it is not
 * a mention, has no text, or the id is not a valid remote session id.
 */
export declare function parseMention(line: string): {
    to: string;
    text: string;
} | null;
