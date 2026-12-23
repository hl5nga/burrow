import { test } from "node:test";
import assert from "node:assert/strict";
import { joinWrapped, type Row } from "./wrapped.ts";

const row = (text: string, more: Partial<Row> = {}): Row => ({
  text,
  wrapped: false,
  full: false,
  ...more,
});

test("wrapped rows are joined, separate lines are not", () => {
  assert.equal(joinWrapped([row("ls   "), row("a b  ")]), "ls\na b");
  assert.equal(joinWrapped([row("say "), row("hello", { wrapped: true })]), "say hello");
});

test("a full row running into more of the same token is joined without the wrap mark", () => {
  assert.equal(
    joinWrapped([row("key sk-ant-ap", { full: true }), row("i03-rest ")]),
    "key sk-ant-api03-rest",
  );
  // A full separator line followed by text stays on its own line.
  assert.equal(joinWrapped([row("──────", { full: true }), row("done")]), "──────\ndone");
  assert.equal(joinWrapped([row("abcdef", { full: true }), row(" next")]), "abcdef\n next");
});
