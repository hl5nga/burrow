import { test } from "node:test";
import assert from "node:assert/strict";
import { countByState } from "./statusbar-summary.ts";

test("agents are counted per state, the urgent ones first, empty states left out", () => {
  const items = [
    { label: "be", state: "working" },
    { label: "qa", state: "waiting" },
    { label: "fe", state: "working" },
  ];
  assert.deepEqual(countByState(items, ["waiting", "error", "working"]), [
    { state: "waiting", count: 1, labels: ["qa"] },
    { state: "working", count: 2, labels: ["be", "fe"] },
  ]);
  assert.deepEqual(countByState([], ["waiting"]), []);
});
