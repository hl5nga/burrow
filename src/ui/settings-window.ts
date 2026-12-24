import { onLocaleChange, t } from "../i18n";
import { el } from "./dom";
import { openOnly, registerOverlay } from "./overlays";

export const PAGES = [
  "general",
  "appearance",
  "connections",
  "shortcuts",
  "guardrails",
  "ai",
] as const;
export type PageId = (typeof PAGES)[number];

export interface SettingsPage {
  readonly element: HTMLElement;
  /** The page became visible. */
  show(): void | Promise<void>;
  /** Another page was picked, or (`closing`) the window closed. */
  hide?(closing: boolean): void;
}

/** ⌘,: everything that can be set up, one page at a time. */
export class SettingsWindow {
  private readonly overlay = el("div", "settings-overlay");
  private readonly box = el("div", "settings-window");
  private readonly nav = el("nav", "settings-nav");
  private readonly content = el("div", "settings-content");
  private readonly done = el("button", "btn ghost settings-done");
  private readonly tabs = new Map<PageId, HTMLButtonElement>();
  private readonly pages = new Map<PageId, SettingsPage>();
  private current: PageId = "general";
  private closers: (() => void)[] = [];
  private previous: HTMLElement | null = null;

  constructor(private readonly focusTerminal: () => void) {
    this.box.setAttribute("role", "dialog");
    for (const id of PAGES) {
      const tab = el("button", "settings-tab");
      tab.type = "button";
      tab.addEventListener("click", () => this.select(id));
      this.tabs.set(id, tab);
      this.nav.append(tab);
    }
    this.done.type = "button";
    this.done.addEventListener("click", () => this.close());
    this.nav.append(this.done);
    this.box.append(this.nav, this.content);
    this.overlay.append(this.box);
    this.overlay.tabIndex = -1;
    this.overlay.hidden = true;
    document.body.append(this.overlay);
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented) {
        e.preventDefault();
        this.close();
      }
    });
    registerOverlay(this);
    onLocaleChange(() => this.retranslate());
    this.retranslate();
  }

  private retranslate() {
    for (const [id, tab] of this.tabs) tab.textContent = t(`settings.pages.${id}`);
    this.done.textContent = t("settings.close");
    this.box.setAttribute("aria-label", t("settings.title"));
  }

  add(id: PageId, page: SettingsPage) {
    this.pages.set(id, page);
    page.element.hidden = true;
    this.content.append(page.element);
  }

  get isOpen() {
    return !this.overlay.hidden;
  }

  isShowing(page: PageId) {
    return this.isOpen && this.current === page;
  }

  /** Opens (or switches to) `page`; `onClose` runs once, when the window closes. */
  open(page: PageId = this.current, onClose?: () => void) {
    if (!this.isOpen) {
      openOnly(this);
      this.previous = document.activeElement as HTMLElement | null;
      this.overlay.hidden = false;
    }
    if (onClose) this.closers.push(onClose);
    this.select(page);
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  private select(id: PageId) {
    if (id !== this.current) this.pages.get(this.current)?.hide?.(false);
    this.current = id;
    for (const [key, tab] of this.tabs) tab.classList.toggle("active", key === id);
    for (const [key, page] of this.pages) page.element.hidden = key !== id;
    // First, so a page can then move focus to its own field.
    this.overlay.focus();
    void this.pages.get(id)?.show();
  }

  close() {
    this.shut(true);
  }

  dismiss() {
    this.shut(false);
  }

  private shut(handBack: boolean) {
    if (!this.isOpen) return;
    this.pages.get(this.current)?.hide?.(true);
    this.overlay.hidden = true;
    const closers = this.closers.splice(0);
    if (handBack) this.handBack();
    for (const closed of closers) closed();
  }

  /** Focus returns once the key that closed the window is up, so its tail
   * can't land in the shell. */
  private handBack() {
    const previous = this.previous;
    let done = false;
    const back = () => {
      if (done) return;
      done = true;
      window.removeEventListener("keyup", back, true);
      const at = document.activeElement;
      // Something else took focus in the meantime: leave it there.
      if (at && at !== document.body && !this.overlay.contains(at)) return;
      if (previous?.isConnected && previous !== document.body) previous.focus();
      else this.focusTerminal();
    };
    window.addEventListener("keyup", back, true);
    window.setTimeout(back, 300);
  }
}
