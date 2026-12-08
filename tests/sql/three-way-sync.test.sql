-- Database tests for the 0.2.0 migration. Run after sql/schema.sql with
-- psql -v ON_ERROR_STOP=1 (see scripts/test-db.sh). Each block raises an
-- exception when a check fails.

\set ON_ERROR_STOP on
set client_min_messages = warning;

-- A row written by a 0.1.x client before the migration: no history and a
-- client-computed hash. Insert it with the triggers off, then run the
-- migration again, which must also be safe to repeat.
alter table notes disable trigger user;
insert into notes (id, path, content, content_hash, mtime, size, deleted, sync_revision)
values (note_id_for_path('Old.md'), 'Old.md', 'old text', 'client-hash', 1, 8, false, nextval('notes_sync_revision_seq'));
alter table notes enable trigger user;
\ir ../../sql/migrations/0.2.0-three-way-sync.sql

set role note_writer;

do $$
declare
  rev bigint;
  rev2 bigint;
  same bigint;
begin
  -- note_id_for_path matches pathToId() of plugin 0.1.x, so existing rows keep their ids.
  if note_id_for_path('Daily/2026-12-08.md')::text <> 'a40acc78-5f3f-4cd1-a2f2-8ee71d1e6f2e' then
    raise exception 'note_id_for_path does not match the 0.1.x pathToId()';
  end if;

  -- Create: a null expected revision inserts only when the path is new.
  rev := sync_write('A.md', 'line 1', false, 10, 6, null, 'rufipc');
  if rev is null then raise exception 'create returned null'; end if;
  if sync_write('A.md', 'other', false, 11, 5, null, 'rufiwork') is not null then
    raise exception 'second create of the same path must return null';
  end if;

  -- The database computes content_hash.
  if (select content_hash from notes where path = 'A.md') <> encode(sha256(convert_to('line 1', 'UTF8')), 'hex') then
    raise exception 'content_hash not computed by the database';
  end if;
  if (select updated_by from notes where path = 'A.md') <> 'rufipc' then
    raise exception 'updated_by not stored';
  end if;

  -- Compare-and-swap: a stale expected revision changes nothing.
  if sync_write('A.md', 'stale', false, 12, 5, rev - 1, 'rufiwork') is not null then
    raise exception 'stale write must return null';
  end if;
  if (select content from notes where path = 'A.md') <> 'line 1' then
    raise exception 'stale write changed the row';
  end if;

  rev2 := sync_write('A.md', 'line 1' || chr(10) || 'line 2', false, 13, 13, rev, 'rufiwork');
  if rev2 is null or rev2 <= rev then raise exception 'current write must return a newer revision'; end if;

  -- An embedding-only update keeps the revision.
  update notes set embedding = array_fill(0.5::real, array[768])::vector where path = 'A.md';
  select sync_revision into same from notes where path = 'A.md';
  if same <> rev2 then raise exception 'embedding-only update changed the revision'; end if;

  -- A tombstone clears content and keeps the rename target.
  rev := sync_write('A.md', 'ignored', true, 14, 0, rev2, 'rufiwork', 'B.md');
  if rev is null then raise exception 'tombstone write returned null'; end if;
  if (select content || '|' || content_hash || '|' || renamed_to from notes where path = 'A.md') <> '||B.md' then
    raise exception 'tombstone not normalised';
  end if;

  -- Bringing a note back clears renamed_to.
  rev2 := sync_write('A.md', 'back', false, 15, 4, rev, 'rufipc');
  if (select renamed_to from notes where path = 'A.md') is not null then
    raise exception 'renamed_to kept on a live note';
  end if;
end;
$$;

-- History: one row per change, writes from one device close together share a row.
do $$
declare
  rev bigint;
  n integer;
begin
  rev := sync_write('H.md', 'v1', false, 1, 2, null, 'rufipc');
  rev := sync_write('H.md', 'v2', false, 2, 2, rev, 'rufipc');
  rev := sync_write('H.md', 'v3', false, 3, 2, rev, 'rufipc');
  select count(*) into n from note_versions where path = 'H.md';
  if n <> 1 then raise exception 'expected 1 coalesced version, got %', n; end if;
  if (select content from note_versions where path = 'H.md') <> 'v3' then
    raise exception 'coalesced version must hold the newest content';
  end if;

  rev := sync_write('H.md', 'v4', false, 4, 2, rev, 'rufiwork');
  select count(*) into n from note_versions where path = 'H.md';
  if n <> 2 then raise exception 'a write from another device must add a version, got %', n; end if;

  -- The base lookup by hash finds the version that a device last saw.
  if not exists (
    select 1 from note_versions
    where path = 'H.md' and content_hash = encode(sha256(convert_to('v3', 'UTF8')), 'hex')
  ) then
    raise exception 'version lookup by hash failed';
  end if;
end;
$$;

reset role;

-- Old versions are pruned, except the newest version of each note.
do $$
declare
  rev bigint;
  n integer;
begin
  update note_versions set created_at = now() - interval '200 days', updated_at = now() - interval '200 days' where path = 'H.md';
  set local role note_writer;
  select sync_revision into rev from notes where path = 'H.md';
  rev := sync_write('H.md', 'v5', false, 5, 2, rev, 'rufipc');
  reset role;
  select count(*) into n from note_versions where path = 'H.md';
  if n <> 1 then raise exception 'expected pruning to leave 1 version, got %', n; end if;
end;
$$;

-- The migration backfilled history and fixed the hash for the old row.
do $$
begin
  if not exists (select 1 from note_versions where path = 'Old.md') then
    raise exception 'backfill missing for Old.md';
  end if;
  if (select content_hash from notes where path = 'Old.md') <> encode(sha256(convert_to('old text', 'UTF8')), 'hex') then
    raise exception 'migration did not recompute the hash of Old.md';
  end if;
end;
$$;

-- An update that does not come through sync_write (an embedding backfill)
-- keeps the rename target and the writer of a tombstone, and its revision.
do $$
declare
  before_rev bigint;
  r record;
begin
  perform sync_write('Moved.md', 'x', false, 1, 1, null, 'rufipc');
  perform sync_write('Moved.md', '', true, 2, 0, (select sync_revision from notes where path = 'Moved.md'), 'rufipc', 'Moved2.md');
  before_rev := (select sync_revision from notes where path = 'Moved.md');
  update notes set embedding = null, mtime = 3 where path = 'Moved.md';
  select * into r from notes where path = 'Moved.md';
  if r.renamed_to is distinct from 'Moved2.md' or r.updated_by <> 'rufipc' or r.sync_revision <> before_rev then
    raise exception 'a non-sync_write update changed a tombstone: % % %', r.renamed_to, r.updated_by, r.sync_revision;
  end if;
  -- A blind content change is not credited to the previous writer.
  perform sync_write('Writer.md', 'x', false, 1, 1, null, 'rufipc');
  update notes set content = 'blind' where path = 'Writer.md';
  if (select updated_by from notes where path = 'Writer.md') <> '' then
    raise exception 'a blind content change kept the previous writer';
  end if;
end;
$$;

-- note_writer cannot delete rows: a delete is a tombstone through sync_write.
set role note_writer;
do $$
begin
  begin
    delete from notes where path = 'Writer.md';
    raise exception 'note_writer could delete a row';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;

-- Blind writes work until require_sync_write is set, then fail with PT426.
set role note_writer;
update notes set content = 'blind' where path = 'Old.md';
reset role;
update app_settings set require_sync_write = true;
set role note_writer;
do $$
begin
  begin
    update notes set content = 'blind again' where path = 'Old.md';
    raise exception 'blind update was not rejected';
  exception when sqlstate 'PT426' then
    null;
  end;
  begin
    insert into notes (id, path, content, mtime) values (gen_random_uuid(), 'Blind.md', 'x', 1);
    raise exception 'blind insert was not rejected';
  exception when sqlstate 'PT426' then
    null;
  end;
  -- Embedding-only updates and sync_write still work.
  update notes set embedding = null where path = 'Old.md';
  update notes set embedding = null where path = 'Moved.md';
  if sync_write('New.md', 'ok', false, 1, 2, null, 'rufipc') is null then
    raise exception 'sync_write failed while writes are enforced';
  end if;
end;
$$;
reset role;

-- note_writer cannot write history directly.
set role note_writer;
do $$
begin
  begin
    insert into note_versions (note_id, path, content, content_hash, deleted, sync_revision)
    values (gen_random_uuid(), 'x.md', '', '', false, 1);
    raise exception 'note_writer could write note_versions';
  exception when insufficient_privilege then
    null;
  end;
end;
$$;
reset role;

select 'sql tests passed' as result;
