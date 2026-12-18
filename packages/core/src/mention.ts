const RE = /^@(rs-[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?)\s+([^\s][\s\S]*)$/;

/**
 * `@rs-<id> <text>` at the very start of a prompt. Returns the target WITHOUT the leading `@`
 * (RemoteClient.send accepts both) and the text with the separator trimmed; null when it is not
 * a mention, has no text, or the id is not a valid remote session id.
 */
export function parseMention(line: string): { to: string; text: string } | null {
  const m = RE.exec(line);
  if (!m) return null;
  const text = m[2]!.replace(/\s+$/, "");
  return text ? { to: m[1]!, text } : null;
}
