import React from "react";

export function Header({
  children,
  onFit,
  onComments,
  onBack,
}: {
  children: React.ReactNode;
  onBack: () => void;
  onFit: () => void;
  onComments: () => void;
}) {
  return (
    <header>
      <button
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
      </button>
      <div className="title">
        {children}
        <small id="status" role="status" data-live="false">
          Connecting…
        </small>
      </div>
      <button type="button" className="tonal" title="Fit drawing" aria-label="Fit drawing" onClick={onFit}>
        <svg viewBox="0 0 24 24">
          <path d="M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5M8 8h8v8H8z" />
        </svg>
      </button>
      <button type="button" className="filled" aria-label="Comments" onClick={onComments}>
        <svg viewBox="0 0 24 24">
          <path d="M5 4h14q2 0 2 2v10q0 2-2 2h-8l-6 4v-4q-2 0-2-2V6q0-2 2-2ZM8 9h8m-8 4h5" />
        </svg>
        <span>Comments</span>
      </button>
    </header>
  );
}

export function Launch({ onSubmit }: { onSubmit: (raw: string) => boolean }) {
  const [invalid, setInvalid] = React.useState(false);
  return (
    <form
      className="launch"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        const input = e.currentTarget.querySelector("input")!;
        if (!onSubmit(input.value.trim())) {
          setInvalid(true);
          input.focus();
        }
      }}
    >
      <span className="logo" aria-hidden="true">
        <svg viewBox="0 0 24 24">
          <path d="M4 6q0-2 2-2h12q2 0 2 2v9q0 2-2 2h-6l-5 3v-3q-3 0-3-2zM8 9h8m-8 4h4" />
        </svg>
      </span>
      <h1>Agent Boards</h1>
      <p>Open a shared board link or paste one below. Connect to your tailnet first.</p>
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
        onInput={() => setInvalid(false)}
      />
      {invalid && (
        <div id="link-error" role="alert">
          Paste a board address ending in /b/ followed by its board ID.
        </div>
      )}
      <button type="submit">Open board</button>
    </form>
  );
}
