import { test } from "node:test";
import assert from "node:assert/strict";
import { SingleFlight } from "./single-flight.ts";

test("a second request while one runs does not start another", async () => {
  const flight = new SingleFlight();
  let started = 0;
  let finish!: () => void;
  const job = () => {
    started++;
    return new Promise<void>((resolve) => (finish = resolve));
  };
  const first = flight.run(job);
  assert.equal(await flight.run(job), false);
  assert.equal(await flight.run(job), false);
  assert.equal(started, 1);
  finish();
  assert.equal(await first, true, "the owner hears that it was asked again");
});

test("it is free again afterwards, also after a failure", async () => {
  const flight = new SingleFlight();
  await assert.rejects(flight.run(async () => Promise.reject(new Error("x"))));
  let ran = false;
  assert.equal(await flight.run(async () => void (ran = true)), false);
  assert.ok(ran);
});
