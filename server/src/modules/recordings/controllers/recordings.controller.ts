import { Response } from 'express';
import { AuthRequest } from '../../auth/auth.types';
import { createRecordingsService, RecordingServiceDeps } from '../services/recordings.service';
import type { RoomIdParams } from '../recordings.validation';

/** X-Recording-Title is URI-encoded by the client (headers are ASCII-only). */
function decodeTitle(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const t = decodeURIComponent(raw).replace(/[\u0000-\u001f]/g, '').trim();
    return t ? t.slice(0, 120) : null;
  } catch {
    return null;
  }
}

export function createRecordingsController(deps?: RecordingServiceDeps) {
  const service = createRecordingsService(deps);

  return {
    /** POST /recordings/:roomId */
    async upload(req: AuthRequest, res: Response): Promise<void> {
      const { roomId } = res.locals.params as RoomIdParams;
      const workspaceHeader = req.header('x-workspace-id') || req.header('X-Workspace-Id');
      // Bug 3: accept optional meetingId from query param so participants can
      // be resolved even when the Meeting document is gone by upload time.
      const meetingIdHeader = req.header('x-meeting-id') || req.header('X-Meeting-Id');
      const meetingIdQuery = String(req.query.meetingId ?? '').trim() || null;
      const saved = await service.saveComposite({
        roomId,
        userId: req.user!.id,
        filePath: res.locals.uploadPath as string,
        workspaceId: workspaceHeader || req.workspaceId || null,
        meetingId: meetingIdHeader || meetingIdQuery || null,
        title: decodeTitle(req.header('x-recording-title')),
      });

      // 202: stored; MP4 conversion continues in the background.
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
        storageWarning: saved.storageWarning ?? null,
      });
    },
  };
}
