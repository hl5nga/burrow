import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { deferred, settle } from "../test/harness.mjs";

const { AgentMonitor } = await import("./agents.ts");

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
