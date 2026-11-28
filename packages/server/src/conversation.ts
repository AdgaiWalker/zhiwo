/**
 * A conversation id as a client supplied it (checkpoint, the ingest API, the
 * proxy), made safe to become part of a source id: anything outside
 * `A-Z a-z 0-9 . _ : -` becomes `-`, at most 120 characters. It does not trim:
 * checkpoint and the proxy trim before calling, the ingest API never has.
 */
export function cleanConversationId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
}
