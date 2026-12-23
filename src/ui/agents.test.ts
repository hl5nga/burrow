import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deferred, settle } from "../test/harness.mjs";

const { AgentMonitor } = await import("./agents.ts");
const { notify } = await import("./notify-settings.ts");

const tools = JSON.parse(
  readFileSync(new URL("../../src-tauri/src/store/agent-presets.json", import.meta.url), "utf8"),
);
const waiting = "Do you want to proceed?\n ❯ 1. Yes\n   2. No";
const panes = () => ({
  state: "panes",
  panes: [
    {
      id: "%1",
      session: "s",
      window: 1,
      index: 0,
      windowName: "be",
      command: "claude",
      active: true,
      screen: waiting,
    },
  ],
});
const tab = (id: number) => ({
  id,
  label: () => `host${id}`,
  session: () => undefined,
  isActive: () => id === 1,
  select() {},
  setBadge() {},
});

/** A monitor whose polls only run when the test asks for them. */
function monitor(hosts: string[], tmuxPanes: (profileId: string) => Promise<unknown>) {
  globalThis.__notifications = [];
  globalThis.__invoke = async (command: string, args: { kind?: string; profileId: string }) => {
    if (command === "store_get")
      return args.kind === "agent-patterns" ? { tools } : { commands: [] };
    if (command === "tmux_panes") return tmuxPanes(args.profileId);
  };
  const m = new AgentMonitor(() => hosts.map((profileId, i) => ({ profileId, tab: tab(i + 1) })));
  m.schedulePoll = () => {};
  return m;
}
const poll = async (m: any) => {
  await m.poll();
  await settle();
};

test("a failed poll keeps the state, and the approval is announced once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let fail = false;
  const m = monitor(["p"], async () => {
    if (fail) throw "timeout";
    return panes();
  });
  await settle();
  for (const failing of [false, true, false, true, false]) {
    fail = failing;
    await poll(m);
    assert.equal(m.stateOf("p", "%1"), "waiting");
    assert.equal(!!m.summaryForActiveTab()[0].stale, failing);
  }
  assert.equal(globalThis.__notifications.length, 1);

  // A host that stays unreachable is eventually forgotten.
  fail = true;
  for (let i = 0; i < 5; i++) await poll(m);
  assert.equal(m.stateOf("p", "%1"), undefined);
});

test("a host that does not answer holds up no other host", { timeout: 5000 }, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hung = deferred();
  let asked = 0;
  const m = monitor(["slow", "fast"], (profileId) => {
    if (profileId === "fast") return Promise.resolve(panes());
    asked++;
    return hung.promise;
  });
  await settle();
  await poll(m);
  await poll(m);
  assert.equal(m.stateOf("fast", "%1"), "waiting");
  assert.equal(asked, 1, "the slow host is not asked again while it is still answering");
  hung.resolve(panes());
  await settle();
  assert.equal(m.stateOf("slow", "%1"), "waiting");
});

const WORKING = "✻ Thinking… (3s · esc to interrupt)";
const DONE = "Claude Code\n> \n  ? for shortcuts";

/** Three windows of one host, each showing the screen given for it. */
const windows = (screens: Record<string, string>) => ({
  state: "panes",
  panes: Object.entries(screens).map(([name, screen], i) => ({
    id: `%${i + 1}`,
    session: "s",
    window: i + 1,
    index: 0,
    windowName: name,
    command: "claude",
    active: i === 0,
    screen,
  })),
});

test("the dashboard lists the most urgent first and keeps its rows", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  let screens = { cpo: WORKING, be: DONE, fe: waiting };
  const m: any = monitor(["p"], async () => windows(screens));
  await settle();
  await poll(m);
  m.open();
  const names = () =>
    m.list.children.filter((c: any) => c.className === "agent-row").map((c: any) => c.children);
  const title = (row: any) => row[1].children[0].children[0].textContent;
  assert.deepEqual(names().map(title), ["fe", "be", "cpo"]);
  const before = [...m.list.children];

  t.mock.timers.tick(1000);
  assert.deepEqual([...m.list.children], before, "a redraw keeps the elements");

  screens = { cpo: waiting, be: DONE, fe: DONE };
  await poll(m);
  assert.deepEqual(names().map(title), ["cpo", "be", "fe"]);
  const rows = m.list.children.filter((c: any) => c.className === "agent-row");
  assert.equal(rows[0], before[2], "the row moved, it was not rebuilt");
  m.close();
});

test("a finished window is announced once, unless a task or the setting says no", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let screen = DONE;
  let fail = false;
  const m: any = monitor(["p"], async () => {
    if (fail) throw "timeout";
    return windows({ be: screen });
  });
  await settle();
  const seen = () => globalThis.__notifications.map((n: any) => n.body);
  await poll(m);
  assert.deepEqual(seen(), [], "idle when first seen is not news");

  screen = WORKING;
  await poll(m);
  screen = "a screen the patterns do not know";
  await poll(m);
  screen = DONE;
  await poll(m);
  fail = true;
  await poll(m);
  fail = false;
  await poll(m);
  assert.deepEqual(seen(), ["host1 › s › be"]);

  for (const [claimed, agentDone] of [
    [true, true],
    [false, false],
  ]) {
    m.completionClaimed = () => claimed;
    notify.agentDone = agentDone;
    screen = WORKING;
    await poll(m);
    screen = DONE;
    await poll(m);
  }
  notify.agentDone = true;
  assert.equal(seen().length, 1);
});

test("a tab's agent is announced only if it still reads done a moment later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const m: any = monitor([], async () => windows({}));
  await settle();
  const local = tab(2); // not the tab being looked at
  m.setTab(local, "claude-code", "working");
  m.setTab(local, "claude-code", "done"); // a frame caught halfway
  t.mock.timers.tick(1000);
  m.setTab(local, "claude-code", "working");
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(globalThis.__notifications.length, 0);

  m.setTab(local, "claude-code", "done");
  t.mock.timers.tick(3000);
  await settle();
  assert.equal(globalThis.__notifications.length, 1);
});
