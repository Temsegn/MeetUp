import type { Server as SocketIOServer, Socket } from 'socket.io';
import { z } from 'zod';
import { Meeting } from '../../database/models/Meeting.model';
import { WorkspaceMember } from '../../database/models/WorkspaceMember.model';
import { participantManager } from '../../media/managers/participant-manager';
import { logger } from '../../infrastructure/logging/logger';
import { Types } from 'mongoose';
import { markKicked } from '../../modules/meetings/services/meeting-admission.service';
import { mediaEngine } from '../../media/media-engine';
import { removeSocketFromRoom } from '../force-remove';
import { setBrowserRecording } from '../browser-recording';

/**
 * Per-room chat blocks set by the host ("disable chat"), keyed by userId so a
 * reconnect (new participantId) cannot shed the block. Enforced server-side
 * in chat.handler — the client flag is only for UI.
 */
const chatBlocks = new Map<string, Set<string>>();

export function isChatBlocked(roomId: string, userId: string): boolean {
  return chatBlocks.get(roomId)?.has(userId) ?? false;
}

function setChatBlocked(roomId: string, userId: string, blocked: boolean): void {
  const set = chatBlocks.get(roomId) ?? new Set<string>();
  if (blocked) set.add(userId);
  else set.delete(userId);
  if (set.size === 0) chatBlocks.delete(roomId);
  else chatBlocks.set(roomId, set);
}

export function clearRoomChatBlocks(roomId: string): void {
  chatBlocks.delete(roomId);
}

const ModerateSchema = z.object({
  roomId: z.string().min(1),
  targetParticipantId: z.string().min(1),
  action: z.enum([
    'mute',
    'unmute',
    'camera-off',
    'camera-on',
    'disable-chat',
    'enable-chat',
    'kick',
  ]),
});

export async function canModerateRoom(userId: string, roomId: string): Promise<boolean> {
  const meeting = await Meeting.findOne({ roomId }).lean();
  if (!meeting) return false;
  if (String(meeting.createdBy) === userId) return true;
  // Guests (guest_*) are never workspace admins.
  if (!Types.ObjectId.isValid(userId) || !meeting.workspaceId) return false;
  const member = await WorkspaceMember.findOne({
    workspaceId: meeting.workspaceId,
    userId: new Types.ObjectId(userId),
    status: 'active',
    role: 'admin',
  }).lean();
  return Boolean(member);
}

const RecordingStateSchema = z.object({
  roomId: z.string().min(1),
  recording: z.boolean(),
});

const MOD_WINDOW_MS = 60_000;
const MOD_MAX_PER_WINDOW = 40;
const modRate = new Map<string, { count: number; start: number }>();

function moderationRateLimited(socketId: string): boolean {
  const now = Date.now();
  const st = modRate.get(socketId);
  if (!st || now - st.start > MOD_WINDOW_MS) {
    modRate.set(socketId, { count: 1, start: now });
    return false;
  }
  st.count += 1;
  return st.count > MOD_MAX_PER_WINDOW;
}

export function registerModerationHandlers(io: SocketIOServer, socket: Socket): void {
  const user = socket.data.user as { userId: string; name: string };
  socket.on('disconnect', () => modRate.delete(socket.id));

  socket.on('host-moderate', async (payload: unknown, callback?: (res: unknown) => void) => {
    if (moderationRateLimited(socket.id)) {
      callback?.({ error: 'Too many moderation actions — slow down.', code: 'RATE_LIMITED' });
      return;
    }
    const parsed = ModerateSchema.safeParse(payload);
    if (!parsed.success) {
      callback?.({ error: 'Invalid moderation request' });
      return;
    }

    const { roomId, targetParticipantId, action } = parsed.data;
    const current = socket.data.currentRoom as { roomId: string; participantId: string } | undefined;
    if (!current || current.roomId !== roomId) {
      callback?.({ error: 'Not in this room' });
      return;
    }

    try {
      const allowed = await canModerateRoom(user.userId, roomId);
      if (!allowed) {
        callback?.({ error: 'Only the host or an admin can moderate participants.' });
        return;
      }

      const target = participantManager.getPeer(roomId, targetParticipantId);
      if (!target?.socketId) {
        callback?.({ error: 'Participant not found' });
        return;
      }

      if (action === 'kick') {
        const meeting = await Meeting.findOne({ roomId }).select('_id').lean();
        if (meeting) {
          const targetSock = io.sockets.sockets.get(target.socketId);
          const targetUser = targetSock?.data?.user as
            | { email?: string; guestEmail?: string; isGuest?: boolean }
            | undefined;
          const email = targetUser?.guestEmail || targetUser?.email || null;
          await markKicked({
            meetingId: String(meeting._id),
            roomId,
            userId: target.userId,
            isGuest: target.userId.startsWith('guest_') || Boolean(targetUser?.isGuest),
            email,
            revokedBy: user.userId,
          });
        }
      }

      io.to(target.socketId).emit('moderation-command', {
        action,
        by: user.name,
        targetParticipantId,
      });

      // ── Server-side enforcement (a modified client cannot ignore these) ──
      if (action === 'kick') {
        const targetSock = io.sockets.sockets.get(target.socketId);
        if (targetSock) {
          removeSocketFromRoom(io, targetSock);
        } else {
          mediaEngine.removePeer(roomId, targetParticipantId);
          io.to(roomId).emit('peer-left', { participantId: targetParticipantId });
        }
      } else if (action === 'mute' || action === 'camera-off') {
        const source = action === 'mute' ? 'microphone' : 'camera';
        for (const producer of target.producers.values()) {
          const appData = producer.appData as { source?: string };
          if (appData?.source !== source || producer.paused) continue;
          await mediaEngine.pauseProducer(roomId, targetParticipantId, producer.id);
          io.to(roomId).emit('producer-paused', {
            participantId: targetParticipantId,
            producerId: producer.id,
            source,
            kind: producer.kind,
          });
        }
      } else if (action === 'disable-chat') {
        setChatBlocked(roomId, target.userId, true);
      } else if (action === 'enable-chat') {
        setChatBlocked(roomId, target.userId, false);
      }

      logger.info('Host moderation', { roomId, action, targetParticipantId, by: user.userId });
      callback?.({ success: true });
    } catch (err) {
      logger.error('host-moderate error', { err: String(err) });
      callback?.({ error: 'Moderation failed' });
    }
  });

  /**
   * The host's browser recorder reports start/stop so every participant is
   * told the meeting is being recorded (and late joiners see it via
   * get-recording-status).
   */
  socket.on('meeting-recording-state', async (payload: unknown, callback?: (res: unknown) => void) => {
    if (moderationRateLimited(socket.id)) {
      callback?.({ error: 'Too many requests — slow down.', code: 'RATE_LIMITED' });
      return;
    }
    const parsed = RecordingStateSchema.safeParse(payload);
    if (!parsed.success) {
      callback?.({ error: 'Invalid recording state' });
      return;
    }
    const { roomId, recording } = parsed.data;
    const current = socket.data.currentRoom as { roomId: string } | undefined;
    if (!current || current.roomId !== roomId) {
      callback?.({ error: 'Not in this room' });
      return;
    }
    try {
      if (!(await canModerateRoom(user.userId, roomId))) {
        callback?.({ error: 'Only the host can record this meeting.' });
        return;
      }
      if (recording) {
        const startedAt = new Date().toISOString();
        const changed = setBrowserRecording(roomId, {
          socketId: socket.id,
          startedBy: user.userId,
          startedByName: user.name,
          startedAt,
        });
        if (changed) {
          socket.to(roomId).emit('recording-started', {
            roomId,
            startedBy: user.userId,
            startedByName: user.name,
            startedAt,
          });
        }
      } else if (setBrowserRecording(roomId, null)) {
        socket.to(roomId).emit('recording-stopped', { roomId });
      }
      callback?.({ success: true });
    } catch (err) {
      logger.error('meeting-recording-state error', { err: String(err) });
      callback?.({ error: 'Could not update recording state' });
    }
  });
}
