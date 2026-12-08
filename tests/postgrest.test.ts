import assert from "node:assert/strict";
import test from "node:test";
import { embed, isConfigured, NotesApi } from "../src/postgrest";
import type { HttpRequest, HttpResponse } from "../src/node-request";

const settings = { postgrestUrl: "https://notes.example.com", apiToken: "key" };

function api(respond: (req: HttpRequest) => Partial<HttpResponse>) {
  const sent: HttpRequest[] = [];
  const client = new NotesApi(settings, async (req) => {
    sent.push(req);
    return { status: 200, text: "", json: undefined, ...respond(req) };
  });
  return { client, sent };
}

test("sync_write sends the expected revision and returns the new revision", async () => {
  const { client, sent } = api(() => ({ json: 43 }));
  const revision = await client.syncWrite({
    path: "Plan.md",
    content: "text",
    deleted: false,
    mtime: 5,
    size: 4,
    expectedRevision: 42,
    updatedBy: "rufipc",
    embedding: [0.5],
  });
  assert.equal(revision, 43);
  assert.equal(sent[0].url, "https://notes.example.com/rpc/sync_write");
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].headers?.["X-Api-Key"], "key");
  assert.deepEqual(JSON.parse(sent[0].body ?? ""), {
    p_path: "Plan.md",
    p_content: "text",
    p_deleted: false,
    p_mtime: 5,
    p_size: 4,
    p_expected_revision: 42,
    p_updated_by: "rufipc",
    p_renamed_to: null,
    p_embedding: [0.5],
  });
});

test("a lost compare-and-swap returns null, and a tombstone sends no content", async () => {
  const { client, sent } = api(() => ({ json: null }));
  const revision = await client.syncWrite({
    path: "Old.md",
    content: "ignored",
    deleted: true,
    mtime: 5,
    size: 0,
    expectedRevision: 7,
    updatedBy: "rufipc",
    renamedTo: "New.md",
  });
  assert.equal(revision, null);
  const body = JSON.parse(sent[0].body ?? "");
  assert.equal(body.p_content, "");
  assert.equal(body.p_renamed_to, "New.md");
});

test("a server error is an error, not a lost write", async () => {
  const { client } = api(() => ({ status: 426, text: "Update the client" }));
  await assert.rejects(
    client.syncWrite({ path: "a.md", content: "", deleted: false, mtime: 0, size: 0, expectedRevision: null, updatedBy: "" }),
    /426/,
  );
});

test("a metadata scan does not download note content", async () => {
  const { client, sent } = api((req) => (req.url.includes("order=sync_revision.desc") ? { json: [{ sync_revision: 3 }] } : { json: [] }));
  await client.changedSince(0, false);
  assert.doesNotMatch(sent[1].url, /content(,|&|$)/);
  assert.match(sent[1].url, /content_hash/);
  await client.changedSince(0, true);
  assert.match(sent[3].url, /,content$/);
});

test("the schema probe tells an old server from a broken one", async () => {
  assert.equal(await api(() => ({ status: 200, json: [] })).client.hasThreeWaySchema(), true);
  assert.equal(await api(() => ({ status: 404 })).client.hasThreeWaySchema(), false);
  await assert.rejects(api(() => ({ status: 500 })).client.hasThreeWaySchema());
});

test("the history lookup asks for the newest live version with the hash", async () => {
  const { client, sent } = api(() => ({ json: [{ sync_revision: 9 }] }));
  assert.deepEqual(await client.findVersionByHash("A b.md", "abc"), { syncRevision: 9 });
  assert.equal(
    sent[0].url,
    "https://notes.example.com/note_versions?path=eq.A%20b.md&content_hash=eq.abc&deleted=is.false&order=version_id.desc&limit=1&select=sync_revision",
  );
});

test("sync needs only the PostgREST URL and API key, not an embedding server", () => {
  assert.equal(isConfigured({ postgrestUrl: "https://notes.example.com", apiToken: "key" }), true);
  assert.equal(isConfigured({ postgrestUrl: "https://notes.example.com", apiToken: "" }), false);
  assert.equal(isConfigured({ postgrestUrl: "", apiToken: "key" }), false);
});

test("embed returns null and sends nothing when no embedding server is set", async () => {
  const sent: HttpRequest[] = [];
  const vector = await embed(
    async (req) => {
      sent.push(req);
      return { status: 404, text: "not found", json: undefined };
    },
    { embedUrl: "", embedApiKey: "" },
    "text",
    "search_document",
  );
  assert.equal(vector, null);
  assert.equal(sent.length, 0);
});

test("embed asks the embedding server when one is set", async () => {
  const sent: HttpRequest[] = [];
  const vector = await embed(
    async (req) => {
      sent.push(req);
      return { status: 200, text: "", json: [{ embedding: [[0.25, 0.5]] }] };
    },
    { embedUrl: "https://embed.example.com", embedApiKey: "" },
    "text",
    "search_document",
  );
  assert.deepEqual(vector, [0.25, 0.5]);
  assert.equal(sent[0]?.url, "https://embed.example.com/embedding");
});
