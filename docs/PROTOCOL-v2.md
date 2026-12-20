# Sync protocol v2

The engine's acknowledged, resumable sync protocol. Design and rationale: `docs/PLATFORM-PROPOSAL.md` section 2.3.
Types and validators: `src/protocol/v2.ts` (messages) and `src/protocol/ops.ts` (ops), both exported from
`src/protocol/index.ts` for the engine and for clients. Tests: `test/protocol-v2.test.ts`.

## Contract freeze

Clients target release `v0.2.0` (commit `42065e9`), WebSocket protocol **2** and
[HTTP v2](HTTP-v2.md) agent API **1**. These numbers are independent of the SQLite schema.
Preserve board addresses, message and operation shapes, HTTP status codes, error and retry semantics,
revision and epoch guards, replay receipts, resume behavior and the engine-owned `board` command syntax.
Storage layout, rendering internals and help wording can change independently.

The [release fixture](../test/fixtures/v2-0.2.0.json) records Zod input shapes, limits, capabilities,
media types and CLI signatures. Run `bun test test/v2-contract.test.ts` for the focused check.
Use `bun test/support/v2-contract.ts` to inspect the current definitions. The fixture is a baseline,
not a schema to edit by hand. JSON Schema cannot capture all refinements or behavior. Run
`bun run check` and `bun run test:conformance` for the executable protocol and browser tests.

Review even additive differences against the released readers and writers. Keep the release fixture
intact and cover any approved extension with compatibility tests. A breaking change requires an
explicit decision and a new version of the affected interface. Do not restore V1 fallbacks.

## Transport

- JSON text frames over a WebSocket at `ws://<host>:<port>/v2` (same port and Host/Origin checks as the rest of the
  engine). `permessage-deflate` is on.
- Agents can send the same transaction body over HTTP `POST /v2/boards/<board>/tx` and get the `ack`/`nack` as the response
  body. Both paths go through one code path in the engine.
- Image bytes never travel in these messages (a `tx` whose element carries inline `customData.agentFile` is nacked
  `invalid`; upload the file first): elements carry `fileId`; `files` maps a fileId to `{hash, mime, size}`
  and the bytes are at `GET /b/<board>/files/<fileId>?v=<hash>`. A fileId can later point at new bytes (an upload
  with an existing `fileId`), so only the hash-keyed URL is cached immutable; the bare URL revalidates by ETag.
  A stale `v` returns 412 so the client cannot cache the wrong bytes.
- Each files row records the revision at which its fileId last pointed at new bytes: the commit that brought it, or
  for an upload its own atomic file revision. Unchanged uploads are a no-op. A delta's `files` names the files of its image elements plus every file
  re-pointed after `from` (a re-pointed id reaches clients even when no element changed); a snapshot names all of
  the board's files.

## Session

1. The client sends `hello` first. Anything else first is `error hello_required`; no `hello` within 10 s is
   `error unauthorized`. Both close the socket.
2. The server answers `welcome` (or `error protocol_unsupported {min, max}` and closes).
3. The client sends `sub` per board, optionally with `since {epoch, rev}`.
4. The server sends the board's state: a full `snapshot` (in parts), or one combined resume `delta`.
5. From then on: the client sends `tx`; it gets `ack` or `nack` for its own transactions and `delta` for everyone
   else's. Both sides send `ping` every 15 s and answer with `pong`.

Until the auth phase lands, `hello.token` is accepted and ignored and `welcome.role` is `owner`. Frames from one
session are handled in order: a `tx` sent right after its `sub` waits for the snapshot.

The session server (`src/sidecar/v2.ts`) and HTTP API both use the registry in `src/sidecar/boards.ts`. It publishes commits in revision order. Socket writers receive an acknowledgement and other subscribers receive deltas. A delivery failure after commit leaves SQLite authoritative.

## Messages

Every message is an object with a `type`. Board-scoped messages carry `board` (a board id:
`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`). Ids (client ids, tx ids, sessions, epochs) are 1-128 characters.

### Client to server

| `type` | Fields | Notes |
|---|---|---|
| `hello` | `protocol` (int), `client {id, kind, name?, version?}`, `token?`, `caps?` (up to 32 names) | `client.id` is stable per install; `kind` is lowercase (`web`, `herdr`, `cli`, ...). Known caps: `paints`, `server-undo`, `presence`; unknown caps are ignored. |
| `sub` | `board`, `since? {epoch, rev}` | Subscribe. |
| `unsub` | `board` | Stop receiving the board. |
| `tx` | `board`, `id`, `ops` (1-2000), `ifRev?`, `undoGroup?` | One atomic change. `id` is a client-generated UUID, reused verbatim on resend. |
| `presence` | `board`, `cursor? {x, y} \| null`, `selection?`, `editing?` (up to 1000 ids each), `viewport? {x, y, zoom} \| null` | Not stored, no revision. |
| `undo`, `redo` | `board` | Reverts (or re-applies) this client id's last step on the board; answered by `history`. Ignored unless the session was granted `server-undo`. See [Server undo](#server-undo). |
| `history.skip` | `board`, `direction` (`undo` or `redo`), `guard` | Explicitly discards one refused oversized step; answered by `history`. Requires the same board subscription and capability as `undo` and `redo`. |
| `ping`, `pong` | `t?` (number) | Keepalive. |

### Server to client

| `type` | Fields | Notes |
|---|---|---|
| `welcome` | `protocol`, `server {version, instance}`, `session`, `role` (`owner`/`edit`/`comment`/`view`), `caps` (the ones granted) | |
| `error` | `code`, `message`, `min?`, `max?`, `board?` | Connection-level; the server closes after it (codes below). |
| `snapshot` | `board`, `epoch`, `rev`, `part`, `parts`, `elements` (up to 500), `blocks`, `files`, `comments` | Full state in parts `1..parts`, sent in order. Apply when the last part arrives. `blocks`, `files` and `comments` come in part 1 (empty in later parts). |
| `delta` | `board`, `rev`, `from`, `tx {id, client, actor} \| null`, `elements`, `blocks` (`[{id, block \| null}]`), `files`, `comments` | A live delta is one transaction by someone else: `from = rev - 1`. A resume delta combines everything after `since.rev`: `from = since.rev`, `tx: null`. Deleted elements arrive as tombstones (`isDeleted: true`). |
| `ack` | `board`, `id`, `rev`, `results`, `elements`, `blocks`, `duplicate?` | The transaction is committed and on disk. `results`: one `{status, id, overwrote?}` per element touched, in op order. `elements`: the final state of every element it changed. `duplicate`: a resend; the stored ack, nothing applied again. |
| `nack` | `board`, `id`, `code`, `message`, `retryable`, `rev?` | Nothing was applied. |
| `presence` | `board`, `session`, `client`, presence fields, `left?` | Another session's presence; `left: true` drops it. |
| `camera` | `board`, shot fields | Agent-directed viewport move. Not stored. |
| `history` | `board`, `canUndo`, `canRedo`, `conflict?`, `error?`, `skip? {direction, guard}` | For `server-undo` sessions only. Sent after subscription, after each of the session's `tx` replies, and in answer to `undo`, `redo`, or `history.skip`. `skip` is offered when a step exceeds the size limit. `conflict` lists ids the undo or redo deleted after another client had changed them. |
| `ping`, `pong` | `t?` | |

### Ops (inside `tx`)

| `op` | Body | Rule |
|---|---|---|
| `create` | `element`: a complete Excalidraw element | `exists` if the id is live. |
| `set` | `id`, `fields`, `unset? [field]`, `base? {version, nonce}`, `clock? {version, nonce}` | Field merge: `base` equal to the stored clock is the fast path (`ok`, stored clock becomes `clock`); a stale or missing `base` merges onto the current element with a server clock (`rebased`). `fields` may not name `id`, `type`, `version`, `versionNonce`, `isDeleted` or server fields. `gone` on a tombstone, `missing` if unknown. A field another writer changed since `base` is listed in `overwrote`. `unset` removes fields (the removal marker, see below). |
| `delete` | `ids` | Tombstones; deleting a tombstone is a no-op. |
| `restore` | `ids` | Brings tombstones back. |
| `block.put` | `block {id, source, x, y, members}` | Creates or replaces a Mermaid block; its elements change in the same transaction. |
| `block.delete` | `id` | Removes a block. |
| `snapshot.save` | `name` (up to 200 characters) | Saves a named snapshot of the board as it stands after the ops before it. |

**Removing a field.** A `set` removes fields by listing them in `unset`.
A removal can't travel as a value: JSON drops `undefined`, and `null` is a real value for many fields (`frameId`, `link`, `roundness`, `boundElements`).

Rules:
- `unset` may not name protected fields, or a field that `fields` also names.
- A value of `undefined` in `fields` is refused.
- The resulting element must still be canonical, so removing a required field (such as `width` or `link`) gets `nack invalid`.
- A removal is a write like any other: it takes a field clock, counts for `overwrote`, and server undo puts the field back.

A transaction with no effective operations receives an ack at the current revision. The server retains its receipt for retries and sends no delta to peers.

Op statuses: `ok`, `rebased`, `noop`, `exists`, `gone`, `missing`. Later phases add `block.move`, `block.detach`,
`comment.*` and the coarse `replace`/`clear`/`import` (which will require `ifRev` or `force`); until then they are
unknown ops (`nack invalid`).

Any transaction may carry `ifRev`: if the board is no longer at that revision the answer is
`nack precondition_failed` with the current `rev`.

## Server undo

For clients with no local history (Herdr). A session that asks for `server-undo` in `hello` gets it in
`welcome.caps`; the engine (`src/sidecar/undo.ts`) then keeps an undo and a redo stack for it, keyed by board and
`client.id`. The engine releases the board queue as soon as all jobs finish and the last viewer or reviewer leaves.
Undo history survives separately for 15 minutes. Agent edits during that window still inform conflict checks
without extending the deadline. Archiving the board or restarting the engine clears its history.
After each successful subscription, use the returned `history` message to reset both buttons,
including after a resume with no changes. Expiry leaves the committed scene intact.

- Each `tx` from such a session pushes one step: its inverse, computed from the stored state before it applies
  (create ↔ delete, delete ↔ restore, a set back to the previous values of only the fields it named, a block back to
  its previous version or removed). `snapshot.save` and ops that changed nothing are not recorded. Consecutive
  transactions with the same `undoGroup` are one step. A new step clears the redo stack. At most 100 steps; the
  oldest is dropped.
- `undo` applies the top step as a new transaction from that client (a fresh tx id, the session's actor) and pushes
  its inverse onto the redo stack; `redo` mirrors it. The transaction has no client tx id, so every subscriber, the
  requester included, gets it as a `delta` (in revision order like any other); then the requester gets `history`.
  With nothing to undo or redo the answer is only `history`.
  A refused step returns `history.error` with the reason and unchanged stack flags. The engine retains the entire
  step and publishes no delta. A step must fit in one transaction (2,000 operations) and one delta (4 MiB). For a size refusal,
  `history.skip` in the reply supplies the direction and an opaque guard. Show the error and let the user
  choose whether to retry or skip. A normal retry recomputes the eligible operations, which may shrink after
  another writer's edits. Use distinct groups for independent edits and keep groups small.
- To skip, send a `history.skip` request with the board, direction and guard from that refusal. A valid skip
  removes just that top entry, leaving the opposite stack intact. The reply gives the current stack flags.
  The engine writes no transaction, makes no scene or revision change, and publishes no delta. A subsequent
  undo or redo can reach the next step in that direction.
- The guard belongs to the latest size refusal for that board and client id. It is valid only for that
  direction while the board revision and the client's history are unchanged. A mismatched, stale or replayed
  guard leaves both stacks intact and returns `history.error` and the current stack flags. An intervening
  edit may make the step applicable, so issue a normal undo or redo again before offering another skip.
  The web editor uses its local history.
- Undo reverts only that client's own edits. A set keeps only the fields this client was the last to set; ops on an
  element another client has since deleted are dropped; undoing a create or restore always deletes the element,
  even one another client has changed since (later arrival wins; its id is listed in `history.conflict`, decision
  eng-2xt.19.16); a delete is undone only while the tombstone is still this client's; a block op applies only while the block is as the step left it. The rest of the step still applies; a
  step with nothing left is used up without a transaction.

## Ordering guarantee

For each board a subscriber receives `ack`s and `delta`s in revision order. Each live message moves the board by
exactly one revision: the client's last known revision is `from` for the next `delta` and `rev - 1` for the next
`ack`. A gap (or an invalid message of a known type) means the client resubscribes with `since` its last applied
revision. A message type the client does not know is ignored, so a newer engine can add messages without breaking
older clients.

The originating client gets an `ack`, never a `delta`, for its own transaction, so there is nothing to recognise as
an echo. A `duplicate` ack (below) is the exception to the one-revision rule: it reports an old revision and does
not move the client's position.

## Resends

The engine remembers every committed transaction by `(board, client id, tx id)` for the retention window (default
7 days, config `tx_retention_days`). A `tx` resent with the same ids (after a lost ack, a reconnect or an engine
restart) is not applied again: the answer is the original `ack` (same `rev`, `results`, `elements` and `blocks`)
with `duplicate: true`, and no delta goes out. If a historical or HTTP receipt exceeds 4 MiB, the socket
returns the original ID and revision with `duplicate: true` and empty results, elements and blocks.
Resume supplies the current scene. Replaying the original HTTP request still returns the full receipt.
A nacked transaction was never applied, so its resend is applied
normally. After the window the ids are forgotten (the engine's hourly GC trims them, together with tombstones past
each board's horizon) and a resend is a new transaction.

## Resume

`sub {board, since: {epoch, rev}}`:

- Same epoch, and `rev` at or after the board's garbage-collection horizon: one resume `delta` with every element,
  tombstone and block whose `changedRev > rev` (possibly empty, `from = rev`, `rev` = current).
- Otherwise (new epoch, before the horizon, or `rev` ahead of the board), or when more than one snapshot part (500)
  of elements changed, or if the resume delta exceeds 4 MiB, send a full `snapshot`.
  Each part fits the UTF-8 frame budget. The first carries all metadata and may contain no elements.
  An individual element or the combined metadata must fit in one part.

Either way the session is subscribed from that point; live deltas continue from the delta's or snapshot's `rev`.
Deleted blocks arrive as `{id, block: null}`. The client applies the resume delta before resending its outbox.

## Errors

`error` codes (connection-level; the socket closes):

| Code | When |
|---|---|
| `protocol_unsupported` | `hello.protocol` outside `min..max`. |
| `bad_message` | Not JSON, or fails validation (the message says which field). A `tx` is checked as an envelope (board, id, `ifRev`, a non-empty `ops` list); invalid ops are a `nack invalid` for that tx, not a closed socket. |
| `too_large` | A frame over 4 MiB. |
| `hello_required` | A message before `hello`, or a second `hello`. |
| `unauthorized` | No `hello` within 10 s; later, a bad token. |
| `invalid_board` | A board that cannot exist (`board` names it). |
| `not_subscribed` | A board-scoped message for a board the session did not `sub`. |
| `backpressure` | The client is not reading fast enough. |
| `internal` | Engine failure. |

The close code is 4000 plus an HTTP-like status: 4400 `bad_message`/`hello_required`, 4401 `unauthorized`,
4404 `invalid_board` (a board whose saved scene cannot be loaded), 4409 `not_subscribed`, 4413 `too_large`,
4426 `protocol_unsupported`, 4429 `backpressure`, 4500 `internal`.

`nack` codes (per transaction; nothing applied):

| Code | Retryable | When |
|---|---|---|
| `invalid` | no | An op is invalid; the whole transaction is refused. |
| `too_large` | no | More than 2000 ops. |
| `precondition_failed` | no | `ifRev` does not match; `rev` has the current revision. Rebase, then send a new tx. |
| `not_found` | no | The board does not exist (for clients that may not create it). |
| `forbidden` | no | The session's role cannot make this change. |
| `unavailable` | yes | The engine cannot commit right now (e.g. shutting down). Resend the same tx id. |
| `internal` | yes | Unexpected failure. Resend the same tx id. |

## Limits

| Limit | Value |
|---|---|
| Message size | 4 MiB. For existing data only, a server snapshot can isolate one indivisible element or the first metadata section in a part up to 8 MiB. Larger items require HTTP export and repair. |
| Ops per transaction | 2000 |
| Elements per snapshot part | Up to 500, subject to the frame limit |
| Pending output per session | 64 MiB or 2,048 frames, whichever fills first, in addition to the socket buffer. Overflow closes the connection with 4429. |
| Stalled snapshot | Four ping intervals without a written frame or a decrease in buffered bytes close the connection with 4429 and release the snapshot. |
| Time to send `hello` | 10 s |
| Ping interval | 15 s |
| Id length | 128 characters |
| Resend dedupe window | 7 days (configurable) |
| Stored transactions | Each tx row keeps its ack (the full changed elements, needed to answer a resend with the same `duplicate` ack); rows are trimmed hourly once past the dedupe window, so storage grows with edits per week, not forever. The binding's 100 ms coalescing caps one editor at ~10 rows a second. |

## Client session

`client/session.ts` is the one client for this protocol; surfaces use it instead of writing socket code.
`new Session({url, board, client, since?, outbox?, ...callbacks}).start()` does:

- hello, then sub with `since` whenever it holds an epoch and revision
- chunked snapshots, applied once when every part has arrived
- resume deltas
- gap detection: a live delta or non-duplicate ack that does not start at the client's revision triggers a resubscribe from that revision, and live deltas are dropped until the answer arrives
- unknown message types are ignored and logged once per type (`onWarning`, default `console.warn`)
- resync backoff: resubscribes less than 60 s apart form a run. The first in a run is immediate, the next ones wait the reconnect backoff, and a sixth makes the session `incompatible` (the engine keeps sending what the client cannot apply), so version skew never loops on full snapshots
- pong replies, and a reconnect after two ping intervals of silence
- reconnect with exponential backoff and jitter (500 ms doubling to 15 s by default), reset after each successful sync
- queued transactions resent in order with their original ids after every sync

`invalid_board` and `unauthorized` halt the session, and `protocol_unsupported` makes it `incompatible`; none of these retry.

`session.status` is the standard status object:

- `state`: `connecting`, `syncing`, `live`, `pending`, `offline`, `conflict`, `read-only` or `incompatible`
- `board`, `epoch`, `rev`
- `pending`: the outbox size
- `role` and `server`
- `detail`: the reason for offline, incompatible or conflict
- `retryInMs`
- `storageError`: set while the outbox cannot write to its storage (queued edits may not survive a reload); cleared once the queue is empty and a write succeeds

The session is `live` only when the outbox is empty. Roles `view` and `comment` are `read-only`.
A non-retryable `precondition_failed` or `forbidden` nack is a `conflict` until `resolveConflict()`.
A retryable nack keeps the transaction queued and reconnects.
WebSocket, timers and randomness are injectable for tests.

### Outbox

`client/outbox.ts` holds the transactions waiting for an ack.
Writes are kept in memory by default.
For durable storage, call `Outbox.claim(storage, outboxKey(url, board), locks)` (or `Outbox.open(storage, key)` for
a fixed key) and pass the result as `outbox`; `close()` gives the slot up.
Storage backends, each keeping one record per queued transaction (added when queued, removed on ack; nothing
rewrites the whole queue):
- `FileStorage(dir)` from `client/outbox-file.ts`: a directory per outbox, one atomically written file per transaction
- `IndexedDbStorage()` from `client/outbox-idb.ts`: for browsers and web views
- `MemoryStorage`

Use `memoryLocks()` within one process. In a browser call `new IndexedDbStorage().claim(base)`.
Each document gets a fresh owner nonce even if another tab copied its session storage. IndexedDB serializes
acquisition and checks the nonce within every mutation and send. Slots with queued edits take priority.
After 15 seconds without renewal another document can claim the slot. The previous owner then loses access
and must reload. This works over plain HTTP.

Behaviour:
- **Order and ids:** the session reads and writes the queue synchronously. Storage keeps a copy, written in order.
- **Frame size:** the shared client rejects new transactions over 4 MiB before enqueueing. It measures the complete UTF-8 frame, reserving up to 25 bytes for an absent `ifRev` when storage guards replay. Split the edit and try again.
- **Older queues:** a persisted transaction that exceeds the limit at replay leaves the canvas and goes into recovery with reason `too_large`. Later transactions can continue. If recovery fails, the outbox blocks further writes until reload so surviving rows retain their original board epoch. A peer reporting a smaller frame limit stops automatic retries and leaves pending edits queued.
- **Replay:** after every sync, the queue is resent in order with the original ids. The engine's dedupe makes a resend of a committed transaction a `duplicate` ack, so an edit applies exactly once, even when its ack was lost or the app restarted.
- **Epoch change:** the queue remembers the epoch its edits were made against. If a sync lands on a different epoch, the edits are not replayed. They are saved as a recovery record, the queue is emptied, and `onRecovery` fires with where the record was saved (a file path, an IndexedDB key or a memory slot). Edits queued before the first sync, when the epoch is unknown, are replayed.
- **Cap:** 5,000 ops or 20 MB by default. An edit past the cap throws `OutboxFullError`, and the status turns `read-only`, with the reason in `detail`, until an ack makes room.
- **Key:** the outbox is keyed by engine URL and board, not by server instance, because the instance id changes on every engine restart and edits should survive that.
- **Tabs:** each tab claims its own slot (`<key>`, `<key>#2`, …), so two tabs on one board never overwrite each other's queue. A slot left by a closed tab is picked up, queue and all, by the next tab that claims it.

### Excalidraw binding

`client/excalidraw-binding.ts` connects an Excalidraw editor to a session using only the public imperative API: `getSceneElementsIncludingDeleted`, `getAppState`, `onChange`, `updateScene`, `getFiles` and `addFiles`.
To wire it up, spread `binding.handlers` into the session options, then call `binding.attach(session)`.

Local changes:
- Changes are coalesced: the first `onChange` starts a 100 ms window (`coalesceMs`), and at its end the editor is
  diffed against its baseline once, so each element's changes in the window become one op and a slider or a drag's
  rerouted arrows send about 10 transactions a second. A remote change, `stop()` and a nack flush the window first.
  Each capture produces one transaction:
  - `create` for new elements
  - `set` for changed fields only (and `unset` for removed ones), with `base` set to the engine's clock
  - `delete`
  - `restore` for undoing a delete
- The layout of bound text never goes out alone, because editors measure fonts differently.
- An element being drawn, dragged, resized or text-edited sends nothing until the gesture ends.
- An image's file is uploaded (`POST /b/<board>/files`) before the transaction that uses it.

Remote changes, from snapshots, deltas and acks:
- They go in through `updateScene` with `captureUpdate: "NEVER"`, so they never enter local undo.
- The client's own unacknowledged transactions (`session.pending`) are laid over them, so a remote patch never overwrites a pending edit or resurrects a pending delete.
- Remote changes to an element mid-gesture are held until the gesture ends.
- A snapshot deletes editor elements the board lacks, unless a pending create explains them.
- Missing image files are downloaded (`GET /b/<board>/files/<id>?v=<hash>`).
- Pending edits from a durable outbox show in a fresh editor before the first sync.

A key the editor drops goes out as `unset`; a pending removal is laid over remote changes like a pending field.

Rejected or unsendable edits never stay on screen as if saved: when the engine nacks a transaction (non-retryable),
an image upload fails, or the session cannot queue the transaction (a full outbox, a read-only board), the elements
it touched go back to the engine's state, with any other pending edits still laid over them; an element only that
edit created is removed. Upload and queue failures are also reported through `onError`.

Viewers request the `presence` capability. The engine forwards cursor, editing and selection state only to other
subscribers on the same board with that capability. It supplies the session identity and emits `left` on unsubscribe
or disconnect. The browser limits updates to 20 per second. Camera commands from the board REST endpoint reach
V2 subscribers. Neither presence nor camera changes advance the board revision.

### Transaction attribution and audit

`GET /v2/boards/<board>/log?after=0&limit=100` returns retained transactions in ascending revision order,
excluding `after`. The maximum page size is 1,000. Entries contain the board, revision, epoch, client, transaction
ID, actor, timestamp and operation counts. The log omits acknowledgement payloads and uses the transaction
retention window. Reading an unknown board returns 404 without creating it.

A web editor is a human actor. CLI and agent sessions are agent actors. The display name comes from hello,
falling back to the client kind. REST uses X-Actor-Name and X-Client-Id. For connected tailnet peers the
engine adds `actor.tailscale` when local Tailscale whois resolves the login. Lookups are asynchronous, bounded
and cached for one minute. A missing identity does not block editing. Attribution grants no permissions.

### Discussions

Snapshots include current threads and their ordered messages in `comments`. Deltas include each
changed thread or a deletion marker `{id, deleted:true}`. Thread targets are element IDs. Messages
carry their original server-assigned actor even after another editor changes the text.

The web comment panel sends `{epoch, version, requestId, ops, labels}` to
`/v2/boards/<board>/discussion` over WebSocket. This channel accepts discussion changes only.
`comment.put` supplies one thread with its messages, `comment.resolve` sets its resolved flag,
and `comment.delete` removes the thread. The engine compares the discussion version, commits
the changes in the board queue and advances the board revision once. A stale version returns
the current discussion with `conflict:true`. A size refusal returns `{review, rejected, error}`
only to the sender. Match `rejected` to the pending request ID, keep the draft and show the error.
Do not replay the rejected change automatically. The discussion version and board revision stay unchanged.

### HTTP bootstrap

GET `/v2/boards/<id>/snapshot` returns the complete board state (epoch,
revision, elements, blocks, file metadata and comments). The weak ETag
identifies the same epoch and revision across gzip and identity encodings.
Send it in If-None-Match for a 304. Subscribe on the socket with the
snapshot's epoch and revision in `since`. The resume delta includes edits
committed during bootstrap. A history change or expired revision causes a
full socket snapshot instead.
