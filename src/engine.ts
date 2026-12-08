import type { BaseRecord, BaseStore } from "./base-store";
import { decide, type Decision } from "./decide";
import { DeleteGuard } from "./delete-guard";
import { conflictCopyPath, isConflictCopyPath, mergeNote } from "./merge";
import { sha256 } from "./hash";
import type { NotesApi, RemoteNote } from "./postgrest";
import { embeddingInput, isSyncablePath, KeyedLock } from "./recovery";

/** The server calls the engine makes. NotesApi implements them over PostgREST. */
export type NotesServer = Pick<NotesApi, "changedSince" | "getNote" | "syncWrite" | "findVersionByHash">;

/** The vault, as the sync engine sees it. Paths are vault-relative. */
export interface LocalFiles {
  /** Every Markdown file in the vault. */
  list(): string[];
  stat(path: string): { mtime: number; size: number } | undefined;
  read(path: string): Promise<string | undefined>;
  /** Writes `next` only if the file still holds `expected`, in one step. False when the file changed. */
  replaceIfUnchanged(path: string, expected: string, next: string): Promise<boolean>;
  create(path: string, content: string): Promise<void>;
  trash(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** An existing file whose path differs from `path` only by letter case. */
  caseConflict(path: string): string | undefined;
  /** True when the note is open in an editor that holds text not yet saved to the file. */
  hasUnsavedEdit(path: string): Promise<boolean>;
}

export interface EngineHooks {
  deviceName(): string;
  /** null: no embedding server is set. */
  embed(text: string): Promise<number[] | null>;
  notify(message: string): void;
  /** True while a local edit of the path waits for its push. A pull leaves such a note to that push, which merges. */
  hasPendingLocalEdit(path: string): boolean;
  log(message: string, error?: unknown): void;
  /** A server write succeeded (ok) or a sync of a path failed. Feeds the notice for a sync that keeps failing. */
  writeOutcome(ok: boolean, error?: unknown): void;
}

/** Deletes found during one pass. They go through a DeleteGuard together at the end of the pass. */
export interface Pass {
  outgoingDeletes: Set<string>;
  incomingTrash: Set<string>;
}

export interface SyncOptions {
  /** The server row, if the caller already read it. null: the caller knows that no row exists. */
  remote?: RemoteNote | null;
  pass?: Pass;
  /** A tombstone write for a local delete was approved by the DeleteGuard. */
  deleteApproved?: boolean;
  /** Moving a local file to the trash for a remote delete was approved by the DeleteGuard. */
  trashApproved?: boolean;
  /** Called for a local file event: stop early when the file still matches its base. */
  localEvent?: boolean;
}

interface LocalSnapshot {
  exists: boolean;
  hash: string;
  mtime: number;
  /** Undefined when the hash came from the cache and the content was not needed. */
  content?: string;
}

type Step =
  | { next: "done" }
  /** Read the local file and the server row again and decide again. */
  | { next: "again"; remote?: RemoteNote | null; baseLookupDone?: boolean };

const DONE: Step = { next: "done" };
const MAX_ROUNDS = 8;
const EMBED_CACHE_SIZE = 200;

export function newPass(): Pass {
  return { outgoingDeletes: new Set(), incomingTrash: new Set() };
}

/**
 * Three-way sync of a vault with the notes table. Every path of the sync
 * (file events, pull, reconcile) goes through syncPath(), which holds a
 * per-path lock, reads the local file, the base and the server row, asks
 * decide() what to do, and does it. Server writes use compare-and-swap; when
 * one loses, syncPath reads everything again and decides again.
 */
export class SyncCore {
  readonly outgoingGuard = new DeleteGuard();
  readonly incomingGuard = new DeleteGuard();
  private readonly locks = new KeyedLock();
  private readonly hashCache = new Map<string, { mtime: number; size: number; hash: string }>();
  private readonly embedCache = new Map<string, number[]>();
  private readonly retryPaths = new Set<string>();
  private readonly reportedCaseConflicts = new Set<string>();

  constructor(
    private readonly files: LocalFiles,
    private readonly api: NotesServer,
    private readonly bases: BaseStore,
    private readonly hooks: EngineHooks,
  ) {}

  syncPath(path: string, options: SyncOptions = {}): Promise<void> {
    return this.locks.run(path, () => this.syncPathLocked(path, options));
  }

  /** Applies the changes on the server since the cursor. */
  async pullPass(): Promise<void> {
    const pass = newPass();
    for (const path of [...this.retryPaths]) {
      if (this.hooks.hasPendingLocalEdit(path)) continue;
      this.retryPaths.delete(path);
      await this.syncPathSafely(path, { pass });
    }

    const { rows, highWaterRevision } = await this.api.changedSince(this.bases.cursor, true);
    for (const row of rows) {
      if (!isSyncablePath(row.path)) continue;
      if (this.hooks.hasPendingLocalEdit(row.path)) {
        // The pending push merges with this row. Look again next pull in case the push finds nothing to send.
        this.retryPaths.add(row.path);
        continue;
      }
      await this.syncPathSafely(row.path, { remote: row, pass });
    }
    await this.finishPass(pass);
    if (highWaterRevision > this.bases.cursor) await this.bases.setCursor(highWaterRevision);
  }

  /**
   * Compares every local file, base and server row (metadata only; content is
   * read only for notes that need work). Catches what a pull cannot see:
   * changes made while the app was closed, and late commits on the server.
   */
  async reconcilePass(): Promise<void> {
    const { rows, highWaterRevision } = await this.api.changedSince(0, false);
    const remoteByPath = new Map(rows.map((row) => [row.path, row]));
    const paths = new Set([...this.files.list(), ...remoteByPath.keys(), ...this.bases.paths()]);
    const pass = newPass();
    for (const path of paths) {
      if (!isSyncablePath(path) || this.hooks.hasPendingLocalEdit(path)) continue;
      await this.syncPathSafely(path, { remote: remoteByPath.get(path) ?? null, pass });
    }
    await this.finishPass(pass);
    if (highWaterRevision > this.bases.cursor) await this.bases.setCursor(highWaterRevision);
  }

  /** Local delete events, collected over a short window. */
  async localDeletes(paths: string[]): Promise<void> {
    const pass = newPass();
    for (const path of paths) await this.syncPathSafely(path, { pass });
    await this.finishPass(pass);
  }

  /** A local rename: the server gets a tombstone that points to the new path, then the new note. */
  async localRename(oldPath: string, newPath: string): Promise<void> {
    if (isSyncablePath(oldPath) && isSyncablePath(newPath)) {
      await this.locks.run(oldPath, async () => {
        const base = this.bases.get(oldPath);
        if (base && !base.deleted && !base.renamedTo && (await this.files.read(oldPath)) === undefined) {
          await this.setBase({ ...base, renamedTo: newPath });
        }
      });
      await this.repointRenames(oldPath, newPath);
      await this.syncPathSafely(oldPath, {});
      await this.syncPathSafely(newPath, { localEvent: true });
    } else if (isSyncablePath(oldPath)) {
      await this.localDeletes([oldPath]);
    } else if (isSyncablePath(newPath)) {
      await this.syncPathSafely(newPath, { localEvent: true });
    }
  }

  /**
   * A note renamed again (P to Q, then Q to R) before the first rename reached
   * the server: the tombstone of P must point to R. A note renamed back to its
   * old path is not a rename any more.
   */
  private async repointRenames(oldPath: string, newPath: string): Promise<void> {
    for (const path of this.bases.paths()) {
      if (this.bases.get(path)?.renamedTo !== oldPath) continue;
      await this.locks.run(path, async () => {
        const base = this.bases.get(path);
        if (base?.renamedTo === oldPath) await this.setBase({ ...base, renamedTo: path === newPath ? undefined : newPath });
      });
    }
  }

  /** Writes the held local deletes to the server. */
  async applyHeldOutgoing(): Promise<number> {
    const paths = this.outgoingGuard.release();
    for (const path of paths) await this.syncPathSafely(path, { deleteApproved: true });
    return paths.length;
  }

  /** Puts the files of the held local deletes back from their base. */
  async restoreHeldOutgoing(): Promise<number> {
    const paths = this.outgoingGuard.release();
    for (const path of paths) {
      await this.locks.run(path, async () => {
        const base = this.bases.get(path);
        if (base && !base.deleted && (await this.files.read(path)) === undefined) {
          await this.files.create(path, base.content);
        }
      });
      await this.syncPathSafely(path, {});
    }
    return paths.length;
  }

  /** Moves the files of the held remote deletes to the trash. */
  async applyHeldIncoming(): Promise<number> {
    const paths = this.incomingGuard.release();
    for (const path of paths) await this.syncPathSafely(path, { trashApproved: true });
    return paths.length;
  }

  /** Keeps the files of the held remote deletes and writes them back to the server. */
  async keepHeldIncoming(): Promise<number> {
    const paths = this.incomingGuard.release();
    for (const path of paths) {
      try {
        await this.locks.run(path, async () => {
          const local = await this.readLocal(path, true);
          const remote = await this.api.getNote(path);
          if (!local.exists || !remote?.deleted) return;
          const step = await this.push(path, local, remote.syncRevision);
          if (step.next === "again") this.retryPaths.add(path);
        });
      } catch (error) {
        this.retryPaths.add(path);
        this.hooks.log(`postgres-sync: could not keep ${path}`, error);
      }
    }
    return paths.length;
  }

  private async syncPathSafely(path: string, options: SyncOptions): Promise<void> {
    try {
      await this.syncPath(path, options);
    } catch (error) {
      this.retryPaths.add(path);
      this.hooks.log(`postgres-sync: sync failed for ${path}`, error);
      this.hooks.writeOutcome(false, error);
    }
  }

  private async finishPass(pass: Pass): Promise<void> {
    if (pass.outgoingDeletes.size > 0) {
      const result = this.outgoingGuard.offer(pass.outgoingDeletes);
      for (const path of result.allowed) await this.syncPathSafely(path, { deleteApproved: true });
      if (result.newlyHeld) {
        this.hooks.notify(
          `Postgres sync is holding ${this.outgoingGuard.size} deleted notes and has not deleted them on the server. ` +
            `Run "Apply held deletions" or "Restore held deletions".`,
        );
      }
    }
    if (pass.incomingTrash.size > 0) {
      const result = this.incomingGuard.offer(pass.incomingTrash);
      for (const path of result.allowed) await this.syncPathSafely(path, { trashApproved: true });
      if (result.newlyHeld) {
        this.hooks.notify(
          `Another device deleted ${this.incomingGuard.size} notes. Postgres sync has not removed them from this device. ` +
            `Run "Apply remote deletions" or "Keep remotely deleted notes".`,
        );
      }
    }
  }

  private async syncPathLocked(path: string, options: SyncOptions): Promise<void> {
    if (!isSyncablePath(path)) return;
    let remote = options.remote;
    let baseLookupDone = false;

    for (let round = 0; round < MAX_ROUNDS; round++) {
      let local = await this.readLocal(path, Boolean(options.localEvent));
      const base = this.bases.get(path);
      if (options.localEvent && round === 0 && matchesBase(local, base)) return;
      // A row read before this device's own newer write (a pull page fetched earlier): read it again.
      if (remote && base && remote.syncRevision < base.revision) remote = undefined;
      if (remote === undefined) remote = (await this.api.getNote(path)) ?? null;

      let decision = decide(local, base, remote ? remoteState(remote) : undefined, { baseLookupDone });
      if (decision.kind === "none") return;

      if (local.exists && local.content === undefined) {
        local = await this.readLocal(path, true);
        decision = decide(local, base, remote ? remoteState(remote) : undefined, { baseLookupDone });
        if (decision.kind === "none") return;
      }
      if (remote && !remote.deleted && remote.content === undefined && needsRemoteContent(decision)) {
        remote = (await this.api.getNote(path)) ?? null;
        continue;
      }

      const step = await this.execute(path, decision, local, base, remote ?? undefined, options);
      if (step.next === "done") return;
      remote = step.remote;
      if (step.baseLookupDone) baseLookupDone = true;
    }
    throw new Error(`postgres-sync: ${path} kept changing during sync; it will be tried again`);
  }

  private async execute(
    path: string,
    decision: Decision,
    local: LocalSnapshot,
    base: BaseRecord | undefined,
    remote: RemoteNote | undefined,
    options: SyncOptions,
  ): Promise<Step> {
    switch (decision.kind) {
      case "none":
        return DONE;
      case "forget":
        await this.bases.remove(path);
        return DONE;
      case "adopt":
        await this.setBase(baseFromRemote(must(remote), local.content));
        return DONE;
      case "lookupBase": {
        const found = await this.api.findVersionByHash(path, local.hash);
        if (found) {
          await this.setBase({ path, revision: found.syncRevision, hash: local.hash, deleted: false, content: must(local.content) });
          return { next: "again", remote };
        }
        return { next: "again", remote, baseLookupDone: true };
      }
      case "push":
        return this.push(path, local, decision.expected);
      case "pushDelete":
        return this.pushDelete(path, must(base), decision.expected, options);
      case "pull":
        return this.applyRemote(path, local, must(remote), options);
      case "merge":
        return this.merge(path, local, must(base), must(remote));
      case "conflict":
        return this.conflict(path, local, must(remote), base && !base.deleted ? base.content : "");
      case "followRename":
        return this.followRename(path, local, must(base), must(remote), decision.target);
      case "mergeIntoRename":
        return this.mergeIntoRename(path, must(base), must(remote), decision.target);
    }
  }

  private async push(path: string, local: LocalSnapshot, expected: number | null): Promise<Step> {
    const content = must(local.content);
    const embedding = isConflictCopyPath(path) ? null : await this.embedCached(content);
    // The user may have typed while the embedding was computed.
    if ((await this.files.read(path)) !== content) return { next: "again", remote: undefined };
    const revision = await this.api.syncWrite({
      path,
      content,
      deleted: false,
      mtime: local.mtime,
      size: content.length,
      expectedRevision: expected,
      updatedBy: this.hooks.deviceName(),
      embedding,
    });
    if (revision === null) return { next: "again", remote: undefined };
    this.hooks.writeOutcome(true);
    await this.setBase({ path, revision, hash: local.hash, deleted: false, content });
    return DONE;
  }

  private async pushDelete(path: string, base: BaseRecord, expected: number, options: SyncOptions): Promise<Step> {
    // A file renamed and then deleted before the rename reached the server is a plain delete.
    const renamedTo = base.renamedTo && this.files.stat(base.renamedTo) ? base.renamedTo : undefined;
    // A rename keeps the content at the new path, so it is not a mass-delete risk.
    if (!options.deleteApproved && !renamedTo) {
      options.pass?.outgoingDeletes.add(path);
      return DONE;
    }
    const revision = await this.api.syncWrite({
      path,
      content: "",
      deleted: true,
      mtime: Date.now(),
      size: 0,
      expectedRevision: expected,
      updatedBy: this.hooks.deviceName(),
      renamedTo: renamedTo ?? null,
    });
    if (revision === null) return { next: "again", remote: undefined };
    this.hooks.writeOutcome(true);
    await this.setBase({ path, revision, hash: "", deleted: true, content: "" });
    return DONE;
  }

  private async applyRemote(path: string, local: LocalSnapshot, remote: RemoteNote, options: SyncOptions): Promise<Step> {
    if (local.exists && (await this.editorBusy(path))) return DONE;
    if (remote.deleted) {
      if (!local.exists) {
        await this.setBase(baseFromRemote(remote, undefined));
        return DONE;
      }
      const target = remote.renamedTo;
      if (target && isSyncablePath(target) && !this.files.stat(target)) {
        // Follow the rename. This keeps the file and also handles a change of letter case only.
        await this.renameLocally(path, target, { path: target, revision: 0, hash: local.hash, deleted: false, content: must(local.content) }, remote);
        return DONE;
      }
      if (!target && !options.trashApproved) {
        options.pass?.incomingTrash.add(path);
        return DONE;
      }
      // The delete event waits for this path's lock, so it sees the tombstone base and is not sent back.
      // A crash between the two steps leaves a deleted file with a live base, which the next sync adopts.
      await this.files.trash(path);
      await this.setBase(baseFromRemote(remote, undefined));
      return DONE;
    }

    const content = must(remote.content);
    if (local.exists) {
      if (!(await this.files.replaceIfUnchanged(path, must(local.content), content))) return { next: "again", remote };
    } else {
      const other = this.files.caseConflict(path);
      if (other) {
        this.reportCaseConflict(path, other);
        return DONE;
      }
      await this.files.create(path, content);
    }
    await this.remember(path, content);
    await this.setBase(baseFromRemote(remote, content));
    return DONE;
  }

  private async merge(path: string, local: LocalSnapshot, base: BaseRecord, remote: RemoteNote): Promise<Step> {
    if (await this.editorBusy(path)) return DONE;
    const localContent = must(local.content);
    const result = mergeNote(base.content, localContent, must(remote.content));
    if (!result.clean) return this.conflict(path, local, remote, base.content, result.withMarkers);
    if (result.text !== localContent) {
      if (!(await this.files.replaceIfUnchanged(path, localContent, result.text))) return { next: "again", remote };
      await this.remember(path, result.text);
    }
    // The merged text now contains the remote version: that version is the new base, and
    // the next round pushes the merged text against its revision.
    await this.setBase(baseFromRemote(remote, remote.content));
    return { next: "again", remote };
  }

  /** Keeps the local text at the path and saves the remote text next to it. */
  private async conflict(path: string, local: LocalSnapshot, remote: RemoteNote, baseContent: string, withMarkers?: string): Promise<Step> {
    const localContent = must(local.content);
    const remoteContent = must(remote.content);
    if (isConflictCopyPath(path)) {
      if (await this.editorBusy(path)) return DONE;
      // Never make a copy of a copy: put both versions into the copy, between markers.
      const merged = mergeNote(baseContent, localContent, remoteContent);
      const text = merged.clean ? merged.text : (withMarkers ?? merged.withMarkers);
      if (!(await this.files.replaceIfUnchanged(path, localContent, text))) return { next: "again", remote };
      await this.setBase(baseFromRemote(remote, remoteContent));
      return { next: "again", remote };
    }

    const copyPath = await this.writeConflictCopy(path, remote);
    await this.setBase(baseFromRemote(remote, remoteContent));
    this.hooks.notify(`Postgres sync: "${path}" was changed on this device and on ${remote.updatedBy || "another device"}. The other version is in "${copyPath}".`);
    return { next: "again", remote };
  }

  private async writeConflictCopy(path: string, remote: RemoteNote): Promise<string> {
    const content = must(remote.content);
    for (let attempt = 0; attempt < 20; attempt++) {
      const copyPath = conflictCopyPath(path, remote.updatedBy, remote.mtime, attempt);
      const existing = await this.files.read(copyPath);
      if (existing === content) return copyPath;
      if (existing === undefined && !this.files.caseConflict(copyPath)) {
        await this.files.create(copyPath, content);
        return copyPath;
      }
    }
    throw new Error(`postgres-sync: no free name for a conflict copy of ${path}`);
  }

  /** This device edited a note that another device renamed. */
  private async followRename(path: string, local: LocalSnapshot, base: BaseRecord, remote: RemoteNote, target: string): Promise<Step> {
    if (!isSyncablePath(target)) return this.push(path, local, remote.syncRevision);
    if ((await this.editorBusy(path)) || (await this.editorBusy(target))) return DONE;
    const localContent = must(local.content);
    const targetContent = await this.files.read(target);
    if (targetContent === undefined) {
      // The target has not arrived here yet. Move the file; the target's own sync
      // then merges this edit with the remote edits against the old base.
      await this.renameLocally(path, target, { path: target, revision: 0, hash: base.hash, deleted: false, content: base.content }, remote);
      return DONE;
    }
    const result = mergeNote(base.content, localContent, targetContent);
    if (result.clean) {
      if (result.text !== targetContent && !(await this.files.replaceIfUnchanged(target, targetContent, result.text))) {
        return { next: "again", remote };
      }
      await this.files.trash(path);
      await this.setBase(baseFromRemote(remote, undefined));
      return DONE;
    }
    // The edits overlap: keep this device's version next to the target.
    const copyPath = await this.freeConflictPath(target, this.hooks.deviceName(), local.mtime);
    await this.renameLocally(path, copyPath, undefined, remote);
    this.hooks.notify(`Postgres sync: "${path}" was renamed to "${target}" on another device, and both versions changed. This device's version is in "${copyPath}".`);
    return DONE;
  }

  /** This device renamed a note that another device edited. */
  private async mergeIntoRename(path: string, base: BaseRecord, remote: RemoteNote, target: string): Promise<Step> {
    if (await this.editorBusy(target)) return DONE;
    const targetContent = await this.files.read(target);
    if (targetContent === undefined) {
      // The renamed file is gone too: the remote edit wins and the note comes back.
      await this.setBase({ ...base, renamedTo: undefined });
      return { next: "again", remote };
    }
    const result = mergeNote(base.content, targetContent, must(remote.content));
    if (result.clean) {
      if (result.text !== targetContent && !(await this.files.replaceIfUnchanged(target, targetContent, result.text))) {
        return { next: "again", remote };
      }
    } else {
      const copyPath = await this.writeConflictCopy(target, remote);
      this.hooks.notify(`Postgres sync: "${path}" was renamed here and changed on ${remote.updatedBy || "another device"}. The other version is in "${copyPath}".`);
    }
    return this.pushDelete(path, base, remote.syncRevision, { deleteApproved: true });
  }

  private async freeConflictPath(path: string, device: string, mtime: number): Promise<string> {
    for (let attempt = 0; attempt < 20; attempt++) {
      const candidate = conflictCopyPath(path, device, mtime, attempt);
      if (!this.files.stat(candidate) && !this.files.caseConflict(candidate)) return candidate;
    }
    throw new Error(`postgres-sync: no free name for a conflict copy of ${path}`);
  }

  /**
   * Renames a file for a remote change. The rename event waits for the lock of
   * `from`, which the caller holds, so it sees the new bases and is not sent
   * back. A crash between the steps leaves bases that the next sync adopts.
   */
  private async renameLocally(from: string, to: string, targetBase: BaseRecord | undefined, tombstone: RemoteNote): Promise<void> {
    await this.files.rename(from, to);
    const cached = this.hashCache.get(from);
    this.hashCache.delete(from);
    if (cached) this.hashCache.set(to, cached);
    if (targetBase) await this.setBase(targetBase);
    await this.setBase(baseFromRemote(tombstone, undefined));
  }

  /**
   * True when the user typed into the note and the editor has not saved the
   * text yet. A write to the file now could be undone by that save, so the
   * note waits: its save is a local edit, which merges, and the next pull tries again.
   */
  private async editorBusy(path: string): Promise<boolean> {
    if (!(await this.files.hasUnsavedEdit(path))) return false;
    this.retryPaths.add(path);
    return true;
  }

  /**
   * Saves a base. When the local file holds the base content, the base also
   * keeps the file's mtime and size, so the next start does not hash the file again.
   */
  private async setBase(record: BaseRecord): Promise<void> {
    const { localMtime: _mtime, localSize: _size, ...rest } = record;
    const stat = this.files.stat(record.path);
    const cached = this.hashCache.get(record.path);
    const sameFile = !record.deleted && stat && cached && cached.mtime === stat.mtime && cached.size === stat.size && cached.hash === record.hash;
    await this.bases.set(sameFile ? { ...rest, localMtime: stat.mtime, localSize: stat.size } : rest);
  }

  /** Records the hash of text this engine just wrote to a file. */
  private async remember(path: string, content: string): Promise<void> {
    const stat = this.files.stat(path);
    if (stat) this.hashCache.set(path, { mtime: stat.mtime, size: stat.size, hash: await sha256(content) });
  }

  private async readLocal(path: string, needContent: boolean): Promise<LocalSnapshot> {
    const stat = this.files.stat(path);
    if (!stat) return { exists: false, hash: "", mtime: 0 };
    const cached = this.hashCache.get(path) ?? this.hashFromBase(path);
    if (!needContent && cached && cached.mtime === stat.mtime && cached.size === stat.size) {
      return { exists: true, hash: cached.hash, mtime: stat.mtime };
    }
    const content = await this.files.read(path);
    if (content === undefined) return { exists: false, hash: "", mtime: 0 };
    const hash = await sha256(content);
    this.hashCache.set(path, { mtime: stat.mtime, size: stat.size, hash });
    return { exists: true, hash, mtime: stat.mtime, content };
  }

  private hashFromBase(path: string): { mtime: number; size: number; hash: string } | undefined {
    const base = this.bases.get(path);
    if (!base || base.deleted || base.localMtime === undefined || base.localSize === undefined) return undefined;
    return { mtime: base.localMtime, size: base.localSize, hash: base.hash };
  }

  private async embedCached(content: string): Promise<number[] | null> {
    const input = embeddingInput(content);
    const key = await sha256(input);
    const cached = this.embedCache.get(key);
    if (cached) return cached;
    const vector = await this.hooks.embed(input);
    // Not cached: an embedding server set later must embed this text.
    if (vector === null) return null;
    this.embedCache.set(key, vector);
    if (this.embedCache.size > EMBED_CACHE_SIZE) {
      const oldest = this.embedCache.keys().next().value;
      if (oldest !== undefined) this.embedCache.delete(oldest);
    }
    return vector;
  }

  private reportCaseConflict(remotePath: string, localPath: string): void {
    if (this.reportedCaseConflicts.has(remotePath)) return;
    this.reportedCaseConflicts.add(remotePath);
    this.hooks.log(`postgres-sync: skipped ${remotePath} because this device already has ${localPath}`);
    if (this.reportedCaseConflicts.size === 1) {
      this.hooks.notify("Postgres sync skipped one or more paths that differ only by letter case. See the console for details.");
    }
  }
}

function remoteState(remote: RemoteNote) {
  return { revision: remote.syncRevision, hash: remote.contentHash, deleted: remote.deleted, renamedTo: remote.renamedTo };
}

function matchesBase(local: LocalSnapshot, base: BaseRecord | undefined): boolean {
  if (!base) return !local.exists;
  if (base.renamedTo) return false;
  return local.exists ? !base.deleted && local.hash === base.hash : base.deleted;
}

function needsRemoteContent(decision: Decision): boolean {
  return ["pull", "merge", "conflict", "followRename", "mergeIntoRename"].includes(decision.kind);
}

function baseFromRemote(remote: RemoteNote, content: string | undefined): BaseRecord {
  return {
    path: remote.path,
    revision: remote.syncRevision,
    hash: remote.deleted ? "" : remote.contentHash,
    deleted: remote.deleted,
    content: remote.deleted ? "" : (content ?? must(remote.content)),
  };
}

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error("postgres-sync: internal error: missing sync state");
  return value;
}
