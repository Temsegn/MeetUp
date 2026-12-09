import { Router, type NextFunction, type Request, type Response } from 'express';
import { createReadStream, createWriteStream, promises as fsp } from 'fs';
import { randomUUID } from 'crypto';
import path from 'path';
import { env } from '../../config/env';
import { Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { Types } from 'mongoose';
import { requireWorkspace } from '../workspace/workspace.middleware';
import { authenticate } from '../auth/middleware/authenticate.middleware';
import { AuthRequest } from '../auth/auth.types';
import { Recording } from '../../database/models/Recording.model';
import { User } from '../../database/models/User.model';
import { storage } from '../../infrastructure/storage/local.storage';
import { NotFoundError, ForbiddenError, AppError } from '../../shared/errors/AppError';
import { hasMinRole } from '../workspace/workspace.types';
import { createRecordingsController } from './controllers/recordings.controller';
import { RoomIdParamsSchema, validateParams } from './recordings.validation';
import { authRepository } from '../auth/auth.repository';
import { listMeetingParticipants } from '../meetings/services/meeting-participants.service';
import { resolveDurationSeconds } from './recordings.duration';
import { createMediaToken, verifyMediaToken } from './media-token';
import { createUploadSessionRouter } from './upload-sessions';
import { logger } from '../../infrastructure/logging/logger';
import { Meeting } from '../../database/models/Meeting.model';
import { buildMeetingVisibilityFilter } from '../meetings/services/meeting-join-authz.service';

type UserLite = { id: string; name: string; avatarUrl?: string | null; avatarColor?: string | null };

/** One query for every user referenced by a page of recordings (avoids N+1). */
async function loadUsers(ids: Iterable<string>): Promise<Map<string, UserLite>> {
  const valid = [...new Set(ids)].filter((id) => Types.ObjectId.isValid(id));
  if (valid.length === 0) return new Map();
  const rows = await User.find({ _id: { $in: valid } }).select('name avatarUrl avatarColor').lean();
  return new Map(
    rows.map((u) => [
      String(u._id),
      { id: String(u._id), name: u.name, avatarUrl: u.avatarUrl ?? null, avatarColor: u.avatarColor ?? null },
    ]),
  );
}

function findUser(id: string, users?: Map<string, UserLite>) {
  if (users) return Promise.resolve(users.get(id) ?? null);
  return authRepository.findUserById(id);
}

async function enrichParticipants(
  participants:
    | Array<{ userId?: string; name?: string; avatarUrl?: string | null }>
    | undefined,
  users?: Map<string, UserLite>,
) {
  const list = participants ?? [];
  if (list.length === 0) return [];
  // Bug 3 fix: only call findUserById for entries that actually have a userId.
  // Guest/anonymous participants have no userId — we must preserve their stored
  // name directly instead of letting the lookup return null and losing them.
  const found = await Promise.all(
    list.map((p) =>
      p.userId ? findUser(p.userId, users) : Promise.resolve(null),
    ),
  );
  return list.map((p, i) => {
    const u = found[i];
    return {
      userId: p.userId,
      // Prefer the DB user record; fall back to the stored name from the
      // recording document; final fallback is a generic label.
      name: u?.name ?? p.name ?? 'Participant',
      avatarUrl: u?.avatarUrl ?? p.avatarUrl ?? null,
      avatarColor: u?.avatarColor ?? null,
    };
  });
}

/** Prefer stored participants; fall back to meeting roster / uploader. */
async function resolveRecordingParticipants(r: {
  participants?: Array<{ userId?: string; name?: string; avatarUrl?: string | null }>;
  meetingId?: Types.ObjectId | null;
  sharedBy?: Types.ObjectId | null;
}, users?: Map<string, UserLite>) {
  // Bug 3 fix: enrichParticipants now preserves guest entries (no userId),
  // so the only time we need to fall back is when the stored array is truly
  // empty (recording was saved before the participant snapshot was added).
  let participants = await enrichParticipants(r.participants, users);

  // Only query the live roster when we have nothing stored at all.
  if (participants.length === 0 && r.meetingId) {
    const roster = await listMeetingParticipants(String(r.meetingId));
    participants = roster.map((p) => ({
      userId: p.userId,
      name: p.name,
      avatarUrl: p.avatarUrl ?? null,
      avatarColor: p.avatarColor ?? null,
    }));
  }
  if (participants.length === 0 && r.sharedBy) {
    const u = await authRepository.findUserById(String(r.sharedBy));
    if (u) {
      participants = [
        {
          userId: String(u.id),
          name: u.name,
          avatarUrl: u.avatarUrl ?? null,
          avatarColor: u.avatarColor ?? null,
        },
      ];
    }
  }
  return participants;
}

async function resolveSharedBy(sharedBy?: Types.ObjectId | null, users?: Map<string, UserLite>) {
  if (!sharedBy) return null;
  const u = await findUser(String(sharedBy), users);
  if (!u) {
    return {
      userId: String(sharedBy),
      name: 'Unknown',
      avatarUrl: null as string | null,
      avatarColor: null as string | null,
    };
  }
  return {
    userId: String(u.id),
    name: u.name,
    avatarUrl: u.avatarUrl ?? null,
    avatarColor: u.avatarColor ?? null,
  };
}

const router = Router();
const legacyController = createRecordingsController();

// Chunked/resumable uploads — must be registered before POST '/:roomId'.
router.use(createUploadSessionRouter());

// ── List recordings (workspace-scoped) ──────────────────────────────────────
// ── Visibility ───────────────────────────────────────────────────────────────
// Recordings follow meeting visibility: staff see all; other members only see
// recordings of meetings they can see, ones they uploaded, or ones they are in.
async function recordingVisibilityFilter(req: AuthRequest): Promise<Record<string, unknown>> {
  const workspaceId = req.workspaceId!;
  const userId = req.user!.id;
  const meetingFilter = await buildMeetingVisibilityFilter({
    workspaceId,
    userId,
    email: req.user!.email,
    role: req.workspaceRole,
  });
  const base = { workspaceId: new Types.ObjectId(workspaceId) };
  // Staff / owner filter is exactly { workspaceId } — no extra restriction.
  if (!('$or' in meetingFilter)) return base;
  const meetings = await Meeting.find(meetingFilter).select('_id roomId').lean();
  return {
    ...base,
    $or: [
      { meetingId: { $in: meetings.map((m) => m._id) } },
      { roomId: { $in: meetings.map((m) => m.roomId) } },
      { sharedBy: new Types.ObjectId(userId) },
      { 'participants.userId': userId },
    ],
  };
}

async function findVisibleRecording(req: AuthRequest, select?: string) {
  const id = String(req.params['id'] ?? '');
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Recording');
  const filter = { _id: new Types.ObjectId(id), ...(await recordingVisibilityFilter(req)) };
  const q = Recording.findOne(filter);
  if (select) q.select(select);
  const rec = await q.lean();
  if (!rec) throw new NotFoundError('Recording');
  return rec;
}

router.get('/', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const q = req.query as Record<string, string>;
  const page = parseInt(q.page ?? '1');
  const limit = Math.min(parseInt(q.limit ?? '20'), 100);
  const skip = (page - 1) * limit;

  const filter: Record<string, unknown> = await recordingVisibilityFilter(req);
  if (q.meetingId) {
    if (!Types.ObjectId.isValid(q.meetingId)) throw new NotFoundError('Meeting');
    filter.meetingId = new Types.ObjectId(q.meetingId);
  }

  const [rows, total] = await Promise.all([
    Recording.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    Recording.countDocuments(filter),
  ]);

  const users = await loadUsers(
    rows.flatMap((r) => [
      ...(r.participants ?? []).map((p) => String(p.userId ?? '')),
      String(r.sharedBy ?? ''),
    ]),
  );

  const recordings = await Promise.all(
    rows.map(async (r) => ({
      id: String(r._id),
      recordingId: r.recordingId,
      roomId: r.roomId,
      title: r.title,
      description: r.description,
      durationSeconds: await resolveDurationSeconds(r),
      bytes: r.bytes,
      views: r.views,
      status: r.status,
      createdAt: r.createdAt.toISOString(),
      participants: await resolveRecordingParticipants(r, users),
      sharedBy: await resolveSharedBy(r.sharedBy, users),
    })),
  );

  res.json({
    recordings,
    total,
    page,
    limit,
  });
});

function pctChange(current: number, previous: number): number {
  if (previous <= 0) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 100);
}

// ── Recording stats (workspace-scoped) ───────────────────────────────────────
router.get('/stats', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const visible = await recordingVisibilityFilter(req);
  const now = new Date();
  const currentFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const previousFrom = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

  const [allAgg, currentAgg, previousAgg] = await Promise.all([
    Recording.aggregate([
      { $match: { ...visible, status: { $ne: 'failed' } } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          durationSeconds: { $sum: '$durationSeconds' },
          storageBytes: { $sum: '$bytes' },
          views: { $sum: '$views' },
        },
      },
    ]),
    Recording.aggregate([
      { $match: { ...visible, status: { $ne: 'failed' }, createdAt: { $gte: currentFrom } } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          durationSeconds: { $sum: '$durationSeconds' },
          storageBytes: { $sum: '$bytes' },
          views: { $sum: '$views' },
        },
      },
    ]),
    Recording.aggregate([
      {
        $match: {
          ...visible,
          status: { $ne: 'failed' },
          createdAt: { $gte: previousFrom, $lt: currentFrom },
        },
      },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          durationSeconds: { $sum: '$durationSeconds' },
          storageBytes: { $sum: '$bytes' },
          views: { $sum: '$views' },
        },
      },
    ]),
  ]);

  const all = allAgg[0] ?? { total: 0, durationSeconds: 0, storageBytes: 0, views: 0 };
  const cur = currentAgg[0] ?? { total: 0, durationSeconds: 0, storageBytes: 0, views: 0 };
  const prev = previousAgg[0] ?? { total: 0, durationSeconds: 0, storageBytes: 0, views: 0 };

  res.json({
    total: all.total as number,
    totalDurationSeconds: all.durationSeconds as number,
    storageBytes: all.storageBytes as number,
    filesShared: all.views as number,
    trends: {
      total: pctChange(cur.total as number, prev.total as number),
      duration: pctChange(cur.durationSeconds as number, prev.durationSeconds as number),
      storage: pctChange(cur.storageBytes as number, prev.storageBytes as number),
      filesShared: pctChange(cur.views as number, prev.views as number),
    },
  });
});

// ── Get single recording ─────────────────────────────────────────────────────
router.get('/:id', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const rec = await findVisibleRecording(req);
  res.json({
    id: String(rec._id),
    recordingId: rec.recordingId,
    roomId: rec.roomId,
    title: rec.title,
    description: rec.description,
    storageKey: rec.storageKey,
    durationSeconds: await resolveDurationSeconds(rec),
    bytes: rec.bytes,
    views: rec.views,
    participants: await resolveRecordingParticipants(rec),
    sharedBy: await resolveSharedBy(rec.sharedBy),
    status: rec.status,
    createdAt: rec.createdAt.toISOString(),
  });
});

// ── Stream / download recording ──────────────────────────────────────────────
//
// <video src> / <img src> can't send an Authorization header. They carry a
// short-lived media token (`?mt=`) scoped to ONE recording instead of the
// user's access token (which used to end up in logs and browser history).
// Bearer-header requests (download, probes) still go through requireWorkspace.

/** GET /:id/media-token — signed, read-only URL credential for this recording. */
router.get('/:id/media-token', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const rec = await findVisibleRecording(req, 'workspaceId');
  res.setHeader('Cache-Control', 'no-store');
  res.json(
    createMediaToken({
      recordingId: String(rec._id),
      workspaceId: String(rec.workspaceId),
      userId: req.user!.id,
    }),
  );
});

/** Accept `?mt=` media tokens; otherwise fall back to normal workspace auth. */
function mediaAuth(
  req: AuthRequest,
  res: import('express').Response,
  next: import('express').NextFunction,
): void {
  const mt = String(req.query.mt ?? '').trim();
  if (!mt) {
    void requireWorkspace('member')(req, res, next);
    return;
  }
  const grant = verifyMediaToken(mt, String(req.params['id'] ?? ''));
  if (!grant) {
    res.status(401).json({ error: 'This playback link expired. Reload the page.', code: 'MEDIA_TOKEN_INVALID' });
    return;
  }
  req.workspaceId = grant.workspaceId;
  next();
}

router.get('/:id/stream', mediaAuth, async (req: AuthRequest, res) => {
  // Media-token requests were authorised when the token was minted (with the
  // visibility check). Bearer requests are checked against visibility now.
  const rec = req.query.mt
    ? await Recording.findById(String(req.params['id'] ?? '')).lean()
    : await findVisibleRecording(req);
  if (!rec) throw new NotFoundError('Recording');
  if (String(rec.workspaceId) !== req.workspaceId) throw new ForbiddenError();

  // ── Resolve the absolute file path from storageKey ───────────────────────
  // storageKey formats we may see in the wild:
  //   "recordings/<roomId>/<recordingId>/meeting-composite.mp4"  ← normal (toStorageKey)
  //   "<roomId>/<recordingId>/meeting-composite.mp4"             ← missing prefix
  //   "/absolute/path/to/file.mp4"                               ← legacy absolute
  //
  // Strategy: strip any leading "recordings/" prefix, then pass the result to
  // pathFor which resolves relative to the recordings bucket root.
  // If pathFor throws (path traversal guard), fall back to treating the
  // storageKey as an already-resolved absolute path.
  let absPath: string;
  try {
    const relKey = rec.storageKey
      .replace(/^recordings\//, '')   // strip "recordings/" prefix
      .replace(/^\/+/, '');           // strip any leading slashes
    absPath = storage.pathFor('recordings', relKey);
  } catch {
    // pathFor threw — storageKey might be an absolute path from legacy code.
    // Only allow it if it's actually an absolute path that exists.
    if (!rec.storageKey.startsWith('/')) {
      throw new NotFoundError('Recording file');
    }
    absPath = rec.storageKey;
  }

  const asDownload =
    String(req.query.download ?? '') === '1' || String(req.query.download ?? '') === 'true';

  // Backfill duration from the file when missing (legacy rows).
  if (!rec.durationSeconds || rec.durationSeconds <= 0) {
    void resolveDurationSeconds(rec);
  }

  const { stat: fsStat } = await import('fs').then((fs) => ({ stat: fs.promises.stat }));
  let fileStat: import('fs').Stats;
  try {
    fileStat = await fsStat(absPath);
  } catch {
    // Log for server-side diagnosis — client only sees 404
    logger.warn('Recording file not found on disk', {
      recordingId: String(rec._id),
      storageKey: rec.storageKey,
      resolvedPath: absPath,
    });
    throw new NotFoundError('Recording file');
  }
  const fileSize = fileStat.size;
  const lastModified = fileStat.mtime.toUTCString();
  const etag = `"${fileStat.mtimeMs.toString(16)}-${fileSize.toString(16)}"`;

  // ── HTTP caching headers ──────────────────────────────────────────────────
  res.setHeader('Cache-Control', asDownload ? 'no-store' : 'public, max-age=3600');
  res.setHeader('ETag', etag);
  res.setHeader('Last-Modified', lastModified);
  res.setHeader('Vary', 'Range');
  if (rec.durationSeconds && rec.durationSeconds > 0) {
    res.setHeader('X-Content-Duration', String(rec.durationSeconds));
  }

  // ── 304 Not Modified ─────────────────────────────────────────────────────
  if (!asDownload) {
    const ifNoneMatch = req.headers['if-none-match'];
    const ifModifiedSince = req.headers['if-modified-since'];
    const etagMatch = ifNoneMatch && (ifNoneMatch === etag || ifNoneMatch === '*');
    const freshSince = ifModifiedSince && new Date(ifModifiedSince) >= fileStat.mtime;
    if (etagMatch || freshSince) {
      res.status(304).end();
      return;
    }
  }

  // Only increment views on first load (no Range header = full load or first chunk).
  if (!req.headers.range || asDownload) {
    await Recording.findByIdAndUpdate(rec._id, { $inc: { views: 1 } });
  }

  const range = req.headers.range;
  // Download name = meeting title + the file's real extension (a recording is
  // WebM until its MP4 conversion finishes).
  const ext = /webm/i.test(rec.mimeType || rec.filename || '') ? 'webm' : 'mp4';
  const safeName = `${(rec.title || 'recording').trim() || 'recording'}.${ext}`.replace(
    /[^\w.\- ()]+/g,
    '_',
  );
  res.setHeader('Content-Type', rec.mimeType || 'video/mp4');
  res.setHeader('Accept-Ranges', 'bytes');
  if (asDownload) {
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}"`);
  }

  // Fast path: nginx serves the file itself (sendfile, native Range, no
  // temp-file spooling through the proxy chain). Auth already happened here.
  if (sendViaAccel(res, absPath)) return;

  if (range && !asDownload) {
    const parts = range.replace(/bytes=/, '').split('-');
    const start = parseInt(parts[0], 10);
    if (!Number.isFinite(start) || start >= fileSize) {
      res.setHeader('Content-Range', `bytes */${fileSize}`);
      res.status(416).end();
      return;
    }
    // Open-ended ranges ("bytes=N-") stream to the end. Capping them at 2 MB
    // forced the browser into hundreds of round-trips through two proxies
    // during playback, which is what made recordings slow to play.
    const end = parts[1] ? Math.min(parseInt(parts[1], 10), fileSize - 1) : fileSize - 1;
    const chunkSize = end - start + 1;
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', chunkSize);
    res.status(206);
    createReadStream(absPath, { start, end }).pipe(res);
  } else {
    res.setHeader('Content-Length', fileSize);
    createReadStream(absPath).pipe(res);
  }
});

/**
 * Hand a file under the recordings bucket to nginx (X-Accel-Redirect).
 * Returns false (caller streams it) when not configured or outside the bucket.
 */
function sendViaAccel(res: import('express').Response, absPath: string): boolean {
  const prefix = env.RECORDINGS_ACCEL_PREFIX?.trim();
  if (!prefix) return false;
  const rel = path.relative(storage.dir('recordings'), absPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const encoded = rel.split(path.sep).map(encodeURIComponent).join('/');
  res.removeHeader('Content-Length');
  res.removeHeader('ETag');
  res.setHeader('X-Accel-Redirect', `${prefix.replace(/\/+$/, '')}/${encoded}`);
  res.status(200).end();
  return true;
}

// ── Poster / thumbnail image ─────────────────────────────────────────────────
// GET /:id/poster  — serves a pre-generated JPEG thumbnail (first frame).
// The poster is stored alongside the MP4 as poster.jpg in the same directory.
// If the file doesn't exist yet (legacy recording or extraction still pending)
// we return 204 No Content so the player gracefully falls back to a black frame.
router.get('/:id/poster', mediaAuth, async (req: AuthRequest, res) => {
  // Media-token requests were authorised when the token was minted (with the
  // visibility check). Bearer requests are checked against visibility now.
  const rec = req.query.mt
    ? await Recording.findById(String(req.params['id'] ?? '')).lean()
    : await findVisibleRecording(req);
  if (!rec) throw new NotFoundError('Recording');
  if (String(rec.workspaceId) !== req.workspaceId) throw new ForbiddenError();

  // Derive poster path: same directory as the MP4, file named poster.jpg
  const relKey = rec.storageKey.replace(/^recordings\//, '');
  const dirKey = relKey.substring(0, relKey.lastIndexOf('/'));
  const posterRelKey = `${dirKey}/poster.jpg`;

  let posterPath: string;
  try {
    posterPath = storage.pathFor('recordings', posterRelKey);
  } catch {
    res.status(204).end();
    return;
  }

  const { stat: fsStat, readFile } = await import('fs').then((fs) => ({
    stat: fs.promises.stat,
    readFile: fs.promises.readFile,
  }));

  let posterStat: import('fs').Stats;
  try {
    posterStat = await fsStat(posterPath);
  } catch {
    // Poster not yet generated — try on-demand extraction
    const { extractPosterFrame } = await import('./transcode');
    const mp4Path = storage.pathFor('recordings', relKey);
    const ok = await extractPosterFrame(mp4Path, posterPath);
    if (!ok) {
      res.status(204).end();
      return;
    }
    posterStat = await fsStat(posterPath);
  }

  const etag = `"poster-${posterStat.mtimeMs.toString(16)}"`;
  const ifNoneMatch = req.headers['if-none-match'];
  if (ifNoneMatch === etag) {
    res.status(304).end();
    return;
  }

  const data = await readFile(posterPath);
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Content-Length', data.length);
  res.setHeader('Cache-Control', 'public, max-age=86400'); // poster is immutable
  res.setHeader('ETag', etag);
  res.end(data);
});

// ── Update recording (rename) ────────────────────────────────────────────────
router.patch('/:id', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const rec = await findVisibleRecording(req);

  const isOwner = rec.sharedBy && String(rec.sharedBy) === req.user!.id;
  const isAdminPlus = hasMinRole(req.workspaceRole!, 'admin');
  if (rec.sharedBy && !isOwner && !isAdminPlus) {
    throw new ForbiddenError('Only the uploader or an admin can rename this recording.');
  }

  const title = String((req.body as { title?: string }).title ?? '').trim();
  if (!title) {
    res.status(400).json({ error: 'Title is required' });
    return;
  }
  if (title.length > 200) {
    res.status(400).json({ error: 'Title must be 200 characters or fewer' });
    return;
  }

  const updated = await Recording.findByIdAndUpdate(
    rec._id,
    { title },
    { new: true },
  ).lean();
  if (!updated) throw new NotFoundError('Recording');

  res.json({
    id: String(updated._id),
    recordingId: updated.recordingId,
    roomId: updated.roomId,
    title: updated.title,
    description: updated.description,
    durationSeconds: updated.durationSeconds,
    bytes: updated.bytes,
    views: updated.views,
    status: updated.status,
    createdAt: updated.createdAt.toISOString(),
    participants: await resolveRecordingParticipants(updated),
  });
});

// ── Delete recording ─────────────────────────────────────────────────────────
router.delete('/:id', requireWorkspace('member'), async (req: AuthRequest, res) => {
  const rec = await findVisibleRecording(req);

  // Any active workspace member may delete; prefer uploader / admin when available
  const isOwner = rec.sharedBy && String(rec.sharedBy) === req.user!.id;
  const isAdminPlus = hasMinRole(req.workspaceRole!, 'admin');
  if (rec.sharedBy && !isOwner && !isAdminPlus) {
    throw new ForbiddenError('Only the uploader or an admin can delete this recording.');
  }

  const relKey = rec.storageKey.replace(/^recordings\//, '');
  await storage.delete('recordings', relKey).catch(() => {});
  await Recording.findByIdAndDelete(rec._id);
  res.json({ success: true });
});

// ── Upload endpoint (WebM → MP4 in the background) ─────────────────────────
/** ~2.5 h of meeting video at the recorder's 2.5 Mbps target. */
const MAX_RECORDING_BYTES = 3 * 1024 ** 3;

function tooLarge(): AppError {
  return new AppError('Recording is too large to upload.', 'RECORDING_TOO_LARGE', 413);
}

/**
 * Stream the request body straight to disk instead of buffering it in memory
 * (express.raw held up to 500 MB per upload in RAM). Sets res.locals.uploadPath.
 */
async function streamUploadToDisk(req: Request, res: Response, next: NextFunction) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_RECORDING_BYTES) return next(tooLarge());

  let tmpPath: string | null = null;
  try {
    await storage.mkdir('recordings', '_incoming');
    tmpPath = storage.pathFor('recordings', `_incoming/${Date.now()}-${randomUUID()}.webm`);
    let received = 0;
    const limiter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        received += chunk.length;
        if (received > MAX_RECORDING_BYTES) cb(tooLarge());
        else cb(null, chunk);
      },
    });
    await pipeline(req, limiter, createWriteStream(tmpPath));
    res.locals.uploadPath = tmpPath;
    next();
  } catch (err) {
    if (tmpPath) await fsp.unlink(tmpPath).catch(() => {});
    next(
      err instanceof AppError
        ? err
        : new AppError('Recording upload was interrupted. Please try again.', 'UPLOAD_ABORTED', 400),
    );
  }
}

router.post(
  '/:roomId',
  authenticate,
  validateParams(RoomIdParamsSchema),
  streamUploadToDisk,
  (req, res) => legacyController.upload(req, res),
);

export { router as recordingsRouter };
