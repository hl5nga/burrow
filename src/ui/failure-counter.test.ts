import { test } from "node:test";
import assert from "node:assert/strict";
import { FailureCounter } from "./failure-counter.ts";

test("only consecutive failures reach the limit", () => {
  const f = new FailureCounter(3);
  assert.equal(f.failed("a"), false);
  assert.equal(f.failed("a"), false);
  f.succeeded("a");
  assert.equal(f.stale("a"), false);
  assert.equal(f.failed("a"), false);
  assert.equal(f.failed("a"), false);
  assert.equal(f.stale("a"), true);
  assert.equal(f.failed("a"), true);
  assert.equal(f.failed("a"), true);
  // Hosts are counted apart.
  assert.equal(f.failed("b"), false);
});
