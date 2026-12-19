# Board HTTP v2

Use the engine origin, such as `http://127.0.0.1:3077` locally or
`http://omarchy.tail5d69e.ts.net:3077` on the tailnet. The viewer lives at
`/b/ID`. Everyone who can reach the listener can edit. Keep it on trusted
networks. Use JSON bodies with `Content-Type: application/json` and give
each writer a stable `X-Client-Id` for retry tracking.

## Create and edit a board

1. `GET /v2/boards` returns `boards` with ID, element and viewer counts, plus
   `archived` IDs. Pick an unused ID. `POST /v2/boards/guide` with `{}`
   creates it (201). Reads of unknown boards return 404.
2. Read `GET /v2/boards/guide/describe`. Keep its `epoch` and `rev` together.
   It also returns elements with agent shorthand, blocks, open comments and
   the last human edit time. Use `GET /v2/boards/guide/get?id=card` for one element.
3. Add the epoch as `ifEpoch` to the following body and post it to
   `/v2/boards/guide/add`. Add `dryRun: true` to preview without committing.
   The preview reports touched IDs and warnings at revision 0. Send the
   original body to commit revision 1.

```json
{"id":"insert-card","ifRev":0,"element":{"id":"card","type":"rectangle","x":20,"y":20,"width":120,"height":60}}
```

4. Post the next body with the same `ifEpoch` to `/v2/boards/guide/tx`.
   A transaction applies its canonical operations atomically. See the
   [operation reference](PROTOCOL-v2.md) for fields and outcomes.

```json
{"id":"move-card","ifRev":1,"ops":[{"op":"set","id":"card","fields":{"x":90}}]}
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
| `log?after=N` | Audit entries after revision N |

For a 409 precondition failure, read the current state and compare epochs.
Within one epoch, review changes since the original revision and reapply
only the intended fields. On a different epoch or `resync_required`, discard
the old cursor and read a fresh export. Equal revision numbers can refer to
different histories. Never retry stale destructive requests with `force`.
Invalid requests return 400. Agent errors include `code` and `message`.

## Other writes

Send a unique request `id` and both guards with each edit. POST `update`
with `target` and `fields`, `delete` with `target`, `arrange` with `moves`
containing id, x and y, or `block` with `target` and Mermaid `source`.
POST `snapshot` with `name` to save. POST `restore-snapshot` with `name`,
`clear`, or `replace` and `import` with `elements`, optional `blocks` and
`files`. These four destructive operations require both `ifEpoch` and `ifRev` from
the same read. For example, submit `{"id":"clear-1","ifEpoch":"E","ifRev":2}`
to `clear` after replacing E with the current epoch. An incomplete pair returns
409 `precondition_required`. Only use `force: true` for intentional unconditional writes. Upload image bytes to `POST /b/ID/files?fileId=F` before using
`image` with an image `element` referencing F.

`DELETE /v2/boards/ID` archives the board. `POST /v2/boards/ID/restore`
reactivates it under a new epoch. Neither is a named snapshot operation.

## Package entry points

Bun consumers can import `@abhirup-dev/excalidraw-engine/protocol` for
wire definitions, `/cli` for `runBoard`, `/session` for `Session`, `/outbox`
for durable edit coordination, `/outbox-file` or `/outbox-idb` for storage,
and `/excalidraw-binding` for the editor adapter. Use `/board-address` for
viewer paths. The [socket protocol](PROTOCOL-v2.md) describes live subscriptions.
