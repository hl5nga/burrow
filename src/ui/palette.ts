import { invoke } from "@tauri-apps/api/core";
import type { TerminalSession } from "../terminal/session";
import { fuzzyScore } from "./fuzzy";
import { t, onLocaleChange } from "../i18n";
import { openOnly, registerOverlay, type Overlay } from "./overlays";

import type { StoredCommand } from "./command-validation";
import { el } from "./dom";

interface Ranked {
  command: string;
  count: number;
}

interface Saved {
  command: string;
  name?: string;
  description?: string;
}

interface Entry {
  /** Set for SSH profiles: Enter connects instead of typing a command; ⌘E edits it. */
  profile?: StoredCommand;
  section: string;
  title: string;
  subtitle: string;
  run: string;
  icon: "SH" | "SSH";
  /** The title is a raw command line (monospace) rather than a human-given name. */
  titleIsCommand: boolean;
  count?: number;
  /** A frequent command, which ⌘E adds to the saved list. */
  unsaved?: boolean;
  disabledReason?: string;
  /** Extra text the query can match (e.g. a registered command's description). */
  searchable: string[];
}

const FREQUENT_LIMIT = 8;

function basename(path: string): string {
  return path.split("/").filter(Boolean).pop() ?? "/";
}

export class CommandPalette implements Overlay {
  private readonly overlay = el("div", "palette-overlay");
  private readonly input = el("input");
  private readonly results = el("div", "palette-results");
  private readonly footerNote = el("span", "palette-note");
  private readonly escHint = el("span", "kbd");
  private readonly footerHints: { key: string; label: HTMLElement }[] = [];
  private entries: Entry[] = [];
  private visible: Entry[] = [];
  private selected = 0;
  private promotionThreshold = 0;

  constructor(
    private readonly getSession: () => TerminalSession | undefined,
    private readonly editProfile: (id: string) => void,
    private readonly connect: (profile: StoredCommand) => void,
    private readonly saveCommand: (command: string) => Promise<boolean>,
    private readonly savedToast: () => void,
  ) {
    registerOverlay(this);
    const box = el("div", "palette");
    const search = el("div", "palette-search");
    this.input.spellcheck = false;
    this.input.autocomplete = "off";
    search.append(el("span", "glyph", "❯"), this.input, this.escHint);

    const footer = el("div", "palette-footer");
    for (const key of ["↑↓", "↵", "⌘E"]) {
      const label = el("span");
      const hint = el("span");
      hint.append(el("b", undefined, key), label);
      footer.append(hint);
      this.footerHints.push({ key, label });
    }
    footer.append(this.footerNote);

    box.append(search, this.results, footer);
    this.overlay.append(box);
    this.overlay.hidden = true;
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.input.addEventListener("input", () => {
      this.selected = 0;
      this.render();
    });
    this.input.addEventListener("keydown", (e) => this.onKey(e));

    // Lives for the app's lifetime (a top-level singleton, see main.ts), so
    // this subscription is never unsubscribed — same as command-manager.ts.
    onLocaleChange(() => this.retranslate());
    this.retranslate();
  }

  private retranslate() {
    this.input.placeholder = t("palette.searchPlaceholder");
    this.escHint.textContent = t("palette.escToClose");
    const hintKeys = ["palette.moveHint", "palette.runHint", "palette.editHint"];
    this.footerHints.forEach(({ label }, i) => (label.textContent = t(hintKeys[i])));
    if (this.promotionThreshold)
      this.footerNote.textContent = t("palette.autoPromoteHint", {
        threshold: String(this.promotionThreshold),
      });
    if (this.isOpen) this.render();
  }

  get isOpen(): boolean {
    return !this.overlay.hidden;
  }

  toggle() {
    if (this.isOpen) this.close();
    else void this.open();
  }

  async open() {
    const session = this.getSession();
    if (!session) return;
    openOnly(this);
    this.overlay.hidden = false;
    this.input.value = "";
    this.selected = 0;
    this.input.focus();
    this.entries = await this.loadEntries(session);
    this.render();
  }

  close() {
    this.dismiss();
    this.getSession()?.focus();
  }

  dismiss() {
    this.overlay.hidden = true;
  }

  private async loadEntries(session: TerminalSession): Promise<Entry[]> {
    const { host, cwd } = session.context();
    const [commandsFile, saved, config, here, onHost] = await Promise.all([
      invoke<{ commands: StoredCommand[] }>("store_get", { kind: "commands" }),
      invoke<Saved[]>("saved_list", { host }),
      invoke<{ promotionThreshold: number }>("store_get", { kind: "config" }),
      invoke<Ranked[]>("stats_top", { host, cwd, scope: "dir", limit: FREQUENT_LIMIT }),
      invoke<Ranked[]>("stats_top", { host, cwd, scope: "host", limit: FREQUENT_LIMIT * 2 }),
    ]);
    this.promotionThreshold = config.promotionThreshold;
    this.footerNote.textContent = t("palette.autoPromoteHint", {
      threshold: String(config.promotionThreshold),
    });

    const profiles: Entry[] = commandsFile.commands
      .filter((c) => c.type === "ssh-profile")
      .map((c) => ({
        section: t("palette.connectionsSection"),
        title: c.name || (c.sshHost ?? ""),
        subtitle: c.sshHost ?? "",
        run: c.command,
        icon: "SSH",
        titleIsCommand: false,
        profile: c,
        searchable: [c.name, c.description, c.sshHost ?? ""],
      }));
    const pinned: Entry[] = saved.map((c) => ({
      section: t("palette.savedSection"),
      title: c.name || c.command,
      subtitle: c.name ? c.command : "",
      run: c.command,
      icon: "SH",
      titleIsCommand: !c.name,
      searchable: [c.name ?? "", c.command, c.description ?? ""],
    }));
    const frequent = (r: Ranked, section: string): Entry => ({
      section,
      title: r.command,
      subtitle: "",
      run: r.command,
      icon: "SH",
      titleIsCommand: true,
      count: r.count,
      unsaved: true,
      searchable: [r.command],
    });
    const hereSection = t("palette.hereSection", { folder: basename(cwd) });
    const hostSection =
      host === "local" ? t("palette.hostLocalSection") : t("palette.hostRemoteSection", { host });
    // A saved command is listed once, in its own section.
    const kept = new Set(saved.map((c) => c.command));
    const inHere = new Set(here.map((r) => r.command));
    return [
      ...profiles,
      ...pinned,
      ...here.filter((r) => !kept.has(r.command)).map((r) => frequent(r, hereSection)),
      ...onHost
        .filter((r) => !inHere.has(r.command) && !kept.has(r.command))
        .slice(0, FREQUENT_LIMIT)
        .map((r) => frequent(r, hostSection)),
    ];
  }

  private filtered(): Entry[] {
    const query = this.input.value;
    if (!query.trim()) return this.entries;
    const scored = this.entries
      .map((entry) => {
        const scores = entry.searchable
          .map((text) => fuzzyScore(query, text))
          .filter((s): s is number => s !== undefined);
        return { entry, score: scores.length ? Math.max(...scores) : undefined };
      })
      .filter((x): x is { entry: Entry; score: number } => x.score !== undefined);
    // Keep sections in their usual order; rank within each section.
    const order = [...new Set(this.entries.map((e) => e.section))];
    return scored
      .sort(
        (a, b) =>
          order.indexOf(a.entry.section) - order.indexOf(b.entry.section) || b.score - a.score,
      )
      .map((x) => x.entry);
  }

  private render() {
    this.visible = this.filtered();
    this.selected = Math.min(this.selected, Math.max(this.visible.length - 1, 0));
    this.results.replaceChildren();

    if (this.visible.length === 0) {
      const empty = this.input.value.trim() ? t("palette.noMatches") : t("palette.emptyAll");
      this.results.append(el("div", "palette-empty", empty));
      return;
    }

    let current: HTMLElement | undefined;
    let currentName = "";
    this.visible.forEach((entry, index) => {
      if (!current || entry.section !== currentName) {
        currentName = entry.section;
        current = el("div", "palette-section");
        current.append(el("div", "sec-title", entry.section));
        this.results.append(current);
      }
      const row = el("div", "palette-item");
      if (index === this.selected) row.classList.add("hi");
      if (entry.disabledReason) {
        row.classList.add("disabled");
        row.title = entry.disabledReason;
      }
      const main = el("div", "p-main");
      main.append(el("div", entry.titleIsCommand ? "p-name mono" : "p-name", entry.title));
      if (entry.subtitle) main.append(el("div", "p-cmd", entry.subtitle));
      row.append(el("div", `p-icon ${entry.icon === "SSH" ? "ssh" : "shell"}`, entry.icon), main);
      if (entry.count !== undefined)
        row.append(el("div", "p-count", t("palette.countSuffix", { count: String(entry.count) })));
      row.addEventListener("mousemove", () => this.select(index));
      row.addEventListener("click", () => this.runSelected());
      current.append(row);
    });
    this.results.querySelector(".palette-item.hi")?.scrollIntoView({ block: "nearest" });
  }

  private select(index: number) {
    if (index === this.selected) return;
    this.selected = index;
    this.results.querySelectorAll(".palette-item").forEach((row, i) => {
      row.classList.toggle("hi", i === index);
    });
  }

  private onKey(e: KeyboardEvent) {
    // Enter or arrows that commit a Hangul syllable belong to the IME, not the list.
    if (e.isComposing || e.keyCode === 229) return;
    const count = this.visible.length;
    switch (e.key) {
      case "ArrowDown":
        e.preventDefault();
        if (count) this.select((this.selected + 1) % count);
        this.scrollSelected();
        break;
      case "ArrowUp":
        e.preventDefault();
        if (count) this.select((this.selected - 1 + count) % count);
        this.scrollSelected();
        break;
      case "Enter":
        e.preventDefault();
        this.runSelected();
        break;
      case "Escape":
        e.preventDefault();
        this.close();
        break;
      case "e":
      case "E":
        if (e.metaKey) {
          e.preventDefault();
          this.editSelected();
        }
        break;
    }
  }

  private scrollSelected() {
    this.results.querySelector(".palette-item.hi")?.scrollIntoView({ block: "nearest" });
  }

  /** ⌘E: edit a connection, or keep a frequent command in the saved list. */
  private editSelected() {
    const entry = this.visible[this.selected];
    if (!entry) return;
    if (entry.profile) {
      this.dismiss();
      this.editProfile(entry.profile.id);
    } else if (entry.unsaved) {
      this.close();
      void this.saveCommand(entry.run).then((ok) => ok && this.savedToast());
    }
  }

  private runSelected() {
    const entry = this.visible[this.selected];
    if (!entry || entry.disabledReason) return;
    const session = this.getSession();
    this.close();
    if (entry.profile) this.connect(entry.profile);
    else session?.run(entry.run);
  }
}
