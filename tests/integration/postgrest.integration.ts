// End-to-end checks against a real Postgres + PostgREST with sql/schema.sql
// applied. Run by scripts/test-db.sh, which sets NOTES_URL and NOTES_KEY.
import assert from "node:assert/strict";
import test from "node:test";
import { isConflictCopyPath } from "../../src/merge";
import { NotesApi, type Transport } from "../../src/postgrest";
import { device } from "../helpers/fakes";

const url = process.env.NOTES_URL ?? "";
const key = process.env.NOTES_KEY ?? "";

const send: Transport = async (req) => {
  const res = await fetch(req.url, {
    method: req.method,
    headers: { ...(req.contentType ? { "Content-Type": req.contentType } : {}), ...req.headers },
    body: req.body,
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, text, json };
};

const api = new NotesApi({ postgrestUrl: url, apiToken: key }, send);
const skip = url ? false : "NOTES_URL is not set; run scripts/test-db.sh";

test("the server has the 0.2.0 schema", { skip }, async () => {
  assert.equal(await api.hasThreeWaySchema(), true);
});

test("sync_write creates once, updates only at the expected revision, and stores the embedding", { skip }, async () => {
  const created = await api.syncWrite({ path: "it/a.md", content: "one", deleted: false, mtime: 1, size: 3, expectedRevision: null, updatedBy: "it" });
  assert.equal(typeof created, "number");
  assert.equal(await api.syncWrite({ path: "it/a.md", content: "x", deleted: false, mtime: 1, size: 1, expectedRevision: null, updatedBy: "it" }), null);

  const embedding = Array.from({ length: 768 }, (_, i) => i / 768);
  const updated = await api.syncWrite({
    path: "it/a.md",
    content: "two",
    deleted: false,
    mtime: 2,
    size: 3,
    expectedRevision: created,
    updatedBy: "it",
    embedding,
  });
  assert.ok(updated !== null && created !== null && updated > created);
  assert.equal(
    await api.syncWrite({ path: "it/a.md", content: "stale", deleted: false, mtime: 3, size: 5, expectedRevision: created, updatedBy: "it" }),
    null,
  );

  const row = await api.getNote("it/a.md");
  assert.equal(row?.content, "two");
  assert.equal(row?.updatedBy, "it");
  assert.equal(row?.syncRevision, updated);

  const meta = await api.changedSince(0, false);
  const metaRow = meta.rows.find((r) => r.path === "it/a.md");
  assert.equal(metaRow?.content, undefined);
  assert.equal(metaRow?.contentHash, row?.contentHash);

  assert.deepEqual(await api.findVersionByHash("it/a.md", row!.contentHash), { syncRevision: updated });
  const versions = await api.listVersions("it/a.md");
  assert.ok(versions.length >= 1);
  assert.equal(await api.getVersionContent(versions[0].versionId), "two");
});

test("two writes at the same expected revision: exactly one wins", { skip }, async () => {
  const created = await api.syncWrite({ path: "it/race.md", content: "base", deleted: false, mtime: 1, size: 4, expectedRevision: null, updatedBy: "it" });
  const results = await Promise.all(
    ["one", "two", "three", "four"].map((content) =>
      api.syncWrite({ path: "it/race.md", content, deleted: false, mtime: 2, size: content.length, expectedRevision: created, updatedBy: "it" }),
    ),
  );
  assert.equal(results.filter((revision) => revision !== null).length, 1);
  const creates = await Promise.all(
    [1, 2, 3].map(() => api.syncWrite({ path: "it/race-new.md", content: "x", deleted: false, mtime: 1, size: 1, expectedRevision: null, updatedBy: "it" })),
  );
  assert.equal(creates.filter((revision) => revision !== null).length, 1);
});

test("a tombstone keeps the rename target", { skip }, async () => {
  const created = await api.syncWrite({ path: "it/old.md", content: "x", deleted: false, mtime: 1, size: 1, expectedRevision: null, updatedBy: "it" });
  await api.syncWrite({ path: "it/old.md", content: "", deleted: true, mtime: 2, size: 0, expectedRevision: created, updatedBy: "it", renamedTo: "it/new.md" });
  const row = await api.getNote("it/old.md");
  assert.equal(row?.deleted, true);
  assert.equal(row?.renamedTo, "it/new.md");
});

test("a wrong API key is rejected", { skip }, async () => {
  const wrong = new NotesApi({ postgrestUrl: url, apiToken: "wrong" }, send);
  await assert.rejects(wrong.getNote("it/a.md"), /401/);
});

test("two devices merge concurrent edits through the real server", { skip }, async () => {
  const a = await device("it-a", api, { embedDimensions: 768 });
  const b = await device("it-b", api, { embedDimensions: 768 });
  await a.edit("it/merge.md", "one\ntwo\nthree\n");
  await b.core.pullPass();
  a.files.write("it/merge.md", "one A\ntwo\nthree\n");
  b.files.write("it/merge.md", "one\ntwo\nthree B\n");
  await a.core.syncPath("it/merge.md", { localEvent: true });
  await b.core.syncPath("it/merge.md", { localEvent: true });
  for (let i = 0; i < 3; i++) for (const d of [a, b]) await d.core.pullPass();

  assert.equal(await a.files.read("it/merge.md"), "one A\ntwo\nthree B\n");
  assert.equal(await b.files.read("it/merge.md"), "one A\ntwo\nthree B\n");
  assert.equal((await api.getNote("it/merge.md"))?.content, "one A\ntwo\nthree B\n");
});

// Issue #1: without an embedding server only tombstones reached the server.
test("without an embedding server, a new, renamed and edited note reaches the other device", { skip }, async () => {
  const a = await device("it-e", api, { embedDimensions: null });
  const b = await device("it-f", api, { embedDimensions: null });
  await a.edit("it/Untitled.md", "first text\n");
  await a.rename("it/Untitled.md", "it/noembed.md");
  await a.edit("it/noembed.md", "first text\nmore\n");
  await b.core.pullPass();

  assert.equal(await b.files.read("it/noembed.md"), "first text\nmore\n");
  assert.equal(await b.files.read("it/Untitled.md"), undefined);
  const res = await send({ url: `${url}/notes?path=eq.it/noembed.md&select=deleted,embedding`, method: "GET", headers: { "X-Api-Key": key } });
  assert.deepEqual(res.json, [{ deleted: false, embedding: null }]);
});

test("overlapping edits through the real server give one conflict copy", { skip }, async () => {
  const a = await device("it-c", api, { embedDimensions: 768 });
  const b = await device("it-d", api, { embedDimensions: 768 });
  await a.edit("it/conflict.md", "a\nb\nc\n");
  await b.core.pullPass();
  a.files.write("it/conflict.md", "a\nA\nc\n");
  b.files.write("it/conflict.md", "a\nB\nc\n");
  await a.core.syncPath("it/conflict.md", { localEvent: true });
  await b.core.syncPath("it/conflict.md", { localEvent: true });
  for (let i = 0; i < 3; i++) for (const d of [a, b]) await d.core.pullPass();
  const copies = b.files.list().filter(isConflictCopyPath);
  assert.equal(copies.length, 1);
  assert.equal(await b.files.read(copies[0]), "a\nA\nc\n");
  assert.equal(await a.files.read("it/conflict.md"), "a\nB\nc\n");
});
