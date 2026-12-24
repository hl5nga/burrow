import { invoke } from "@tauri-apps/api/core";
import { getLocale, LOCALES, onLocaleChange, saveLocale, t } from "../i18n";
import { FLAG, LABEL } from "./language-chip";
import { current as theme, saveTheme, THEMES } from "./theme-settings";
import {
  ai,
  clearKey,
  DEFAULT_MODEL,
  keySaved,
  modelFor,
  PROVIDER_LABEL,
  PROVIDERS,
  saveAiSettings,
  saveKey,
  SCREEN_LINE_CHOICES,
  setModel,
  type Provider,
} from "./ai-settings";
import { showToast } from "./toast";
import { patchConfig } from "./config";
import type { SettingsPage } from "./settings-window";
import { notify, saveNotifySettings } from "./notify-settings";
import {
  current as text,
  DEFAULT_TEXT_SETTINGS,
  FONT_SIZES,
  fontSizePx,
  lineHeightFor,
  saveTextSettings,
} from "./text-settings";
import { el } from "./dom";

export interface SettingsDeps {
  /** Applies a theme to the open terminals (the page's own colors change in saveTheme). */
  applyTheme(themeId: string): void;
  /** Applies text size (px) and line height (multiplier) to the open terminals. */
  applyText(fontSize: number, lineHeight: number): void;
  copyOnSelect(): boolean;
  setCopyOnSelect(on: boolean): void;
  /** How often a command must run to be listed by itself changed. */
  thresholdChanged(): void;
  /** The AI provider, model or key changed. */
  aiChanged(): void;
}

const MAX_THRESHOLD = 20;

/** One scrolling page of settings, rebuilt when shown or changed. */
class Page implements SettingsPage {
  readonly element = el("div", "settings-page");

  constructor(
    private readonly sections: () => HTMLElement[],
    private readonly load: () => Promise<void> = async () => {},
  ) {
    // Lives for the app's lifetime (a top-level singleton, see main.ts).
    onLocaleChange(() => this.render());
  }

  render() {
    if (!this.element.hidden) this.element.replaceChildren(...this.sections());
  }

  async show() {
    this.render();
    await this.load();
    this.render();
  }
}

/**
 * The General, Appearance and AI pages of the Settings window. Changes apply at
 * once and are saved.
 */
export class SettingsPages {
  readonly general = new Page(
    () => [
      this.languageSection(),
      this.notifySection(),
      this.terminalSection(),
      this.panelSection(),
    ],
    () => this.loadThreshold(),
  );
  readonly appearance = new Page(() => [this.themeSection(), this.textSection()]);
  readonly ai = new Page(
    () => [this.aiSection()],
    () => this.refreshKeys(),
  );
  /** Whether each provider has a key in the Keychain (the key itself is never readable). */
  private keyState: Partial<Record<Provider, boolean>> = {};
  private threshold = 0;

  constructor(private readonly deps: SettingsDeps) {}

  private async loadThreshold() {
    const config = await invoke<{ promotionThreshold: number }>("store_get", { kind: "config" });
    this.threshold = config.promotionThreshold;
  }

  private async refreshKeys() {
    for (const provider of PROVIDERS) this.keyState[provider] = await keySaved(provider);
  }

  private section(title: string, ...body: HTMLElement[]): HTMLElement {
    const wrap = el("section", "settings-section");
    wrap.append(el("h4", undefined, title), ...body);
    return wrap;
  }

  private languageSection(): HTMLElement {
    const menu = el("div", "theme-menu settings-row");
    for (const id of LOCALES) {
      const opt = el("button", id === getLocale() ? "theme-option active" : "theme-option");
      opt.type = "button";
      opt.textContent = `${FLAG[id]} ${LABEL[id]}`;
      opt.addEventListener("click", () => void saveLocale(id));
      menu.append(opt);
    }
    return this.section(t("language.label"), menu);
  }

  private themeSection(): HTMLElement {
    const menu = el("div", "theme-menu settings-row");
    for (const def of THEMES) {
      const opt = el("button", def.id === theme.theme ? "theme-option active" : "theme-option");
      opt.type = "button";
      opt.append(
        el("span", `theme-swatch swatch-${def.id}`),
        el("span", "", t(`themeChip.themes.${def.id}`)),
      );
      opt.addEventListener("click", async () => {
        await saveTheme(def.id);
        this.deps.applyTheme(def.id);
        this.appearance.render();
      });
      menu.append(opt);
    }
    return this.section(t("themeChip.title"), menu);
  }

  private async setText(next: Partial<{ fontLevel: number; lineLevel: number }>) {
    const settings = { fontLevel: text.fontLevel, lineLevel: text.lineLevel, ...next };
    await saveTextSettings(settings);
    this.deps.applyText(fontSizePx(settings.fontLevel), lineHeightFor(settings.lineLevel));
    this.appearance.render();
  }

  private textSection(): HTMLElement {
    const fontRow = el("div", "text-row");
    fontRow.append(
      el("span", "text-row-label", t("textChip.fontSizeLabel")),
      el("span", "text-row-level", `${text.fontLevel}/${FONT_SIZES.length}`),
    );
    const stepper = el("div", "text-stepper");
    const dec = el("button", "text-step", "－");
    const preview = el("span", "text-preview", t("textChip.preview"));
    preview.style.fontSize = `${fontSizePx(text.fontLevel)}px`;
    const inc = el("button", "text-step", "＋");
    dec.type = inc.type = "button";
    dec.disabled = text.fontLevel <= 1;
    inc.disabled = text.fontLevel >= FONT_SIZES.length;
    dec.addEventListener("click", () => void this.setText({ fontLevel: text.fontLevel - 1 }));
    inc.addEventListener("click", () => void this.setText({ fontLevel: text.fontLevel + 1 }));
    stepper.append(dec, preview, inc);
    fontRow.append(stepper);

    const lineRow = el("div", "text-row");
    lineRow.append(el("span", "text-row-label", t("textChip.lineHeightLabel")));
    const toggle = el("div", "type-toggle");
    [t("textChip.lineNarrow"), t("textChip.lineNormal"), t("textChip.lineWide")].forEach(
      (label, i) => {
        const level = i + 1;
        const opt = el("button", level === text.lineLevel ? "opt active" : "opt", label);
        opt.type = "button";
        opt.addEventListener("click", () => void this.setText({ lineLevel: level }));
        toggle.append(opt);
      },
    );
    lineRow.append(toggle);

    const reset = el("button", "text-reset", t("textChip.reset"));
    reset.type = "button";
    reset.hidden =
      text.fontLevel === DEFAULT_TEXT_SETTINGS.fontLevel &&
      text.lineLevel === DEFAULT_TEXT_SETTINGS.lineLevel;
    reset.addEventListener("click", () => void this.setText({ ...DEFAULT_TEXT_SETTINGS }));
    return this.section(t("textChip.head"), fontRow, lineRow, reset);
  }

  private notifySection(): HTMLElement {
    const row = el("label", "check ai-check");
    const done = el("input");
    done.type = "checkbox";
    done.checked = notify.agentDone;
    done.addEventListener("change", async () => {
      await saveNotifySettings(done.checked);
      this.general.render();
    });
    row.append(done, document.createTextNode(` ${t("settings.notifyAgentDone")}`));
    return this.section(
      t("settings.notifyHead"),
      row,
      el("p", "ai-hint", t("settings.notifyHint")),
    );
  }

  private aiSection(): HTMLElement {
    const provider = ai.provider;
    const providerRow = el("div", "text-row");
    providerRow.append(el("span", "text-row-label", t("ai.settings.provider")));
    const toggle = el("div", "type-toggle");
    for (const id of PROVIDERS) {
      const opt = el("button", id === provider ? "opt active" : "opt", PROVIDER_LABEL[id]);
      opt.type = "button";
      opt.addEventListener("click", async () => {
        await saveAiSettings({ provider: id });
        this.ai.render();
        this.deps.aiChanged();
      });
      toggle.append(opt);
    }
    providerRow.append(toggle);

    const modelRow = el("label", "ai-field");
    modelRow.append(el("span", "text-row-label", t("ai.settings.model")));
    const model = el("input", "ai-input");
    model.type = "text";
    model.spellcheck = false;
    model.autocomplete = "off";
    model.placeholder = DEFAULT_MODEL[provider];
    model.value = modelFor(provider);
    model.addEventListener("change", async () => {
      await setModel(provider, model.value.trim());
      this.deps.aiChanged();
    });
    modelRow.append(model);

    const keyRow = el("div", "ai-field");
    keyRow.append(
      el("span", "text-row-label", t("ai.settings.key", { provider: PROVIDER_LABEL[provider] })),
    );
    if (this.keyState[provider]) {
      const saved = el("span", "ai-key-saved", t("ai.settings.keySaved"));
      const clear = el("button", "btn ghost", t("ai.settings.keyClear"));
      clear.type = "button";
      clear.addEventListener("click", async () => {
        await clearKey(provider).catch(() => {});
        this.keyState[provider] = false;
        this.ai.render();
        this.deps.aiChanged();
      });
      keyRow.append(saved, clear);
    } else {
      const input = el("input", "ai-input");
      input.type = "password";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.placeholder = t("ai.settings.keyPlaceholder");
      const save = el("button", "btn", t("ai.settings.keySave"));
      save.type = "button";
      const submit = async () => {
        const key = input.value.trim();
        if (!key) return;
        try {
          await saveKey(provider, key);
        } catch (err) {
          showToast(t("ai.settings.keyFailed", { error: String(err) }));
          return;
        }
        this.keyState[provider] = true;
        this.ai.render();
        this.deps.aiChanged();
      };
      save.addEventListener("click", () => void submit());
      input.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.isComposing) {
          e.preventDefault();
          void submit();
        }
      });
      keyRow.append(input, save);
    }

    const screenRow = el("label", "check ai-check");
    const include = el("input");
    include.type = "checkbox";
    include.checked = ai.includeScreen;
    include.addEventListener("change", async () => {
      await saveAiSettings({ includeScreen: include.checked });
      this.ai.render();
      this.deps.aiChanged();
    });
    screenRow.append(include, document.createTextNode(` ${t("ai.settings.includeScreen")}`));

    const linesRow = el("div", "text-row");
    linesRow.append(el("span", "text-row-label", t("ai.settings.lines")));
    const lines = el("div", "type-toggle");
    for (const n of SCREEN_LINE_CHOICES) {
      const opt = el("button", n === ai.screenLines ? "opt active" : "opt", String(n));
      opt.type = "button";
      opt.disabled = !ai.includeScreen;
      opt.addEventListener("click", async () => {
        await saveAiSettings({ screenLines: n });
        this.ai.render();
        this.deps.aiChanged();
      });
      lines.append(opt);
    }
    linesRow.append(lines);

    return this.section(
      t("ai.settings.head"),
      providerRow,
      modelRow,
      keyRow,
      el("p", "ai-hint", t("ai.settings.keyHint")),
      screenRow,
      linesRow,
    );
  }

  private terminalSection(): HTMLElement {
    const row = el("label", "check ai-check");
    const copy = el("input");
    copy.type = "checkbox";
    copy.checked = this.deps.copyOnSelect();
    copy.addEventListener("change", () => this.deps.setCopyOnSelect(copy.checked));
    row.append(copy, document.createTextNode(` ${t("keybindings.toggles.copyOnSelect")}`));
    return this.section(t("settings.terminalHead"), row);
  }

  private panelSection(): HTMLElement {
    const set = async (value: number) => {
      this.threshold = Math.min(MAX_THRESHOLD, Math.max(1, value));
      await patchConfig({ promotionThreshold: this.threshold });
      this.deps.thresholdChanged();
      this.general.render();
    };
    const less = el("button", "text-step", "－");
    less.title = t("frequentPanel.thresholdLess");
    less.disabled = this.threshold <= 1;
    less.addEventListener("click", () => void set(this.threshold - 1));
    const more = el("button", "text-step", "＋");
    more.title = t("frequentPanel.thresholdMore");
    more.disabled = this.threshold >= MAX_THRESHOLD;
    more.addEventListener("click", () => void set(this.threshold + 1));
    less.type = more.type = "button";
    const row = el("div", "text-row");
    const stepper = el("div", "text-stepper");
    stepper.append(less, more);
    row.append(
      el(
        "span",
        "text-row-label",
        t("frequentPanel.autoThreshold", { threshold: String(this.threshold) }),
      ),
      stepper,
    );
    return this.section(t("settings.panelHead"), row);
  }
}
