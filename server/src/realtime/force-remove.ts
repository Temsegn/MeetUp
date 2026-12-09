import type { Server, Socket } from 'socket.io';
import { _cleanupPeer } from './handlers/media.handler';
import { removeWaitingBySocket } from './waiting-room';
import { cancelSoftDisconnect } from './soft-disconnect';
import { logger } from '../infrastructure/logging/logger';

/**
 * Server-side enforcement for moderation and account suspension.
 * The client is told why, but removal never depends on the client obeying.
 */

let ioRef: Server | null = null;

export function bindForceRemoveIo(io: Server): void {
  ioRef = io;
}

type RoomMeta = { roomId: string; participantId: string; identityKey?: string };

/** Remove a socket's peer from its meeting immediately (no reconnect grace). */
export function removeSocketFromRoom(io: Server, socket: Socket): void {
  const current = socket.data.currentRoom as RoomMeta | undefined;
  if (!current?.roomId || !current.participantId) return;
  if (current.identityKey) cancelSoftDisconnect(current.roomId, current.identityKey);
  socket.data.softDisconnect = false;
  _cleanupPeer(io, socket, current.roomId, current.participantId);
}

/** Remove from any meeting, tell the client why, and close the connection. */
export function forceDisconnectSocket(
  io: Server,
  socket: Socket,
  reason: string,
  message: string,
): void {
  try {
    removeSocketFromRoom(io, socket);
    removeWaitingBySocket(socket.id);
    socket.emit('force-disconnect', { reason, message });
  } finally {
    socket.disconnect(true);
  }
}

/** Disconnect every live socket that belongs to a user (suspension / ban). */
export function disconnectUserSockets(userId: string, reason: string, message: string): number {
  const io = ioRef;
  if (!io) return 0;
  let n = 0;
  for (const socket of io.sockets.sockets.values()) {
    const u = socket.data.user as { userId?: string } | undefined;
    if (u?.userId === userId) {
      forceDisconnectSocket(io, socket, reason, message);
      n += 1;
    }
  }
  if (n > 0) logger.info('Force-disconnected user sockets', { userId, reason, sockets: n });
  return n;
}
