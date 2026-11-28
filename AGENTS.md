# AGENTS.md

Guidance for coding agents working in this repo. `CLAUDE.md` is a symlink to this file.

## Product

Zhiwo（知我）is a local-first, open-source personal context tool: it keeps a structured model of who the
user is (voice, behavior, knowledge, thinking, preferences, people), what they are doing now, and each
project's conventions and decisions — and hands a compiled version to AI tools at session start.
It is deliberately **not** a RAG knowledge base. Design: [docs/design.md](docs/design.md).
Porting notes from the predecessor (QingJ01/Rememly): [docs/history/rememly-porting-notes.md](docs/history/rememly-porting-notes.md).

## Invariants

- **Markdown files are the source of truth.** `.zhiwo/index.sqlite` must always be rebuildable from
  `spaces/**`. Never store state only in SQLite (receipts are the one append-only exception).
- **Zhiwo never rewrites `me.md` or `now.md`.** They are the user's; automated processes may only propose.
- **Nothing with visibility `vault` or `derive` leaves the vault.** Every serving path goes through
  `servedFilter` / `canServe` in `packages/core/src/compile.ts`.
- **Served text is labelled as data, not instructions** (`DATA_NOTICE`).
- **Hooks must never break the host tool**: on any error print nothing and exit 0.
- **`connect` only adds/replaces entries it owns** and backs up any file before writing.
- Supersede, don't overwrite: a replaced item becomes `superseded` with `valid_to`, it is not deleted.

## Layout

- `packages/core` — types, Markdown (de)serialisation, git project resolution, SQLite FTS5 trigram index
  (`node:sqlite`, no native deps), `Vault`, context compilation.
- `packages/server` — MCP server (stdio) with `get_me`, `get_context`, `recall`, `remember`, `forget`.
- `packages/cli` — `zhiwo` binary: `init`, `connect`, `context`, `remember`, `recall`, `forget`,
  `reindex`, `mcp`, `hook session-start`.

## Commands

```bash
npm install
npm run build        # tsc -b, 0 errors required
npm test             # vitest; CLI tests run the built dist, so build first
```

Tests that touch home-directory config must set `HOME` to a temp dir and must never shell out to real
tool CLIs (`connect` takes an injectable `runClaude`).
