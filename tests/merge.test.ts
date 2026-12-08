import assert from "node:assert/strict";
import test from "node:test";
import { conflictCopyPath, isConflictCopyPath, mergeNote } from "../src/merge";

test("edits to different lines merge cleanly", () => {
  const base = "one\ntwo\nthree\n";
  const local = "one LOCAL\ntwo\nthree\n";
  const remote = "one\ntwo\nthree REMOTE\n";
  assert.deepEqual(mergeNote(base, local, remote), { clean: true, text: "one LOCAL\ntwo\nthree REMOTE\n" });
});

test("the same edit on both sides is not a conflict", () => {
  assert.deepEqual(mergeNote("a\nb\n", "a\nB\n", "a\nB\n"), { clean: true, text: "a\nB\n" });
});

test("edits to the same line conflict and show both sides between markers", () => {
  const result = mergeNote("a\nb\nc\n", "a\nlocal\nc\n", "a\nremote\nc\n");
  assert.equal(result.clean, false);
  assert.ok(!result.clean);
  assert.equal(result.withMarkers, "a\n<<<<<<< this device\nlocal\n=======\nremote\n>>>>>>> other device\nc\n");
});

test("line endings follow the local file", () => {
  const result = mergeNote("a\r\nx\r\nb\r\n", "a1\r\nx\r\nb\r\n", "a\nx\nb2\n");
  assert.deepEqual(result, { clean: true, text: "a1\r\nx\r\nb2\r\n" });
});

test("a changed trailing newline does not break the merge", () => {
  assert.deepEqual(mergeNote("a\nx\nb", "a\nx\nb\n", "A\nx\nb"), { clean: true, text: "A\nx\nb\n" });
});

test("edits on adjacent lines conflict, as in git and diff3", () => {
  assert.equal(mergeNote("a\nb\n", "a1\nb\n", "a\nb2\n").clean, false);
});

test("lines that both sides add at the same place are both kept, local first", () => {
  const base = "# Journal\n- 09:00 coffee\n";
  const local = "# Journal\n- 09:00 coffee\n- 10:00 typed by hand\n";
  const remote = "# Journal\n- 09:00 coffee\n- 10:01 appended by notes-axi\n";
  assert.deepEqual(mergeNote(base, local, remote), {
    clean: true,
    text: "# Journal\n- 09:00 coffee\n- 10:00 typed by hand\n- 10:01 appended by notes-axi\n",
  });
});

test("an insertion next to a changed line still conflicts", () => {
  assert.equal(mergeNote("a\nb\n", "a\nb changed\n", "a\nb\nnew\n").clean, false);
  assert.equal(mergeNote("a\nb\n", "a\nX\n", "a\nY\nnew\n").clean, false);
});

test("a flow list in frontmatter merges item by item", () => {
  const base = "---\ntags: [x]\n---\nbody\n";
  const local = "---\ntags: [x, local]\n---\nbody\n";
  const remote = "---\ntags: [x, remote]\n---\nbody\n";
  assert.deepEqual(mergeNote(base, local, remote), { clean: true, text: "---\ntags: [x, local, remote]\n---\nbody\n" });
});

test("an item removed on one side of a flow list stays removed", () => {
  const base = "---\ntags: [a, b, c]\n---\n";
  const local = "---\ntags: [a, c, d]\n---\n";
  const remote = "---\ntags: [a, b, c, e]\n---\n";
  assert.deepEqual(mergeNote(base, local, remote), { clean: true, text: "---\ntags: [a, c, d, e]\n---\n" });
});

test("a block list in frontmatter keeps the additions of both sides", () => {
  const base = "---\ntags:\n  - x\n---\nbody\n";
  const local = "---\ntags:\n  - x\n  - local\n---\nbody\n";
  const remote = "---\ntags:\n  - x\n  - remote\n---\nbody\n";
  assert.deepEqual(mergeNote(base, local, remote), { clean: true, text: "---\ntags:\n  - x\n  - local\n  - remote\n---\nbody\n" });
});

test("overlapping changes to a multi-line value give a conflict, not a silent pick", () => {
  const base = "---\nnote: |\n  one\n---\nbody\n";
  const local = "---\nnote: |\n  ONE\n---\nbody\n";
  const remote = "---\nnote: |\n  uno\n---\nbody\n";
  assert.equal(mergeNote(base, local, remote).clean, false);
});

test("a key deleted on one side and changed on the other gives a conflict", () => {
  assert.equal(mergeNote("---\na: 1\nb: 2\n---\n", "---\na: 1\n---\n", "---\na: 1\nb: 3\n---\n").clean, false);
});

test("frontmatter keys merge one by one, and the local value wins on the same key", () => {
  const base = "---\ntitle: Plan\nmodified: 1\n---\nbody\n";
  const local = "---\ntitle: Plan\nmodified: 2\n---\nbody local\n";
  const remote = "---\ntitle: Plan v2\nmodified: 3\ntags:\n  - work\n---\nbody\n";
  assert.deepEqual(mergeNote(base, local, remote), {
    clean: true,
    text: "---\ntitle: Plan v2\nmodified: 2\ntags:\n  - work\n---\nbody local\n",
  });
});

test("a key removed on one side and unchanged on the other is removed", () => {
  const base = "---\na: 1\nb: 2\n---\nx\n";
  const local = "---\na: 1\n---\nx\n";
  const remote = "---\na: 1\nb: 2\n---\ny\n";
  assert.deepEqual(mergeNote(base, local, remote), { clean: true, text: "---\na: 1\n---\ny\n" });
});

test("frontmatter that is not simple YAML falls back to a line merge", () => {
  const base = "---\n- list item\n---\nx\n";
  const local = "---\n- list item\n---\nx local\n";
  const remote = "---\n- list item 2\n---\nx\n";
  assert.deepEqual(mergeNote(base, local, remote), { clean: true, text: "---\n- list item 2\n---\nx local\n" });
});

test("a conflict copy name is the same for the same remote version", () => {
  const when = new Date(2026, 11, 8, 9, 40).getTime();
  const first = conflictCopyPath("Work/Plan.md", "rufipc", when);
  assert.equal(first, "Work/Plan (conflict, rufipc, 2026-12-08 0940).md");
  assert.equal(conflictCopyPath("Work/Plan.md", "rufipc", when), first);
  assert.equal(conflictCopyPath("Work/Plan.md", "rufipc", when, 1), "Work/Plan (conflict, rufipc, 2026-12-08 0940) 2.md");
});

test("conflict copies are recognised, also with a counter, and device names are made safe", () => {
  const when = new Date(2026, 11, 8, 9, 40).getTime();
  assert.equal(isConflictCopyPath(conflictCopyPath("Plan.md", "a/b:c", when)), true);
  assert.equal(isConflictCopyPath(conflictCopyPath("Plan.md", "", when, 3)), true);
  assert.equal(isConflictCopyPath("Plan.md"), false);
  assert.equal(conflictCopyPath("Plan.md", "a/b:c", when), "Plan (conflict, a-b-c, 2026-12-08 0940).md");
});
