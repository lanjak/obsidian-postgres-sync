/**
 * The merge base of each note on this device: the server revision, hash and
 * content that this device and the server last agreed on, plus the pull
 * cursor. It lives in IndexedDB, not in data.json: it describes this device's
 * files, so it must not travel with a copied vault, and a pull must not
 * rewrite the file that holds the API key.
 */

export interface BaseRecord {
  path: string;
  /** 0 when unknown. Change detection uses the hash; the revision is only for compare-and-swap. */
  revision: number;
  hash: string;
  deleted: boolean;
  content: string;
  /** Set when this device renamed the file away from this path and the server does not know yet. */
  renamedTo?: string;
  /**
   * The mtime and size of the local file when it last held this content. A
   * file with the same mtime and size is not read and hashed again at start.
   */
  localMtime?: number;
  localSize?: number;
}

export interface BaseStorage {
  loadAll(): Promise<{ records: BaseRecord[]; cursor: number }>;
  put(record: BaseRecord): Promise<void>;
  delete(path: string): Promise<void>;
  setCursor(cursor: number): Promise<void>;
  clear(): Promise<void>;
}

export class BaseStore {
  private records = new Map<string, BaseRecord>();
  private cursorValue = 0;

  constructor(private readonly storage: BaseStorage) {}

  async load(): Promise<void> {
    const { records, cursor } = await this.storage.loadAll();
    this.records = new Map(records.map((record) => [record.path, record]));
    this.cursorValue = cursor;
  }

  get(path: string): BaseRecord | undefined {
    return this.records.get(path);
  }

  paths(): string[] {
    return [...this.records.keys()];
  }

  get size(): number {
    return this.records.size;
  }

  get cursor(): number {
    return this.cursorValue;
  }

  // Storage first: when a write to IndexedDB fails, memory still holds the old
  // state, so this session and the next start see the same base.
  async set(record: BaseRecord): Promise<void> {
    await this.storage.put(record);
    this.records.set(record.path, record);
  }

  async remove(path: string): Promise<void> {
    await this.storage.delete(path);
    this.records.delete(path);
  }

  async setCursor(cursor: number): Promise<void> {
    await this.storage.setCursor(cursor);
    this.cursorValue = cursor;
  }

  /** Forget every base and the cursor: the next reconcile treats every note as new to this device. */
  async reset(): Promise<void> {
    await this.storage.clear();
    this.records.clear();
    this.cursorValue = 0;
  }
}

export class MemoryBaseStorage implements BaseStorage {
  records = new Map<string, BaseRecord>();
  cursor = 0;

  async loadAll(): Promise<{ records: BaseRecord[]; cursor: number }> {
    return { records: [...this.records.values()].map((record) => ({ ...record })), cursor: this.cursor };
  }

  async put(record: BaseRecord): Promise<void> {
    this.records.set(record.path, { ...record });
  }

  async delete(path: string): Promise<void> {
    this.records.delete(path);
  }

  async setCursor(cursor: number): Promise<void> {
    this.cursor = cursor;
  }

  async clear(): Promise<void> {
    this.records.clear();
    this.cursor = 0;
  }
}

const BASES = "bases";
const META = "meta";

export class IndexedDbBaseStorage implements BaseStorage {
  private db: Promise<IDBDatabase>;

  constructor(name: string) {
    this.db = new Promise((resolve, reject) => {
      const open = indexedDB.open(name, 1);
      open.onupgradeneeded = () => {
        open.result.createObjectStore(BASES, { keyPath: "path" });
        open.result.createObjectStore(META);
      };
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error ?? new Error(`Cannot open IndexedDB ${name}`));
    });
  }

  async loadAll(): Promise<{ records: BaseRecord[]; cursor: number }> {
    const db = await this.db;
    const tx = db.transaction([BASES, META], "readonly");
    const records = await requestResult<BaseRecord[]>(tx.objectStore(BASES).getAll());
    const cursor = await requestResult<number | undefined>(tx.objectStore(META).get("cursor"));
    return { records, cursor: cursor ?? 0 };
  }

  async put(record: BaseRecord): Promise<void> {
    await this.write(BASES, (store) => store.put(record));
  }

  async delete(path: string): Promise<void> {
    await this.write(BASES, (store) => store.delete(path));
  }

  async setCursor(cursor: number): Promise<void> {
    await this.write(META, (store) => store.put(cursor, "cursor"));
  }

  async clear(): Promise<void> {
    const db = await this.db;
    const tx = db.transaction([BASES, META], "readwrite");
    tx.objectStore(BASES).clear();
    tx.objectStore(META).clear();
    await transactionDone(tx);
  }

  private async write(storeName: string, action: (store: IDBObjectStore) => IDBRequest): Promise<void> {
    const db = await this.db;
    const tx = db.transaction(storeName, "readwrite");
    action(tx.objectStore(storeName));
    await transactionDone(tx);
  }
}

function requestResult<T>(request: IDBRequest): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as T);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB request failed"));
  });
}

function transactionDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB transaction failed"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });
}
