import React from "react";
import type { Recovery, SessionStatus } from "../client/session";
import { version } from "../package.json";

export const viewerVersion = process.env.AGENT_BOARDS_RELEASE_VERSION || version;
type Saved = Omit<Recovery, "location">;
type Props = { status?: SessionStatus; recoveries: () => Promise<Saved[]> };

function download(record: Saved, board: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([JSON.stringify(record)], { type: "application/json" }));
  a.download = board + "-recovery-" + Date.parse(record.savedAt) + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

export function SyncStatus({ status: s, recoveries }: Props) {
  const dialog = React.useRef<HTMLDialogElement>(null);
  const [records, setRecords] = React.useState<Saved[]>([]);
  const [error, setError] = React.useState("");
  const [open, setOpen] = React.useState(false);
  React.useEffect(() => {
    if (!open) return;
    let active = true;
    setError("");
    recoveries().then(
      (rows) => {
        if (active) setRecords(rows);
      },
      () => {
        if (active) setError("Could not read saved edits on this device.");
      },
    );
    return () => {
      active = false;
    };
  }, [open, recoveries, s?.epoch]);
  const state = s?.state ?? "connecting";
  const label = state === "pending" ? "Saving" : state[0].toUpperCase() + state.slice(1);
  const text = (s?.storageError ? "Storage error" : label) + (s?.pending ? " · " + s.pending + " pending" : "");
  return (
    <>
      <button
        className="sync-trigger"
        type="button"
        aria-haspopup="dialog"
        aria-label={"Sync details, " + text}
        onClick={() => {
          dialog.current?.showModal();
          setOpen(true);
        }}
      >
        <small role="status" id="status" data-saving={state === "pending" && !s?.storageError} data-live={state === "live" && !s?.storageError} title={s?.detail || text}>
          {text}
        </small>
      </button>
      <dialog
        className="sync-panel"
        ref={dialog}
        aria-labelledby="sync-heading"
        onClose={() => {
          setOpen(false);
          setRecords([]);
        }}
      >
        <form method="dialog">
          <h2 id="sync-heading">Board sync</h2>
          <button type="submit">Close</button>
        </form>
        <p>{text}</p>
        {state === "incompatible" && s?.detail?.includes("Update this app") && (
          <p>Check for a <a href="https://github.com/abhirup-dev/excalidraw-engine/releases" target="_blank" rel="noopener noreferrer">viewer update</a> before editing again.</p>
        )}
        {s?.storageError && <p role="alert">{s.storageError}</p>}
        {s?.detail && <p>{s.detail}</p>}
        <dl>
          <dt>Board revision</dt>
          <dd>{s?.rev ?? "Connecting"}</dd>
          <dt>Pending changes</dt>
          <dd>{s?.pending ?? 0}</dd>
          <dt>Last confirmed edit</dt>
          <dd title={s?.lastAck?.id}>{s?.lastAck ? "Revision " + s.lastAck.rev : "None this session"}</dd>
          <dt>Viewer</dt>
          <dd>{viewerVersion}</dd>
          <dt>Engine</dt>
          <dd>{s?.server?.version ?? "Unavailable"}</dd>
        </dl>
        <h3>Recovered edits</h3>
        {error || (records.length === 0 && <p>No saved copies for this board on this device.</p>)}
        {records.map((r, i) => (
          <div key={i}>
            <p>
              {new Date(r.savedAt).toLocaleString()} · {r.txs.length} {r.txs.length === 1 ? "change" : "changes"}
            </p>
            <button type="button" onClick={() => download(r, s?.board ?? "board")}>
              Download JSON
            </button>
          </div>
        ))}
      </dialog>
    </>
  );
}
