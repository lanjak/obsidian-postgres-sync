# Postgres Sync

Sync your Obsidian vault across devices using a self-hosted Postgres database instead of Obsidian Sync, iCloud, or a CouchDB setup. If you also set an embedding server, every note gets an embedding, so the same table is also a semantic search index that you can query from outside Obsidian.

## What you need

- A Postgres instance (with the `pgvector` extension available) reachable from every device you want to sync, fronted by [PostgREST](https://postgrest.org/) - Obsidian mobile can't open a raw database connection, so PostgREST is what actually speaks HTTP to the plugin.
- Optional: an embedding server that speaks the llama.cpp `/embedding` endpoint, also reachable from every device. Sync works without it; the notes then have no embedding (the `embedding` column is null) and semantic search does not find them. Point it at any embedding model you like; 768-dim models are the default assumption in `sql/schema.sql`, but you can change the `embedding` column's dimension to match whatever you run (do this before first use - see the comment in that file).
- The schema in `sql/schema.sql` applied to your Postgres database, with a real API key set in `app_settings.bearer_token`, and PostgREST configured to use it (see below).

Obsidian Sync, CouchDB, Syncthing - none of that is needed. This plugin talks to PostgREST directly from inside Obsidian, so it works on desktop and mobile. Use HTTPS when either service is reachable outside a trusted private network. HTTP exposes note content and API keys in transit.

## Setting up the backend

1. Create a Postgres database and run `sql/schema.sql` against it:
   ```bash
   psql "postgres://user:pass@your-host:5432/your-db" -f sql/schema.sql
   ```
2. Set a real API key (the seeded default is `change-me`, don't leave it) and a login password for the `authenticator` role:
   ```sql
   update app_settings set bearer_token = 'a long random key of your choosing';
   alter role authenticator with login password 'a real password';
   ```
3. Run PostgREST pointed at the same database, connecting as `authenticator`, with:
   - `db-anon-role = web_anon`
   - `db-pre-request = public.check_bearer_token`

   The plugin sends its key as an `X-Api-Key` header, not `Authorization` - PostgREST reserves `Authorization` for its own JWT handling, so a custom header is what `check_bearer_token()` actually checks.

   The plugin reads changes in pages and continues until it has all rows, so any PostgREST `max-rows` value works. A low value only adds requests.

`sql/schema.sql` runs the migration files in `sql/migrations/` with the psql `\ir` command, so run it with `psql`.

### Upgrade an existing backend to 0.2.0

Version 0.2.0 needs [`sql/migrations/0.2.0-three-way-sync.sql`](sql/migrations/0.2.0-three-way-sync.sql). A 0.2.0 plugin stops and shows a notice when the server does not have it. Do these steps in this order:

1. Let every device sync fully on its old version. A device that is far behind when it upgrades gets a conflict copy for each note that changed on both sides.
2. Apply the migration as the Postgres owner. It is safe to run again. It adds columns, a trigger, the `note_versions` table and the `sync_write` function, and tells PostgREST to reload its schema:
   ```bash
   psql -v ON_ERROR_STOP=1 "$DATABASE_URL" -f sql/migrations/0.2.0-three-way-sync.sql
   ```
   Clients older than 0.2.0 continue to work after this step.
   If tools such as notes-axi search your notes, also apply [`sql/migrations/0.2.0-search-notes.sql`](sql/migrations/0.2.0-search-notes.sql). It adds the `search_notes` function. The plugin does not use it.
3. Install 0.2.0 on every device. Update any other program that writes to the `notes` table to use `rpc/sync_write` (see below).
4. Stop writes that do not use `rpc/sync_write`:
   ```sql
   update app_settings set require_sync_write = true;
   ```
   After this, an old client or script that writes to `notes` gets HTTP 426 and changes nothing.

Version 0.1.1 needed [`sql/migrations/0.1.1-sync-revision.sql`](https://github.com/lanjak/obsidian-postgres-sync/blob/0.1.1/sql/migrations/0.1.1-sync-revision.sql). Apply it before the 0.2.0 migration if your server is older than 0.1.1.

### Write from other programs

To write a note from a script, call `rpc/sync_write` with the revision that you read:

```bash
curl -X POST "$POSTGREST_URL/rpc/sync_write" -H "X-Api-Key: $KEY" -H "Content-Type: application/json" \
  -d '{"p_path": "Inbox/Idea.md", "p_content": "text", "p_deleted": false, "p_mtime": 0, "p_size": 4,
       "p_expected_revision": 123, "p_updated_by": "my-script"}'
```

The function returns the new `sync_revision`. It returns `null` and changes nothing when the row is not at `p_expected_revision` any more. Read the row again, apply your change to the new content, and try again. Use `null` for `p_expected_revision` to create a note; the call returns `null` if the path exists. The database computes `content_hash` and the row id. To delete a note, write a tombstone with `"p_deleted": true`. The `note_writer` role cannot delete rows, because the devices would not see a deleted row.

## Install the plugin

Manually:

1. Download `main.js` and `manifest.json` from the latest release.
2. Drop them into `<your vault>/.obsidian/plugins/postgres-sync/`.
3. Enable community plugins in Obsidian, then enable "Postgres Sync".

## Setup

Open the plugin settings and fill in:

- **PostgREST URL** - your PostgREST instance's address.
- **API key** - the key you set in `app_settings.bearer_token`.
- **Embedding server URL** - optional, your llama.cpp embedding server's address. Leave it empty to sync without embeddings.
- **Embed API key** - optional, only needed if your embedding server requires auth.
- **Client certificate** and **Client certificate key** - optional, desktop only. Paths to PEM files that the plugin presents when a server asks for a TLS client certificate (for example a reverse proxy with mutual TLS). `~/` is expanded.
- **Device name** - shown in the note history and in the names of conflict copies. The default is the computer's host name. The plugin stores this name on the device, not in `data.json`.

On desktop the plugin sends its requests with Node's `https` module. Obsidian's `requestUrl` cancels any request where the server asks for a client certificate, even when the certificate is optional. Mobile uses `requestUrl`, so a server that asks for a client certificate does not work on mobile.

Do this on every device you want synced, pointing at the same PostgREST instance. The plugin pulls remote notes and reconciles existing local notes when it starts. You can also run the "Pull changes from Postgres now" command.

## How sync works, briefly

Each device keeps a base for each note: the version that the device and the server last agreed on. The plugin compares the local file and the server row with the base, by content hash. It does not use file modification times, because device clocks differ and tools change them.

- Only the local file changed: the plugin uploads it.
- Only the server row changed: the plugin writes it to the local file.
- Both changed: the plugin merges the two versions line by line against the base. When both sides added lines at the same place (for example two appends to a journal), the note keeps both, the local lines first.
- Frontmatter merges key by key. Lists (`tags: [a, b]` or one `- item` per line) merge item by item. When both sides changed the same one-line value, the local value stays. Other overlapping changes to one key give a conflict copy.
- Both changed the same lines: the local text stays in the note. The other version goes into a new note next to it, for example `Plan (conflict, rufipc, 2026-12-08 0940).md`, and Obsidian shows a notice. The plugin does not make a conflict copy of a conflict copy; it puts both versions in the copy between `<<<<<<<` and `>>>>>>>` lines.
- A note was edited on one device and deleted on another: the edit stays and the note comes back.
- A note was renamed on one device and edited on another: the edit goes to the new path.
- The note is open in an editor that has text not yet saved to the file: the plugin does not change, move or delete the file. Obsidian saves the text about 2 seconds later, the plugin merges it, and the next pull tries again.

Every upload uses compare-and-swap: the server writes the note only if it still has the revision that the plugin read. If another device wrote first, the plugin reads the note again and decides again.

When the plugin cannot reach the server for 10 minutes, or cannot send changes for 10 minutes (for example because the embedding server that you set is down), Obsidian shows a notice that stays until you close it. Local edits are kept and sent when the problem is fixed.

The bases are in the device's IndexedDB, not in `data.json`. A copied vault folder has no bases. On its first sync, a note that is the same on both sides gets a base. A note that is an older version from the server history gets the newer version. Any other difference gives a conflict copy.

### Deletes

The plugin holds a batch of more than 20 deletes and asks before it sends them. This stops a wiped or replaced vault folder from deleting the notes on all devices. Use the commands "Apply held deletions" or "Restore held deletions". The same check applies to deletes from other devices: use "Apply remote deletions" or "Keep remotely deleted notes".

### History

The server keeps earlier versions of each note in `note_versions` for 90 days (`app_settings.version_retention_days`), and always keeps the newest version. Writes from one device less than 10 minutes apart share one version. To go back, open the note and run "Restore an earlier version of this note". The restored text is a normal edit and syncs to the other devices.

### Other details

Embedding input is bounded for common local-model context limits, but Postgres always stores the complete note. The plugin does not embed conflict copies. A device with no embedding server set stores its edits without an embedding, so set the same embedding server on every device if you use semantic search. A change that only sets a new embedding does not change the revision, so other devices do not download the note again.

If sync on a device is stuck, use **Reset sync state** in the settings. The device forgets its bases and compares every note with the server again.

Android and iOS normally use case-insensitive storage. If the database contains paths that differ only by letter case, such as `TODO.md` and `Todo.md`, mobile keeps the existing path, reports the conflict once, and continues syncing other notes.

## License

MIT
