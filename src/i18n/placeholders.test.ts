import { test } from "node:test";
import assert from "node:assert/strict";
import ko from "./ko.ts";
import en from "./en.ts";

/** Strings the user writes a task template with: single braces are meant. */
const TEMPLATES = ["templateHint", "defaultTemplate", "defaultTemplateDoc"];

function strings(node: unknown, path: string[] = []): [string, string][] {
  if (typeof node === "string") return [[path.join("."), node]];
  return Object.entries(node as object).flatMap(([k, v]) => strings(v, [...path, k]));
}

test("placeholders use double braces, which is all t() replaces", () => {
  for (const [name, dict] of Object.entries({ ko, en })) {
    const wrong = strings(dict).filter(
      ([path, text]) =>
        !TEMPLATES.includes(path.split(".").at(-1)!) && /(?<!\{)\{\w+\}(?!\})/.test(text),
    );
    assert.deepEqual(wrong, [], name);
  }
});
