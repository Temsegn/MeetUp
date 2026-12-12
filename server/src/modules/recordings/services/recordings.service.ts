import { Types } from 'mongoose';
import { getWorkspaceEntitlements, recordingBytesUsed } from '../../billing/plan-limits';
import { promises as fsp } from 'fs';
import { AppError, ForbiddenError, ValidationError } from '../../../shared/errors/AppError';
import { logger } from '../../../infrastructure/logging/logger';
import { recordingFileRepository, RecordingFileDeps } from '../recordings.repository';
import { convertToMp4, remuxWebm, probeDurationSeconds, extractPosterFrame } from '../transcode';
import { sanitizeStorageSegment } from '../recordings.utils';
import type { SavedRecording, StorageWarning, UploadRecordingInput } from '../recordings.types';
import { Recording } from '../../../database/models/Recording.model';
import { Meeting } from '../../../database/models/Meeting.model';
import { WorkspaceMember } from '../../../database/models/WorkspaceMember.model';

export interface RecordingServiceDeps {
  files: RecordingFileDeps;
  transcode: (inputWebm: string, outputMp4: string) => Promise<void>;
  /** Fast container remux that makes the WebM seekable (optional in tests). */
  remux?: (inputWebm: string, outputWebm: string) => Promise<void>;
}

const defaultDeps: RecordingServiceDeps = {
  files: recordingFileRepository,
  transcode: convertToMp4,
  remux: remuxWebm,
};

/**
 * Over-quota check that never blocks: recordings are always kept, the caller
 * just warns the user to upgrade or delete old recordings.
 */
async function storageWarningFor(
  workspaceId: string,
  addingBytes: number,
): Promise<StorageWarning | null> {
  try {
    const ent = await getWorkspaceEntitlements(workspaceId);
    return computeStorageWarning(await recordingBytesUsed(workspaceId), addingBytes, ent);
  } catch {
    return null;
  }
}

/** Pure part of the soft limit: null while within the plan, else the numbers to show. */
export function computeStorageWarning(
  usedBytes: number,
  addingBytes: number,
  ent: { recordingStorageBytes: number; effectivePlanKey: string },
): StorageWarning | null {
  const used = Math.max(0, usedBytes) + Math.max(0, addingBytes);
  if (used <= ent.recordingStorageBytes) return null;
  return { usedBytes: used, limitBytes: ent.recordingStorageBytes, planKey: ent.effectivePlanKey };
}

/**
 * Keep the WebM when the MP4 would be more than 25% larger. Small growth is
 * accepted: MP4 plays in more places (older Safari, desktop players).
 */
export function shouldKeepWebm(webmBytes: number, mp4Bytes: number): boolean {
  return webmBytes > 0 && mp4Bytes > webmBytes * 1.25;
}

const MP4_NAME = 'meeting-composite.mp4';
const WEBM_NAME = 'meeting-composite.webm';

/** Strip the bucket prefix from a storageKey → key relative to the recordings bucket. */
function relativeKeyOf(storageKey: string): string {
  return storageKey.replace(/^recordings\//, '').replace(/^\/+/, '');
}

function dirOf(relativeKey: string): string {
  const i = relativeKey.lastIndexOf('/');
  return i === -1 ? '' : relativeKey.slice(0, i);
}

/**
 * Transcodes run one at a time: ffmpeg/libx264 is CPU-heavy and shares the box
 * with mediasoup — parallel conversions would degrade live meetings.
 */
let transcodeChain: Promise<void> = Promise.resolve();
const queued = new Set<string>();

export function createRecordingsService(deps: RecordingServiceDeps = defaultDeps) {
  /**
   * Make an uploaded WebM playable right away: remux it (seconds) so it has a
   * duration + seek index, then mark the row 'ready'. The MP4 transcode runs
   * afterwards and swaps the file in when done.
   */
  async function makePlayableNow(recordingDbId: string): Promise<void> {
    const rec = await Recording.findById(recordingDbId);
    if (!rec || rec.status !== 'processing') return;
    const webmKey = relativeKeyOf(rec.storageKey);
    const webmPath = deps.files.pathFor(webmKey);
    if (deps.remux) {
      const tmp = `${webmPath}.remux.webm`;
      try {
        await deps.remux(webmPath, tmp);
        await fsp.rename(tmp, webmPath);
      } catch (err) {
        await fsp.unlink(tmp).catch(() => {});
        logger.warn('Recording quick remux failed — serving the original WebM', {
          recordingId: rec.recordingId,
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
    rec.bytes = await deps.files.size(webmPath).catch(() => rec.bytes);
    rec.durationSeconds = await probeDurationSeconds(webmPath).catch(() => 0);
    rec.status = 'ready';
    await rec.save();
  }

  /**
   * Background step: WebM → MP4 (+faststart), then swap the row to the MP4.
   * On conversion failure the WebM is kept (already playable) — the
   * recording is never lost.
   */
  async function finalizeRecording(recordingDbId: string): Promise<void> {
    await makePlayableNow(recordingDbId);
    const rec = await Recording.findById(recordingDbId);
    if (!rec || rec.mimeType === 'video/mp4') return;

    const webmKey = relativeKeyOf(rec.storageKey);
    const mp4Key = `${dirOf(webmKey)}/${MP4_NAME}`;
    const webmPath = deps.files.pathFor(webmKey);
    const mp4Path = deps.files.pathFor(mp4Key);
    const started = Date.now();

    try {
      await deps.transcode(webmPath, mp4Path);
    } catch (err) {
      await deps.files.delete(mp4Key).catch(() => {});
      logger.error('Recording MP4 conversion failed — keeping WebM', {
        recordingId: rec.recordingId,
        err: err instanceof Error ? err.message : String(err),
      });
      rec.status = 'ready';
      rec.durationSeconds = await probeDurationSeconds(webmPath).catch(() => 0);
      rec.optimizedAt = new Date(); // don't retry forever after a restart
      await rec.save();
      return;
    }

    const bytes = await deps.files.size(mp4Path);
    const webmBytes = await deps.files.size(webmPath).catch(() => 0);
    const posterPath = deps.files.pathFor(`${dirOf(webmKey)}/poster.jpg`);

    // Fast-moving content can make the MP4 bigger than the browser's WebM.
    // A bigger file only means slower downloads, so keep the (already
    // playable) WebM in that case.
    if (shouldKeepWebm(webmBytes, bytes)) {
      await deps.files.delete(mp4Key).catch(() => {});
      void extractPosterFrame(webmPath, posterPath).catch(() => {});
      rec.status = 'ready';
      rec.optimizedAt = new Date();
      await rec.save();
      logger.info('Meeting recording kept as WebM (MP4 was larger)', {
        recordingId: rec.recordingId,
        webmBytes,
        mp4Bytes: bytes,
      });
      return;
    }

    const durationSeconds = await probeDurationSeconds(mp4Path).catch(() => 0);
    void extractPosterFrame(mp4Path, posterPath).catch(() => {});

    rec.storageKey = deps.files.storageKey(mp4Key);
    rec.filename = MP4_NAME;
    rec.mimeType = 'video/mp4';
    rec.bytes = bytes;
    rec.durationSeconds = durationSeconds;
    rec.status = 'ready';
    rec.optimizedAt = new Date();
    await rec.save();
    await deps.files.delete(webmKey);

    logger.info('Meeting recording converted to MP4', {
      recordingId: rec.recordingId,
      bytes,
      durationSeconds,
      tookMs: Date.now() - started,
    });
  }

  function enqueueFinalize(recordingDbId: string): void {
    if (queued.has(recordingDbId)) return;
    queued.add(recordingDbId);
    // The quick remux runs right away (seconds) so the recording is listed
    // and playable immediately; only the slow MP4 transcode waits its turn.
    const quick = makePlayableNow(recordingDbId).catch((err) => {
      logger.warn('Recording quick-ready step failed', {
        recordingDbId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    transcodeChain = transcodeChain
      .then(() => quick)
      .then(() => finalizeRecording(recordingDbId))
      .catch((err) => {
        logger.error('Recording finalize crashed', {
          recordingDbId,
          err: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => queued.delete(recordingDbId));
  }

  return {
    /**
     * Save an uploaded meeting recording.
     *
     * The upload is already on disk (streamed by the route). This moves it into
     * place, creates the Recording row as 'processing' and returns immediately;
     * MP4 conversion runs in the background. Previously the HTTP request waited
     * for the whole transcode, so long meetings hit the proxy timeout, the
     * upload "failed", and the browser fell back to a local .webm download.
     */
    async saveComposite(input: UploadRecordingInput): Promise<SavedRecording> {
      const uploadBytes = await deps.files.size(input.filePath).catch(() => 0);
      if (uploadBytes < 256) {
        await deps.files.removeAbsolute(input.filePath);
        throw new ValidationError('Empty or invalid recording body.');
      }

      const roomId = sanitizeStorageSegment(input.roomId || 'room');

      // Resolve the workspace before keeping any file.
      const meeting = await Meeting.findOne({ roomId }).lean();
      let workspaceId: Types.ObjectId | null = null;
      if (input.workspaceId && Types.ObjectId.isValid(input.workspaceId)) {
        workspaceId = new Types.ObjectId(input.workspaceId);
      } else if (meeting?.workspaceId) {
        workspaceId = meeting.workspaceId as Types.ObjectId;
      } else {
        const member = await WorkspaceMember.findOne({
          userId: new Types.ObjectId(input.userId),
          status: 'active',
        }).lean();
        if (member?.workspaceId) workspaceId = member.workspaceId as Types.ObjectId;
      }
      if (!workspaceId) {
        await deps.files.removeAbsolute(input.filePath);
        throw new ValidationError('Workspace is required to save a recording. Rejoin from your organization.');
      }

      // The uploader must belong to the target workspace (the header is client-supplied).
      const uploaderMember = Types.ObjectId.isValid(input.userId)
        ? await WorkspaceMember.exists({
            workspaceId,
            userId: new Types.ObjectId(input.userId),
            status: 'active',
          })
        : null;
      if (!uploaderMember) {
        await deps.files.removeAbsolute(input.filePath);
        throw new ForbiddenError('You are not a member of this workspace.');
      }

      // Plan storage quota: never drop a meeting recording — save it and
      // tell the user they are over the limit.
      const storageWarning = await storageWarningFor(String(workspaceId), uploadBytes);

      const recordingId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const relativeDir = `${roomId}/${recordingId}`;
      const webmKey = `${relativeDir}/${WEBM_NAME}`;
      await deps.files.mkdir(relativeDir);
      await deps.files.adopt(input.filePath, webmKey);
      const storageKey = deps.files.storageKey(webmKey);

      let recordingDbId: string;
      try {
        // Snapshot ALL participants who ever joined this meeting. Prefer the
        // DB meeting id, fall back to the client-supplied one (the Meeting
        // document may already be cleaned up after the meeting ended).
        const effectiveMeetingId: string | null = meeting?._id
          ? String(meeting._id)
          : (input.meetingId ?? null);

        let participants: Array<{ userId: string; name: string; avatarUrl?: string | null }> = [];
        if (effectiveMeetingId) {
          const { listMeetingParticipants } = await import(
            '../../meetings/services/meeting-participants.service'
          );
          const roster = await listMeetingParticipants(effectiveMeetingId);
          participants = roster.map((p) => ({
            userId: p.userId,
            name: p.name,
            avatarUrl: p.avatarUrl ?? null,
          }));
        }
        // Only fall back to uploader-only when we genuinely have no roster data.
        if (participants.length === 0) {
          const uploader = await import('../../auth/auth.repository').then((m) =>
            m.authRepository.findUserById(input.userId),
          );
          if (uploader) {
            participants = [
              {
                userId: String(uploader.id),
                name: uploader.name,
                avatarUrl: uploader.avatarUrl ?? null,
              },
            ];
          }
        }

        const doc = await Recording.create({
          workspaceId,
          meetingId: meeting?._id ?? undefined,
          roomId,
          recordingId,
          title: input.title || meeting?.title || `Recording ${new Date().toLocaleDateString()}`,
          source: 'client_composite',
          storageKey,
          filename: WEBM_NAME,
          mimeType: 'video/webm',
          bytes: uploadBytes,
          durationSeconds: 0,
          sharedBy: new Types.ObjectId(input.userId),
          participants,
          status: 'processing',
        });
        recordingDbId = String(doc._id);
      } catch (dbErr) {
        logger.error('Failed to persist recording metadata', { err: String(dbErr) });
        await deps.files.delete(webmKey).catch(() => {});
        throw new AppError(
          'Recording upload received but could not be saved. Please try again.',
          'RECORDING_META_FAILED',
          500,
        );
      }

      logger.info('Meeting recording uploaded — converting in background', {
        roomId,
        recordingId,
        bytes: uploadBytes,
        userId: input.userId,
      });
      enqueueFinalize(recordingDbId);

      return {
        roomId,
        recordingId,
        filename: WEBM_NAME,
        bytes: uploadBytes,
        storageKey,
        status: 'processing',
        storageWarning,
      };
    },

    /**
     * Re-queue conversions interrupted by a server restart: uploads still
     * 'processing', and recent WebMs that were made playable but whose MP4
     * step never finished (they are already 'ready', so check optimizedAt).
     */
    async resumeProcessing(): Promise<number> {
      const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
      const pending = await Recording.find({
        $or: [
          { status: 'processing' },
          {
            status: 'ready',
            mimeType: 'video/webm',
            optimizedAt: null,
            createdAt: { $gte: since },
          },
        ],
      })
        .select('_id')
        .lean();
      for (const r of pending) enqueueFinalize(String(r._id));
      return pending.length;
    },

    /**
     * Re-encode an existing recording with the current settings and keep the
     * result only if it is clearly smaller (at least 10%). Used by the
     * one-time `recompress-recordings` script for recordings made before the
     * size improvements. Never deletes the original before the new file is
     * in place.
     */
    async recompressRecording(
      recordingDbId: string,
      opts: { dryRun?: boolean } = {},
    ): Promise<{ status: 'smaller' | 'kept' | 'skipped' | 'failed'; before: number; after: number }> {
      const rec = await Recording.findById(recordingDbId);
      if (!rec || rec.status !== 'ready') return { status: 'skipped', before: 0, after: 0 };
      const key = relativeKeyOf(rec.storageKey);
      const srcPath = deps.files.pathFor(key);
      const before = await deps.files.size(srcPath).catch(() => 0);
      if (!before) return { status: 'skipped', before: 0, after: 0 };

      const tmpKey = `${dirOf(key)}/meeting-composite.recompress.mp4`;
      const tmpPath = deps.files.pathFor(tmpKey);
      try {
        await deps.transcode(srcPath, tmpPath);
      } catch (err) {
        await deps.files.delete(tmpKey).catch(() => {});
        logger.warn('Recompress failed — original kept', {
          recordingId: rec.recordingId,
          err: err instanceof Error ? err.message : String(err),
        });
        return { status: 'failed', before, after: 0 };
      }
      const after = await deps.files.size(tmpPath).catch(() => 0);
      if (!after || after > before * 0.9 || opts.dryRun) {
        await deps.files.delete(tmpKey).catch(() => {});
        if (!opts.dryRun) {
          rec.optimizedAt = new Date();
          await rec.save();
        }
        return { status: after && after <= before * 0.9 ? 'smaller' : 'kept', before, after };
      }

      const mp4Key = `${dirOf(key)}/${MP4_NAME}`;
      await fsp.rename(tmpPath, deps.files.pathFor(mp4Key));
      const oldKey = key;
      rec.storageKey = deps.files.storageKey(mp4Key);
      rec.filename = MP4_NAME;
      rec.mimeType = 'video/mp4';
      rec.bytes = after;
      rec.durationSeconds = await probeDurationSeconds(deps.files.pathFor(mp4Key)).catch(
        () => rec.durationSeconds,
      );
      rec.optimizedAt = new Date();
      await rec.save();
      if (oldKey !== mp4Key) await deps.files.delete(oldKey).catch(() => {});
      return { status: 'smaller', before, after };
    },
  };
}

export const recordingsService = createRecordingsService();
