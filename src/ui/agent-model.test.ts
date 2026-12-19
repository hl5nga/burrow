import { test } from "node:test";
import assert from "node:assert/strict";
import { effortShort, modelFamily, modelInfo, prettyModel } from "./agent-model.ts";

test("model ids become readable names; readable names stay", () => {
  assert.equal(prettyModel("claude-sonnet-4-5-20250929"), "Sonnet 4.5");
  assert.equal(prettyModel("claude-opus-4"), "Opus 4");
  assert.equal(prettyModel("Opus 4.7"), "Opus 4.7");
  assert.equal(prettyModel("  Haiku 5.5 "), "Haiku 5.5");
});

test("family is the first word", () => {
  assert.equal(modelFamily("Opus 4.7"), "Opus");
  assert.equal(modelFamily("claude-sonnet-4-5"), "Sonnet");
});

test("effort short forms; unknown ones are cut", () => {
  assert.equal(effortShort("high"), "hi");
  assert.equal(effortShort("XHigh"), "xhi");
  assert.equal(effortShort("medium"), "med");
  assert.equal(effortShort("ultrathink"), "ultr");
});

test("model info needs a model; effort is optional", () => {
  assert.equal(modelInfo(undefined, "high"), undefined);
  assert.equal(modelInfo("", "high"), undefined);
  assert.deepEqual(modelInfo("Opus 4.7", "high"), { full: "Opus 4.7 · high", short: "Opus·hi" });
  assert.deepEqual(modelInfo("Opus 4.7", null), { full: "Opus 4.7", short: "Opus" });
});
