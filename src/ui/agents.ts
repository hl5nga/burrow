import type { AgentItem } from "./agent-bar";
import { FailureCounter } from "./failure-counter";
import { invoke } from "@tauri-apps/api/core";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import {
  AgentClassifier,
  SCAN_LINES,
  type AgentState,
  type ToolPatterns,
} from "../terminal/agent-status";
import type { HookEvent } from "../terminal/hook-events";
import { modelInfo, type ModelInfo } from "./agent-model";
import { notify } from "./notify-settings";
import type { StoredCommand } from "./command-validation";
import type { TabObserver, TabRef } from "./tabs";
import { t, onLocaleChange } from "../i18n";
import { openOnly, registerOverlay, type Overlay } from "./overlays";

/** Tier 1: an agent seen on a tab's own screen. */
interface TabAgent {
  tab: TabRef;
  tool: string;
  state: AgentState;
  since: number;
  /** The tool's process ended (shell prompt came back); scans no longer apply. */
  exited: boolean;
  /** It worked since it last finished, so the next "done" is news. */
  ran: boolean;
}

interface Pane {
  id: string;
  session: string;
  window: number;
  index: number;
  /** tmux's window name (renamed by the user, or defaulted to the command) — what shows in tmux's own status line. */
  windowName: string;
  command: string;
  active: boolean;
  screen: string;
  /** Claude Code's model and effort for this window, from its status-line hook. */
  model?: string | null;
  effort?: string | null;
  /** Git branch of the pane's folder. */
  branch?: string | null;
}

function paneLabel(pane: Pane): string {
  return pane.windowName || `pane ${pane.window}.${pane.index}`;
}

/** Tier 2: an agent in a pane of a remote tmux server. */
interface PaneAgent {
  profileId: string;
  pane: Pane;
  tool: string;
  state: AgentState;
  since: number;
  ran: boolean;
}

/** One line of the dashboard. */
interface Row {
  key: string;
  state: AgentState;
  name: string;
  where: string;
  since: number;
  model?: ModelInfo;
  open: () => void;
}

/** A dashboard line's elements, kept so a redraw changes only what differs. */
interface RowView {
  element: HTMLButtonElement;
  badge: HTMLElement;
  name: HTMLElement;
  model: HTMLElement;
  where: HTMLElement;
  time: HTMLElement;
}

/** A tmux pane a task can be sent to, with what is known about it right now. */
export interface AssignTarget {
  paneId: string;
  /** tmux window name (cpo, be, fe …). */
  windowName: string;
  session: string;
  /** "none": not a recognised AI agent (a plain shell, say). */
  state: AgentState | "none";
  toolLabel?: string;
  /** The agent runs with permission prompts off. */
  bypass: boolean;
}

type TmuxPanes = { state: "panes"; panes: Pane[] } | { state: "none" };

/** The tool id (agent-patterns.json) whose windows report a model. */
const CLAUDE_CODE = "claude-code";
const SCAN_DEBOUNCE_MS = 300;
const PANE_POLL_OPEN_MS = 5000;
const PANE_POLL_CLOSED_MS = 6000;
/** Failed polls in a row before a host's last seen windows are dropped. */
const PANE_POLL_GIVE_UP = 5;
/** A tab's screen must still read "done" after this long to count: the screen
 * is scanned while it is being drawn. */
const DONE_CONFIRM_MS = 3000;
/** Most urgent first. */
const DASHBOARD_ORDER: AgentState[] = ["waiting", "error", "done", "working", "unknown"];

function stateText(state: AgentState): string {
  return t(`agents.state.${state}`);
}

/** Which state a tab badge shows when several agents share a tab. */
const URGENCY: AgentState[] = ["waiting", "error", "working", "done", "unknown"];

/** Records work, and says whether this state ends it. */
function finished(agent: { ran: boolean }, state: AgentState): boolean {
  if (state === "working") agent.ran = true;
  if (state !== "done" || !agent.ran) return false;
  agent.ran = false;
  return true;
}

/** Writes only a changed text, so nothing is rebuilt under the user. */
function setText(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

function elapsed(since: number): string {
  const s = Math.floor((Date.now() - since) / 1000);
  if (s < 60) return t("agents.elapsedSeconds", { s: String(s) });
  const m = Math.floor(s / 60);
  return m < 60
    ? t("agents.elapsedMinutes", { m: String(m) })
    : t("agents.elapsedHoursMinutes", { h: String(Math.floor(m / 60)), m: String(m % 60) });
}

/**
 * Tracks AI CLIs and shows them in a dashboard (⌘⇧A).
 * Tier 1 reads each tab's own screen (debounced, bottom rows only, so it never
 * competes with typing). Tier 2 asks each SSH host's tmux server for all of its
 * panes over the side channel, so agents in background panes show up too.
 */
export class AgentMonitor implements Overlay, TabObserver {
  private classifier = new AgentClassifier({});
  private readonly agents = new Map<number, TabAgent>();
  /** Keyed by `${profileId} ${pane id}`. */
  private readonly panes = new Map<string, PaneAgent>();
  /** Every pane of the profile's tmux session, agent or not — for the status
   * bar summary, which shows plain (non-agent) panes too, unlike `panes`
   * above (agent panes only, used for badges/notifications/the dashboard). */
  private readonly allPanes = new Map<string, Pane[]>();
  private readonly failures = new FailureCounter(PANE_POLL_GIVE_UP);
  /** Hosts being asked right now. */
  private readonly polls = new Set<string>();
  /** One pending scan per tab: output keeps coming, the scan runs once per 300ms. */
  private readonly scans = new Map<number, number>();
  private readonly overlay = document.createElement("div");
  private readonly list = document.createElement("div");
  private readonly titleText = document.createElement("h3");
  private readonly closeHint = document.createElement("span");
  private readonly note = document.createElement("div");
  private tick = 0;
  private pollTimer = 0;
  private readonly updateListeners: (() => void)[] = [];
  private readonly rows = new Map<string, RowView>();
  private readonly modelHint = document.createElement("div");
  private readonly empty = document.createElement("div");
  /** True when something else reports this pane's completion (a task does). */
  completionClaimed: (profileId: string, paneId: string) => boolean = () => false;

  constructor(
    private readonly sshTabs: () => { profileId: string; tab: TabRef }[],
    /** Fires after every Tier 1/2 update, whether or not the dashboard is open —
     * lets a status-bar summary stay live without polling this class itself. */
    private readonly onUpdate: () => void = () => {},
  ) {
    this.overlay.className = "agents-overlay";
    this.overlay.hidden = true;
    const box = document.createElement("div");
    box.className = "agents";
    const head = document.createElement("div");
    head.className = "agents-head";
    this.closeHint.className = "kbd";
    head.append(this.titleText, this.closeHint);
    this.note.className = "agents-note";
    this.modelHint.className = "agents-note";
    this.empty.className = "agents-empty";
    box.append(head, this.list, this.note);
    this.overlay.append(box);
    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        this.close();
      }
    });
    this.overlay.tabIndex = -1;
    document.body.append(this.overlay);
    registerOverlay(this);
    // Set directly rather than through retranslate() below: that also calls
    // updateBadges(), which fires the onUpdate callback (main.ts's
    // updateAgentStatusBar) — main.ts calls `new AgentMonitor(...)` as
    // `const agents = new AgentMonitor(...)`, so invoking that callback
    // synchronously from inside this constructor reads `agents` before its
    // own assignment finishes (a TDZ crash). Nothing has panes/tabs to badge
    // yet at construction time anyway; the first real updateBadges() comes
    // from the load()/poll below, safely after construction returns.
    this.titleText.textContent = t("agents.title");
    this.closeHint.textContent = t("agents.closeHint");
    this.note.textContent = t("agents.note");
    void this.load();
    this.schedulePoll(PANE_POLL_CLOSED_MS);

    // Lives for the app's lifetime (a top-level singleton, see main.ts), so
    // this subscription is never unsubscribed — same as command-manager.ts.
    onLocaleChange(() => this.retranslate());
  }

  private retranslate() {
    this.titleText.textContent = t("agents.title");
    this.closeHint.textContent = t("agents.closeHint");
    this.note.textContent = t("agents.note");
    this.updateBadges();
    if (this.isOpen) this.render();
  }

  async load() {
    try {
      const file = await invoke<{ tools: Record<string, ToolPatterns> }>("store_get", {
        kind: "agent-patterns",
      });
      this.classifier = new AgentClassifier(file.tools);
    } catch {
      // Keep the empty classifier: no agents detected rather than a crash.
    }
  }

  get isOpen() {
    return !this.overlay.hidden;
  }

  toggle() {
    if (this.isOpen) this.close();
    else this.open();
  }

  open() {
    openOnly(this);
    this.overlay.hidden = false;
    this.render();
    this.overlay.focus();
    this.tick = window.setInterval(() => this.render(), 1000);
    this.schedulePoll(0);
  }

  close() {
    this.hide();
    this.sshTabs()
      .map((t) => t.tab)
      .concat([...this.agents.values()].map((a) => a.tab))
      .find((t) => t.isActive())
      ?.session()
      ?.focus();
  }

  /** Closed for another overlay: focus is its business. */
  dismiss() {
    this.hide();
  }

  private hide() {
    this.overlay.hidden = true;
    window.clearInterval(this.tick);
  }

  // ---------- Tier 1: the tab's own screen ----------

  onHookEvent(tab: TabRef, event: HookEvent) {
    if (event.type === "exec") {
      const tool = this.classifier.toolForCommand(event.cmd);
      if (tool) {
        this.setTab(tab, tool, "working");
      } else if (this.agents.get(tab.id)?.exited) {
        // Another command after the agent ended: the tab is no longer an agent.
        this.removeTab(tab);
      }
    } else if (event.type === "prompt") {
      const agent = this.agents.get(tab.id);
      if (agent && !agent.exited) {
        agent.exited = true;
        this.setTab(tab, agent.tool, event.exit === 0 ? "done" : "error");
      }
    }
  }

  onScreenChange(tab: TabRef) {
    if (this.agents.get(tab.id)?.exited || this.scans.has(tab.id)) return;
    this.scans.set(
      tab.id,
      window.setTimeout(() => this.scan(tab), SCAN_DEBOUNCE_MS),
    );
  }

  private scan(tab: TabRef) {
    this.scans.delete(tab.id);
    const agent = this.agents.get(tab.id);
    if (agent?.exited) return;
    const screen = tab.session()?.screenText(SCAN_LINES);
    if (screen === undefined) return;
    // No exec event named a tool (tmux, or a host without hooks): go by the screen.
    const tool = agent?.tool ?? this.classifier.detect(screen);
    if (!tool) return;
    this.setTab(tab, tool, this.classifier.classify(tool, screen));
  }

  onClosed(tab: TabRef) {
    this.removeTab(tab);
  }

  private removeTab(tab: TabRef) {
    window.clearTimeout(this.scans.get(tab.id));
    this.scans.delete(tab.id);
    this.agents.delete(tab.id);
    this.updateBadges();
    if (this.isOpen) this.render();
  }

  private setTab(tab: TabRef, tool: string, state: AgentState) {
    let agent = this.agents.get(tab.id);
    const before = agent?.state;
    if (!agent || agent.tool !== tool) {
      agent = { tab, tool, state, since: Date.now(), exited: false, ran: false };
      this.agents.set(tab.id, agent);
    } else if (state !== agent.state) {
      agent.state = state;
      agent.since = Date.now();
    }
    if (state === "working" && agent.exited) agent.exited = false;
    if (before === state) return;
    const done = finished(agent, state);
    // A tab attached to tmux shows one of the panes Tier 2 already reports.
    if (state === "waiting" && !this.hasPanes(tab)) {
      void this.notify("agents.notifyWaitingTitle", tool, tab.label(), () => tab.isActive());
    }
    if (done) this.announceTabDone(agent);
    this.updateBadges();
    if (this.isOpen) this.render();
  }

  private announceTabDone(agent: TabAgent) {
    const { tab, tool, since } = agent;
    window.setTimeout(() => {
      // Still the same "done": not a frame caught halfway, nor a closed tab.
      if (this.agents.get(tab.id) !== agent) return;
      if (agent.state !== "done" || agent.since !== since) return;
      if (!notify.agentDone || this.hasPanes(tab)) return;
      void this.notify("agents.notifyDoneTitle", tool, tab.label(), () => tab.isActive());
    }, DONE_CONFIRM_MS);
  }

  // ---------- Tier 2: remote tmux panes ----------

  private schedulePoll(delay: number) {
    window.clearTimeout(this.pollTimer);
    this.pollTimer = window.setTimeout(() => void this.poll(), delay);
  }

  private async poll() {
    const byProfile = new Map<string, TabRef[]>();
    for (const { profileId, tab } of this.sshTabs()) {
      byProfile.set(profileId, [...(byProfile.get(profileId) ?? []), tab]);
    }
    const sessions = await this.profileSessions();
    // Each host is asked on its own and nothing waits for the slowest one.
    for (const [profileId, tabs] of byProfile) {
      if (this.polls.has(profileId)) continue;
      this.polls.add(profileId);
      void this.pollHost(profileId, sessions.get(profileId), tabs).finally(() =>
        this.polls.delete(profileId),
      );
    }
    this.forgetClosed();
    this.updateBadges();
    if (this.isOpen) this.render();
    this.schedulePoll(this.isOpen ? PANE_POLL_OPEN_MS : PANE_POLL_CLOSED_MS);
  }

  private async pollHost(profileId: string, session: string | undefined, tabs: TabRef[]) {
    let result: TmuxPanes;
    try {
      result = await invoke<TmuxPanes>("tmux_panes", { profileId });
      this.failures.succeeded(profileId);
    } catch {
      // A missed poll keeps what was last seen (shown as stale); a host that
      // stays unreachable falls back to Tier 1.
      const giveUp = this.failures.failed(profileId);
      if (!giveUp) return this.changed();
      result = { state: "none" };
    }
    // The last tab may have closed while the host was answering.
    if (!this.isConnected(profileId)) return;
    const panes =
      result.state === "panes"
        ? // A profile with a tmux session only shows that session's panes, so
          // profiles for different projects on one host stay apart.
          result.panes.filter((p) => !session || p.session === session)
        : [];
    this.allPanes.set(profileId, panes);
    this.updatePanes(profileId, panes, tabs);
    this.changed();
  }

  private changed() {
    this.updateBadges();
    if (this.isOpen) this.render();
  }

  /** Drops what was known about hosts whose tabs are gone. */
  private forgetClosed() {
    for (const [key, agent] of this.panes) {
      if (!this.isConnected(agent.profileId)) this.panes.delete(key);
    }
    for (const profileId of this.allPanes.keys()) {
      if (!this.isConnected(profileId)) {
        this.allPanes.delete(profileId);
        this.failures.succeeded(profileId);
      }
    }
  }

  private async profileSessions(): Promise<Map<string, string>> {
    try {
      const file = await invoke<{ commands: StoredCommand[] }>("store_get", { kind: "commands" });
      return new Map(
        file.commands.flatMap((c) => (c.tmuxSession ? [[c.id, c.tmuxSession] as const] : [])),
      );
    } catch {
      return new Map();
    }
  }

  private updatePanes(profileId: string, panes: Pane[], tabs: TabRef[]) {
    const seen = new Set<string>();
    for (const pane of panes) {
      const screen = pane.screen.split("\n").slice(-SCAN_LINES).join("\n");
      const tool = this.classifier.toolForCommand(pane.command) ?? this.classifier.detect(screen);
      if (!tool) continue;
      const key = `${profileId} ${pane.id}`;
      seen.add(key);
      const state = this.classifier.classify(tool, screen);
      const old = this.panes.get(key);
      const changed = !old || old.state !== state || old.tool !== tool;
      const agent: PaneAgent = {
        profileId,
        pane,
        tool,
        state,
        since: changed ? Date.now() : old.since,
        ran: old?.tool === tool && old.ran,
      };
      this.panes.set(key, agent);
      const done = finished(agent, state);
      const where = `${tabs[0]?.label() ?? ""} › ${pane.session} › ${paneLabel(pane)}`;
      if (changed && state === "waiting") {
        void this.notify("agents.notifyWaitingTitle", tool, where, () => this.isOpen);
      }
      if (done && notify.agentDone && !this.completionClaimed(profileId, pane.id)) {
        void this.notify(
          "agents.notifyDoneTitle",
          tool,
          where,
          () =>
            this.isOpen ||
            this.sshTabs().some((t) => t.profileId === profileId && t.tab.isActive()),
        );
      }
    }
    for (const [key, agent] of this.panes) {
      if (agent.profileId === profileId && !seen.has(key)) this.panes.delete(key);
    }
  }

  private hasPanes(tab: TabRef) {
    const profile = this.sshTabs().find((t) => t.tab.id === tab.id)?.profileId;
    return !!profile && [...this.panes.values()].some((p) => p.profileId === profile);
  }

  /** Shows a tmux window in the profile's tab, the active one if it has it. */
  async goTo({ profileId, paneId }: { profileId: string; paneId: string }) {
    const tab =
      this.sshTabs().find((t) => t.profileId === profileId && t.tab.isActive()) ??
      this.sshTabs().find((t) => t.profileId === profileId);
    tab?.tab.select();
    try {
      await invoke("tmux_select_pane", { profileId, paneId });
    } catch {
      // The pane may have closed since the last poll.
    }
    this.schedulePoll(500);
  }

  // ---------- badges, notifications, dashboard ----------

  private updateBadges() {
    const ssh = this.sshTabs();
    const seen = new Set<number>();
    const all = [...ssh.map((t) => t.tab), ...[...this.agents.values()].map((a) => a.tab)];
    for (const tab of all) {
      if (seen.has(tab.id)) continue;
      seen.add(tab.id);
      const profile = ssh.find((t) => t.tab.id === tab.id)?.profileId;
      const states: { state: AgentState; tool: string }[] = [
        ...[...this.panes.values()].filter((p) => p.profileId === profile),
        ...(this.agents.has(tab.id) ? [this.agents.get(tab.id)!] : []),
      ];
      if (states.length === 0) {
        tab.setBadge(undefined);
        continue;
      }
      const top = URGENCY.find((u) => states.some((s) => s.state === u)) ?? "unknown";
      const count = states.filter((s) => s.state === top).length;
      const tool = this.classifier.label(states.find((s) => s.state === top)!.tool);
      tab.setBadge(
        top,
        `${tool} · ${stateText(top)}${count > 1 ? t("agents.countSuffix", { count: String(count) }) : ""}`,
      );
    }
    this.onUpdate();
    for (const fn of this.updateListeners) fn();
  }

  /** Runs after every pane update (same moments as the status bar refreshes). */
  addUpdateListener(fn: () => void) {
    this.updateListeners.push(fn);
  }

  /** Whether a tab is connected to the profile's host right now. */
  isConnected(profileId: string): boolean {
    return this.sshTabs().some((t) => t.profileId === profileId);
  }

  /** The state the last poll saw for a pane; undefined if it isn't a known agent. */
  stateOf(profileId: string, paneId: string): AgentState | undefined {
    return this.panes.get(`${profileId} ${paneId}`)?.state;
  }

  /**
   * Panes of the profile's host, read fresh (not from the last poll), for the
   * Assign dialog: what a task is about to be sent to must be current.
   */
  async targetsFor(profileId: string, session?: string | null): Promise<AssignTarget[]> {
    const result = await invoke<TmuxPanes>("tmux_panes", { profileId });
    if (result.state !== "panes") return [];
    return result.panes
      .filter((p) => !session || p.session === session)
      .sort(
        (x, y) => x.session.localeCompare(y.session) || x.window - y.window || x.index - y.index,
      )
      .map((pane) => {
        const screen = pane.screen.split("\n").slice(-SCAN_LINES).join("\n");
        const tool = this.classifier.toolForCommand(pane.command) ?? this.classifier.detect(screen);
        return {
          paneId: pane.id,
          windowName: paneLabel(pane),
          session: pane.session,
          state: tool ? this.classifier.classify(tool, screen) : "none",
          toolLabel: tool ? this.classifier.label(tool) : undefined,
          bypass: /bypass permissions on/.test(screen),
        };
      });
  }

  /**
   * For a persistent status-bar summary (not the ⌘⇧A modal): the active tab's
   * tmux panes if it's an SSH+tmux connection with agents in them, else its own
   * single Tier 1 agent if it has one, else empty (nothing to show).
   */
  summaryForActiveTab(): AgentItem[] {
    const ssh = this.sshTabs().find((t) => t.tab.isActive());
    if (ssh) {
      const all = (this.allPanes.get(ssh.profileId) ?? [])
        .slice()
        .sort(
          (x, y) => x.session.localeCompare(y.session) || x.window - y.window || x.index - y.index,
        );
      if (all.length) {
        return all.map((pane) => {
          const agent = this.panes.get(`${ssh.profileId} ${pane.id}`);
          return {
            label: paneLabel(pane),
            state: agent?.state ?? "none",
            stale: this.failures.stale(ssh.profileId),
            pane: { profileId: ssh.profileId, paneId: pane.id },
          };
        });
      }
    }
    const agent = [...this.agents.values()].find((a) => a.tab.isActive());
    return agent ? [{ label: this.classifier.label(agent.tool), state: agent.state }] : [];
  }

  /**
   * The git branch of the tmux window being looked at in the active SSH tab:
   * undefined when this tab has no tmux data (the shell hook's value applies),
   * "" when that window isn't in a repository.
   */
  activeBranch(): string | undefined {
    const ssh = this.sshTabs().find((t) => t.tab.isActive());
    const all = ssh ? this.allPanes.get(ssh.profileId) : undefined;
    const pane = all?.find((p) => p.active);
    return pane ? (pane.branch ?? "") : undefined;
  }

  /** Model and effort of the Claude Code window being looked at, for the status
   * bar; undefined when that window isn't Claude Code or reports neither. */
  activeModel(): ModelInfo | undefined {
    const ssh = this.sshTabs().find((t) => t.tab.isActive());
    const pane = ssh && this.allPanes.get(ssh.profileId)?.find((p) => p.active);
    const agent = pane && this.panes.get(`${ssh.profileId} ${pane.id}`);
    return agent ? this.modelOf(agent) : undefined;
  }

  /** Model and effort of a Claude Code window (other tools don't report them). */
  private modelOf(agent: PaneAgent): ModelInfo | undefined {
    return agent.tool === CLAUDE_CODE ? modelInfo(agent.pane.model, agent.pane.effort) : undefined;
  }

  /** An OS notification for something the user should know while Burrow is in the background. */
  async notifyText(title: string, body: string) {
    if (document.hasFocus()) return;
    try {
      let granted = await isPermissionGranted();
      if (!granted) granted = (await requestPermission()) === "granted";
      if (granted) sendNotification({ title, body });
    } catch {
      // Notifications are a convenience; the toast and the row banner still show.
    }
  }

  /** Only when the user can't already see it: another tab, or Burrow in the background. */
  private async notify(title: string, tool: string, where: string, inView: () => boolean) {
    if (document.hasFocus() && inView()) return;
    try {
      let granted = await isPermissionGranted();
      if (!granted) granted = (await requestPermission()) === "granted";
      if (granted)
        sendNotification({ title: t(title, { tool: this.classifier.label(tool) }), body: where });
    } catch {
      // Notifications unavailable; the tab badge still shows it.
    }
  }

  /** Every agent, the one that needs the user first. */
  private dashboardRows(): Row[] {
    const tabRows: Row[] = [...this.agents.values()]
      // Tabs attached to tmux are covered, pane by pane, below.
      .filter((a) => !this.hasPanes(a.tab))
      .sort((x, y) => x.tab.id - y.tab.id)
      .map((a) => ({
        key: `tab ${a.tab.id}`,
        state: a.state,
        name: a.tab.label(),
        where: this.classifier.label(a.tool),
        since: a.since,
        open: () => a.tab.select(),
      }));
    const panes = [...this.panes.values()].sort(
      (x, y) =>
        x.profileId.localeCompare(y.profileId) ||
        x.pane.session.localeCompare(y.pane.session) ||
        x.pane.window - y.pane.window ||
        x.pane.index - y.pane.index,
    );
    const ssh = this.sshTabs();
    const paneRows: Row[] = panes.map((p) => {
      const host =
        ssh.find((entry) => entry.profileId === p.profileId)?.tab.label() ?? t("tabs.remoteLabel");
      // Split windows: the name alone would not tell the panes apart.
      const split = panes.some(
        (o) =>
          o !== p &&
          o.profileId === p.profileId &&
          o.pane.session === p.pane.session &&
          o.pane.window === p.pane.window,
      );
      const suffix = `${split ? ` · pane ${p.pane.index}` : ""}${
        p.pane.active ? t("agents.visiblePaneSuffix") : ""
      }${this.failures.stale(p.profileId) ? t("agents.staleSuffix") : ""}`;
      return {
        key: `pane ${p.profileId} ${p.pane.id}`,
        state: p.state,
        name: paneLabel(p.pane),
        where: `${host} › ${p.pane.session} · ${this.classifier.label(p.tool)}${suffix}`,
        since: p.since,
        model: this.modelOf(p),
        open: () => void this.goTo({ profileId: p.profileId, paneId: p.pane.id }),
      };
    });
    // Stable within a state: rows of one state keep their place.
    return [...tabRows, ...paneRows].sort(
      (x, y) => DASHBOARD_ORDER.indexOf(x.state) - DASHBOARD_ORDER.indexOf(y.state),
    );
  }

  private newRow(): RowView {
    const element = document.createElement("button");
    element.className = "agent-row";
    const badge = document.createElement("span");
    const main = document.createElement("span");
    main.className = "agent-main";
    const title = document.createElement("span");
    title.className = "agent-name";
    const name = document.createElement("span");
    const model = document.createElement("span");
    model.className = "agent-model";
    title.append(name, model);
    const where = document.createElement("span");
    where.className = "agent-where";
    main.append(title, where);
    const time = document.createElement("span");
    time.className = "agent-time";
    element.append(badge, main, time);
    return { element, badge, name, model, where, time };
  }

  private fillRow(view: RowView, row: Row) {
    const badge = `agent-state ${row.state}`;
    if (view.badge.className !== badge) view.badge.className = badge;
    setText(view.badge, stateText(row.state));
    setText(view.name, row.name);
    view.model.hidden = !row.model;
    setText(view.model, row.model?.full ?? "");
    setText(view.where, row.where);
    setText(view.time, elapsed(row.since));
    view.element.onclick = () => {
      this.hide();
      row.open();
    };
  }

  /**
   * Updates the rows in place. It runs every second while open, and rebuilding
   * them would drop the keyboard focus, after which Esc no longer arrives.
   */
  private render() {
    const focused = document.activeElement as HTMLElement | null;
    const hadFocus = !!focused && focused !== this.overlay && this.overlay.contains(focused);

    const rows = this.dashboardRows();
    const nodes: HTMLElement[] = rows.map((row) => {
      let view = this.rows.get(row.key);
      if (!view) this.rows.set(row.key, (view = this.newRow()));
      this.fillRow(view, row);
      return view.element;
    });
    const keys = new Set(rows.map((row) => row.key));
    for (const key of this.rows.keys()) if (!keys.has(key)) this.rows.delete(key);

    // Claude Code windows without model data: say how to get it.
    if ([...this.panes.values()].some((p) => p.tool === CLAUDE_CODE && !p.pane.model)) {
      setText(this.modelHint, t("agents.modelHint"));
      nodes.push(this.modelHint);
    }
    if (nodes.length === 0) {
      setText(this.empty, t("agents.emptyDashboard"));
      nodes.push(this.empty);
    }
    nodes.forEach((node, i) => {
      if (this.list.children[i] !== node) {
        this.list.insertBefore(node, this.list.children[i] ?? null);
      }
    });
    while (this.list.children.length > nodes.length) this.list.lastElementChild!.remove();

    // Moving a row takes the focus off it.
    if (hadFocus && document.activeElement !== focused) {
      (nodes.includes(focused) ? focused : this.overlay).focus();
    }
  }
}
