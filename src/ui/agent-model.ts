/** How a Claude Code window's model and effort are written in the dashboard and the status bar. */

export interface ModelInfo {
  /** "Opus 4.7 · high" (dashboard). */
  full: string;
  /** "Opus·hi" (status bar chip). */
  short: string;
}

const EFFORT_SHORT: Record<string, string> = {
  low: "lo",
  medium: "med",
  high: "hi",
  xhigh: "xhi",
  max: "max",
};

/** "claude-sonnet-4-5-20250929" → "Sonnet 4.5"; a name that is already readable stays as is. */
export function prettyModel(name: string): string {
  const raw = name.trim();
  const match = /^claude-([a-z]+)((?:-\d{1,2}(?!\d))+)(?:-\d{8})?(?:\[.*\])?$/i.exec(raw);
  if (!match) return raw;
  const family = match[1][0].toUpperCase() + match[1].slice(1);
  const version = match[2].slice(1).replace(/-/g, ".");
  return `${family} ${version}`;
}

/** The family word alone: "Opus 4.7" → "Opus". */
export function modelFamily(name: string): string {
  return prettyModel(name).split(/\s+/)[0].slice(0, 10);
}

export function effortShort(effort: string): string {
  const key = effort.trim().toLowerCase();
  return EFFORT_SHORT[key] ?? key.slice(0, 4);
}

/** Undefined when the model is not known (no hook data), so nothing is shown. */
export function modelInfo(
  model: string | null | undefined,
  effort: string | null | undefined,
): ModelInfo | undefined {
  if (!model?.trim()) return undefined;
  const name = prettyModel(model);
  const level = effort?.trim();
  return {
    full: level ? `${name} · ${level}` : name,
    short: level ? `${modelFamily(model)}·${effortShort(level)}` : modelFamily(model),
  };
}
