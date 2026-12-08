import { MarkdownView, Notice, TFile, TFolder, type App } from "obsidian";
import type PostgresSyncPlugin from "./main";
import { BaseStore, IndexedDbBaseStorage } from "./base-store";
import { SyncCore, type LocalFiles } from "./engine";
import { request } from "./http";
import { embed, NotesApi, type Transport } from "./postgrest";
import { findCaseInsensitivePathConflict, isSyncablePath, OutageMonitor, retryDelayMs, SerialTaskQueue, SyncFailureStatus } from "./recovery";

const EDIT_DEBOUNCE_MS = 2_000;
const DELETE_WINDOW_MS = 2_000;
const MIN_RECONCILE_MS = 300_000;

/** The vault through the Obsidian API. Renames do not update links: the other device already did, and its link changes arrive as edits. */
export class ObsidianFiles implements LocalFiles {
  constructor(private readonly app: App) {}

  list(): string[] {
    return this.app.vault.getMarkdownFiles().map((file) => file.path);
  }

  stat(path: string): { mtime: number; size: number } | undefined {
    const file = this.file(path);
    return file ? { mtime: file.stat.mtime, size: file.stat.size } : undefined;
  }

  async read(path: string): Promise<string | undefined> {
    const file = this.file(path);
    return file ? this.app.vault.read(file) : undefined;
  }

  async replaceIfUnchanged(path: string, expected: string, next: string): Promise<boolean> {
    const file = this.file(path);
    if (!file) return false;
    let replaced = false;
    // process() reads and writes in one step, so a keystroke between the read and the write is not lost.
    await this.app.vault.process(file, (current) => {
      if (current !== expected) return current;
      replaced = true;
      return next;
    });
    return replaced;
  }

  async create(path: string, content: string): Promise<void> {
    await this.ensureFolder(path);
    await this.app.vault.create(path, content);
  }

  async trash(path: string): Promise<void> {
    const file = this.file(path);
    if (file) await this.app.fileManager.trashFile(file);
  }

  async rename(from: string, to: string): Promise<void> {
    const file = this.file(from);
    if (!file) throw new Error(`postgres-sync: cannot rename missing file ${from}`);
    await this.ensureFolder(to);
    await this.app.vault.rename(file, to);
  }

  caseConflict(path: string): string | undefined {
    return findCaseInsensitivePathConflict(
      path,
      this.app.vault.getFiles().map((file) => file.path),
    );
  }

  async hasUnsavedEdit(path: string): Promise<boolean> {
    const file = this.file(path);
    if (!file) return false;
    const views = this.app.workspace
      .getLeavesOfType("markdown")
      .map((leaf) => leaf.view)
      .filter((view): view is MarkdownView => view instanceof MarkdownView && view.file?.path === path);
    if (views.length === 0) return false;
    const onDisk = normaliseEol(await this.app.vault.read(file));
    return views.some((view) => normaliseEol(view.editor.getValue()) !== onDisk);
  }

  private file(path: string): TFile | undefined {
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : undefined;
  }

  private async ensureFolder(filePath: string): Promise<void> {
    const parts = filePath.split("/").slice(0, -1);
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      if (!(this.app.vault.getAbstractFileByPath(current) instanceof TFolder)) {
        await this.app.vault.createFolder(current).catch(() => undefined);
      }
    }
  }
}

function normaliseEol(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

/** Connects the sync core to Obsidian: vault events, timers, notices and retries. */
export class SyncEngine {
  private core: SyncCore | undefined;
  private bases: BaseStore | undefined;
  private api: NotesApi | undefined;
  private readonly editTimers = new Map<string, number>();
  private readonly activeEdits = new Set<string>();
  private readonly failedAttempts = new Map<string, number>();
  private readonly failureStatus = new SyncFailureStatus();
  private readonly outage = new OutageMonitor();
  /** Pulls can work while every write fails (for example the embedding server is down). */
  private readonly writeOutage = new OutageMonitor();
  private readonly edits = new SerialTaskQueue();
  private readonly maintenance = new SerialTaskQueue();
  private pendingDeletes = new Set<string>();
  private deleteTimer: number | undefined;
  private pullTimer: number | undefined;
  private reconcileTimer: number | undefined;
  private startRetryTimer: number | undefined;
  private running = false;

  constructor(private readonly plugin: PostgresSyncPlugin) {}

  private get settings() {
    return this.plugin.settings;
  }

  isConfigured(): boolean {
    return Boolean(this.settings.postgrestUrl && this.settings.apiToken && this.settings.embedUrl);
  }

  get isRunning(): boolean {
    return this.running;
  }

  get notesApi(): NotesApi | undefined {
    return this.api;
  }

  async start(): Promise<void> {
    this.stop();
    if (!this.isConfigured()) return;
    try {
      await this.startOnce();
    } catch (error) {
      // Usually the server is not reachable yet (offline start). Try again later.
      console.error("postgres-sync: start failed, retrying in 60 seconds", error);
      this.serverReachable(false, error);
      this.startRetryTimer = window.setTimeout(() => void this.start(), 60_000);
    }
  }

  private async startOnce(): Promise<void> {
    const send: Transport = (req) => request(this.settings, req);
    const api = new NotesApi(this.settings, send);
    if (!(await api.hasThreeWaySchema())) {
      new Notice(
        "Postgres sync is paused: the server needs the 0.2.0 database migration (sql/migrations/0.2.0-three-way-sync.sql in the plugin repository).",
        0,
      );
      return;
    }
    const bases = new BaseStore(new IndexedDbBaseStorage(`postgres-sync-${this.vaultId()}`));
    await bases.load();
    this.api = api;
    this.bases = bases;
    this.core = new SyncCore(new ObsidianFiles(this.plugin.app), api, bases, {
      deviceName: () => this.plugin.deviceName(),
      embed: (text) => embed(send, this.settings, text, "search_document"),
      notify: (message) => new Notice(message, 15_000),
      hasPendingLocalEdit: (path) => this.editTimers.has(path) || this.activeEdits.has(path),
      log: (message, error) => (error === undefined ? console.warn(message) : console.error(message, error)),
      writeOutcome: (ok, error) => this.writeWorked(ok, error),
    });
    this.running = true;
    this.serverReachable(true);

    const intervalMs = Math.max(5, this.settings.pullIntervalSeconds) * 1000;
    this.pullTimer = window.setInterval(() => void this.pull(), intervalMs);
    this.reconcileTimer = window.setInterval(() => void this.reconcile(), Math.max(MIN_RECONCILE_MS, intervalMs * 10));
    // A full reconcile first: it also covers everything a stale cursor would have missed.
    void this.reconcile().then(() => this.pull());
  }

  stop(): void {
    this.running = false;
    if (this.pullTimer) window.clearInterval(this.pullTimer);
    if (this.reconcileTimer) window.clearInterval(this.reconcileTimer);
    if (this.deleteTimer) window.clearTimeout(this.deleteTimer);
    if (this.startRetryTimer) window.clearTimeout(this.startRetryTimer);
    this.startRetryTimer = undefined;
    this.pullTimer = undefined;
    this.reconcileTimer = undefined;
    this.deleteTimer = undefined;
    for (const timer of this.editTimers.values()) window.clearTimeout(timer);
    this.editTimers.clear();
    this.pendingDeletes.clear();
    this.core = undefined;
  }

  pull(): Promise<void> {
    return this.maintenance.run(async () => {
      try {
        await this.core?.pullPass();
        this.serverReachable(true);
      } catch (error) {
        console.error("postgres-sync: pull failed", error);
        this.serverReachable(false, error);
      }
    });
  }

  private serverReachable(ok: boolean, error?: unknown): void {
    const change = this.outage.record(ok, Date.now());
    if (change === "down") {
      const reason = error instanceof Error ? error.message : String(error);
      new Notice(`Postgres sync cannot reach the server and has not synced for 10 minutes. Check the PostgREST URL and the network. Error: ${reason}`, 0);
    } else if (change === "up") {
      new Notice("Postgres sync reached the server again.", 5_000);
    }
  }

  private writeWorked(ok: boolean, error?: unknown): void {
    const change = this.writeOutage.record(ok, Date.now());
    if (change === "down") {
      const reason = error instanceof Error ? error.message : String(error);
      new Notice(`Postgres sync has not been able to send changes to the server for 10 minutes. Local edits are kept and sent when this is fixed. Error: ${reason}`, 0);
    } else if (change === "up") {
      new Notice("Postgres sync is sending changes to the server again.", 5_000);
    }
  }

  reconcile(): Promise<void> {
    return this.maintenance.run(async () => {
      try {
        await this.core?.reconcilePass();
      } catch (error) {
        console.error("postgres-sync: reconciliation failed", error);
      }
    });
  }

  /** Vault create and modify events. */
  fileChanged(path: string): void {
    if (!this.running || !isSyncablePath(path)) return;
    this.scheduleEdit(path, EDIT_DEBOUNCE_MS);
  }

  /** Vault delete events, collected so that a mass delete is seen as one batch. */
  fileDeleted(path: string): void {
    if (!this.running || !isSyncablePath(path)) return;
    this.cancelEdit(path);
    this.pendingDeletes.add(path);
    if (this.deleteTimer) window.clearTimeout(this.deleteTimer);
    this.deleteTimer = window.setTimeout(() => {
      this.deleteTimer = undefined;
      const paths = [...this.pendingDeletes];
      this.pendingDeletes.clear();
      void this.edits.run(async () => {
        await this.core?.localDeletes(paths);
      });
    }, DELETE_WINDOW_MS);
  }

  fileRenamed(oldPath: string, newPath: string): void {
    if (!this.running) return;
    this.cancelEdit(oldPath);
    this.cancelEdit(newPath);
    void this.edits.run(async () => {
      try {
        await this.core?.localRename(oldPath, newPath);
      } catch (error) {
        console.error("postgres-sync: rename failed", oldPath, newPath, error);
      }
    });
  }

  applyHeldDeletions(): Promise<number> {
    return this.edits.run(async () => (await this.core?.applyHeldOutgoing()) ?? 0);
  }

  restoreHeldDeletions(): Promise<number> {
    return this.edits.run(async () => (await this.core?.restoreHeldOutgoing()) ?? 0);
  }

  applyRemoteDeletions(): Promise<number> {
    return this.maintenance.run(async () => (await this.core?.applyHeldIncoming()) ?? 0);
  }

  keepRemotelyDeletedNotes(): Promise<number> {
    return this.maintenance.run(async () => (await this.core?.keepHeldIncoming()) ?? 0);
  }

  /** Forgets this device's sync state. The next reconcile compares every note again. */
  async resetSyncState(): Promise<void> {
    await this.maintenance.run(async () => {
      await this.bases?.reset();
    });
    await this.reconcile();
  }

  private scheduleEdit(path: string, delayMs: number): void {
    this.cancelEdit(path);
    const timer = window.setTimeout(() => {
      this.editTimers.delete(path);
      this.activeEdits.add(path);
      void this.edits.run(async () => {
        try {
          await this.core?.syncPath(path, { localEvent: true });
          this.editSucceeded(path);
        } catch (error) {
          console.error("postgres-sync: push failed for", path, error);
          this.writeWorked(false, error);
          this.editFailed(path);
        } finally {
          this.activeEdits.delete(path);
        }
      });
    }, delayMs);
    this.editTimers.set(path, timer);
  }

  private cancelEdit(path: string): void {
    const timer = this.editTimers.get(path);
    if (timer) window.clearTimeout(timer);
    this.editTimers.delete(path);
  }

  private editSucceeded(path: string): void {
    if (!this.failedAttempts.delete(path)) return;
    const status = this.failureStatus.succeeded(path);
    if (status.notify) {
      new Notice(`Postgres sync recovered ${status.recovered} pending change${status.recovered === 1 ? "" : "s"}.`, 5_000);
    }
  }

  private editFailed(path: string): void {
    const attempts = (this.failedAttempts.get(path) ?? 0) + 1;
    this.failedAttempts.set(path, attempts);
    const status = this.failureStatus.failed(path);
    if (status.notify) new Notice("Postgres sync paused some changes. Retrying in the background.", 8_000);
    if (this.running && !this.editTimers.has(path)) this.scheduleEdit(path, retryDelayMs(attempts));
  }

  private vaultId(): string {
    const appId = (this.plugin.app as unknown as { appId?: string }).appId;
    return appId || this.plugin.app.vault.getName();
  }
}
