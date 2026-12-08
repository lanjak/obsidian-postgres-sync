import assert from "node:assert/strict";
import test from "node:test";
import { DeleteGuard } from "../src/delete-guard";

const paths = (n: number, prefix = "n") => Array.from({ length: n }, (_, i) => `${prefix}${i}.md`);

test("a small batch of deletes is allowed", () => {
  const guard = new DeleteGuard(20);
  assert.deepEqual(guard.offer(paths(20)), { allowed: paths(20), held: [], newlyHeld: false });
  assert.equal(guard.size, 0);
});

test("a large batch is held as a whole", () => {
  const guard = new DeleteGuard(20);
  const result = guard.offer(paths(21));
  assert.deepEqual(result.allowed, []);
  assert.equal(result.held.length, 21);
  assert.equal(result.newlyHeld, true);
  assert.equal(guard.isHeld("n3.md"), true);
});

test("while a batch is held, later deletes join it and do not notify again", () => {
  const guard = new DeleteGuard(20);
  guard.offer(paths(30));
  const later = guard.offer(["late.md"]);
  assert.deepEqual(later, { allowed: [], held: ["late.md"], newlyHeld: false });
  assert.equal(guard.size, 31);
});

test("release returns the held deletes and starts over", () => {
  const guard = new DeleteGuard(2);
  guard.offer(["a.md", "b.md", "c.md"]);
  assert.deepEqual(guard.release().sort(), ["a.md", "b.md", "c.md"]);
  assert.deepEqual(guard.offer(["d.md"]), { allowed: ["d.md"], held: [], newlyHeld: false });
});
