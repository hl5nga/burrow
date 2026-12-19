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
import { SettingsPanel } from "./ui/settings-panel";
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
    <div class="seg transport" hidden></div>
    <button type="button" class="seg agents-status" hidden></button>
  </footer>
`;

app.querySelector<HTMLElement>(".statusbar .cwd")!.addEventListener("click", () => files.toggle());

const status = {
  host: app.querySelector<HTMLElement>(".statusbar .host-name")!,
  cwd: app.querySelector<HTMLElement>(".statusbar .cwd")!,
  branch: app.querySelector<HTMLElement>(".statusbar .branch")!,
  branchName: app.querySelector<HTMLElement>(".statusbar .branch-name")!,
  transport: app.querySelector<HTMLElement>(".statusbar .transport")!,
  agentsStatus: app.querySelector<HTMLButtonElement>(".statusbar .agents-status")!,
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
  status.transport.hidden = !connection;
  if (!connection) return;
  const name = connection.transport === "mosh" ? "Mosh" : "SSH";
  const state = connectionStateLabel(connection.state);
  status.transport.textContent = state ? `${name} · ${state}` : name;
  status.transport.dataset.state = connection.state;
  // Down (or retrying): the chip is a button that reconnects right now.
  const down = connection.state !== "connected" && connection.state !== "connecting";
  if (down) status.transport.textContent += " · ↻";
  status.transport.title = down
    ? t("statusbar.reconnectHint")
    : connection.transport === "mosh"
      ? t("statusbar.moshTitle")
      : t("statusbar.sshTitle");
}
status.transport.addEventListener("click", () => {
  if (tabs.reconnectNow()) showToast(t("statusbar.reconnectingNow"));
});

// Set once the agent monitor exists: the git branch of the tmux window being
// looked at, which beats the one the shell hook last reported for the tab.
let tmuxBranch: () => string | undefined = () => undefined;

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
 * connection, or the tab's own single agent otherwise), name + colored dot.
 * Clicking it opens the same detail view as ⌘⇧A.
 */
function updateAgentStatusBar() {
  showContext(lastContext);
  const items = agents.summaryForActiveTab();
  status.agentsStatus.hidden = items.length === 0;
  status.agentsStatus.replaceChildren(
    ...items.map(({ label, state }) => {
      const chip = document.createElement("span");
      chip.className = `agent-chip ${state}`;
      chip.append(document.createElement("span"), document.createTextNode(label));
      chip.firstElementChild!.className = "agent-chip-dot";
      chip.firstElementChild!.textContent = "●";
      return chip;
    }),
  );
}
status.agentsStatus.addEventListener("click", () => agents.toggle());
status.agentsStatus.title = t("statusbar.agentsDashboard");
// Never unsubscribed: main.ts's status bar lives for the app's lifetime.
onLocaleChange(() => {
  status.agentsStatus.title = t("statusbar.agentsDashboard");
  showContext(lastContext);
  showConnection(lastConnection);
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
const settings = new SettingsPanel(
  (themeId) => tabs.applyTheme(themeId),
  (fontSize, lineHeight) => tabs.applyTextSettings(fontSize, lineHeight),
);
const connect = (profile: StoredCommand) => void connectProfile(tabs, profile, vpn);
const guardrails = new GuardrailManager(() => tabs.activeTarget());
const manager = new CommandManager(
  connect,
  () => void guardrails.open(() => activeSession()?.focus()),
  // `keys` is created below; this only runs on a click, long after.
  () => keys.open(() => activeSession()?.focus()),
);
const palette = new CommandPalette(
  activeSession,
  (id) => manager.open(id, () => activeSession()?.focus()),
  connect,
);
const files = new FileBrowser(app.querySelector<HTMLElement>(".workspace")!, () => ({
  target: tabs.activeTarget(),
  session: activeSession(),
}));
const agents = new AgentMonitor(() => tabs.sshTabs(), updateAgentStatusBar);
tabs.observe(agents);
tmuxBranch = () => agents.activeBranch();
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
  openSettings: () => settings.open(),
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
const focusTerminal = () => activeSession()?.focus();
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
  run: () => {
    if (manager.isOpen) manager.close();
    else void manager.open(undefined, focusTerminal);
  },
});
keys.register({
  id: "open-keybindings",
  label: t("keybindings.actions.keybindingSettings"),
  run: () => (keys.isOpen ? keys.close() : keys.open(focusTerminal)),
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
  id: "toggle-input-language",
  label: t("keybindings.actions.inputLanguage"),
  run: () => void drafts.toggleLanguage(),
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
keys.addToggle(
  t("keybindings.toggles.copyOnSelect"),
  () => tabs.copyOnSelect,
  (on) => {
    tabs.copyOnSelect = on;
    void invoke<Record<string, unknown>>("store_get", { kind: "config" }).then((config) =>
      invoke("store_put", { kind: "config", value: { ...config, copyOnSelect: on } }),
    );
  },
);
// The language switch also works while another app is in front (system-wide hotkey).
const GLOBAL_LANG_KEY = "burrow.globalLanguageKey";
const globalLangOn = () => {
  try {
    return localStorage.getItem(GLOBAL_LANG_KEY) !== "0";
  } catch {
    return true;
  }
};
let globalLangApplied: string | undefined;
function syncGlobalLanguageKey() {
  const combo = globalLangOn() ? keys.combo("toggle-input-language") : "";
  if (combo === globalLangApplied) return;
  globalLangApplied = combo;
  invoke("global_language_hotkey", { combo }).catch((err) => {
    globalLangApplied = undefined;
    showToast(t("keybindings.toggles.globalLanguageFailed", { error: String(err) }));
  });
}
keys.addToggle(t("keybindings.toggles.globalLanguage"), globalLangOn, (on) => {
  try {
    localStorage.setItem(GLOBAL_LANG_KEY, on ? "1" : "0");
  } catch {
    /* the choice just isn't remembered */
  }
  syncGlobalLanguageKey();
});
keys.onChange(() => {
  syncGlobalLanguageKey();
  drafts.setHotkey(keys.label("toggle-draft-editor"));
  drafts.setLangHotkey(keys.label("toggle-input-language"));
  frequent.setHotkey(keys.label("toggle-frequent-panel"));
});
void keys.load();

void invoke<{ copyOnSelect?: boolean }>("store_get", { kind: "config" }).then((c) => {
  tabs.copyOnSelect = !!c.copyOnSelect;
});
void listen("network-changed", () => tabs.networkChanged());
showStoreRecoveries();

/**
 * The connection list's "＋ 새 연결" button: the same SSH-profile form ⌘,
 * opens (pre-filled as a new profile). Resolves once the user connects
 * something from it — any profile, not just the one just created — or
 * undefined if they close the form without connecting.
 */
function openNewSshProfile(): Promise<LauncherEntry | undefined> {
  return new Promise((resolve) => {
    let profile: StoredCommand | undefined;
    let attempted: Promise<unknown> | undefined;
    // Overrides the shared `connect` for just this manager session, so we can
    // await the actual connection attempt instead of the fire-and-forget
    // `connect` wrapper every other caller uses.
    manager.connectOverride = (p) => {
      profile = p;
      attempted = connectProfile(tabs, p, vpn);
    };
    void manager.open({ type: "ssh-profile" }, () => {
      void (async () => {
        try {
          await attempted;
        } catch {
          // connectProfile already reports its own failures via toast.
        }
        // Only a tab that actually opened counts as "handled"; a failed
        // attempt (offline host, cancelled hook install, …) returns to the list.
        resolve(profile && tabs.activeSession() ? { kind: "ssh", profile } : undefined);
      })();
    });
  });
}

async function openEntry(entry: LauncherEntry) {
  if (entry.kind === "local") await tabs.newTab();
  else await connectProfile(tabs, entry.profile, vpn);
}

/** Launcher's edit-icon click: opens the profile in the command manager
 * (the same form ⌘, does), the launcher itself hidden underneath. */
function editProfile(profile: StoredCommand, onDone: () => void) {
  void manager.open(profile.id, onDone);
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
  askAi.refresh();
  await loadTheme();
  await loadLocale();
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
