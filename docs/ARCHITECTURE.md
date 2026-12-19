# Architecture

How the engine is put together today, on `abhirup/base-platform`. The target design and its reasons are in
[PLATFORM-PROPOSAL.md](PLATFORM-PROPOSAL.md). The v2 wire protocol is in [PROTOCOL-v2.md](PROTOCOL-v2.md), and the
one-time move from v1 board files is in [IMPORT.md](IMPORT.md).

## Public integration boundary

The engine owns board behavior. A host and a board ID identify the same board with or without a viewer.
Clients use the engine APIs directly. Phase 3 adds one public `board` CLI for agents, with AXI output at the
CLI boundary and JSON on the wire. Legacy command names delegate to the same implementation and preserve
script output where needed. Herdr pane selection and launch stay local to Herdr. New integrations use the public
CLI or API and must not copy handlers or import private engine source paths.

## Modules and the boundary

```mermaid
flowchart LR
  subgraph standalone["Stands alone"]
    protocol["src/protocol<br/>element, op, block and v2 message types and checks"]
    core["src/core<br/>SQLite store, transactions, merge, blobs, ingest, export"]
  end
  legacy["src/legacy<br/>v1 board to canonical conversion"]
  board["src/board<br/>v1 Board model: shorthand, layout, Mermaid, renderer"]
  sidecar["src/sidecar<br/>the engine: HTTP, v1 and v2 sockets, Live boards, lock"]
  client["client/<br/>Session, Outbox, ExcalidrawBinding"]
  core --> protocol
  legacy --> core
  legacy --> board
  board --> core
  sidecar --> core
  sidecar --> legacy
  sidecar --> board
  client --> protocol
```

- `src/core` and `src/protocol` import nothing from `src/board`, `src/sidecar`, `src/legacy`, the clients or any HTTP
  code, directly or through another module. `test/import-boundary.test.ts` walks the imports and fails otherwise.
- HTTP lives in the sidecar. The board file routes are `src/sidecar/blob-routes.ts` and the v1 REST routes are
  `src/board/http.ts`, which the sidecar mounts.
- Converting v1 data (agent shorthand, inline images, saved snapshots) to canonical elements is `src/legacy/convert.ts`.
  Both `excalidraw import` and the engine's first open of a board that only the legacy folder has use it.

## Persistence

One SQLite database per store (`<store_dir>/boards.db`, WAL, `synchronous = FULL`) is the only place a board lives.
Image bytes are content-addressed files under `<store_dir>/blobs/`. One engine process owns the store at a time
through a SQLite ownership transaction on the sibling `<store_dir>.ownership.sqlite`. The
`<store_dir>/.engine.lock` file identifies its process. Import and restore acquire the same guard.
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

The daemon reads legacy scenes and any old review rows on first board load. No grants migrate.
The board list and editor share the API listener. Old `/boards/<id>` paths point to `/b/<id>`.

## Writes

Every change to a board runs in that board's queue (`Live.run` in `src/sidecar/boards.ts`), one at a time, whether it
comes from v1 or v2. Each commit is one SQLite transaction; changes bigger than 2,000 ops are split across several
transactions inside it (`applyChunked`). After the commit, every subscriber hears about it in revision order.

### v1 REST, legacy canvas commands and the v1 socket

```mermaid
sequenceDiagram
  participant A as Agent (CLI / REST) or v1 socket
  participant Q as Board queue (Live)
  participant M as Raw model (src/board Board)
  participant I as ingest + SDK convert
  participant S as Store (src/core)
  participant O as Subscribers
  A->>Q: write(job, author)
  Q->>M: job edits the raw model (shorthand, layout rules)
  Q->>I: changed elements and their dependents
  I-->>Q: ops (complete canonical elements)
  Q->>S: atomic: detach images to blobs, applyChunked
  S-->>Q: acks (rev, elements)
  Q->>O: v1 patch to mods, v2 delta to v2 sessions, export mirror
  Q->>M: project the touched elements back from the store
  Q-->>A: answer (after the commit)
```

- The raw model is a projection of the store. A generated label shows as its container's `label` (`rawView` in
  `src/board/shorthand.ts`) and images show inline. So agent shorthand behaves the same after a restart.
- If the job, the conversion or the commit fails, nothing is committed: the raw model is put back and the caller gets
  the error. Once the commit is in, nothing is put back. A failure after that rebuilds the raw model from the store.

### v2: the binding and Session over `/v2`

```mermaid
sequenceDiagram
  participant C as Client (Session + Outbox)
  participant V as V2Server (src/sidecar/v2.ts)
  participant Q as Board queue (Live)
  participant S as Store
  participant O as Others
  C->>V: tx {id, ops, ifRev?}
  V->>Q: v2Transact
  Q->>S: applyTx: validate, dedupe (client, id), field-clock merge, conflict flags
  S-->>Q: ack
  Q->>O: delta to other v2 sessions, v1 patch to mods, export mirror
  Q->>Q: adopt: project into the raw model
  Q-->>V: ack or nack
  V-->>C: send result to origin
```

- Ops are complete canonical elements (`create`, `set` with `unset`, `delete`, `restore`, block and snapshot ops).
  WebSocket transactions accept canonical ops. The v2 HTTP API also accepts shorthand, derives ops against a separate projection and runs them through the same queue. Dry runs roll back before publication.
- With the `server-undo` cap, the queue records each transaction's inverse per client. `undo` and `redo` commit
  like any other transaction.
- V2 rejects inline `customData.agentFile`. Upload bytes to `POST /b/<board>/files` first and reference the returned fileId. Duplicate acknowledgements clear pending edits without replacing newer elements.

## Reads

- **v2 subscribe:** a `sub` with a usable `since` (same epoch, after the GC horizon, not ahead) gets one resume delta
  when at most 500 elements changed. It includes tombstones, block and comment changes and updated file references. Larger or incompatible resumes get
  a snapshot in parts of up to 500 elements. Image bytes are never sent inline; the client fetches them from
  `GET /b/<board>/files/<id>?v=<hash>`, which can be cached immutably.
- **v1 socket (mods):** on subscribe, a `scene` of the canonical elements with images inline (plus Herdr
  paints when wanted), then a `patch` per commit.
- **v1 REST:** reads the raw model, the projection above. Arrows get `start`/`end` from their bindings (`readView`).
  A board that only the legacy folder has is imported first (`Boards.open`).
- **CLI `excalidraw export`:** reads the store read-only and writes a portable `.excalidraw` file. The export mirror
  writes the same files in the background after commits.

### Direct web boards

The engine page at `/b/<board>` uses `mobile/web-board.ts` to attach the Excalidraw binding to a v2 session on
`/v2`. Each tab claims an IndexedDB outbox slot. Image bytes travel over the file routes. The discussion socket
uses `/v2/boards/<board>/discussion` and rejects scene subscriptions and drawing operations.
The Mac bridge and same-origin embeds share the browser session in `client/browser-session.ts`.
Sandboxed embeds link to the editor on the engine origin so it can store drafts.

### Compatibility paths and retirement

| Remaining path | Current consumers | Removal issue |
| --- | --- | --- |
| v1 socket and `client/sync.js` | Previously installed bridges, cached viewers and legacy tests | eng-2xt.18.1 |
| v1 Writer history alongside per-session v2 undo | Legacy mod clients | eng-2xt.18.1 |
| Shorthand REST projection and inline image frames alongside canonical elements and blobs | CLI and v1 subscribers, using the shared helpers in `src/core/media.ts` | eng-2xt.18.1 |
| Legacy board files alongside SQLite | First-open import and offline repair | eng-2xt.18.2 |

### Package entry points

Use the installed `board` executable for automation, or import `runBoard` from
`@abhirup-dev/excalidraw-engine/cli` for an in-process Bun command. The package root and
`/protocol` expose wire types and validators. Browser clients can import `/session`,
`/board-address`, `/outbox`, `/outbox-idb`, `/contents` and `/excalidraw-binding`.
File-backed outboxes use `/outbox-file` in Bun. The engine owns storage and mutation handlers.

The compatibility inventory comes from the Herdr checkout's source and tests. It still uses
`/canvas/{camera,color,edit,editor,motion,protocol,scene,types}.ts`, `/sidecar/{boards,main,save}.ts`,
`/board/cli.ts` and `/board/media.ts`. The media alias now resolves to the shared implementation.
Existing web and experimental client imports under `/client` remain available by their exact filenames,
including sync.js and annotations. These existing paths are migration aids. New integrations use the
public entry points above. Package exports deliberately exclude SQLite, internal handlers and test modules.

Schema 6 records each named snapshot's image file IDs and hashes in
`snapshot_files`. These references retain the original bytes across uploads
and blob collection. Replacing a snapshot replaces its references. Older
snapshots only recorded IDs, so migration pins the mapping available at
upgrade. Earlier overwritten bytes cannot be reconstructed from an ID alone.
