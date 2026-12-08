import type { HttpRequest, HttpResponse } from "./node-request";
import { collectRevisionPages, revisionPageQuery } from "./recovery";

export interface RemoteNote {
  id: string;
  path: string;
  syncRevision: number;
  contentHash: string;
  mtime: number;
  deleted: boolean;
  renamedTo: string | null;
  updatedBy: string;
  /** Undefined when the row was read without content (metadata scan). */
  content?: string;
}

interface NoteRowJson {
  id: string;
  path: string;
  sync_revision: number;
  content_hash: string;
  mtime: number;
  deleted: boolean;
  renamed_to: string | null;
  updated_by: string;
  content?: string;
}

const META_COLUMNS = "id,path,sync_revision,content_hash,mtime,deleted,renamed_to,updated_by";
const FULL_COLUMNS = `${META_COLUMNS},content`;

function rowToRemoteNote(row: NoteRowJson): RemoteNote {
  return {
    id: row.id,
    path: row.path,
    syncRevision: row.sync_revision,
    contentHash: row.content_hash,
    mtime: row.mtime,
    deleted: row.deleted,
    renamedTo: row.renamed_to,
    updatedBy: row.updated_by,
    content: row.content,
  };
}

export type Transport = (req: HttpRequest) => Promise<HttpResponse>;

export interface EmbedSettings {
  embedUrl: string;
  embedApiKey: string;
}

/** Returns null when no embedding server is set: the note is stored without an embedding. */
export async function embed(send: Transport, settings: EmbedSettings, text: string, task: "search_document" | "search_query"): Promise<number[] | null> {
  if (!settings.embedUrl) return null;
  const res = await send({
    url: `${settings.embedUrl}/embedding`,
    method: "POST",
    contentType: "application/json",
    headers: settings.embedApiKey ? { Authorization: `Bearer ${settings.embedApiKey}` } : undefined,
    body: JSON.stringify({ content: `${task}: ${text}` }),
  });
  throwOnError(res, "embedding");
  const body = res.json as Array<{ embedding: number[][] }>;
  return body[0].embedding[0];
}

export interface PostgrestSettings {
  postgrestUrl: string;
  apiToken: string;
}

/** Sync needs only PostgREST. The embedding server is optional. */
export function isConfigured(settings: PostgrestSettings): boolean {
  return Boolean(settings.postgrestUrl && settings.apiToken);
}

/** Talks to the notes table and its functions through PostgREST. */
export class NotesApi {
  constructor(
    private readonly settings: PostgrestSettings,
    private readonly send: Transport,
  ) {}

  /** X-Api-Key, not Authorization - PostgREST tries to parse an Authorization header as a JWT before db-pre-request runs, which fails with an unrelated 500 when no JWT secret is configured. See sql/schema.sql's comment on check_bearer_token(). */
  private headers(extra?: Record<string, string>): Record<string, string> {
    return { "X-Api-Key": this.settings.apiToken, "Content-Type": "application/json", ...extra };
  }

  private async get(path: string, context: string): Promise<HttpResponse> {
    const res = await this.send({ url: `${this.settings.postgrestUrl}${path}`, method: "GET", headers: this.headers() });
    throwOnError(res, context);
    return res;
  }

  /** True when the server has the 0.2.0 migration (sql/migrations/0.2.0-three-way-sync.sql). */
  async hasThreeWaySchema(): Promise<boolean> {
    const res = await this.send({
      url: `${this.settings.postgrestUrl}/note_versions?select=version_id&limit=0`,
      method: "GET",
      headers: this.headers(),
    });
    if (res.status === 404 || res.status === 400) return false;
    throwOnError(res, "check server schema");
    return true;
  }

  /**
   * Writes the note only if the server row is still at expectedRevision
   * (null: only if no row exists for the path). Returns the new revision, or
   * null when another write came first.
   */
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
    const res = await this.send({
      url: `${this.settings.postgrestUrl}/rpc/sync_write`,
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        p_path: write.path,
        p_content: write.deleted ? "" : write.content,
        p_deleted: write.deleted,
        p_mtime: write.mtime,
        p_size: write.size,
        p_expected_revision: write.expectedRevision,
        p_updated_by: write.updatedBy,
        p_renamed_to: write.renamedTo ?? null,
        p_embedding: write.embedding ?? null,
      }),
    });
    throwOnError(res, `write ${write.path}`);
    return typeof res.json === "number" ? res.json : null;
  }

  /** Rows changed after sinceRevision, up to a high-water mark read first. */
  async changedSince(sinceRevision: number, withContent: boolean): Promise<{ rows: RemoteNote[]; highWaterRevision: number }> {
    const highWater = await this.get("/notes?order=sync_revision.desc&limit=1&select=sync_revision", "read revision high-water mark");
    const highWaterRows = highWater.json as Array<{ sync_revision: number }>;
    const highWaterRevision = highWaterRows[0]?.sync_revision ?? sinceRevision;
    const columns = withContent ? FULL_COLUMNS : META_COLUMNS;
    const rows = await collectRevisionPages(sinceRevision, highWaterRevision, withContent ? 100 : 1000, async (after, high, limit) => {
      const res = await this.get(`/notes?${revisionPageQuery(after, high, limit, columns)}`, "read changed notes");
      return (res.json as NoteRowJson[]).map(rowToRemoteNote);
    });
    return { rows, highWaterRevision };
  }

  async getNote(path: string): Promise<RemoteNote | undefined> {
    const res = await this.get(`/notes?path=eq.${encodeURIComponent(path)}&limit=1&select=${FULL_COLUMNS}`, `read ${path}`);
    const rows = res.json as NoteRowJson[];
    return rows[0] ? rowToRemoteNote(rows[0]) : undefined;
  }

  /** The newest stored version of the note with this content, if the history still has one. */
  async findVersionByHash(path: string, contentHash: string): Promise<{ syncRevision: number } | undefined> {
    const res = await this.get(
      `/note_versions?path=eq.${encodeURIComponent(path)}&content_hash=eq.${encodeURIComponent(contentHash)}&deleted=is.false&order=version_id.desc&limit=1&select=sync_revision`,
      `read history of ${path}`,
    );
    const rows = res.json as Array<{ sync_revision: number }>;
    return rows[0] ? { syncRevision: rows[0].sync_revision } : undefined;
  }

  async listVersions(path: string): Promise<NoteVersion[]> {
    const res = await this.get(
      `/note_versions?path=eq.${encodeURIComponent(path)}&order=version_id.desc&limit=100&select=version_id,updated_at,updated_by,deleted,content_hash`,
      `read history of ${path}`,
    );
    return (res.json as Array<{ version_id: number; updated_at: string; updated_by: string; deleted: boolean; content_hash: string }>).map(
      (row) => ({
        versionId: row.version_id,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
        deleted: row.deleted,
        contentHash: row.content_hash,
      }),
    );
  }

  async getVersionContent(versionId: number): Promise<string | undefined> {
    const res = await this.get(`/note_versions?version_id=eq.${versionId}&select=content`, "read a note version");
    const rows = res.json as Array<{ content: string }>;
    return rows[0]?.content;
  }
}

export interface NoteVersion {
  versionId: number;
  updatedAt: string;
  updatedBy: string;
  deleted: boolean;
  contentHash: string;
}

function throwOnError(res: { status: number; text: string }, context: string): void {
  if (res.status >= 400 || res.status === 0) {
    throw new Error(`postgres-sync: ${context} failed with ${res.status}: ${res.text}`);
  }
}
