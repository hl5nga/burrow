import { test } from "node:test";
import assert from "node:assert/strict";
import { Element } from "../test/harness.mjs";

const { AgentBar } = await import("./agent-bar.ts");

const items = [
  { label: "cpo", state: "done" as const, pane: { profileId: "p", paneId: "%1" } },
  { label: "be", state: "waiting" as const, pane: { profileId: "p", paneId: "%2" } },
  { label: "fe", state: "done" as const, pane: { profileId: "p", paneId: "%3" } },
];

/** A status bar `room` px wide, in which every chip takes 100. */
function setup(room: number) {
  const bar: any = new Element();
  const chips: any = new Element();
  const cwd: any = new Element();
  bar.append(cwd, chips);
  bar.clientWidth = room;
  Object.defineProperty(bar, "scrollWidth", { get: () => chips.children.length * 100 });
  const went: string[] = [];
  let opened = 0;
  const view = new AgentBar(
    chips,
    (pane) => went.push(pane.paneId),
    () => opened++,
  );
  const texts = () =>
    chips.children.map((c: any) => c.children[1]?.textContent ?? c.textContent).join(" ");
  return { view, chips, cwd, bar, went, texts, opened: () => opened };
}

test("a chip goes to its window, and the last button opens the dashboard", () => {
  const s = setup(1000);
  s.view.update(items);
  assert.equal(s.texts(), "cpo be fe ⋯");
  s.chips.children[1].click();
  assert.deepEqual(s.went, ["%2"]);
  assert.equal(s.opened(), 0);
  s.chips.children[3].click();
  assert.equal(s.opened(), 1);
});

test("unchanged items keep their chips, so a click is not lost to a redraw", () => {
  const s = setup(1000);
  s.view.update(items);
  const first = s.chips.children[0];
  s.view.update(items.map((i) => ({ ...i })));
  assert.equal(s.chips.children[0], first);
  s.view.update([{ ...items[0], state: "working" }, items[1], items[2]]);
  assert.notEqual(s.chips.children[0], first);
  // The space the chips have changes with what is beside them.
  const next = s.chips.children[0];
  s.cwd.textContent = "~/a/much/longer/path";
  s.view.fit();
  assert.notEqual(s.chips.children[0], next);
});

test("counts replace the chips that don't fit", () => {
  const s = setup(350);
  s.view.update(items);
  assert.equal(s.texts(), "1 2 ⋯");
  // One window behind a count: go there. Several: the dashboard tells them apart.
  s.chips.children[0].click();
  assert.deepEqual(s.went, ["%2"]);
  s.chips.children[1].click();
  assert.equal(s.opened(), 1);
});
