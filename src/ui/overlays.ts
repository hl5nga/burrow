/**
 * The app's overlays that sit over everything (command palette, agent
 * dashboard, settings, draft editor): one at a time, and Escape closes it even
 * when focus has fallen to the page. Confirm dialogs stack on top and aren't
 * part of this.
 */
export interface Overlay {
  readonly isOpen: boolean;
  /** Closed by the user: focus goes back where it was. */
  close(): void;
  /** Closed because another overlay is opening: focus is left alone. */
  dismiss(): void;
}

const overlays = new Set<Overlay>();

export function registerOverlay(overlay: Overlay) {
  overlays.add(overlay);
}

/** Call before showing `next`. */
export function openOnly(next: Overlay) {
  for (const other of overlays) if (other !== next && other.isOpen) other.dismiss();
}

export function watchEscape() {
  window.addEventListener("keydown", (e) => {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
    // Each overlay handles Escape while it has focus; this is for a lost focus
    // only, never for an Escape typed into the terminal or a field.
    if (e.target !== document.body || document.querySelector(".dialog-overlay")) return;
    const open = [...overlays].find((o) => o.isOpen);
    if (!open) return;
    e.preventDefault();
    open.close();
  });
}
