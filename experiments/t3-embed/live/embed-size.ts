// The sandbox reports its own viewport, not the parent's composer or
// header. Size against the screen, never against the content's own height.
export function sizeEmbed(stage: HTMLElement, toggle: HTMLButtonElement) {
  let compact = false;
  const touch = matchMedia("(pointer: coarse)");
  function resize() {
    const handheld = touch.matches || navigator.maxTouchPoints > 0;
    const available = handheld && screen.height > 0
      ? Math.max(240, Math.round(screen.height * 0.68))
      : 612;
    const normal = Math.min(612, available);
    const height = compact ? Math.max(212, Math.round(normal * 0.82)) : normal;
    stage.style.setProperty("--board-height", height + "px");
  }
  toggle.onclick = () => {
    compact = !compact;
    toggle.setAttribute("aria-pressed", String(compact));
    toggle.textContent = compact ? "Restore auto height" : "Compact height";
    resize();
  };
  resize();
  window.addEventListener("resize", resize);
  screen.orientation?.addEventListener("change", resize);
  touch.addEventListener("change", resize);
}
