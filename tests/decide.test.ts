import assert from "node:assert/strict";
import test from "node:test";
import { decide, type BaseState, type LocalState, type RemoteState } from "../src/decide";

const live = (hash: string): LocalState => ({ exists: true, hash });
const missing: LocalState = { exists: false, hash: "" };
const base = (hash: string, revision = 10, extra: Partial<BaseState> = {}): BaseState => ({ revision, hash, deleted: false, ...extra });
const remote = (hash: string, revision = 10, extra: Partial<RemoteState> = {}): RemoteState => ({
  revision,
  hash,
  deleted: false,
  renamedTo: null,
  ...extra,
});
const tombstone = (revision: number, renamedTo: string | null = null): RemoteState => ({ revision, hash: "", deleted: true, renamedTo });

test("nothing changed on either side: nothing to do", () => {
  assert.deepEqual(decide(live("a"), base("a"), remote("a")), { kind: "none" });
});

test("only the revision changed (embedding-only update): adopt, do not pull", () => {
  assert.deepEqual(decide(live("a"), base("a", 10), remote("a", 12)), { kind: "adopt" });
});

test("only the local file changed: push against the current revision", () => {
  assert.deepEqual(decide(live("b"), base("a", 10), remote("a", 12)), { kind: "push", expected: 12 });
});

test("only the remote note changed: pull", () => {
  assert.deepEqual(decide(live("a"), base("a"), remote("c", 11)), { kind: "pull" });
});

test("both sides changed a live note: merge", () => {
  assert.deepEqual(decide(live("b"), base("a"), remote("c", 11)), { kind: "merge" });
});

test("both sides hold the same new content: adopt (also after a crash before the base was saved)", () => {
  assert.deepEqual(decide(live("b"), base("a"), remote("b", 11)), { kind: "adopt" });
});

test("a local delete of an unchanged note: tombstone against the current revision", () => {
  assert.deepEqual(decide(missing, base("a", 10), remote("a", 12)), { kind: "pushDelete", expected: 12 });
});

test("a remote delete of an unchanged note: pull (moves the file to the trash)", () => {
  assert.deepEqual(decide(live("a"), base("a"), tombstone(11)), { kind: "pull" });
});

test("edit beats delete: a local edit of a remotely deleted note is pushed back", () => {
  assert.deepEqual(decide(live("b"), base("a"), tombstone(11)), { kind: "push", expected: 11 });
});

test("edit beats delete: a remote edit of a locally deleted note comes back", () => {
  assert.deepEqual(decide(missing, base("a"), remote("c", 11)), { kind: "pull" });
});

test("a local edit of a remotely renamed note follows the rename", () => {
  assert.deepEqual(decide(live("b"), base("a"), tombstone(11, "New.md")), { kind: "followRename", target: "New.md" });
});

test("a remote edit of a locally renamed note is merged into the new path", () => {
  assert.deepEqual(decide(missing, base("a", 10, { renamedTo: "New.md" }), remote("c", 11)), {
    kind: "mergeIntoRename",
    target: "New.md",
  });
});

test("a local rename of an unchanged note: tombstone (the engine adds the rename target)", () => {
  assert.deepEqual(decide(missing, base("a", 10, { renamedTo: "New.md" }), remote("a", 10)), { kind: "pushDelete", expected: 10 });
});

test("deleted on both sides: adopt the tombstone", () => {
  assert.deepEqual(decide(missing, base("a"), tombstone(11)), { kind: "adopt" });
  assert.deepEqual(decide(missing, base("", 11, { deleted: true }), tombstone(11)), { kind: "none" });
});

test("a new local note: create only if the path is still free", () => {
  assert.deepEqual(decide(live("a"), undefined, undefined), { kind: "push", expected: null });
});

test("a new remote note: pull", () => {
  assert.deepEqual(decide(missing, undefined, remote("a")), { kind: "pull" });
});

test("no base and different content: look in the history first, never decide by time", () => {
  assert.deepEqual(decide(live("b"), undefined, remote("c")), { kind: "lookupBase" });
});

test("no base and no common version: conflict copy", () => {
  assert.deepEqual(decide(live("b"), undefined, remote("c"), { baseLookupDone: true }), { kind: "conflict" });
});

test("no base, remote deleted, local content unknown to the history: keep the note", () => {
  assert.deepEqual(decide(live("b"), undefined, tombstone(11), { baseLookupDone: true }), { kind: "push", expected: 11 });
});

test("recreated on both sides after a delete: conflict copy, there is no common text", () => {
  assert.deepEqual(decide(live("b"), base("", 11, { deleted: true }), remote("c", 12)), { kind: "conflict" });
});

test("the server row is gone: push the local note again, or forget the base", () => {
  assert.deepEqual(decide(live("a"), base("a"), undefined), { kind: "push", expected: null });
  assert.deepEqual(decide(missing, base("a"), undefined), { kind: "forget" });
  assert.deepEqual(decide(missing, undefined, undefined), { kind: "none" });
});
