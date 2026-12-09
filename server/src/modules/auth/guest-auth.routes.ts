import { Router } from 'express';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { Meeting } from '../../database/models/Meeting.model';
import { getMeetingJoinBlock } from '../meetings/meeting-joinability';
import { promoteDueMeetings } from '../meetings/services/meetings-workspace.service';
import { assertCanAccessMeeting } from '../meetings/services/meeting-join-authz.service';
import { verifyMeetingJoinToken } from '../meetings/services/meeting-join-token';
import { GUEST_TOKEN_TTL_SECONDS, signGuestToken } from './security/guest-token';
import { isAppError } from '../../shared/errors/AppError';
import { authRateLimiter } from './middleware/auth-rate-limit.middleware';
import { csrfProtection } from './security/csrf';

const GuestSchema = z.object({
  name: z.string().trim().min(1).max(80),
  roomId: z.string().trim().min(1).max(128),
  /** Personal token from the invitation email link (`?invite=`). */
  inviteToken: z.string().trim().min(10).max(1024).optional(),
});

/**
 * Guest meeting access — no account. The guest must present the personal
 * invite token from their invitation email; the invited email is taken from
 * that token (never from user input). Issues a short-lived JWT scoped to
 * joining one room.
 */
export function createGuestAuthRouter(): Router {
  const router = Router();
  router.use(csrfProtection);

  router.post('/guest', authRateLimiter, async (req, res) => {
    const parsed = GuestSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: 'Name, invitation email, and roomId are required',
        code: 'VALIDATION_ERROR',
      });
    }
    const { name, roomId, inviteToken } = parsed.data;
    if (!inviteToken) {
      return res.status(403).json({
        error: 'Guests need their personal invitation link. Open the link from your invitation email.',
        code: 'INVITE_TOKEN_REQUIRED',
      });
    }
    const invite = verifyMeetingJoinToken(inviteToken);
    if (!invite) {
      return res.status(403).json({
        error: 'This invitation link is invalid or has expired. Ask the host to send a new invitation.',
        code: 'INVITE_TOKEN_INVALID',
      });
    }
    const email = invite.email;

    await promoteDueMeetings();
    const meeting = await Meeting.findOne({ roomId });
    if (!meeting || String(meeting._id) !== invite.meetingId) {
      return res.status(403).json({
        error: 'This invitation link is not for this meeting.',
        code: 'INVITE_TOKEN_INVALID',
      });
    }
    const block = getMeetingJoinBlock(meeting);
    if (block?.shouldMarkEnded && meeting.status !== 'ended') {
      meeting.status = 'ended';
      meeting.endedAt = new Date();
      await meeting.save();
    }
    if (block) {
      return res.status(403).json({ error: block.message, code: block.code });
    }

    try {
      await assertCanAccessMeeting({
        meeting,
        joinerUserId: `guest_pending`,
        isGuest: true,
        guestEmail: email,
      });
    } catch (err) {
      if (isAppError(err)) {
        return res.status(err.statusCode).json({ error: err.message, code: err.code });
      }
      throw err;
    }

    const guestId = `guest_${randomUUID()}`;
    const expiresIn = GUEST_TOKEN_TTL_SECONDS;
    const accessToken = signGuestToken({ userId: guestId, name, email, roomId });

    return res.json({
      user: {
        id: guestId,
        name,
        email,
        avatarColor: '#64748B',
        avatarUrl: null,
        jobTitle: '',
        department: '',
        settings: {},
        authProvider: 'guest',
        emailVerified: false,
        createdAt: new Date().toISOString(),
        isGuest: true,
      },
      tokens: { accessToken, expiresIn },
    });
  });

  return router;
}
