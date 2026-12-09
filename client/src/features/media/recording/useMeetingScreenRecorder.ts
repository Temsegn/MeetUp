import { useCallback, useEffect, useRef, useState } from 'react';
import { MeetingScreenRecorder } from './meeting-screen-recorder';
import { uploadRecordingChunked } from '../../../lib/chunked-upload';


interface UseMeetingScreenRecorderOptions {
  roomId: string;
  workspaceId?: string | null;
  getStageEl: () => HTMLElement | null;
  getAudioStreams: () => MediaStream[];
  onCaptureReady?: () => void;
  addToast?: (message: string) => void;
}

interface SaveRecordingResponse {
  success: boolean;
  format?: 'mp4' | 'webm';
  path: string;
  relativePath: string;
  filename: string;
  bytes: number;
  recordingId?: string;
  /** 'processing' while the server converts to MP4 in the background. */
  status?: 'processing' | 'ready';
  storageWarning?: { usedBytes: number; limitBytes: number; planKey: string } | null;
  warning?: string;
  error?: string;
}

type StopRecordingResult = 'saved' | 'empty' | 'upload-failed' | 'stop-failed' | 'idle';

/** Resumable chunked upload — survives proxy size limits, timeouts and blips. */
async function uploadRecording(
  roomId: string,
  blob: Blob,
  workspaceId?: string | null,
): Promise<SaveRecordingResponse> {
  const saved = await uploadRecordingChunked({ roomId, blob, workspaceId });
  return {
    success: true,
    path: saved.path,
    relativePath: saved.path,
    filename: saved.filename,
    bytes: saved.bytes || blob.size,
    recordingId: saved.recordingId,
    status: saved.status,
    storageWarning: saved.storageWarning ?? null,
  };
}

function gb(bytes: number): string {
  return `${Math.round((bytes / 1024 ** 3) * 10) / 10} GB`;
}

/** Recording is kept even over quota — tell the host to upgrade or clean up. */
function storageWarningText(saved: SaveRecordingResponse): string | null {
  const w = saved.storageWarning;
  if (!w) return null;
  return `Recording saved, but your workspace is over its storage limit (${gb(w.usedBytes)} of ${gb(w.limitBytes)}). Upgrade your plan or delete old recordings.`;
}

function downloadBlobLocally(blob: Blob, roomId: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `samtal-recording-${roomId}-${Date.now()}.webm`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/**
 * Records the live meeting UI silently (no share picker / pause cover),
 * then auto-saves to the server when stopped.
 */
export function useMeetingScreenRecorder({
  roomId,
  workspaceId,
  getStageEl,
  getAudioStreams,
  onCaptureReady,
  addToast,
}: UseMeetingScreenRecorderOptions) {
  const [isRecording, setIsRecording] = useState(false);
  const [isBusy, setIsBusy] = useState(false);
  const [recordingStartedAt, setRecordingStartedAt] = useState<number | null>(null);
  const [lastSavedPath, setLastSavedPath] = useState<string | null>(null);
  const [unsavedRecording, setUnsavedRecording] = useState<Blob | null>(null);
  const [recordingSaveError, setRecordingSaveError] = useState<string | null>(null);
  const recorderRef = useRef<MeetingScreenRecorder | null>(null);
  const stoppingRef = useRef(false);

  useEffect(() => {
    return () => {
      void recorderRef.current?.cancel();
      recorderRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!unsavedRecording) return;
    const warnBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warnBeforeUnload);
    return () => window.removeEventListener('beforeunload', warnBeforeUnload);
  }, [unsavedRecording]);

  const startRecording = useCallback(async () => {
    if (isRecording || isBusy) return;
    const stageEl = getStageEl();
    if (!stageEl) {
      addToast?.('Meeting is not ready to record yet.');
      return;
    }

    setIsBusy(true);
    try {
      const recorder = new MeetingScreenRecorder();
      recorderRef.current = recorder;
      await recorder.start({
        stageEl,
        getAudioStreams,
        filePrefix: `meetup-${roomId}`,
        onCaptureReady,
      });
      setIsRecording(true);
      setRecordingStartedAt(Date.now());
      addToast?.('Recording started — everyone in the meeting has been notified');
    } catch (err) {
      recorderRef.current = null;
      setRecordingStartedAt(null);
      const msg = err instanceof Error ? err.message : 'Failed to start recording';
      addToast?.(msg);
    } finally {
      setIsBusy(false);
    }
  }, [isRecording, isBusy, getStageEl, getAudioStreams, roomId, addToast, onCaptureReady]);

  const stopRecording = useCallback(async (): Promise<StopRecordingResult> => {
    if (!isRecording || isBusy || stoppingRef.current) return 'idle';
    stoppingRef.current = true;
    setIsBusy(true);
    addToast?.('Saving recording…');
    try {
      const result = await recorderRef.current?.stop({ downloadLocal: false });
      recorderRef.current = null;
      setIsRecording(false);
      setRecordingStartedAt(null);

      if (!result) {
        addToast?.('Recording was empty — try again and record a bit longer.');
        return 'empty';
      }

      try {
        // The server can resolve the workspace from the meeting or uploader
        // when this browser has no active workspace selected.
        const saved = await uploadRecording(roomId, result.blob, workspaceId);
        setUnsavedRecording(null);
        setRecordingSaveError(null);
        setLastSavedPath(saved.path);
        addToast?.(
          saved.status === 'processing'
            ? `Recording uploaded (${Math.max(1, Math.round(saved.bytes / 1e6))} MB). It will appear in Recordings in a few seconds.`
            : `Recording saved (${Math.round(saved.bytes / 1e6)} MB). Find it under Recordings.`,
        );
        const over = storageWarningText(saved);
        if (over) addToast?.(over);
        return 'saved';
      } catch (uploadErr) {
        const msg =
          uploadErr instanceof Error ? uploadErr.message : 'Failed to save recording';
        setUnsavedRecording(result.blob);
        setRecordingSaveError(msg);
        addToast?.(`${msg} — retry the upload or download a copy from this screen.`);
        return 'upload-failed';
      }
    } catch (err) {
      recorderRef.current = null;
      setIsRecording(false);
      setRecordingStartedAt(null);
      const msg = err instanceof Error ? err.message : 'Failed to save recording';
      addToast?.(msg);
      return 'stop-failed';
    } finally {
      setIsBusy(false);
      stoppingRef.current = false;
    }
  }, [isRecording, isBusy, addToast, roomId, workspaceId]);

  const retryFailedUpload = useCallback(async (): Promise<boolean> => {
    if (!unsavedRecording || isBusy) return false;
    setIsBusy(true);
    try {
      const saved = await uploadRecording(roomId, unsavedRecording, workspaceId);
      setLastSavedPath(saved.path);
      setUnsavedRecording(null);
      setRecordingSaveError(null);
      addToast?.(
        saved.status === 'processing'
          ? 'Recording uploaded. It will appear in Recordings while it is processed.'
          : 'Recording saved. Find it under Recordings.',
      );
      const over = storageWarningText(saved);
      if (over) addToast?.(over);
      return true;
    } catch (uploadErr) {
      const msg = uploadErr instanceof Error ? uploadErr.message : 'Failed to save recording';
      setRecordingSaveError(msg);
      addToast?.(msg);
      return false;
    } finally {
      setIsBusy(false);
    }
  }, [unsavedRecording, isBusy, roomId, workspaceId, addToast]);

  const downloadFailedRecording = useCallback(() => {
    if (!unsavedRecording) return;
    downloadBlobLocally(unsavedRecording, roomId);
    setUnsavedRecording(null);
    setRecordingSaveError(null);
    addToast?.('Recording copy downloaded.');
  }, [unsavedRecording, roomId, addToast]);

  return {
    isRecording,
    isBusy,
    recordingStartedAt,
    lastSavedPath,
    unsavedRecording,
    recordingSaveError,
    startRecording,
    stopRecording,
    retryFailedUpload,
    downloadFailedRecording,
  };
}
