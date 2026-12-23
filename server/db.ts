import Database from 'better-sqlite3';
import { config, ensureDataDirectories } from './config.ts';

export type RemuxStatus = 'none' | 'pending' | 'processing' | 'ready' | 'failed';
export type StorageMode = 'local' | 'r2';

export interface VideoRecord {
  id: string;
  filename: string;
  extension: 'mp4' | 'mkv';
  mimeType: string;
  sizeBytes: number;
  storageMode: StorageMode;
  storageKey: string;
  remuxStatus: RemuxStatus;
  remuxKey: string | null;
  remuxSizeBytes: number;
  remuxError: string | null;
  createdAt: number;
}

export interface UploadSessionRecord {
  id: string;
  videoId: string;
  filename: string;
  extension: 'mp4' | 'mkv';
  mimeType: string;
  sizeBytes: number;
  partSizeBytes: number;
  totalParts: number;
  storageMode: StorageMode;
  storageKey: string;
  providerUploadId: string | null;
  status: 'uploading' | 'completed' | 'aborted';
  createdAt: number;
  updatedAt: number;
}

export class VideoDatabase {
  private readonly db: Database.Database;

  constructor(dbPath = config.dbPath) {
    if (dbPath !== ':memory:') {
      ensureDataDirectories();
    }
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS videos (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        extension TEXT NOT NULL CHECK (extension IN ('mp4', 'mkv')),
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        storage_mode TEXT NOT NULL CHECK (storage_mode IN ('local', 'r2')),
        storage_key TEXT NOT NULL,
        remux_status TEXT NOT NULL DEFAULT 'none' CHECK (remux_status IN ('none', 'pending', 'processing', 'ready', 'failed')),
        remux_key TEXT,
        remux_size_bytes INTEGER NOT NULL DEFAULT 0,
        remux_error TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_videos_created_at ON videos (created_at DESC);

      CREATE TABLE IF NOT EXISTS uploads (
        id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        filename TEXT NOT NULL,
        extension TEXT NOT NULL CHECK (extension IN ('mp4', 'mkv')),
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        part_size_bytes INTEGER NOT NULL,
        total_parts INTEGER NOT NULL,
        storage_mode TEXT NOT NULL CHECK (storage_mode IN ('local', 'r2')),
        storage_key TEXT NOT NULL,
        provider_upload_id TEXT,
        status TEXT NOT NULL DEFAULT 'uploading' CHECK (status IN ('uploading', 'completed', 'aborted')),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_uploads_status_updated ON uploads (status, updated_at);
    `);

    this.db
      .prepare(`UPDATE videos SET remux_status = 'none' WHERE remux_status IN ('pending', 'processing')`)
      .run();
  }

  private mapVideo(row: Record<string, unknown> | undefined): VideoRecord | null {
    if (!row) return null;
    return {
      id: String(row.id),
      filename: String(row.filename),
      extension: row.extension as 'mp4' | 'mkv',
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      storageMode: row.storage_mode as StorageMode,
      storageKey: String(row.storage_key),
      remuxStatus: row.remux_status as RemuxStatus,
      remuxKey: row.remux_key ? String(row.remux_key) : null,
      remuxSizeBytes: Number(row.remux_size_bytes || 0),
      remuxError: row.remux_error ? String(row.remux_error) : null,
      createdAt: Number(row.created_at),
    };
  }

  private mapUpload(row: Record<string, unknown> | undefined): UploadSessionRecord | null {
    if (!row) return null;
    return {
      id: String(row.id),
      videoId: String(row.video_id),
      filename: String(row.filename),
      extension: row.extension as 'mp4' | 'mkv',
      mimeType: String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      partSizeBytes: Number(row.part_size_bytes),
      totalParts: Number(row.total_parts),
      storageMode: row.storage_mode as StorageMode,
      storageKey: String(row.storage_key),
      providerUploadId: row.provider_upload_id ? String(row.provider_upload_id) : null,
      status: row.status as 'uploading' | 'completed' | 'aborted',
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at),
    };
  }

  listVideos(): VideoRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM videos ORDER BY created_at DESC, rowid DESC')
      .all() as Record<string, unknown>[];
    return rows.map((row) => this.mapVideo(row)!);
  }

  getVideo(id: string): VideoRecord | null {
    const row = this.db
      .prepare('SELECT * FROM videos WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return this.mapVideo(row);
  }

  insertVideo(video: VideoRecord): void {
    this.db
      .prepare(
        `INSERT INTO videos (
          id, filename, extension, mime_type, size_bytes,
          storage_mode, storage_key, remux_status, remux_key,
          remux_size_bytes, remux_error, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        video.id,
        video.filename,
        video.extension,
        video.mimeType,
        video.sizeBytes,
        video.storageMode,
        video.storageKey,
        video.remuxStatus,
        video.remuxKey,
        video.remuxSizeBytes,
        video.remuxError,
        video.createdAt
      );
  }

  updateVideoRemux(
    id: string,
    status: RemuxStatus,
    remuxKey: string | null,
    remuxSizeBytes: number,
    remuxError: string | null
  ): void {
    this.db
      .prepare(
        `UPDATE videos
         SET remux_status = ?, remux_key = ?, remux_size_bytes = ?, remux_error = ?
         WHERE id = ?`
      )
      .run(status, remuxKey, remuxSizeBytes, remuxError, id);
  }

  getTotalUsedBytes(): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(size_bytes + remux_size_bytes), 0) AS total FROM videos')
      .get() as { total: number };
    return Number(row.total || 0);
  }

  createUpload(session: UploadSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO uploads (
          id, video_id, filename, extension, mime_type, size_bytes,
          part_size_bytes, total_parts, storage_mode, storage_key,
          provider_upload_id, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        session.id,
        session.videoId,
        session.filename,
        session.extension,
        session.mimeType,
        session.sizeBytes,
        session.partSizeBytes,
        session.totalParts,
        session.storageMode,
        session.storageKey,
        session.providerUploadId,
        session.status,
        session.createdAt,
        session.updatedAt
      );
  }

  getUpload(id: string): UploadSessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM uploads WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return this.mapUpload(row);
  }

  touchUpload(id: string, now = Date.now()): void {
    this.db
      .prepare('UPDATE uploads SET updated_at = ? WHERE id = ?')
      .run(now, id);
  }

  setUploadStatus(id: string, status: 'uploading' | 'completed' | 'aborted', now = Date.now()): void {
    this.db
      .prepare('UPDATE uploads SET status = ?, updated_at = ? WHERE id = ?')
      .run(status, now, id);
  }

  listStaleLocalUploads(olderThanMs: number): UploadSessionRecord[] {
    const cutoff = Date.now() - olderThanMs;
    const rows = this.db
      .prepare(
        `SELECT * FROM uploads WHERE storage_mode = 'local' AND status = 'uploading' AND updated_at < ?`
      )
      .all(cutoff) as Record<string, unknown>[];
    return rows.map((row) => this.mapUpload(row)!);
  }

  close(): void {
    this.db.close();
  }
}
