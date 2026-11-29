/**
 * A conversation id as a client supplied it (checkpoint, the ingest API, the
 * proxy), trimmed and made safe to become part of a source id: anything outside
 * `A-Z a-z 0-9 . _ : -` becomes `-`, at most 120 characters.
 */
export function cleanConversationId(raw: string): string {
  return raw.trim().replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
}
