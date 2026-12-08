const RETRY_BASE_MS = 2_000;
const RETRY_MAX_MS = 300_000;

const SYNC_ROOT_EXCLUDE = /^\./;
const MAX_EMBED_CHARS = 4_000;

export function isSyncablePath(path: string): boolean {
  return path.endsWith(".md") && !SYNC_ROOT_EXCLUDE.test(path);
}

/** Keeps embedding requests below common 2K-token local model limits. */
export function embeddingInput(content: string): string {
  return content.slice(0, MAX_EMBED_CHARS);
}

export function findCaseInsensitivePathConflict(path: string, existingPaths: string[]): string | undefined {
  const folded = path.toLocaleLowerCase("en-US");
  return existingPaths.find(
    (existingPath) => existingPath !== path && existingPath.toLocaleLowerCase("en-US") === folded,
  );
}

export function retryDelayMs(failedAttempts: number): number {
  const exponent = Math.max(0, failedAttempts - 1);
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** exponent);
}

export function revisionPageQuery(afterRevision: number, highWaterRevision: number, limit: number, columns: string): string {
  return `sync_revision=gt.${afterRevision}&sync_revision=lte.${highWaterRevision}&order=sync_revision.asc&limit=${limit}&select=${columns}`;
}

interface RevisionRow {
  syncRevision: number;
}

export async function collectRevisionPages<T extends RevisionRow>(
  sinceRevision: number,
  highWaterRevision: number,
  limit: number,
  fetchPage: (afterRevision: number, highWaterRevision: number, limit: number) => Promise<T[]>,
): Promise<T[]> {
  const rows: T[] = [];
  let afterRevision = sinceRevision;
  while (afterRevision < highWaterRevision) {
    const page = await fetchPage(afterRevision, highWaterRevision, limit);
    if (page.length === 0) break;
    rows.push(...page);
    const nextRevision = page[page.length - 1].syncRevision;
    if (nextRevision <= afterRevision) throw new Error("Revision page did not advance");
    // No stop on a short page: PostgREST max-rows can cap a page below the limit.
    afterRevision = nextRevision;
  }
  return rows;
}

/** Serializes network-heavy recovery work so a vault scan cannot overload mobile or the embedding server. */
export class SerialTaskQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

export interface FailureStatusResult {
  notify: boolean;
  pending: number;
}

export interface RecoveryStatusResult extends FailureStatusResult {
  recovered: number;
}

/** Aggregates per-path failures into one session-level failure and recovery transition. */
export class SyncFailureStatus {
  private failedPaths = new Set<string>();
  private recoveredCount = 0;

  failed(path: string): FailureStatusResult {
    const wasHealthy = this.failedPaths.size === 0;
    this.failedPaths.add(path);
    return { notify: wasHealthy, pending: this.failedPaths.size };
  }

  succeeded(path: string): RecoveryStatusResult {
    if (this.failedPaths.delete(path)) this.recoveredCount += 1;
    const notify = this.failedPaths.size === 0 && this.recoveredCount > 0;
    const result = { notify, pending: this.failedPaths.size, recovered: this.recoveredCount };
    if (notify) this.recoveredCount = 0;
    return result;
  }
}

/**
 * Runs tasks for one key one at a time. Pull, reconcile and file events all
 * go through syncPath(), and two of them must never work on the same note at
 * the same time.
 */
export class KeyedLock {
  private tails = new Map<string, Promise<void>>();

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.tails.set(key, tail);
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key);
    });
    return result;
  }
}

/**
 * Turns pull results into at most one "cannot reach the server" notice per
 * outage and one notice when it ends. A failed pull alone only logs to the
 * console, so without this a wrong URL can stop sync for weeks unseen.
 */
export class OutageMonitor {
  private failingSince: number | undefined;
  private notified = false;

  constructor(private readonly thresholdMs = 600_000) {}

  record(ok: boolean, now: number): "down" | "up" | undefined {
    if (ok) {
      const wasNotified = this.notified;
      this.failingSince = undefined;
      this.notified = false;
      return wasNotified ? "up" : undefined;
    }
    this.failingSince ??= now;
    if (!this.notified && now - this.failingSince >= this.thresholdMs) {
      this.notified = true;
      return "down";
    }
    return undefined;
  }
}
