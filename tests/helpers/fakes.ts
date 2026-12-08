import { BaseStore, MemoryBaseStorage } from "../../src/base-store";
import { SyncCore, type LocalFiles, type NotesServer } from "../../src/engine";
import { sha256 } from "../../src/hash";
import type { RemoteNote } from "../../src/postgrest";

/** The notes table and rpc/sync_write, with the same compare-and-swap rule as the database. */
export class FakeServer implements NotesServer {
  rows = new Map<string, RemoteNote & { content: string }>();
  versions: Array<{ path: string; hash: string; revision: number; deleted: boolean; updatedBy: string }> = [];
  revision = 0;
  writes = 0;
  /** The embedding sent with the last write of each path. */
  embeddings = new Map<string, number[] | null>();

  async changedSince(sinceRevision: number, withContent: boolean) {
    const rows = [...this.rows.values()]
      .filter((row) => row.syncRevision > sinceRevision)
      .sort((a, b) => a.syncRevision - b.syncRevision)
      .map((row) => (withContent ? { ...row } : { ...row, content: undefined }));
    return { rows, highWaterRevision: this.revision };
  }

  async getNote(path: string): Promise<RemoteNote | undefined> {
    const row = this.rows.get(path);
    return row ? { ...row } : undefined;
  }

  async syncWrite(write: {
    path: string;
    content: string;
    deleted: boolean;
    mtime: number;
    size: number;
    expectedRevision: number | null;
    updatedBy: string;
    renamedTo?: string | null;
    embedding?: number[] | null;
  }): Promise<number | null> {
    const current = this.rows.get(write.path);
    if (write.expectedRevision === null ? current !== undefined : current?.syncRevision !== write.expectedRevision) return null;
    this.writes += 1;
    this.embeddings.set(write.path, write.embedding ?? null);
    return this.store(write.path, write.deleted ? "" : write.content, write.deleted, write.mtime, write.updatedBy, write.deleted ? (write.renamedTo ?? null) : null);
  }

  async findVersionByHash(path: string, contentHash: string): Promise<{ syncRevision: number } | undefined> {
    const found = [...this.versions].reverse().find((version) => version.path === path && version.hash === contentHash && !version.deleted);
    return found ? { syncRevision: found.revision } : undefined;
  }

  /** Like the 0.2.0 migration: history starts with the current state of each note. */
  migrate(): void {
    this.versions = [...this.rows.values()].map((row) => ({
      path: row.path,
      hash: row.contentHash,
      revision: row.syncRevision,
      deleted: row.deleted,
      updatedBy: row.updatedBy,
    }));
  }

  /** A write that ignores revisions, like an old client before enforcement. */
  async blindWrite(path: string, content: string, deleted = false): Promise<number> {
    return this.store(path, deleted ? "" : content, deleted, 0, "", null);
  }

  private async store(path: string, content: string, deleted: boolean, mtime: number, updatedBy: string, renamedTo: string | null): Promise<number> {
    this.revision += 1;
    const hash = deleted ? "" : await sha256(content);
    this.rows.set(path, {
      id: path,
      path,
      syncRevision: this.revision,
      contentHash: hash,
      mtime,
      deleted,
      renamedTo,
      updatedBy,
      content,
    });
    // Like record_note_version(): writes from one device in a row share one version
    // (the database also needs them within 10 minutes; the fake has no clock).
    const latest = [...this.versions].reverse().find((version) => version.path === path);
    if (latest && updatedBy !== "" && latest.updatedBy === updatedBy && !latest.deleted && !deleted) {
      latest.hash = hash;
      latest.revision = this.revision;
    } else {
      this.versions.push({ path, hash, revision: this.revision, deleted, updatedBy });
    }
    return this.revision;
  }
}

/** A vault in memory. `clock` sets file mtimes, so tests can give devices wrong clocks. */
export class MemoryFiles implements LocalFiles {
  files = new Map<string, { content: string; mtime: number }>();
  trashed: string[] = [];
  /** Editor text not yet saved to the file, by path. */
  unsaved = new Map<string, string>();
  /** Content a user "types" during the next replaceIfUnchanged, to test a write racing an edit. */
  typeDuringNextWrite: string | undefined;

  constructor(
    public clock: () => number = () => Date.now(),
    private readonly caseInsensitive = false,
  ) {}

  write(path: string, content: string): void {
    this.files.set(path, { content, mtime: this.clock() });
  }

  list(): string[] {
    return [...this.files.keys()];
  }

  stat(path: string) {
    const file = this.files.get(path);
    return file ? { mtime: file.mtime, size: file.content.length } : undefined;
  }

  async read(path: string): Promise<string | undefined> {
    return this.files.get(path)?.content;
  }

  async replaceIfUnchanged(path: string, expected: string, next: string): Promise<boolean> {
    const file = this.files.get(path);
    if (this.typeDuringNextWrite !== undefined && file) {
      this.write(path, this.typeDuringNextWrite);
      this.typeDuringNextWrite = undefined;
    }
    const current = this.files.get(path);
    if (!current || current.content !== expected) return false;
    this.write(path, next);
    return true;
  }

  async create(path: string, content: string): Promise<void> {
    if (this.files.has(path) || this.caseConflict(path)) throw new Error(`exists: ${path}`);
    this.write(path, content);
  }

  async trash(path: string): Promise<void> {
    this.files.delete(path);
    this.trashed.push(path);
  }

  async rename(from: string, to: string): Promise<void> {
    const file = this.files.get(from);
    if (!file) throw new Error(`missing: ${from}`);
    this.files.delete(from);
    this.files.set(to, { ...file });
  }

  async hasUnsavedEdit(path: string): Promise<boolean> {
    const text = this.unsaved.get(path);
    return text !== undefined && text !== this.files.get(path)?.content;
  }

  caseConflict(path: string): string | undefined {
    if (!this.caseInsensitive) return undefined;
    const folded = path.toLowerCase();
    return [...this.files.keys()].find((existing) => existing !== path && existing.toLowerCase() === folded);
  }
}

export interface Device {
  name: string;
  files: MemoryFiles;
  bases: BaseStore;
  core: SyncCore;
  notices: string[];
  errors: string[];
  embeds: number;
  /** Write outcomes reported to the hook, in order. */
  outcomes: boolean[];
  /** Local edit followed by the debounced push. */
  edit(path: string, content: string): Promise<void>;
  remove(path: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
}

export async function device(
  name: string,
  server: NotesServer,
  /** embedDimensions null: no embedding server is set. */
  options: { clock?: () => number; caseInsensitive?: boolean; storage?: MemoryBaseStorage; embedDimensions?: number | null } = {},
): Promise<Device> {
  const files = new MemoryFiles(options.clock, options.caseInsensitive);
  const bases = new BaseStore(options.storage ?? new MemoryBaseStorage());
  await bases.load();
  const result: Device = {
    name,
    files,
    bases,
    notices: [],
    errors: [],
    embeds: 0,
    outcomes: [],
    core: undefined as unknown as SyncCore,
    async edit(path, content) {
      files.write(path, content);
      await result.core.syncPath(path, { localEvent: true });
    },
    async remove(path) {
      files.files.delete(path);
      await result.core.localDeletes([path]);
    },
    async rename(from, to) {
      await files.rename(from, to);
      await result.core.localRename(from, to);
    },
  };
  result.core = new SyncCore(files, server, bases, {
    deviceName: () => name,
    embed: async () => {
      result.embeds += 1;
      if (options.embedDimensions === null) return null;
      return Array.from({ length: options.embedDimensions ?? 2 }, () => 0.1);
    },
    notify: (message) => result.notices.push(message),
    hasPendingLocalEdit: () => false,
    log: (message) => result.errors.push(message),
    writeOutcome: (ok) => result.outcomes.push(ok),
  });
  return result;
}

/** Pull and reconcile on every device until nothing changes on the server. */
export async function settle(server: FakeServer, devices: Device[], rounds = 6): Promise<void> {
  for (let round = 0; round < rounds; round++) {
    const before = server.revision;
    for (const d of devices) {
      await d.core.pullPass();
      await d.core.reconcilePass();
    }
    if (server.revision === before) return;
  }
  throw new Error("devices did not settle");
}
