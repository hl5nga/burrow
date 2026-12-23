import { test } from "node:test";
import assert from "node:assert/strict";
import { Element, deferred, settle } from "../test/harness.mjs";

const { TabManager } = await import("./tabs.ts");

/** An SSH tab over a fake backend: every host check and process start is held until released. */
async function openTab() {
  const world = {
    checks: [] as ReturnType<typeof deferred>[],
    starts: [] as ReturnType<typeof deferred>[],
    disposed: false,
    handlers: undefined as any,
  };
  globalThis.__invoke = async (command: string) => {
    if (command !== "remote_reachable") return undefined;
    const check = deferred();
    world.checks.push(check);
    return check.promise;
  };
  globalThis.__open = async (_host: unknown, handlers: unknown) => {
    world.handlers = handlers;
    return {
      notice() {},
      focus() {},
      dispose: () => (world.disposed = true),
      restart: () => {
        const start = deferred();
        world.starts.push(start);
        return start.promise;
      },
    };
  };
  const quiet = () => {};
  const tabs = new TabManager(new Element(), new Element(), {
    onActiveContext: quiet,
    onHookEvent: quiet,
    onActiveConnection: quiet,
    onLastTabClosed: quiet,
    onNewTabRequest: quiet,
    reconnectVpn: async () => undefined,
  });
  await tabs.newSshTab("p", "host", false, "ssh");
  return { tabs, world };
}

/** The connection drops after having been up for a while, and the user presses Enter. */
async function dropAndPressEnter(world: Awaited<ReturnType<typeof openTab>>["world"], times = 1) {
  world.handlers.onExit(255);
  for (let i = 0; i < times; i++) {
    world.handlers.onInputWhileStopped("\r");
    await new Promise((r) => setTimeout(r, 5));
  }
}

test("pressing Enter repeatedly starts one ssh", async (t) => {
  t.mock.method(console, "error", () => {});
  const { tabs, world } = await openTab();
  await dropAndPressEnter(world, 3); // while the host is being checked
  assert.equal(world.checks.length, 1);
  world.checks[0].resolve({ state: "online" });
  await settle();
  await dropAndPressEnterAgain();
  assert.equal(world.starts.length, 1);
  world.starts[0].resolve(undefined);
  await settle();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(world.starts.length, 1);
  tabs.close();

  async function dropAndPressEnterAgain() {
    world.handlers.onInputWhileStopped("\r"); // while ssh is starting
    await new Promise((r) => setTimeout(r, 5));
  }
});

test("a tab closed while its host is being checked starts nothing", async () => {
  const { tabs, world } = await openTab();
  await dropAndPressEnter(world);
  tabs.close();
  world.checks[0].resolve({ state: "online" });
  await settle();
  assert.equal(world.starts.length, 0);
  assert.equal(world.disposed, true);
});
