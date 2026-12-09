import { Router, type Response } from 'express';
import { createWriteStream, promises as fs } from 'fs';
import { randomUUID } from 'crypto';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { authenticate } from '../auth/middleware/authenticate.middleware';
import type { AuthRequest } from '../auth/auth.types';
import { storage } from '../../infrastructure/storage/local.storage';
import { AppError, NotFoundError, ForbiddenError, ValidationError } from '../../shared/errors/AppError';
import { logger } from '../../infrastructure/logging/logger';
import { recordingsService } from './services/recordings.service';
import { assertPlanLimit } from '../billing/plan-limits';

/**
 * Chunked, resumable recording uploads.
 *
 * A meeting recording is hundreds of MB. Sent as ONE request it fails on any
 * proxy body-size limit (nginx defaults to 1 MB), on proxy/read timeouts over
 * slow links, or on a single network blip — and the browser then fell back to
 * downloading the file locally instead of it appearing in the portal.
 *
 * Here the client sends small chunks (default 8 MB, shrunk automatically on
 * 413). Each chunk carries its byte offset, so a retried chunk is idempotent.
 *
 *   POST /recordings/uploads                 → { uploadId, chunkSize }
 *   PUT  /recordings/uploads/:id/chunk?offset=N   (raw bytes) → { received }
 *   POST /recordings/uploads/:id/complete    → same as the single-shot upload
 */

export const MAX_RECORDING_BYTES = 3 * 1024 ** 3;
const MAX_CHUNK_BYTES = 32 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 8 * 1024 * 1024;
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const INCOMING = '_incoming';

type SessionMeta = {
  userId: string;
  roomId: string;
  workspaceId: string | null;
  meetingId: string | null;
  title: string | null;
  createdAt: number;
};

const ID_RE = /^[a-f0-9-]{36}$/;

function paths(uploadId: string) {
  if (!ID_RE.test(uploadId)) throw new NotFoundError('Upload');
  return {
    part: storage.pathFor('recordings', `${INCOMING}/${uploadId}.part`),
    meta: storage.pathFor('recordings', `${INCOMING}/${uploadId}.json`),
  };
}

async function loadSession(req: AuthRequest, uploadId: string) {
  const p = paths(uploadId);
  let meta: SessionMeta;
  try {
    meta = JSON.parse(await fs.readFile(p.meta, 'utf8')) as SessionMeta;
  } catch {
    throw new NotFoundError('Upload');
  }
  if (meta.userId !== req.user!.id) throw new ForbiddenError();
  return { part: p.part, metaPath: p.meta, meta };
}

async function fileSize(file: string): Promise<number> {
  return fs.stat(file).then((s) => s.size).catch(() => 0);
}

function cleanTitle(raw: unknown): string | null {
  const t = String(raw ?? '').replace(/[\u0000-\u001f]/g, '').trim();
  return t ? t.slice(0, 120) : null;
}

export function createUploadSessionRouter(): Router {
  const router = Router();

  router.post('/uploads', authenticate, async (req: AuthRequest, res: Response) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const roomId = String(body.roomId ?? '').trim();
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(roomId)) throw new ValidationError('Invalid roomId.');
    const declared = Number(body.size ?? 0);
    if (declared > MAX_RECORDING_BYTES) {
      throw new AppError('Recording is too large to upload.', 'RECORDING_TOO_LARGE', 413);
    }

    // Fail fast on the plan storage quota before any bytes are sent.
    const headerWs = req.header('x-workspace-id')?.trim() || '';
    if (headerWs && Number.isFinite(declared) && declared > 0) {
      await assertPlanLimit(headerWs, 'recordingStorage', { adding: declared });
    }

    const uploadId = randomUUID();
    const p = paths(uploadId);
    await storage.mkdir('recordings', INCOMING);
    const meta: SessionMeta = {
      userId: req.user!.id,
      roomId,
      workspaceId: req.header('x-workspace-id')?.trim() || null,
      meetingId: String(body.meetingId ?? '').trim() || null,
      title: cleanTitle(body.title),
      createdAt: Date.now(),
    };
    await fs.writeFile(p.meta, JSON.stringify(meta));
    await fs.writeFile(p.part, '');
    res.status(201).json({ uploadId, chunkSize: DEFAULT_CHUNK_BYTES, maxChunkSize: MAX_CHUNK_BYTES });
  });

  router.put('/uploads/:uploadId/chunk', authenticate, async (req: AuthRequest, res: Response) => {
    const { part } = await loadSession(req, String(req.params.uploadId));
    const offset = Number(req.query.offset);
    if (!Number.isInteger(offset) || offset < 0) throw new ValidationError('Invalid offset.');

    const current = await fileSize(part);
    if (offset > current) {
      // A previous chunk never arrived — tell the client where to resume.
      res.status(409).json({ error: 'Offset ahead of received data.', received: current });
      return;
    }
    // Retried chunk (response was lost): drop what follows `offset` and rewrite.
    if (offset < current) await fs.truncate(part, offset);

    let received = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        if (received > MAX_CHUNK_BYTES || offset + received > MAX_RECORDING_BYTES) {
          cb(new AppError('Chunk too large.', 'CHUNK_TOO_LARGE', 413));
        } else cb(null, chunk);
      },
    });
    try {
      await pipeline(req, limiter, createWriteStream(part, { flags: 'a' }));
    } catch (err) {
      // Keep only the bytes that belong to completed chunks.
      await fs.truncate(part, offset).catch(() => {});
      if (err instanceof AppError) throw err;
      throw new AppError('Chunk upload was interrupted.', 'UPLOAD_ABORTED', 400);
    }
    res.json({ received: offset + received });
  });

  router.post('/uploads/:uploadId/complete', authenticate, async (req: AuthRequest, res: Response) => {
    const uploadId = String(req.params.uploadId);
    const { part, metaPath, meta: m } = await loadSession(req, uploadId);
    const expected = Number((req.body as { size?: unknown })?.size);
    const actual = await fileSize(part);
    if (Number.isFinite(expected) && expected > 0 && expected !== actual) {
      res.status(409).json({ error: 'Upload is incomplete.', received: actual });
      return;
    }
    const saved = await recordingsService.saveComposite({
      roomId: m.roomId,
      userId: m.userId,
      filePath: part,
      workspaceId: m.workspaceId,
      meetingId: m.meetingId,
      title: m.title,
    });
    await fs.unlink(metaPath).catch(() => {});
    res.status(202).json({
      success: true,
      status: saved.status,
      format: 'mp4',
      roomId: saved.roomId,
      recordingId: saved.recordingId,
      filename: saved.filename,
      bytes: saved.bytes,
      storageKey: saved.storageKey,
      path: saved.storageKey,
      relativePath: saved.storageKey,
    });
  });

  return router;
}

/** Remove upload sessions abandoned for more than a day. */
export async function cleanupStaleUploads(): Promise<number> {
  let removed = 0;
  try {
    const dir = storage.pathFor('recordings', INCOMING);
    const now = Date.now();
    for (const name of await fs.readdir(dir)) {
      const file = `${dir}/${name}`;
      const st = await fs.stat(file).catch(() => null);
      if (st && now - st.mtimeMs > SESSION_TTL_MS) {
        await fs.unlink(file).catch(() => {});
        removed += 1;
      }
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.warn('Upload cleanup failed', { err: err instanceof Error ? err.message : String(err) });
    }
  }
  return removed;
}
