export interface SavedRecording {
  roomId: string;
  recordingId: string;
  filename: string;
  bytes: number;
  storageKey: string;
  /** 'processing' until the background MP4 conversion finishes. */
  status: 'processing' | 'ready';
  /** Set when the workspace is now over its plan's recording storage. */
  storageWarning?: StorageWarning | null;
}

export interface StorageWarning {
  usedBytes: number;
  limitBytes: number;
  planKey: string;
}

export interface UploadRecordingInput {
  roomId: string;
  userId: string;
  /** Absolute path of the uploaded WebM (streamed to disk by the route). */
  filePath: string;
  workspaceId?: string | null;
  /** Title for manual uploads (meeting recordings use the meeting title). */
  title?: string | null;
  /** Optional: pass the meeting ID from the client so participants can be
   *  resolved even when the Meeting document has already been deleted. */
  meetingId?: string | null;
}
