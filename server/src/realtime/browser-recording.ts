import type { Server as SocketIOServer } from 'socket.io';

/**
 * Browser-side meeting recordings (the host's tab records the meeting UI).
 * The recorder itself never touches the server, so the host's client reports
 * start/stop here and the server relays it to everyone in the room. Kept
 * in-memory like the rest of the live room state.
 */
export interface BrowserRecordingState {
  socketId: string;
  startedBy: string;
  startedByName: string;
  startedAt: string;
}

const active = new Map<string, BrowserRecordingState>();

export function getActiveBrowserRecording(roomId: string): BrowserRecordingState | undefined {
  return active.get(roomId);
}

/**
 * Start (state) or stop (null) the room's browser recording on behalf of
 * `socketId`. Returns true when the state actually changed, so the caller
 * should broadcast. Only the tab that started a recording can stop it — a
 * second tab of the same host account joining (and reporting "not
 * recording") must not clear it for everyone.
 */
export function setBrowserRecording(
  roomId: string,
  socketId: string,
  state: Omit<BrowserRecordingState, 'socketId'> | null,
): boolean {
  const current = active.get(roomId);
  if (state) {
    if (current) return false;
    active.set(roomId, { ...state, socketId });
    return true;
  }
  if (!current || current.socketId !== socketId) return false;
  active.delete(roomId);
  return true;
}

/** Called when a peer leaves: if it was the one recording, tell the room it stopped. */
export function clearBrowserRecordingForSocket(
  io: SocketIOServer,
  roomId: string,
  socketId: string,
): void {
  const current = active.get(roomId);
  if (!current || current.socketId !== socketId) return;
  active.delete(roomId);
  io.to(roomId).emit('recording-stopped', { roomId });
}
