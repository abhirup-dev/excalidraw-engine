# Autonomous run log (omarchy)

One entry per closed phase gate and whenever the run stops. Newest last. See `docs/AUTONOMOUS-RUN.md`.

## 2026-12-19 — Phase 0 gate (eng-2xt.1.16) passed

Base: `abhirup/base-platform` at 8beb7da.

Closed: eng-2xt.1.2 (Linux bring-up), 1.3 (CI, workflow staged), 1.4 (version stamp), 1.5 (lock + `daemon run`),
1.6 (systemd service; old unsupervised sidecar pid 5442 replaced), 1.7 (config file), 1.8 (backup/restore),
1.9 (`doctor`), 1.10 (shared fixture board), 1.11 (fresh-clone tests), 1.12 (README), 1.13 (Beads docs),
1.14 (plain-Tailscale addresses), 1.15 (browser smoke harness).

Evidence:
- Fresh HTTPS clone: `bun install && bun run check` 196 pass 0 fail; README steps verified verbatim.
- `excalidraw doctor`: service active+enabled, one engine, versions match (8beb7da), port 3077 owned by the engine.
  kill -9 of the engine: back in 1.5 s under systemd.
- `/health` and `excalidraw canvas status` report version 0.2.0-dev, git sha, startedAt.
- Mac snapshot (copy): backup → restore into a fresh state dir → 27/27 boards open with the source element counts;
  links.sqlite (comments) restored; scripts/verify-restore.ts.
- `http://omarchy:3077/` lists boards; browser smoke `--strict` passes against `http://100.66.99.67:3077/b/fixture-base`,
  `http://omarchy.tail5d69e.ts.net:3077/b/fixture-base` and `http://omarchy:3077/b/fixture-base` (0 console errors).

Decisions taken on defaults (needs-owner):
- eng-2xt.19.15: GitHub refuses `.github/workflows/` pushes (gh token has no `workflow` scope). The workflow is at
  `ci/github-actions.yml`; `bun run ci` is the CI gate until the owner runs `gh auth refresh -s workflow` and moves it.

Open blockers: none.

## 2026-12-19 — Phase 1 gate (eng-2xt.2.15) passed

Base: `abhirup/base-platform` at d46fe72.

Closed: eng-2xt.2.1 (protocol package), 2.2 (schema + migrations), 2.3 (transaction engine), 2.4 (clocks and
tombstones), 2.5 (field merge), 2.6 (ingest), 2.7 (derivation without full reconvert), 2.8 (blob store), 2.9 (lazy
paints), 2.10 (blocks and snapshots), 2.11 (v1 adapter on the persistent store), 2.12 (importer), 2.13 (export
mirror), 2.14 (render worker).

Evidence:
- Store holds only complete elements: every row of the live store (`~/.local/state/agent-boards/boards.db`) and of a
  store imported from a copy of the Mac snapshot (1814 elements, 27 boards, 4 snapshots) passes `storedProblems`
  (element validators, no `label`/`start`/`end`, no inline image): 0 problems.
- `rev` survives a restart: fixture-base at rev 5 before `systemctl --user restart agent-boards`, scene rev 5 after.
- Deletes are tombstones: the smoke's deleted elements are stored rows with `isDeleted: true` and a bumped clock
  (test/tx.test.ts, test/clock.test.ts cover the rules).
- `bun run ci`: 302 pass, 0 fail, through the v1 adapter; spike checks in test/v1-adapter.test.ts (editor arrow route
  kept across unrelated edits, restart and a fresh subscriber; z-order kept for a fresh subscriber before and after a
  restart).
- Migration: `excalidraw import --from <copy of Mac boards>` imported 27/27 boards with matching counts, a re-run
  skipped all 27, sources byte-identical. Rollback drill: store moved aside, the engine served the 27 untouched
  legacy files. docs/IMPORT.md.
- Browser smoke `--strict` against `http://omarchy.tail5d69e.ts.net:3077/b/fixture-base`: all passed, 0 console errors.

Notes:
- The engine now persists only to `<store_dir>` (default `~/.local/state/agent-boards`); `<boards_dir>` is read for
  boards not yet in the store and never written. The owner's boards in `~/.local/state/herdr-draw/boards` were left
  as they were. `excalidraw backup` includes the store (manifest v2).
- Test runs had created a stray `~/.local/state/agent-boards/boards.db` (test data only) before the store dir was
  isolated; it was removed before the service first used the store, and a test preload now prevents it.

Decisions taken on defaults (needs-owner): none new.

Open blockers: none.

## 2026-12-19 progress: Phase 2 (protocol v2 and the reference client)

Landed on `abhirup/base-platform`:

| Item | What | Merge |
|---|---|---|
| eng-2xt.3.10 | Per-client server undo | c967b0d |
| eng-2xt.3.5 | `client/session.ts`: connect, backoff, sub with since, gap detection, status object | 88af201 |
| eng-2xt.3.6 | `client/outbox.ts`: durable outbox (memory, file and IndexedDB storage), replay, cap, epoch recovery | 3515176 |
| eng-2xt.3.7 | `client/excalidraw-binding.ts`: editor to session, per-element deferral, remote apply outside undo | 1a71a79 |

`bun run ci` was green at each merge: 363, 379, 389 and 402 pass, 0 fail. CI on the branch is green through 3.10.

### Maintainability audit of Phases 0-1 (eng-2xt.2.19)

The Mac orchestrator audited 03d9369..b7d6280 and filed 15 findings, labelled `audit-finding`: eng-2xt.3.19-3.29, 4.15, 4.16, 5.9 and 5.10. The main ones:

- **3.19:** the v1 path still writes the old mutable Board model first and commits from a background diff loop.
  - REST answers before the commit.
  - Suspected race: a v2 commit during the loop's await can be overwritten by the stale v1 diff.
  - 3.8 (viewer on v2) now waits on it.
- **3.20:** the v1 op-by-op fallback drops failed ops silently.
- **3.28:** there is no explicit field-removal marker in the protocol.
- **3.26:** tests are not hermetic.

These come before further Phase 2 feature work.

Correction to the Phase 1 gate entry (eng-2xt.3.29): the migration evidence covers boards, elements and snapshots only.
- `links.sqlite` is deliberately not imported, since the owner decided against carrying tokens, superseding D13.
- Comments move into the store in eng-2xt.4.5.
- The schema's threads, messages, grants and clients tables are unused until then.

Other issues filed:
- eng-2xt.3.17: share the in-process engine test harness.
- eng-2xt.3.18: v2 tx stores inline image data.
- Decision eng-2xt.19.16 (needs-owner): should server undo of a create delete an element another client has since edited?

Open blockers: none.

## 2026-12-19 18:20 IST progress: Phase 2 audit findings

Landed on `abhirup/base-platform` since the last entry:

| Item | What | Merge |
|---|---|---|
| eng-2xt.3.19, 3.20 | v1 writes commit to the store in a per-board queue, all or nothing, with real authors | c183773 |
| eng-2xt.3.28 | `set` takes `unset` (field-removal marker) | 871ff4d |
| eng-2xt.3.31 | A failure after a commit rebuilds the raw model from the store; it never restores | 9e967da |
| eng-2xt.19.16 | Decision taken on the orchestrator's default: undo of a create always deletes; ids another client changed come back in `history.conflict` | 7fba925 |
| eng-2xt.3.30 | The v1 raw model is a projection of the store: agent shorthand works the same after a restart | baaa7b6 |

`bun run ci` was green at each merge (410, 414, 416, 416 and 420 pass). After 3.31 and 3.30 the service was restarted
and the strict browser smoke passed over the tailnet address.

CI on the branch: the run for c183773 failed on a race in the offline outbox test (it reopened the file outbox before
its saves landed). Later runs are green. The test is fixed in eng-2xt.3.40; the durability window behind it is
eng-2xt.3.36.

Filed: eng-2xt.3.39 (relabelling a container created without a size no longer grows it, a side effect of 3.30).

Next, in the orchestrator's order: 3.32-3.34 (before 3.8), then 3.26, 3.21, 3.22, 3.23, 3.27, 3.24, 3.25, 3.29 and the
rest of the findings.

Open blockers: none.

## 2026-12-19 correction: what earlier entries overstated (eng-2xt.3.29)

The Fable audit found that several earlier entries claim more than the evidence showed. Each claim is listed below with its status now.

| Entry | What it claimed | What was missing | Status now |
|---|---|---|---|
| Phase 1 gate, eng-2xt.2.11 (v1 adapter) | v1 boards run on the store | REST answered before the commit. A background diff loop could overwrite v2 commits. Failed ops were dropped silently. Shorthand broke after a restart. | Fixed: 3.19, 3.20, 3.31, 3.30 |
| Phase 1 gate (migration) | Board data migrates | `links.sqlite` (comments, share links) is deliberately not imported. Comments come in with 4.5. | As intended; see the correction above |
| eng-2xt.2.8 (blob store) | Images live in blobs | Blob GC exists (`BlobStore.gc`) but nothing schedules it, and references aren't counted across snapshots | Open: 5.9 |
| eng-2xt.1.8 (restore) | Restore works | No epoch rule: clients could resume across a restore | Fixed: 3.21 (restore rotates epochs) |
| Import (2.x) | Imports verified | Verification compared counts only. The engine's first open used a separate lenient path. | Fixed: 3.25 (one atomic path; compares ids, types and geometry) |
| eng-2xt.3.6 (outbox) | Epoch recovery | Tested only with fabricated epochs. A real epoch change (restore) was never exercised. | Real epochs exist since 3.21. An end-to-end check belongs in 3.11/3.12. |
| eng-2xt.3.5, 3.7 (Session, binding) | Reference client works | Nothing in the product uses it yet. Tests use a fake editor. Ids needed a secure context (`crypto.randomUUID`). | Ids fixed in 3.32 (`getRandomValues`). The real consumer and real-Excalidraw e2e are 3.8. |

Phase gates from here on name the evidence (command and result) for each claim, and list anything still open.


## 2026-12-19 19:15 IST progress: Phase 2 audit findings, continued

Landed on `abhirup/base-platform` since the 18:20 entry:

| Item | What | Merge |
|---|---|---|
| eng-2xt.3.32 | The v2 client uses no secure-context APIs (the tailnet viewer is plain HTTP) | 254aa6a |
| eng-2xt.3.33 | The binding reverts edits that were refused or could not be sent | 4cad261 |
| eng-2xt.3.34 | The binding coalesces editor changes (100 ms) | 231c96b |
| eng-2xt.3.26 | Hermetic tests: a preload and one engine-process helper | 5126133 |
| eng-2xt.3.21 | Restore rotates epochs; a store-less backup over a store imports | 8f743bb |
| eng-2xt.3.22 | The single-instance lock lives in the store dir; a reused pid is stale | 4bcdb1f |
| eng-2xt.3.23 | File revisions; deltas name changed files; only hash-keyed file URLs are immutable | aeb2b89 |
| eng-2xt.3.27 | `src/core` and `src/protocol` stand alone (import-boundary test) | 243d488 |
| eng-2xt.3.24 | CLI reads open the store read-only and never migrate | 4d78f53 |
| eng-2xt.3.25 | One atomic import path for legacy data; imports verify content | 28843ae |

`bun run ci` was green at each merge (421 → 443 pass, 0 fail).
- After 3.32, 3.26, 3.22, 3.23, 3.27 and 3.25, the service was restarted and the strict browser smoke passed over the tailnet address.
- 3.23 applied migration 4 to the live store.
- CI on the branch is green through 28843ae.

Filed: eng-2xt.3.41 (the binding does not re-download a file id that points at new bytes).

The Mac orchestrator was unreachable at 19:07 IST. The 3.25 note (the first open of a legacy board is now atomic, and a bad element blocks that board's import) will be resent.

Next: 3.35-3.38, 4.15-4.18, 5.9, 3.17, 3.18, then 3.8.

Open blockers: none.

## 2026-12-19 · Phase 2 exit (eng-2xt.3.14)

Closed after the last checkpoint: 3.29, 3.35–3.37, 3.39, 3.17, 3.18, 3.42, 3.8, 3.38, 3.9, 3.11–3.13, 3.43 and 3.41.
Direct web pages use v2 (50ea05e). The source guard checks the viewer and binding entry point for legacy sync
and confirmation logic. Strict Chromium smoke on the plain HTTP tailnet origin at 456340b confirmed two v2
subscriptions, a mouse drag reaching the daemon and peer, shared cursor and selection, and a camera shot on both pages.
The local gate passed 460 tests. The two-process fixture sequence with a CLI agent passed offline replay and concurrent
edits (a014db0, Actions 50499442621). The 1,000-board run verified 8,579 acknowledged creates after 50 SIGKILLs
during active writes, with zero missing. A real backup restore recovered the old-epoch outbox. The Mac activated
the workflow at 08ae72c (Actions 50499318900). Nightly scheduling starts on the default branch.
No open Phase 2 implementation blockers or new owner decisions. The independent audit belongs to the Mac orchestrator.

## 2026-12-19 · Step 3 audit (eng-2xt.3.16)

Two independent Codex Sol reviews examined a440d29. The regression reviewer sent three isolated reproductions
before its final report was interrupted. The maintainability reviewer independently confirmed those failure
modes. Compared with 03d9369, which scheduled legacy saves, the new shared write queue waits for an atomic
commit. The direct viewer now runs one v2 session. The crash test covers acknowledged creates. It cannot
establish that unsent browser edits survive storage failure or that a reconnected viewer shows the latest edit.

- Reproduced (4.19–4.23): cloned tabs overwrite offline edits, a failed recovery can replay old edits after
  restore, an old acknowledgement regresses the viewer, deleted or unbound labels persist in the old model,
  and a metadata revision leaves a gap for legacy subscribers.
- Code review (4.24–4.27): publish image replacements at a real revision, exclude concurrent writers during
  maintenance and stale lock takeover, and isolate failures when notifying subscribers.
- Verification (4.28): malformed geometry timed out on Mac Bun 1.4.2. Verify on pinned 1.5.0. The Mac review
  passed 86 focused tests and two isolated recovery tests. Its full outbox suite lacked fake-indexeddb.
- Step 4 exit depends on 4.19–4.28. Follow-ups 4.29–4.34 cover legacy errors, shared review handling,
  package exports, mobile type checks, workflow duplication and documentation.

## Phase 3 exit — 2026-12-19

At 3a6f87d all 12 board doctor checks passed after service restart, including
one engine on port 3077 and shared identity over localhost and plain tailnet
HTTP. The gateway and grant store are retired. An existing links.sqlite can
still supply legacy review comments read-only. No token or auth work.

The v2 CLI and HTTP API use the board commit queue with actor attribution.
The fresh-agent skill trial (061cede) exercised dry-run at revision 0,
a stale --if-rev rejection and recovery preserving another writer's fill.
The Mac confirmed fixture-base at revision 69 describes in 22 lines / 1002
bytes with unchanged JSON. Release dry run 50506800173 verified packaging,
installation and rollback at 4f8f5da. Publication was skipped.

The audit fixes include tab isolation, restore quarantine, replay-safe acks,
label deletion, file revisions, exclusive maintenance and failed subscriber
isolation. On disposable tailnet engines strict Chromium smoke had zero
console or request errors and two independent browsers plus CLI converged
through reorder, undo, offline edit, concurrent write and reconnect.
Local CI passed all 469 tests. No new owner decisions or Phase 3 blockers.

## 2026-12-19 · Step 4 independent audit (eng-2xt.4.14)

Both Sol reviewers examined f86f20c. The functional gate passed, but this build is not release-ready.
The comparisons against 03d9369 and a440d29 support the shared commit queue and the fixes for duplicate
acks, generated labels, subscriber isolation and maintenance locks. The engine's public CLI works headlessly.
Legacy aliases still dispatch through separate mutation handlers.

- 4.38–40 cover accidental board creation, incompatible bare apply/arrange commands and duplicate command logic.
- 4.41–44 cover rollback, service registration and restore. Correction to the release evidence above:
  the CI smoke checked a symlink switch to the same package with service control disabled. A previous engine
  rejected the upgraded schema. Failed restore left the replacement installed, with the original set aside.
  A separate restore picked up newer legacy comments from the destination.
- 4.45–50 cover lossy portable imports, stale history and edits across board epochs, image snapshot restore,
  quiet waits, abandoned outboxes and stale comment sessions. A stale clear succeeded after unarchive.
- 4.51–55 cover CLI guidance, errors, package consumers, HTTP documentation and stale images in legacy viewers.

Step 5 exit waits on 4.38–50, 4.53 and 4.55. The other three are tracked follow-ups.
The reviewers ran 33 and 184 focused tests respectively, with potential overlap, on Mac Bun 1.4.2.
Mobile typings were missing in the review clone. Verify the quiet wait on pinned Bun 1.5.0.

## Phase 4 desktop exit — 2026-12-19

Integration tested at `1cd7306`. Phase 4 covers eng-2xt.5.1–5, 5.9–13 and the desktop gate 5.7.
The Phase 3 audit follow-ups 4.38–55 are implemented. The staged release consumer checked 38 exports,
startup failure and rollback outside the checkout (Actions 50514629478, no publication).
The live store's schema 5 backup upgraded to 7 in isolation with identical element JSON, a clean integrity
check and no foreign-key errors. Snapshots from before schema 6 can only pin bytes still available at upgrade.

Three runs of `CONFORMANCE_HOST=omarchy.tail5d69e.ts.net bun test/e2e/benchmark.ts` in Chromium on
the 2,402-element OSI fixture used a fresh engine and browser per run. Durations are milliseconds.

| Run | Cold to live | Warm to live | Ordinary paint p95 | Queued paint p95 |
| --- | ---: | ---: | ---: | ---: |
| 1 | 1895 | 967 | 63 | 127 |
| 2 | 2016 | 963 | 71 | 142 |
| 3 | 2040 | 982 | 59 | 127 |
| Budget | 4000 | 1000 | 150 | 150 |

`docs/benchmark.json` contains run 2, including all 20 ordinary edits and 20 edits demonstrably
queued behind a Mermaid write. The probe reads the marker pixel from the static canvas and waits one
more animation frame. It measures browser presentation, not physical display latency. Snapshot HTTP
body bytes fell from 68,558 to zero on warm validation (304), with 392 incoming socket payload bytes
at each open. A loaded machine could exceed the small warm and queued margins.

The local gate passed 496 tests. Strict tailnet smoke on a disposable fixture had no failed requests
or console errors. Two Chromium processes plus the CLI passed drag, text, reorder, delete, undo,
offline and concurrent edits and reconnect. The Capacitor socket test passed five consecutive runs.
No owner decisions are pending. Real-device measurement (5.6) remains deferred to the Android phase.
The independent exit audit (5.8) belongs to the Mac orchestrator.

## 2026-12-19 · Phase 4 acceptance withheld

5.8 Mac review and two independent Sol medium priority audits at 1cd7306 (90ffa22 evidence only) withheld acceptance despite green CI and conformance. Reproduced unsafe retries and recovery (.14–15), image and backup failures (.16–18,.20–21), stale HTTP guards (.19), browser startup/order divergence (.22–23), and portable import size mismatch (.24). Follow-ups cover undo lifetime, activation, interrupted restore, and edited warm measurements (.25–28). Shared engine commands remain the integration point. Legacy CLI HTTP compatibility and discussion sockets still use separate transports. Existing warm evidence covers unchanged boards only.

## 2026-12-19 · Exit audit remediation and desktop checks

The additional checks below supersede the initial Phase 4 timing evidence. The
original measurements remain in the history at 90ffa22. The live service stays
on that version pending independent review. No publication or tag was made.

- 1da2b87, 799283c and 7f1065e protect empty transaction receipts, epoch
  guards and abandoned edits. The delayed-send case also exercises the server
  revision guard when a newer edit wins after the recovered send starts.
- b83dc17, 567b03c, 086ef97, 1c34428 and 12c01af cover backup versus collection,
  file-only edits, named image mappings, expired uploads and overlapping paths.
  2454c3b adds restart refusal after a killed restore. Recovery remains manual
  and is documented in IMPORT.md.
- acee62f and d12ee3f cover a cached scene rejected on subscribe and nonadjacent
  label binding. Both failed before their fixes in tailnet Chromium. The final
  optimized repair includes the next element after the container and its
  binding component. The combined conformance sequence passed after optimization.
- 95e6b1f round-trips a 4,690,248-byte raster. The portable JSON cap is 32 MiB.
  dc53d33 reports history on subscription after idle eviction. e0a0970 restores
  a compatible selection on activation failure. Release dry run 50518380379
  exercised both compatibility outcomes without publishing.

Run `CONFORMANCE_HOST=omarchy.tail5d69e.ts.net bun test/e2e/benchmark.ts --check`
after building the mobile viewer. Each invocation starts a disposable engine
and browser. The opt-in check exits nonzero for cold readiness over 4 s,
either warm readiness over 1 s or either peer p95 over 150 ms.

Readiness is the first browser animation frame with Live status and at least
2,400 scene elements, measured from navigation start. After an offline edit,
the frame must also contain `while-away` at x=137. This measures readiness,
not physical display latency. The original Playwright duration (`harnessMs`)
includes selector polling and reading transfer data. The peer test still
uses the marker pixel plus one animation frame, with 20 ordinary and 20
trace-confirmed queued samples per run.

| Run | Cold / warm / edited readiness (ms) | Cold / warm / edited harness (ms) | Ordinary / queued p95 (ms) |
| --- | --- | --- | --- |
| 1 | 1905 / 910 / 833 | 1969 / 957 / 921 | 67 / 126 |
| 2 | 1929 / 890 / 930 | 1999 / 995 / 970 | 75 / 146 |
| 3 | 1856 / 905 / 949 | 2002 / 997 / 988 | 72 / 130 |

All three final checks passed. Unchanged opens received HTTP 304 with zero
body bytes. Edited opens downloaded a fresh compressed snapshot (68,626 to
68,629 bytes, HTTP 200) and resumed on the socket. Incoming socket payload
was 392 bytes at each open. The edited case still transfers a full snapshot.

`benchmark.json` preserves final run 2. `benchmark-runs.csv` retains all series
and misses. The full-scene label repair reached 664 ms queued p95. Stages
edit, resume, static, fit and handshake introduce bounded repair, earlier
snapshot validation, asset revalidation, viewport and socket startup changes
respectively. These exploratory runs used harness time and sometimes exceeded
1 s warm or 150 ms queued. The live series adds browser readiness and the
value series requires the edited coordinate in that frame. Margins remain
small. Treat the checks as machine-specific results.

## 2026-12-19 · Desktop base sign-off (eng-2xt.5.8)

The Mac review and two independent Codex Sol reviews found 15 issues at the
initial exit. All 15 (eng-2xt.5.14–28) were addressed by the commits above
through `3079ea0b5f82d6705eb8415bb50c83d460b7e890`. The desktop gate passed.
The engine owns the shared CLI and board API. Client integrations can proceed
against that boundary. Real-device performance remains deferred to Android.

Omarchy validated the pre-activation archive at
`/home/abhirup/scratch/agent-boards/pre-3079ea0-R4Qror/before.tar.gz`
(SHA-256 `dd2792c597c76ecb6e89509fba20a5cfb164f31b6812a6e8898e306788b2d596`).
The clean clone passed 507 tests. GitHub Actions passed [CI](https://github.com/abhirup-dev/excalidraw-engine/actions/runs/50519261953)
and [board conformance](https://github.com/abhirup-dev/excalidraw-engine/actions/runs/50519262029).

Omarchy activated that exact revision. The operator compared all tables in
both directions across restart and verified schema 7, database integrity,
foreign keys and referenced image hashes. Doctor passed 14/14. Chromium opened
fixture-base without errors, changing only client registration. The strict
tailnet smoke test passed on a disposable board.

Independent Mac checks over plain Tailscale confirmed healthy build 3079ea0,
PID 2499510 and no import failures. The engine CLI and HTTP snapshot agreed
on fixture-base revision 69. The snapshot had 16 elements including four
bound labels, consistent with 12 objects in the CLI. No release or tag was
published. This log-only commit leaves the installed checkout at 3079ea0.
