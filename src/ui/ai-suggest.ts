import { invoke } from "@tauri-apps/api/core";
import { getLocale, onLocaleChange, t } from "../i18n";
import type { TerminalSession } from "../terminal/session";
import {
  atPasswordPrompt,
  buildPrompt,
  EXPLAIN_REQUEST,
  prepareScreen,
  parseReply,
  type Reply,
  type SecretRule,
  type Suggestion,
} from "./ai-logic";
import { ai, keySaved, modelFor, PROVIDER_LABEL, saveAiSettings } from "./ai-settings";
import { chooseDialog } from "./dialog";
import { guardPaste } from "./paste-guard";
import { showToast } from "./toast";
import { el } from "./dom";

interface Deps {
  getSession(): TerminalSession | undefined;
  /** Opens Settings… (no API key yet). */
  openSettings(): void;
  /** Pins a command in the Saved list; false if it was not stored. */
  saveCommand(cmd: string): Promise<boolean>;
}

/**
 * "Ask AI" at the top of the Commands panel (T35): describe what you want, get
 * up to three commands that fit what is on the active terminal. Suggestions are
 * only ever typed into the prompt (never run), and screen text is masked with
 * the secret patterns before it leaves the Mac.
 */
export class AiSuggest {
  readonly element = el("div", "ai-bar");
  private readonly input = el("input", "ai-input");
  private readonly askButton = el("button", "ai-ask", "↵");
  private readonly gearButton = el("button", "ai-gear", "⚙");
  private readonly explainButton = el("button", "ai-explain");
  private readonly provider = el("span", "ai-provider");
  private readonly status = el("div", "ai-status");
  private readonly note = el("div", "ai-note");
  private readonly results = el("div", "ai-results");
  private readonly sent = el("details", "ai-sent");
  private readonly sentSummary = el("summary");
  private readonly sentBody = el("pre");
  private busy = false;
  /** Bumped per request so a slow answer to an older one is dropped. */
  private serial = 0;
  private lastReply?: Reply;
  /** Whether the chosen provider has a key; without one the box stays away. */
  available = false;

  constructor(private readonly deps: Deps) {
    this.input.type = "text";
    this.input.spellcheck = false;
    this.input.autocomplete = "off";
    this.input.autocapitalize = "off";
    for (const b of [this.askButton, this.gearButton, this.explainButton]) b.type = "button";

    const row = el("div", "ai-row");
    row.append(el("span", "ai-mark", "✦"), this.input, this.askButton, this.gearButton);
    const quick = el("div", "ai-quick");
    quick.append(this.explainButton, this.provider);
    this.sent.append(this.sentSummary, this.sentBody);
    this.sent.hidden = true;
    this.status.hidden = true;
    this.note.hidden = true;
    this.element.append(row, quick, this.status, this.note, this.results, this.sent);

    this.input.addEventListener("keydown", (e) => {
      // Typing here must not trigger the panel's number and arrow shortcuts.
      e.stopPropagation();
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        void this.ask(this.input.value);
      } else if (e.key === "Escape") {
        e.preventDefault();
        this.input.blur();
        this.deps.getSession()?.focus();
      }
    });
    this.askButton.addEventListener("click", () => void this.ask(this.input.value));
    this.explainButton.addEventListener("click", () => void this.ask(EXPLAIN_REQUEST, true));
    this.gearButton.addEventListener("click", () => this.openSettings());
    this.element.classList.add("no-key");

    onLocaleChange(() => this.retranslate());
    this.retranslate();
  }

  focus() {
    void this.refresh();
    this.input.focus();
    this.input.select();
  }

  openSettings() {
    this.deps.openSettings();
  }

  /** Call when the settings may have changed (provider, model or its key). */
  async refresh() {
    this.provider.textContent = `${PROVIDER_LABEL[ai.provider]}${
      modelFor(ai.provider) ? ` · ${modelFor(ai.provider)}` : ""
    }`;
    this.available = await keySaved(ai.provider);
    this.element.classList.toggle("no-key", !this.available);
  }

  private retranslate() {
    this.input.placeholder = t("ai.placeholder");
    this.askButton.title = t("ai.ask");
    this.gearButton.title = t("ai.settings.open");
    this.explainButton.textContent = t("ai.explain");
    this.explainButton.title = t("ai.explainHint");
    this.sentSummary.textContent = t("ai.sentSummary");
    void this.refresh();
    if (this.lastReply) this.render(this.lastReply);
  }

  private setStatus(text: string, kind: "busy" | "error" | "") {
    this.status.textContent = text;
    this.status.className = kind ? `ai-status ${kind}` : "ai-status";
    this.status.hidden = !text;
  }

  /**
   * The screen the model gets: masked, trimmed, and none at a password prompt.
   * Undefined when the user's masking rules can't be read: nothing is sent then.
   */
  private async screenFor(session: TerminalSession | undefined): Promise<string | undefined> {
    if (!ai.includeScreen || !session) return "";
    const raw = session.contextText(ai.screenLines);
    if (atPasswordPrompt(raw)) {
      showToast(t("ai.passwordPrompt"));
      return "";
    }
    let rules: SecretRule[];
    try {
      rules = (await invoke<{ patterns: SecretRule[] }>("store_get", { kind: "secrets-patterns" }))
        .patterns;
    } catch {
      return undefined;
    }
    return prepareScreen(raw, ai.screenLines, rules);
  }

  /** First use with screen text: the user must know it leaves the Mac. */
  private async consent(): Promise<boolean> {
    if (!ai.includeScreen || ai.consented) return true;
    const choice = await chooseDialog(
      t("ai.consentTitle"),
      [t("ai.consentBody", { provider: PROVIDER_LABEL[ai.provider] })],
      [
        { value: "no", label: t("ai.consentNo"), kind: "ghost" },
        { value: "yes", label: t("ai.consentYes"), kind: "primary" },
      ],
    );
    if (choice !== "yes") return false;
    await saveAiSettings({ consented: true });
    return true;
  }

  private async ask(raw: string, explain = false) {
    const request = raw.trim();
    if (!request || this.busy) return;
    void this.refresh();
    if (!(await keySaved(ai.provider))) {
      this.setStatus(t("ai.noKey", { provider: PROVIDER_LABEL[ai.provider] }), "error");
      this.deps.openSettings();
      return;
    }
    if (!(await this.consent())) return;

    const session = this.deps.getSession();
    const screen = await this.screenFor(session);
    if (screen === undefined) {
      this.setStatus(t("ai.rulesFailed"), "error");
      return;
    }
    const context = session?.context();
    const host = context?.host ?? "local";
    const { system, user } = buildPrompt({
      request,
      screen,
      host,
      cwd: context?.cwd ?? "",
      branch: context?.branch ?? "",
      remote: host !== "local",
      locale: getLocale(),
    });
    this.sentBody.textContent = `${system}\n\n---\n\n${user}`;
    this.sent.hidden = false;

    const mine = ++this.serial;
    this.busy = true;
    this.askButton.disabled = this.explainButton.disabled = true;
    this.setStatus(t("ai.thinking", { provider: PROVIDER_LABEL[ai.provider] }), "busy");
    try {
      const text = await invoke<string>("ai_complete", {
        provider: ai.provider,
        model: modelFor(ai.provider),
        system,
        user,
      });
      if (mine !== this.serial) return;
      const reply = parseReply(text);
      if (!reply) {
        this.setStatus(t("ai.badReply"), "error");
        return;
      }
      this.setStatus("", "");
      this.lastReply = reply;
      this.render(reply);
      if (!explain) this.input.select();
    } catch (err) {
      if (mine === this.serial) this.setStatus(String(err), "error");
    } finally {
      if (mine === this.serial) {
        this.busy = false;
        this.askButton.disabled = this.explainButton.disabled = false;
      }
    }
  }

  private render(reply: Reply) {
    this.note.textContent = reply.note;
    this.note.hidden = !reply.note;
    this.results.replaceChildren(...reply.commands.map((s, i) => this.card(s, i + 1)));
  }

  private card(s: Suggestion, n: number): HTMLElement {
    const card = el("div", `ai-card risk-${s.risk}`);
    const head = el("div", "ai-card-head");
    head.append(el("span", "ai-card-n", String(n)));
    if (s.risk !== "low") head.append(el("span", "ai-risk", t(`ai.risk.${s.risk}`)));
    const code = el("pre", "ai-cmd", s.cmd);
    const actions = el("div", "ai-card-actions");
    const insert = el("button", "ai-act primary", t("ai.insert"));
    const copy = el("button", "ai-act", t("ai.copy"));
    const save = el("button", "ai-act", t("ai.save"));
    for (const b of [insert, copy, save]) b.type = "button";
    insert.title = t("ai.insertHint");
    insert.addEventListener("click", () => this.insert(s.cmd));
    copy.addEventListener("click", () => {
      invoke("clip_text_write", { text: s.cmd })
        .then(() => showToast(t("ai.copied"), 2500))
        .catch((err) => showToast(String(err)));
    });
    save.addEventListener("click", () => {
      void this.deps.saveCommand(s.cmd).then((ok) => ok && showToast(t("ai.saved"), 2500));
    });
    actions.append(insert, copy, save);
    card.append(head, code);
    if (s.explain) card.append(el("div", "ai-explain-text", s.explain));
    card.append(actions);
    return card;
  }

  /** Types the command into the prompt; the user presses Enter themselves. */
  private insert(cmd: string) {
    const session = this.deps.getSession();
    if (!session) return;
    if (cmd.includes("\n")) void guardPaste(session, cmd);
    else session.paste(cmd);
    session.focus();
  }
}
