import type { IncomingMessage, ServerResponse } from 'node:http';

/** What the HTTP server and its OAuth endpoints share: reading a request, writing a response. */

const MAX_BODY = 8 * 1024 * 1024;

export class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

export function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new HttpError(413, 'too_large', 'request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function readParams(req: IncomingMessage): Promise<Record<string, string>> {
  const raw = await readBody(req);
  const type = String(req.headers['content-type'] ?? '');
  if (type.includes('application/json')) {
    const o = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    return Object.fromEntries(Object.entries(o).filter(([, v]) => typeof v === 'string')) as Record<string, string>;
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

export const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...corsHeaders(), ...headers });
  res.end(JSON.stringify(body));
};


/** Where a request falls when the server is mounted under a path (a public URL such as `https://host/zhiwo`). */
export interface RequestPath {
  /** The path as requested, without trailing slashes. */
  raw: string;
  /** The same path with the mount prefix removed: what the routes are written against. */
  path: string;
  /** Remove the mount prefix from any path. */
  strip(p: string): string;
}

export function requestPath(url: URL, base: string): RequestPath {
  const raw = url.pathname.replace(/\/+$/, '') || '/';
  const prefix = new URL(base).pathname.replace(/\/+$/, '');
  const strip = (p: string) => (prefix && (p === prefix || p.startsWith(`${prefix}/`)) ? (p.slice(prefix.length) || '/') : p);
  return { raw, path: strip(raw), strip };
}

/** A URL without trailing slashes: how resources and the public base are compared. */
export const cleanUrl = (u: string): string => u.replace(/\/+$/, '');

export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** Metadata and token endpoints are read by browser-based MCP clients and inspectors. */
export function corsHeaders(): Record<string, string> {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'authorization, content-type, mcp-session-id, mcp-protocol-version',
    'access-control-expose-headers': 'mcp-session-id, www-authenticate',
  };
}
