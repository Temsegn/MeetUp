import { useCallback, useEffect, useRef, useState } from 'react';
import { MeetingScreenRecorder } from './meeting-screen-recorder';
import { getAccessToken, refreshSession, notifySessionExpired } from '../../../services/auth/auth.service';
import { API_URL } from '../../../lib/apiUrl';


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
  warning?: string;
  error?: string;
}

type StopRecordingResult = 'saved' | 'empty' | 'upload-failed' | 'stop-failed' | 'idle';

async function uploadRecording(
  roomId: string,
  blob: Blob,
  workspaceId?: string | null,
): Promise<SaveRecordingResponse> {
  const doFetch = async () => {
    const token = getAccessToken() ?? '';
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      'Content-Type': blob.type || 'video/webm',
    };
    if (workspaceId) headers['X-Workspace-Id'] = workspaceId;

    return fetch(`${API_URL}/recordings/${encodeURIComponent(roomId)}`, {
      method: 'POST',
      headers,
      credentials: 'include',
      body: blob,
    });
  };

  const attempt = async (): Promise<Response> => {
    try {
      return await doFetch();
    } catch {
      throw new Error(
        'Failed to reach the server. Check that the backend is running and VITE_API_URL is correct.',
      );
    }
  };

  let res = await attempt();

  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) {
      try {
        res = await doFetch();
      } catch {
        throw new Error('Failed to upload recording after refreshing your session.');
      }
    } else {
      notifySessionExpired();
      throw new Error('Your session has expired. Please sign in again.');
    }
  }

  // One retry when the API was briefly unreachable (restart / bad gateway).
  // Not on 504/500: the server may already have the file — a blind re-upload
  // would duplicate the recording.
  if (res.status === 502 || res.status === 503) {
    await new Promise((r) => window.setTimeout(r, 800));
    res = await attempt();
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error((data as { error?: string }).error || `Upload failed (${res.status})`);
  }
  return data as SaveRecordingResponse;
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
      addToast?.('Recording…');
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
            ? `Recording uploaded (${Math.max(1, Math.round(saved.bytes / 1e6))} MB). It will appear in Recordings in a moment while it's processed.`
            : `Recording saved (${Math.round(saved.bytes / 1e6)} MB). Find it under Recordings.`,
        );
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
