import assert from "node:assert/strict";
import test from "node:test";
import {
  SerialTaskQueue,
  SyncFailureStatus,
  KeyedLock,
  retryDelayMs,
  isSyncablePath,
  embeddingInput,
  findCaseInsensitivePathConflict,
  revisionPageQuery,
  collectRevisionPages,
} from "../src/recovery";

test("retry backoff is capped", () => {
  assert.equal(retryDelayMs(1), 2_000);
  assert.equal(retryDelayMs(2), 4_000);
  assert.equal(retryDelayMs(20), 300_000);
});

test("recovery writes run one at a time", async () => {
  const queue = new SerialTaskQueue();
  let active = 0;
  let maxActive = 0;
  const order: number[] = [];

  const jobs = [1, 2, 3, 4].map((job) =>
    queue.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push(job);
      active -= 1;
    }),
  );

  await Promise.all(jobs);
  assert.equal(maxActive, 1);
  assert.deepEqual(order, [1, 2, 3, 4]);
});

test("many path failures produce one aggregate failure and one recovery notice", () => {
  const status = new SyncFailureStatus();

  assert.deepEqual(status.failed("a.md"), { notify: true, pending: 1 });
  assert.deepEqual(status.failed("a.md"), { notify: false, pending: 1 });
  assert.deepEqual(status.failed("b.md"), { notify: false, pending: 2 });
  assert.deepEqual(status.failed("c.md"), { notify: false, pending: 3 });
  assert.deepEqual(status.succeeded("a.md"), { notify: false, pending: 2, recovered: 1 });
  assert.deepEqual(status.succeeded("b.md"), { notify: false, pending: 1, recovered: 2 });
  assert.deepEqual(status.succeeded("c.md"), { notify: true, pending: 0, recovered: 3 });
});

test("only vault Markdown notes outside internal folders are syncable", () => {
  assert.equal(isSyncablePath("Personal/Recipes/Pasta.md"), true);
  assert.equal(isSyncablePath(".obsidian/plugins/example.md"), false);
  assert.equal(isSyncablePath(".trash/Deleted.md"), false);
  assert.equal(isSyncablePath(".zairn-e2e/diagnostic.md"), false);
  assert.equal(isSyncablePath("Personal/data.jsonl"), false);
  assert.equal(isSyncablePath("Personal/README.MD"), false);
});

test("embedding input is bounded without changing stored note content", () => {
  const short = "short note";
  const long = "x".repeat(20_000);

  assert.equal(embeddingInput(short), short);
  assert.equal(embeddingInput(long).length, 4_000);
  assert.equal(embeddingInput(long), long.slice(0, 4_000));
  assert.equal(long.length, 20_000);
});

test("case-insensitive path conflicts are detected without matching the same path", () => {
  const paths = ["Personal/Projects/Sentinel/Todo.md", "Other.md"];

  assert.equal(
    findCaseInsensitivePathConflict("Personal/Projects/Sentinel/TODO.md", paths),
    "Personal/Projects/Sentinel/Todo.md",
  );
  assert.equal(findCaseInsensitivePathConflict("Personal/Projects/Sentinel/Todo.md", paths), undefined);
  assert.equal(findCaseInsensitivePathConflict("Missing.md", paths), undefined);
});

test("revision pages use a bounded keyset instead of a mutable offset", () => {
  const query = revisionPageQuery(100, 200, 100, "path,sync_revision");

  assert.match(query, /sync_revision=gt\.100/);
  assert.match(query, /sync_revision=lte\.200/);
  assert.match(query, /order=sync_revision\.asc/);
  assert.match(query, /select=path,sync_revision$/);
  assert.doesNotMatch(query, /offset=/);
});

test("a concurrent update cannot make keyset paging skip the next revision", async () => {
  let revisions = Array.from({ length: 201 }, (_, index) => index + 1);
  let pageCount = 0;
  const fetchPage = async (after: number, highWater: number, limit: number) => {
    const page = revisions
      .filter((revision) => revision > after && revision <= highWater)
      .slice(0, limit)
      .map((syncRevision) => ({ syncRevision }));
    if (pageCount++ === 0) revisions = revisions.filter((revision) => revision !== 1).concat(202);
    return page;
  };

  const firstPull = await collectRevisionPages(0, 201, 100, fetchPage);
  assert.equal(firstPull.some((row) => row.syncRevision === 101), true);
  assert.equal(firstPull.at(-1)?.syncRevision, 201);

  const nextPull = await collectRevisionPages(201, 202, 100, fetchPage);
  assert.deepEqual(nextPull.map((row) => row.syncRevision), [202]);
});

test("a keyed lock runs tasks for one key in order and other keys in parallel", async () => {
  const lock = new KeyedLock();
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const first = lock.run("a.md", async () => {
    order.push("a1 start");
    await gate;
    order.push("a1 end");
  });
  const second = lock.run("a.md", async () => {
    order.push("a2");
  });
  const other = lock.run("b.md", async () => {
    order.push("b");
  });

  await other;
  assert.deepEqual(order, ["a1 start", "b"]);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(order, ["a1 start", "b", "a1 end", "a2"]);
});

test("a failed task does not block the next task for the key", async () => {
  const lock = new KeyedLock();
  await assert.rejects(lock.run("a.md", async () => Promise.reject(new Error("boom"))));
  assert.equal(await lock.run("a.md", async () => "next"), "next");
});

test("a server outage gives one notice after the threshold and one when it ends", async () => {
  const { OutageMonitor } = await import("../src/recovery");
  const monitor = new OutageMonitor(600_000);
  assert.equal(monitor.record(false, 0), undefined);
  assert.equal(monitor.record(false, 599_999), undefined);
  assert.equal(monitor.record(false, 600_000), "down");
  assert.equal(monitor.record(false, 900_000), undefined);
  assert.equal(monitor.record(true, 950_000), "up");
  assert.equal(monitor.record(true, 960_000), undefined);
  assert.equal(monitor.record(false, 1_000_000), undefined);
});

test("a page cut short by PostgREST max-rows does not end the scan", async () => {
  const rows = Array.from({ length: 250 }, (_, i) => ({ syncRevision: i + 1 }));
  // The server returns at most 100 rows, whatever limit the client asks for.
  const fetchPage = async (after: number, high: number, limit: number) =>
    rows.filter((row) => row.syncRevision > after && row.syncRevision <= high).slice(0, Math.min(limit, 100));
  const all = await collectRevisionPages(0, 250, 1000, fetchPage);
  assert.equal(all.length, 250);
});
