import { invoke } from "@tauri-apps/api/core";
import { copyText } from "./clipboard";
import {
  decorateMarkdown,
  highlight,
  htmlFrame,
  inlineHtmlAssets,
  jsonTree,
  languageFor,
  renderMarkdown,
} from "./doc-render";
import type { ActiveTarget } from "./guardrail-manager";
import type { TerminalSession } from "../terminal/session";
import { chooseDialog } from "./dialog";
import { shellQuote } from "./shell-quote";
import { showToast } from "./toast";
import { VIEWER_SIZES, saveViewerLevel, viewer, viewerSizePx } from "./text-settings";
import { t, onLocaleChange } from "../i18n";

interface Entry {
  name: string;
  dir: boolean;
  link: boolean;
  size: number;
}

type FileContent =
  | { kind: "text"; text: string; size: number; utf8: boolean }
  | { kind: "tooLarge"; size: number }
  | { kind: "binary"; size: number };

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Kept in step with `EDITABLE` in src-tauri/src/files.rs. */
const EDITABLE = ["md", "markdown", "txt", "json", "yml", "yaml", "toml", "ini", "conf", "env"];
function isEditable(lowerName: string) {
  if (lowerName === ".env" || lowerName.startsWith(".env.")) return true;
  const dot = lowerName.lastIndexOf(".");
  return dot > 0 && EDITABLE.includes(lowerName.slice(dot + 1));
}

const size = (n: number) =>
  n < 1024
    ? `${n} B`
    : n < 1024 ** 2
      ? `${(n / 1024).toFixed(1)} KB`
      : `${(n / 1024 ** 2).toFixed(1)} MB`;

function icon(e: Entry): string {
  if (e.dir) return "▸";
  const ext = e.name.includes(".") ? e.name.split(".").pop()!.toLowerCase() : "";
  if (ext === "md") return "M";
  if (ext === "json") return "{}";
  if (ext === "html" || ext === "htm") return "<>";
  if (languageFor(e.name)) return "·";
  return "·";
}

const join = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
const parent = (dir: string) => dir.replace(/\/[^/]+\/?$/, "") || "/";

/**
 * A docked, read-only view of the active tab's folder, following the shell's
 * cwd, and an overlay viewer for Markdown, HTML, code and JSON. Nothing here
 * can change a file.
 */
export class FileBrowser {
  private readonly panel = el("aside", "files-panel");
  private readonly crumbs = el("div", "files-crumbs");
  private readonly list = el("div", "files-list");
  private readonly hiddenToggle = el("input");
  private readonly viewer = el("div", "viewer-overlay");
  private readonly titleText = el("span", "files-title");
  private readonly hiddenLabelText = document.createTextNode("");
  private readonly note = el("div", "files-note");
  private target?: ActiveTarget;
  private path = "";
  /** The folder the shell reported last; the panel follows it on change. */
  private shellCwd = "";
  private request = 0;
  /** The viewer fills the window below the title bar; kept from file to file. */
  private full = false;

  constructor(
    workspace: HTMLElement,
    private readonly active: () => { target?: ActiveTarget; session?: TerminalSession },
  ) {
    const head = el("div", "files-head");
    head.append(this.titleText);
    const hidden = el("label", "files-hidden");
    this.hiddenToggle.type = "checkbox";
    this.hiddenToggle.addEventListener("change", () => void this.load());
    hidden.append(this.hiddenToggle, this.hiddenLabelText);
    head.append(hidden);
    this.panel.append(head, this.crumbs, this.list, this.note);
    this.panel.hidden = true;
    workspace.prepend(this.panel);
    this.viewer.hidden = true;
    // Inside the terminal area, not over the whole window: the right-hand
    // panel (tasks, frequent commands) stays usable next to an open document.
    (workspace.querySelector<HTMLElement>(".term-body") ?? document.body).append(this.viewer);
    this.viewer.addEventListener("mousedown", (e) => {
      if (e.target === this.viewer) void this.requestClose();
    });
    this.viewer.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        void this.requestClose();
      }
    });
    this.viewer.tabIndex = -1;

    // Lives for the app's lifetime (a top-level singleton, see main.ts), so
    // this subscription is never unsubscribed — same as command-manager.ts.
    onLocaleChange(() => this.retranslate());
    this.retranslate();
  }

  private retranslate() {
    this.titleText.textContent = t("fileBrowser.title");
    this.hiddenLabelText.textContent = t("fileBrowser.hiddenFiles");
    this.note.textContent = t("fileBrowser.readOnlyNote");
  }

  get isOpen() {
    return !this.panel.hidden;
  }

  toggle() {
    this.panel.hidden = !this.panel.hidden;
    if (this.isOpen) this.follow(true);
    else this.active().session?.focus();
  }

  /** The active tab, or its cwd, changed. */
  follow(force = false) {
    const { target } = this.active();
    const changedTab =
      target?.profileId !== this.target?.profileId || target?.hostLabel !== this.target?.hostLabel;
    this.target = target;
    const cwd = target?.cwd ?? "";
    if (!force && !changedTab && cwd === this.shellCwd) return;
    this.shellCwd = cwd;
    if (!this.isOpen) return;
    if (cwd) return this.navigate(cwd);
    if (target?.profileId && !target.foreignShell) {
      // No hook event yet — often because the tmux pane already had an agent
      // running in the foreground when this tab attached, so its shell never
      // returned to a prompt to fire `precmd`. Ask the host directly instead
      // of waiting for an event that may never come.
      return this.locateRemoteCwd(target.profileId);
    }
    this.showMessage(t("fileBrowser.unknownCwd"));
  }

  private async locateRemoteCwd(profileId: string) {
    const id = ++this.request;
    this.showMessage(t("fileBrowser.locatingRemote"));
    try {
      const cwd = await invoke<string>("remote_cwd", { profileId });
      if (id !== this.request || this.target?.profileId !== profileId) return;
      this.navigate(cwd);
    } catch (err) {
      if (id === this.request) this.showMessage(String(err));
    }
  }

  private navigate(path: string) {
    this.path = path;
    void this.load();
  }

  private showMessage(text: string) {
    this.crumbs.replaceChildren();
    this.list.replaceChildren(el("div", "files-empty", text));
  }

  private async load() {
    const target = this.target;
    if (!target || !this.path) return;
    if (target.foreignShell) {
      return this.showMessage(t("fileBrowser.foreignShell"));
    }
    const id = ++this.request;
    this.renderCrumbs();
    this.list.replaceChildren(el("div", "files-empty", t("fileBrowser.loading")));
    try {
      const entries = await invoke<Entry[]>("fs_list", {
        profileId: target.profileId ?? null,
        path: this.path,
      });
      if (id !== this.request) return; // a newer folder is loading
      this.renderList(entries.filter((e) => this.hiddenToggle.checked || !e.name.startsWith(".")));
    } catch (err) {
      if (id === this.request) this.list.replaceChildren(el("div", "files-empty", String(err)));
    }
  }

  private renderCrumbs() {
    const parts = this.path.split("/").filter(Boolean);
    const nodes: HTMLElement[] = [];
    const host =
      this.target?.hostLabel === t("launcher.thisMac") ? "" : `${this.target?.hostLabel}:`;
    const root = el("button", "crumb", parts.length ? host || "/" : `${host}/`);
    root.addEventListener("click", () => this.navigate("/"));
    nodes.push(root);
    parts.forEach((part, i) => {
      const b = el("button", "crumb", part);
      const to = `/${parts.slice(0, i + 1).join("/")}`;
      b.addEventListener("click", () => this.navigate(to));
      // Local paths start at the root button itself ("/"), remote ones after "host:".
      if (i > 0 || host) nodes.push(el("span", "crumb-sep", "/"));
      nodes.push(b);
    });
    this.crumbs.replaceChildren(...nodes);
    this.crumbs.title = this.path;
  }

  private renderList(entries: Entry[]) {
    const rows: HTMLElement[] = [];
    if (this.path !== "/") {
      const up = el("button", "file-row dir", "..");
      up.addEventListener("click", () => this.navigate(parent(this.path)));
      rows.push(up);
    }
    for (const e of entries) {
      const row = el("button", e.dir ? "file-row dir" : "file-row");
      row.append(
        el("span", "file-icon", icon(e)),
        el("span", "file-name", e.name + (e.link ? " ↗" : "")),
      );
      if (!e.dir) row.append(el("span", "file-size", size(e.size)));
      row.title = join(this.path, e.name);
      row.addEventListener("click", () =>
        e.dir
          ? this.navigate(join(this.path, e.name))
          : void this.open(join(this.path, e.name), e.name),
      );
      rows.push(row);
    }
    if (entries.length === 0) rows.push(el("div", "files-empty", t("fileBrowser.empty")));
    this.list.replaceChildren(...rows);
  }

  // ---------- viewer ----------

  private async open(path: string, name: string) {
    if (this.guard && !(await this.guard())) return;
    const target = this.target;
    if (!target) return;
    const box = el("div", "viewer");
    const head = el("div", "viewer-head");
    // The header cuts a long path at its start (rtl); <bdi> keeps the path
    // itself left to right, so its leading "/" doesn't jump to the end.
    const title = el("span", "viewer-path");
    title.append(el("bdi", undefined, path));
    title.title = path;
    const view = el("div", "viewer-actions viewer-view");
    const actions = el("div", "viewer-actions");
    const body = el("div", "viewer-body");
    head.append(title, view, actions);
    box.append(head, body);
    this.viewer.replaceChildren(box);
    this.viewer.hidden = false;
    this.viewer.focus();
    const sizes = this.addViewControls(box, view);
    body.append(el("div", "files-empty", t("fileBrowser.loading")));

    const button = (label: string, run: () => void) => {
      const b = el("button", "btn ghost", label);
      b.type = "button";
      b.addEventListener("click", run);
      actions.append(b);
      return b;
    };
    button(t("fileBrowser.pathToTerminal"), () => {
      const session = this.active().session;
      this.closeViewer();
      session?.paste(shellQuote(path));
    });

    let content: FileContent;
    try {
      content = await invoke<FileContent>("fs_read", { profileId: target.profileId ?? null, path });
    } catch (err) {
      body.replaceChildren(el("div", "files-empty", String(err)));
      button(t("fileBrowser.close"), () => this.closeViewer());
      return;
    }
    if (content.kind !== "text") {
      body.replaceChildren(
        el(
          "div",
          "files-empty",
          content.kind === "tooLarge"
            ? t("fileBrowser.tooLarge", { size: size(content.size) })
            : t("fileBrowser.binaryFile", { size: size(content.size) }),
        ),
      );
      button(t("fileBrowser.close"), () => this.closeViewer());
      return;
    }
    let text = content.text;
    button(
      t("fileBrowser.copy"),
      () => void copyText(text).then(() => showToast(t("fileBrowser.copied"))),
    );
    const lower = name.toLowerCase();
    const source = () => {
      const pre = el("pre", "viewer-code hljs");
      pre.innerHTML = highlight(text, name);
      return pre;
    };
    let rendered: () => HTMLElement;
    if (lower.endsWith(".md") || lower.endsWith(".markdown")) {
      rendered = () => {
        const doc = el("article", "viewer-md");
        doc.innerHTML = renderMarkdown(text);
        decorateMarkdown(doc);
        // Links would navigate the app's own webview.
        doc.addEventListener("click", (e) => {
          if ((e.target as HTMLElement).closest("a")) e.preventDefault();
        });
        return doc;
      };
    } else if (lower.endsWith(".html") || lower.endsWith(".htm")) {
      // Linked stylesheets and pictures from the page's own folder are read
      // and inlined first; the preview can't fetch anything itself.
      const profileId = target.profileId ?? null;
      const page = await inlineHtmlAssets(
        text,
        path,
        (p) =>
          invoke<FileContent>("fs_read", { profileId, path: p }).then(
            (c) => (c.kind === "text" ? c.text : undefined),
            () => undefined,
          ),
        (p) => invoke<string>("fs_read_data_uri", { profileId, path: p }).catch(() => undefined),
      ).catch(() => text);
      rendered = () => htmlFrame(page);
    } else if (lower.endsWith(".json")) {
      rendered = () => {
        try {
          const tree = el("div", "viewer-json");
          tree.append(jsonTree(JSON.parse(text)));
          return tree;
        } catch {
          return source();
        }
      };
    } else {
      rendered = source;
    }
    let showingSource = false;
    const isHtml = lower.endsWith(".html") || lower.endsWith(".htm");
    const show = () => {
      // An HTML preview brings its own type sizes; A−/A+ would do nothing.
      sizes.hidden = isHtml && !showingSource;
      body.replaceChildren(showingSource ? source() : rendered());
    };
    if (rendered !== source) {
      const toggle = button(t("fileBrowser.viewSource"), () => {
        showingSource = !showingSource;
        toggle.textContent = showingSource ? t("fileBrowser.preview") : t("fileBrowser.viewSource");
        show();
      });
    }
    if (isEditable(lower)) {
      if (content.utf8) button(t("fileBrowser.edit"), () => startEdit());
      else actions.append(el("span", "viewer-edit-status", t("fileBrowser.notUtf8")));
    }
    button(t("fileBrowser.close"), () => void this.requestClose());
    show();

    const startEdit = () => {
      const area = el("textarea", "viewer-edit");
      // A textarea turns CRLF into LF: compare in that form, save in the file's.
      const crlf = text.includes("\r\n");
      const opened = text.replace(/\r\n?/g, "\n");
      area.value = text;
      area.spellcheck = false;
      const bar = el("div", "viewer-actions");
      const status = el("span", "viewer-edit-status");
      const dirty = () => area.value !== opened;
      const leave = () => {
        this.guard = undefined;
        bar.remove();
        actions.hidden = false;
        show();
      };
      const save = async (overwrite = false) => {
        if (!dirty()) return;
        saveButton.disabled = true;
        status.textContent = t("fileBrowser.saving");
        const next = crlf ? area.value.replace(/\n/g, "\r\n") : area.value;
        try {
          const outcome = await invoke<"saved" | "changed">("fs_write", {
            profileId: target.profileId ?? null,
            path,
            text: next,
            expected: overwrite ? null : text,
          });
          if (outcome === "changed") {
            saveButton.disabled = false;
            status.textContent = t("fileBrowser.changedStatus");
            const choice = await chooseDialog(
              t("fileBrowser.changedTitle"),
              [t("fileBrowser.changedBody")],
              [
                { value: "keep", label: t("fileBrowser.keepEditing"), kind: "primary" },
                { value: "overwrite", label: t("fileBrowser.overwrite"), kind: "danger" },
              ],
            );
            if (choice === "overwrite") await save(true);
            else area.focus();
            return;
          }
          text = next;
          status.textContent = "";
          showToast(t("fileBrowser.saved"));
          leave();
        } catch (err) {
          saveButton.disabled = false;
          status.textContent = t("fileBrowser.saveFailed", { error: String(err) });
        }
      };
      const cancel = async () => {
        if (dirty()) {
          const choice = await chooseDialog(
            t("fileBrowser.discardTitle"),
            [t("fileBrowser.discardBody")],
            [
              { value: "keep", label: t("fileBrowser.keepEditing"), kind: "primary" },
              { value: "discard", label: t("fileBrowser.discard"), kind: "danger" },
            ],
          );
          if (choice !== "discard") {
            area.focus();
            return false;
          }
        }
        leave();
        return true;
      };
      const saveButton = el("button", "btn", t("fileBrowser.save"));
      saveButton.type = "button";
      saveButton.addEventListener("click", () => void save());
      const cancelButton = el("button", "btn ghost", t("fileBrowser.cancel"));
      cancelButton.type = "button";
      cancelButton.addEventListener("click", () => void cancel());
      bar.append(status, cancelButton, saveButton);
      area.addEventListener("keydown", (e) => {
        if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
          e.preventDefault();
          void save();
        }
      });
      this.guard = cancel;
      actions.hidden = true;
      head.append(bar);
      body.replaceChildren(area);
      area.focus();
    };
  }

  /** Text size and full-window buttons; they stay up while editing. */
  private addViewControls(box: HTMLElement, view: HTMLElement): HTMLElement {
    const button = (label: string, title: string, run: () => void) => {
      const b = el("button", "btn ghost", label);
      b.type = "button";
      b.title = title;
      // Focus stays where it was (the editor, or the viewer for Escape): a
      // button that disables itself would otherwise drop it to the body.
      b.addEventListener("mousedown", (e) => e.preventDefault());
      b.addEventListener("click", run);
      return b;
    };
    const sizes = el("div", "viewer-sizes");
    const smaller = button("A−", t("fileBrowser.smallerText"), () => resize(-1));
    const larger = button("A+", t("fileBrowser.largerText"), () => resize(1));
    const applySize = () => {
      box.style.setProperty("--doc-size", `${viewerSizePx(viewer.level)}px`);
      smaller.disabled = viewer.level <= 1;
      larger.disabled = viewer.level >= VIEWER_SIZES.length;
    };
    const resize = (step: number) => {
      void saveViewerLevel(viewer.level + step).catch((err) => showToast(String(err)));
      applySize();
    };
    sizes.append(smaller, larger);

    const full = button("", "", () => {
      this.full = !this.full;
      applyFull();
    });
    const applyFull = () => {
      this.viewer.classList.toggle("full", this.full);
      full.textContent = t(this.full ? "fileBrowser.exitFullScreen" : "fileBrowser.fullScreen");
    };

    applySize();
    applyFull();
    view.append(sizes, full);
    return sizes;
  }

  /** Set while a document is being edited: ends the edit, asking first if there
   * are changes; false if the user keeps editing. Escape, click-outside and
   * opening another file go through it. */
  private guard: (() => Promise<boolean>) | undefined;

  private async requestClose() {
    if (this.guard) {
      await this.guard();
      return;
    }
    this.closeViewer();
  }

  private closeViewer() {
    this.guard = undefined;
    this.viewer.hidden = true;
    this.viewer.replaceChildren();
    this.active().session?.focus();
  }
}
