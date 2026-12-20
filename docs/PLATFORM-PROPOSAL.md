# Agent Boards: base platform proposal

> Historical record. [AGENTS.md](../AGENTS.md) and current Beads issues supersede this document. Build for V2 only. Disregard the rollout sequence, compatibility requirements and agent instructions below.


Scope: a ground-up design for the base platform (engine, protocol, storage, auth, daemon, agent API), the contract every client implements, the repo layout, and a phased roadmap sized for tracker issues. Sections 1–6 cover the base. Section 7 is the clients and surfaces roadmap. Section 8 lists risks and open decisions.

Evidence is cited as `file:line`. Paths are relative to these checkouts, inspected read-only on 2026-12-19:

| Short name | Path | Head when inspected |
|---|---|---|
| `engine` | `~/Codes/Personal/excalidraw-engine` | `d5ace9e` (branch `abhirup/mobile-boards`) |
| `herdr` | `~/Codes/Personal/herdr-agent-diagram` | `dc95758` plus uncommitted work (branch `abhirup/agent-boards`) |
| `mac` | `~/Codes/Personal/ExcalidrawZ` | `a607301` plus uncommitted work (branch `abhirup/agent-boards`) |

Names used below are placeholders the owner can change (open decision D1): the platform is **Agent Boards**, the daemon is `boardd`, the CLI is `board`.

---

## 1. Verdict on the current state

**Summary.** The two weeks produced a working demo and good domain code, on top of a transport and storage layer that cannot be made correct by patching. The element rules, Mermaid blocks, renderer, CLI command set, comments UI and phone shell are worth keeping. The wire protocol, the store, persistence, process startup and the sharing gateway should be rewritten around one canonical model. Several POC shortcuts should be dropped outright.

The earlier proposal (`excalidraw-board-engine-proposal.md`, Revision 2) already named most of the right fixes on 6 December. The following two weeks added four clients instead of doing its phase R2. This proposal keeps R2's direction and makes it the gate for all client work.

### 1.1 What the audit got right, and what has changed since

| Audit claim | Status on 2026-12-19 |
|---|---|
| Sidecar doesn't reload saved boards on start | **Fixed.** Boards load lazily on first use (`engine/src/sidecar/boards.ts:158`) and saved boards are listed (`engine/src/sidecar/save.ts:125`). |
| z-order `index` not persisted verbatim | **Mostly fixed.** The raw `index` is carried through preparation (`engine/src/board/editor-scene.ts:46`) and repaired on copies (`engine/src/board/order.ts:22-33`). Still two models, so it can regress. |
| Server reroutes arrows the editor routed | **Patched with a heuristic.** A batch that touches route-like field names marks arrows as editor-routed (`engine/src/sidecar/writer.ts:117-123`, `:209`). The store still reroutes on any other path (`engine/src/board/store.ts:418-440`, `:634-646`). |
| Offline edits are lost (no outbox) | **Partly fixed, client-side only.** `client/sync.js` keeps a `localStorage` journal (`engine/client/sync.js:168-225`, `:1012`). It confirms edits by comparing board state because "the current protocol has no per-edit acknowledgment" (`engine/client/sync.js:275`). |
| Three engine versions at once | **Still true.** The CLI is a symlink into the working tree (`~/.local/bin/excalidraw`). Herdr pins `vendor/engine-d3faa342fe44.tgz` (`herdr/package.json`), which contains no `client/`. The Mac app carries bundles built on 12 December. All three report version `0.1.0`. |
| No process supervision | **Partly true.** Herdr installs a macOS LaunchAgent that re-runs `herdr-draw canvas start` every 60 s (`herdr/cli/lib/install.mjs:251-257`). There is nothing for Linux (`herdr/cli/lib/install.mjs:238-239`). |

### 1.2 Keep

| Piece | Why | Evidence |
|---|---|---|
| Element rules, shorthand expansion, arrange and layout | Correct, tested domain logic. Becomes the ingest step. | `engine/src/board/store.ts`, `arrange.ts`, `layout.ts`, `test/board.test.ts` |
| Mermaid diagram blocks with optimistic `expectedSource` | The only place that already has a real precondition and a 409. | `engine/src/board/http.ts:163-170`, `store.ts:512-558` |
| Headless renderer and screenshot | Agents need it. Move it to a worker. | `engine/src/board/render.ts`, `upstream/` |
| Agent CLI command surface | Agents and two skills already depend on it. | `engine/src/board/cli.ts` (594 lines) |
| Sync client ideas: journal, per-element deferral during a gesture, one status object | These are the hard-won editor lessons. Keep the logic, replace the guessing with acks. | `engine/client/sync.js:33-48`, `:258-273`, `:657-709` |
| Security posture of the gateway | Hashed tokens, token in the first socket message, auth timeout, Host and Origin checks, strict CSP. | `engine/src/sharing/store.ts:7,33-35`, `gateway.ts:84-89,96-101,107-112`, `src/sidecar/http.ts:8-31` |
| Atomic file write | Reuse for exports and backups. | `engine/src/sidecar/save.ts:177-186` |
| Comments UI and phone shell | Product value. Only their storage changes. | `engine/client/annotations/`, `engine/mobile/PhoneDock.tsx`, `phone-gestures.ts`, `text-focus.ts` |
| Herdr renderer and the `hc` stream link | Unique to Herdr and working. | `herdr/src/canvas-mod/`, `herdr/src/bridge/` |
| 162 tests | Keep as the regression net for the rewrite. | `engine/test/`, `engine/mobile/*.test.ts` |

### 1.3 Rewrite

| Area | Problem | Evidence |
|---|---|---|
| Store model | Two scene models live side by side: raw agent shorthand and a "prepared" copy. Every change reconverts the whole scene and diffs it by `JSON.stringify`. | `boards.ts:38,127-130`, `diff.ts:16-27`, `save.ts:171-175` |
| Revision | `rev` is an in-memory counter that starts at 0 on every restart and counts conversion broadcasts, not commits. It can't support resume. | `boards.ts:39,132` |
| Wire protocol | Ops carry no id and get no reply. A rejected op is only logged on the server, so the client waits forever with "waiting for board confirmation". | `canvas/protocol.ts:66-72`, `sidecar/main.ts:70`, `client/sync.js:793-805` |
| Atomicity | A batch is applied op by op. A failure in the middle leaves the first ops applied, with no undo step recorded. | `sidecar/writer.ts:45-50,124-129` |
| Deletes | Hard delete. No tombstone, no version bump, so upstream `reconcileElements` drops them. | `board/store.ts:445-449` |
| Versions | The server takes `max(old+1, client version)` and never manages `versionNonce`. A nonce is invented during preparation. | `board/store.ts:415`, `board/editor-scene.ts:47-50` |
| Persistence | The whole board is pretty-printed and rewritten 1 s after a change. A failed write is logged while clients still see "connected". | `sidecar/save.ts:51,181,191` |
| Undo | One undo stack per board, shared by every client. Web clients opt out with `history: "local"`. | `sidecar/writer.ts:34-35`, `boards.ts:254`, `client/sync.js:824` |
| Images | Bytes travel as base64 inside each element's `customData.agentFile`, in every scene and patch. | `board/media.ts:11`, `board/cli.ts:429-442` |
| Gateway | A second process and a second database. It opens one upstream socket per phone, re-parses every frame to strip `paints`, and forwards only `ops`. | `sharing/gateway.ts:119,131-146,157`, `sharing/store.ts:11-18` |
| Sharing model | Edit-only links, revoke-all per board, one hard-coded tailnet origin in source, hard-coded port 3077. | `sharing/store.ts:44`, `sharing/links.ts:2`, `sharing/share.ts:12`, `gateway.ts:22` |
| Comments | One JSON blob per board with compare-and-swap. No author field. The Mac app keeps its own copy in `localStorage`. | `sharing/store.ts:18,49-63`, `client/annotations/model.ts:1-2`, `client/annotations/comments.ts:94-130` |
| Process start | Three different code paths spawn a detached engine. Whichever runs first owns port 3077. | `engine/cli/excalidraw.ts:72-90`, `herdr/cli/lib/canvas.mjs:105-123`, `herdr/cli/lib/install.mjs:251-257` |
| Engine hosting | Herdr starts the engine inside its own process to add relay and pin hooks, so the engine's version is whatever Herdr vendored. | `herdr/src/sidecar/main.ts:50-52`, `engine/src/sidecar/main.ts:20-26` |
| Mac attach | The bridge compiles only in Debug builds. A board is opened through an empty "launch file" whose path encodes port and board. | `mac/.../ExcalidrawCore.swift` (`#if DEBUG && os(macOS)` blocks), `engine/cli/excalidraw.ts:37-57` |
| Portability | `canvas open` shells out to `/usr/bin/open` and a fixed app path. The installed wrapper pins a Homebrew Cellar path. | `engine/cli/excalidraw.ts:125-131`, `~/.local/bin/herdr-draw` |

### 1.4 Drop

| Drop | Replace with |
|---|---|
| Protocol v1 (after all clients migrate) | Protocol v2, section 2.2 |
| `herdrDraw.rawElements` inside `.excalidraw` files as the store | SQLite store; `.excalidraw` only as export |
| `file:vendor/engine-*.tgz` | Versioned release packages |
| Launch-file directory `~/.local/share/herdr-draw/links/` | `agentboards://` URL scheme and a board list from the daemon |
| The AI-removal diff in the Mac fork (206 files, +301 −42,442; 174 files are deletions only) | A build flag that hides AI entry points, section 4.4 |
| Editor bundle copied from `/Applications/ExcalidrawZ.app` build 122 (`mac/tooling/build-agent-boards.sh:10-16`) | A pinned, checksummed artifact fetched by the build |
| APK served by the gateway (`sharing/gateway.ts:39-50`) | Release asset |
| Upstream identities kept for the old skill: `EXPRESS_SERVER_URL`, service name `mcp-excalidraw-canvas` (`board/http.ts:29,68`) | One deprecation release, then removal |
| Frame relay inside the engine for `machine/board` ids (`sidecar/boards.ts:17-22,198-206`) | Daemon-to-daemon remotes, section 7.7 |
| Two element-type allowlists (`board/store.ts:83-97`, `client/sync.js:8-18`) | One list in the protocol package |
| T3 embed as its own codebase | An `embed` build target of the web viewer |
| Herdr-only editor model living in the engine (`engine/src/canvas/editor.ts`, `edit.ts`; imported only by `herdr/src/canvas-mod/main.ts:30`) | Move to the Herdr repo |

---

## 2. The base platform

### 2.1 Shape

One daemon per host owns every board. Everything else is a client.

```mermaid
flowchart LR
  subgraph Clients
    CLI["board CLI / MCP"]
    WEB["Web viewer / PWA"]
    AND["Android app"]
    MAC["Mac app"]
    HERDR["Herdr mod"]
    T3["T3 embed"]
  end
  subgraph Daemon["boardd (one per host)"]
    L1["Local listener<br/>unix socket + 127.0.0.1"]
    L2["Shared listener<br/>behind TLS proxy"]
    AUTH["Auth and roles"]
    CORE["Core: ingest, merge, derive"]
    STORE[("SQLite + blobs")]
    REND["Render worker"]
  end
  CLI --> L1
  MAC --> L1
  HERDR --> L1
  WEB --> L2
  AND --> L2
  T3 --> L2
  L1 --> AUTH
  L2 --> AUTH
  AUTH --> CORE
  CORE --> STORE
  CORE --> REND
```

Rules that hold everywhere:

1. Only the core changes a board. Only the daemon writes the store.
2. A change is a **transaction**: all of it commits or none does. Each commit gets the next board revision.
3. A client knows an edit is saved only when it receives the acknowledgment for its transaction id.
4. Editors send what the user did. The engine never rewrites geometry an editor sent.
5. Agent shorthand becomes complete Excalidraw elements once, when it enters the store.

### 2.2 Canonical data model and versioning

**Board**

| Field | Meaning |
|---|---|
| `id` | Path-safe name, same rule as today (`canvas/protocol.ts:19`). |
| `epoch` | Random id of this board history. Changes when the board is restored from a backup or reset, so clients can tell their revision numbers no longer apply. |
| `rev` | Integer, persisted, +1 per committed transaction. Never reused within an epoch. |
| `title`, `createdAt`, `updatedAt`, `archived` | Listing metadata. |

**Element.** A complete upstream Excalidraw element (pinned to `@excalidraw/element` 0.18.0-4ce8305), stored as received.

- Preserved exactly: `id`, `version`, `versionNonce`, `index` (fractional order key), `isDeleted`, bindings, and any field or type the engine doesn't know.
- Server metadata is kept beside the element, not inside it: `changedRev` (the revision that last changed it) and `changedBy` (actor).
- **Clock.** `version` goes up by at least 1 on every change, including deletes and engine-derived changes. `versionNonce` changes whenever `version` does. This is the rule upstream collaboration relies on.
- **Delete** sets `isDeleted: true` and bumps the clock. Tombstones stay until the garbage-collection horizon (default 30 days) so a returning client can learn about them.
- **Derived fields** are listed once in the protocol package. Today that is the position and size of text bound to a container, which WebKit and the headless renderer measure differently (`client/sync.js:231-234`). Editors don't send derived fields. The engine computes them for agent input only.

**Other board content**

| Kind | Model |
|---|---|
| Files (images) | Content-addressed blobs (`sha256`) stored outside the element. The board keeps `fileId → {hash, mime, size}`. Uploaded and fetched over HTTP. |
| Diagram blocks | `{id, source, x, y, members}` as today (`board/store.ts:18-24`), changed by transactions. |
| Snapshots | A name plus a copy of elements and blocks at a revision. |
| Comments | Threads and messages as rows, each message with an author, anchored to element ids. Changed by transactions like elements. |
| Derived render data | Herdr's rough paths (`paints`). Never stored. Computed per element on request and cached by `(id, version, versionNonce)`. |

**Ingest (agents only).** The agent API accepts shorthand (`label`, `start`, `end`, missing sizes). The core expands it into complete elements, resolves bindings, routes arrows and lays out labels, then commits the result. Generated label ids stay deterministic (`<id>-label`, as `board/store.ts:572` already assumes). After ingest there is no shorthand in the store.

### 2.3 Sync protocol v2

**Transport.** JSON over WebSocket for live clients. The same transaction body over HTTP `POST` for agents. Both hit one code path. `permessage-deflate` is on. Files never travel in these messages.

**Messages**

| Direction | Message | Purpose |
|---|---|---|
| C→S | `hello {protocol, client:{id, kind, name, version}, token, caps}` | First message. `client.id` is stable per install. `caps` asks for optional features such as `paints`. |
| S→C | `welcome {protocol, server:{version, instance}, session, role, caps}` | Or `error {code:"protocol_unsupported", min, max}` and close. |
| C→S | `sub {board, since?:{epoch, rev}}` | Subscribe. `since` asks for only what changed. |
| S→C | `snapshot {board, epoch, rev, part, parts, elements, blocks, files, comments}` | Full state, chunked. Sent when there is no usable `since`. |
| S→C | `delta {board, rev, tx:{id, client, actor}, elements, blocks, files, comments}` | One committed transaction by someone else. Deleted elements arrive as tombstones. |
| C→S | `tx {board, id, ops, undoGroup?}` | One atomic change. `id` is a client-generated UUID. |
| S→C | `ack {board, id, rev, results, elements}` | The transaction is committed and on disk. `results` has one status per op. `elements` carries anything the server changed beyond what the client sent. |
| S→C | `nack {board, id, code, message, retryable}` | Nothing was applied. |
| both | `presence {...}` | Cursor, selection, viewport, ids being edited. Not stored, no revision. |
| S→C | `camera {...}` | Agent-directed viewport move, as today. Not stored. |
| C→S | `undo` / `redo` | Only for clients with the `server-undo` capability (Herdr). Scoped to that client id. |
| both | `ping` / `pong` | Every 15 s. |

**Ops inside a transaction**

| Op | Body | Rule |
|---|---|---|
| `create` | complete element | Fails with `exists` if the id is live. |
| `set` | `id`, `fields`, optional `base:{version, nonce}`, optional `clock:{version, nonce}` | Field-level merge, see conflict rules. |
| `delete` | `ids` | Tombstones. Deleting a tombstone is a no-op. |
| `restore` | `ids` | Brings tombstones back. |
| `block.put` / `block.move` / `block.delete` / `block.detach` | as today | Compiled on the server. Optional `expectedSource`. |
| `comment.add` / `comment.edit` / `comment.resolve` / `comment.delete` | thread and message ids | Role `comment` or higher. |
| `replace` / `clear` / `import` | elements | Require `ifRev` equal to the current revision, or an explicit `force`. The server takes an automatic snapshot first. |

Any transaction may carry `ifRev`. If the board moved on, the server answers `nack precondition_failed` with the current revision.

**Ordering guarantee.** Every `delta` and `ack` a client receives for a board carries `rev`, and `rev` goes up by exactly 1 per message. A gap means the client resubscribes with `since`. The originating client gets an `ack`, never a `delta`, for its own transaction, so there is nothing to recognise as an echo.

```mermaid
sequenceDiagram
  participant A as Editor A
  participant D as boardd
  participant B as Editor B
  participant G as Agent (CLI)
  A->>D: tx id=t1 (set x on shape s)
  D->>D: commit, rev 42, fsync
  D-->>A: ack t1 rev 42
  D-->>B: delta rev 42 (tx t1)
  G->>D: POST tx id=t2 (shorthand arrow)
  D->>D: ingest, commit, rev 43
  D-->>G: 200 ack t2 rev 43
  D-->>A: delta rev 43
  D-->>B: delta rev 43
  Note over A: network drops, user keeps editing
  A->>A: outbox: t3, t4
  A->>D: hello, sub since rev 43
  D-->>A: delta rev 44..47 (missed changes)
  A->>D: tx t3, tx t4 (same ids as before)
  D-->>A: ack t3 rev 48, ack t4 rev 49
```

**Resume from a revision.** The store indexes elements by `changedRev`. For `sub since {epoch, rev}`:

- Same epoch and `rev` at or after the garbage-collection horizon: the server sends one combined delta of everything with `changedRev > rev`, tombstones included.
- Otherwise: a full snapshot.

No operation log has to be replayed. Reconnect cost is proportional to what changed.

**Offline outbox.** Each client keeps a durable queue of its unacknowledged transactions.

- A transaction stays in the outbox until its `ack` or a non-retryable `nack` arrives.
- After reconnecting, the client first applies the resume delta, then resends the outbox in order with the original ids.
- The server remembers `(client id, tx id) → ack` for 7 days. A resent transaction returns the stored ack and is not applied twice.
- The outbox is keyed by server instance, board and epoch. If the epoch changed, the client does not replay. It saves the pending edits as a recovery file and tells the user.
- The outbox has a cap (5,000 ops or 20 MB). At the cap the editor becomes read-only and says why.
- The screen shows "Live" only when the outbox is empty.

```mermaid
stateDiagram-v2
  [*] --> Connecting
  Connecting --> Incompatible: protocol not supported
  Connecting --> Syncing: welcome
  Syncing --> Live: snapshot or delta applied, outbox empty
  Syncing --> Pending: outbox not empty
  Pending --> Live: all acks received
  Live --> Pending: local edit
  Live --> Offline: socket lost
  Pending --> Offline: socket lost
  Offline --> Connecting: retry with backoff
  Pending --> Conflict: nack needs the user
  Conflict --> Pending: user resolves
  Syncing --> ReadOnly: role is view or comment
```

**Conflict rules.** The server applies transactions in arrival order. That order is final.

| Situation | Rule |
|---|---|
| `set` with `base` equal to the stored clock | Fast path. Fields applied, stored clock becomes the client's `clock`. Result `ok`. |
| `set` with a stale `base`, or no `base` (agents) | Fields are merged onto the current element. The server assigns a new clock above both. Result `rebased`, and the merged element comes back in the `ack`. Fields the transaction didn't name are never overwritten. |
| Two writers changed the same field | Later arrival wins. The result is marked `overwrote` so the client can show it. |
| `set` on a tombstone | Result `gone`. The client drops the edit or offers `restore`. |
| `delete` of an element changed since `base` | Delete applies. The tombstone keeps the latest content, so `restore` or a local undo brings it back. |
| `create` with an id that exists | Result `exists`. Agents get a 409. |
| Coarse op (`replace`, `clear`, `import`) on a board that moved | `nack precondition_failed` unless forced. |
| Any op invalid | Whole transaction `nack invalid`. Nothing is applied. |
| Derived changes (agent moved a shape with bound arrows) | The core updates the arrows in the same transaction and bumps their clocks. For editor transactions the core derives nothing. |

**Undo.**

- Excalidraw-based editors undo locally. Remote changes are applied without entering local history. An undo is just another transaction.
- Herdr has no local history, so the daemon keeps an undo stack per client id for clients with the `server-undo` capability.
- Agents use snapshots and `restore`.

**Limits.** 4 MB per message, 2,000 ops per transaction, snapshot parts of 500 elements, 10 s to authenticate, close on backpressure (as `sharing/gateway.ts:94-101` does today).

### 2.4 Storage and persistence

One store per host, at `$XDG_STATE_HOME/agent-boards/` (default `~/.local/state/agent-boards/`):

```
boards.db        SQLite, WAL mode, the only source of truth
blobs/ab/<sha256> image bytes
logs/
token            owner token, mode 0600
```

| Table | Holds |
|---|---|
| `boards` | id, epoch, rev, title, timestamps, archived, gc horizon |
| `elements` | board, id, json, version, changed_rev, changed_by, deleted. Index on `(board, changed_rev)`. |
| `blocks` | board, id, source, x, y, members, changed_rev |
| `files` | board, file_id, hash, mime, size |
| `snapshots` | board, name, rev, created, compressed content |
| `threads`, `messages` | comments, with author and changed_rev |
| `tx` | board, rev, client, tx id, actor, time, op summary, stored ack. Audit trail and resend dedupe. Trimmed by age. |
| `grants` | id, token hash, board, role, label, expiry, created, revoked, last used |
| `clients` | id, kind, name, version, last seen |
| `meta` | schema version, instance id |

- **Durability.** One SQLite transaction per board transaction, `synchronous=FULL`. The `ack` is sent after commit. Human edit rates are low and clients coalesce drags, so this is affordable. The benchmark in Phase 4 confirms it.
- **Writes are incremental.** Only changed rows are written. No whole-board rewrite.
- **Schema migrations** are numbered and run at startup. The daemon refuses to open a database newer than it understands.
- **Export mirror (optional).** The daemon can write `.excalidraw` files one way into a folder, for QuickLook, git or ExcalidrawZ's file list. It never reads them back. `board import` is the only way in.
- **Backup.** `board backup <dir>` makes an online SQLite backup and copies new blobs. `board restore` loads a backup and gives every board a new epoch.
- **Migration from today.** A one-time importer reads `~/.local/state/herdr-draw/boards/*.excalidraw` (including `herdrDraw.rawElements`, blocks and snapshots) and `~/.local/state/agent-boards-mobile/links.sqlite` (links and reviews), converts shorthand to canonical elements, moves inline images to blobs, and leaves the old folders untouched for rollback.
- **Garbage collection.** Tombstones older than the horizon and blobs no board or snapshot refers to are removed by a daily job. Idle boards are unloaded from memory.

### 2.5 Auth and sharing

| Principal | How it authenticates | What it can do |
|---|---|---|
| Owner (processes on the host) | The unix socket (file mode 0600), or the owner token from the `token` file sent in `hello` / `Authorization` | Everything, including creating grants |
| Grant holder (share link) | Grant token from the link's URL fragment, sent in `hello` | One board, one role |
| Scoped agent | A grant with role `edit` and a label naming the agent | One board. Used for agents on other machines so they never hold the owner token. |

Roles: `view` (read and presence), `comment` (plus comment ops), `edit` (plus element ops), `owner`.

- **Grants** are individual rows. Each has a label, an expiry and its own revoke. Tokens are shown once and stored hashed, as today.
- **Enforcement is in the core.** Every transaction is checked against the session's role. A proxy in front adds nothing to trust.
- **Local web pages can't act as owner.** A page in a browser can't read the token file or open the unix socket. Host and Origin checks stay (`src/sidecar/http.ts:8-31`).
- **One process, two listeners.** The local listener (unix socket and `127.0.0.1:3077`) accepts the owner token. The shared listener (`127.0.0.1:9443`, published by Tailscale Serve or another TLS proxy) accepts grants only and serves the web viewer. The separate gateway process and `links.sqlite` go away.
- **Configuration, not constants.** Public origin, ports and paths come from `config.toml` or environment. No hostnames in source (today: `sharing/links.ts:2`).
- **Link hygiene.** The CLI prints a share link once. Logs, status output and the audit trail show only the grant id and label.
- **Actor on every change.** Each transaction records `{kind: human | agent, name, client}`. This feeds the audit trail, comment authorship and "who changed this".
- **Default exposure** is the tailnet only (open decision D4).

### 2.6 Server process model

**One daemon, supervised.**

| Platform | Supervisor | Unit |
|---|---|---|
| Linux (primary) | systemd user service | `agent-boards.service`, `Restart=on-failure`, logs to journald |
| macOS | launchd LaunchAgent | `dev.abhirup.agent-boards`, `KeepAlive`, replaces the 60 s start poll |

- Clients never spawn the daemon themselves. `board daemon start` asks the supervisor. If no service is installed it says so and prints the install command.
- A lock file guarantees a single instance. A second start exits cleanly and reports the running version.
- The Herdr relay, pins and image cache stop being hooks inside the engine process. Herdr becomes a client of `boardd` like the others (section 7.3).

**Installation.** Releases install to `~/.local/share/agent-boards/versions/<version>/` with a `current` symlink. The service runs `current`. Upgrade installs a new directory, flips the symlink and restarts. Rollback flips it back. The service file uses the absolute path of a pinned Bun, never a Homebrew Cellar path or a working tree.

**Three version numbers**

| Number | Changes when | Checked by |
|---|---|---|
| `protocol` (integer) | The wire format breaks compatibility. Optional features are capabilities, not versions. | `hello` / `welcome`. Mismatch gives a clear error naming both sides. |
| `engine` (semver + git sha) | Every release. Stamped into every artifact at build time. | `GET /v2/health`, client status, `board doctor` |
| `schema` (integer) | The database layout changes. | Daemon at startup |

`GET /v2/health` returns `{service, engine, protocol:{min,max}, schema, instance, pid, uptime}`.

**`board doctor`** checks: the service is installed and running; exactly one daemon answers; every installed client's version against the daemon; database integrity; disk space; whether the shared listener is reachable from its public origin; and whether an old v1 sidecar is still holding port 3077.

**Render worker.** jsdom and resvg run in a worker with a timeout and a queue, so a slow screenshot can't stall sync.

**Runtime.** Bun, pinned in the repo. A single compiled binary is a later optimisation: the renderer's native addon and font loading block `bun build --compile` today. Splitting the render worker makes that tractable.

### 2.7 Agent API

One HTTP API, version 2, on the unix socket and loopback. The CLI and the MCP server are thin clients of it.

| Need | Command (CLI) | Notes |
|---|---|---|
| Find and create boards | `board list`, `board create`, `board status` | `status` shows viewers, roles, revision and versions. |
| Understand a board | `board describe` | Returns a graph: elements with labels, bindings, frames and sections, plus `rev`, `lastHumanEdit` and unresolved comments. |
| Read | `board get ID`, `board export` | |
| Change | `board add`, `update`, `delete`, `arrange`, `block put`, `image` | All accept shorthand. All return `rev` and the ids touched. |
| Change safely | `--if-rev N`, `--dry-run`, `board apply tx.json` | Dry run returns the elements that would change, including derived ones, and overlap warnings. |
| See what humans did | `board changes --since REV`, `board wait --since REV` | `wait` blocks until the board changes or a comment arrives. This closes the agent's feedback loop. |
| Checkpoints | `board snapshot`, `board restore` | |
| Look | `board screenshot`, `board camera` | |
| Share | `board share --role view|comment|edit --label NAME --ttl 7d`, `board grants`, `board revoke ID` | |
| Operate | `board daemon start|stop|status`, `board doctor`, `board backup`, `board log` | |

- **Board selection** is explicit: `--board`, or `BOARD` in the environment, or the Herdr terminal id. There is no silent `default` board.
- **Idempotency.** Every write accepts a transaction id. A retried command with the same id is safe.
- **Errors** are JSON with a stable `code`, and the exit code distinguishes usage, unreachable daemon, conflict and denied.
- **No heavy work in the CLI.** Label and overlap warnings come from the daemon, so the CLI stops loading jsdom on each call.
- **Compatibility.** The v1 REST routes (`/b/<board>/api/...`) stay for one release as a shim over the core, so the existing skills keep working during migration.
- **MCP.** A stdio MCP server with six coarse tools (`describe`, `apply`, `screenshot`, `snapshot`, `share`, `wait`) for agents without a shell. It's built after the CLI is stable, because every agent in use today has a shell.
- **Guardrail for coarse edits.** `replace`, `clear` and `import` need `--if-rev` or `--force`. The reply to a failed precondition lists what changed so the agent can re-read.

### 2.8 Observability

| What | How |
|---|---|
| Logs | One JSON object per line: time, level, board, client, session, tx, rev, duration, bytes. To journald under systemd and to a rotated file under `logs/`. |
| Health | `GET /v2/health` (section 2.6). |
| Status | `GET /v2/status`: live boards, sessions with client kind, version, role and last acknowledged revision. |
| Metrics | `GET /v2/metrics` in Prometheus text: transactions by result, commit time, snapshot and delta bytes, full versus delta resumes, sessions, render time, database size. |
| Audit | `board log --board X` reads the `tx` table: who changed what, when. |
| Client status | Every client exposes the same status object: phase, board, rev, pending count, last ack, client version, server version, role. `client/sync.js:33-48` is the starting point. |
| Traces | `board trace --board X` records frames as NDJSON. A recorded trace can be replayed as a test. |

### 2.9 Performance for large boards

Measured today: 2,402 elements is 5.56 MB on the wire and took 22.3 s to sync on a phone-sized browser over the tailnet (scratch `t3-embed/live/after.log`: `time to sync 22308`, 2,401 elements; the log is not in the repo copy). The causes are structural:

| Cause | Evidence | Fix in this design |
|---|---|---|
| Herdr's rough paths ride on every element for every client | `gateway.ts:131-146` strips them per frame after parsing | `paints` is a capability. Computed lazily, cached by element clock, sent only to clients that ask. |
| Images inline as base64 | `board/media.ts:11` | Blobs by hash over HTTP, cached as immutable. |
| Full scene on every connect | `boards.ts:106` | Resume from revision. Clients cache the last snapshot in IndexedDB, so a warm open is a delta. |
| Snapshot is one uncompressed frame | `protocol.ts:31` | Snapshot over HTTP with compression and an ETag of `epoch:rev`, or chunked on the socket. |
| Whole-scene reconvert and string diff per edit | `boards.ts:127`, `diff.ts:17` | Only changed elements and their dependents are processed. |
| Whole-board pretty-printed save | `save.ts:181` | Row-level writes. |

Budgets, enforced by a benchmark in CI using `experiments/t3-embed/live/OSI-network-lab.excalidraw` as the fixture:

| Metric (2,400 elements, 7 images) | Budget |
|---|---|
| Cold snapshot, uncompressed, without images | ≤ 1.5 MB |
| Cold snapshot, compressed | ≤ 350 KB |
| Cold open to first paint, mid-range phone over tailnet | ≤ 4 s |
| Warm open (cached snapshot plus delta) | ≤ 1 s |
| Transaction commit, p95 | ≤ 20 ms |
| Edit to peer screen on LAN, p95 | ≤ 150 ms |
| Daemon memory per idle loaded board | ≤ 30 MB |

A 10,000-element board is tracked as a non-blocking stress number.

---

## 3. The client contract

### 3.1 Shared packages

```mermaid
flowchart TD
  P["protocol<br/>types, validators, fixtures"]
  C["client<br/>session, resume, outbox, status"]
  X["excalidraw-binding<br/>public editor API to session"]
  U["ui<br/>status badge, comments, contents"]
  P --> C
  C --> X
  C --> U
  X --> WEB["Web viewer"]
  U --> WEB
  WEB --> AND["Android shell"]
  WEB --> EMB["T3 embed build"]
  X --> MACB["Mac bridge bundle"]
  U --> MACB
  C --> HM["Herdr mod"]
  C --> CLI["board CLI / MCP"]
```

- `protocol` has no dependencies and runs anywhere, including Herdr's mod runtime.
- `client` owns the socket, `hello`, subscribe, resume, the outbox, acks and the status object. No surface writes its own WebSocket code.
- `excalidraw-binding` uses only the public `ExcalidrawImperativeAPI` (`getSceneElementsIncludingDeleted`, `getAppState`, `onChange`, `updateScene`, `addFiles`). One binding serves the web viewer, Android, the T3 embed and the Mac app.

### 3.2 What every surface must do

1. **Identify itself.** Send kind, name and version in `hello`. On a protocol mismatch, show which side is older and how to upgrade. Never fail silently.
2. **Authenticate** with the owner token or a grant. Never log or display a token.
3. **Use the shared session.** Subscribe with `since` whenever it has a cached revision.
4. **Keep a durable outbox** and a stable client id. Resend with the original transaction ids.
5. **Apply remote changes without polluting local undo,** and hold back changes to an element the user is dragging or typing in, per element.
6. **Never write board files.** The host app's own autosave is off for live boards.
7. **Preserve what it doesn't understand.** Unknown fields and element types round-trip untouched and render as a placeholder.
8. **Send only what the user changed,** never derived fields.
9. **Show the standard states:** connecting, syncing, live, pending (n), offline, conflict, read-only, incompatible.
10. **Honour the role.** `view` puts the editor in view mode. `comment` allows only comments.
11. **Fetch images by hash** over HTTP and cache them.
12. **Pass the conformance suite:** one shared fixture board and a scripted sequence (create, drag, type, reorder, delete, undo, disconnect, edit offline, reconnect, concurrent agent edit). The result must equal the reference state.

### 3.3 How each surface maps

| Surface | Runtime and editor | Connects to | Auth | Outbox | Notes |
|---|---|---|---|---|---|
| Agent CLI / MCP | Bun process, no editor | Unix socket, HTTP | Owner, or scoped agent grant over the shared listener | None. Calls are synchronous. A retry reuses the transaction id. | Uses `client` for `wait` and `changes`. |
| Web viewer / PWA | Browser, stock Excalidraw 0.18 | Shared listener (or local for the owner) | Grant from the link fragment | IndexedDB | The reference client. It runs the conformance suite in CI. |
| Android | Capacitor WebView around the web viewer | Shared listener of the link's host | Grant | IndexedDB in the WebView | Native code only for app links, share sheet and back button. |
| Mac app | WKWebView with ExcalidrawZ's editor bundle | Local listener. Can also join a remote link. | Owner token injected by Swift, or a grant | IndexedDB in the persistent website data store | The same binding bundle, loaded by a small Swift bridge. |
| Herdr mod | Herdr's JS runtime and GPUI renderer, own interaction code | Local listener | Owner token from the token file | File in the mod's data directory | Uses `client` with capabilities `paints` and `server-undo`. No Excalidraw binding. |
| T3 embed | Sandboxed HTML in a chat message | Shared listener if reachable | Grant, usually `view` or `comment` | Memory only | Embedded static snapshot as fallback. Edits are allowed only while connected. |

---

## 4. Repo and packaging layout

### 4.1 Recommendation: one platform monorepo, two satellite repos

```mermaid
flowchart LR
  subgraph AB["agent-boards (monorepo, renamed from excalidraw-engine)"]
    PK["packages: protocol, core, daemon,<br/>client, excalidraw-binding, ui, render"]
    AP["apps: cli, web, android, embed, mcp"]
    SK["skills, fixtures, experiments"]
  end
  REL["GitHub Release vX.Y.Z<br/>npm tarballs, web bundle, bridge bundle, APK, checksums"]
  HR["herdr-canvas-mod<br/>(Herdr mods + herdr-draw)"]
  MF["ExcalidrawZ fork<br/>(Agent Boards.app)"]
  UP["chocoford/ExcalidrawZ"]
  AB --> REL
  REL -->|"exact version in lockfile"| HR
  REL -->|"version + sha256 in lock file"| MF
  UP -->|"weekly rebase job"| MF
```

| Piece | Lives in | Reason |
|---|---|---|
| Protocol, core, daemon, client, binding, UI, renderer | `agent-boards/packages/*` | They change together. One commit, one version. |
| CLI, web viewer, Android shell, T3 embed, MCP | `agent-boards/apps/*` | All are built from the shared packages. |
| Skills (`excalidraw-live`), fixtures, archived experiments | `agent-boards/skills`, `fixtures`, `experiments` | The skill documents the CLI and must ship with it. |
| Herdr mods, `herdr-draw` CLI, `hc` link | `herdr-canvas-mod` (stays separate) | Tied to Herdr's mod API and its public mod listing. It also carries the Mermaid pin mods, which aren't boards. It becomes a plain client. |
| Mac app | ExcalidrawZ fork (stays separate) | Swift, Xcode, and a fork relationship with upstream. |

Why not fold Herdr in: it's a real option (the 6 December reviews favoured one repo). It's deferred because the drift problem is solved by Herdr no longer hosting the engine, and moving a public mod repo is churn during stabilisation. Revisit after the base phases (open decision D2).

Workspace boundaries are enforced with the dependency-cruiser and knip setup the Herdr repo already uses.

### 4.2 How clients pin a version

- Every release tag `vX.Y.Z` publishes: npm tarballs for each package, the web viewer bundle, the Mac bridge bundle (`agent-boards-bridge.js`), the APK, and a `SHA256SUMS` file.
- The Herdr repo depends on exact versions, resolved through the lockfile. No `file:vendor/*.tgz`.
- The Mac fork has `tooling/agent-boards.lock` with a version and checksum. Its build downloads that bundle. It never builds from a sibling checkout (today: `mac/tooling/build-agent-boards.sh:5,22-23`).
- Every artifact has the engine version and git sha compiled in and reports them in `hello` and in its status display.
- Where packages are hosted is an open decision (D3): GitHub Packages for a private repo, or public release assets.

### 4.3 CI and release

| Job | Runs on | Content |
|---|---|---|
| `check` | Linux, every push | Typecheck, lint, unit tests, boundary checks |
| `conformance` | Linux, every push | Start a real daemon. Run the conformance suite with the headless reference client. |
| `e2e` | Linux, every push | Playwright: two web viewers and a CLI agent on one board. Drag, type, undo, offline, reconnect. |
| `perf` | Linux, on main | The large-board benchmark against the budgets in 2.9 |
| `release` | Linux, on tag | Build and publish all artifacts with checksums |
| `android` | Linux, on tag | Build the APK from the web bundle |
| `mac-fork` | macOS, weekly and on fork push | Rebase check against upstream, build with the pinned bundle |
| `clean-clone` | Linux, weekly | Fresh clone, install, start daemon, run a smoke test. Proves nothing depends on one machine. |

Linux is the reference platform for everything except the Mac app build.

### 4.4 Keeping the macOS fork mergeable

Today the fork deletes 42,442 lines across 206 files to remove AI features. Every upstream release will conflict.

1. **Hide, don't delete.** Restore the upstream sources. Add an `AGENT_BOARDS` build configuration that hides the AI entry points (menu, toolbar, settings, paywall) at the few places they are registered. Whether the AI packages can also be kept out of the binary this way needs a short spike (item M-02).
2. **Keep additions in their own files.** A new `AgentBoards/` folder holds the bridge, the URL-scheme handler, the board list and the build settings. Upstream files are touched only at hook points. The 6 December POC needed three files and 94 added lines for this.
3. **A patch stack, not a diverged branch.** The fork branch is an upstream tag plus a short series of commits. A weekly CI job rebases onto the newest upstream tag and reports conflicts.
4. **A real build configuration.** The bridge is no longer inside `#if DEBUG`. The app gets its own bundle id, entitlements and signing setup in an `.xcconfig`.
5. **A reproducible editor bundle.** The git-ignored `Resources/excalidraw-latest` is fetched from a pinned upstream release with a checksum, in CI and locally. Copying from `/Applications` goes away.
6. **Ask upstream.** Post the drafted feature request for an "external live source" hook. If accepted, the fork shrinks to configuration.

Whether to keep the fork at all is open decision D5.

---

## 5. Phased roadmap: base platform

Order matters more than dates. Client work in section 7 starts only when its listed base phase has met its exit criteria. Rough sizes assume one person with agent help.

```mermaid
flowchart LR
  P0["Phase 0<br/>Repeatable baseline"] --> P1["Phase 1<br/>Canonical store"]
  P1 --> P2["Phase 2<br/>Protocol v2 + reference client"]
  P2 --> P3["Phase 3<br/>Auth, agent API, operations"]
  P2 --> P4["Phase 4<br/>Large boards"]
  P2 --> C["Clients<br/>(section 7)"]
  P3 --> C
```

**Compatibility during the migration.** From Phase 1 until the last client moves, the daemon also speaks protocol v1 through an adapter (ops become transactions, patches are generated from deltas). The Herdr mod and the installed Mac app keep working unchanged until their own phase.

Item ids are stable handles for the tracker. Repo is `engine` (to be renamed `agent-boards`), `herdr` or `mac`.

### Phase 0: repeatable baseline (about 1 week)

Goal: what runs today can be rebuilt, started and recovered on the Linux machine. No behaviour change.

Exit criteria:
- A fresh clone on omarchy passes `bun run check` and starts the daemon under systemd.
- Exactly one engine build runs on a host, and every client shows its version.
- CI is green on Linux for the engine and Herdr repos.
- A backup taken on the Mac restores on omarchy with boards, images, snapshots and comments intact.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| B0-01 | Finish committing and push all three repos | all | Land the in-progress commits. Confirm no secrets, invites or build output are tracked. Tag the result `baseline-2026-12`. | none |
| B0-02 | Linux bring-up on omarchy | engine | Clone, install with the pinned Bun, run the test suite, fix any macOS-only assumptions found (for example `canvas open`). Record the steps in the README. | B0-01 |
| B0-03 | CI on Linux | engine, herdr | GitHub Actions running typecheck, lint and tests on every push. Add the weekly clean-clone smoke job. | B0-01 |
| B0-04 | Version stamp | engine | Put a real version and git sha into the engine build. Report it from `/health` and the CLI `status`. Stop every build claiming `0.1.0`. | B0-01 |
| B0-05 | Daemon entry point and single-instance lock | engine | One `boardd` start command with a lock file. A second start exits and reports the running version. | B0-04 |
| B0-06 | systemd user service and launchd agent | engine | `board daemon install` writes the unit for the current platform with absolute paths. Remove the detached spawn from the CLI. | B0-05 |
| B0-07 | Herdr uses the supervised daemon | herdr | `herdr-draw canvas start` asks the supervisor instead of spawning. On a machine with Herdr, the service runs Herdr's host entry (pinned engine release plus relay and pins) so those keep working. This override is removed in H-07. | B0-06, B0-08 |
| B0-08 | Replace the vendored tarball with a pinned release | herdr | Publish an engine release from the baseline and depend on it by exact version. Delete `vendor/`. | B0-04 |
| B0-09 | Fix the installed wrapper paths | herdr | The wrapper resolves Bun from the pinned install, not a Homebrew Cellar path. | B0-02 |
| B0-10 | Configuration file | engine | Move the public origin, ports and state paths into `config.toml` and environment. Remove the hard-coded hostname and port constants. | B0-05 |
| B0-11 | Backup and restore commands | engine | `board backup` and `board restore` covering the boards folder and `links.sqlite`. Test a Mac-to-Linux restore. | B0-02 |
| B0-12 | `board doctor`, first version | engine | Check service state, single daemon, versions of CLI, daemon and Herdr package, port ownership. | B0-06 |
| B0-13 | Shared fixture board | engine | One fixture with text, bound arrows, an image, a frame, layers, a Mermaid block and a comment thread. Used by every later test. | B0-01 |

### Phase 1: canonical store (about 1.5 weeks)

Goal: one scene model in SQLite with real revisions, behind the existing v1 protocol.

Exit criteria:
- The store holds only complete Excalidraw elements. No shorthand, no prepared copy.
- `rev` survives a restart. A delete is a tombstone with a bumped clock.
- All existing tests pass against the new store through the v1 adapter. The spike checks that failed on 6 December (arrow route kept, z-order kept for a fresh subscriber) pass.
- Existing boards and links migrate with one command and can be rolled back.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| B1-01 | Protocol package: element and board types | engine | Canonical element type, clock rules, derived-field list, the single element-type list, validators. | B0-13 |
| B1-02 | SQLite schema and migrations | engine | Tables from section 2.4, numbered migrations, refusal to open a newer schema. | B1-01 |
| B1-03 | Core transaction engine | engine | Apply a list of ops atomically, assign `rev`, record the `tx` row. Pure logic with the store injected. | B1-02 |
| B1-04 | Clock and tombstone rules | engine | Version and nonce handling for editor and engine changes. Delete, restore, garbage-collection horizon. | B1-03 |
| B1-05 | Field-merge and conflict results | engine | The `set` rules from section 2.3 with property tests for convergence. | B1-04 |
| B1-06 | Ingest: shorthand to canonical | engine | Move label expansion, binding resolution, arrow routing and text layout into one ingest step used only for agent input. | B1-03 |
| B1-07 | Derivation without full reconvert | engine | Recompute only changed elements and their dependents. Remove the whole-scene convert and string diff. | B1-06 |
| B1-08 | Blob store | engine | Content-addressed files on disk, upload and download routes, reference counting. Images leave `customData`. | B1-02 |
| B1-09 | Lazy `paints` cache | engine | Compute Herdr paths per element on demand, keyed by clock. | B1-07 |
| B1-10 | Blocks and snapshots on the new store | engine | Port Mermaid blocks and named snapshots to transactions. | B1-03 |
| B1-11 | v1 adapter | engine | Serve the current WebSocket and REST surface from the new core so existing clients keep working. | B1-05, B1-09 |
| B1-12 | Importer for existing data | engine | Read old `.excalidraw` boards and `links.sqlite`, convert, verify counts, keep the originals. | B1-08, B1-10 |
| B1-13 | Export mirror and `board export` | engine | One-way `.excalidraw` writing using the existing atomic write. | B1-08 |
| B1-14 | Render worker | engine | Move jsdom and resvg rendering to a worker with a queue and timeout. | B1-07 |

### Phase 2: protocol v2 and the reference client (about 2 weeks)

Goal: acknowledged, resumable sync, proven by the web viewer in CI.

Exit criteria:
- Two web viewers and a CLI agent pass the conformance suite, including offline edits and reconnect, with zero lost edits over 1,000 randomised runs.
- Killing the daemon mid-edit and restarting loses nothing that was acknowledged.
- The web viewer contains no echo-guard or state-comparison confirmation code.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| B2-01 | Protocol v2 message types and validators | engine | Messages from section 2.3, limits, error codes. Written as a short spec in the repo. | B1-05 |
| B2-02 | Daemon: hello, sub, snapshot, delta, tx, ack | engine | The v2 socket endpoint with the ordering guarantee and chunked snapshots. | B2-01 |
| B2-03 | Resume from revision | engine | Combined delta by `changedRev`, epoch check, fallback to snapshot. | B2-02 |
| B2-04 | Transaction dedupe | engine | Store and replay acks by client id and transaction id for 7 days. | B2-02 |
| B2-05 | `client` package: session and status | engine | Connection, backoff, subscribe with `since`, gap detection, the standard status object. | B2-02 |
| B2-06 | `client` package: outbox | engine | Durable queue with pluggable storage (IndexedDB, file, memory), replay, cap, epoch-change recovery file. | B2-05 |
| B2-07 | `excalidraw-binding` | engine | Bind the public editor API to a session: local diff into ops, per-element deferral, remote apply outside undo. Port the tested logic from `client/sync.js`. | B2-05 |
| B2-08 | Web viewer on v2 | engine | Move the viewer to `client` + binding. Delete the old sync path from it. | B2-06, B2-07 |
| B2-09 | Presence and camera on v2 | engine | Ephemeral messages for cursors, active elements and camera shots. | B2-02 |
| B2-10 | Per-client server undo | engine | Undo stacks keyed by client id for clients with the `server-undo` capability. | B2-02 |
| B2-11 | Conformance suite | engine | The scripted sequence from section 3.2 as a reusable runner with the reference end state. | B2-08 |
| B2-12 | Randomised convergence and crash tests | engine | Property tests with interleaved clients, dropped connections and daemon kills. | B2-11 |
| B2-13 | Playwright end-to-end job | engine | Two browsers and an agent on the fixture board in CI. | B2-08 |

### Phase 3: auth, agent API and operations (about 1 week)

Goal: one process serves local and shared clients with roles, and agents get a safe API.

Exit criteria:
- The separate gateway process and `links.sqlite` are gone.
- A `view` link can't change the board, proven by a test at the core level.
- One grant can be revoked without affecting others.
- The CLI runs entirely on v2 with `--if-rev` and `--dry-run`, and the `excalidraw-live` skill is updated and exercised by an agent end to end.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| B3-01 | Owner token and unix socket | engine | Token file, socket listener, `Authorization` on loopback HTTP and in `hello`. | B2-02 |
| B3-02 | Grants with roles | engine | Grant table, create, list, revoke one, expiry, last-used. Role checks in the core. | B3-01 |
| B3-03 | Shared listener in the daemon | engine | Second listener for grants and static web viewer files, with the existing CSP and Host checks. Retire `src/sharing/gateway.ts`. | B3-02 |
| B3-04 | Actor on every transaction | engine | Record human or agent identity and expose it in deltas and the audit log. | B3-01 |
| B3-05 | Comments as first-class data | engine | Thread and message tables, comment ops, authorship. Migrate review blobs. Update the comments UI to use them. | B3-02, B2-08 |
| B3-06 | HTTP API v2 | engine | Routes mirroring the CLI table in 2.7, including `changes`, `wait`, `dry-run` and preconditions. | B2-02 |
| B3-07 | `board` CLI on v2 | engine | New CLI as a thin client. Keep `excalidraw` and `herdr-draw canvas` as aliases. Remove jsdom from the CLI path. | B3-06 |
| B3-08 | v1 REST shim | engine | Old routes mapped to the core for one release, with a deprecation warning. | B3-06 |
| B3-09 | Structured logs, status and metrics | engine | Section 2.8 endpoints and log format. | B2-02 |
| B3-10 | `board doctor`, full version | engine | All checks from section 2.6, including client version registry and shared listener reachability. | B3-09 |
| B3-11 | Release workflow | engine | Tag-driven build of packages, web bundle, bridge bundle and checksums. Versioned install directory with `current` symlink and rollback. | B0-04 |
| B3-12 | Skill update and agent acceptance run | engine | Rewrite `excalidraw-live` for the new CLI. Have an agent build and revise a board using `describe`, `--dry-run`, `changes` and `wait`. | B3-07 |

### Phase 4: large boards (about 1 week, can overlap Phase 3)

Goal: meet the budgets in section 2.9.

Exit criteria:
- The CI benchmark passes every budget on the 2,400-element fixture.
- A real phone on the tailnet opens that board cold within the budget, measured and recorded.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| B4-01 | Benchmark harness and fixture | engine | Measure payload sizes, commit time, fan-out latency and memory on the large fixture. Run in CI. | B2-11 |
| B4-02 | Snapshot over HTTP with compression and ETag | engine | Compressed snapshot keyed by `epoch:rev`. The socket then subscribes with `since`. | B2-03 |
| B4-03 | Client snapshot cache | engine | Cache the last snapshot per board in IndexedDB. Warm open sends `since`. | B4-02, B2-06 |
| B4-04 | Blob caching and lazy image load | engine | Immutable cache headers, load images after first paint. | B1-08 |
| B4-05 | Idle board unload and garbage collection | engine | Unload boards with no sessions. Daily tombstone and blob cleanup. | B1-04 |
| B4-06 | Real-device measurement | engine | Timed cold and warm opens on the Android phone over the tailnet. Record results in the repo. | B4-03 |

---

## 6. What "base is stable" means

Client work proceeds on the strength of these checks, all automated except the last:

1. Clean clone to running daemon on Linux in one documented command sequence.
2. Conformance suite and randomised convergence tests green.
3. Kill-and-restart test loses no acknowledged edit.
4. Role tests green at the core level.
5. Large-board budgets green.
6. Backup, restore on another machine, and client reconnect (new epoch) behave as specified.
7. One week of the owner's daily use on omarchy with no lost edit and no manual daemon restart.

---

## 7. Clients and surfaces roadmap

Every surface below builds on the base. Each lists the base phase it needs, its own phases with exit criteria, and issue-sized items. Until its migration phase, a surface keeps running on the v1 adapter.

```mermaid
flowchart LR
  P2["Base Phase 2"] --> W1["Web viewer W1"]
  P3["Base Phase 3"] --> C1["Agent CLI C1"]
  P3 --> W2["Sharing W2"]
  P3 --> A1["Android A1"]
  P2 --> H1["Herdr H1"]
  P3 --> M2["Mac M2-M3"]
  W1 --> T1["T3 embed T1"]
  W2 --> A1
  P3 --> R1["Remote R1"]
  R1 --> R2["Remotes R2"]
  R2 --> H2["Herdr H2"]
  M1["Mac M1 (decision spike)"] --> M2
  H1 --> X["Remove v1"]
  M2 --> X
  A1 --> X
```

Suggested order: web viewer, agent CLI and skill, Herdr, Android, remote hosting, Mac app, T3 embed. The web viewer comes first because it is the reference client and, as a PWA, it is also the Linux desktop client. The Mac app moves late because development is leaving the Mac and its fork carries the most unknowns. Its decision spike (M1) is cheap and can run early.

**Feature freeze.** Until base Phase 2 exits, no surface gets new features. Bug fixes only (open decision D12).

### 7.1 Agent CLI and skill

Needs: base Phase 3 (most of the work is base items B3-06, B3-07, B3-12).

**C1: one agent entry point.** Exit: an agent in Claude Code, Codex or T3, on Linux or macOS, can create, open, edit, review and share a board using only the `excalidraw-live` skill, and nothing in the skill is machine-specific.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| C-01 | Cross-platform `board open` | engine | Open the board in the best local surface: Herdr pane inside Herdr, the Mac app on macOS if installed, otherwise the web viewer in the default browser through the local listener. Flag to choose. | B3-07 |
| C-02 | Merge the two skills | engine, herdr | Make `excalidraw-live` the single board skill. Reduce `herdr-canvas-mod` to Herdr-specific parts (pins, pane) that link to it. Retire the old yctimlin-based skill. | B3-12 |
| C-03 | Agent identity | engine | The CLI sets an actor name from the harness environment (agent name, session id) so the audit log and comments show which agent acted. | B3-04 |
| C-04 | Review loop commands | engine | `board comments` to list and reply, and `board wait` returning new human edits and comments addressed to the agent. Document the loop in the skill. | B3-05, B3-07 |
| C-05 | Structure in `describe` | engine | Sections and frames with bounds, a bindings graph, and layout warnings (overlap, clipped text) computed in the daemon. | B3-06 |
| C-06 | Install script | engine | One command that installs the release, the CLI on `PATH`, the service and the skill links for detected agents. Replaces the symlink into a working tree. | B3-11 |

**C2: MCP (optional).** Exit: a shell-less agent completes the C1 acceptance run through MCP. Build only when such an agent is in use (open decision D10).

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| C-07 | MCP server with six tools | engine | stdio server over the `client` package: `describe`, `apply`, `screenshot`, `snapshot`, `share`, `wait`. | C-04 |

### 7.2 Web viewer and sharing

Needs: base Phase 2 for W1, Phase 3 for W2, Phase 4 for W3. The base already moves the viewer to v2 (B2-08).

**W1: a daily-usable viewer.** Exit: the owner uses the web viewer as the main editor on omarchy for a week. All standard states are visible and correct.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| W-01 | Status UI | engine | Replace the debug badge with the standard states, pending count, and a details sheet showing versions and last ack. | B2-08 |
| W-02 | Owner mode on the local listener | engine | Serve the viewer from the local listener with a board list, so `board open` works without a share link. | B3-01 |
| W-03 | PWA packaging | engine | Manifest, icons, offline shell. Installable on Linux, Android and iOS browsers. | W-01 |
| W-04 | Conflict and recovery UI | engine | Show `overwrote` and `gone` results. Offer the recovery file when an epoch changed. | B2-06 |
| W-05 | Contents navigation fixes | engine | Store section ids and bounds, track the viewport after a manual pan (the stale title found in the audit). | B2-08 |
| W-06 | Unknown-type placeholders | engine | Render elements the stock editor doesn't know as locked placeholders and round-trip them untouched. | B2-07 |

**W2: sharing that can be managed.** Exit: the owner can issue view, comment and edit links, see who is connected with which link, and revoke one link, from the CLI and from the viewer.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| W-07 | Role-aware viewer | engine | View mode for `view`, comments only for `comment`, clear read-only indication. | B3-02 |
| W-08 | Share sheet | engine | Owner UI to create a link with role, label and expiry, list grants with last use, and revoke. | B3-02, W-02 |
| W-09 | Link hygiene | engine | Exchange the fragment token for a session on load and clear it from the address bar. Keep it out of history and logs. | B3-03 |
| W-10 | Comments on the shared store | engine | The comments panel reads and writes comment ops with authorship. Remove the `localStorage` copy. | B3-05 |
| W-11 | Presence | engine | Show other viewers' cursors and names, and mark elements an agent or another person is editing. | B2-09 |

**W3: large boards on a phone.** Exit: the real-device numbers in section 2.9 are met in the viewer.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| W-12 | Progressive first paint | engine | Paint the visible region first from the cached or streamed snapshot, then the rest. | B4-03 |
| W-13 | Phone performance pass | engine | Profile pan, zoom and text entry on the large fixture on a mid-range phone and fix the top issues. | B4-06 |

### 7.3 Herdr mod and `herdr-draw`

Needs: base Phase 2 for H1. H2 needs remotes (R2).

**H1: Herdr as a plain client.** Exit: the Herdr pane works as before on v2 against the standalone daemon. The Herdr repo contains no engine process and no engine source. Works on omarchy.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| H-01 | Runtime check for the `client` package | herdr | Confirm `protocol` and `client` run in Herdr's mod runtime with its `websocket` module. List what must be avoided. Do this early. | B2-05 |
| H-02 | Move the Herdr editor model into the Herdr repo | herdr, engine | `canvas/editor.ts`, `edit.ts`, `shape.ts`, `scene.ts` are used only by the mod. Move them and their tests. Keep camera and motion in the platform. | B1-01 |
| H-03 | Mod on protocol v2 | herdr | Connect through `client` with capabilities `paints` and `server-undo`. Send transactions. Use acks for the pending indicator. | H-01, B2-10 |
| H-04 | File-backed outbox for the mod | herdr | Outbox storage in the mod's data directory, with the standard replay. | H-03 |
| H-05 | Images from the blob store | herdr | Fetch image bytes by hash and cache them in the mod, replacing the `cacheImage` host hook. | B1-08 |
| H-06 | Pins out of the engine process | herdr | Serve Mermaid pins from a small `herdr-draw` process or the CLI, not from hooks inside the board daemon. | B0-07 |
| H-07 | Remove engine hosting | herdr | Delete `src/sidecar/main.ts` hosting and the service override from B0-07. `herdr-draw canvas` commands call the `board` CLI. | H-03, H-06 |
| H-08 | Linux install path | herdr | `herdr-draw install` on omarchy: service through the platform installer, mods, skills. No launchd-only steps. | B0-06 |
| H-09 | Herdr conformance run | herdr | Run the conformance sequence through the mod's client and editor model headlessly in CI, plus a documented manual pass in the app. | H-03, B2-11 |
| H-10 | Placeholders for unsupported types | herdr | Draw frames, embeds and other types the renderer lacks as labelled boxes. Never drop or rewrite them. | H-03 |

**H2: remote boards.** Exit: a board on another machine opens in the local Herdr pane and survives a dropped link without losing an edit.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| H-11 | `hc` stream as a remotes link plugin | herdr | Package the existing `hc` terminal stream as a link for daemon remotes (R-05). Retire the frame relay and `RemoteWatch`. | R-05 |
| H-12 | Machine-qualified boards in the pane | herdr | Open `machine/board` through the local daemon's remote and show link state in the pane. | H-11 |

### 7.4 Android app

Needs: base Phase 3. A-01 must ship with B3-03, because retiring the old gateway breaks the installed APK 1.6.

**A1: same viewer, new base.** Exit: the APK built by CI opens a share link from any configured host, edits offline in a tunnel, and replays on reconnect with nothing lost.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| A-01 | Rebuild the shell on the v2 web bundle | engine | Point the Capacitor project at `apps/web` output. Remove bundled v1 sync. Version name equals the engine version. | B3-03, W-07 |
| A-02 | Signed release build in CI | engine | Reproducible APK from the tag workflow with a managed keystore. Published as a release asset. | A-01, B3-11 |
| A-03 | Server selection and app links | engine | A pasted link selects the server. Asset links are generated from configuration per host, not hard-coded. | A-01, B0-10 |
| A-04 | Offline outbox on device | engine | Verify IndexedDB persistence across app kill and reboot. Add the test to the device checklist. | A-01 |
| A-05 | Compatibility notice | engine | When the server's protocol is newer, show an update prompt with the release link. | A-01 |

**A2: phone experience.** Exit: the device checklist passes on the owner's phone and one tablet.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| A-06 | Device QA checklist | engine | Toolbar insets, pinch and pan, text focus with the keyboard, back button, rotation. Fix what fails. | A-01 |
| A-07 | Share-sheet intake | engine | Accept a board link shared from another app and open it. | A-03 |
| A-08 | Large-board check on device | engine | Run the W3 measurements inside the app's WebView. | W-12 |

### 7.5 Mac app (ExcalidrawZ fork)

Needs: M1 needs nothing. M2 onward needs base Phase 3.

**M1: decide the shape (spike, 2 days).** Exit: a written decision between (a) keeping the fork with a hide-AI flag, (b) a thin native shell around the web viewer, or (c) the PWA only on macOS. Evidence: the number of upstream files the flag approach must touch, and what the owner would lose without the fork (file library, PDF, math, QuickLook).

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| M-01 | Commit the current fork state on a branch | mac | Preserve today's working app as `poc/agent-boards-dec` so nothing is lost. | B0-01 |
| M-02 | Hide-AI flag spike | mac | On a fresh branch from the upstream tag, hide AI with a build configuration. Count touched upstream files and check whether AI packages can be left out of the binary. | M-01 |
| M-03 | Post the upstream feature request | mac | File the drafted "external live source" issue with chocoford/ExcalidrawZ and record the response. | none |
| M-04 | Decision record | mac | Compare the three options using M-02 and M-03. Owner decides. | M-02 |

The items below assume option (a). Under (b) or (c), M2 and M3 shrink to a shell or disappear and W1 covers the Mac.

**M2: a mergeable, reproducible fork.** Exit: a clean clone builds `Agent Boards.app` on a Mac with one script. The diff against the upstream tag is additive, and the weekly rebase job is green.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| M-05 | Rebuild the branch as a patch stack | mac | Upstream tag plus commits: build configuration, hide-AI flag, `AgentBoards/` folder. Drop the deletion diff. | M-04 |
| M-06 | Reproducible editor bundle | mac | Fetch the pinned upstream editor bundle with a checksum. Remove the copy from `/Applications`. | M-05 |
| M-07 | Pinned bridge bundle | mac | `tooling/agent-boards.lock` names the release and checksum of `agent-boards-bridge.js`. The build downloads it. | B3-11 |
| M-08 | Release build configuration | mac | Bridge compiled outside `#if DEBUG`. Own bundle id, entitlements and signing settings. | M-05 |
| M-09 | Weekly rebase and build job | mac | CI on a macOS runner: rebase onto the newest upstream tag, build, report conflicts. | M-06, M-08 |

**M3: the app on the base.** Exit: the Mac app passes the conformance run, opens boards from a list and from `agentboards://` links, and never writes a board file.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| M-10 | Binding adapter for ExcalidrawZ's editor | engine | A thin adapter so `excalidraw-binding` drives the fork's editor through its public API, with tests against the fork's bundle. | B2-07 |
| M-11 | Swift bridge on v2 | mac | Load the bridge bundle, inject server address and owner token, persist the outbox in the default website data store. | M-07, M-10, B3-01 |
| M-12 | `agentboards://` URL scheme and board list | mac | Open a board by URL. Add a sidebar list from `GET /v2/boards`. Remove the launch-file path. | M-11 |
| M-13 | Save suppression for live boards | mac | Keep the app's autosave off for live boards and prove the app never writes them. | M-11 |
| M-14 | Join a remote link | mac | Paste a share link to open a board from another host with a grant. Comments use the shared store. | M-11, W-10 |
| M-15 | Mac conformance run | mac | Scripted run of the conformance sequence in the real app, with the result recorded per release. | M-11, B2-11 |

### 7.6 T3 inline embed

Needs: W1. Role-limited links need base Phase 3.

**T1: one embed built from the viewer.** Exit: `board embed` produces a single HTML file that shows the board in a T3 message, live when the shared listener is reachable and as a static snapshot otherwise, with no separate codebase.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| T-01 | Record T3's sandbox limits | engine | Document what a T3 inline HTML block allows: network, storage, size, CSP. This decides what "live" can mean there. | none |
| T-02 | `embed` build target | engine | Build the web viewer as one self-contained file with an embedded snapshot. Port the adaptive height and touch gestures from `experiments/t3-embed`. | W-01, T-01 |
| T-03 | Live upgrade with fallback | engine | Try the shared listener with a `view` or `comment` grant. On failure stay on the snapshot and say so. | T-02, B3-02 |
| T-04 | `board embed` command | engine | Generate the file for a board with a chosen role and expiry. Print the path. | T-03 |
| T-05 | Size budget | engine | The experiment is 3.1 MB per message. Set a budget and meet it (shared cached bundle if T3 allows, otherwise a trimmed build). | T-02 |

**T2: review in the thread (optional).** Exit: a reader can comment on elements from inside the embed and the agent receives the comments through `board wait`.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| T-06 | Comment mode in the embed | engine | Enable the comments panel for `comment` grants in the embed layout. | T-03, W-10 |

### 7.7 VPS and remote hosting

Needs: base Phase 3.

**R1: a daemon on a server.** Exit: `boardd` runs on a Linux server under systemd, published on the tailnet, with nightly backups and a tested restore. A phone and the omarchy machine co-edit a board hosted there.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| R-01 | Server install guide and unit | engine | Install script and systemd unit for a headless host, with the shared listener published by Tailscale Serve. | B3-03, B3-11 |
| R-02 | Backup timer and restore drill | engine | systemd timer for `board backup` with retention. Run a restore drill onto a second host and record it. | B0-11 |
| R-03 | Health and metrics hookup | engine | Point the owner's existing monitoring at `/v2/health` and `/v2/metrics`. Alert on daemon down and on write errors. | B3-09 |
| R-04 | Scoped agent grants for remote agents | engine | An agent on another machine uses a labelled `edit` grant over the shared listener with the same CLI. | B3-02, B3-07 |

**R2: boards across machines.** Exit: `machine/board` opens from any local client through the local daemon, an outage on the link loses no acknowledged edit, and a board can be moved between hosts.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| R-05 | Daemon remotes | engine | The local daemon proxies sessions for `machine/board` to a configured remote daemon over a pluggable link. Because v2 has acks and resume, a link that drops frames is safe. | B2-03, B3-02 |
| R-06 | Tailnet link (default) | engine | A `wss` link to the remote's shared listener using a stored grant. | R-05 |
| R-07 | Remote boards in listings | engine | `board list` and the viewer's board list include configured remotes with their reachability. | R-05 |
| R-08 | `board push` and `board pull` | engine | Copy a board with its images, snapshots and comments to or from another host. The copy gets a new epoch. | R-05 |
| R-09 | SSH stdio link | engine | A link for hosts off the tailnet, replacing the bridge's ssh fallback. | R-05 |

### 7.8 Closing the migration

Exit: one protocol, one store, one daemon build per host, and no client older than the daemon's minimum.

| ID | Title | Repo | Description | Depends on |
|---|---|---|---|---|
| X-01 | Remove the v1 adapter and REST shim | engine | Delete v1 WebSocket and REST compatibility once Herdr, Android and the Mac app are on v2. | H-07, A-01, M-11 |
| X-02 | Remove old state folders after a grace period | engine | After a release with no rollbacks, `board doctor` offers to archive `~/.local/state/herdr-draw` and `agent-boards-mobile`. | X-01 |
| X-03 | Rename the repo and packages | engine | Apply the names chosen in D1 across repo, packages, service and CLI, with aliases for one release. | X-01 |
| X-04 | Architecture board refresh | engine | Regenerate the "Inside Agent Boards" board from the new design, built by an agent through the new CLI as an acceptance exercise. | X-01 |

---

## 8. Risks and open decisions

### 8.1 Risks

| # | Risk | Effect | Mitigation |
|---|---|---|---|
| 1 | The server's field-level merge disagrees with what a real Excalidraw editor expects in some case (bound text metrics, arrow bindings, groups) | Visual glitches or bounce-back | The conformance suite runs against the real stock editor from Phase 2. Derived fields are listed once and excluded from editor ops. |
| 2 | ExcalidrawZ runs its own Excalidraw fork (0.18 plus about 185 commits) with extra element types | The shared binding behaves differently in the Mac app | Binding uses the public API only. Unknown types pass through. M-10 tests against the fork's bundle. |
| 3 | Herdr's mod runtime is slow and restricted | The `client` package may not run there as written | H-01 checks this right after B2-05, before the package's shape hardens. |
| 4 | The v1 adapter lingers | Two protocols to maintain, and the old bugs stay reachable | Section 7.8 is a tracked phase. Each client's migration item names the adapter as temporary. |
| 5 | Seven surfaces, one maintainer | The base slips again while clients get features | Feature freeze until Phase 2 exits. The Mac app and T3 embed are explicitly last. |
| 6 | Bun as a long-running daemon with a native renderer | Crashes or leaks take sync down | Supervisor restart, renderer in a worker, memory metric and budget, CI on Linux. |
| 7 | Database corruption or a full disk | Lost boards | Ack only after commit. On a write error the daemon goes read-only and tells clients. Scheduled backups and a restore drill. |
| 8 | Share links leak through chat logs or screenshots | Unwanted access | Roles, per-link revoke, expiry, fragment exchange, tailnet-only by default, links printed once. |
| 9 | Upstream ExcalidrawZ declines the hook, or AI code can't be excluded by a flag | The fork stays costly to maintain | M1 decides with evidence before any fork work. Options (b) and (c) remove the fork. |
| 10 | Migration converts a board wrongly | Damaged content | The importer keeps originals, has a dry run, and compares rendered output before and after for every board. |
| 11 | Estimates are optimistic | The earlier plan budgeted 2 to 4 weeks for this core and it was skipped | Phases have exit criteria, not dates. Phase 0 and 1 deliver value alone (reproducible, durable) even if later phases slip. |
| 12 | An Excalidraw version bump changes element shapes | Clients on different editor versions disagree | One pinned version in the monorepo. A bump is a release with the fixture suite as gate. Unknown fields are preserved. |

### 8.2 Open decisions for the owner

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Names: platform, repo, daemon, CLI, package scope | `agent-boards` / `boardd` / `board`; keep `excalidraw` and `herdr-draw` | Use the new names with the old ones as aliases for one release. Rename last (X-03). |
| D2 | Herdr mod location | Separate repo; or `apps/herdr` in the monorepo | Separate for now. Revisit after H1. |
| D3 | Package hosting | Private GitHub Packages; public repo with release assets | Private packages unless the owner wants the platform public. |
| D4 | Network exposure of the shared listener | Tailnet only; public internet | Tailnet only. Public access needs accounts and rate limits, which are out of scope. |
| D5 | Mac client shape | (a) ExcalidrawZ fork with hide-AI flag; (b) thin shell around the web viewer; (c) PWA only | Decide after the M1 spike. Default to (a) only if the flag touches about ten upstream files or fewer. |
| D6 | Where boards live | A daemon per machine with remotes; or one home server for everything | A daemon per machine, plus one always-on server for boards meant to be shared. Boards move explicitly (R-08). |
| D7 | Herdr undo | Server-side stack per client; local history in the mod | Server-side per client. Less code in the slow runtime. |
| D8 | Same-field conflict policy | Later arrival wins; humans beat agents | Later arrival wins, with the result flagged. Simple and predictable. |
| D9 | Retention | Tombstones 30 days, audit 90 days, resend dedupe 7 days | As listed. All configurable. |
| D10 | MCP server | Build in C2; skip | Defer until a shell-less agent is actually used. |
| D11 | Daemon packaging | Pinned Bun plus release directory; single compiled binary | Pinned Bun now. Revisit after the render worker split. |
| D12 | Feature freeze on clients until Phase 2 exits | Freeze; continue in parallel | Freeze. |
| D13 | Existing share links and APK 1.6 at the Phase 3 cutover | Reissue links and ship a new APK; keep the old gateway alive longer | Reissue. A-01 ships with B3-03. |
| D14 | Fate of the old AI-removal work in the fork | Keep as an archive branch; discard | Archive branch (M-01), then rebuild as a patch stack. |

