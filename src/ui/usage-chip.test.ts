import { test } from "node:test";
import assert from "node:assert/strict";
import { Element, settle } from "../test/harness.mjs";

const { UsageMonitor } = await import("./usage-chip.ts");

test("a host that refuses is asked again only after a pause", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000_000 });
  let calls = 0;
  globalThis.__invoke = async () => {
    calls++;
    throw "Permission denied";
  };
  new UsageMonitor(new Element(), () => [
    { profileId: "p", label: "h", active: true, reachable: true, setLevel() {} },
  ]);
  const seconds = async (n: number) => {
    for (let i = 0; i < n; i++) {
      t.mock.timers.tick(1000);
      await settle();
    }
  };
  await seconds(10);
  assert.equal(calls, 1);
  await seconds(30);
  assert.equal(calls, 2);
});
