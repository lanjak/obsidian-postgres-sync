-- Postgres Sync 0.2.0: server support for three-way sync.
--
-- Apply this migration as the Postgres owner BEFORE you install the 0.2.0
-- plugin on any device. It is safe to run again. Clients older than 0.2.0
-- keep working until you set app_settings.require_sync_write to true.
--
-- What it adds:
-- * notes.updated_by and notes.renamed_to.
-- * content_hash is computed from content by the database, not the client.
-- * sync_revision changes only when path, content, deleted or renamed_to
--   change. An embedding-only update keeps the revision.
-- * rpc/sync_write: the one write path for clients. It writes only when the
--   row is still at the revision the client expects (compare-and-swap).
-- * app_settings.require_sync_write: when true, any other write to notes
--   that changes a note fails with HTTP 426.
-- * note_writer can no longer delete rows from notes. A delete is a tombstone.
-- * note_versions: the history of each note, used to recover a lost merge
--   base and to restore an earlier version. Writes from one device within
--   10 minutes of each other share one version row. Versions older than
--   app_settings.version_retention_days are removed, except the newest
--   version of each note.

begin;

alter table public.app_settings
  add column if not exists require_sync_write boolean not null default false,
  add column if not exists version_retention_days integer not null default 90;

alter table public.notes
  add column if not exists updated_by text not null default '',
  add column if not exists renamed_to text;

-- The row id of a path: the first 16 bytes of the SHA-256 of the path, shaped
-- like a version 4 UUID. Plugin versions before 0.2.0 and notes-axi computed
-- the same id on the client (pathToId), so existing rows keep their ids.
create or replace function public.note_id_for_path(p_path text) returns uuid as $$
  select (
    substr(h, 1, 8) || '-' || substr(h, 9, 4) || '-4' || substr(h, 14, 3) || '-a' || substr(h, 18, 3) || '-' || substr(h, 21, 12)
  )::uuid
  from (select encode(sha256(convert_to(p_path, 'UTF8')), 'hex') as h) as digest;
$$ language sql immutable strict set search_path = pg_catalog;

create or replace function public.prepare_note_write() returns trigger as $$
declare
  via_sync_write boolean := coalesce(current_setting('notes.sync_write', true), '') = 'on';
  note_changed boolean;
begin
  if not via_sync_write then
    -- Only rpc/sync_write sets the writer and the rename target. Any other
    -- write keeps the stored values (an embedding backfill must not change them).
    if tg_op = 'UPDATE' then
      new.updated_by := old.updated_by;
      new.renamed_to := old.renamed_to;
    else
      new.updated_by := '';
      new.renamed_to := null;
    end if;
  end if;
  if new.deleted then
    new.content := '';
  else
    new.renamed_to := null;
  end if;
  new.content_hash := case when new.deleted then '' else encode(sha256(convert_to(new.content, 'UTF8')), 'hex') end;

  if tg_op = 'UPDATE' then
    note_changed := new.content is distinct from old.content
      or new.path is distinct from old.path
      or new.deleted is distinct from old.deleted
      or new.renamed_to is distinct from old.renamed_to;
  else
    note_changed := true;
  end if;

  if note_changed and not via_sync_write then
    -- The writer of this change is not known.
    new.updated_by := '';
  end if;

  if note_changed and not via_sync_write
     and coalesce((select require_sync_write from public.app_settings where id), false) then
    raise sqlstate 'PT426' using message = 'Writes to notes must use rpc/sync_write. Update the client to Postgres Sync 0.2.0 or later.';
  end if;

  if note_changed then
    new.sync_revision := nextval('public.notes_sync_revision_seq'::regclass);
  else
    new.sync_revision := old.sync_revision;
  end if;
  return new;
end;
$$ language plpgsql security definer set search_path = pg_catalog;

alter function public.prepare_note_write() owner to postgres;
revoke execute on function public.prepare_note_write() from public;

drop trigger if exists notes_assign_sync_revision on public.notes;
drop trigger if exists notes_prepare_write on public.notes;
create trigger notes_prepare_write
before insert or update on public.notes
for each row execute function public.prepare_note_write();

drop function if exists public.assign_note_sync_revision();

create table if not exists public.note_versions (
  version_id bigserial primary key,
  note_id uuid not null,
  path text not null,
  content text not null,
  content_hash text not null,
  deleted boolean not null,
  renamed_to text,
  updated_by text not null default '',
  sync_revision bigint not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists note_versions_note_idx on public.note_versions (note_id, version_id desc);
create index if not exists note_versions_path_hash_idx on public.note_versions (path, content_hash);

create or replace function public.record_note_version() returns trigger as $$
declare
  latest public.note_versions;
  retention_days integer;
begin
  if tg_op = 'UPDATE' and new.sync_revision = old.sync_revision then
    return null;
  end if;

  select * into latest
  from public.note_versions
  where note_id = new.id
  order by version_id desc
  limit 1;

  if found
     and new.updated_by <> ''
     and latest.updated_by = new.updated_by
     and latest.path = new.path
     and not latest.deleted
     and not new.deleted
     and latest.updated_at > now() - interval '10 minutes'
     and latest.created_at > now() - interval '1 hour' then
    update public.note_versions
    set content = new.content,
        content_hash = new.content_hash,
        sync_revision = new.sync_revision,
        updated_at = now()
    where version_id = latest.version_id;
  else
    insert into public.note_versions (note_id, path, content, content_hash, deleted, renamed_to, updated_by, sync_revision)
    values (new.id, new.path, new.content, new.content_hash, new.deleted, new.renamed_to, new.updated_by, new.sync_revision);
  end if;

  select version_retention_days into retention_days from public.app_settings where id;
  delete from public.note_versions
  where note_id = new.id
    and updated_at < now() - make_interval(days => greatest(coalesce(retention_days, 90), 1))
    and version_id <> (select max(version_id) from public.note_versions where note_id = new.id);
  return null;
end;
$$ language plpgsql security definer set search_path = pg_catalog;

alter function public.record_note_version() owner to postgres;
revoke execute on function public.record_note_version() from public;

drop trigger if exists notes_record_version on public.notes;
create trigger notes_record_version
after insert or update on public.notes
for each row execute function public.record_note_version();

-- Recompute stored hashes once so that they match the database rule.
update public.notes
set content_hash = case when deleted then '' else encode(sha256(convert_to(content, 'UTF8')), 'hex') end
where content_hash is distinct from case when deleted then '' else encode(sha256(convert_to(content, 'UTF8')), 'hex') end;

-- Start the history with the current state of each note.
insert into public.note_versions (note_id, path, content, content_hash, deleted, renamed_to, updated_by, sync_revision)
select n.id, n.path, n.content, n.content_hash, n.deleted, n.renamed_to, n.updated_by, n.sync_revision
from public.notes as n
where not exists (select 1 from public.note_versions as v where v.note_id = n.id);

-- The one write path for clients. Returns the new sync_revision, or null
-- when the row is not at p_expected_revision (or, with a null
-- p_expected_revision, when a row for the path already exists).
create or replace function public.sync_write(
  p_path text,
  p_content text,
  p_deleted boolean,
  p_mtime bigint,
  p_size integer,
  p_expected_revision bigint,
  p_updated_by text,
  p_renamed_to text default null,
  p_embedding vector default null
) returns bigint as $$
declare
  new_revision bigint;
begin
  perform set_config('notes.sync_write', 'on', true);
  if p_expected_revision is null then
    insert into public.notes (id, path, content, mtime, size, deleted, updated_by, renamed_to, embedding)
    values (public.note_id_for_path(p_path), p_path, coalesce(p_content, ''), p_mtime, coalesce(p_size, 0), p_deleted,
            coalesce(p_updated_by, ''), p_renamed_to, p_embedding)
    on conflict do nothing
    returning sync_revision into new_revision;
  else
    update public.notes
    set content = coalesce(p_content, ''),
        mtime = p_mtime,
        size = coalesce(p_size, 0),
        deleted = p_deleted,
        updated_by = coalesce(p_updated_by, ''),
        renamed_to = p_renamed_to,
        embedding = p_embedding
    where path = p_path and sync_revision = p_expected_revision
    returning sync_revision into new_revision;
  end if;
  perform set_config('notes.sync_write', '', true);
  return new_revision;
end;
$$ language plpgsql set search_path = pg_catalog, public;

revoke execute on function public.sync_write(text, text, boolean, bigint, integer, bigint, text, text, vector) from public;
grant execute on function public.sync_write(text, text, boolean, bigint, integer, bigint, text, text, vector) to note_writer;
grant execute on function public.note_id_for_path(text) to note_writer;

grant select on public.note_versions to note_writer;
-- A row delete would skip the history and the enforcement, and devices would
-- not see it. Clients delete a note with a tombstone through rpc/sync_write.
revoke delete on public.notes from note_writer;

commit;

-- Tell PostgREST to load the new function and table.
notify pgrst, 'reload schema';
