import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import test from "node:test";
import { BaseStore, IndexedDbBaseStorage } from "../src/base-store";

test("IndexedDB keeps bases and the cursor across a restart, and reset clears them", async () => {
  const name = `test-${Math.random()}`;
  const first = new BaseStore(new IndexedDbBaseStorage(name));
  await first.load();
  await first.set({ path: "A.md", revision: 3, hash: "h", deleted: false, content: "a", localMtime: 5, localSize: 1 });
  await first.set({ path: "B.md", revision: 4, hash: "", deleted: true, content: "" });
  await first.remove("B.md");
  await first.setCursor(42);

  const second = new BaseStore(new IndexedDbBaseStorage(name));
  await second.load();
  assert.deepEqual(second.get("A.md"), { path: "A.md", revision: 3, hash: "h", deleted: false, content: "a", localMtime: 5, localSize: 1 });
  assert.equal(second.get("B.md"), undefined);
  assert.equal(second.cursor, 42);

  await second.reset();
  const third = new BaseStore(new IndexedDbBaseStorage(name));
  await third.load();
  assert.equal(third.size, 0);
  assert.equal(third.cursor, 0);
});

test("a failed storage write leaves the base in memory unchanged", async () => {
  const store = new BaseStore({
    loadAll: async () => ({ records: [], cursor: 0 }),
    put: async () => {
      throw new Error("quota");
    },
    delete: async () => undefined,
    setCursor: async () => {
      throw new Error("quota");
    },
    clear: async () => undefined,
  });
  await store.load();
  await assert.rejects(store.set({ path: "A.md", revision: 1, hash: "h", deleted: false, content: "a" }));
  await assert.rejects(store.setCursor(9));
  assert.equal(store.get("A.md"), undefined);
  assert.equal(store.cursor, 0);
});
