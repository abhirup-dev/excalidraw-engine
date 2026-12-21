# Board HTTP v2

[Contract frozen at v0.2.0](PROTOCOL-v2.md#contract-freeze) · WebSocket protocol 2 · Agent API 1.

Use the engine origin, such as `http://127.0.0.1:3077` locally or
`http://board-host.example.ts.net:3077` on the tailnet. The viewer lives at
`/b/ID`. Everyone who can reach the listener can edit. Keep it on trusted
networks. Use JSON bodies with `Content-Type: application/json` and give
each writer a stable `X-Client-Id` for retry tracking.

Check `GET /v2/health` before using the shorthand commands below. Require
`service: "herdr-draw-sidecar"`, protocol range covering 2 and `agentApi >= 1`.
An older engine can accept a destructive command without returning the
shorthand receipt the CLI expects. Stop before sending any edits in that case.

## Create and edit a board

1. `GET /v2/boards` returns `boards` with ID, element and viewer counts, plus
   `archived` IDs. Both the list and board `status` count live canonical elements,
   including generated labels and excluding deleted elements. A rectangle with
   a generated label counts as two even when `describe` folds it into one row.
   Add `?include=activity` for `rev`, `openComments` (unresolved threads), `updatedAt`
   (including lifecycle changes) and `lastEditedAt` (current revision, including comments).
   Times are Unix milliseconds. A null edit time means no retained transaction for that revision.
   Pick an unused ID. `POST /v2/boards/guide` with `{}`
   creates it (201). Reads of unknown boards return 404.
2. Read `GET /v2/boards/guide/describe`. Keep its `epoch` and `rev` together.
   It also returns elements with agent shorthand, blocks, open comments and
   the last human edit time. Use `GET /v2/boards/guide/get?id=card` for one element.
3. Replace `E` with the epoch from describe and post the following body to
   `/v2/boards/guide/add`. Add `dryRun: true` to preview without committing.
   The preview reports touched IDs and warnings at revision 0. Send the
   original body to commit revision 1.

```json
{"id":"insert-card","ifEpoch":"E","ifRev":0,"element":{"id":"card","type":"rectangle","x":20,"y":20,"width":120,"height":60}}
```

4. Post the next body with the same `ifEpoch` to `/v2/boards/guide/tx`.
   A transaction applies its canonical operations atomically. See the
   [operation reference](PROTOCOL-v2.md) for fields and outcomes.

```json
{"id":"move-card","ifEpoch":"E","ifRev":1,"ops":[{"op":"set","id":"card","fields":{"x":90}}]}
```

The receipt includes `board`, `epoch`, `rev`, transaction `id`, `results`,
changed `elements`, `touched` IDs and `warnings`. The move returns revision 2.
Retry a lost response with the same client and transaction ID within the
deduplication window. A replay returns `duplicate: true`. Use a fresh ID
for a revised request. An operation that changes nothing can keep the same revision.

## Read, resume and recover

All paths below are relative to `/v2/boards/ID/`.

| GET | Response |
| --- | --- |
| `status` | Revision, epoch, engine build, counts and connected sessions |
| `snapshot` | Canonical elements, blocks, file references and comments. Supports gzip and conditional GET with ETag (304). |
| `export?portable=1` | Canonical scene with inline file dictionary for transport |
| `changes?since=N&epoch=E` | Changes since N, including tombstones |
| `wait?since=N&epoch=E&timeout=30000` | Changes or `timedOut: true` after at most 60000 ms |
| `comments` | All current discussion threads, including resolved threads, with `board`, `epoch` and `rev` |
| `search` | Matching shorthand elements and count |
| `blocks` or `blocks?target=ID` | All diagram blocks or a single block with its source |
| `snapshots` or `snapshots?name=NAME` | Named snapshot summaries or one saved scene |
| `log?after=N` | Audit entries after revision N |

For a 409 precondition failure, read the current state and compare epochs.
Within one epoch, review changes since the original revision and reapply
only the intended fields. On a different epoch or `resync_required`, discard
the old cursor and read a fresh export. Equal revision numbers can refer to
different histories. Never retry stale destructive requests with `force`.
Invalid requests return 400. Agent errors include `code` and `message`.

## Check or render a scene

`POST /v2/boards/guide/capture` with `{}` checks the entire live scene without a viewer.
Choose at most one scope. Use `elementIds` (an array of IDs with bound labels included
automatically), `groupId`, `frameId`, or a rectangular `region` in board coordinates.
Add `format` to render the same revision. Images support light or dark themes and
PNG supports scale 1–4.

```json
{"region":{"x":0,"y":0,"width":240,"height":120},"format":"png","scale":2}
```

The result includes `board`, `epoch`, `rev`, element `count`, `bounds` and `findings`.
Each finding gives a code, element ID and detail. Checks cover missing image data
and references, text and frame clipping, label fit and overlapping unrotated text.
Intentional clipping can trigger a finding. Review the render for visual quality.
When requested, `image.data` contains base64 PNG or SVG markup. Renderer warnings
are independent of geometry findings. Empty scopes omit the image.

## Start or reply to a comment

Use `POST comment` with `{"target":"box","text":"Check spacing","ifEpoch":"E"}`
to start a thread on an existing element. A missing or deleted target returns 404.
The response has the same fields as a reply, with a new thread ID.

Read `GET comments` to get the thread ID and current epoch. Send
`POST reply` with `{"thread":"T","text":"Updated the diagram.","ifEpoch":"E"}`,
using that thread ID and epoch. Set `X-Actor-Name` to show a name on the
reply. The response contains `board`, `epoch`, the committed `rev`,
`thread` and the new `message` ID.

A reply appends to the current thread, including a resolved thread, and
leaves its resolution as it was. A missing thread returns 404. A stale
epoch returns 409 `precondition_failed`. Each successful POST appends
a message. If the response is lost, read the thread before retrying.

## Other writes

Send a unique request `id` with each edit. Any HTTP edit with `ifRev`
must include `ifEpoch` from the same read. A revision-only guard returns
409 `precondition_required`. Ordinary edits accept an epoch-only guard
or can omit both guards. POST `update`
with `target` and `fields`, `delete` with `target`, `arrange` with `moves`
containing id, x and y, or `block` with `target` and Mermaid `source`.
POST `snapshot` with `name` to save. POST `restore-snapshot` with `name`,
`clear`, or `replace` and `import` with `elements`, optional `blocks` and
`files`. These four destructive operations require both `ifEpoch` and `ifRev` from
the same read or explicit `force: true` for an intentional unconditional write.
For example, submit `{"id":"clear-1","ifEpoch":"E","ifRev":2}` to `clear`
after replacing E with the current epoch. Upload image bytes to
`POST /b/ID/files?fileId=F` before using
`image` with an image `element` referencing F. HTTP 413 can mean the file exceeds the
upload limit or that adding its reference would exceed the snapshot metadata budget.
Read the response before retrying. The board revision and file mapping stay unchanged.

`DELETE /v2/boards/ID` archives the board. `POST /v2/boards/ID/restore`
reactivates it under a new epoch. Neither is a named snapshot operation.

## Shorthand edits and recovery

- `patch` applies `create`, `update` and `delete` arrays in order. Each update
  carries an element ID and either direct fields or a `set` object. Send
  `shorthand: true` for `created` and `updated` elements. With `append`, the
  same flag returns `created`. The request limit for `patch`, `append`,
  `replace` and `import` is 32 MiB including base64. Raw `tx` accepts at most
  2,000 operations and requires uploaded images.
- `block` accepts `put` (default), `move`, `detach` or `remove` as its
  `action`. Use `expectedSource` on put to guard against another edit.
  Detach keeps the drawing. Remove deletes its members.
- `clear` returns `cleared`. Saving a named snapshot reports a shorthand
  element count. Listing and restoring use stored counts, which can include
  generated labels. A duplicate receipt omits action-specific fields.
  Read the current state separately if needed.
- Supply guards from the revision you reviewed when writing via HTTP.
  If the response is lost, inspect the board before rerunning a CLI command.
  Each invocation generates a new request ID. A viewer's undo history belongs
  to its session and cannot be relied on to reverse another writer's edits.

## Package entry points

Bun consumers can import `@abhirup-dev/excalidraw-engine/protocol` for
wire definitions, `/cli` for `runBoard`, `/session` for `Session`, `/outbox`
for durable edit coordination, `/outbox-file` or `/outbox-idb` for storage,
and `/excalidraw-binding` for the editor adapter. Use `/board-address` for
viewer paths. The [socket protocol](PROTOCOL-v2.md) describes live subscriptions.
