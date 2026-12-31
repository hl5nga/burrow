import "@xterm/xterm/css/xterm.css";
import "@fontsource/jetbrains-mono/400.css";
import "@fontsource/jetbrains-mono/700.css";
import "./styles/fonts.css";
import appIcon from "./assets/icon.png";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import type { SessionContext } from "./terminal/session";
import { CommandPalette } from "./ui/palette";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { DraftEditor } from "./ui/draft-editor";
import { FrequentPanel } from "./ui/frequent-panel";
import { CommandManager } from "./ui/command-manager";
import { TabManager, type Connection } from "./ui/tabs";
import { connectProfile, reconnectVpn } from "./ui/connect";
import { VpnChip } from "./ui/vpn-chip";
import { ResourceMonitor } from "./ui/resource-chip";
import { UsageMonitor } from "./ui/usage-chip";
import { TaskPanel } from "./ui/task-panel";
import { SettingsPages } from "./ui/settings-panel";
import { SettingsWindow } from "./ui/settings-window";
import { watchEscape } from "./ui/overlays";
import { askSshPassword } from "./ui/password-dialog";
import { showToast } from "./ui/toast";
import { copyText, selectedText } from "./ui/clipboard";
import { AgentMonitor } from "./ui/agents";
import { GuardrailPrompt } from "./ui/guardrail-prompt";
import { GuardrailManager } from "./ui/guardrail-manager";
import { Keybindings } from "./ui/keybindings";
import { FileBrowser } from "./ui/file-browser";
import { Launcher, resolveAutoOpen, type LauncherEntry } from "./ui/launcher";
import { NetworkChip } from "./ui/network-chip";
import { AiSuggest } from "./ui/ai-suggest";
import { loadAiSettings } from "./ui/ai-settings";
import { loadTextSettings } from "./ui/text-settings";
import { loadTheme } from "./ui/theme-settings";
import { loadLocale, t, onLocaleChange } from "./i18n";
import { showAbout } from "./ui/about";
import { confirmCloseWindow } from "./ui/confirm-close";
import "./styles/launcher.css";
import "./styles/files.css";
import "highlight.js/styles/github-dark.css";
import "./styles/agents.css";
import "./styles/state.css";
import type { StoredCommand } from "./ui/command-validation";
import "./styles/palette.css";
import "./styles/frequent-panel.css";
import "./styles/tasks.css";
import "./styles/draft.css";
import "./styles/ai.css";
import "./styles/command-manager.css";
import "./styles/blocks.css";
import "./styles/hud.css";
import { showStoreRecoveries } from "./ui/toast";
import { patchConfig } from "./ui/config";
import { AgentBar } from "./ui/agent-bar";
import { loadNotifySettings } from "./ui/notify-settings";

const app = document.querySelector<HTMLElement>("#app")!;

app.innerHTML = `
  <header class="titlebar" data-tauri-drag-region>
    <img class="brand-icon" src="${appIcon}" alt="" data-tauri-drag-region />
    <div class="tabs" data-tauri-drag-region></div>
    <div class="res-mini"></div>
  </header>
  <div class="workspace">
    <section class="term-body"></section>
  </div>
  <footer class="statusbar">
    <div class="seg host"><span class="ico">◆</span> <span class="host-name">local</span></div>
    <div class="divider"></div>
    <div class="seg cwd"></div>
    <div class="seg branch" hidden><span class="ico">⎇</span> <span class="branch-name"></span></div>
    <div class="seg model" hidden></div>
    <div class="seg transport" hidden></div>
    <div class="seg agents-status" hidden></div>
  </footer>
`;

app.querySelector<HTMLElement>(".statusbar .cwd")!.addEventListener("click", () => files.toggle());

const status = {
  host: app.querySelector<HTMLElement>(".statusbar .host-name")!,
  cwd: app.querySelector<HTMLElement>(".statusbar .cwd")!,
  branch: app.querySelector<HTMLElement>(".statusbar .branch")!,
  branchName: app.querySelector<HTMLElement>(".statusbar .branch-name")!,
  model: app.querySelector<HTMLElement>(".statusbar .model")!,
  transport: app.querySelector<HTMLElement>(".statusbar .transport")!,
  agentsStatus: app.querySelector<HTMLElement>(".statusbar .agents-status")!,
};

function connectionStateLabel(state: Connection["state"]): string {
  switch (state) {
    case "connecting":
      return t("statusbar.connectionConnecting");
    case "connected":
      return "";
    case "reconnecting":
      return t("statusbar.connectionReconnecting");
    case "offline":
      return t("statusbar.connectionOffline");
    case "stopped":
      return t("statusbar.connectionStopped");
  }
}

// Cached so onLocaleChange can re-render the status bar without needing a
// fresh event from the tab manager.
let lastConnection: Connection | undefined;
let lastContext: SessionContext | undefined;

function showConnection(connection: Connection | undefined) {
  lastConnection = connection;
  // Only worth a place when something is wrong (or still being set up).
  status.transport.hidden = !connection || connection.state === "connected";
  status.host.title = lastContext?.host ?? "";
  if (!connection) return;
  const name = connection.transport === "mosh" ? "Mosh" : "SSH";
  const state = connectionStateLabel(connection.state);
  status.transport.textContent = state ? `${name} · ${state}` : name;
  status.transport.dataset.state = connection.state;
  // Down (or retrying): the chip is a button that reconnects right now.
  const down = connection.state !== "connected" && connection.state !== "connecting";
  if (down) status.transport.textContent += " · ↻";
  const kind = connection.transport === "mosh" ? "statusbar.moshTitle" : "statusbar.sshTitle";
  status.transport.title = down ? t("statusbar.reconnectHint") : t(kind);
  // With the chip gone, the host's tooltip says how it is connected.
  status.host.title = `${lastContext?.host ?? ""} · ${t(kind)}`;
}
status.transport.addEventListener("click", () => {
  if (tabs.reconnectNow()) showToast(t("statusbar.reconnectingNow"));
});

// Set once the agent monitor exists: the git branch of the tmux window being
// looked at, which beats the one the shell hook last reported for the tab.
let tmuxBranch: () => string | undefined = () => undefined;
// Likewise the model and effort of that window.
let tmuxModel: () => string | undefined = () => undefined;

function showContext(context: SessionContext | undefined) {
  lastContext = context;
  status.host.textContent = context?.host ?? "local";
  // Before the shell's first prompt (or for an SSH tab whose tmux pane was
  // already busy when it attached, so no hook event has arrived at all) cwd
  // is still unknown — show a placeholder so the button stays visible and
  // clickable instead of disappearing.
  status.cwd.textContent = context?.cwd || t("statusbar.cwdPlaceholder");
  // Dim only when the button truly can't do anything (a tab the user ssh'd
  // into by hand, outside Burrow's SSH profiles) — not just because cwd
  // hasn't arrived yet, since the file browser can still fetch it itself now.
  status.cwd.classList.toggle("placeholder", !!tabs.activeTarget()?.foreignShell);
  const branch = tmuxBranch() ?? context?.branch ?? "";
  status.branch.hidden = !branch;
  status.branchName.textContent = branch;
  const model = tmuxModel() ?? "";
  status.model.hidden = !model;
  status.model.textContent = model;
  status.cwd.title = context?.cwd ?? "";
  status.branch.title = branch;
  status.host.title = context?.host ?? "";
  // showConnection adds how it is connected to the host's tooltip.
  showConnection(lastConnection);
}

const tabs = new TabManager(
  app.querySelector<HTMLElement>(".tabs")!,
  app.querySelector<HTMLElement>(".term-body")!,
  {
    onActiveContext: (context) => {
      showContext(context);
      drafts.activeChanged();
      files.follow();
      resources.activeChanged();
      usage.activeChanged();
      void frequent.refresh();
      updateAgentStatusBar();
    },
    onHookEvent: (event) => {
      // stats_record went out on "exec"; by the next prompt the counts include it.
      if (event.type === "prompt") void frequent.refresh();
    },
    onActiveConnection: (connection) => {
      showConnection(connection);
      taskPanel.followProfile(connection?.profileId);
      resources.activeChanged();
      usage.activeChanged();
      updateAgentStatusBar();
    },
    // Closing every tab leaves the app running on the connection list.
    onLastTabClosed: () => void newTabPicker(),
    onNewTabRequest: () => void newTabPicker(),
    reconnectVpn: async (profileId) => {
      const file = await invoke<{ commands: StoredCommand[] }>("store_get", { kind: "commands" });
      const profile = file.commands.find((c) => c.id === profileId);
      return profile ? reconnectVpn(profile, vpn) : undefined;
    },
  },
);
const activeSession = () => tabs.activeSession();

/**
 * A persistent, always-visible summary in the status bar: each agent Burrow
 * currently tracks for the active tab (every tmux pane if it's an SSH+tmux
 * connection, or the tab's own single agent otherwise). A chip goes to that
 * window; ⋯ opens the same detail view as ⌘⇧A.
 */
const agentBar = new AgentBar(
  status.agentsStatus,
  (pane) => {
    void agents.goTo(pane);
    activeSession()?.focus();
  },
  () => agents.toggle(),
);

function updateAgentStatusBar() {
  showContext(lastContext);
  agentBar.update(agents.summaryForActiveTab());
}
new ResizeObserver(() => agentBar.fit()).observe(status.agentsStatus.parentElement!);
// Never unsubscribed: main.ts's status bar lives for the app's lifetime.
onLocaleChange(() => {
  showContext(lastContext);
  agentBar.fit();
});
// Dev builds: lets scripts/devctl read terminal state (e.g. `devctl screen`).
const devBag: Record<string, unknown> = { tabs };
if (import.meta.env.DEV) Object.assign(window, { __burrow: devBag });

const vpn = new VpnChip(app.querySelector<HTMLElement>(".res-mini")!);
new NetworkChip(app.querySelector<HTMLElement>(".res-mini")!);
// Theme, language and text size live in Burrow → Settings… (settings-panel.ts);
// the launcher keeps its own language chip for the very first screen.
const resources = new ResourceMonitor(app.querySelector<HTMLElement>(".res-mini")!, () =>
  tabs.resourceTargets(),
);
const usage = new UsageMonitor(app.querySelector<HTMLElement>(".res-mini")!, () =>
  tabs.resourceTargets(),
);
const connect = (profile: StoredCommand) => void connectProfile(tabs, profile, vpn);
const focusTerminal = () => activeSession()?.focus();
const settings = new SettingsWindow(focusTerminal);
const manager = new CommandManager(connect, settings);
const guardrails = new GuardrailManager(() => tabs.activeTarget());
const palette = new CommandPalette(
  activeSession,
  (id) => manager.open(id),
  connect,
  // `frequent` is created below; these only run on a key press, long after.
  (command) => frequent.saveCommand(command),
  () => showToast(t("palette.savedToast")),
);
watchEscape();
const files = new FileBrowser(app.querySelector<HTMLElement>(".workspace")!, () => ({
  target: tabs.activeTarget(),
  session: activeSession(),
}));
const agents = new AgentMonitor(() => tabs.sshTabs(), updateAgentStatusBar);
tabs.observe(agents);
tmuxBranch = () => agents.activeBranch();
tmuxModel = () => agents.activeModel()?.full;
tabs.observe(new GuardrailPrompt());
const frequent = new FrequentPanel(app.querySelector<HTMLElement>(".workspace")!, activeSession);
const activeProfileId = () => tabs.sshTabs().find((x) => x.tab.isActive())?.profileId;
// Finder drops arrive as native events (the webview itself never sees them).
// An open Draft editor takes the ones dropped on it; the terminal gets the rest.
void getCurrentWebview().onDragDropEvent((event) => {
  const body = app.querySelector<HTMLElement>(".term-body");
  const p = event.payload;
  const at =
    p.type === "leave"
      ? undefined
      : { x: p.position.x / window.devicePixelRatio, y: p.position.y / window.devicePixelRatio };
  const overEditor = drafts.takes(at);
  drafts.setDropHover(overEditor && p.type !== "drop" && p.type !== "leave");
  body?.classList.toggle("dropping", !overEditor && (p.type === "over" || p.type === "enter"));
  if (p.type === "drop" && !drafts.handleDrop(p.paths, at)) void tabs.dropFiles(p.paths);
});

const drafts = new DraftEditor({
  activeSession,
  activeTab: () => {
    const target = tabs.activeTarget();
    return target && { profileId: target.profileId, label: target.hostLabel };
  },
  targetsFor: (profileId) => agents.targetsFor(profileId),
  preparePaths: (paths) => tabs.preparePaths(paths),
  clipboardImagePath: () => tabs.clipboardImagePath(),
});
app.querySelector<HTMLElement>(".statusbar .cwd")!.after(drafts.chips);

const taskPanel = new TaskPanel(agents, activeProfileId);
frequent.attachTasks(taskPanel);
const askAi = new AiSuggest({
  getSession: activeSession,
  openSettings: () => settings.open("ai"),
  saveCommand: (cmd) => frequent.saveCommand(cmd),
});
frequent.attachAi(askAi);
if (import.meta.env.DEV) devBag.taskPanel = taskPanel;

const inTerminal = (e: Event) =>
  !!app.querySelector(".term-body")?.contains(e.target as Node) &&
  !(e.target as HTMLElement).closest?.(".res-mini");
const keys = new Keybindings({
  altScreen: () => activeSession()?.term.buffer.active.type === "alternate",
  inTerminal,
});
keys.register({
  id: "toggle-command-palette",
  label: t("keybindings.actions.commandPalette"),
  run: () => palette.toggle(),
});
keys.register({
  id: "toggle-frequent-panel",
  label: t("keybindings.actions.frequentPanel"),
  run: () => frequent.toggle(),
});
keys.register({
  id: "toggle-agent-dashboard",
  label: t("keybindings.actions.agentDashboard"),
  run: () => agents.toggle(),
});
keys.register({
  id: "open-command-manager",
  label: t("keybindings.actions.commandManager"),
  run: () => settings.toggle(),
});
keys.register({
  id: "open-keybindings",
  label: t("keybindings.actions.keybindingSettings"),
  run: () => (settings.isShowing("shortcuts") ? settings.close() : settings.open("shortcuts")),
});
keys.register({
  id: "ask-ai",
  label: t("keybindings.actions.askAi"),
  run: () => frequent.focusAi(),
});
keys.register({
  id: "toggle-draft-editor",
  label: t("keybindings.actions.draftEditor"),
  run: () => drafts.toggle(),
});
keys.register({
  id: "toggle-file-browser",
  label: t("keybindings.actions.fileBrowser"),
  run: () => files.toggle(),
});
keys.register({
  id: "new-tab",
  label: t("keybindings.actions.newTab"),
  run: () => void newTabPicker(),
});
keys.register({
  id: "close-tab",
  label: t("keybindings.actions.closeTab"),
  run: () => tabs.close(),
});
keys.register({
  id: "next-tab",
  label: t("keybindings.actions.nextTab"),
  run: () => tabs.selectRelative(1),
});
keys.register({
  id: "previous-tab",
  label: t("keybindings.actions.previousTab"),
  run: () => tabs.selectRelative(-1),
});
for (let n = 1; n <= 9; n++) {
  keys.register({
    id: `select-tab-${n}`,
    label: t("keybindings.actions.selectTab", { n: String(n) }),
    run: () => tabs.select(n - 1),
  });
}
keys.register({
  id: "copy",
  label: t("keybindings.actions.copySelection"),
  // Text fields in panels keep their native copy; in the terminal, no
  // selection means nothing happens (interrupting is Ctrl-C on macOS).
  run: (e) => {
    const session = activeSession();
    if (!session || !inTerminal(e)) return false;
    void session.copySelection();
  },
});
const pages = new SettingsPages({
  applyTheme: (themeId) => tabs.applyTheme(themeId),
  applyText: (fontSize, lineHeight) => tabs.applyTextSettings(fontSize, lineHeight),
  copyOnSelect: () => tabs.copyOnSelect,
  setCopyOnSelect: (on) => {
    tabs.copyOnSelect = on;
    void patchConfig({ copyOnSelect: on });
  },
  thresholdChanged: () => void frequent.refresh(),
  aiChanged: () => void askAi.refresh(),
});
settings.add("general", pages.general);
settings.add("appearance", pages.appearance);
settings.add("connections", manager);
settings.add("shortcuts", keys);
settings.add("guardrails", guardrails);
settings.add("ai", pages.ai);
keys.onChange(() => {
  drafts.setHotkey(keys.label("toggle-draft-editor"));
  frequent.setHotkey(keys.label("toggle-frequent-panel"));
});
void keys.load();

void invoke<{ copyOnSelect?: boolean }>("store_get", { kind: "config" }).then((c) => {
  tabs.copyOnSelect = !!c.copyOnSelect;
});
void listen("network-changed", () => tabs.networkChanged());
showStoreRecoveries();

/**
 * The connection list's "＋ 새 연결" button: Settings → Connections with a
 * new profile filled in. Resolves once the user connects
 * something from it — any profile, not just the one just created — or
 * undefined if they close the form without connecting.
 */
function openNewSshProfile(): Promise<LauncherEntry | undefined> {
  return new Promise((resolve) => {
    let profile: StoredCommand | undefined;
    // Only notes which profile was picked: the list's caller opens the entry it
    // gets back, the same way as for a row that was already there. Without one
    // (the form was closed) the list comes back.
    manager.open(
      { type: "ssh-profile" },
      () => resolve(profile && { kind: "ssh", profile }),
      (picked) => (profile = picked),
    );
  });
}

async function openEntry(entry: LauncherEntry) {
  if (entry.kind === "local") await tabs.newTab();
  else await connectProfile(tabs, entry.profile, vpn);
}

/** Launcher's edit-icon click: opens the profile in Settings → Connections,
 * over the launcher. */
function editProfile(profile: StoredCommand, onDone: () => void) {
  manager.open(profile.id, onDone);
}

/**
 * Startup: a configured auto-open target skips the connection list entirely
 * (T25); otherwise the list is shown and whichever entry the user picks opens.
 * Nothing to cancel back to yet, so the list isn't dismissible here.
 */
async function start() {
  // Before any tab opens, so the very first one is sized correctly and
  // doesn't flash at the default before jumping to the saved size.
  await loadTextSettings();
  await loadAiSettings();
  void askAi.refresh();
  await loadTheme();
  await loadLocale();
  await loadNotifySettings();
  // Finished tasks are announced even if the Tasks tab is never opened.
  void taskPanel.load();
  // Also before the first tab: the side panel's saved open/closed state
  // changes the terminal's width, and a tab that starts at one width and
  // jumps to another a moment later leaves remote apps (Claude Code's input
  // box in tmux) drawn for the old width.
  await frequent.init();
  await drafts.init();
  const auto = await resolveAutoOpen();
  if (auto) {
    await openEntry(auto);
  } else {
    let entry: LauncherEntry | undefined;
    while (!entry) entry = await new Launcher(app, openNewSshProfile, false, editProfile).open();
    await openEntry(entry);
  }
}
void start();

/** ＋ / ⌘T: a new tab that shows the connection list inside itself. */
async function newTabPicker() {
  await tabs.pickInNewTab(
    (host) => new Launcher(host, openNewSshProfile, false, editProfile, true),
    openEntry,
  );
}

/** Menu bar → Burrow → 연결 목록 보기: the same list, dismissible this time. */
async function viewStartup() {
  const entry = await new Launcher(app, openNewSshProfile, true, editProfile).open();
  if (entry) await openEntry(entry);
}
void listen("menu-view-startup", () => void viewStartup());
// ⌘C arrives from the native Edit menu (see menu.rs): the terminal copies its
// own selection, anything else (a text field) copies natively.
void listen("menu-copy", () => {
  void (async () => {
    // Focus outside the terminal (a document in the viewer, a field): copy the
    // page's selection — an old terminal selection behind the viewer must not
    // win. Written natively: the webview refuses its own clipboard API for a
    // copy that came from the menu.
    const inTerminal = !!(document.activeElement as HTMLElement | null)?.closest?.(".xterm");
    const page = inTerminal ? "" : selectedText();
    if (page) return void (await copyText(page));
    if (await activeSession()?.copySelection()) return;
    const text = selectedText();
    if (text) await copyText(text);
  })();
});
// ssh asks for a login password: a saved one was already typed for it by the
// Rust side; otherwise ask here, with the option to remember it in the Keychain.
interface PasswordEvent {
  id: number;
  profileId: string;
  usedSaved: boolean;
}
void listen<PasswordEvent>("ssh-password-prompt", async (e) => {
  const { id, profileId } = e.payload;
  const file = await invoke<{ commands: StoredCommand[] }>("store_get", { kind: "commands" }).catch(
    () => ({ commands: [] as StoredCommand[] }),
  );
  const profile = file.commands.find((c) => c.id === profileId);
  const answer = await askSshPassword(profile?.name || profile?.sshHost || "SSH");
  if (!answer) return activeSession()?.focus();
  try {
    await invoke("ssh_password_provide", {
      id,
      profileId,
      password: answer.password,
      save: answer.save,
    });
  } catch (err) {
    showToast(t("sshPassword.failed", { error: String(err) }));
  }
  activeSession()?.focus();
});
void listen<PasswordEvent>("ssh-password-rejected", (e) => {
  showToast(t(e.payload.usedSaved ? "sshPassword.rejectedSaved" : "sshPassword.rejected"));
});
void listen("menu-settings", () => settings.open());
void listen("menu-about", () => void showAbout());
void listen("confirm-quit", () => void handleConfirmQuit());

/** The Rust side already prevented the actual close; this decides whether it may proceed. */
async function handleConfirmQuit() {
  if (!(await confirmCloseWindow())) return;
  // This path (red button, ⌘Q, Dock Quit, menu 종료) skips each tab's own
  // teardown, so the per-tab VPN check in tabs.close() never runs — do it
  // once here instead, for every VPN any open tab currently has engaged.
  await tabs.disconnectAllVpns();
  await invoke("confirm_exit").catch(() => {});
  await getCurrentWindow().close();
}

Object.assign(devBag, { showAbout, viewStartup, handleConfirmQuit });
