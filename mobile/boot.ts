// Browser shims the viewer needs before Excalidraw starts. viewer.tsx imports this first.
//
// Fonts are self-hosted: the build copies Excalidraw's fonts to dist/fonts and the gateway serves them, so
// EXCALIDRAW_ASSET_PATH points at the site root. Excalidraw still appends an esm.sh fallback to every font's src
// list, and Chromium checks CSP for each listed source when the FontFace is created, so the viewer's
// `font-src 'self'` logged ~900 blocked loads per page even though the local copies load fine. Drop the fallback.
const globals = window as unknown as { EXCALIDRAW_ASSET_PATH?: string; inlineBoardFonts?: Record<string, string> };
globals.EXCALIDRAW_ASSET_PATH = "/";

const NativeFontFace = window.FontFace;
window.FontFace = class extends NativeFontFace {
  constructor(family: string, source: string | BufferSource, descriptors?: FontFaceDescriptors) {
    const local =
      typeof source === "string" ? source.split(/,\s*(?=url\()/).filter((src) => !src.includes("//esm.sh/")) : [];
    const fonts = globals.inlineBoardFonts;
    const embedded = fonts?.[family];
    const fallback = fonts && local.length ? "local(Arial)" : local.length ? local.join(", ") : source;
    super(family, embedded ? "url(" + embedded + ")" : fallback, descriptors);
  }
};

// Excalidraw listens for `unload`, which Chromium now blocks by default (a "Permissions policy violation" console
// error) and which disables the back/forward cache. `pagehide` is the supported equivalent.
for (const method of ["addEventListener", "removeEventListener"] as const) {
  const original = window[method].bind(window) as (type: string, ...rest: unknown[]) => void;
  (window as unknown as Record<string, unknown>)[method] = (type: string, ...rest: unknown[]) =>
    original(type === "unload" ? "pagehide" : type, ...rest);
}
