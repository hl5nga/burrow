import { test } from "node:test";
import assert from "node:assert/strict";
import { settle } from "../test/harness.mjs";

const { TaskPanel } = await import("./task-panel.ts");

test("a task takes over the completion notice of the window it is working in", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  globalThis.__notifications = [];
  globalThis.__invoke = async () => ({
    version: 1,
    selectedProject: "j",
    projects: [{ id: "j", name: "p", profileId: "host", tmuxSession: null, template: "" }],
    tasks: [
      {
        id: "t",
        projectId: "j",
        title: "fix",
        status: "doing",
        assignments: [{ paneId: "%1", label: "s › be", at: 0 }],
      },
    ],
  });
  let state = "working";
  let update = () => {};
  const agents: any = {
    addUpdateListener: (fn: () => void) => (update = fn),
    stateOf: () => state,
    isConnected: () => true,
    notifyText: async (_title: string, body: string) => globalThis.__notifications.push(body),
  };
  const panel: any = new TaskPanel(agents, () => "host");
  await panel.load();

  assert.equal(agents.completionClaimed("host", "%1"), false, "nothing seen working yet");
  update();
  await settle();
  assert.equal(agents.completionClaimed("host", "%1"), true);
  assert.equal(agents.completionClaimed("host", "%2"), false, "another window");

  state = "done";
  update();
  await settle();
  assert.deepEqual(globalThis.__notifications, ["fix — s › be"]);
  // Already announced: a later completion there is the monitor's to report.
  state = "working";
  update();
  await settle();
  assert.equal(agents.completionClaimed("host", "%1"), false);
});
