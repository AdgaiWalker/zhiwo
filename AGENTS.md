# AGENTS.md

Guidance for coding agents working in this repo. `CLAUDE.md` is a symlink to this file.

## Product

Zhiwo（知我）is a local-first, open-source personal context tool: it keeps a structured model of who the
user is (voice, behavior, knowledge, thinking, preferences, people), what they are doing now, and each
project's conventions and decisions — and hands a compiled version to AI tools at session start.
It is deliberately **not** a RAG knowledge base. Design: [docs/design.md](docs/design.md); memory model:
[docs/memory-architecture.md](docs/memory-architecture.md) (read it before touching `packages/core`); progress and
order: [docs/roadmap.md](docs/roadmap.md); why each pending item exists: [docs/backlog.md](docs/backlog.md);
clients and capture channels: [docs/integrations.md](docs/integrations.md); current behaviour (file format,
config, commands, tools): [docs/reference.md](docs/reference.md) — **update it in the same change** whenever a
field, command, tool or config key changes.
Porting notes from the predecessor (the author's private project Rememly): [docs/history/rememly-porting-notes.md](docs/history/rememly-porting-notes.md).

## Invariants

- **Markdown files are the source of truth.** `.zhiwo/index.sqlite` must always be rebuildable from
  `spaces/**`. Never store state only in SQLite. Exceptions, each deliberate: receipts (append-only),
  `history.sqlite` (past versions), and `auth.sqlite` — the HTTP server's credentials (hashed tokens,
  OAuth clients), which must never be Markdown in the vault. None of these is a rebuildable index.
- **Zhiwo never rewrites `me.md`, `now.md` or `glossary.md`.** They are the user's; automated processes may only propose.
- **One way out.** Everything handed to an AI goes through `deliver()` in `packages/core/src/delivery.ts`
  (policy → lifecycle → situation → budget → receipt). Never render items for a client around it, and never
  write a receipt for candidates — only for what was delivered.
- **Nothing with visibility `vault` or `derive` leaves the vault**, and neither does a `hypothesis`,
  `superseded`, `retracted`, `forgotten` or expired record.
- **Vectors are a derived index, never the store.** `.zhiwo/vectors.sqlite` is a cache keyed by
  (embedder, text hash). `vault`-visibility records are never sent to an embedding API. Keyword and vector
  lanes produce candidates independently (RRF); no absolute similarity thresholds. Any embedding failure
  degrades to keyword search and is reported in the result — a write never depends on the network.
- **No vendor lock-in; models are optional.** LLM and embedding providers are whatever the user configures
  (`ZHIWO_LLM_*`, `ZHIWO_EMBED_*`, in the environment or the vault's `.zhiwo/.env`). Never hard-code a
  provider, never read or print a key, and keep every feature usable (or clearly unavailable) without one.
- **Extraction is untrusted input.** The conversation is fenced with a nonce; a candidate claiming the user
  said something must quote it or is downgraded to an inference; a supersede executes only through the four
  evidence gates in `extract.ts`, otherwise it is recorded as a conflict.
- **Writes are held, not trusted.** An active record is injected into every later session, so the write path
  is the injection boundary. Untrusted clients (the default for everything but the built-in local tools:
  `cli`, `app`, `claude-desktop`, `claude-code`, `codex`, `cursor`, `gemini-cli`, `antigravity`, `dsh` — `BUILTIN_TRUSTED` in `core/guard.ts` / `CONNECT_TARGETS` in `core/tools.ts`) only
  ever produce held hypotheses, cannot supersede, confirm or delete, and their evidence cannot promote.
  Even trusted MCP clients without explicit `permissions: ['delete']` can only remove their own unconfirmed
  same-session records directly via `forget`; existing, user-owned, or cross-session records are flagged as
  `needsReview` into `zhiwo inbox` for human confirmation. Text
  not typed by the user is scanned (`guard.ts`) and held on a hit whichever client wrote it. Only
  `vault.confirm` — reachable from the CLI, never from an untrusted MCP client — releases a held record. Any
  new write path must pass `heldFor` for untrusted callers and must not set `scan: false`.
- **Every mutation holds the vault write lock** (`lock.ts`, via `Vault.locked`) for its whole
  read-modify-write, and re-reads the record inside it: several processes share one vault. Index sync must
  stay read-only unless something changed, and write only inside the lock in an IMMEDIATE transaction.
- **Sources are redacted before they touch the disk** (`redact.ts`) and keep only what was said: no tool output,
  no injected tags. A source's id is the session FILE name, never the id recorded inside it (`claude-code`,
  `codex`, `cursor`, `gemini-cli`, `antigravity`, `dsh` are supported). Ingest is append-only; a rewrite keeps the previous file as `.gen<N>`.
- **History before change.** `Vault.write` stores the version being replaced in `history.sqlite` before touching
  the file; any new mutation must go through `write` (with an action name) and log to the activity log.
- **Hooks only enqueue.** A capture hook writes `.zhiwo/queue/` and spawns a detached `zhiwo process`; parsing
  and extraction never run inside the hook. One worker at a time (`process.lock`, liveness-based).
- **Sources are not handed out verbatim unless shared.** `lookup_source` returns only sources with
  visibility `agents`/`public` (set by `zhiwo sources share`), within the client's spaces. Every other
  look-back (`as_of`, `timeline`) still goes through `deliver()` with a lifecycle mode.
- **Usage is not evidence.** How often a record was served must never raise its confidence.
- **Guesses do not overwrite statements.** `observed` / `inferred` records start as hypotheses and cannot
  supersede anything until believed. Guards and LLM verdicts only suggest; conflicts go to the inbox.
- **Served text is labelled as data, not instructions** (`DATA_NOTICE`).
- **Skills are the inverse, so their gate is unconditional.** A skill is an instruction an agent will follow:
  anything not written by the user through the CLI lands in `skills/.proposed/`, is never found or loaded,
  and becomes active only through `zhiwo skill approve`. Trust level does not change that.
- **Pages are compiled, not stored.** Entity pages, the voice card's text and exports are derived from records
  through `deliver()`; `pages/` and synced exports may be overwritten, never read back as truth. A synced
  export someone edited is left alone.
- **The user's voice is measured on the user's own verbatim words only** (never assistant turns, pasted text or
  `reported` sources), and verbatim sample sentences reach an AI only after the user accepts each one.
- **Hooks must never break the host tool**: on any error print nothing and exit 0.
- **`connect` only adds/replaces entries it owns** and backs up any file before writing.
- Supersede, don't overwrite: a replaced item becomes `superseded` with `valid_to`, it is not deleted.

## Layout

The map — packages, layers inside `core`, which module owns each piece of state, where each rule lives, and
where to add a command / tool / read path — is [docs/architecture.md](docs/architecture.md). Read it before
adding a file. In short:

- `packages/core` — everything about records: model, vault, index, delivery, extraction, sources, imports.
  Layered; use-case functions (`recall`, `timeline`, `entityPage`, …) are what the surfaces call.
- `packages/core/src/lib` — modules ported from Rememly with their tests. Keep their behaviour and tests
  intact; adapt at the call site.
- `packages/server` — `mcp.ts` (builds the server and the per-session context), `tools/*.ts` (the MCP tools, by
  group), `http.ts` (Streamable HTTP, ingest/context/sync API), `oauth.ts` (the OAuth 2.1 endpoints), `auth.ts`
  (tokens), `proxy.ts` (logging proxy), `ui.ts` (loopback-only local management dashboard). `index.ts` only re-exports.
- `packages/cli` — `bin.ts` parses flags and dispatches; commands live in `src/commands/*.ts` and register
  themselves there; `command.ts` holds the flag table and shared helpers; `ops.ts` / `remote.ts` hold the longer
  command bodies; `interactive.ts` holds `runOnboard` and `runInteractiveInbox`; `connect.ts` delegates to `core/connect`.
- `packages/app-api` — UI-agnostic application service layer (`chat`, `governance`, `memories`, `connections`, `settings`, `index` action dispatcher) consumed by `@zhiwo/desktop` and tests.
- `packages/desktop` — Electron desktop client (`src/main` lifecycle, local HTTP/proxy/tunnel/watcher hosting & `cli-shim`, `src/worker` Electron `utilityProcess` jobs, sandboxed `src/preload/index.cts`, and React 19 + Vite 6 `src/renderer`).
- `packages/dsh-plugin` — DeepSeek Harness (`dsh`) Cordis plugin for turn-1/async context injection and
  per-turn capture. From `@zhiwo/core` it takes redaction, the capture switches (it reads `config.json` through
  `captureConfigAt` on every turn) and the paths of its files; it talks to `zhiwo` as a subprocess.

The lists of commands, MCP tools and environment variables are in [docs/reference.md](docs/reference.md) and
nowhere else; a test fails if one is missing there.

## Architecture rules (checked by `test/architecture.test.ts`)

- Dependencies point one way: `desktop → app-api → server → core`, `desktop → server → core`, `cli → server → core`, `dsh-plugin → core`. No relative imports across packages, no importing a
  package's own `index.ts` from inside it, no import cycles.
- **One implementation per rule.** If CLI, MCP and HTTP need the same behaviour, it is a function in `core`
  and they call it. Surfaces never assemble a search themselves — they call `recall()` or another use case.
- Changing a rule the test enforces means changing the test in the same commit, with the reason.
- Progress, the task pool and open decisions of the clean-up: [docs/plans/entropy-progress.md](docs/plans/entropy-progress.md).

## Commands

```bash
npm install
npm run build        # tsc -b + vite renderer build, 0 errors required
npm run typecheck    # tsc -b + desktop renderer typecheck, 0 errors required
npm test             # vitest; CLI tests run the built dist, so build first
npx tsc -p tsconfig.test.json   # type-check the tests (vitest does not); CI runs it
npm run eval         # extraction sample set against a REAL configured LLM; not part of CI
ZHIWO_PERF=1 npx vitest run packages/core/src/perf.test.ts   # 10k-record scale test (CI runs it on Ubuntu)
```

Tests that touch home-directory config or session files must set `HOME` (or pass `home`) to a temp dir,
must never contain a real credential (fixtures use obviously fake values), and must never shell out to real
tool CLIs (`connect` takes an injectable `runClaude`). Tests never call a real model: inject a fake
`Embedder` / `fetchImpl`.
