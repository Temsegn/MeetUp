import { Types } from 'mongoose';
import { MeetingSession } from '../../database/models/MeetingSession.model';
import { ParticipantMinuteLog } from '../../database/models/ParticipantMinuteLog.model';
import { Subscription } from '../../database/models/Subscription.model';
import { Meeting } from '../../database/models/Meeting.model';
import { WorkspaceMember } from '../../database/models/WorkspaceMember.model';
import { logger } from '../../infrastructure/logging/logger';
import { ForbiddenError } from '../../shared/errors/AppError';
import { getMeetingJoinBlock } from './meeting-joinability';
import { promoteDueMeetings } from './services/meetings-workspace.service';
import { markParticipantJoined } from './services/meeting-participants.service';
import { sendMeetingStartReminderForRoom } from './meeting-reminder.job';

/**
 * Called when a participant joins a mediasoup room.
 * Records join time on the socket, marks meeting as live only when join is allowed.
 * Returns the sessionId for this room session so leave-room can store it.
 */
export async function onParticipantJoin(opts: {
  roomId: string;
  userId: string;
  workspaceId?: string | null;
  /** Stable per-person key (account id, or email for guests). */
  identityKey?: string | null;
  /** People in the media room right now, after this join (rejoins already replaced). */
  liveCount?: number;
}): Promise<{ sessionId: string | null }> {
  await promoteDueMeetings(opts.workspaceId ?? undefined);
  const meeting = await Meeting.findOne({ roomId: opts.roomId });
  if (meeting) {
    const block = getMeetingJoinBlock(meeting);
    if (block?.shouldMarkEnded && meeting.status !== 'ended') {
      meeting.status = 'ended';
      meeting.endedAt = new Date();
      await meeting.save();
    }
    if (block) {
      throw new ForbiddenError(block.message);
    }
  }

  try {
    if (meeting) {
      const becameLive = meeting.status !== 'live';
      if (becameLive) {
        meeting.status = 'live';
        meeting.startedAt = meeting.startedAt ?? new Date();
      }
      // Host always counts as at least 1; ensure legacy docs are patched
      if (!meeting.participantCount || meeting.participantCount < 1) meeting.participantCount = 1;
      if (!meeting.peakParticipants || meeting.peakParticipants < 1) meeting.peakParticipants = 1;
      // Live/peak come from who is actually in the room — counting joins
      // inflated them on every rejoin, refresh or reconnect.
      if (opts.liveCount && opts.liveCount > 0) {
        meeting.participantCount = opts.liveCount;
        meeting.peakParticipants = Math.max(meeting.peakParticipants ?? 1, opts.liveCount);
      }
      if (opts.identityKey) {
        const keys = new Set(meeting.attendeeKeys ?? []);
        keys.add(opts.identityKey);
        meeting.attendeeKeys = [...keys];
        meeting.attendeeCount = keys.size;
      }
      await meeting.save();
      if (becameLive) {
        void sendMeetingStartReminderForRoom(opts.roomId).catch((err) => {
          logger.warn('sendMeetingStartReminderForRoom failed', {
            roomId: opts.roomId,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      }
    }

    if (!opts.workspaceId) {
      return { sessionId: null };
    }

    let session = await MeetingSession.findOne({ roomId: opts.roomId, endedAt: null });
    if (!session) {
      session = await MeetingSession.create({
        workspaceId: new Types.ObjectId(opts.workspaceId),
        meetingId: meeting?._id ?? null,
        roomId: opts.roomId,
        startedAt: new Date(),
        participantCount: 0,
        peakParticipants: 0,
      });
    }
    session.participantCount =
      opts.liveCount && opts.liveCount > 0 ? opts.liveCount : session.participantCount + 1;
    if (session.participantCount > session.peakParticipants) {
      session.peakParticipants = session.participantCount;
    }
    await session.save();

    if (meeting) {
      await markParticipantJoined({
        meetingId: String(meeting._id),
        workspaceId: opts.workspaceId,
        userId: opts.userId,
      });
    }

    return { sessionId: String(session._id) };
  } catch (err) {
    logger.error('onParticipantJoin metering error', { err: String(err) });
    return { sessionId: null };
  }
}

/**
 * Called when a participant leaves a mediasoup room.
 * Writes a ParticipantMinuteLog entry and increments the subscription counter.
 */
export async function onParticipantLeave(opts: {
  roomId: string;
  userId: string;
  workspaceId?: string | null;
  joinedAt: Date;
  sessionId?: string | null;
  isLastPeer: boolean;
  /** People still in the media room after this leave. */
  remainingCount?: number;
}): Promise<void> {
  try {
    const leftAt = new Date();
    const durationSeconds = Math.max(0, Math.floor((leftAt.getTime() - opts.joinedAt.getTime()) / 1000));
    const participantMinutes = Math.ceil(durationSeconds / 60);

    if (typeof opts.remainingCount === 'number') {
      await Meeting.updateOne(
        { roomId: opts.roomId },
        { $set: { participantCount: Math.max(1, opts.remainingCount) } },
      ).catch(() => {});
    }

    if (!opts.workspaceId) return;

    const workspaceOid = new Types.ObjectId(opts.workspaceId);

    const meeting = await Meeting.findOne({ roomId: opts.roomId });

    await ParticipantMinuteLog.create({
      workspaceId: workspaceOid,
      meetingId: meeting?._id ?? null,
      sessionId: opts.sessionId ? new Types.ObjectId(opts.sessionId) : null,
      roomId: opts.roomId,
      userId: new Types.ObjectId(opts.userId),
      joinedAt: opts.joinedAt,
      leftAt,
      durationSeconds,
      participantMinutes,
    });

    if (participantMinutes > 0) {
      await Subscription.updateOne(
        { workspaceId: workspaceOid },
        { $inc: { participantMinutesUsed: participantMinutes } },
      );
    }

    if (opts.sessionId) {
      const session = await MeetingSession.findById(opts.sessionId);
      if (session) {
        session.participantCount =
          typeof opts.remainingCount === 'number'
            ? opts.remainingCount
            : Math.max(0, session.participantCount - 1);
        // Closing the metering session when empty does not end the Meeting itself.
        if (opts.isLastPeer) {
          session.endedAt = leftAt;
        }
        await session.save();
      }
    }

    logger.info('Participant minute logged', {
      roomId: opts.roomId,
      userId: opts.userId,
      participantMinutes,
      workspaceId: opts.workspaceId,
    });
  } catch (err) {
    logger.error('onParticipantLeave metering error', { err: String(err) });
  }
}

/**
 * Host/admin ends the live meeting for everyone.
 */
export async function endLiveMeeting(opts: {
  roomId: string;
  userId: string;
  /** When true, only the meeting creator may end (not workspace admins). */
  hostOnly?: boolean;
}): Promise<{ ended: boolean }> {
  const meeting = await Meeting.findOne({ roomId: opts.roomId });
  if (!meeting) return { ended: false };
  if (String(meeting.createdBy) !== opts.userId) {
    if (opts.hostOnly) return { ended: false };
    const member = await WorkspaceMember.findOne({
      workspaceId: meeting.workspaceId,
      userId: new Types.ObjectId(opts.userId),
      status: 'active',
      role: 'admin',
    }).lean();
    if (!member) return { ended: false };
  }
  meeting.status = 'ended';
  meeting.endedAt = new Date();
  await meeting.save();
  await MeetingSession.updateMany(
    { roomId: opts.roomId, endedAt: null },
    { $set: { endedAt: new Date() } },
  );
  return { ended: true };
}

/**
 * Resolve the workspaceId for a socket user by looking up their membership.
 */
export async function resolveWorkspaceId(userId: string): Promise<string | null> {
  const member = await WorkspaceMember.findOne({
    userId: new Types.ObjectId(userId),
    status: 'active',
  }).lean();
  return member ? String(member.workspaceId) : null;
}
