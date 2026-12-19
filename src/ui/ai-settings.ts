import { invoke } from "@tauri-apps/api/core";

export type Provider = "claude" | "gemini";
export const PROVIDERS: Provider[] = ["claude", "gemini"];
export const PROVIDER_LABEL: Record<Provider, string> = { claude: "Claude", gemini: "Gemini" };
/** Shown as the model field's placeholder; the backend uses the same names when the field is empty. */
export const DEFAULT_MODEL: Record<Provider, string> = {
  claude: "claude-haiku-5-5",
  gemini: "gemini-flash-latest",
};
export const SCREEN_LINE_CHOICES = [30, 60, 100, 200];

export interface AiSettings {
  provider: Provider;
  modelClaude: string;
  modelGemini: string;
  includeScreen: boolean;
  screenLines: number;
  consented: boolean;
}

export const DEFAULT_AI: AiSettings = {
  provider: "claude",
  modelClaude: "",
  modelGemini: "",
  includeScreen: true,
  screenLines: 60,
  consented: false,
};

/** Shared app-wide, like text-settings: the panel and the settings dialog read and change this. */
export const ai: AiSettings = { ...DEFAULT_AI };

type Config = Record<string, unknown>;

function toLines(value: unknown): number {
  const n = Number(value);
  return SCREEN_LINE_CHOICES.includes(n) ? n : DEFAULT_AI.screenLines;
}

export async function loadAiSettings(): Promise<void> {
  try {
    const c = await invoke<Config>("store_get", { kind: "config" });
    ai.provider = c.aiProvider === "gemini" ? "gemini" : "claude";
    ai.modelClaude = typeof c.aiModelClaude === "string" ? c.aiModelClaude : "";
    ai.modelGemini = typeof c.aiModelGemini === "string" ? c.aiModelGemini : "";
    ai.includeScreen = c.aiIncludeScreen !== false;
    ai.screenLines = toLines(c.aiScreenLines);
    ai.consented = c.aiConsented === true;
  } catch {
    // Keep the defaults.
  }
}

export async function saveAiSettings(patch: Partial<AiSettings>): Promise<void> {
  Object.assign(ai, patch);
  const config = await invoke<Config>("store_get", { kind: "config" }).catch(() => ({}));
  await invoke("store_put", {
    kind: "config",
    value: {
      ...config,
      aiProvider: ai.provider,
      aiModelClaude: ai.modelClaude,
      aiModelGemini: ai.modelGemini,
      aiIncludeScreen: ai.includeScreen,
      aiScreenLines: ai.screenLines,
      aiConsented: ai.consented,
    },
  });
}

export function modelFor(provider: Provider): string {
  return (provider === "claude" ? ai.modelClaude : ai.modelGemini).trim();
}

export function setModel(provider: Provider, model: string): Promise<void> {
  return saveAiSettings(provider === "claude" ? { modelClaude: model } : { modelGemini: model });
}

export const keySaved = (provider: Provider) =>
  invoke<boolean>("ai_key_saved", { provider }).catch(() => false);
export const saveKey = (provider: Provider, key: string) =>
  invoke<void>("ai_key_set", { provider, key });
export const clearKey = (provider: Provider) => invoke<void>("ai_key_clear", { provider });
