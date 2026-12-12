import { containsRegex } from '../../../shared/utils/search-regex';
import { mediaEngine } from '../../../media/media-engine';
import { assertPlanFeature, assertPlanLimit, planHasFeature } from '../../billing/plan-limits';
import { Types } from 'mongoose';
import { Meeting, IMeeting } from '../../../database/models/Meeting.model';
import {
  MeetingAdmission,
  buildAdmissionIdentityKey,
} from '../../../database/models/MeetingAdmission.model';
import { User } from '../../../database/models/User.model';
import { ParticipantMinuteLog } from '../../../database/models/ParticipantMinuteLog.model';
import { NotFoundError, ForbiddenError, ValidationError, AppError } from '../../../shared/errors/AppError';
import type { WorkspaceRole } from '../../workspace/workspace.types';
import { hasMinRole } from '../../workspace/workspace.types';
import { workspaceRepository } from '../../workspace/workspace.repository';
import { logger } from '../../../infrastructure/logging/logger';
import {
  countMeetingParticipantsBulk,
  ensureHostParticipant,
  listMeetingParticipants,
  markParticipantJoined,
  notifyMeetingParticipants,
  registerMeetingParticipants,
  registerSelfForMeeting,
  removeMeetingParticipant,
} from './meeting-participants.service';
import { assertCanAccessMeeting, buildMeetingVisibilityFilter, listTeammateUserIds } from './meeting-join-authz.service';
import { sendMeetingStartReminderForRoom } from '../meeting-reminder.job';
import {
  getMeetingJoinBlock,
  isMeetingJoinable,
  scheduleWindowEndsAt,
} from '../meeting-joinability';
import {
  calendarLinksForMeeting,
  collectMeetingInviteEmails,
  queueAndSendMeetingInvites,
  retryFailedMeetingInvites,
  summarizeDeliveries,
  buildMeetingIcsForDownload,
  type InvitationSummary,
} from './meeting-invite-delivery.service';
import {
  ensureCalendarUid,
  isValidIanaTimezone,
  meetingEndAt,
} from '../calendar/meeting-ics';

export type MeetingStatusFilter = 'scheduled' | 'upcoming' | 'live' | 'ended' | 'cancelled' | 'all';
export { isMeetingJoinable };

export interface ListMeetingsOptions {
  workspaceId: string;
  /** Viewer — lists are scoped to host / teammates / invited (members). */
  userId: string;
  email?: string | null;
  role?: WorkspaceRole | null;
  page?: number;
  limit?: number;
  status?: MeetingStatusFilter;
  q?: string;
  /** Single calendar day (YYYY-MM-DD) — legacy; prefer from/to. */
  date?: string;
  /** Inclusive range start (ISO or YYYY-MM-DD). */
  from?: string;
  /** Inclusive range end (ISO or YYYY-MM-DD). */
  to?: string;
}

function periodBounds(days = 30) {
  const now = new Date();
  const currentFrom = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const previousFrom = new Date(now.getTime() - days * 2 * 24 * 60 * 60 * 1000);
  return { now, currentFrom, previousFrom, previousTo: currentFrom };
}

function startOfLocalDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(0, 0, 0, 0);
  return x;
}

function endOfLocalDay(d: Date): Date {
  const x = new Date(d);
  x.setHours(23, 59, 59, 999);
  return x;
}

function isBareDate(raw?: string | null): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(raw ?? '').trim());
}

/** Parse YYYY-MM-DD or ISO into a Date; returns null if invalid. */
function parseDateInput(raw?: string | null): Date | null {
  if (!raw || !String(raw).trim()) return null;
  const d = new Date(String(raw).trim());
  return Number.isNaN(d.getTime()) ? null : d;
}

function dateBounds(range: { from?: Date; to?: Date }): Record<string, Date> | null {
  const bounds: Record<string, Date> = {};
  if (range.from) bounds.$gte = range.from;
  if (range.to) bounds.$lte = range.to;
  return Object.keys(bounds).length ? bounds : null;
}

/** AND a clause onto a filter that may already use $or (visibility). */
function andClause(filter: Record<string, unknown>, clause: Record<string, unknown>) {
  const and: unknown[] = [];
  if (filter.$or) {
    and.push({ $or: filter.$or });
    delete filter.$or;
  }
  if (Array.isArray(filter.$and)) and.push(...filter.$and);
  and.push(clause);
  filter.$and = and;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function resolveListDateRange(opts: {
  date?: string;
  from?: string;
  to?: string;
}): { from?: Date; to?: Date } {
  if (opts.date) {
    const day = parseDateInput(opts.date);
    if (!day) return {};
    return { from: startOfLocalDay(day), to: endOfLocalDay(day) };
  }
  const fromRaw = parseDateInput(opts.from);
  const toRaw = parseDateInput(opts.to);
  // An exact timestamp (the browser's own local midnight, as ISO) is used as-is:
  // rounding it to the *server's* day shifted "Today" by the viewer's UTC offset.
  // A bare YYYY-MM-DD keeps the old whole-day behaviour.
  return {
    from: fromRaw ? (isBareDate(opts.from) ? startOfLocalDay(fromRaw) : fromRaw) : undefined,
    to: toRaw ? (isBareDate(opts.to) ? endOfLocalDay(toRaw) : toRaw) : undefined,
  };
}

function pctChange(current: number, previous: number): number {
  if (previous <= 0) return current > 0 ? 100 : 0;
  return Math.round(((current - previous) / previous) * 100);
}

export interface CreateMeetingOptions {
  workspaceId: string;
  userId: string;
  userName: string;
  roomId: string;
  type?: 'instant' | 'scheduled';
  title?: string;
  agenda?: string[];
  scheduledAt?: Date;
  duration?: number;
  timezone?: string;
  location?: string;
  description?: string;
  settings?: {
    waitingRoom?: boolean;
    autoRecord?: boolean;
    joinBeforeHost?: boolean;
    muteOnEntry?: boolean;
  };
  /** Workspace member userIds to invite/register at create time */
  participantIds?: string[];
  /** External guest invite emails */
  guestEmails?: string[];
}

type MeetingDoc = IMeeting & { _id: Types.ObjectId; createdAt: Date };

/** Flip due scheduled meetings to live, or mark them ended if the time window passed. */
export async function promoteDueMeetings(workspaceId?: string): Promise<void> {
  try {
    const now = new Date();
    const filter: Record<string, unknown> = {
      status: 'scheduled',
      scheduledAt: { $lte: now },
    };
    if (workspaceId && Types.ObjectId.isValid(workspaceId)) {
      filter.workspaceId = new Types.ObjectId(workspaceId);
    }

    const due = await Meeting.find(filter);
    if (due.length === 0) return;

    for (const m of due) {
      const windowEnd = scheduleWindowEndsAt(m);
      if (windowEnd && windowEnd.getTime() <= now.getTime()) {
        m.status = 'ended';
        m.endedAt = now;
        await m.save();
        continue;
      }

      m.status = 'live';
      // Count duration from the scheduled start when possible.
      m.startedAt = m.startedAt ?? m.scheduledAt ?? now;
      await m.save();

      void sendMeetingStartReminderForRoom(m.roomId).catch((err) => {
        logger.warn('sendMeetingStartReminderForRoom failed', {
          roomId: m.roomId,
          err: err instanceof Error ? err.message : String(err),
        });
      });

      if (!m.workspaceId) continue;
      await notifyMeetingParticipants({
        meetingId: String(m._id),
        workspaceId: String(m.workspaceId),
        title: 'Meeting is live',
        body: `${m.title || 'Your meeting'} has started. Join now.`,
        href: `/app/meeting/${m.roomId}`,
      });
    }
  } catch (err) {
    logger.warn('promoteDueMeetings failed', {
      err: err instanceof Error ? err.message : String(err),
      workspaceId,
    });
  }
}

/**
 * Once anyone has joined, the table shows who actually attended; before that,
 * how many are invited. Invitees never inflate a finished meeting's count.
 */
function countsWithRoster(
  m: { participantCount?: number; participants?: number; attendeeCount?: number },
  registeredCount: number,
): { participantCount: number; participants: number } {
  const attended = Math.max(0, Number(m.attendeeCount ?? 0) || 0);
  if (attended > 0) {
    return { participantCount: Math.max(1, m.participantCount ?? 1), participants: attended };
  }
  return {
    participantCount: Math.max(m.participantCount ?? 1, registeredCount),
    participants: Math.max(m.participants ?? 1, registeredCount),
  };
}

function toJson(m: MeetingDoc | null) {
  if (!m) return null;
  const peak = Math.max(1, Number(m.peakParticipants ?? m.participantCount ?? 1) || 1);
  const count = Math.max(1, Number(m.participantCount ?? 1) || 1);
  const attendeeCount = Math.max(0, Number(m.attendeeCount ?? 0) || 0);
  const links = calendarLinksForMeeting(m);
  const start = m.scheduledAt ?? m.startedAt ?? null;
  const endsAt =
    start && m.duration != null ? meetingEndAt(start, m.duration).toISOString() : null;
  return {
    id: String(m._id),
    roomId: m.roomId,
    workspaceId: m.workspaceId ? String(m.workspaceId) : null,
    createdBy: String(m.createdBy),
    createdByName: m.createdByName,
    createdByAvatarUrl: null as string | null,
    createdByAvatarColor: null as string | null,
    type: m.type,
    status: m.status,
    title: m.title,
    agenda: m.agenda,
    scheduledAt: m.scheduledAt?.toISOString(),
    endsAt,
    startedAt: m.startedAt?.toISOString(),
    endedAt: m.endedAt?.toISOString(),
    duration: m.duration,
    timezone: m.timezone || 'UTC',
    location: m.location || '',
    description: m.description || '',
    calendarUid: m.calendarUid || ensureCalendarUid(String(m._id), m.calendarUid),
    calendarSequence: Number(m.calendarSequence ?? 0),
    participantCount: count,
    peakParticipants: peak,
    attendeeCount,
    // Meetings people have joined show distinct attendees; others the legacy peak.
    participants: attendeeCount > 0 ? attendeeCount : peak,
    registeredParticipantCount: count,
    settings: m.settings,
    guestEmails: Array.isArray(m.guestEmails) ? m.guestEmails : [],
    joinUrl: links.joinUrl,
    googleCalendarUrl: links.googleCalendarUrl,
    outlookCalendarUrl: links.outlookCalendarUrl,
    createdAt:
      toIso(m.createdAt) ?? toIso(m.startedAt) ?? toIso(m.scheduledAt) ?? new Date().toISOString(),
  };
}

type MeetingJson = NonNullable<ReturnType<typeof toJson>> & {
  participantList?: Awaited<ReturnType<typeof listMeetingParticipants>>;
};

type MeetingJsonWithInvites = MeetingJson & {
  invitations?: InvitationSummary;
};

async function withInvitations(m: MeetingJson | null): Promise<MeetingJsonWithInvites | null> {
  if (!m) return null;
  const invitations = await summarizeDeliveries(m.id);
  return { ...m, invitations };
}

async function attachHostAvatars<T extends MeetingJson | null>(meetings: T[]): Promise<T[]> {
  const ids = [...new Set(meetings.filter(Boolean).map((m) => (m as MeetingJson).createdBy))];
  if (ids.length === 0) return meetings;
  const users = await User.find({ _id: { $in: ids.filter((id) => Types.ObjectId.isValid(id)) } })
    .select('avatarUrl avatarColor')
    .lean();
  const map = new Map(users.map((u) => [String(u._id), u]));
  return meetings.map((m) => {
    if (!m) return m;
    const u = map.get(m.createdBy);
    return {
      ...m,
      createdByAvatarUrl: u?.avatarUrl ?? null,
      createdByAvatarColor: u?.avatarColor ?? null,
    };
  });
}

async function attachHostAvatar(m: MeetingJson | null): Promise<MeetingJson | null> {
  const [row] = await attachHostAvatars([m]);
  return row ?? null;
}

async function withRoster(m: MeetingJson | null): Promise<MeetingJson | null> {
  if (!m) return null;
  const roster = await listMeetingParticipants(m.id);
  const registeredCount = Math.max(roster.length, 1);
  return {
    ...m,
    registeredParticipantCount: registeredCount,
    ...countsWithRoster(m, registeredCount),
    participantList: roster,
  };
}

/** Attach host + other participant avatars for list cards (batched). */
async function attachParticipantLists(meetings: MeetingJson[]): Promise<MeetingJson[]> {
  const ids = meetings
    .map((m) => m.id)
    .filter((id) => Types.ObjectId.isValid(id))
    .map((id) => new Types.ObjectId(id));
  if (ids.length === 0) return meetings;

  const { MeetingParticipant } = await import('../../../database/models/MeetingParticipant.model');
  const rows = await MeetingParticipant.find({ meetingId: { $in: ids } })
    .sort({ status: -1, registeredAt: 1 })
    .lean();

  const byMeeting = new Map<string, typeof rows>();
  for (const row of rows) {
    const key = String(row.meetingId);
    const list = byMeeting.get(key) ?? [];
    list.push(row);
    byMeeting.set(key, list);
  }

  return meetings.map((m) => {
    const roster = (byMeeting.get(m.id) ?? []).map((r) => ({
      id: String(r._id),
      meetingId: String(r.meetingId),
      userId: String(r.userId),
      name: r.name,
      email: r.email,
      avatarUrl: r.avatarUrl ?? null,
      avatarColor: r.avatarColor ?? null,
      status: r.status as 'invited' | 'registered' | 'joined',
      registeredAt: toIso(r.registeredAt) ?? toIso(m.createdAt) ?? new Date().toISOString(),
      joinedAt: r.joinedAt ? r.joinedAt.toISOString() : null,
    }));

    // Ensure host appears first with profile image when roster is empty
    if (roster.length === 0) {
      roster.push({
        id: `host-${m.createdBy}`,
        meetingId: m.id,
        userId: m.createdBy,
        name: m.createdByName,
        email: '',
        avatarUrl: m.createdByAvatarUrl ?? null,
        avatarColor: m.createdByAvatarColor ?? null,
        status: 'joined',
        registeredAt: m.createdAt,
        joinedAt: m.createdAt,
      });
    } else {
      const hostIdx = roster.findIndex((p) => p.userId === m.createdBy);
      if (hostIdx > 0) {
        const [host] = roster.splice(hostIdx, 1);
        roster.unshift(host);
      } else if (hostIdx < 0) {
        roster.unshift({
          id: `host-${m.createdBy}`,
          meetingId: m.id,
          userId: m.createdBy,
          name: m.createdByName,
          email: '',
          avatarUrl: m.createdByAvatarUrl ?? null,
          avatarColor: m.createdByAvatarColor ?? null,
          status: 'joined',
          registeredAt: m.createdAt,
          joinedAt: m.createdAt,
        });
      }
      // Prefer host profile photo from User attach
      if (roster[0]?.userId === m.createdBy) {
        roster[0] = {
          ...roster[0],
          avatarUrl: roster[0].avatarUrl ?? m.createdByAvatarUrl ?? null,
          avatarColor: roster[0].avatarColor ?? m.createdByAvatarColor ?? null,
          name: roster[0].name || m.createdByName,
        };
      }
    }

    const guestPeople = (Array.isArray(m.guestEmails) ? m.guestEmails : [])
      .map((email) => String(email || '').trim().toLowerCase())
      .filter(Boolean)
      .filter((email) => !roster.some((p) => p.email.toLowerCase() === email))
      .map((email, i) => ({
        id: `guest-${m.id}-${i}`,
        meetingId: m.id,
        userId: `guest:${email}`,
        name: email.split('@')[0] || email,
        email,
        avatarUrl: null as string | null,
        avatarColor: '#64748B' as string | null,
        status: 'invited' as const,
        registeredAt: m.createdAt,
        joinedAt: null as string | null,
      }));

    const fullRoster = [...roster, ...guestPeople];
    const registeredCount = Math.max(fullRoster.length, 1);
    return {
      ...m,
      participantList: fullRoster,
      registeredParticipantCount: registeredCount,
      ...countsWithRoster(m, registeredCount),
    };
  });
}

export async function listWorkspaceMeetings(opts: ListMeetingsOptions) {
  await promoteDueMeetings(opts.workspaceId);
  const visibility = await buildMeetingVisibilityFilter({
    workspaceId: opts.workspaceId,
    userId: opts.userId,
    email: opts.email,
    role: opts.role,
  });
  const filter: Record<string, unknown> = { ...visibility };
  const now = new Date();
  const status = opts.status;
  const isUpcomingOnly = status === 'scheduled' || status === 'upcoming';

  // Upcoming = scheduled + future only (never live / ended / cancelled)
  if (isUpcomingOnly) {
    filter.status = 'scheduled';
    filter.scheduledAt = { $gte: now };
  } else if (status && status !== 'all') {
    filter.status = status;
  }

  const titleMatch = containsRegex(opts.q);
  if (titleMatch) filter.title = titleMatch;

  const range = resolveListDateRange({ date: opts.date, from: opts.from, to: opts.to });
  if (range.from || range.to) {
    if (isUpcomingOnly) {
      const scheduledAt: Record<string, Date> = {};
      if (range.from) {
        scheduledAt.$gte = range.from < now ? now : range.from;
      } else {
        scheduledAt.$gte = now;
      }
      if (range.to) scheduledAt.$lte = range.to;
      filter.scheduledAt = scheduledAt;
    } else {
      // Reports count by createdAt. Instant meetings often have no scheduledAt,
      // so a period that only checks scheduledAt returns an empty list.
      const bounds = dateBounds(range);
      if (bounds) {
        andClause(filter, {
          $or: [
            { scheduledAt: { ...bounds } },
            { startedAt: { ...bounds } },
            { createdAt: { ...bounds } },
          ],
        });
      }
    }
  }

  const page = opts.page ?? 1;
  const limit = Math.min(opts.limit ?? 20, 100);
  const skip = (page - 1) * limit;

  const [rows, total] = await Promise.all([
    Meeting.find(filter)
      .sort(isUpcomingOnly ? { scheduledAt: 1 } : { createdAt: -1, scheduledAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Meeting.countDocuments(filter),
  ]);

  const byRecency = (a: { startedAt?: Date; scheduledAt?: Date; createdAt: Date }, b: typeof a) => {
    const ta = new Date(a.startedAt ?? a.scheduledAt ?? a.createdAt).getTime();
    const tb = new Date(b.startedAt ?? b.scheduledAt ?? b.createdAt).getTime();
    return tb - ta;
  };
  const byUpcomingSoonest = (
    a: { scheduledAt?: Date; createdAt: Date },
    b: typeof a,
  ) => {
    const ta = new Date(a.scheduledAt ?? a.createdAt).getTime();
    const tb = new Date(b.scheduledAt ?? b.createdAt).getTime();
    return ta - tb;
  };
  const isUpcomingRow = (r: { status?: string; scheduledAt?: Date }) =>
    r.status === 'scheduled' &&
    Boolean(r.scheduledAt) &&
    new Date(r.scheduledAt!).getTime() >= now.getTime();

  // Live → upcoming (soonest first) → everything else (latest first).
  const ordered = isUpcomingOnly
    ? rows
    : [
        ...rows.filter((r) => r.status === 'live').sort(byRecency),
        ...rows.filter((r) => isUpcomingRow(r)).sort(byUpcomingSoonest),
        ...rows
          .filter((r) => r.status !== 'live' && !isUpcomingRow(r))
          .sort(byRecency),
      ];

  const participantCounts = await countMeetingParticipantsBulk(ordered.map((r) => String(r._id)));
  const withHosts = await attachHostAvatars(
    await Promise.all(
      ordered.map(async (r) => {
        try {
          const json = toJson(r as unknown as MeetingDoc);
          if (!json) return json;
          const registeredCount = participantCounts.get(json.id) ?? 0;
          return {
            ...json,
            registeredParticipantCount: registeredCount,
            ...countsWithRoster(json, registeredCount),
          };
        } catch (err) {
          logger.warn('Skipping meeting that could not be listed', {
            meetingId: String(r._id),
            err: err instanceof Error ? err.message : String(err),
          });
          return null;
        }
      }),
    ),
  );

  const listed = withHosts.filter((m): m is MeetingJson => Boolean(m));
  let meetings = listed;
  try {
    meetings = await attachParticipantLists(listed);
  } catch (err) {
    logger.warn('Meeting list roster attach failed', {
      err: err instanceof Error ? err.message : String(err),
    });
  }

  return {
    meetings,
    total,
    page,
    limit,
  };
}

export async function getMeeting(
  id: string,
  viewer?: { userId: string; email?: string | null; role?: WorkspaceRole | null },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  await promoteDueMeetings();
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  if (viewer) {
    await assertCanAccessMeeting({
      meeting: m,
      joinerUserId: viewer.userId,
      guestEmail: viewer.email,
      workspaceRole: viewer.role,
    });
  }
  return withInvitations(await withRoster(await attachHostAvatar(toJson(m as unknown as MeetingDoc))));
}

export async function getMeetingByRoomId(
  roomId: string,
  viewer?: { userId: string; email?: string | null; role?: WorkspaceRole | null },
) {
  const m = await Meeting.findOne({ roomId });
  if (!m) throw new NotFoundError('Meeting');
  if (viewer) {
    await assertCanAccessMeeting({
      meeting: m,
      joinerUserId: viewer.userId,
      guestEmail: viewer.email,
      workspaceRole: viewer.role,
    });
  }
  return attachHostAvatar(toJson(m as unknown as MeetingDoc));
}

export async function endMeetingById(
  id: string,
  actor: { id: string; role: WorkspaceRole },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  if (String(m.createdBy) !== actor.id && !hasMinRole(actor.role, 'admin')) {
    throw new ForbiddenError('Only the host or an admin can end this meeting.');
  }
  m.status = 'ended';
  m.endedAt = new Date();
  await m.save();
  return attachHostAvatar(toJson(m as unknown as MeetingDoc));
}

export async function getMeetingStats(
  workspaceId: string,
  viewer?: {
    userId: string;
    email?: string | null;
    role?: WorkspaceRole | null;
    /** Stats window in days. Omit / 0 / all → all-time totals (periodTotal === total). */
    days?: number | null;
    from?: string;
    to?: string;
  },
) {
  await promoteDueMeetings(workspaceId);
  const visibility = viewer
    ? await buildMeetingVisibilityFilter({
        workspaceId,
        userId: viewer.userId,
        email: viewer.email,
        role: viewer.role,
      })
    : { workspaceId: new Types.ObjectId(workspaceId) };

  const customRange = resolveListDateRange({ from: viewer?.from, to: viewer?.to });
  const daysRaw = viewer?.days;
  const useAllTime =
    !customRange.from &&
    !customRange.to &&
    (daysRaw == null || daysRaw <= 0 || !Number.isFinite(daysRaw));
  const days = useAllTime ? 0 : Math.min(Math.max(1, Math.round(Number(daysRaw) || 30)), 3660);
  const { now, currentFrom, previousFrom, previousTo } = useAllTime
    ? {
        now: new Date(),
        currentFrom: new Date(0),
        previousFrom: new Date(0),
        previousTo: new Date(0),
      }
    : customRange.from || customRange.to
      ? (() => {
          const to = customRange.to ?? new Date();
          const from = customRange.from ?? new Date(to.getTime() - 30 * 86400000);
          const span = Math.max(1, to.getTime() - from.getTime());
          return {
            now: new Date(),
            currentFrom: from,
            previousFrom: new Date(from.getTime() - span),
            previousTo: from,
          };
        })()
      : periodBounds(days);
  const oid = new Types.ObjectId(workspaceId);

  const [
    total,
    live,
    ended,
    upcoming,
    meetingsCurrent,
    meetingsPrevious,
    pmCurrent,
    pmPrevious,
    participantsCurrent,
    participantsPrevious,
  ] = await Promise.all([
    Meeting.countDocuments({ ...visibility, status: { $ne: 'cancelled' } }),
    Meeting.countDocuments({ ...visibility, status: 'live' }),
    Meeting.countDocuments({ ...visibility, status: 'ended' }),
    Meeting.countDocuments({
      ...visibility,
      status: 'scheduled',
      scheduledAt: { $gte: now },
    }),
    useAllTime
      ? Meeting.countDocuments({ ...visibility, status: { $ne: 'cancelled' } })
      : Meeting.countDocuments({
          ...visibility,
          status: { $ne: 'cancelled' },
          createdAt: { $gte: currentFrom, ...(customRange.to ? { $lte: customRange.to } : {}) },
        }),
    useAllTime
      ? Promise.resolve(0)
      : Meeting.countDocuments({
          ...visibility,
          status: { $ne: 'cancelled' },
          createdAt: { $gte: previousFrom, $lt: previousTo },
        }),
    ParticipantMinuteLog.aggregate([
      {
        $match: useAllTime
          ? { workspaceId: oid }
          : {
              workspaceId: oid,
              createdAt: {
                $gte: currentFrom,
                ...(customRange.to ? { $lte: customRange.to } : {}),
              },
            },
      },
      {
        $group: {
          _id: null,
          participantMinutes: { $sum: '$participantMinutes' },
          durationSeconds: { $sum: '$durationSeconds' },
        },
      },
    ]),
    useAllTime
      ? Promise.resolve([{ participantMinutes: 0 }])
      : ParticipantMinuteLog.aggregate([
          { $match: { workspaceId: oid, createdAt: { $gte: previousFrom, $lt: previousTo } } },
          {
            $group: {
              _id: null,
              participantMinutes: { $sum: '$participantMinutes' },
            },
          },
        ]),
    useAllTime
      ? ParticipantMinuteLog.distinct('userId', { workspaceId: oid })
      : ParticipantMinuteLog.distinct('userId', {
          workspaceId: oid,
          createdAt: {
            $gte: currentFrom,
            ...(customRange.to ? { $lte: customRange.to } : {}),
          },
        }),
    useAllTime
      ? Promise.resolve([])
      : ParticipantMinuteLog.distinct('userId', {
          workspaceId: oid,
          createdAt: { $gte: previousFrom, $lt: previousTo },
        }),
  ]);

  const participantMinutes = (pmCurrent[0]?.participantMinutes as number | undefined) ?? 0;
  const participantMinutesPrev = (pmPrevious[0]?.participantMinutes as number | undefined) ?? 0;
  const uniqueParticipants = participantsCurrent.length;
  const uniqueParticipantsPrev = participantsPrevious.length;

  return {
    total,
    /** Meetings in the selected window (all-time when no period). Aligns with Reports when same days. */
    periodTotal: meetingsCurrent,
    live,
    ended,
    upcoming,
    participantMinutes,
    uniqueParticipants,
    periodDays: useAllTime ? null : days,
    trends: {
      total: useAllTime ? 0 : pctChange(meetingsCurrent, meetingsPrevious),
      participantMinutes: useAllTime
        ? 0
        : pctChange(participantMinutes, participantMinutesPrev),
      participants: useAllTime
        ? 0
        : pctChange(uniqueParticipants, uniqueParticipantsPrev),
    },
  };
}

export async function createWorkspaceMeeting(opts: CreateMeetingOptions) {
  const existing = await Meeting.findOne({ roomId: opts.roomId });
  if (existing) {
    return withInvitations(await withRoster(await attachHostAvatar(toJson(existing))));
  }
  const title = (opts.title ?? '').trim();
  if (!title) throw new ValidationError('Meeting title is required.');
  const isInstant = (opts.type ?? 'instant') === 'instant';

  if (!isInstant) {
    if (!opts.scheduledAt || Number.isNaN(opts.scheduledAt.getTime())) {
      throw new ValidationError('scheduledAt must be a valid date for scheduled meetings.');
    }
  }

  const duration =
    opts.duration ??
    undefined;
  if (duration !== undefined && (!Number.isFinite(duration) || duration < 1 || duration > 1440)) {
    throw new ValidationError('duration must be between 1 and 1440 minutes (24 hours).');
  }

  const workspace = await workspaceRepository.findById(opts.workspaceId);
  const wsSettings = workspace?.settings;
  const timezoneRaw = (
    opts.timezone ||
    wsSettings?.timeZone ||
    'Asia/Riyadh'
  ).trim();
  if (!isValidIanaTimezone(timezoneRaw)) {
    throw new ValidationError('timezone must be a valid IANA time zone.');
  }

  const inherited = {
    waitingRoom: wsSettings?.waitingRoom ?? false,
    autoRecord: wsSettings?.autoRecord ?? false,
    joinBeforeHost: wsSettings?.joinBeforeHost ?? false,
    muteOnEntry: wsSettings?.muteOnEntry ?? false,
  };
  // Plan features: an explicit request for a feature the plan lacks is an
  // error; an inherited workspace default is silently switched off.
  if (opts.settings?.waitingRoom === true) await assertPlanFeature(opts.workspaceId, 'waitingRoom');
  if (opts.settings?.autoRecord === true) await assertPlanFeature(opts.workspaceId, 'autoRecord');
  const [planWaitingRoom, planAutoRecord] = await Promise.all([
    planHasFeature(opts.workspaceId, 'waitingRoom'),
    planHasFeature(opts.workspaceId, 'autoRecord'),
  ]);
  const settings = {
    waitingRoom: (opts.settings?.waitingRoom ?? inherited.waitingRoom) && planWaitingRoom,
    autoRecord: (opts.settings?.autoRecord ?? inherited.autoRecord) && planAutoRecord,
    joinBeforeHost: opts.settings?.joinBeforeHost ?? inherited.joinBeforeHost,
    muteOnEntry: opts.settings?.muteOnEntry ?? inherited.muteOnEntry,
  };
  const resolvedDuration =
    duration ??
    wsSettings?.maxMeetingDurationMinutes ??
    30;

  const guestEmails = [...new Set(
    (opts.guestEmails ?? [])
      .map((e) => e.trim().toLowerCase())
      .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)),
  )].slice(0, 50);

  // Placeholder UID; replaced with meetingId-based UID after create.
  const m = (await Meeting.create({
    workspaceId: new Types.ObjectId(opts.workspaceId),
    createdBy: new Types.ObjectId(opts.userId),
    createdByName: opts.userName,
    roomId: opts.roomId,
    type: opts.type ?? 'instant',
    status: isInstant ? 'live' : 'scheduled',
    title,
    agenda: opts.agenda,
    scheduledAt: opts.scheduledAt ?? (isInstant ? new Date() : undefined),
    startedAt: isInstant ? new Date() : undefined,
    duration: resolvedDuration,
    timezone: timezoneRaw,
    location: (opts.location || '').trim().slice(0, 500),
    description: (opts.description || '').trim().slice(0, 4000),
    calendarSequence: 0,
    participantCount: 1,
    peakParticipants: 1,
    settings,
    guestEmails,
  })) as unknown as MeetingDoc;

  const meetingId = String(m._id);
  m.calendarUid = ensureCalendarUid(meetingId, m.calendarUid);
  await m.save();

  await ensureHostParticipant({
    meetingId,
    workspaceId: opts.workspaceId,
    userId: opts.userId,
  });

  const teammateIds = (await listTeammateUserIds(opts.workspaceId, opts.userId)).filter(
    (id) => id !== opts.userId,
  );
  const explicitInviteIds = (opts.participantIds ?? []).filter(
    (id) => id && id !== opts.userId && !teammateIds.includes(id),
  );

  if (teammateIds.length > 0) {
    await registerMeetingParticipants({
      meetingId,
      workspaceId: opts.workspaceId,
      userIds: teammateIds,
      invitedBy: opts.userId,
      status: 'registered',
    });
    await notifyMeetingParticipants({
      meetingId,
      workspaceId: opts.workspaceId,
      title: isInstant ? 'Team meeting started' : 'Team meeting scheduled',
      body: isInstant
        ? `${opts.userName} started “${title}” with your team. Join now.`
        : `${opts.userName} scheduled “${title}” with your team.`,
      href: isInstant ? `/app/meeting/${opts.roomId}` : `/app/meetings/${meetingId}`,
      excludeUserId: opts.userId,
      onlyUserIds: teammateIds,
    });
  }

  if (explicitInviteIds.length > 0) {
    await registerMeetingParticipants({
      meetingId,
      workspaceId: opts.workspaceId,
      userIds: explicitInviteIds,
      invitedBy: opts.userId,
      status: 'invited',
    });
    await notifyMeetingParticipants({
      meetingId,
      workspaceId: opts.workspaceId,
      title: isInstant ? 'You were added to a live meeting' : 'You were invited to a meeting',
      body: isInstant
        ? `${opts.userName} added you to “${title}”. Join now.`
        : `${opts.userName} invited you to “${title}”.`,
      href: isInstant ? `/app/meeting/${opts.roomId}` : `/app/meetings/${meetingId}`,
      excludeUserId: opts.userId,
      onlyUserIds: explicitInviteIds,
    });
  }


  // Calendar emails for guests + teammates + explicit invitees (anyone with an email).
  const hostUser = await User.findById(opts.userId).select('email').lean();
  const hostEmail = String(hostUser?.email || '').trim().toLowerCase();
  const emails = await collectMeetingInviteEmails(m, guestEmails, {
    excludeHostEmail: hostEmail,
  });
  const companyName = await workspaceCompanyName(opts.workspaceId);
  const invitations = await queueAndSendMeetingInvites({
    meeting: m,
    emails,
    kind: 'invite',
    companyName,
    bumpSequence: false,
  });

  const json = await withRoster(await attachHostAvatar(toJson(m)));
  return json ? { ...json, invitations } : json;
}

export async function cancelMeeting(
  id: string,
  actor: { id: string; role: WorkspaceRole },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  if (m.status === 'cancelled') {
    return withInvitations(await attachHostAvatar(toJson(m as unknown as MeetingDoc)));
  }
  if (m.status === 'ended') throw new ForbiddenError('Meeting already ended.');
  if (String(m.createdBy) !== actor.id && !hasMinRole(actor.role, 'admin')) {
    throw new ForbiddenError(
      'Only the meeting creator, or a workspace owner/admin, can cancel this meeting.',
    );
  }
  m.status = 'cancelled';
  if (!m.endedAt) m.endedAt = new Date();
  if (!m.calendarUid) m.calendarUid = ensureCalendarUid(String(m._id), m.calendarUid);
  await m.save();

  const hostUser = await User.findById(m.createdBy).select('email').lean();
  const emails = await collectMeetingInviteEmails(m, [], {
    excludeHostEmail: String(hostUser?.email || '').trim().toLowerCase(),
  });
  const companyName = m.workspaceId
    ? await workspaceCompanyName(String(m.workspaceId))
    : 'a team';
  const invitations = await queueAndSendMeetingInvites({
    meeting: m,
    emails,
    kind: 'cancel',
    companyName,
    bumpSequence: true,
  });

  const json = await attachHostAvatar(toJson(m as unknown as MeetingDoc));
  return json ? { ...json, invitations } : json;
}

export async function patchMeeting(
  id: string,
  actor: { id: string; role: WorkspaceRole },
  patch: {
    title?: string;
    agenda?: string[];
    scheduledAt?: string;
    duration?: number;
    timezone?: string;
    location?: string;
    description?: string;
    settings?: {
      waitingRoom?: boolean;
      autoRecord?: boolean;
      joinBeforeHost?: boolean;
      muteOnEntry?: boolean;
    };
  },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  if (String(m.createdBy) !== actor.id && !hasMinRole(actor.role, 'admin')) {
    throw new ForbiddenError('Only the host or an admin can edit this meeting.');
  }
  if (m.status === 'cancelled') throw new ForbiddenError('Cannot edit a cancelled meeting.');
  if (m.status === 'ended') throw new ForbiddenError('Cannot edit an ended meeting.');

  const calendarRelevant =
    patch.title !== undefined ||
    patch.scheduledAt !== undefined ||
    patch.duration !== undefined ||
    patch.timezone !== undefined ||
    patch.location !== undefined ||
    patch.description !== undefined ||
    patch.agenda !== undefined;

  if (patch.title !== undefined) {
    const t = String(patch.title).trim();
    if (!t) throw new ValidationError('Meeting title is required.');
    m.title = t;
  }
  if (patch.agenda !== undefined) m.agenda = patch.agenda;
  if (patch.scheduledAt) {
    const d = new Date(patch.scheduledAt);
    if (Number.isNaN(d.getTime())) throw new ValidationError('scheduledAt must be a valid date.');
    m.scheduledAt = d;
  }
  if (patch.duration !== undefined) {
    if (!Number.isFinite(patch.duration) || patch.duration < 1 || patch.duration > 1440) {
      throw new ValidationError('duration must be between 1 and 1440 minutes (24 hours).');
    }
    m.duration = patch.duration;
  }
  if (patch.timezone !== undefined) {
    const tz = patch.timezone.trim();
    if (!isValidIanaTimezone(tz)) {
      throw new ValidationError('timezone must be a valid IANA time zone.');
    }
    m.timezone = tz;
  }
  if (patch.location !== undefined) m.location = String(patch.location).trim().slice(0, 500);
  if (patch.description !== undefined) {
    m.description = String(patch.description).trim().slice(0, 4000);
  }
  if (patch.settings?.waitingRoom === true && m.workspaceId) {
    await assertPlanFeature(String(m.workspaceId), 'waitingRoom');
  }
  if (patch.settings?.autoRecord === true && m.workspaceId) {
    await assertPlanFeature(String(m.workspaceId), 'autoRecord');
  }
  if (patch.settings?.waitingRoom !== undefined) m.settings.waitingRoom = patch.settings.waitingRoom;
  if (patch.settings?.autoRecord !== undefined) m.settings.autoRecord = patch.settings.autoRecord;
  if (patch.settings?.joinBeforeHost !== undefined) {
    m.settings.joinBeforeHost = patch.settings.joinBeforeHost;
  }
  if (patch.settings?.muteOnEntry !== undefined) m.settings.muteOnEntry = patch.settings.muteOnEntry;
  if (!m.calendarUid) m.calendarUid = ensureCalendarUid(String(m._id), m.calendarUid);
  await m.save();

  let invitations: InvitationSummary | undefined;
  if (calendarRelevant && m.type === 'scheduled') {
    const hostUser = await User.findById(m.createdBy).select('email').lean();
    const emails = await collectMeetingInviteEmails(m, [], {
      excludeHostEmail: String(hostUser?.email || '').trim().toLowerCase(),
    });
    const companyName = m.workspaceId
      ? await workspaceCompanyName(String(m.workspaceId))
      : 'a team';
    invitations = await queueAndSendMeetingInvites({
      meeting: m,
      emails,
      kind: 'update',
      companyName,
      bumpSequence: true,
    });
  }

  const json = await attachHostAvatar(toJson(m as unknown as MeetingDoc));
  if (!json) return json;
  if (invitations) return { ...json, invitations };
  return withInvitations(json);
}

export async function joinMeeting(
  id: string,
  userId: string,
  workspaceRole?: WorkspaceRole | null,
): Promise<{ roomId: string }> {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  await promoteDueMeetings();
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');

  const block = getMeetingJoinBlock(m);
  if (block?.shouldMarkEnded && m.status !== 'ended') {
    m.status = 'ended';
    m.endedAt = new Date();
    await m.save();
  }
  if (block) throw new AppError(block.message, block.code, 403);

  await assertCanAccessMeeting({
    meeting: m,
    joinerUserId: userId,
    workspaceRole,
  });
  if (m.workspaceId && mediaEngine.getRoomParticipantCount(m.roomId) === 0) {
    await assertPlanLimit(String(m.workspaceId), 'concurrentMeetings', { excludeRoomId: m.roomId });
    await assertPlanLimit(String(m.workspaceId), 'minutes');
  }
  if (m.workspaceId) {
    await registerSelfForMeeting({
      meetingId: String(m._id),
      workspaceId: String(m.workspaceId),
      userId,
    });
  }
  return { roomId: m.roomId };
}

export async function registerForMeeting(
  id: string,
  userId: string,
  workspaceId: string,
  workspaceRole?: WorkspaceRole | null,
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  const block = getMeetingJoinBlock(m);
  if (block?.shouldMarkEnded && m.status !== 'ended') {
    m.status = 'ended';
    m.endedAt = new Date();
    await m.save();
  }
  if (block) throw new AppError(block.message, block.code, 403);
  await assertCanAccessMeeting({
    meeting: m,
    joinerUserId: userId,
    workspaceRole,
  });
  const row = await registerSelfForMeeting({
    meetingId: String(m._id),
    workspaceId,
    userId,
  });
  if (!row) throw new ForbiddenError('You must be a workspace member to register.');
  return withInvitations(await withRoster(await attachHostAvatar(toJson(m as unknown as MeetingDoc))));
}

function assertCanManageInvites(
  m: { createdBy: Types.ObjectId; status: string },
  actor: { id: string; role: WorkspaceRole },
) {
  if (m.status === 'cancelled') throw new ForbiddenError('Meeting is cancelled.');
  if (m.status === 'ended') throw new ForbiddenError('Meeting has ended.');
  // Host only — workspace admins cannot invite on behalf of the host.
  if (String(m.createdBy) !== actor.id) {
    throw new ForbiddenError('Only the meeting host can manage invitations.');
  }
}

async function workspaceCompanyName(workspaceId: string): Promise<string> {
  const ws = await workspaceRepository.findById(workspaceId);
  return (ws?.name || '').trim() || 'a team';
}

export async function addMeetingInvites(
  id: string,
  actor: { id: string; role: WorkspaceRole; name: string },
  input: { userIds?: string[]; guestEmails?: string[] },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  assertCanManageInvites(m, actor);
  if (!m.workspaceId) throw new ValidationError('Meeting has no workspace.');

  const workspaceId = String(m.workspaceId);
  const meetingId = String(m._id);
  const inviteIds = [...new Set((input.userIds ?? []).filter((uid) => uid && uid !== actor.id))];
  const newMemberEmails: string[] = [];

  if (inviteIds.length > 0) {
    await registerMeetingParticipants({
      meetingId,
      workspaceId,
      userIds: inviteIds,
      invitedBy: actor.id,
      status: 'invited',
    });
    const isLive = m.status === 'live';
    await notifyMeetingParticipants({
      meetingId,
      workspaceId,
      title: isLive ? 'You were added to a live meeting' : 'You were invited to a meeting',
      body: isLive
        ? `${actor.name} added you to “${m.title}”. Join now.`
        : `${actor.name} invited you to “${m.title}”.`,
      href: isLive ? `/app/meeting/${m.roomId}` : `/app/meetings/${meetingId}`,
      excludeUserId: actor.id,
    });

    const invitedUsers = await User.find({
      _id: { $in: inviteIds.filter((id) => Types.ObjectId.isValid(id)) },
    })
      .select('email')
      .lean();
    for (const u of invitedUsers) {
      const e = String(u.email || '').trim().toLowerCase();
      if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) newMemberEmails.push(e);
    }
  }

  const newGuestEmails = [...new Set(
    (input.guestEmails ?? [])
      .map((e) => e.trim().toLowerCase())
      .filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)),
  )];
  const freshlyAddedGuests: string[] = [];
  if (newGuestEmails.length > 0) {
    const existing = new Set((m.guestEmails ?? []).map((e) => e.toLowerCase()));
    for (const email of newGuestEmails) {
      if (!existing.has(email)) freshlyAddedGuests.push(email);
      existing.add(email);
    }
    m.guestEmails = [...existing].slice(0, 50);
  }

  // Inviting people changes the roster, not attendance — live/peak counts
  // come from who actually joins (see meetings.metering).
  if (!m.calendarUid) m.calendarUid = ensureCalendarUid(meetingId, m.calendarUid);
  await m.save();

  const emailsToInvite = [...new Set([...newMemberEmails, ...freshlyAddedGuests])];
  let invitations: InvitationSummary | undefined;
  if (emailsToInvite.length > 0) {
    const companyName = await workspaceCompanyName(workspaceId);
    invitations = await queueAndSendMeetingInvites({
      meeting: m,
      emails: emailsToInvite,
      kind: 'invite',
      companyName,
      bumpSequence: false,
    });
  }

  const json = await withRoster(await attachHostAvatar(toJson(m as unknown as MeetingDoc)));
  if (!json) return json;
  if (invitations) return { ...json, invitations };
  return withInvitations(json);
}

export async function retryMeetingInvitations(
  id: string,
  actor: { id: string; role: WorkspaceRole },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  if (String(m.createdBy) !== actor.id && !hasMinRole(actor.role, 'admin')) {
    throw new ForbiddenError('Only the host or an admin can retry invitations.');
  }
  const companyName = m.workspaceId
    ? await workspaceCompanyName(String(m.workspaceId))
    : 'a team';
  const invitations = await retryFailedMeetingInvites(String(m._id), companyName);
  const json = await withRoster(await attachHostAvatar(toJson(m as unknown as MeetingDoc)));
  return json ? { ...json, invitations } : json;
}

export async function getMeetingCalendarIcs(
  id: string,
  viewer: { userId: string; email?: string | null; role?: WorkspaceRole | null },
): Promise<{ filename: string; content: string; contentType: string }> {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  await assertCanAccessMeeting({
    meeting: m,
    joinerUserId: viewer.userId,
    guestEmail: viewer.email,
    workspaceRole: viewer.role,
  });
  const host = await User.findById(m.createdBy).select('email name').lean();
  const organizer = {
    email: String(host?.email || 'noreply@meet.samtal.cc').trim().toLowerCase(),
    name: (host?.name || m.createdByName || 'Host').trim() || 'Host',
  };
  const attendee = String(viewer.email || organizer.email).trim().toLowerCase();
  return buildMeetingIcsForDownload(m, organizer, attendee);
}

export async function removeMeetingInvite(
  id: string,
  actor: { id: string; role: WorkspaceRole },
  target: { userId?: string; guestEmail?: string },
) {
  if (!Types.ObjectId.isValid(id)) throw new NotFoundError('Meeting');
  const m = await Meeting.findById(id);
  if (!m) throw new NotFoundError('Meeting');
  assertCanManageInvites(m, actor);

  const meetingId = String(m._id);

  if (target.userId) {
    if (target.userId === String(m.createdBy)) {
      throw new ForbiddenError('Cannot remove the meeting host.');
    }
    const removed = await removeMeetingParticipant({
      meetingId,
      userId: target.userId,
    });
    if (!removed) throw new NotFoundError('Participant');
  }

  if (target.guestEmail) {
    const email = target.guestEmail.trim().toLowerCase();
    m.guestEmails = (m.guestEmails ?? []).filter((e) => e.toLowerCase() !== email);
  }

  if (!target.userId && !target.guestEmail) {
    throw new ValidationError('Provide userId or guestEmail to remove.');
  }

  await m.save();

  return withRoster(await attachHostAvatar(toJson(m as unknown as MeetingDoc)));
}

export async function getPublicJoinStatus(
  roomId: string,
  opts?: { email?: string | null },
): Promise<{
  roomId: string;
  title: string;
  status: string;
  joinable: boolean;
  code: string | null;
  message: string | null;
  scheduledAt: string | null;
  previousDisplayName: string | null;
  previouslyAdmitted: boolean;
}> {
  await promoteDueMeetings();
  const m = await Meeting.findOne({ roomId });
  if (!m) throw new NotFoundError('Meeting');

  const block = getMeetingJoinBlock(m);
  if (block?.shouldMarkEnded && m.status !== 'ended') {
    m.status = 'ended';
    m.endedAt = new Date();
    await m.save();
  }

  let previousDisplayName: string | null = null;
  let previouslyAdmitted = false;
  const email = opts?.email ? String(opts.email).trim().toLowerCase() : '';
  if (email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const identityKey = buildAdmissionIdentityKey({
      userId: 'guest_lookup',
      isGuest: true,
      email,
    });
    const admission = await MeetingAdmission.findOne({
      roomId: m.roomId,
      identityKey,
      status: 'admitted',
    })
      .select('displayName status')
      .lean();
    if (admission) {
      previouslyAdmitted = true;
      const name = String(admission.displayName || '').trim();
      previousDisplayName = name || null;
    }
  }

  return {
    roomId: m.roomId,
    title: m.title || 'Meeting',
    status: m.status,
    joinable: !block,
    code: block?.code ?? null,
    message: block?.message ?? null,
    scheduledAt: m.scheduledAt ? m.scheduledAt.toISOString() : null,
    previousDisplayName,
    previouslyAdmitted,
  };
}

