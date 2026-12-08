import assert from "node:assert/strict";
import test from "node:test";
import { MemoryBaseStorage } from "../src/base-store";
import { isConflictCopyPath } from "../src/merge";
import { device, FakeServer, settle } from "./helpers/fakes";

async function twoDevices(options: { clockA?: () => number; clockB?: () => number } = {}) {
  const server = new FakeServer();
  const a = await device("rufipc", server, { clock: options.clockA });
  const b = await device("rufiwork", server, { clock: options.clockB });
  return { server, a, b };
}

const content = async (d: { files: { read(p: string): Promise<string | undefined> } }, path: string) => d.files.read(path);

test("a new note reaches the other device", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "hello\n");
  await settle(server, [a, b]);
  assert.equal(await content(b, "Plan.md"), "hello\n");
  assert.equal(server.rows.get("Plan.md")?.updatedBy, "rufipc");
});

test("concurrent edits to different lines are both kept on both devices", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "one\ntwo\nthree\n");
  await settle(server, [a, b]);

  // Both edit before either pulls.
  a.files.write("Plan.md", "one A\ntwo\nthree\n");
  b.files.write("Plan.md", "one\ntwo\nthree B\n");
  await a.core.syncPath("Plan.md", { localEvent: true });
  await b.core.syncPath("Plan.md", { localEvent: true });
  await settle(server, [a, b]);

  assert.equal(await content(a, "Plan.md"), "one A\ntwo\nthree B\n");
  assert.equal(await content(b, "Plan.md"), "one A\ntwo\nthree B\n");
  assert.equal(server.rows.get("Plan.md")?.content, "one A\ntwo\nthree B\n");
  assert.deepEqual([...a.notices, ...b.notices], []);
});

test("device clocks do not decide the winner", async () => {
  // A's clock is a year behind, B's a year ahead. With last-write-wins by mtime, B would win outright.
  const { server, a, b } = await twoDevices({ clockA: () => 1_000, clockB: () => Date.now() + 31_536_000_000 });
  await a.edit("Clock.md", "x\nshared\ny\n");
  await settle(server, [a, b]);
  a.files.write("Clock.md", "x from A\nshared\ny\n");
  b.files.write("Clock.md", "x\nshared\ny from B\n");
  await b.core.syncPath("Clock.md", { localEvent: true });
  await a.core.syncPath("Clock.md", { localEvent: true });
  await settle(server, [a, b]);
  assert.equal(await content(a, "Clock.md"), "x from A\nshared\ny from B\n");
  assert.equal(await content(b, "Clock.md"), "x from A\nshared\ny from B\n");
});

test("overlapping edits keep the local text and save the other version once, with no ping-pong", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "a\nb\nc\n");
  await settle(server, [a, b]);

  a.files.write("Plan.md", "a\nfrom A\nc\n");
  b.files.write("Plan.md", "a\nfrom B\nc\n");
  await a.core.syncPath("Plan.md", { localEvent: true });
  await b.core.syncPath("Plan.md", { localEvent: true });
  await settle(server, [a, b]);
  const revisionAfterConflict = server.revision;

  // B was second, so B keeps its text and B's notice names the copy with A's text.
  assert.equal(await content(b, "Plan.md"), "a\nfrom B\nc\n");
  assert.equal(await content(a, "Plan.md"), "a\nfrom B\nc\n");
  const copies = [...b.files.files.keys()].filter(isConflictCopyPath);
  assert.equal(copies.length, 1);
  assert.match(copies[0], /^Plan \(conflict, rufipc, /);
  assert.equal(await content(b, copies[0]), "a\nfrom A\nc\n");
  assert.equal(await content(a, copies[0]), "a\nfrom A\nc\n");
  assert.equal(b.notices.length, 1);

  // More pulls change nothing: no new copies and no new revisions.
  await settle(server, [a, b]);
  await settle(server, [a, b]);
  assert.equal(server.revision, revisionAfterConflict);
  assert.equal([...a.files.files.keys()].filter(isConflictCopyPath).length, 1);
});

test("conflict copies are not embedded", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "a\nb\nc\n");
  await settle(server, [a, b]);
  a.files.write("Plan.md", "a\nA\nc\n");
  b.files.write("Plan.md", "a\nB\nc\n");
  await a.core.syncPath("Plan.md", { localEvent: true });
  const embedsBefore = b.embeds;
  await b.core.syncPath("Plan.md", { localEvent: true });
  await b.core.reconcilePass();
  // One embedding for B's own text; none for the copy.
  assert.equal(b.embeds - embedsBefore, 1);
});

// Issue #1: without an embedding server only tombstones reached the server.
test("without an embedding server, notes, edits and renames reach the other device", async () => {
  const server = new FakeServer();
  const a = await device("rufipc", server, { embedDimensions: null });
  const b = await device("rufiwork", server, { embedDimensions: null });
  await a.edit("Untitled.md", "");
  await a.edit("Untitled.md", "first text\n");
  await a.rename("Untitled.md", "Plan.md");
  await a.edit("Plan.md", "first text\nmore\n");
  await settle(server, [a, b]);

  assert.equal(await content(b, "Plan.md"), "first text\nmore\n");
  assert.equal(await content(b, "Untitled.md"), undefined);
  assert.equal(server.rows.get("Plan.md")?.deleted, false);
  assert.equal(server.embeddings.get("Plan.md"), null);
  assert.deepEqual(a.errors, []);
  assert.ok(a.outcomes.length > 0 && a.outcomes.every(Boolean));
});

test("a stale delete does not remove a newer edit (edit beats delete)", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Keep.md", "v1\n");
  await settle(server, [a, b]);

  await b.edit("Keep.md", "v2 edited on B\n");
  await a.remove("Keep.md"); // A has not pulled B's edit.
  await settle(server, [a, b]);

  assert.equal(await content(a, "Keep.md"), "v2 edited on B\n");
  assert.equal(await content(b, "Keep.md"), "v2 edited on B\n");
  assert.equal(server.rows.get("Keep.md")?.deleted, false);
});

test("a local edit of a note deleted on another device brings it back", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Keep.md", "v1\n");
  await settle(server, [a, b]);
  await a.remove("Keep.md");
  await b.edit("Keep.md", "v1\nmore\n");
  await settle(server, [a, b]);
  assert.equal(await content(a, "Keep.md"), "v1\nmore\n");
  assert.equal(server.rows.get("Keep.md")?.deleted, false);
});

test("a plain delete reaches the other device", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Gone.md", "x\n");
  await settle(server, [a, b]);
  await a.remove("Gone.md");
  await settle(server, [a, b]);
  assert.equal(await content(b, "Gone.md"), undefined);
  assert.deepEqual(b.files.trashed, ["Gone.md"]);
});

test("a rename moves the file on the other device instead of deleting and creating it", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Old.md", "text\n");
  await settle(server, [a, b]);
  await a.rename("Old.md", "Folder/New.md");
  await settle(server, [a, b]);
  assert.equal(await content(b, "Old.md"), undefined);
  assert.equal(await content(b, "Folder/New.md"), "text\n");
  assert.deepEqual(b.files.trashed, []);
  assert.equal(server.rows.get("Old.md")?.renamedTo, "Folder/New.md");
});

test("an edit on one device and a rename on another end up as one note at the new path", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Old.md", "line 1\nline 2\nline 3\n");
  await settle(server, [a, b]);

  await a.rename("Old.md", "New.md");
  a.files.write("New.md", "line 1 renamed side\nline 2\nline 3\n");
  await a.core.syncPath("New.md", { localEvent: true });
  await b.edit("Old.md", "line 1\nline 2\nline 3 edit side\n");
  await settle(server, [a, b]);

  for (const d of [a, b]) {
    assert.equal(await content(d, "Old.md"), undefined, `${d.name} still has Old.md`);
    assert.equal(await content(d, "New.md"), "line 1 renamed side\nline 2\nline 3 edit side\n", d.name);
  }
  assert.equal(server.rows.get("Old.md")?.deleted, true);
});

test("a rename on this device merges an edit made elsewhere at the old path", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Old.md", "one\ntwo\nthree\n");
  await settle(server, [a, b]);

  await b.edit("Old.md", "one\ntwo\nthree B\n");
  // A renames before it pulls B's edit.
  await a.rename("Old.md", "New.md");
  await settle(server, [a, b]);

  for (const d of [a, b]) {
    assert.equal(await content(d, "Old.md"), undefined, d.name);
    assert.equal(await content(d, "New.md"), "one\ntwo\nthree B\n", d.name);
  }
});

test("a rename that changes only the letter case works on a case-insensitive device", async () => {
  const server = new FakeServer();
  const a = await device("rufipc", server);
  const mac = await device("rufimac", server, { caseInsensitive: true });
  await a.edit("Todo.md", "x\n");
  await settle(server, [a, mac]);
  await a.rename("Todo.md", "TODO.md");
  await settle(server, [a, mac]);
  assert.deepEqual(mac.files.list(), ["TODO.md"]);
  assert.deepEqual(mac.notices, []);
});

test("a wiped vault folder does not delete notes on the server until the user confirms", async () => {
  const { server, a, b } = await twoDevices();
  for (let i = 0; i < 25; i++) await a.edit(`Notes/n${i}.md`, `note ${i}\n`);
  await settle(server, [a, b]);

  // The folder disappears while the app is closed, then the app starts.
  for (let i = 0; i < 25; i++) a.files.files.delete(`Notes/n${i}.md`);
  await a.core.reconcilePass();

  assert.equal([...server.rows.values()].filter((row) => row.deleted).length, 0);
  assert.equal(a.core.outgoingGuard.size, 25);
  assert.equal(a.notices.length, 1);

  // A second reconcile does not notify again and still deletes nothing.
  await a.core.reconcilePass();
  assert.equal(a.notices.length, 1);

  assert.equal(await a.core.restoreHeldOutgoing(), 25);
  assert.equal(await content(a, "Notes/n7.md"), "note 7\n");
  await settle(server, [a, b]);
  assert.equal(b.files.list().length, 25);
});

test("held deletions are applied when the user confirms", async () => {
  const { server, a, b } = await twoDevices();
  for (let i = 0; i < 25; i++) await a.edit(`n${i}.md`, `${i}\n`);
  await settle(server, [a, b]);
  for (let i = 0; i < 25; i++) a.files.files.delete(`n${i}.md`);
  await a.core.localDeletes(a.files.list().length === 0 ? Array.from({ length: 25 }, (_, i) => `n${i}.md`) : []);
  assert.equal(a.core.outgoingGuard.size, 25);
  assert.equal(await a.core.applyHeldOutgoing(), 25);
  assert.equal([...server.rows.values()].filter((row) => row.deleted).length, 25);
});

test("a mass delete from another device is held on this device", async () => {
  const { server, a, b } = await twoDevices();
  for (let i = 0; i < 25; i++) await a.edit(`n${i}.md`, `${i}\n`);
  await settle(server, [a, b]);

  // An old client with an empty vault writes tombstones.
  for (let i = 0; i < 25; i++) await server.blindWrite(`n${i}.md`, "", true);
  await b.core.pullPass();

  assert.equal(b.files.list().length, 25);
  assert.equal(b.core.incomingGuard.size, 25);
  assert.equal(b.notices.length, 1);

  assert.equal(await b.core.keepHeldIncoming(), 25);
  assert.equal([...server.rows.values()].filter((row) => row.deleted).length, 0);
});

test("a few remote deletes are applied without asking", async () => {
  const { server, a, b } = await twoDevices();
  for (let i = 0; i < 3; i++) await a.edit(`n${i}.md`, `${i}\n`);
  await settle(server, [a, b]);
  for (let i = 0; i < 3; i++) await a.remove(`n${i}.md`);
  await settle(server, [a, b]);
  assert.equal(b.files.list().length, 0);
  assert.deepEqual(b.notices, []);
});

test("upgrade: a device without bases fast-forwards notes it has an older known version of", async () => {
  const server = new FakeServer();
  server.migrate();
  // An old client still writes after the migration: v1, then v2.
  await server.blindWrite("Plan.md", "v1\n");
  await server.blindWrite("Plan.md", "v2\n");
  await server.blindWrite("Same.md", "same\n");
  const fresh = await device("rufiwork", server);
  fresh.files.write("Plan.md", "v1\n");
  fresh.files.write("Same.md", "same\n");
  fresh.files.write("LocalOnly.md", "only here\n");

  await fresh.core.reconcilePass();

  assert.equal(await content(fresh, "Plan.md"), "v2\n");
  assert.equal(server.rows.get("LocalOnly.md")?.content, "only here\n");
  assert.deepEqual(fresh.files.list().filter(isConflictCopyPath), []);
  assert.equal(fresh.bases.size, 3);
});

test("upgrade: a device that is behind on history from before the migration gets a conflict copy, not a lost edit", async () => {
  const server = new FakeServer();
  await server.blindWrite("Plan.md", "v1\n");
  await server.blindWrite("Plan.md", "v2\n");
  server.migrate();
  const fresh = await device("rufiwork", server);
  fresh.files.write("Plan.md", "v1\n");
  await fresh.core.reconcilePass();
  await fresh.core.reconcilePass();

  // The history does not know v1, so this device cannot prove that it did not edit the note.
  // The README tells users to let every device catch up on 0.1.x before the upgrade.
  assert.equal(await content(fresh, "Plan.md"), "v1\n");
  const copies = fresh.files.list().filter(isConflictCopyPath);
  assert.equal(copies.length, 1);
  assert.equal(await content(fresh, copies[0]), "v2\n");
});

test("upgrade: a local edit with no known base gets a conflict copy, never a silent overwrite", async () => {
  const server = new FakeServer();
  await server.blindWrite("Plan.md", "server text\n");
  const fresh = await device("rufiwork", server);
  fresh.files.write("Plan.md", "local text\n");
  await fresh.core.reconcilePass();
  await fresh.core.reconcilePass();

  assert.equal(await content(fresh, "Plan.md"), "local text\n");
  assert.equal(server.rows.get("Plan.md")?.content, "local text\n");
  const copies = fresh.files.list().filter(isConflictCopyPath);
  assert.equal(copies.length, 1);
  assert.equal(await content(fresh, copies[0]), "server text\n");
});

test("bases survive a restart, so an edit made while the app was closed is pushed, not overwritten", async () => {
  const server = new FakeServer();
  const storage = new MemoryBaseStorage();
  const a = await device("rufipc", server, { storage });
  await a.edit("Plan.md", "one\n");
  await a.core.reconcilePass();

  const restarted = await device("rufipc", server, { storage });
  restarted.files.files = new Map(a.files.files);
  restarted.files.write("Plan.md", "one\ntwo\n");
  await restarted.core.reconcilePass();
  assert.equal(server.rows.get("Plan.md")?.content, "one\ntwo\n");
});

test("a pull does not overwrite text typed while the pull writes the file", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "a\nb\nc\nd\n");
  await settle(server, [a, b]);
  await a.edit("Plan.md", "a A\nb\nc\nd\n");

  // B types while the pull writes.
  b.files.typeDuringNextWrite = "a\nb\nc\nd typed\n";
  await b.core.pullPass();
  await b.core.reconcilePass();

  assert.equal(await content(b, "Plan.md"), "a A\nb\nc\nd typed\n");
  await settle(server, [a, b]);
  assert.equal(await content(a, "Plan.md"), "a A\nb\nc\nd typed\n");
});

test("an error on one note does not stop the pull of the others", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Good.md", "good\n");
  await a.edit("Bad.md", "bad\n");
  const read = b.files.read.bind(b.files);
  let fail = true;
  b.files.read = async (path) => {
    if (path === "Bad.md" && fail) throw new Error("disk error");
    return read(path);
  };
  b.files.write("Bad.md", "local\n");

  await b.core.pullPass();
  assert.equal(await content(b, "Good.md"), "good\n");
  assert.equal(b.bases.cursor, server.revision);
  assert.equal(b.errors.length > 0, true);

  fail = false;
  await b.core.pullPass();
  assert.equal(b.bases.get("Bad.md") !== undefined, true);
});

test("an external write that changed nothing but the revision does not touch the file", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "same\n");
  await settle(server, [a, b]);
  b.files.files.get("Plan.md")!.mtime = 42;
  await server.blindWrite("Plan.md", "same\n");
  await b.core.pullPass();
  assert.equal(b.files.files.get("Plan.md")!.mtime, 42);
});

test("a note renamed twice before the first rename reached the server is one note at the last path", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("P.md", "text\n");
  await settle(server, [a, b]);
  // A is offline for both renames: the first sync of P happens after the second rename.
  await a.files.rename("P.md", "Q.md");
  await a.bases.set({ ...a.bases.get("P.md")!, renamedTo: "Q.md" });
  await a.rename("Q.md", "R.md");
  await settle(server, [a, b]);

  for (const d of [a, b]) {
    assert.deepEqual(d.files.list().sort(), ["R.md"], d.name);
    assert.equal(await content(d, "R.md"), "text\n");
  }
  assert.equal(server.rows.get("P.md")?.renamedTo, "R.md");
  assert.equal(server.rows.has("Q.md"), false);
});

test("a note renamed and then deleted before the rename reached the server stays deleted", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("P.md", "text\n");
  await settle(server, [a, b]);
  await a.files.rename("P.md", "Q.md");
  await a.bases.set({ ...a.bases.get("P.md")!, renamedTo: "Q.md" });
  await a.remove("Q.md");
  await a.core.localDeletes(["P.md"]);
  await settle(server, [a, b]);

  for (const d of [a, b]) assert.deepEqual(d.files.list(), [], d.name);
  assert.equal(server.rows.get("P.md")?.deleted, true);
  assert.equal(server.rows.get("P.md")?.renamedTo, null);
});

test("a note renamed back to its old path is not a rename", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("P.md", "text\n");
  await settle(server, [a, b]);
  await a.files.rename("P.md", "Q.md");
  await a.bases.set({ ...a.bases.get("P.md")!, renamedTo: "Q.md" });
  await a.rename("Q.md", "P.md");
  await settle(server, [a, b]);
  for (const d of [a, b]) assert.deepEqual(d.files.list(), ["P.md"], d.name);
  assert.equal(server.rows.get("P.md")?.deleted, false);
});

test("a pull row older than this device's own newer write does not revert the file", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "one\n");
  await settle(server, [a, b]);
  await b.edit("Plan.md", "one\nfrom b\n");
  // A's pull read the page with B's row; then A pushes an edit before the pull reaches the row.
  const page = await server.changedSince(a.bases.cursor, true);
  await a.edit("Plan.md", "zero\none\n");
  const stale = page.rows.find((row) => row.path === "Plan.md")!;
  assert.ok(stale.syncRevision < a.bases.get("Plan.md")!.revision);
  await a.core.syncPath("Plan.md", { remote: stale });

  assert.equal(await content(a, "Plan.md"), "zero\none\nfrom b\n");
});

test("a failed base write leaves memory and storage the same, so the next pass does not push a removed note back", async () => {
  const server = new FakeServer();
  const storage = new MemoryBaseStorage();
  const a = await device("rufipc", server, { storage });
  const b = await device("rufiwork", server);
  await a.edit("Plan.md", "one\n");
  await settle(server, [a, b]);
  await b.remove("Plan.md");
  await settle(server, [b]);

  const put = storage.put.bind(storage);
  storage.put = async () => {
    throw new Error("IndexedDB quota");
  };
  await a.core.pullPass();
  storage.put = put;
  await a.core.pullPass();
  await a.core.reconcilePass();

  assert.equal(server.rows.get("Plan.md")?.deleted, true);
  assert.deepEqual(a.files.list(), []);
  assert.equal(storage.records.get("Plan.md")?.deleted, true);
});

test("after a restart, files that match their base are not read again", async () => {
  const server = new FakeServer();
  const storage = new MemoryBaseStorage();
  const a = await device("rufipc", server, { storage });
  await a.edit("One.md", "one\n");
  const b = await device("rufiwork", server);
  await b.edit("Two.md", "two\n");
  await a.core.pullPass();
  await a.core.reconcilePass();

  const restarted = await device("rufipc", server, { storage });
  restarted.files.files = new Map(a.files.files);
  let reads = 0;
  const read = restarted.files.read.bind(restarted.files);
  restarted.files.read = async (path) => {
    reads += 1;
    return read(path);
  };
  await restarted.core.reconcilePass();
  assert.equal(reads, 0);

  // A changed file is still seen.
  restarted.files.write("One.md", "one\nchanged\n");
  await restarted.core.reconcilePass();
  assert.equal(server.rows.get("One.md")?.content, "one\nchanged\n");
});

test("write failures and successes reach the write-outcome hook", async () => {
  const server = new FakeServer();
  const a = await device("rufipc", server);
  await a.edit("Plan.md", "one\n");
  assert.deepEqual(a.outcomes, [true]);
  const syncWrite = server.syncWrite.bind(server);
  server.syncWrite = async () => {
    throw new Error("embedding server is down");
  };
  // A different size: a file with the same mtime and size counts as unchanged without a file event.
  a.files.write("Plan.md", "two, longer\n");
  await a.core.reconcilePass();
  assert.deepEqual(a.outcomes, [true, false]);
  server.syncWrite = syncWrite;
  await a.core.pullPass();
  assert.deepEqual(a.outcomes, [true, false, true]);
});

test("a pull waits while the editor holds unsaved text, then the save merges both edits", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "one\ntwo\nthree\n");
  await settle(server, [a, b]);
  await a.edit("Plan.md", "one A\ntwo\nthree\n");

  // B types; the editor saves about 2 seconds later.
  b.files.unsaved.set("Plan.md", "one\ntwo\nthree B\n");
  await b.core.pullPass();
  assert.equal(await content(b, "Plan.md"), "one\ntwo\nthree\n");

  b.files.unsaved.delete("Plan.md");
  await b.edit("Plan.md", "one\ntwo\nthree B\n");
  await settle(server, [a, b]);
  for (const d of [a, b]) assert.equal(await content(d, "Plan.md"), "one A\ntwo\nthree B\n", d.name);
});

test("a remote delete does not trash a note with unsaved editor text", async () => {
  const { server, a, b } = await twoDevices();
  await a.edit("Plan.md", "one\n");
  await settle(server, [a, b]);
  await a.remove("Plan.md");
  await settle(server, [a]);

  b.files.unsaved.set("Plan.md", "one\nstill typing\n");
  await b.core.pullPass();
  assert.deepEqual(b.files.list(), ["Plan.md"]);

  b.files.unsaved.delete("Plan.md");
  await b.edit("Plan.md", "one\nstill typing\n");
  await settle(server, [a, b]);
  assert.equal(server.rows.get("Plan.md")?.deleted, false);
  assert.equal(await content(a, "Plan.md"), "one\nstill typing\n");
});
