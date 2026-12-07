import { Notice, Platform, Plugin, TFile } from "obsidian";
import { DEFAULT_SETTINGS, QdrantSyncSettings, QdrantSyncSettingTab } from "./settings";
import { SyncEngine } from "./sync";
import { RestoreVersionModal } from "./restore-modal";
import { desktopHostName } from "./http";

const DEVICE_NAME_KEY = "postgres-sync-device-name";

export default class PostgresSyncPlugin extends Plugin {
  settings!: QdrantSyncSettings;
  sync!: SyncEngine;

  async onload(): Promise<void> {
    await this.loadSettings();
    this.sync = new SyncEngine(this);

    this.addSettingTab(new QdrantSyncSettingTab(this.app, this));

    // Registered after the layout is ready, so the create events of the vault load are not handled one by one.
    this.app.workspace.onLayoutReady(() => {
      this.registerEvent(
        this.app.vault.on("create", (file) => {
          if (file instanceof TFile) this.sync.fileChanged(file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on("modify", (file) => {
          if (file instanceof TFile) this.sync.fileChanged(file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on("delete", (file) => {
          if (file instanceof TFile) this.sync.fileDeleted(file.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on("rename", (file, oldPath) => {
          if (file instanceof TFile) this.sync.fileRenamed(oldPath, file.path);
        }),
      );

      if (this.sync.isConfigured()) {
        void this.sync.start();
      } else {
        new Notice("Postgres sync: configure the plugin in settings to start syncing");
      }
    });

    this.addCommand({
      id: "pull-now",
      name: "Pull changes from postgres now",
      callback: () => {
        void this.sync.pull().then(() => new Notice("Postgres sync: pull complete"));
      },
    });
    this.addCommand({
      id: "restore-version",
      name: "Restore an earlier version of this note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const api = this.sync.notesApi;
        if (!file || file.extension !== "md" || !api) return false;
        if (!checking) new RestoreVersionModal(this.app, api, file.path).open();
        return true;
      },
    });
    this.addCommand({
      id: "apply-held-deletions",
      name: "Apply held deletions",
      callback: () => void this.sync.applyHeldDeletions().then((n) => new Notice(`Postgres sync: deleted ${n} notes on the server.`)),
    });
    this.addCommand({
      id: "restore-held-deletions",
      name: "Restore held deletions",
      callback: () => void this.sync.restoreHeldDeletions().then((n) => new Notice(`Postgres sync: restored ${n} notes.`)),
    });
    this.addCommand({
      id: "apply-remote-deletions",
      name: "Apply remote deletions",
      callback: () => void this.sync.applyRemoteDeletions().then((n) => new Notice(`Postgres sync: moved ${n} notes to the trash.`)),
    });
    this.addCommand({
      id: "keep-remotely-deleted-notes",
      name: "Keep remotely deleted notes",
      callback: () => void this.sync.keepRemotelyDeletedNotes().then((n) => new Notice(`Postgres sync: kept ${n} notes.`)),
    });
  }

  onunload(): void {
    this.sync.stop();
  }

  /**
   * The name of this device in the history and in conflict copies. Stored in
   * this device's local storage, not in data.json, so a copied vault does not
   * take the name with it.
   */
  deviceName(): string {
    const stored = this.app.loadLocalStorage(DEVICE_NAME_KEY) as string | null;
    if (stored) return stored;
    const name = desktopHostName() ?? `${Platform.isIosApp ? "ios" : "android"}-${Math.random().toString(16).slice(2, 6)}`;
    this.app.saveLocalStorage(DEVICE_NAME_KEY, name);
    return name;
  }

  setDeviceName(name: string): void {
    this.app.saveLocalStorage(DEVICE_NAME_KEY, name.trim() || null);
  }

  async loadSettings(): Promise<void> {
    const stored = (await this.loadData()) as Partial<QdrantSyncSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, stored);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
