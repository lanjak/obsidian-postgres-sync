import { App, Notice, SuggestModal, TFile } from "obsidian";
import type { NotesApi, NoteVersion } from "./postgrest";

/** Lists the stored versions of a note and writes the chosen one back as a normal edit, which then syncs. */
export class RestoreVersionModal extends SuggestModal<NoteVersion> {
  private versions: Promise<NoteVersion[]>;

  constructor(
    app: App,
    private readonly api: NotesApi,
    private readonly path: string,
  ) {
    super(app);
    this.setPlaceholder(`Earlier versions of ${path}`);
    this.versions = api.listVersions(path).catch((error: unknown) => {
      console.error("postgres-sync: could not read the history", error);
      new Notice("Postgres sync: could not read the history of this note.");
      return [];
    });
  }

  async getSuggestions(query: string): Promise<NoteVersion[]> {
    const versions = await this.versions;
    const q = query.toLowerCase();
    return versions.filter((version) => describe(version).toLowerCase().includes(q));
  }

  renderSuggestion(version: NoteVersion, el: HTMLElement): void {
    el.setText(describe(version));
  }

  onChooseSuggestion(version: NoteVersion): void {
    void this.restore(version);
  }

  private async restore(version: NoteVersion): Promise<void> {
    if (version.deleted) {
      new Notice("Postgres sync: that version is a deletion. Choose a version with content.");
      return;
    }
    const content = await this.api.getVersionContent(version.versionId);
    if (content === undefined) {
      new Notice("Postgres sync: that version is no longer stored.");
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(this.path);
    if (file instanceof TFile) await this.app.vault.process(file, () => content);
    else await this.app.vault.create(this.path, content);
    new Notice(`Postgres sync: restored the version from ${new Date(version.updatedAt).toLocaleString()}.`);
  }
}

function describe(version: NoteVersion): string {
  const when = new Date(version.updatedAt).toLocaleString();
  const who = version.updatedBy || "unknown device";
  return `${when} - ${who}${version.deleted ? " (deleted)" : ""}`;
}
