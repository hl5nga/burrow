import type { AgentState } from "../terminal/agent-status";
import { getLocale, t } from "../i18n";
import { countByState } from "./statusbar-summary";

/** One agent or tmux window of the active tab, as the status bar shows it. */
export interface AgentItem {
  label: string;
  state: AgentState | "none";
  /** The host missed its last poll; this is what it showed before. */
  stale?: boolean;
  /** Set for a tmux window: where a click on its chip goes. */
  pane?: { profileId: string; paneId: string };
}

/** Order of the per-state counts when the chips don't fit. */
const SUMMARY_ORDER = ["waiting", "error", "working", "done", "unknown", "none"] as const;

/**
 * The status bar's agent chips: one per window while they fit, otherwise a
 * count per state. A chip goes straight to its tmux window; the last button
 * opens the dashboard.
 */
export class AgentBar {
  private items: AgentItem[] = [];
  private shown = "";

  constructor(
    private readonly element: HTMLElement,
    private readonly go: (pane: NonNullable<AgentItem["pane"]>) => void,
    private readonly openDashboard: () => void,
  ) {}

  update(items: AgentItem[]) {
    this.items = items;
    this.element.hidden = items.length === 0;
    this.fit();
  }

  /**
   * Draws the chips again only when something they depend on changed. This
   * runs after every screen scan, and a chip replaced between mouse down and
   * mouse up would lose the click.
   */
  fit() {
    const bar = this.element.parentElement!;
    const around = [...bar.children]
      .filter((c) => c !== this.element)
      .map((c) => ((c as HTMLElement).hidden ? "" : c.textContent));
    const signature = JSON.stringify([this.items, around, bar.clientWidth, getLocale()]);
    if (signature === this.shown) return;
    this.shown = signature;

    const stale = this.items.some((i) => i.stale);
    this.element.classList.remove("compact");
    this.element.replaceChildren(...this.items.map((i) => this.windowChip(i)), this.more());
    if (bar.scrollWidth <= bar.clientWidth) return;
    this.element.classList.add("compact");
    const counts = countByState(this.items, SUMMARY_ORDER);
    // Plain shells have nothing to report; counted only when there is nothing else.
    const agents = counts.filter((c) => c.state !== "none");
    this.element.replaceChildren(
      ...(agents.length ? agents : counts).map(({ state, count, labels }) => {
        const only = count === 1 ? this.items.find((i) => i.state === state) : undefined;
        return this.chip(state, String(count), labels.join(", "), stale, () => this.pick(only));
      }),
      this.more(),
    );
  }

  /** A window to go to, or the dashboard when there is no one window. */
  private pick(item: AgentItem | undefined) {
    if (item?.pane) this.go(item.pane);
    else this.openDashboard();
  }

  private windowChip(item: AgentItem) {
    const hint = item.stale
      ? t("agents.stale")
      : item.pane
        ? t("agents.goToWindow", { name: item.label })
        : t("statusbar.agentsDashboard");
    return this.chip(item.state, item.label, hint, !!item.stale, () => this.pick(item));
  }

  private chip(state: string, text: string, title: string, stale: boolean, run: () => void) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = `agent-chip ${state}${stale ? " stale" : ""}`;
    chip.title = title;
    const mark = document.createElement("span");
    // On the filled "waiting" chip the mark sits directly on the orange.
    mark.className = `agent-chip-dot state-mark ${state}`;
    chip.append(mark, document.createTextNode(text));
    chip.addEventListener("click", run);
    return chip;
  }

  private more() {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "agent-more";
    more.textContent = "⋯";
    more.title = t("statusbar.agentsDashboard");
    more.addEventListener("click", () => this.openDashboard());
    return more;
  }
}
