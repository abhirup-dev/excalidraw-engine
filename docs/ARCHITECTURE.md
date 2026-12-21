# Agent Boards engine

A host and a board ID identify a board. The engine owns the [HTTP API](HTTP-v2.md), [socket protocol](PROTOCOL-v2.md) and `board` CLI. Agents can work headlessly. Clients share the engine contract and own their host UI.

## Modules and the boundary

```mermaid
flowchart LR
  subgraph standalone["Stands alone"]
    protocol["src/protocol<br/>element, op, block and v2 message types and checks"]
    core["src/core<br/>SQLite store, transactions, merge, blobs, ingest, export"]
  end
  board["src/board<br/>shorthand, layout, Mermaid, renderer"]
  sidecar["src/sidecar<br/>the engine: V2 HTTP and sockets, Live boards, lock"]
  client["client/<br/>Session, Outbox, ExcalidrawBinding"]
  core --> protocol
  board --> core
  sidecar --> core
  sidecar --> board
  client --> protocol
```

- `src/core` and `src/protocol` import nothing from `src/board`, `src/sidecar`, the clients or any HTTP
  code, directly or through another module. `test/import-boundary.test.ts` walks the imports and fails otherwise.
- The sidecar routes board operations to `src/sidecar/agent-api.ts` and file operations to `src/sidecar/blob-routes.ts`.

## Persistence

One SQLite database per store (`<store_dir>/boards.db`, WAL, `synchronous = FULL`) is the only place a board lives.
Image bytes are content-addressed files under `<store_dir>/blobs/`. One engine process owns the store at a time
through a SQLite ownership transaction on the sibling `<store_dir>.ownership.sqlite`. The
`<store_dir>/.engine.lock` file identifies its process. Restore acquires the same guard.
Ordinary CLI calls use HTTP. Offline export opens the store read-only.

| Table | Holds |
|---|---|
| `boards` | One row per board: `epoch` (a new history after a restore), `rev`, GC horizon |
| `elements` | Canonical elements keyed by `(board, id)`: JSON, clock, fractional index, the revision that last changed them, per-field clocks; tombstones until GC |
| `tx` | One row per committed transaction: client, tx id (dedupe), actor, ack (resend returns it) |
| `blocks` | Mermaid blocks: source, position, member element ids |
| `snapshots` | Named copies of a board's canonical elements and blocks |
| `blobs`, `files` | One row per image hash; a board's `fileId` mapped to a hash, with the revision it last changed |
| `meta` | The store's instance id |
| `threads`, `messages` | Authored discussions with targets, resolution, ordering and deletion revisions |
| `clients` | Last seen version and identity from each v2 hello |
| `grants` | Reserved, unused |

## Writes

```mermaid
flowchart LR
  CLI["board CLI"] --> HTTP["/v2/boards"]
  UI["Shared editor session"] --> WS["/v2"]
  HTTP --> Q["Per-board queue"]
  WS --> Q
  Q --> DB[("SQLite transaction")]
  DB --> Receipt["Receipt to caller"]
  DB --> Delta["Deltas to peers"]
  DB --> Mirror["Optional export"]
```

A queued shorthand command checks its receipt and revision before building a temporary Board.
It reads live elements and any required block or snapshot data in one SQLite read transaction.
The read ends before asynchronous layout starts. The command derives operations from the draft
and checks the original epoch and revision again at commit. The draft belongs to that command alone.
Direct editor transactions skip the draft entirely.

A rendering or delivery failure after commit cannot roll back an acknowledged edit.

The registry keeps a queue only while work is pending or viewers or reviewers are connected.
Read-only requests query SQLite directly. A streaming write joins the current queue after its body arrives,
with the original epoch guard. Only [server undo history](PROTOCOL-v2.md#server-undo) survives disconnect.

## Reads

- **v2 subscribe:** a `sub` with a usable `since` (same epoch, after the GC horizon, not ahead) gets one resume delta
  when at most 500 elements changed. It includes tombstones, block and comment changes and updated file references. Larger or incompatible resumes get
  a snapshot in parts of up to 500 elements. Image bytes are never sent inline; the client fetches them from
  `GET /b/<board>/files/<id>?v=<hash>`, which can be cached immutably.
- **CLI `excalidraw export`:** reads the store read-only and writes a portable `.excalidraw` file. The export mirror
  writes the same files in the background after commits.

### Direct web boards

The engine page at `/b/<board>` uses `client/web-board.ts` to attach the Excalidraw binding to a v2 session on
`/v2`. Each tab claims an IndexedDB outbox slot. Image bytes travel over the file routes. The discussion socket
uses `/v2/boards/<board>/discussion` and rejects scene subscriptions and drawing operations.
The browser and ExcalidrawZ live tabs load this same page. Both use `client/fit.ts`, `client/navigation.ts`
and `client/discussion.ts` for viewport, back actions and pending comment delivery. The Mac sidebar owns
tab selection and uses `client/native-bridge.ts` for native controls. Capacitor hooks stay in the viewer.
The separate Mac document adapter shares `client/browser-session.ts` but guards unsent local file edits before binding.
Sandboxed embeds link to the editor on the engine origin so it can store drafts.

### Package entry points

Use the installed `board` executable for automation, or import `runBoard` from
`@abhirup-dev/excalidraw-engine/cli` for an in-process Bun command. The package root and
`/protocol` expose wire types and validators. Browser clients can import `/session`,
`/board-address`, `/outbox`, `/outbox-idb`, `/contents` and `/excalidraw-binding`.
The live editor imports `/web-board`, `/fit`, `/navigation`, `/discussion` and `/native-bridge`. The host supplies its Excalidraw editor and restore function.
File-backed outboxes use `/outbox-file` in Bun. The engine owns storage and mutation handlers.

Schema 6 records each named snapshot's image file IDs and hashes in
`snapshot_files`. These references retain the original bytes across uploads
and blob collection. Replacing a snapshot replaces its references. Older
snapshots only recorded IDs, so migration pins the mapping available at
upgrade. Earlier overwritten bytes cannot be reconstructed from an ID alone.
