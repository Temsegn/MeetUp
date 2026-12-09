import { createHmac, timingSafeEqual } from 'crypto';
import { Types } from 'mongoose';
import { env } from '../../../config/env';

/**
 * Personal guest join tokens.
 *
 * Every invitation email carries `/join/<roomId>?invite=<token>`. The token is
 * `base64url(meetingId|email|expSeconds).base64url(HMAC)` — it proves the
 * guest received the invite for that address, so a guest can no longer join
 * (or reuse someone's lobby admission) just by typing an invited email.
 *
 * Stateless, domain-separated from access tokens and RSVP tokens.
 */

const DAY_S = 24 * 60 * 60;
/** Valid for a week after the scheduled end (or 30 days when unscheduled). */
const GRACE_AFTER_END_S = 7 * DAY_S;
const UNSCHEDULED_TTL_S = 30 * DAY_S;

function key(): Buffer {
  return createHmac('sha256', env.JWT_SECRET).update('samtal:meeting-join:v1').digest();
}

function sign(payload: string): string {
  return createHmac('sha256', key()).update(payload).digest('base64url');
}

export function joinTokenExpiry(meeting: {
  scheduledAt?: Date | null;
  startedAt?: Date | null;
  duration?: number | null;
}, now = Date.now()): number {
  const start = meeting.scheduledAt ?? meeting.startedAt ?? null;
  if (!start) return Math.floor(now / 1000) + UNSCHEDULED_TTL_S;
  const endMs = new Date(start).getTime() + Math.max(1, Number(meeting.duration) || 30) * 60_000;
  return Math.max(Math.floor(endMs / 1000) + GRACE_AFTER_END_S, Math.floor(now / 1000) + DAY_S);
}

export function createMeetingJoinToken(meetingId: string, email: string, expSeconds: number): string {
  const payload = Buffer.from(
    `${meetingId}|${email.trim().toLowerCase()}|${Math.floor(expSeconds)}`,
  ).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

export function verifyMeetingJoinToken(
  token: string,
  now = Date.now(),
): { meetingId: string; email: string; exp: number } | null {
  const [payload, sig, extra] = String(token || '').split('.');
  if (!payload || !sig || extra !== undefined) return null;
  const expected = Buffer.from(sign(payload));
  const given = Buffer.from(sig);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  const parts = Buffer.from(payload, 'base64url').toString('utf8').split('|');
  if (parts.length !== 3) return null;
  const [meetingId, email, expStr] = parts as [string, string, string];
  const exp = Number(expStr);
  if (!Types.ObjectId.isValid(meetingId) || !email.includes('@') || !Number.isFinite(exp)) return null;
  if (exp * 1000 < now) return null;
  return { meetingId, email, exp };
}

/** Convenience: token for one invitee of a meeting document. */
export function joinTokenForMeeting(
  meeting: { _id: unknown; scheduledAt?: Date | null; startedAt?: Date | null; duration?: number | null },
  email: string,
): string {
  return createMeetingJoinToken(String(meeting._id), email, joinTokenExpiry(meeting));
}
