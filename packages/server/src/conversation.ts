/**
 * A conversation id as a client supplied it (checkpoint, the ingest API, the
 * proxy), made safe to become part of a source id: one rule, so the same
 * conversation gets the same id whichever way it arrives.
 */
export function cleanConversationId(raw: string): string {
  return raw.replace(/[^A-Za-z0-9._:-]/g, '-').slice(0, 120);
}
