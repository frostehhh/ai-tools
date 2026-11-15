---
date: 2026-11-11T19:13:27+08:00
git_commit: 1bb13f8cbfae38a679fe562341ba3f0628b9ae72
branch: feature/opencode-herdr-agents
repository: ai-tools
---

# opencode-herdr-agents Implementation Plan

## Overview

New opencode V2 Effect server plugin, in its own repo `opencode-herdr-agents` (sibling of `opencode-summary`). It lets a conversation spawn opencode agents in Herdr tabs, panes and workspaces, track them by session ID in a plugin-owned SQLite DB, and coordinate them through `herdr_*` tools and `/herdr-*` commands. Plain TS, no build step.

## Current State Analysis

- No plugin exists. Delegation today is the built-in `subagent` tool: hidden child sessions with no pane. They get no Herdr resume, because Herdr's integration reports only root sessions (research §1).
- The plugin runs inside `opencode serve --service`. That process has no reliable `HERDR_*` env (it may have inherited an unrelated pane's env), so the caller is resolved by session ID through `herdr agent list` (design "Resolving the caller's pane", "Running Herdr").
- The plugin API has no process runner. The runtime is Bun 1.4.x, so `Bun.spawn` and `bun:sqlite` are available (design probes).

### Key Discoveries:
- API types (`@opencode/plugin` 2.2.6):
  - `Plugin.define({id, effect})`, `Context` (`@opencode/plugin/dist/effect/plugin.d.ts`).
  - `Transform<E> = (cb: (e: E) => void) => Effect<Registration, never, Scope>` (`effect/registration.d.ts`).
  - `CommandDefinition { name; description?; execute(input: {sessionID, prompt, delivery}) }`, add-only (`effect/command.d.ts`).
  - `permission.assert(AssertInput) → Effect<void, Tool.Error>` (`effect/permission.d.ts`).
  - `SessionDomain` = `list|create|get|remove|…|prompt|synthetic|update|context` + experimental `wait|instructions`, plus `hook` (`effect/session.d.ts:186-188`).
  - `SessionHooks.context: SessionContext {sessionID, agent, system, messages, tools}`.
- Session I/O (`@opencode/client/dist/effect/api/api.d.ts:162-316`): `create({title?, agent?, model?, location?: {directory}})` → `Session.Info`, `get({sessionID})` → `Session.Info`, `synthetic({sessionID, text, delivery?, resume?})`, `prompt({sessionID, text, delivery?})`, `context({sessionID})` → `SessionMessage.Info[]`. Errors are typed `unknown`.
- `Session.Info.time.busy/idle` are `DateTime.Utc` once decoded. Use `DateTime.toEpochMillis` (`@opencode/schema/dist/session.d.ts:141-147`).
- `Tool.Info {name, description, input, output?, options?: {namespace?, permission?, codemode?}, execute(input, ctx)}`, `Tool.Error({message})` (`@opencode/schema/dist/tool.d.ts`).
- Herdr envelopes and IDs are in research §2. Fixtures get recorded from a live `herdr` 0.9.5 (protocol 22).
- Patterns to follow: opencode-summary's pure `lib.ts` + `bun:test` with inline fixtures and no mocks; conventional commits, commitlint, husky, release-please (research §7).

## Desired End State

- `~/Software Engineer/AI Tools/opencode-herdr-agents` is a git repo. It is loaded via `~/.config/opencode/opencode.jsonc`:

  ```jsonc
  { "plugins": [{ "package": "/Users/luiscapuyon/Software Engineer/AI Tools/opencode-herdr-agents", "options": {} }] }
  ```
- Tools `herdr_agents`, `herdr_spawn`, `herdr_send`, `herdr_wait`, `herdr_close`, `herdr_open`, `herdr_report`.
- Commands `/herdr-spawn`, `/herdr-agents`, `/herdr-link`, `/herdr-unlink`, `/herdr-agents-prune`, `/herdr-agents-purge`.
- Behaviour as in design.md and structureOutline.md.
- Verify with `bun test && bun run typecheck && bun run check-load`, then the per-phase manual checks.

## What We're NOT Doing

- Non-opencode agent kinds, remote Herdr (`--machine`), Herdr worktrees.
- TUI/GUI plugin parts, the V1 API.
- The Herdr socket or event streams.
- Patching Herdr's managed integration.
- Instruction entries (replaced by the context-hook link block).
- `peer` links, a model-facing `herdr_link` tool, `/herdr-open`, `/herdr-send`, `/herdr-close`.
- Metadata copies for DB recovery.
- Native `parentID` link mode.

## Implementation Approach

Seven vertical phases, each runnable end to end:
1. Plugin + Herdr runner + DB + context hook + read-only `herdr_agents`.
2. Spawn (tab).
3. Placements, nesting, preference, `/herdr-spawn`, `/herdr-agents`.
4. Send + wait.
5. Close + open + notices.
6. Report, deletion handling, link commands, prune.
7. Purge, docs, release.

Code layout:
- Decision logic is pure in `src/lib.ts` (no `@opencode/*` runtime imports).
- SQL lives in `src/db.ts`.
- Each tool or command is its own module and takes a `Deps` object, so tests use a fake Herdr runner, `:memory:` SQLite and stub session/permission objects.

Paths below are relative to the new repo root unless prefixed `ai-tools/`.

Shared types (introduced in phase 1, extended later):

```ts
// src/types.ts
import type { Effect } from "effect"
import type { Database } from "bun:sqlite"
import type { Tool } from "@opencode/schema/tool"
import type { Plugin } from "@opencode/plugin/effect"

export type Ctx = Plugin.Context
export type SessionOps = Pick<Ctx["session"], "get" | "create" | "remove" | "prompt" | "synthetic" | "update" | "context">
export type PermissionOps = Pick<Ctx["permission"], "assert">

export interface Deps {
  readonly herdr: Herdr                 // from src/herdr.ts
  readonly db: Database
  readonly session: SessionOps
  readonly permission: PermissionOps
  readonly events?: Ctx["event"]        // phase 4
  readonly opts: Resolved               // from src/lib.ts
  readonly log: (msg: string, extra?: object) => Effect.Effect<void>
}

export type Caller = { source: "tool"; tc: Tool.Context } | { source: "command"; sessionID: string }
export const callerID = (c: Caller) => (c.source === "tool" ? c.tc.sessionID : c.sessionID)
```

---

## Phase 1: Plugin loads; Herdr runner + DB + link block + two-way `herdr_agents`

### Overview
Wire options → Herdr CLI → SQLite → opencode session → tool + context hook, with no layout changes. `herdr_agents` reports `here` (the caller's pane, found by root session), plus `self` / `parent` / `agents` from the DB. Rows for manual checks come from `bun run dev:link`.

### Changes Required:

- [x] 1.1 Repo scaffold

**Files**: `package.json`, `tsconfig.json`, `.gitignore`, `LICENSE` (MIT, author `frostehhh`), `README.md` (stub)
**Changes**: new repo next to opencode-summary. `git init`, `bun install`.

```json
{
  "name": "opencode-herdr-agents",
  "version": "0.0.0",
  "description": "opencode server plugin: spawn and coordinate opencode agents in Herdr",
  "license": "MIT",
  "author": "frostehhh",
  "type": "module",
  "exports": { ".": "./src/index.ts" },
  "files": ["src", "README.md", "LICENSE"],
  "keywords": ["opencode", "opencode-plugin", "herdr"],
  "scripts": {
    "test": "bun test",
    "typecheck": "tsc --noEmit",
    "check-load": "bun scripts/check-load.ts",
    "dev:link": "bun scripts/dev-link.ts"
  },
  "peerDependencies": { "@opencode/plugin": "^2.2.6", "effect": "^4.1.0" },
  "devDependencies": {
    "@opencode/plugin": "2.2.6",
    "effect": "4.1.0",
    "typescript": "^5.9.0",
    "@types/bun": "^1.3.11"
  }
}
```

```json
{
  "compilerOptions": {
    "target": "ESNext", "module": "ESNext", "moduleResolution": "bundler",
    "strict": true, "noEmit": true, "skipLibCheck": true,
    "allowImportingTsExtensions": true, "verbatimModuleSyntax": true,
    "types": ["bun"]
  },
  "include": ["src", "test", "scripts"]
}
```

`.gitignore`: `node_modules/`, `*.db*`, `.DS_Store`.

- [x] 1.2 Pure lib: options, envelope, caller pick, locate, link block

**File**: `src/lib.ts`
**Changes**: new.

```ts
import { Option, Schema } from "effect"

export type Placement = "tab" | "pane" | "workspace"
export type Mode = "auto" | "herdr" | "subagent" | "off"

const fields = {
  placement: Schema.Literals(["tab", "pane", "workspace"]),
  direction: Schema.Literals(["right", "down"]),
  focus: Schema.Boolean,
  fallback: Schema.Literals(["workspace", "error"]),
  herdrBin: Schema.String,
  agent: Schema.String,
  model: Schema.String,
  startTimeoutMs: Schema.Number,
  waitTimeoutMs: Schema.Number,
  dbPath: Schema.String,
  maxDepth: Schema.Number,
  prefer: Schema.Literals(["auto", "herdr", "subagent", "off"]),
  guidance: Schema.String,
  agents: Schema.Record(Schema.String, Schema.Struct({
    prefer: Schema.optional(Schema.Literals(["auto", "herdr", "subagent", "off"])),
    guidance: Schema.optional(Schema.String),
  })),
} as const

export const BUILTIN = {
  placement: "tab", direction: "right", focus: false, fallback: "workspace",
  startTimeoutMs: 30_000, waitTimeoutMs: 600_000, maxDepth: 2,
} as const

export type Resolved = typeof BUILTIN & {
  herdrBin?: string; agent?: string; model?: string; dbPath?: string
  prefer?: Mode; guidance?: string; agents?: Record<string, { prefer?: Mode; guidance?: string }>
}

export function decodeOptions(raw: unknown): { opts: Resolved; warnings: string[] } {
  const src = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>
  const opts: Record<string, unknown> = { ...BUILTIN }
  const warnings: string[] = []
  for (const [k, schema] of Object.entries(fields)) {
    if (src[k] === undefined) continue
    const v = Schema.decodeUnknownOption(schema as Schema.Codec<unknown>)(src[k])
    if (Option.isSome(v)) opts[k] = v.value
    else warnings.push(`invalid option ${k}: ${JSON.stringify(src[k])}; using built-in`)
  }
  for (const k of Object.keys(src)) if (!(k in fields)) warnings.push(`unknown option ${k}`)
  return { opts: opts as Resolved, warnings }
}

export type Envelope =
  | { ok: true; result: { type: string } & Record<string, unknown> }
  | { ok: false; code: string; message: string }

export function parseEnvelope(stdout: string, stderr: string, exit: number): Envelope {
  if (exit === 2) return { ok: false, code: "usage", message: stderr.trim() || "herdr usage error" }
  const text = exit === 0 ? stdout : stderr
  try {
    const j = JSON.parse(text)
    if (exit === 0 && j?.result?.type) return { ok: true, result: j.result }
    if (j?.error?.code) return { ok: false, code: j.error.code, message: j.error.message ?? j.error.code }
  } catch {}
  return { ok: false, code: "decode", message: `unexpected herdr output (exit ${exit}): ${text.slice(0, 200)}` }
}

export interface AgentInfo {
  pane_id: string; tab_id: string; workspace_id: string; focused: boolean
  agent_status: "idle" | "working" | "blocked" | "done" | "unknown"
  agent?: string; name?: string
  agent_session?: { kind: "id" | "path"; value: string }
}
export interface Location { workspaceID: string; tabID: string; paneID: string; herdrStatus: AgentInfo["agent_status"] }

export function pickCallerPane(agents: readonly AgentInfo[], root: string): AgentInfo | undefined {
  const m = agents.filter((a) => a.agent === "opencode" && a.agent_session?.kind === "id" && a.agent_session.value === root)
  return m.find((a) => a.focused) ?? m[0]
}

export const toLocation = (a: AgentInfo): Location =>
  ({ workspaceID: a.workspace_id, tabID: a.tab_id, paneID: a.pane_id, herdrStatus: a.agent_status })

export function locate(childID: string, agents: readonly AgentInfo[], storedPane?: AgentInfo): Location | "gone" {
  const live = pickCallerPane(agents, childID)
  if (live) return toLocation(live)
  if (storedPane?.agent_session?.value === childID) return toLocation(storedPane)
  return "gone"
}

export interface AgentRow {
  child_id: string; parent_id: string; n: number; path: string; name: string; title: string | null
  origin: "spawned" | "linked"; kind: Placement | null
  workspace_id: string | null; tab_id: string | null; pane_id: string | null
  task: string | null; created_at: number; closed_at: number | null
}

const MAX_LISTED = 20
export function linkBlock(l: { self?: AgentRow; children: readonly AgentRow[] }): string | undefined {
  if (!l.self && l.children.length === 0) return
  const out = ["<herdr-links>"]
  if (l.self) out.push(`You are Herdr agent #${l.self.path} (${l.self.name}) of session ${l.self.parent_id}. Report results with herdr_report.`)
  if (l.children.length) {
    out.push("Your Herdr agents (live status: herdr_agents):")
    for (const c of l.children.slice(0, MAX_LISTED))
      out.push(`- #${c.path} ${c.name} · ${c.child_id} · ${c.kind ?? "linked"}${c.title ? ` · ${c.title}` : ""}${c.closed_at ? " (closed)" : ""}`)
    if (l.children.length > MAX_LISTED) out.push(`… and ${l.children.length - MAX_LISTED} more (herdr_agents)`)
  }
  out.push("</herdr-links>")
  return out.join("\n")
}
```

- [x] 1.3 Herdr runner

**File**: `src/herdr.ts`
**Changes**: new. `Bun.spawn` with a scrubbed env. `Effect.tryPromise` passes an `AbortSignal` that aborts when the fiber is interrupted.

```ts
import { Data, Effect } from "effect"
import { parseEnvelope, type AgentInfo, type Resolved } from "./lib.ts"

export class HerdrError extends Data.TaggedError("HerdrError")<{ code: string; message: string }> {}
export type Result = { type: string } & Record<string, any>
export type Runner = (args: string[], o?: { timeoutMs?: number; raw?: boolean }) => Effect.Effect<Result, HerdrError>

const SCRUB = ["HERDR_ENV", "HERDR_PANE_ID", "HERDR_TAB_ID", "HERDR_WORKSPACE_ID"]
export const scrubbedEnv = (env: Record<string, string | undefined> = process.env) =>
  Object.fromEntries(Object.entries(env).filter(([k, v]) => v !== undefined && !SCRUB.includes(k))) as Record<string, string>

export function resolveBin(opts: Resolved, env = process.env): string | undefined {
  return opts.herdrBin ?? env.HERDR_BIN_PATH ?? Bun.which("herdr") ?? undefined
}

export function bunRunner(bin: string | undefined): Runner {
  return (args, o) =>
    Effect.tryPromise({
      try: async (signal) => {
        if (!bin) return { exit: -1, stdout: "", stderr: "" }
        const p = Bun.spawn([bin, ...args], {
          stdout: "pipe", stderr: "pipe", env: scrubbedEnv(), signal, timeout: o?.timeoutMs ?? 10_000,
        })
        const [stdout, stderr, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
        return { exit: p.signalCode ? -2 : exit, stdout, stderr }
      },
      catch: (e) => new HerdrError({ code: "not_installed", message: `herdr not runnable at ${bin}: ${String(e)}` }),
    }).pipe(
      Effect.flatMap(({ exit, stdout, stderr }) => {
        if (exit === -1) return Effect.fail(new HerdrError({ code: "not_installed", message: "herdr not found (tried options.herdrBin, HERDR_BIN_PATH, PATH)" }))
        if (exit === -2) return Effect.fail(new HerdrError({ code: "timeout", message: `herdr ${args[0]} ${args[1] ?? ""} timed out` }))
        if (o?.raw && exit === 0) {
          try { return Effect.succeed({ type: "raw", ...JSON.parse(stdout) } as Result) }
          catch { return Effect.fail(new HerdrError({ code: "decode", message: `unexpected herdr output: ${stdout.slice(0, 200)}` })) }
        }
        const env = parseEnvelope(stdout, stderr, exit)
        return env.ok ? Effect.succeed(env.result as Result) : Effect.fail(new HerdrError({ code: env.code, message: env.message }))
      }),
    )
}

export const PROTOCOL = 22
export function checkProtocol(run: Runner, log: (m: string) => Effect.Effect<void>) {
  return run(["api", "schema", "--json"], { raw: true }).pipe(
    Effect.flatMap((r) => {
      const p = Number(r.protocol)
      if (p < PROTOCOL) return Effect.fail(new HerdrError({ code: "protocol", message: `herdr speaks protocol ${p}; this plugin needs ${PROTOCOL}. Update Herdr or set herdrBin.` }))
      return p > PROTOCOL ? log(`herdr protocol ${p} > ${PROTOCOL}; continuing`) : Effect.void
    }),
  )
}

export function herdr(run: Runner) {
  let ok = false
  const ready = (log: (m: string) => Effect.Effect<void>) =>
    Effect.suspend(() => (ok ? Effect.void : checkProtocol(run, log).pipe(Effect.tap(() => Effect.sync(() => { ok = true })))))
  const call = (args: string[], o?: { timeoutMs?: number }) => run(args, o)
  return {
    ready,
    agentList: () => call(["agent", "list"]).pipe(Effect.map((r) => r.agents as AgentInfo[])),
    paneGet: (pane: string) => call(["pane", "get", pane]).pipe(Effect.map((r) => r.pane as AgentInfo)),
  }
}
export type Herdr = ReturnType<typeof herdr>
```

`herdr api schema --json` does not use the `{id, result}` envelope: it prints the JSON Schema document itself, `{"$schema", "protocol": 22, "schema_version": 1, "schemas", "title"}` (verified on 0.9.5). So the runner has a `raw` option that returns the parsed stdout, and `checkProtocol` reads the top-level `protocol`.

The protocol check runs once per plugin load: `ready` remembers a success in a flag. (`Effect.cached` would not work here: it returns a new memoized effect each time it is run, so wrapping it inside `ready` would re-check on every call.)

- [x] 1.4 DB

**File**: `src/db.ts`
**Changes**: new. Schema v1 in full (design "Relationship store").

```ts
import { Database } from "bun:sqlite"
import type { AgentRow, Location } from "./lib.ts"

const V1 = `
CREATE TABLE agent (
  child_id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, n INTEGER NOT NULL, path TEXT NOT NULL,
  name TEXT NOT NULL, title TEXT,
  origin TEXT NOT NULL DEFAULT 'spawned' CHECK (origin IN ('spawned','linked')),
  kind TEXT CHECK (kind IN ('tab','pane','workspace')),
  workspace_id TEXT, tab_id TEXT, pane_id TEXT, task TEXT,
  created_at INTEGER NOT NULL, closed_at INTEGER
);
CREATE INDEX agent_parent ON agent (parent_id, created_at);
CREATE UNIQUE INDEX agent_parent_name ON agent (parent_id, name);
CREATE UNIQUE INDEX agent_parent_n ON agent (parent_id, n);`

export function migrate(db: Database) {
  const v = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version
  if (v < 1) db.transaction(() => { db.exec(V1); db.exec("PRAGMA user_version = 1") })()
}

export function open(path: string): Database {
  const db = new Database(path, { create: true })
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;")
  migrate(db)
  return db
}

export const insert = (db: Database, r: AgentRow) =>
  db.query(`INSERT INTO agent VALUES ($child_id,$parent_id,$n,$path,$name,$title,$origin,$kind,$workspace_id,$tab_id,$pane_id,$task,$created_at,$closed_at)`)
    .run(Object.fromEntries(Object.entries(r).map(([k, v]) => [`$${k}`, v])) as any)

export const get = (db: Database, childID: string) =>
  db.query<AgentRow, [string]>("SELECT * FROM agent WHERE child_id = ?").get(childID) ?? undefined

export const agentsOf = (db: Database, parentID: string) =>
  db.query<AgentRow, [string]>("SELECT * FROM agent WHERE parent_id = ? ORDER BY n").all(parentID)

export const linksOf = (db: Database, sessionID: string) => ({ self: get(db, sessionID), children: agentsOf(db, sessionID) })

export function resolveRef(db: Database, owners: readonly string[], ref: string): AgentRow | undefined {
  const ph = owners.map(() => "?").join(",")
  const [col, val] = ref.startsWith("ses_") ? ["child_id", ref] : /^#?\d+(\.\d+)*$/.test(ref) ? ["path", ref.replace(/^#/, "")] : ["name", ref]
  return db.query<AgentRow, string[]>(`SELECT * FROM agent WHERE ${col} = ? AND parent_id IN (${ph}) LIMIT 1`).get(val, ...owners) ?? undefined
}

export const updateLocation = (db: Database, childID: string, l: Location) =>
  db.query("UPDATE agent SET workspace_id = ?, tab_id = ?, pane_id = ? WHERE child_id = ?").run(l.workspaceID, l.tabID, l.paneID, childID)

export const remove = (db: Database, childID: string) => db.query("DELETE FROM agent WHERE child_id = ?").run(childID)
```

- [x] 1.5 Registry, session helpers

**File**: `src/registry.ts`

```ts
import { mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { homedir } from "node:os"
import type { Database } from "bun:sqlite"
import { open } from "./db.ts"

const conns = new Map<string, Database>()
export const defaultDbPath = (env = process.env) =>
  join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode-herdr-agents", "agents.db")
export function connect(path = defaultDbPath()): Database {
  let db = conns.get(path)
  if (!db) { mkdirSync(dirname(path), { recursive: true }); db = open(path); conns.set(path, db) }
  return db
}
export function close(path: string) { conns.get(path)?.close(); conns.delete(path) }
```

**File**: `src/session.ts`

```ts
import { Effect } from "effect"
import type { SessionOps } from "./types.ts"

export const rootOf = (s: SessionOps, id: string) =>
  Effect.gen(function* () {
    let cur = id
    for (let i = 0; i < 16; i++) {
      const info = yield* s.get({ sessionID: cur as any })
      if (!info.parentID) return cur
      cur = info.parentID
    }
    return cur
  })

export const statusOf = (s: SessionOps, id: string) =>
  s.get({ sessionID: id as any }).pipe(
    Effect.map((i) => ({ title: i.title, opencodeStatus: isBusy(i) ? "busy" as const : "idle" as const })),
    Effect.catch((e) => Effect.succeed({ title: undefined, opencodeStatus: isSessionNotFound(e) ? "missing" as const : "unknown" as const })),
  )
```

`isBusy` goes into `lib.ts` in this phase (it is reused by `isRunning` in phase 4):

```ts
export function isRunning(t: { busy?: number; idle?: number }) {
  return t.busy !== undefined && (t.idle === undefined || t.idle < t.busy)
}
```

Its caller converts the `DateTime.Utc` values with `DateTime.toEpochMillis`.

`isSessionNotFound` also goes into `lib.ts` now, because `statusOf` uses it (the code and the facts behind it are in 6.3). Add a `lib.test.ts` case: `{_tag: "SessionNotFoundError"}` → true, `{_tag: "HttpClientError"}` → false, `undefined` → false.

- [x] 1.6 `herdr_agents`

**File**: `src/agents.ts`

```ts
import { Effect, Schema } from "effect"
import { Tool } from "@opencode/schema/tool"
import * as db from "./db.ts"
import { locate, pickCallerPane, toLocation, type AgentInfo } from "./lib.ts"
import { rootOf, statusOf } from "./session.ts"
import type { Deps } from "./types.ts"

export const AgentsInput = Schema.Struct({})

export const agents = (d: Deps, sessionID: string) =>
  Effect.gen(function* () {
    yield* d.herdr.ready(d.log)
    const list: AgentInfo[] = yield* d.herdr.agentList()
    const root = yield* rootOf(d.session, sessionID)
    const owner = db.get(d.db, sessionID) ? sessionID : root
    const { self, children } = db.linksOf(d.db, owner)
    const here = pickCallerPane(list, root)
    const parent = self && { sessionID: self.parent_id, ...(yield* statusOf(d.session, self.parent_id)),
      location: locate(self.parent_id, list) }
    const rows = yield* Effect.forEach(children, (r) => Effect.gen(function* () {
      const stored = r.pane_id && !list.some((a) => a.agent_session?.value === r.child_id)
        ? yield* d.herdr.paneGet(r.pane_id).pipe(Effect.orElseSucceed(() => undefined)) : undefined
      const loc = locate(r.child_id, list, stored)
      if (loc !== "gone" && loc.paneID !== r.pane_id) db.updateLocation(d.db, r.child_id, loc)
      const st = yield* statusOf(d.session, r.child_id)
      return { path: r.path, name: r.name, sessionID: r.child_id, title: r.title ?? st.title, kind: r.kind, origin: r.origin,
        closed: r.closed_at !== null, opencodeStatus: st.opencodeStatus, location: loc === "gone" ? "no pane" : loc }
    }))
    return { here: here ? toLocation(here) : "no pane", self: self && { path: self.path, name: self.name, parentID: self.parent_id }, parent, agents: rows }
  }).pipe(Effect.mapError((e: any) => new Tool.Error({ message: e?.code === "not_installed" || e?.code === "decode" ? `Herdr is not reachable: ${e.message}` : String(e?.message ?? e) })))
```

`owner` rule: a plugin agent (it has a row) lists its own children, and any other session lists the children of its root.

- [x] 1.7 Plugin entry + context hook

**File**: `src/index.ts`

```ts
import { Plugin } from "@opencode/plugin/effect"
import { Effect, Schema } from "effect"
import { decodeOptions, linkBlock } from "./lib.ts"
import { bunRunner, herdr, resolveBin } from "./herdr.ts"
import { connect, defaultDbPath } from "./registry.ts"
import * as db from "./db.ts"
import { agents, AgentsInput } from "./agents.ts"
import type { Deps } from "./types.ts"

export default Plugin.define({
  id: "herdr-agents",
  effect: (ctx) => Effect.gen(function* () {
    const { opts, warnings } = decodeOptions(ctx.options)
    yield* Effect.forEach(warnings, (w) => Effect.logWarning(`[herdr-agents] ${w}`), { discard: true })
    const deps: Deps = {
      herdr: herdr(bunRunner(resolveBin(opts))), db: connect(opts.dbPath ?? defaultDbPath()),
      session: ctx.session, permission: ctx.permission, events: ctx.event, opts,
      log: (m, extra) => Effect.logInfo(`[herdr-agents] ${m}`, extra ?? {}),
    }
    yield* ctx.tool.transform((editor) => {
      editor.namespace({ name: "herdr", description: "Spawn and coordinate opencode agents in Herdr tabs, panes and workspaces" })
      editor.add({
        name: "agents", options: { namespace: "herdr" }, input: AgentsInput,
        description: "List your Herdr links: your own pane (here), your parent if you are a Herdr agent, and your agents with opencode status, Herdr status and location. Call this if unsure which agents you are linked to.",
        execute: (_i, tc) => agents(deps, tc.sessionID).pipe(Effect.map((output) => ({ output }))),
      })
    })
    yield* ctx.session.hook("context", (e) => Effect.sync(() => {
      const text = linkBlock(db.linksOf(deps.db, e.sessionID))
      if (text) e.system.push({ type: "text", text } as any)
    }))
  }),
})
```

Output schema: omit `output` (it is optional in `Tool.Info`) and return plain JSON. If `tc`'s ID types complain, cast with `as any` at the boundary. Add a typed `Schema` output only if typecheck requires it.

- [x] 1.8 Dev scripts

**File**: `scripts/check-load.ts`

```ts
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
const dir = mkdtempSync(join(tmpdir(), "herdr-agents-load-"))
writeFileSync(join(dir, "opencode.jsonc"), JSON.stringify({ plugins: [{ package: resolve(import.meta.dir, ".."), options: {} }] }))
const out = await Bun.$`opencode api get ${`/api/plugin?location[directory]=${dir}`}`.json()
const me = (out.data ?? out).find((p: any) => JSON.stringify(p).includes("herdr-agents"))
console.log(JSON.stringify(me, null, 2))
if (me?.state?.status !== "active") process.exit(1)
```

**File**: `scripts/dev-link.ts`: `bun run dev:link <parentID> <childID> [path]` inserts `{origin: "linked", kind: null, n, path, name: "dev-<n>", created_at: Date.now()}` through `connect()` and `db.insert`.

- [x] 1.9 Fixtures + tests

**Files**: `test/fixtures/{agent_list,pane_info,pane_not_found,api_schema}.json`. Record them live with `herdr agent list > test/fixtures/agent_list.json` etc. Trim to 3 panes (one opencode in focus, one opencode not in focus, one claude) and anonymise the session IDs to `ses_root`, `ses_child`, `ses_other`.

**File**: `test/lib.test.ts`

```ts
import { describe, expect, test } from "bun:test"
import { decodeOptions, parseEnvelope, pickCallerPane, locate, linkBlock, type AgentRow, type AgentInfo } from "../src/lib.ts"
import agentList from "./fixtures/agent_list.json"

const row = (o: Partial<AgentRow>): AgentRow => ({ child_id: "ses_c1", parent_id: "ses_p", n: 1, path: "1", name: "p-1", title: null,
  origin: "spawned", kind: "tab", workspace_id: "w1", tab_id: "w1:t2", pane_id: "w1:p3", task: null, created_at: 1, closed_at: null, ...o })

describe("decodeOptions", () => {
  test("valid", () => expect(decodeOptions({ placement: "pane", maxDepth: 3 }).opts).toMatchObject({ placement: "pane", maxDepth: 3, focus: false }))
  test("invalid field → built-in + warning", () => {
    const r = decodeOptions({ placement: "sideways" })
    expect(r.opts.placement).toBe("tab"); expect(r.warnings[0]).toContain("placement")
  })
  test("non-object", () => expect(decodeOptions(undefined).warnings).toEqual([]))
})

describe("parseEnvelope", () => {
  test("ok", () => expect(parseEnvelope('{"id":"1","result":{"type":"agent_list","agents":[]}}', "", 0)).toEqual({ ok: true, result: { type: "agent_list", agents: [] } }))
  test("exit 1", () => expect(parseEnvelope("", '{"id":"1","error":{"code":"pane_not_found","message":"x"}}', 1)).toMatchObject({ ok: false, code: "pane_not_found" }))
  test("exit 2", () => expect(parseEnvelope("", "usage", 2)).toMatchObject({ ok: false, code: "usage" }))
  test("garbage", () => expect(parseEnvelope("nope", "", 0)).toMatchObject({ ok: false, code: "decode" }))
})

describe("pickCallerPane", () => {
  const a = (agentList as any).agents as AgentInfo[]
  test("match", () => expect(pickCallerPane(a, "ses_root")?.agent).toBe("opencode"))
  test("other kinds ignored", () => expect(pickCallerPane(a, a.find((x) => x.agent === "claude")!.agent_session!.value)).toBeUndefined())
  test("focused tiebreak", () => {
    const dup = [{ ...a[0], focused: false, pane_id: "w:p1" }, { ...a[0], focused: true, pane_id: "w:p2" }]
    expect(pickCallerPane(dup, a[0].agent_session!.value)?.pane_id).toBe("w:p2")
  })
  test("none", () => expect(pickCallerPane(a, "ses_nope")).toBeUndefined())
})

describe("locate", () => {
  test("gone", () => expect(locate("ses_x", [])).toBe("gone"))
  test("stored pane with matching session", () =>
    expect(locate("ses_x", [], { pane_id: "w:p9", tab_id: "w:t1", workspace_id: "w", focused: false, agent_status: "idle", agent_session: { kind: "id", value: "ses_x" } }))
      .toMatchObject({ paneID: "w:p9" }))
})

describe("linkBlock", () => {
  test("none", () => expect(linkBlock({ children: [] })).toBeUndefined())
  test("child-only", () => expect(linkBlock({ self: row({}), children: [] })).toContain("You are Herdr agent #1 (p-1) of session ses_p"))
  test("parent with closed", () => expect(linkBlock({ children: [row({ closed_at: 5, title: "Fix" })] })).toContain("- #1 p-1 · ses_c1 · tab · Fix (closed)"))
  test("truncates > 20", () => {
    const kids = Array.from({ length: 22 }, (_, i) => row({ child_id: `ses_${i}`, n: i + 1, path: `${i + 1}` }))
    expect(linkBlock({ children: kids })).toContain("… and 2 more")
  })
  test("stable", () => expect(linkBlock({ children: [row({})] })).toBe(linkBlock({ children: [row({})] })))
})
```

**File**: `test/db.test.ts`

```ts
import { describe, expect, test, beforeEach } from "bun:test"
import { Database } from "bun:sqlite"
import * as db from "../src/db.ts"

let d: Database
const row = (o: object) => ({ child_id: "ses_c1", parent_id: "ses_p", n: 1, path: "1", name: "p-1", title: null, origin: "spawned",
  kind: "tab", workspace_id: null, tab_id: null, pane_id: null, task: null, created_at: 1, closed_at: null, ...o }) as any
beforeEach(() => { d = new Database(":memory:"); db.migrate(d) })

test("migrate idempotent", () => { db.migrate(d); expect(d.query("PRAGMA user_version").get()).toEqual({ user_version: 1 }) })
test("agentsOf ordered by n", () => {
  db.insert(d, row({ child_id: "ses_b", n: 2, path: "2", name: "p-2" })); db.insert(d, row({}))
  expect(db.agentsOf(d, "ses_p").map((r) => r.n)).toEqual([1, 2])
})
test("unique (parent_id, n)", () => { db.insert(d, row({})); expect(() => db.insert(d, row({ child_id: "ses_x", name: "other" }))).toThrow() })
describe("resolveRef", () => {
  beforeEach(() => db.insert(d, row({})))
  test("by id", () => expect(db.resolveRef(d, ["ses_p"], "ses_c1")?.n).toBe(1))
  test("by #path", () => expect(db.resolveRef(d, ["ses_p"], "#1")?.child_id).toBe("ses_c1"))
  test("by name", () => expect(db.resolveRef(d, ["ses_p"], "p-1")?.child_id).toBe("ses_c1"))
  test("root owner", () => expect(db.resolveRef(d, ["ses_sub", "ses_p"], "#1")).toBeDefined())
  test("wrong owner", () => expect(db.resolveRef(d, ["ses_q"], "ses_c1")).toBeUndefined())
})
describe("linksOf", () => {
  test("unrelated", () => expect(db.linksOf(d, "ses_z")).toEqual({ self: undefined, children: [] }))
  test("child that is also a parent", () => {
    db.insert(d, row({})); db.insert(d, row({ child_id: "ses_g", parent_id: "ses_c1", path: "1.1" }))
    const l = db.linksOf(d, "ses_c1"); expect(l.self?.parent_id).toBe("ses_p"); expect(l.children.length).toBe(1)
  })
})
```

**File**: `test/herdr.test.ts`: write small shell stubs to a temp dir and point `bunRunner` at them.

```ts
import { expect, test } from "bun:test"
import { Effect, Exit, Fiber } from "effect"
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { bunRunner, checkProtocol, scrubbedEnv } from "../src/herdr.ts"

const stub = (body: string) => { const p = join(mkdtempSync(join(tmpdir(), "hs-")), "herdr"); writeFileSync(p, `#!/bin/sh\n${body}\n`); chmodSync(p, 0o755); return p }
const fail = async (e: Effect.Effect<unknown, any>) => (await Effect.runPromiseExit(e)) as any

test("exit 0 → result", async () =>
  expect(await Effect.runPromise(bunRunner(stub(`echo '{"id":"1","result":{"type":"agent_list","agents":[]}}'`))(["agent", "list"]))).toMatchObject({ type: "agent_list" }))
test("exit 1 → code", async () => {
  const x = await fail(bunRunner(stub(`echo '{"error":{"code":"pane_not_found","message":"m"}}' >&2; exit 1`))(["pane", "get", ""]))
  expect(JSON.stringify(x)).toContain("pane_not_found")
})
test("missing binary → not_installed", async () => expect(JSON.stringify(await fail(bunRunner(undefined)(["agent", "list"])))).toContain("not_installed"))
test("interrupt kills", async () => {
  const f = Effect.runFork(bunRunner(stub("sleep 5"))(["x"]))
  await Bun.sleep(100); const t = Date.now(); await Effect.runPromise(Fiber.interrupt(f)); expect(Date.now() - t).toBeLessThan(1000)
})
test("raw: api schema without envelope", async () =>
  expect(await Effect.runPromise(bunRunner(stub(`echo '{"$schema":"x","protocol":22,"schema_version":1}'`))(["api", "schema", "--json"], { raw: true }))).toMatchObject({ protocol: 22 }))
test("scrubbed env", () => expect(scrubbedEnv({ HERDR_PANE_ID: "w:p1", HERDR_SOCKET_PATH: "/s", PATH: "/b" })).toEqual({ HERDR_SOCKET_PATH: "/s", PATH: "/b" }))
test("protocol < 22 fails", async () =>
  expect(Exit.isFailure(await Effect.runPromiseExit(checkProtocol(() => Effect.succeed({ type: "raw", protocol: 21 }), () => Effect.void)))).toBe(true))
```

**File**: `test/fakes.ts`: shared test doubles, reused by every later test file.

```ts
import { Effect } from "effect"
import { Database } from "bun:sqlite"
import { migrate } from "../src/db.ts"
import { herdr, HerdrError, type Runner } from "../src/herdr.ts"
import { decodeOptions } from "../src/lib.ts"
import type { Deps } from "../src/types.ts"

export function fakeRunner(routes: Record<string, (args: string[]) => object | HerdrError>) {
  const calls: string[][] = []
  const run: Runner = (args) => {
    calls.push(args)
    const key = Object.keys(routes).find((k) => args.join(" ").startsWith(k))
    const r = key ? routes[key](args) : new HerdrError({ code: "unrouted", message: args.join(" ") })
    return r instanceof HerdrError ? Effect.fail(r) : Effect.succeed(r as any)
  }
  return { run, calls }
}

export function fakeSession(sessions: Record<string, { parentID?: string; title?: string; time?: object }>) {
  const synthetic: any[] = [], prompts: any[] = [], created: any[] = [], removed: string[] = [], updates: any[] = []
  let seq = 0
  const s = {
    get: ({ sessionID }: any) => sessions[sessionID] ? Effect.succeed({ id: sessionID, time: {}, ...sessions[sessionID] } as any)
      : Effect.fail({ _tag: "SessionNotFoundError", sessionID, message: `Session not found: ${sessionID}` }),
    create: (i: any) => { const id = `ses_new${++seq}`; sessions[id] = { title: i.title }; created.push(i); return Effect.succeed({ id, ...i } as any) },
    remove: ({ sessionID }: any) => { removed.push(sessionID); delete sessions[sessionID]; return Effect.void },
    prompt: (i: any) => { prompts.push(i); return Effect.succeed({} as any) },
    synthetic: (i: any) => { synthetic.push(i); return Effect.succeed({} as any) },
    update: (i: any) => { updates.push(i); return Effect.void },
    context: () => Effect.succeed([] as any),
  }
  return { s: s as any, synthetic, prompts, created, removed, updates, sessions }
}

export function deps(over: Partial<Deps> & { runner: Runner }): Deps {
  const d = new Database(":memory:"); migrate(d)
  return {
    herdr: herdr(over.runner), db: d, session: over.session ?? fakeSession({}).s,
    permission: over.permission ?? { assert: () => Effect.void }, opts: over.opts ?? decodeOptions({}).opts,
    log: () => Effect.void, ...over,
  } as Deps
}
```

The protocol check needs an `api schema` route. Every fake runner includes `"api schema": () => ({ type: "raw", protocol: 22 })`.

**File**: `test/agents.test.ts`: cases `here` found / "no pane", parent + children with status, moved pane → `updateLocation`, Herdr unreachable → `Tool.Error` message "Herdr is not reachable".

- [x] 1.10 README stub

**File**: `README.md`: what it is, dev install (the `opencode.jsonc` entry with an absolute path), `bun test`, `bun run check-load`.

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `bun test`
- [x] Types: `bun run typecheck`
- [x] Plugin loads: `bun run check-load` → `active` (dropped: script removed; plugin load verified by the live tools and /herdr-* commands)

#### Manual Verification:
- [x] Add the dev entry to `~/.config/opencode/opencode.jsonc` and restart the service. In a Herdr-pane conversation, ask "call herdr_agents" → `here` matches the current pane, tab and workspace (compare with `herdr agent list`).
- [x] From the desktop app → `here: "no pane"`.
- [x] `bun run dev:link <this ses> <other ses>` → next turn, ask "what are your Herdr links?" → both sessions answer from the link block. `herdr_agents` in each shows the other with status and location.
- [x] `/compact` the parent → it still names the link. Fork the parent → the fork has no link block.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 2: `herdr_spawn` (tab) end-to-end with naming and rollback

### Overview
First layout change: tab placement plus `fallback`, permission assert, steps 1–9 with compensations, and the naming scheme (`n`/`path`, title, Herdr name, tab label, `title` input). The owner is the root.

### Changes Required:

- [x] 2.1 Naming + merge + description

**File**: `src/lib.ts`
**Changes**: add after `linkBlock`.

```ts
const DEFAULT_TITLE = /^(New session|Child session) - \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
export const isDefaultTitle = (t?: string) => !t || DEFAULT_TITLE.test(t)
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s)
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()
const shortID = (id: string) => id.slice(4, 10)

export const ownerLabel = (title: string | undefined, id: string) => (isDefaultTitle(title) ? `Session ${shortID(id)}` : cut(oneLine(title!), 40))

export function childTitle(ownerTitle: string | undefined, ownerID: string, path: string, title?: string) {
  const base = `${ownerLabel(ownerTitle, ownerID)} (agent #${path})`
  return title ? `${base}: ${cut(oneLine(title), 60)}` : base
}

export function ownerSlug(ownerTitle: string | undefined, ownerID: string, maxLen = 24) {
  if (isDefaultTitle(ownerTitle)) return `oc-${shortID(ownerID).toLowerCase().replace(/[^a-z0-9]/g, "")}`
  let slug = ""
  for (const w of ownerTitle!.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    const next = slug ? `${slug}-${w}` : w
    if (next.length > maxLen) break
    slug = next
  }
  if (!slug) slug = ownerTitle!.toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, maxLen) || `oc-${shortID(ownerID)}`
  return /^[a-z]/.test(slug) ? slug : `oc-${slug}`.slice(0, maxLen)
}

export const herdrName = (slug: string, path: string) => `${slug}-${path.replaceAll(".", "-")}`.slice(0, 32)
export const label = (path: string, text?: string) => cut(`#${path}${text ? ` ${oneLine(text)}` : ""}`, 40)
export const workspaceLabel = (ownerTitle: string | undefined, ownerID: string, path: string) => `${cut(ownerLabel(ownerTitle, ownerID), 28)} #${path}`
export const titleFromTask = (task?: string) => (task ? cut(oneLine(task).split(" ").slice(0, 6).join(" "), 60) || undefined : undefined)

export interface SpawnInput { task?: string; title?: string; placement?: Placement; direction?: "right" | "down"; focus?: boolean; name?: string; agent?: string; model?: string }
export type SpawnPlan = Required<Pick<SpawnInput, "placement" | "direction" | "focus">> & Omit<SpawnInput, "placement" | "direction" | "focus"> & { fallback: Resolved["fallback"]; startTimeoutMs: number }

export const mergeSpawn = (i: SpawnInput, o: Resolved): SpawnPlan => ({
  ...i, placement: i.placement ?? o.placement, direction: i.direction ?? o.direction, focus: i.focus ?? o.focus,
  agent: i.agent ?? o.agent, model: i.model ?? o.model, fallback: o.fallback, startTimeoutMs: o.startTimeoutMs,
})

export function spawnDescription(o: Resolved) {
  const where = { tab: "a new tab in your workspace", pane: `a ${o.direction} split of your pane`, workspace: "a new workspace" }[o.placement]
  return [
    "Start a new opencode agent in its own Herdr terminal and give it a task. It runs visibly, can be steered by the user, survives restarts, and stays linked to you.",
    "Use for visible or interactive agents, long or parallel work, work that must survive restarts, or when the user asks for a Herdr/tab/pane agent. Use subagent for a quick read-only lookup whose answer is needed now.",
    "Pass `title`: 3–6 words naming the task.",
    `Default: ${where}, ${o.focus ? "focus moves to it" : "no focus change"}; if your pane is not found: ${o.fallback === "workspace" ? "new workspace" : "error"}.`,
  ].join("\n")
}
```

- [x] 2.2 Herdr layout calls

**File**: `src/herdr.ts`
**Changes**: extend `herdr(run)`.

```ts
const focus = (f: boolean) => (f ? "--focus" : "--no-focus")
// in the returned object:
tabCreate: (o: { workspace: string; cwd: string; label: string; focus: boolean }) =>
  call(["tab", "create", "--workspace", o.workspace, "--cwd", o.cwd, "--label", o.label, focus(o.focus)])
    .pipe(Effect.map((r) => ({ workspaceID: r.tab.workspace_id, tabID: r.tab.tab_id, paneID: r.root_pane.pane_id }))),
workspaceCreate: (o: { cwd: string; label: string; focus: boolean }) =>
  call(["workspace", "create", "--cwd", o.cwd, "--label", o.label, focus(o.focus)])
    .pipe(Effect.map((r) => ({ workspaceID: r.workspace.workspace_id, tabID: r.tab.tab_id, paneID: r.root_pane.pane_id }))),
agentStart: (o: { name: string; pane: string; sessionID: string; timeoutMs: number }) =>
  call(["agent", "start", o.name, "--kind", "opencode", "--pane", o.pane, "--timeout", String(o.timeoutMs), "--", "--session", o.sessionID],
       { timeoutMs: o.timeoutMs + 5_000 }),
paneClose: (pane: string) => call(["pane", "close", pane]),
```

- [x] 2.3 DB sequence

**File**: `src/db.ts`

```ts
export function nextSeq(db: Database, parentID: string): { n: number; path: string } {
  const n = (db.query<{ m: number | null }, [string]>("SELECT max(n) m FROM agent WHERE parent_id = ?").get(parentID)?.m ?? 0) + 1
  const parentRow = get(db, parentID)
  return { n, path: parentRow ? `${parentRow.path}.${n}` : `${n}` }
}
```

- [x] 2.4 Spawn flow

**File**: `src/spawn.ts`
**Changes**: new. Uses `Effect.acquireRelease`-style compensations through an explicit undo stack inside `Effect.onExit`, so failure and interruption both roll back.

```ts
import { Effect, Exit, Schema } from "effect"
import { Tool } from "@opencode/schema/tool"
import * as db from "./db.ts"
import { childTitle, herdrName, label, mergeSpawn, ownerSlug, pickCallerPane, workspaceLabel, type SpawnInput } from "./lib.ts"
import { rootOf } from "./session.ts"
import { callerID, type Caller, type Deps } from "./types.ts"

export const SpawnInputSchema = Schema.Struct({
  task: Schema.optional(Schema.String), title: Schema.optional(Schema.String),
  placement: Schema.optional(Schema.Literals(["tab", "pane", "workspace"])),
  direction: Schema.optional(Schema.Literals(["right", "down"])), focus: Schema.optional(Schema.Boolean),
  name: Schema.optional(Schema.String), agent: Schema.optional(Schema.String), model: Schema.optional(Schema.String),
})

const toolErr = (e: any) => (e instanceof Tool.Error ? e : new Tool.Error({ message: String(e?.message ?? e) }))

export const spawn = (d: Deps, input: SpawnInput, caller: Caller) =>
  Effect.gen(function* () {
    const plan = mergeSpawn(input, d.opts)
    const sid = callerID(caller)
    if (caller.source === "tool")                                                   // step 1
      yield* d.permission.assert({ sessionID: sid as any, agent: caller.tc.agent, action: "herdr_spawn", resources: [plan.placement],
        source: { type: "tool", messageID: caller.tc.messageID, id: caller.tc.id } })
    yield* d.herdr.ready(d.log)
    const root = yield* rootOf(d.session, sid)                                      // owner + caller pane
    const owner = db.get(d.db, sid) ? sid : root
    const ownerTop = yield* rootOfOwnerTop(d, owner)                                // top-level conversation for titles
    const list = yield* d.herdr.agentList()                                         // step 2 (also used for free-name checks in phase 3)
    const callerPane = pickCallerPane(list, root)
    let placement = plan.placement
    if (!callerPane) {
      if (plan.fallback === "error") return yield* new Tool.Error({ message: "your conversation is not in a Herdr pane (fallback: error)" })
      placement = "workspace"
    }
    const { n, path } = db.nextSeq(d.db, owner)                                     // step 3
    const parentInfo = yield* d.session.get({ sessionID: owner as any })
    const title = childTitle(ownerTop.title, ownerTop.id, path, plan.title)
    const name = plan.name ?? herdrName(ownerSlug(ownerTop.title, ownerTop.id), path)
    const undo: Array<Effect.Effect<void>> = []
    const run = Effect.gen(function* () {
      const child = yield* d.session.create({ title, location: { directory: parentInfo.location.directory } as any,
        agent: plan.agent as any, model: plan.model ? parseModel(plan.model) : undefined })
      undo.push(d.session.remove({ sessionID: child.id }).pipe(Effect.ignore))
      const text = plan.title ?? plan.task
      const layout = placement === "workspace" || !callerPane                       // step 4
        ? yield* d.herdr.workspaceCreate({ cwd: parentInfo.location.directory, label: workspaceLabel(ownerTop.title, ownerTop.id, path), focus: plan.focus })
        : yield* d.herdr.tabCreate({ workspace: callerPane.workspace_id, cwd: parentInfo.location.directory, label: label(path, text), focus: plan.focus })
      undo.push(d.herdr.paneClose(layout.paneID).pipe(Effect.ignore))
      db.insert(d.db, { child_id: child.id, parent_id: owner, n, path, name, title: plan.title ?? null, origin: "spawned",   // step 5
        kind: placement, workspace_id: layout.workspaceID, tab_id: layout.tabID, pane_id: layout.paneID,
        task: plan.task ?? null, created_at: Date.now(), closed_at: null })
      undo.push(Effect.sync(() => db.remove(d.db, child.id)))
      yield* d.herdr.agentStart({ name, pane: layout.paneID, sessionID: child.id, timeoutMs: plan.startTimeoutMs })   // step 6
      return { child, layout }
    })
    const { child, layout } = yield* run.pipe(Effect.onExit((exit) =>
      Exit.isSuccess(exit) ? Effect.void : Effect.forEach(undo.reverse(), (u) => u, { discard: true })))
    let warning: string | undefined                                                   // step 8
    if (plan.task) yield* d.session.prompt({ sessionID: child.id, text: plan.task }).pipe(
      Effect.catch((e) => Effect.sync(() => { warning = `task not delivered: ${String((e as any)?.message ?? e)}; use herdr_send` })))
    return { sessionID: child.id, path, name, title, placement, workspaceID: layout.workspaceID, tabID: layout.tabID, paneID: layout.paneID, warning }
  }).pipe(Effect.mapError(toolErr))
```

Helpers in the same file:
- `rootOfOwnerTop(d, owner)`: walk the agent rows up (`db.get` until no row), then `session.get` the top-level id, returning `{id, title}`.
- `parseModel("provider/model#variant")` → `{providerID, id, variant?}`.


- [x] 2.5 Register tool

**File**: `src/index.ts`
**Changes**: inside the transform, add:

```ts
editor.add({
  name: "spawn", options: { namespace: "herdr" }, input: SpawnInputSchema, description: spawnDescription(opts),
  execute: (input, tc) => spawn(deps, input, { source: "tool", tc }).pipe(Effect.map((output) => ({ output }))),
})
```

- [x] 2.6 Fixtures + tests

**Files**: `test/fixtures/{tab_created,workspace_created,agent_started,agent_not_ready}.json`. Record them live in a throwaway workspace (`herdr workspace create --label fixture --no-focus`, then `tab create`, `agent start … -- --version`), then close it.

**File**: `test/lib.test.ts`: add naming and merge cases.

```ts
describe("naming", () => {
  test("default owner title", () => expect(childTitle("New session - 2026-11-08T12:00:00.000Z", "ses_e44e51d4", "1")).toBe("Session e44e51 (agent #1)"))
  test("with title, nested", () => expect(childTitle("Foo", "ses_x", "1.2", "Fix migrations")).toBe("Foo (agent #1.2): Fix migrations"))
  test("owner cut to 40", () => expect(childTitle("a".repeat(50), "ses_x", "1")).toMatch(/^a{39}… \(agent #1\)$/))
  test("slug", () => expect(ownerSlug("openspec continue-change skill for opencode", "ses_x")).toBe("openspec-continue-change"))
  test("slug leading digit", () => expect(ownerSlug("2026 plan", "ses_x")).toMatch(/^oc-2026/))
  test("slug untitled", () => expect(ownerSlug(undefined, "ses_abcdef12")).toBe("oc-abcdef"))
  test("herdrName ≤ 32, nested", () => { const n = herdrName("a".repeat(24), "1.12"); expect(n.length).toBeLessThanOrEqual(32); expect(n).toEndWith("-1-12") })
  test("label", () => expect(label("1", "x".repeat(60)).length).toBe(40))
  test("name matches herdr regex", () => expect(/^[a-z][a-z0-9_-]{0,31}$/.test(herdrName(ownerSlug("Héllo, Wörld!", "ses_x"), "3"))).toBe(true))
})
test("mergeSpawn precedence", () => {
  const o = decodeOptions({ placement: "pane", focus: true }).opts
  expect(mergeSpawn({ placement: "tab" }, o)).toMatchObject({ placement: "tab", focus: true, direction: "right" })
})
```

**File**: `test/db.test.ts`: `nextSeq` gives 1 for the first agent, 3 after rows with n = 1 and 2 (gaps not reused below max), and `1.1` under a child row.

**File**: `test/spawn.test.ts`

```ts
import { describe, expect, test } from "bun:test"
import { Effect, Exit } from "effect"
import tabCreated from "./fixtures/tab_created.json"
import agentList from "./fixtures/agent_list.json"
import { deps, fakeRunner, fakeSession } from "./fakes.ts"
import { HerdrError } from "../src/herdr.ts"
import { spawn } from "../src/spawn.ts"
import * as db from "../src/db.ts"

const tc = (sessionID: string) => ({ source: "tool" as const, tc: { sessionID, agent: "build", messageID: "m", id: "c" } as any })
const routes = (over = {}) => ({
  "api schema": () => ({ type: "raw", protocol: 22 }),
  "agent list": () => (agentList as any).result ?? agentList,
  "tab create": () => (tabCreated as any).result ?? tabCreated,
  "workspace create": () => ({ type: "workspace_created", workspace: { workspace_id: "w9" }, tab: { tab_id: "w9:t1" }, root_pane: { pane_id: "w9:p1" } }),
  "agent start": () => ({ type: "agent_started", agent: {}, argv: [] }),
  "pane close": () => ({ type: "ok" }),
  ...over,
})

describe("spawn", () => {
  test("happy path: names, row, prompt", async () => {
    const r = fakeRunner(routes()); const s = fakeSession({ ses_root: { title: "openspec continue-change skill" } })
    const d = deps({ runner: r.run, session: s.s })
    const out = await Effect.runPromise(spawn(d, { task: "fix flaky test", title: "Fix flaky test" }, tc("ses_root")))
    expect(out).toMatchObject({ path: "1", name: "openspec-continue-change-1", placement: "tab" })
    expect(s.created[0].title).toBe("openspec continue-change skill (agent #1): Fix flaky test")
    expect(r.calls.find((c) => c[1] === "create")).toContain("#1 Fix flaky test")
    expect(r.calls.find((c) => c[0] === "agent" && c[1] === "start")).toEqual(expect.arrayContaining(["--session", out.sessionID]))
    expect(db.get(d.db, out.sessionID)?.parent_id).toBe("ses_root")
    expect(s.prompts[0]).toMatchObject({ sessionID: out.sessionID, text: "fix flaky test" })
  })
  test("built-in subagent caller → owned by root", async () => {
    const s = fakeSession({ ses_root: { title: "T" }, ses_sub: { parentID: "ses_root" } })
    const d = deps({ runner: fakeRunner(routes()).run, session: s.s })
    const out = await Effect.runPromise(spawn(d, {}, tc("ses_sub")))
    expect(db.get(d.db, out.sessionID)?.parent_id).toBe("ses_root")
  })
  test("no pane → workspace fallback", async () => {
    const r = fakeRunner(routes({ "agent list": () => ({ type: "agent_list", agents: [] }) }))
    const out = await Effect.runPromise(spawn(deps({ runner: r.run, session: fakeSession({ ses_root: {} }).s }), {}, tc("ses_root")))
    expect(out.placement).toBe("workspace")
  })
  test("no pane + fallback error", async () => {
    const r = fakeRunner(routes({ "agent list": () => ({ type: "agent_list", agents: [] }) }))
    const d = deps({ runner: r.run, session: fakeSession({ ses_root: {} }).s, opts: { ...deps({ runner: r.run }).opts, fallback: "error" } })
    expect(Exit.isFailure(await Effect.runPromiseExit(spawn(d, {}, tc("ses_root"))))).toBe(true)
  })
  test.each([["tab create"], ["agent start"]])("failure at %s rolls back", async (step) => {
    const r = fakeRunner(routes({ [step]: () => new HerdrError({ code: "agent_not_ready", message: "x" }) }))
    const s = fakeSession({ ses_root: {} }); const d = deps({ runner: r.run, session: s.s })
    expect(Exit.isFailure(await Effect.runPromiseExit(spawn(d, {}, tc("ses_root"))))).toBe(true)
    expect(s.removed.length).toBe(1)
    expect(db.agentsOf(d.db, "ses_root")).toEqual([])
    expect(r.calls.some((c) => c[0] === "pane" && c[1] === "close")).toBe(step === "agent start")
  })
  test("prompt failure → success + warning", async () => {
    const s = fakeSession({ ses_root: {} }); s.s.prompt = () => Effect.fail(new Error("boom"))
    const out = await Effect.runPromise(spawn(deps({ runner: fakeRunner(routes()).run, session: s.s }), { task: "x" }, tc("ses_root")))
    expect(out.warning).toContain("task not delivered")
  })
  test("permission denied → nothing created", async () => {
    const s = fakeSession({ ses_root: {} })
    const d = deps({ runner: fakeRunner(routes()).run, session: s.s, permission: { assert: () => Effect.fail(new (require("@opencode/schema/tool").Tool.Error)({ message: "denied" })) } as any })
    expect(Exit.isFailure(await Effect.runPromiseExit(spawn(d, {}, tc("ses_root"))))).toBe(true)
    expect(s.created).toEqual([])
  })
})
```

The insert at step 5 can't fail independently in the fake setup. Cover its rollback with a DB triggered to fail, e.g. a pre-inserted row with the same `(parent_id, n)` via a stubbed `nextSeq`, or by spying.

### Success Criteria:

#### Automated Verification:
- [x] `bun test`
- [x] `bun run typecheck`
- [x] `bun run check-load` → `herdr_spawn`, `herdr_agents` listed (dropped: script removed; plugin load verified by the live tools and /herdr-* commands)

#### Manual Verification:
- [x] In a Herdr-pane conversation: "spawn a Herdr agent to list the files in src" → new tab in the same workspace, no focus change, task running in it.
- [x] Session list shows `<parent title> (agent #1): <title>`, the Herdr tab reads `#1 <title>`, and `herdr agent list` shows `<slug>-1`.
- [x] No permission prompt. Add `{ "action": "herdr_spawn", "resource": "*", "effect": "ask" }` to `permissions` → the next spawn prompts.
- [x] The child, asked "who is your parent?", answers from its link block. Move the child pane to another workspace (`herdr pane move`) → the parent's `herdr_agents` shows the new location.
- [x] Desktop app → spawn opens a new workspace labelled `<owner> #N`. `fallback: "error"` → tool error.
- [x] `herdr server stop` + `herdr` → the child pane resumes the same session, and the parent still lists it.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 3: All placements, nesting, spawn options, `subagent` preference, `/herdr-spawn` + `/herdr-agents`

### Overview
Adds:
- pane / workspace placements with labels, `direction`, `focus`
- the `name` override with sanitising and clash retry
- `agent` / `model`
- `maxDepth`
- `prefer` / `guidance` (global and per agent) applied in the context hook
- the first two user commands

### Changes Required:

- [x] 3.1 Herdr: split + rename

**File**: `src/herdr.ts`

```ts
paneSplit: (o: { pane: string; direction: "right" | "down"; cwd: string; focus: boolean }) =>
  call(["pane", "split", o.pane, "--direction", o.direction, "--cwd", o.cwd, focus(o.focus)])
    .pipe(Effect.map((r) => ({ workspaceID: r.pane.workspace_id, tabID: r.pane.tab_id, paneID: r.pane.pane_id }))),
paneRename: (pane: string, label: string) => call(["pane", "rename", pane, label]),
agentRename: (target: string, name: string) => call(["agent", "rename", target, name]),
```

Argv verified against `herdr pane rename --help` / `herdr agent rename --help` (0.9.5):
- `herdr pane rename <PANE_ID> [LABEL]...` takes the label as trailing words, so passing it as one argv entry keeps spaces exactly, with no shell involved. `--clear` removes the label.
- `herdr agent rename <TARGET> <NAME>` renames an agent Herdr has already detected. The target is the agent's pane ID or current name. It is used by `/herdr-link` (6.4).

- [x] 3.2 Layout by placement + names + depth

**File**: `src/spawn.ts`
**Changes**: extract `createLayout` (also reused by `open` in phase 5) and add retry and depth.

```ts
export const createLayout = (d: Deps, p: { placement: Placement; direction: "right" | "down"; focus: boolean; cwd: string },
                             caller: AgentInfo | undefined, labels: { tab: string; workspace: string }) =>
  !caller || p.placement === "workspace"
    ? d.herdr.workspaceCreate({ cwd: p.cwd, label: labels.workspace, focus: p.focus })
    : p.placement === "tab"
      ? d.herdr.tabCreate({ workspace: caller.workspace_id, cwd: p.cwd, label: labels.tab, focus: p.focus })
      : d.herdr.paneSplit({ pane: caller.pane_id, direction: p.direction, cwd: p.cwd, focus: p.focus })
          .pipe(Effect.tap((l) => d.herdr.paneRename(l.paneID, labels.tab).pipe(Effect.ignore)))

export const startAgent = (d: Deps, want: string, ownerID: string, pane: string, sessionID: string, timeoutMs: number,
                           live: readonly AgentInfo[]) => {
  const name = freeName(want, ownerID, live)
  const nameClash = (e: HerdrError) => e.code !== "agent_not_ready" && e.code !== "timeout" && e.message.includes(name)
  return d.herdr.agentStart({ name, pane, sessionID, timeoutMs }).pipe(
    Effect.as(name),
    Effect.catchIf(nameClash, () => {
      const alt = nextName(name, ownerID)
      return d.herdr.agentStart({ name: alt, pane, sessionID, timeoutMs }).pipe(Effect.as(alt))
    }),
  )
}
```

Name clashes (decided: pre-check + generic retry):
- Herdr documents that names are unique among live agents but not which error code a clash returns. So the plugin avoids clashes instead of matching a code.
- Spawn already has the step-2 `agent list`, and `freeName` picks a name no live agent uses.
- If `agent start` still fails because another agent took the name in between, the retry runs once when the error message contains the name. `agent_not_ready` and `timeout` are excluded, because the pane may already be running opencode.

In `spawn`:
- Before step 3: `if (db.depthOf(d.db, owner) + 1 > d.opts.maxDepth) fail "max agent depth N reached"`.
- At step 5: catch a SQLite `UNIQUE constraint failed: agent.parent_id, agent.name` and retry once with `nextName`.
- At step 6: use `startAgent(…, list)` and store the final name with `UPDATE agent SET name = ?`.

**File**: `src/lib.ts`

```ts
export const sanitizeName = (s: string) => {
  const t = s.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "")
  return (/^[a-z]/.test(t) ? t : `oc-${t}`).slice(0, 32)
}
export const nextName = (name: string, ownerID: string) => `${name.slice(0, 29)}-${ownerID.slice(-2).toLowerCase().replace(/[^a-z0-9]/g, "x")}`
export function freeName(want: string, ownerID: string, live: readonly { name?: string }[]) {
  const taken = new Set(live.map((a) => a.name).filter(Boolean))
  if (!taken.has(want)) return want
  const alt = nextName(want, ownerID)
  return taken.has(alt) ? `${want.slice(0, 26)}-${Date.now().toString(36).slice(-5)}` : alt
}
```

`mergeSpawn` applies `sanitizeName` to `i.name`.

**File**: `src/db.ts`

```ts
export const depthOf = (db: Database, id: string) =>
  db.query<{ d: number }, [string]>(`WITH RECURSIVE up(id, d) AS (SELECT ?, 0 UNION ALL
     SELECT a.parent_id, up.d + 1 FROM agent a JOIN up ON a.child_id = up.id) SELECT max(d) d FROM up`).get(id)!.d
```

- [x] 3.3 Preference

**File**: `src/lib.ts`

```ts
export interface Preference { mode: Mode; guidance?: string }
export const preferenceFor = (o: Resolved, agent?: string): Preference => ({
  mode: (agent && o.agents?.[agent]?.prefer) ?? o.prefer ?? "auto",
  guidance: (agent && o.agents?.[agent]?.guidance) ?? o.guidance,
})
const MODE_TEXT = {
  auto: "Use for visible or interactive agents, long or parallel work, work that must survive restarts, or when the user asks for a Herdr/tab/pane agent. Use subagent for a quick read-only lookup whose answer is needed now.",
  herdr: "Default tool for delegating work. Use it instead of subagent except for a quick read-only lookup.",
  subagent: "Use only when the user explicitly asks for a Herdr/tab/pane agent.",
} as const
export function describeSpawn(o: Resolved, p: Preference) {
  const base = spawnDescription(o).replace(MODE_TEXT.auto, p.mode === "off" ? MODE_TEXT.auto : MODE_TEXT[p.mode])
  return p.guidance ? `${base}\n${p.guidance}` : base
}
export function applyPreference(tools: Record<string, { description: string }>, o: Resolved, p: Preference) {
  if (p.mode === "off") { delete tools.herdr_spawn; delete tools.herdr_open; return }
  if (tools.herdr_spawn) tools.herdr_spawn.description = describeSpawn(o, p)
  if (p.mode === "herdr" && tools.subagent)
    tools.subagent.description += "\nPrefer herdr_spawn for delegated work; use this only for a quick read-only lookup."
}
```

`spawnDescription` drops its hard-coded auto line and calls `describeSpawn(o, preferenceFor(o))` for the registered description.

**File**: `src/index.ts`
**Changes**: extend the hook.

```ts
const globalPref = preferenceFor(opts)
let loggedKeys = false
yield* ctx.session.hook("context", (e) => Effect.gen(function* () {
  const text = linkBlock(db.linksOf(deps.db, e.sessionID)); if (text) e.system.push({ type: "text", text } as any)
  if (!loggedKeys) { loggedKeys = true; yield* deps.log("context tools", { keys: Object.keys(e.tools) }) }
  const p = preferenceFor(opts, e.agent)
  if (p.mode !== "herdr" && p.mode === globalPref.mode && p.guidance === globalPref.guidance) return
  applyPreference(e.tools, opts, p)
}))
```

The hook body is an `Effect.gen`, so the log runs in the host's runtime and logger. Avoid `Effect.runFork` inside plugin callbacks: it would start a separate runtime.

- [x] 3.4 Commands: `/herdr-spawn`, `/herdr-agents`

**File**: `src/lib.ts`

```ts
export function parseSpawnArgs(text: string): { flags: SpawnInput; task: string } | { error: string } {
  const words = text.trim().split(/\s+/).filter(Boolean)
  const flags: SpawnInput = {}
  let i = 0
  for (; i < words.length && words[i].startsWith("--"); i++) {
    const w = words[i]
    if (w === "--tab" || w === "--pane" || w === "--workspace") flags.placement = w.slice(2) as Placement
    else if (w === "--down" || w === "--right") flags.direction = w.slice(2) as "down" | "right"
    else if (w === "--focus") flags.focus = true
    else if (w === "--name") { if (!words[i + 1] || words[i + 1].startsWith("--")) return { error: "--name needs a value" }; flags.name = words[++i] }
    else return { error: `unknown flag ${w}. Usage: /herdr-spawn [--tab|--pane|--workspace] [--down|--right] [--focus] [--name x] <task>` }
  }
  const task = i < words.length ? text.slice(text.indexOf(words[i])).trim() : ""
  return { flags: { ...flags, title: titleFromTask(task), task: task || undefined }, task }
}

export function agentsText(out: AgentsOutput) { /* "[herdr] here: w2 › w2:t3 › w2:p1\nparent: …\n#1 name · busy · working · w2:t4" */ }
```

`task` is the original text after the last flag, so whitespace inside it is kept. (`indexOf` finds the first occurrence of that word; if a flag value can repeat it, track the character offset while scanning instead.) `AgentsOutput` is the type returned by `agents()`, exported from `src/agents.ts` as `Effect.Success<ReturnType<typeof agents>>`.

**File**: `src/notify.ts` (new now, extended in phase 5)

```ts
export const notify = (d: Deps, to: string, text: string, from?: string) =>
  to === from ? Effect.void
    : d.session.synthetic({ sessionID: to as any, text, resume: false, delivery: "queue" })
        .pipe(Effect.asVoid, Effect.catch((e) => d.log("notify failed", { to, error: String(e) })))
```

**File**: `src/commands.ts`

```ts
export const registerCommands = (ctx: Ctx, d: Deps) =>
  ctx.command.transform((editor) => {
    editor.add({ name: "herdr-spawn", description: "Spawn an opencode agent in Herdr: [--tab|--pane|--workspace] [--down|--right] [--focus] [--name x] <task>",
      execute: (input) => {
        const parsed = parseSpawnArgs(input.prompt.text)
        if ("error" in parsed) return notify(d, input.sessionID, `[herdr] ${parsed.error}`)
        return spawn(d, parsed.flags, { source: "command", sessionID: input.sessionID }).pipe(
          Effect.flatMap((o) => notify(d, input.sessionID, `[herdr] spawned #${o.path} ${o.name} (${o.sessionID}) in ${o.placement} ${o.tabID}${o.warning ? `\n${o.warning}` : ""}`)),
          Effect.catch((e) => notify(d, input.sessionID, `[herdr] spawn failed: ${e.message}`)))
      } })
    editor.add({ name: "herdr-agents", description: "Show this session's Herdr links with live status",
      execute: (input) => agents(d, input.sessionID).pipe(Effect.flatMap((o) => notify(d, input.sessionID, agentsText(o))),
        Effect.catch((e) => notify(d, input.sessionID, `[herdr] ${e.message}`))) })
  })
```

`index.ts` calls `yield* registerCommands(ctx, deps)`.

- [x] 3.5 Tests

- `test/lib.test.ts`:
  - `sanitizeName` (uppercase, leading digit, > 32, invalid chars), `nextName`, `freeName` (free, taken → suffix, suffix also taken → time suffix)
  - placement merge
  - preference: no config → auto; global only; per-agent overrides global; per-agent `auto` resets; per-agent guidance replaces global; `off` deletes `herdr_spawn` / `herdr_open`; missing `subagent` key ignored; `herdr` appends to `subagent`
  - `parseSpawnArgs`: no flags; all flags; unknown flag → error; `--name` without value; empty task; task with inner newlines and quotes kept verbatim
  - `titleFromTask`, `agentsText`
- `test/db.test.ts`: `depthOf` for a top-level session (0) and children at depth 1, 2 and 3.
- `test/spawn.test.ts`:
  - pane → `pane split <caller> --direction down` + `pane rename`; workspace args
  - live name already in `agent list` → first `agent start` already uses the suffixed name (no failed call)
  - `agent start` fails with a message containing the name → one retry with the suffixed name, row updated
  - `agent start` fails with `agent_not_ready` → no retry, rollback
  - DB name clash → retry
  - depth over limit → error before any `session.create`
  - `source: "command"` → `assert` not called, title from the task

### Success Criteria:

#### Automated Verification:
- [x] `bun test`
- [x] `bun run typecheck`
- [x] `bun run check-load` (dropped: script removed; plugin load verified by the live tools and /herdr-* commands)

#### Manual Verification:
- [x] `placement: "pane", direction: "down"` → split under the caller pane with label `#N …`. `placement: "workspace"` → new workspace `<owner> #N`.
- [x] `focus: true` moves focus. Changing options in `opencode.jsonc` changes the defaults and the tool description.
- [x] The child spawns a grandchild → `… (agent #1.1)` / `<slug>-1-1`. A third level errors with "max agent depth 2 reached".
- [x] `prefer: "herdr"` + `agents: {plan: {prefer: "subagent"}}` → `build`, asked "research X in parallel", uses `herdr_spawn`, and `plan` uses `subagent`. The service log shows the `context tools` keys include `herdr_spawn` and `subagent`.
- [x] A built-in `general` subagent spawns → the agent is listed in the main conversation.
- [x] `/herdr-` autocompletes both commands. `/herdr-spawn --pane --down fix the flaky test` → split below, exact task text, no model turn in the parent, note `[herdr] spawned #N …`. `/herdr-agents` → status note.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 4: `herdr_send` + `herdr_wait`

### Overview
The parent steers the agent and collects results. `wait` subscribes first, reads `session.get` once, then races the first execution event for the child against a 3 s Herdr `blocked` poll and the timeout.

### Changes Required:

- [x] 4.1 Lib

**File**: `src/lib.ts`

```ts
export type WaitStatus = "idle" | "failed" | "interrupted" | "blocked" | "timeout"
export interface WaitOutput { status: WaitStatus; text?: string; error?: string; herdrStatus?: string }

export function lastAssistantText(messages: readonly any[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.type !== "assistant") continue
    const t = (m.content ?? []).filter((c: any) => c.type === "text").map((c: any) => c.text.trim()).filter(Boolean).join("\n")
    if (t) return t
  }
}
export const outcomeToStatus = (o?: string): WaitStatus => (o === "failed" ? "failed" : o === "interrupted" ? "interrupted" : "idle")
```

- [x] 4.2 Send

**File**: `src/send.ts`

```ts
export const SendInput = Schema.Struct({ agent: Schema.String, text: Schema.String, delivery: Schema.optional(Schema.Literals(["queue", "steer"])) })
export const owned = (d: Deps, caller: string, ref: string) => Effect.gen(function* () {
  const root = yield* rootOf(d.session, caller)
  const row = db.resolveRef(d.db, [caller, root], ref)
  if (!row) return yield* new Tool.Error({ message: `not your agent: ${ref}` })
  return row
})
export const send = (d: Deps, caller: string, i: typeof SendInput.Type) => owned(d, caller, i.agent).pipe(
  Effect.flatMap((row) => d.session.prompt({ sessionID: row.child_id as any, text: i.text, delivery: i.delivery ?? "queue" })
    .pipe(Effect.as({ sessionID: row.child_id, delivered: i.delivery ?? "queue" }))),
  Effect.mapError(toolErr))
```

`owned` moves to `src/session.ts` in this phase and is reused by close, open and report.

- [x] 4.3 Wait

**File**: `src/wait.ts`

```ts
export const WaitInput = Schema.Struct({ agent: Schema.String, timeoutMs: Schema.optional(Schema.Number) })

export const wait = (d: Deps, caller: string, i: typeof WaitInput.Type) => Effect.scoped(Effect.gen(function* () {
  const row = yield* owned(d, caller, i.agent)
  const child = row.child_id
  const events = d.events!.subscribe({ types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"] })
    .pipe(Stream.filter((e: any) => e.data.sessionID === child))
  const first = yield* Stream.runHead(events).pipe(Effect.forkScoped)          // subscribe before the read
  const info = yield* d.session.get({ sessionID: child as any })
  const t = { busy: info.time.busy && DateTime.toEpochMillis(info.time.busy), idle: info.time.idle && DateTime.toEpochMillis(info.time.idle) }
  const settled: WaitOutput = !isRunning(t) ? { status: outcomeToStatus(info.outcome) } : yield* Effect.raceAll([
    Fiber.join(first).pipe(Effect.map((o) => (Option.isSome(o) ? eventToOutput(o.value) : { status: "idle" as const }))),
    blockedPoll(d, child),
    Effect.sleep(i.timeoutMs ?? d.opts.waitTimeoutMs).pipe(Effect.as({ status: "timeout" as const })),
  ])
  if (settled.status === "timeout") return settled
  const text = lastAssistantText(yield* d.session.context({ sessionID: child as any }).pipe(Effect.orElseSucceed(() => [])))
  return { ...settled, text }
})).pipe(Effect.mapError(toolErr))

const blockedPoll = (d: Deps, child: string) => d.herdr.agentList().pipe(
  Effect.map((l) => l.find((a) => a.agent_session?.value === child)?.agent_status),
  Effect.orElseSucceed(() => undefined),
  Effect.repeat({ until: (s) => s === "blocked", schedule: Schedule.spaced("3 seconds") }),
  Effect.as({ status: "blocked" as const, herdrStatus: "blocked" }))

const eventToOutput = (e: any): WaitOutput =>
  e.type === "session.execution.failed" ? { status: "failed", error: e.data.error?.message ?? JSON.stringify(e.data.error) }
  : e.type === "session.execution.interrupted" ? { status: "interrupted", error: e.data.reason } : { status: "idle" }
```

`Stream.runHead` returns `Option<A>`. `Effect.raceAll`, `Schedule.spaced` and `Effect.repeat({until, schedule})` exist in effect 4.1.0 with these shapes.

- [x] 4.4 Register

**File**: `src/index.ts`
**Changes**: add `send` and `wait` tools.
- `send`: "Send a prompt to one of your Herdr agents (#N, name or session ID). delivery: queue (default) or steer."
- `wait`: "Wait until one of your Herdr agents finishes its current work and return its last answer. Returns status idle | failed | interrupted | blocked (needs the user in its pane) | timeout."

- [x] 4.5 Tests

- `test/lib.test.ts`:
  - `isRunning`: busy only → true; idle < busy → true; idle ≥ busy → false; none → false
  - `lastAssistantText`: multiple text parts joined; skips tool-only assistant messages; no assistant → undefined
- `test/wait.test.ts`, with a stub `events.subscribe` returning `Stream.fromIterable([...])` or `Stream.never`:
  - already idle (no events needed), returns text
  - succeeded event → idle + text
  - failed → error; interrupted → reason
  - Herdr `blocked` on the first poll → blocked
  - `timeoutMs: 50` with `Stream.never` → timeout (a normal result, not a failure)
  - not your agent → `Tool.Error`
  - the root's built-in subagent as caller → allowed
- `test/send.test.ts`: queue default, steer passed through, not your agent.

### Success Criteria:

#### Automated Verification:
- [x] `bun test`
- [x] `bun run typecheck`

#### Manual Verification:
- [x] Spawn with a task → `herdr_wait` returns the child's final answer. A `herdr_send` follow-up shows in the child pane, and `herdr_wait` returns the new answer.
- [x] Child asks for a permission (e.g. a `shell` `ask` rule) → `wait` returns `blocked` within ~3 s.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 5: `herdr_close` + `herdr_open` + their notices

### Overview
Close only the agent's pane (with optional `delete`). Open recovers an agent whose pane is gone. A parent that didn't make the change gets a notice that doesn't wake it.

### Changes Required:

- [x] 5.1 DB

**File**: `src/db.ts`

```ts
export const markClosed = (db: Database, id: string, at = Date.now()) => db.query("UPDATE agent SET closed_at = ? WHERE child_id = ?").run(at, id)
export const reopen = (db: Database, id: string, l: { workspaceID: string; tabID: string; paneID: string }, kind: Placement, name: string) =>
  db.query("UPDATE agent SET closed_at = NULL, workspace_id = ?, tab_id = ?, pane_id = ?, kind = ?, name = ? WHERE child_id = ?")
    .run(l.workspaceID, l.tabID, l.paneID, kind, name, id)
```

- [x] 5.2 Notice text

**File**: `src/lib.ts`

```ts
export function noticeText(ev: "closed" | "deleted-close" | "reopened" | "child-deleted" | "parent-deleted" | "linked-child" | "linked-parent" | "unlinked", r: Pick<AgentRow, "path" | "child_id" | "parent_id" | "name">, extra = "") {
  switch (ev) {
    case "closed": return `[herdr] agent #${r.path} closed (session kept)`
    case "deleted-close": return `[herdr] agent #${r.path} closed (deleted)`
    case "reopened": return `[herdr] agent #${r.path} reopened in ${extra}`
    case "child-deleted": return `[herdr] agent #${r.path} (${r.child_id}) was deleted`
    case "parent-deleted": return `[herdr] Your parent conversation ${r.parent_id} was deleted. herdr_report is no longer available.`
    case "linked-child": return `[herdr] You are now Herdr agent #${r.path} of ${r.parent_id}. Report results with herdr_report.`
    case "linked-parent": return `[herdr] ${r.child_id} is now your Herdr agent #${r.path}.`
    case "unlinked": return `[herdr] link #${r.path} (${r.child_id} → ${r.parent_id}) removed`
  }
}
```

- [x] 5.3 Close

**File**: `src/close.ts`

```ts
export const CloseInput = Schema.Struct({ agent: Schema.String, delete: Schema.optional(Schema.Boolean) })
export const close = (d: Deps, tc: Tool.Context, i: typeof CloseInput.Type) => Effect.gen(function* () {
  const row = yield* owned(d, tc.sessionID, i.agent)
  yield* d.permission.assert({ sessionID: tc.sessionID, agent: tc.agent, action: "herdr_close", resources: [row.child_id],
    source: { type: "tool", messageID: tc.messageID, id: tc.id } })
  const list = yield* d.herdr.agentList()
  const stored = row.pane_id ? yield* d.herdr.paneGet(row.pane_id).pipe(Effect.orElseSucceed(() => undefined)) : undefined
  const loc = locate(row.child_id, list, stored)
  if (loc !== "gone") yield* d.herdr.paneClose(loc.paneID).pipe(Effect.mapError((e) =>
    new Tool.Error({ message: e.code === "confirmation_required" ? `Herdr asks for confirmation: ${e.message}` : e.message })))
  if (i.delete) { yield* d.session.remove({ sessionID: row.child_id as any }); db.remove(d.db, row.child_id) }
  else db.markClosed(d.db, row.child_id)
  yield* notify(d, row.parent_id, noticeText(i.delete ? "deleted-close" : "closed", row), tc.sessionID)
  return { closedPane: loc === "gone" ? null : loc.paneID, deleted: !!i.delete }
}).pipe(Effect.mapError(toolErr))
```

The linked-agent refusal (`kind === null`) is added in phase 6, when linking exists. Add the guard here already so the module is complete:

```ts
if (row.kind === null) return yield* new Tool.Error({ message: "linked agent: close its pane in Herdr or /herdr-unlink" })
```

- [x] 5.4 Open

**File**: `src/open.ts`

```ts
export const OpenInput = Schema.Struct({ agent: Schema.String, placement: Schema.optional(Schema.Literals(["tab", "pane", "workspace"])), focus: Schema.optional(Schema.Boolean) })
export const open = (d: Deps, tc: Tool.Context, i: typeof OpenInput.Type) => Effect.gen(function* () {
  const row = yield* owned(d, tc.sessionID, i.agent)
  yield* d.permission.assert({ sessionID: tc.sessionID, agent: tc.agent, action: "herdr_open", resources: [row.child_id],
    source: { type: "tool", messageID: tc.messageID, id: tc.id } })
  const list = yield* d.herdr.agentList()
  const live = locate(row.child_id, list)
  if (live !== "gone") return { reopened: false, location: live }
  const root = yield* rootOf(d.session, tc.sessionID)
  const caller = pickCallerPane(list, root)
  const placement = caller ? (i.placement ?? row.kind ?? d.opts.placement) : "workspace"
  if (!caller && d.opts.fallback === "error") return yield* new Tool.Error({ message: "your conversation is not in a Herdr pane (fallback: error)" })
  const info = yield* d.session.get({ sessionID: row.child_id as any })
  const top = yield* rootOfOwnerTop(d, row.parent_id)
  const layout = yield* createLayout(d, { placement, direction: d.opts.direction, focus: i.focus ?? d.opts.focus, cwd: info.location.directory },
    caller, { tab: label(row.path, row.title ?? row.task ?? undefined), workspace: workspaceLabel(top.title, top.id, row.path) })
  const name = yield* startAgent(d, row.name, row.parent_id, layout.paneID, row.child_id, d.opts.startTimeoutMs)
    .pipe(Effect.onError(() => d.herdr.paneClose(layout.paneID).pipe(Effect.ignore)))
  db.reopen(d.db, row.child_id, layout, placement, name)
  yield* notify(d, row.parent_id, noticeText("reopened", row, layout.tabID), tc.sessionID)
  return { reopened: true, location: layout }
}).pipe(Effect.mapError(toolErr))
```

- [x] 5.5 Register

**File**: `src/index.ts`
**Changes**: add `close` and `open` tools.
- `close`: "Close one of your Herdr agents' pane (only its pane; the tab/workspace goes away by itself if empty). The session is kept unless delete: true."
- `open`: "Reopen one of your Herdr agents whose pane is gone, in a new tab (or placement)."

- [x] 5.6 Tests

- `test/close.test.ts`:
  - live pane → `pane close <pane>` + `closed_at` set
  - pane gone → no `pane close` call
  - `delete` → `session.remove` + row gone
  - `confirmation_required` → error with Herdr's message
  - not your agent
  - linked row → refused
  - notices: caller = parent → no `synthetic`; caller = the root's subagent → `synthetic` to the parent with `resume: false`; a failing `synthetic` doesn't fail the tool
- `test/open.test.ts`:
  - live → `reopened: false` and no create
  - gone → new tab with label `#1 …`, `agent start <same name>`, `closed_at` cleared
  - placement override
  - `agent start` fails → pane closed, row unchanged

### Success Criteria:

#### Automated Verification:
- [x] `bun test`
- [x] `bun run typecheck`

#### Manual Verification:
- [x] Untouched tab: close → tab gone. The user splits the agent's tab first: close → only the agent pane goes and the user pane stays.
- [x] Ask the parent to have a `general` subagent close agent #1 → the parent's next turn shows `[herdr] agent #1 closed`, and its link block shows `(closed)`.
- [x] After close, `herdr_open` → new tab `#1 <title>` running the same session. `delete: true` → the session is gone from the session list.
- [x] After `herdr server stop` + `herdr`: the tab label is kept, the Herdr name is gone, and `herdr_close` still finds the pane by session.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 6: `herdr_report`, deletion cleanup + notices + sweep, `/herdr-link` / `/herdr-unlink` / `/herdr-agents-prune`

### Overview
Adds:
- the child → parent channel
- `session.deleted` handling with notices
- a background startup sweep
- user-managed links (link, unlink) and on-demand prune

### Changes Required:

- [x] 6.1 DB

**File**: `src/db.ts`

```ts
export const childrenOf = (db: Database, p: string) => db.query<{ child_id: string }, [string]>("SELECT child_id FROM agent WHERE parent_id = ?").all(p).map((r) => r.child_id)
export const removeByParent = (db: Database, p: string) => db.query("DELETE FROM agent WHERE parent_id = ?").run(p)
export const distinctIDs = (db: Database) => ({
  parents: db.query<{ id: string }, []>("SELECT DISTINCT parent_id id FROM agent").all().map((r) => r.id),
  children: db.query<{ id: string }, []>("SELECT child_id id FROM agent").all().map((r) => r.id),
})
export const isDescendant = (db: Database, id: string, of: string) =>
  !!db.query(`WITH RECURSIVE down(id) AS (SELECT ? UNION SELECT a.child_id FROM agent a JOIN down ON a.parent_id = down.id)
     SELECT 1 FROM down WHERE id = ? LIMIT 1`).get(of, id)
export const removeClosed = (db: Database, owner?: string) =>
  (owner ? db.query("DELETE FROM agent WHERE closed_at IS NOT NULL AND parent_id = ?").run(owner)
         : db.query("DELETE FROM agent WHERE closed_at IS NOT NULL").run()).changes
```

- [x] 6.2 Report

**File**: `src/report.ts`

```ts
export const ReportInput = Schema.Struct({ text: Schema.String, wake: Schema.optional(Schema.Boolean) })
export const report = (d: Deps, caller: string, i: typeof ReportInput.Type) => Effect.gen(function* () {
  const self = db.get(d.db, caller) ?? db.get(d.db, yield* rootOf(d.session, caller))
  if (!self) return yield* new Tool.Error({ message: "no parent: not spawned by herdr-agents or parent deleted" })
  yield* d.session.synthetic({ sessionID: self.parent_id as any, text: `[herdr agent #${self.path} ${self.name}] ${i.text}`,
    resume: i.wake ?? true, delivery: "queue" })
  return { parentID: self.parent_id, woke: i.wake ?? true }
}).pipe(Effect.mapError(toolErr))
```

- [x] 6.3 Lifecycle: deletion + sweep

**File**: `src/lifecycle.ts`

```ts
export const onDeleted = (d: Deps, id: string) => Effect.gen(function* () {
  const self = db.get(d.db, id)
  if (self) { yield* notify(d, self.parent_id, noticeText("child-deleted", self)); db.remove(d.db, id) }
  const kids = db.agentsOf(d.db, id)
  yield* Effect.forEach(kids, (k) => notify(d, k.child_id, noticeText("parent-deleted", k)), { discard: true })
  db.removeByParent(d.db, id)
  return { child: self ? 1 : 0, parent: kids.length }
})

const exists = (d: Deps, id: string) => d.session.get({ sessionID: id as any }).pipe(
  Effect.as(true),
  Effect.catchIf(isSessionNotFound, () => Effect.succeed(false)),
  Effect.catch((e) => d.log("sweep: session.get failed, keeping rows", { id, error: String(e) }).pipe(Effect.as(true))),
)

export const sweep = (d: Deps, o: { closed?: boolean; owner?: string } = {}) => Effect.gen(function* () {
  const { parents, children } = db.distinctIDs(d.db)
  let removedChild = 0, removedParent = 0
  for (const id of new Set([...children, ...parents])) {
    if (yield* exists(d, id)) continue
    const r = yield* onDeleted(d, id); removedChild += r.child; removedParent += r.parent
  }
  const removedClosed = o.closed ? db.removeClosed(d.db, o.owner) : 0
  return { removedChild, removedParent, removedClosed }
})

export const startLifecycle = (ctx: Ctx, d: Deps) => Effect.gen(function* () {
  yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
    Stream.runForEach((e: any) => onDeleted(d, e.data.sessionID).pipe(Effect.catch((err) => d.log("onDeleted failed", { err: String(err) })))),
    Effect.forkScoped)
  yield* sweep(d).pipe(Effect.catch((err) => d.log("startup sweep failed", { err: String(err) })), Effect.forkScoped)
})
```

`exists` returns `false` only for opencode's `SessionNotFoundError`. Any other failure (service restarting, network or HTTP error, schema decode error) logs and keeps the rows, so a transient error never deletes valid links.

The check is in `src/lib.ts` since phase 1, following opencode-summary's `isMessageNotFound` (`opencode-summary/src/lib.ts:109-113`):

```ts
export function isSessionNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false
  const { _tag, name } = error as { _tag?: unknown; name?: unknown }
  return _tag === "SessionNotFoundError" || name === "SessionNotFoundError"
}
```

Facts (`@opencode/client/dist/effect/client.d.ts:448`, `@opencode/protocol/dist/errors.d.ts:110-115`):
- `session.get` fails with `ClientError | HttpClientError | InvalidRequestError | SchemaError | SessionNotFoundError | UnauthorizedError`.
- `SessionNotFoundError` is a tagged class: `_tag: "SessionNotFoundError"`, with `sessionID` and `message`.
- The plugin's `SessionDomain` types the error as `unknown`, so the check is by `_tag` at runtime, not by type.

`statusOf` (phase 1, `src/session.ts`) uses the same check: it reports `missing` only for not-found, and `unknown` for any other error.

- [x] 6.4 Link / unlink

**File**: `src/link.ts`

```ts
export const resolveSession = (d: Deps, owner: string, ref: string) => Effect.gen(function* () {
  if (ref.startsWith("ses_")) return ref
  if (/^w[^:]+:p\d+$/.test(ref)) {
    const pane = yield* d.herdr.paneGet(ref)
    if (pane.agent_session?.kind === "id") return pane.agent_session.value
    return yield* new Tool.Error({ message: `pane ${ref} has no opencode session` })
  }
  const row = db.resolveRef(d.db, [owner], ref)
  if (row) return row.child_id
  return yield* new Tool.Error({ message: `unknown ref ${ref}` })
})

export const link = (d: Deps, sessionID: string, ref: string, o: { as: "child" | "parent"; rename: boolean }) => Effect.gen(function* () {
  const me = db.get(d.db, sessionID) ? sessionID : yield* rootOf(d.session, sessionID)
  const other = yield* resolveSession(d, me, ref)
  const [parent, child] = o.as === "child" ? [me, other] : [other, me]
  if (parent === child) return yield* new Tool.Error({ message: "cannot link a session to itself" })
  const info = yield* d.session.get({ sessionID: child as any })
  if (info.parentID) return yield* new Tool.Error({ message: `${child} is a built-in subagent session; only top-level sessions can be linked` })
  if (db.get(d.db, child)) return yield* new Tool.Error({ message: `${child} already has a parent; /herdr-unlink it first` })
  if (db.isDescendant(d.db, parent, child)) return yield* new Tool.Error({ message: "link would create a cycle" })
  if (db.depthOf(d.db, parent) + 1 > d.opts.maxDepth) return yield* new Tool.Error({ message: `max agent depth ${d.opts.maxDepth} reached` })
  const { n, path } = db.nextSeq(d.db, parent)
  const top = yield* rootOfOwnerTop(d, parent)
  const row: AgentRow = { child_id: child, parent_id: parent, n, path, name: herdrName(ownerSlug(top.title, top.id), path),
    title: info.title ?? null, origin: "linked", kind: null, workspace_id: null, tab_id: null, pane_id: null, task: null,
    created_at: Date.now(), closed_at: null }
  db.insert(d.db, row)
  const list = yield* d.herdr.agentList().pipe(Effect.orElseSucceed(() => [] as AgentInfo[]))
  const pane = pickCallerPane(list, child)
  if (pane && !pane.name) {
    const name = freeName(row.name, parent, list)
    yield* d.herdr.agentRename(pane.pane_id, name).pipe(
      Effect.tap(() => Effect.sync(() => { if (name !== row.name) d.db.query("UPDATE agent SET name = ? WHERE child_id = ?").run(name, child) })),
      Effect.ignore)
  }
  if (o.rename) {
    yield* d.session.update({ sessionID: child as any, title: childTitle(top.title, top.id, path, info.title) }).pipe(Effect.ignore)
    if (pane) yield* d.herdr.paneRename(pane.pane_id, label(path, info.title)).pipe(Effect.ignore)
  }
  yield* notify(d, child, noticeText("linked-child", row))
  yield* notify(d, parent, noticeText("linked-parent", row))
  return row
})

export const unlink = (d: Deps, sessionID: string, ref: string) => Effect.gen(function* () {
  const me = db.get(d.db, sessionID) ? sessionID : yield* rootOf(d.session, sessionID)
  const row = db.resolveRef(d.db, [me], ref) ?? (ref.startsWith("ses_") ? db.get(d.db, ref) : undefined)
  if (!row || (row.parent_id !== me && row.child_id !== me)) return yield* new Tool.Error({ message: `no link ${ref} for this session` })
  db.remove(d.db, row.child_id)
  yield* notify(d, row.child_id, noticeText("unlinked", row)); yield* notify(d, row.parent_id, noticeText("unlinked", row))
  return row
})
```

Herdr name for linked agents (decided): if the child is open in a Herdr pane that has no agent name yet, `link` gives it the agent's `<slug>-N` name with `herdr agent rename <pane> <name>`. It uses `freeName`, so a clash picks the suffixed name, which is stored in the row. This is best effort: if no pane shows the child, or Herdr hasn't detected the agent yet, the name stays DB-only. A pane that already has a name (e.g. one the user chose) is left alone. This is independent of `--rename`, which still controls only the session title and pane label.

`unlink` also allows a child to unlink itself from its parent with `/herdr-unlink <parentID>`. In that case `ref` is the parent's ID, so add a check: if `db.get(d.db, me)?.parent_id === ref`, use the caller's own row.

- [x] 6.5 Commands

**File**: `src/lib.ts`

```ts
export function parseLinkArgs(text: string): { ref: string; as: "child" | "parent"; rename: boolean } | { error: string }
export function parsePruneArgs(text: string): { closed: boolean } | { error: string }
```

They accept `--as child|parent`, `--rename` and `--closed` in any order, plus exactly one positional `ref` for link.

**File**: `src/commands.ts`
**Changes**: add `herdr-link`, `herdr-unlink` and `herdr-agents-prune`. Each parses its arguments, calls `link` / `unlink` / `sweep(d, {closed, owner: me})`, and replies with `notify` to the invoking session, e.g. `[herdr] pruned: 1 deleted child, 0 deleted parents, 2 closed`. Errors are shown as notes.

- [x] 6.6 Register

**File**: `src/index.ts`
**Changes**:
- Add the `report` tool: "Send a result or message to the conversation that spawned or linked you. wake (default true) starts its next turn."
- `yield* startLifecycle(ctx, deps)`.

- [x] 6.7 Tests

- `test/lib.test.ts`: report and notice texts, `parseLinkArgs` (default `child`, `--as parent`, `--rename`, missing ref, two refs), `parsePruneArgs`.
- `test/report.test.ts`:
  - with parent: `wake` default true → `resume: true`; `wake: false` → `resume: false`
  - no row → "no parent"
  - a linked child can report
- `test/lifecycle.test.ts`:
  - child deleted → parent notified + row gone
  - parent deleted → a `synthetic` per child, rows gone, the children's `linksOf` empty; one `synthetic` failing → still deleted
  - sweep with a stubbed `session.get`: a missing child and a missing parent (`SessionNotFoundError`) are removed; `closed: true` removes closed rows; counts are right; no Herdr calls (`fakeRunner.calls` empty)
  - sweep where `session.get` fails with another error (e.g. `{_tag: "HttpClientError"}`) → rows kept, warning logged
- `test/link.test.ts`:
  - `--as child` / `--as parent`
  - ref by `ses_`, pane ID (via `pane get`) and `#N`
  - rejected: has `parentID`, already linked, self, cycle, depth
  - `--rename` on (`session.update` + `pane rename`) and off (neither)
  - linked child open in an unnamed pane → `agent rename <pane> <slug>-N`; a pane that already has a name → no rename; taken name → suffixed name stored; no pane → no Herdr rename, link still created
  - unlink by the parent and by the child
  - both sides notified

### Success Criteria:

#### Automated Verification:
- [x] `bun test`
- [x] `bun run typecheck`

#### Manual Verification:
- [x] A child calls `herdr_report` → the idle parent wakes and handles it. With `wake: false` → the parent sees it on its next turn.
- [x] Delete the parent → the child gets the note, its link block is gone, and `herdr_report` errors "no parent".
- [x] Delete a child session → the parent's next turn shows `[herdr] agent #1 (ses_…) was deleted`.
- [x] Open `opencode` in a plain Herdr tab and run `/herdr-link w2:p3 --as parent` from it → its link block and `herdr_agents` show the new parent, the parent gets a note, and `herdr agent list` now shows the pane named `<slug>-N`. `herdr_close` on it is refused.
- [x] `/herdr-unlink #N` → both link blocks drop it, and the pane keeps running.
- [x] Stop the service, delete a linked session with the opencode CLI, restart → the startup sweep removes it. Alternatively `/herdr-agents-prune` reports the counts.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 7: `/herdr-agents-purge`, docs, release wiring

### Overview
Uninstall path, repo conventions copied from opencode-summary, CI, and the ai-tools cross-link.

### Changes Required:

- [x] 7.1 Purge

**File**: `src/purge.ts`

```ts
export const state = { purged: false }
export const purge = (d: Deps, dbPath: string, sessionID: string) => Effect.gen(function* () {
  const n = d.db.query<{ c: number }, []>("SELECT count(*) c FROM agent").get()!.c
  close(dbPath)
  yield* Effect.tryPromise(() => rm(dirname(dbPath), { recursive: true, force: true }))
  state.purged = true
  yield* notify(d, sessionID, `[herdr] Purged ${n} agent records. Now run: opencode plugin remove opencode-herdr-agents`)
})
```

The DB lives in its own directory, `opencode-herdr-agents/`. With a custom `dbPath`, remove only the file and its `-wal` / `-shm` siblings, not the whole directory. Implement this as `dbPath === defaultDbPath() ? rm dir : rm [file, file-wal, file-shm]`.

**File**: `src/index.ts`:
- Wrap every executor and command in `guard`, which fails with "herdr-agents data was purged; reload or reinstall the plugin" when `state.purged` is set.
- The context hook returns early when purged.
- Register the `herdr-agents-purge` command.

- [x] 7.2 README

**File**: `README.md`: install (local path; npm once published), options table with defaults, tools, commands with flags, naming scheme, `prefer` / `guidance` (global and `agents.<id>`) examples, and the permissions section (allowed by default, plus the `ask` / `deny` examples from design "When to prefer…"). Also Herdr restart behaviour (labels kept, names not), link awareness, and uninstall (`/herdr-agents-purge` → `opencode plugin remove opencode-herdr-agents`; fallback `rm -r ~/.local/share/opencode-herdr-agents`).

- [x] 7.3 Repo conventions (local-only repo)

The repo stays local for now (decided): no GitHub remote, no CI, no npm publishing.

**Files**: `commitlint.config.js`, `.husky/commit-msg`. Copy them from `../opencode-summary`. Add dev deps `@commitlint/cli`, `@commitlint/config-conventional`, `husky`, and script `"prepare": "husky"`. Commit hooks then enforce conventional commits locally.

**File**: `package.json`: add `"private": true`, so an accidental `npm publish` fails. No `repository` / `bugs` / `homepage` fields.

Deferred until the repo is published: `release-please-config.json`, `.release-please-manifest.json`, `.github/workflows/{ci,release-please}.yml`, and the ai-tools README cross-link (7.4). For reference, the CI workflow to add then:

```yaml
name: CI
on: { push: { branches: [main] }, pull_request: {} }
permissions: { contents: read }
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2
        with: { bun-version: 1.3.11 }
      - run: bun install
      - run: bun test
      - run: bun run typecheck
  commitlint:
    if: github.event_name == 'pull_request'
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: oven-sh/setup-bun@v2
        with: { bun-version: 1.3.11 }
      - run: bun install
      - run: bunx commitlint --from ${{ github.event.pull_request.base.sha }} --to ${{ github.event.pull_request.head.sha }}
```

- [ ] 7.4 ai-tools cross-link (deferred: do it when the repo is published)

The repo is local-only, so this step is skipped for now. A link to a non-existent GitHub repo would be dead.

**File**: `ai-tools/README.md`
**Changes when published**: in "Related projects" (next to the opencode-summary entry, `README.md:46-48`):

```diff
 - [opencode-summary](https://github.com/frostehhh/opencode-summary): …
+- [opencode-herdr-agents](https://github.com/frostehhh/opencode-herdr-agents): opencode server plugin to spawn and coordinate opencode agents in Herdr tabs, panes and workspaces.
```

- [x] 7.5 Tests

**File**: `test/purge.test.ts`:
- Temp-dir DB via `connect(tmp/agents.db)` with 2 rows → `purge` → the directory is gone, the note says "Purged 2", and `state.purged` is true.
- A guarded executor afterwards fails with the purged message.
- Custom `dbPath` → only the file, `-wal` and `-shm` are removed.

### Success Criteria:

#### Automated Verification:
- [x] `bun test`
- [x] `bun run typecheck`
- [x] `bun run check-load` (dropped: script removed; plugin load verified by the live tools and /herdr-* commands)
- [x] `echo "feat: x" | bunx commitlint` passes and `echo "bad" | bunx commitlint` fails

#### Manual Verification:
- [x] `/herdr-agents-purge` → the note shows the count, `~/.local/share/opencode-herdr-agents` is gone, and later `herdr_*` calls error until the plugin is reloaded.
- [x] README reviewed: every option, tool and command is documented.

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Testing Strategy

### Unit Tests:
- `lib.ts`: options, envelope, caller pick, locate, link block, naming, preference, arg parsers, notice and report text, wait helpers.
- `db.ts` on `:memory:`: schema, sequence, refs, links, depth, descendants, prune.

### Flow Tests (fakes, no Herdr, no opencode):
- `herdr.ts` against shell stubs.
- `agents`, `spawn`, `send`, `wait`, `close`, `open`, `report`, `link`, `lifecycle`, `purge`, each with `test/fakes.ts`.

### Manual Testing Steps:
- The per-phase lists above. They need a live Herdr 0.9.5 and the opencode service with the dev plugin entry.

## Performance Considerations

- Context hook: two indexed SQLite reads per model step, no I/O beyond that. The block text is stable, so the prompt cache isn't broken.
- `herdr_agents`: 1 `agent list`, plus 1 `pane get` per agent missing from the list, plus 1 `session.get` per link.
- `wait`: one event subscription per call, and a Herdr poll every 3 s.

## Migration Notes

- Schema v1 has every column, including the ones phase 6 uses, so there are no migrations.
- Dev rows from `dev:link` should be cleared with `/herdr-agents-prune --closed`, or `/herdr-agents-purge` after phase 7.

## References

- `openspec/changes/opencode-herdr-agent-plugin/task.md`, `research.md`, `design.md`, `structureOutline.md`
- `../opencode-summary/` (package, CI, release-please, test style)
- `@opencode/plugin` 2.2.6 `dist/effect/*.d.ts`, `@opencode/client/dist/effect/api/api.d.ts`, `@opencode/schema/dist/{tool,session,session-event}.d.ts`
- https://opencode.ai/v2/docs/build/plugins/effect, https://opencode.ai/v2/docs/permissions, https://opencode.ai/v2/docs/commands

## Resolved Questions

| Question | Answer |
|---|---|
| Herdr name clash | Pre-check live names from `agent list` (`freeName`), plus one generic retry when an `agent start` error mentions the name (3.2). No guessed error code. |
| `herdr api schema --json` shape | Raw JSON Schema document with top-level `protocol`, no `{id, result}` envelope. The runner gets a `raw` option (1.3). |
| `herdr pane rename` argv | `pane rename <PANE_ID> <LABEL…>`. Also `agent rename <TARGET> <NAME>`, used to name linked agents (3.1, 6.4). |
| Session not found | `SessionNotFoundError` (`_tag`), checked with `isSessionNotFound`. Other errors keep rows (6.3). |
| Effect 4.1 names | Aligned with the installed `effect` 4.1.0: `Effect.catch` (not `catchAll`), `Effect.ignore`, `Effect.catchIf`, `Effect.orElseSucceed`, `Effect.tryPromise({try: (signal) => …, catch})`, `Effect.raceAll`, `Effect.onExit`, `Effect.void`, `Stream.runHead` (→ `Option`), `Schema.decodeUnknownOption`, `Schema.Literals`, `Schema.Record`. The `Effect.cached` misuse is replaced with a flag. |
| GitHub repo | Local-only. `"private": true`, no CI or release, ai-tools cross-link deferred (7.3, 7.4). |

## Unresolved Questions

- None.
