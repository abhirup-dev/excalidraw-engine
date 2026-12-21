import { nativeComments, registerShare } from "../client/native-bridge";
import React from "react";
import { parseBoardPath } from "../client/board-address";
import { recentBoards, updateRecent } from "./board-history";

export function Header({
  children,
  sync,
  url,
  onFit,
  onComments,
  onBack,
}: {
  children: React.ReactNode;
  sync: React.ReactNode;
  url: string;
  onBack: () => void;
  onFit: () => void;
  onComments: () => void;
}) {
  return (
    <header className={nativeComments ? "embedded" : undefined}>
      {!nativeComments && <button
        type="button"
        className="tonal"
        aria-label="Back"
        title="Back"
        onPointerDown={(e) => e.preventDefault()}
        onClick={onBack}
      >
        <svg viewBox="0 0 24 24">
          <path d="M20 12H4m7-7-7 7 7 7" />
        </svg>
      </button>}
      <div className="title">
        {children}
        {sync}
      </div>
      <button type="button" className="tonal" title="Fit drawing" aria-label="Fit drawing" onClick={onFit}>
        <svg viewBox="0 0 24 24">
          <path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5M8 8h8v8H8z" />
        </svg>
      </button>
      <ShareLink url={url} />
      {!nativeComments && <button type="button" className="filled" aria-label="Comments" onClick={onComments}>
        <svg viewBox="0 0 24 24">
          <path d="M5 4h14q2 0 2 2v10q0 2-2 2h-8l-6 4v-4q-2 0-2-2V6q0-2 2-2ZM8 9h8m-8 4h5" />
        </svg>
        <span>Comments</span>
      </button>}
    </header>
  );
}

export function Launch({ onSubmit, native, initial, needsBrowser }: {
  onSubmit: (raw: string) => boolean;
  native: boolean;
  initial: string;
  needsBrowser: (url: string) => boolean;
}) {
  const [recent, setRecent] = React.useState(() => native ? recentBoards() : []);
  const [invalid, setInvalid] = React.useState(!!initial && !parseBoardPath(initial));
  const [value, setValue] = React.useState(() => parseBoardPath(initial)?.url ?? "");
  const parsed = parseBoardPath(value.trim());
  const external = parsed && needsBrowser(parsed.url);
  return (
    <form
      className={native ? "launch android-home" : "launch"}
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        if (external) return;
        if (!onSubmit(value.trim())) {
          setInvalid(true);
          event.currentTarget.querySelector("input")?.focus();
        }
      }}
    >
      <span className="logo" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M4 6q0-2 2-2h12q2 0 2 2v9q0 2-2 2h-6l-5 3v-3q-3 0-3-2zM8 9h8m-8 4h4" />
        </svg>
      </span>
      <h1>Agent Boards</h1>
      <p>{native ? "Paste a board link or share one to Agent Boards from another app." : "Open a shared board link or paste one below. Connect to your tailnet first."}</p>
      <input
        type="url"
        inputMode="url"
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        placeholder="Paste board link"
        autoComplete="off"
        aria-label="Board link"
        required
        aria-invalid={invalid}
        aria-describedby={invalid ? "link-error" : undefined}
        value={value}
        onChange={event => { setValue(event.target.value); setInvalid(false); }}
      />
      {invalid && (
        <div id="link-error" role="alert">
          Paste a board address ending in /b/ followed by its board ID.
        </div>
      )}
      {external ? <>
        <p>This host requires a browser. Drafts saved in the app stay here.</p>
        <a className="external-board" href={parsed.url}>Open in browser</a>
      </> : <button type="submit">Open board</button>}
      {recent.length > 0 && <section className="recents">
        <h2>Recent boards</h2>
        {recent.map(({ board, url }) => (
          <div key={url}>
            <button type="button" onClick={() => {
              if (needsBrowser(url)) { setValue(url); setInvalid(false); }
              else onSubmit(url);
            }}>
              <strong>{board}</strong>
              <span>{new URL(url).host}</span>
            </button>
            <button type="button" aria-label={`Remove ${board} on ${new URL(url).host} from recents`}
              onClick={() => { updateRecent(url, true); setRecent(recent.filter(b => b.url !== url)); }}>×</button>
          </div>
        ))}
      </section>}
    </form>
  );
}

function ShareLink({ url }: { url: string }) {
  const panel = React.useRef<HTMLDialogElement>(null);
  const field = React.useRef<HTMLInputElement>(null);
  const [feedback, setFeedback] = React.useState("");
  const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
  const address = canonical && new URL(canonical).pathname === new URL(url).pathname ? canonical : url;
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(address).hostname);
  const select = React.useCallback(() => {
    field.current?.focus();
    field.current?.select();
  }, []);
  const toggle = React.useCallback(() => {
    const dialog = panel.current;
    if (!dialog) return false;
    if (dialog.open) dialog.close();
    else {
      setFeedback("");
      dialog.showModal();
      select();
    }
    return true;
  }, [select]);
  React.useEffect(() => registerShare(toggle), [toggle]);
  async function copy() {
    select();
    try {
      if (navigator.clipboard) await navigator.clipboard.writeText(address);
      else if (!document.execCommand("copy")) throw Error();
      setFeedback("Link copied");
    } catch {
      setFeedback("Use your device’s Copy command on the selected link.");
    }
  }
  return (
    <>
      <button
        type="button"
        className="tonal"
        aria-label="Share board"
        title="Share board"
        onClick={toggle}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 15V3m-5 5 5-5 5 5M5 12H3v9h18v-9h-2" />
        </svg>
      </button>
      <dialog className="sync-panel" ref={panel} aria-labelledby="share-heading">
        <form method="dialog">
          <h2 id="share-heading">Share board</h2>
          <button type="submit">Close</button>
        </form>
        <p>
          {local ? "This address works only on this device." : "Anyone who can reach this engine can edit this board."}
        </p>
        <input aria-label="Board address" ref={field} readOnly value={address} onClick={select} />
        <button type="button" onClick={copy}>
          Copy link
        </button>
        <p aria-live="polite">{feedback}</p>
      </dialog>
    </>
  );
}
