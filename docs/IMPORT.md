# Importing Excalidraw scenes and recovering a restore

For a single portable scene use `board import scene.excalidraw --board NAME --if-epoch E --if-rev REV`.
The CLI accepts top-level blocks or Excalidraw's herdrDraw.blocks and validates
raster attachments before replacing the scene. Use `board export --board NAME --json`
to include the bytes. HTTP clients opt in with `GET /v2/boards/NAME/export?portable=1`.
The default HTTP export carries file metadata only.

Portable import and replace requests accept up to 32 MiB of JSON including
base64 data and metadata. Each raster is limited to 16 MiB before encoding.
A request over the JSON limit returns HTTP 413 (`too_large`) without replacing
the board. Ordinary transaction messages retain the 4 MiB limit.

### Interrupted restore

A restore writes `<store_dir>.restore-pending.json`
beside the store before moving state. Startup and maintenance refuse to open
the store while this journal remains. A crash may have happened on either
side of the last recorded rename.

Stop the supervisor and keep the engine stopped. Copy the journal and all
listed paths to a safe location first. To return to the previous state,
work through `moves` in reverse order, including the SQLite sidecars.

- If `saved` exists, move any replacement at `path` aside and rename the
  saved pre-restore original back to `path`.
- If `existed` was false, move any new `path` aside.
- If `existed` was true and `saved` is absent, leave the original in place.
  If both are absent or the original cannot be identified, keep the journal
  and recover a verified backup into separate directories.

Verify the original paths together before moving the journal aside. Then
restart and check `board doctor`. Retry the restore only from a verified archive.
