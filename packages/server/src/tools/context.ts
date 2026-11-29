import type { ClientPolicy, Embedder, Permissions, ProjectInfo, Vault } from '@zhiwo/core';

/**
 * What every tool handler works with. Built once per server in `createServer` (mcp.ts) — the client's
 * policy and permissions, the session it is in — so a tool never works these out for itself.
 */
export interface ToolContext {
  vault: Vault;
  /** The client's label: its name in config, on receipts and in the activity log. */
  client: string;
  policy: ClientPolicy;
  can: Permissions;
  /** null = keyword search only. */
  embedder: Embedder | null;
  /** Refuse an operation and log the refusal as a security event. */
  deny(op: string, msg: string): ToolResult;
  /** Set when the client has no direct write permission: what it writes is held for the user. */
  heldFor: string | undefined;
  noWrite(op?: string): ToolResult;
  noRead(): ToolResult;
  /** Appended to session reads: a reminder to hand the conversation back. Empty for clients that cannot write. */
  nudge: string;
  /** The directory the client is working in now (its first MCP root, else where the server was started). */
  resolveActiveCwd(): Promise<string | undefined>;
  projectOf(dir?: string): ProjectInfo | null;
  /** The evidence ref shared by everything written in the current conversation. */
  currentSessionRef(cwdNow?: string, explicitId?: string, taskStart?: boolean): string;
  /** A checkpoint closed the current conversation: the next session start begins a new one. */
  endConversation(): void;
  /** Conversation id given by the transport (HTTP: the MCP session), if any. */
  conversation: string | undefined;
  /** Called after `checkpoint` stores something, e.g. to start extraction. */
  onIngest: ((sourceRef: string) => void) | undefined;
}

export interface ToolResult { [k: string]: unknown; content: { type: 'text'; text: string }[]; isError?: boolean }

export const text = (s: string): ToolResult => ({ content: [{ type: 'text' as const, text: s }] });
export const fail = (s: string): ToolResult => ({ content: [{ type: 'text' as const, text: s }], isError: true });
