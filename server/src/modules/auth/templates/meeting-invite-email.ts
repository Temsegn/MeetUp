import { env } from '../../../config/env';

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string,
  );
}

function safeTimeZone(timezone?: string | null): string {
  const tz = (timezone && timezone.trim()) || 'Asia/Riyadh';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

function validDate(v: Date | string | null | undefined): Date | null {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function part(d: Date, tz: string, opts: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: tz }).format(d);
}

/** "East Africa Time, GMT+3" — readable instead of the raw IANA id. */
function zoneLabel(d: Date, tz: string): string {
  const pick = (style: 'long' | 'shortOffset') =>
    new Intl.DateTimeFormat('en-GB', { timeZone: tz, timeZoneName: style })
      .formatToParts(d)
      .find((p) => p.type === 'timeZoneName')?.value;
  const long = pick('long');
  const offset = pick('shortOffset');
  if (long && offset && long !== offset) return `${long}, ${offset}`;
  return long || offset || tz;
}

/**
 * One readable line, e.g. "Wed, 9 Dec 2026 · 10:24 – 10:54 (East Africa Time, GMT+3)".
 * Spans across days repeat the end date.
 */
function formatSchedule(
  scheduledAt: Date | string | null | undefined,
  endsAt: Date | string | null | undefined,
  timezone?: string | null,
): string | null {
  const start = validDate(scheduledAt);
  if (!start) return null;
  const tz = safeTimeZone(timezone);
  const dateOpts: Intl.DateTimeFormatOptions = {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  };
  const timeOpts: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', hour12: false };
  const startDate = part(start, tz, dateOpts);
  const startTime = part(start, tz, timeOpts);
  const end = validDate(endsAt);
  let range = `${startDate} · ${startTime}`;
  if (end && end > start) {
    const endDate = part(end, tz, dateOpts);
    const endTime = part(end, tz, timeOpts);
    range += endDate === startDate ? ` – ${endTime}` : ` – ${endDate} · ${endTime}`;
  }
  return `${range} (${zoneLabel(start, tz)})`;
}

export type MeetingInviteEmailKind = 'invite' | 'update' | 'cancel';

/** Guest / attendee invite email — join link carries the invited email. */
export function meetingInviteEmail(input: {
  inviteeEmail: string;
  meetingTitle: string;
  hostName: string;
  /** Workspace / company name shown as the inviting organization. */
  companyName: string;
  roomId: string;
  scheduledAt?: Date | string | null;
  endsAt?: Date | string | null;
  timezone?: string | null;
  location?: string | null;
  isLive?: boolean;
  kind?: MeetingInviteEmailKind;
  /** Optional workspace logo URL / data URL for footer branding. */
  logoUrl?: string | null;
  supportEmail?: string | null;
  /** Signed RSVP links (Accept / Maybe / Decline). Omitted for cancellations. */
  rsvp?: { accept: string; tentative: string; decline: string } | null;
  /** Personal join link (with the invitee's `invite` token). */
  joinUrl?: string;
}): { subject: string; text: string; html: string; joinUrl: string } {
  const joinUrl = input.joinUrl ?? `${env.FRONTEND_URL}/join/${encodeURIComponent(input.roomId)}`;
  const when = formatSchedule(input.scheduledAt, input.endsAt, input.timezone);
  const company = input.companyName.trim() || 'a team';
  const kind = input.kind ?? 'invite';
  const support = (input.supportEmail?.trim() || 'support@samtal.cc').toLowerCase();
  // favicon.svg doesn't exist (broken image in every email); use the PNG mark.
  const logo = input.logoUrl?.trim() || `${env.FRONTEND_URL}/samtal-mark.png`;

  const subject =
    kind === 'cancel'
      ? `Cancelled: “${input.meetingTitle}” on Samtal`
      : kind === 'update'
        ? `Updated: “${input.meetingTitle}” on Samtal`
        : input.isLive
          ? `${company} invited you to join “${input.meetingTitle}” on Samtal`
          : `${company} invited you to “${input.meetingTitle}” on Samtal`;

  const headline =
    kind === 'cancel'
      ? 'Meeting cancelled'
      : kind === 'update'
        ? 'Meeting updated'
        : input.isLive
          ? 'Join the meeting'
          : "You're invited to a meeting";

  const intro =
    kind === 'cancel'
      ? `${company} cancelled a meeting on the Samtal platform.`
      : kind === 'update'
        ? `${company} updated a meeting on the Samtal platform. Your calendar invite was refreshed.`
        : `${company} invited you to a meeting on the Samtal platform. A calendar invitation (.ics) is attached.`;

  const text = [
    'Greetings from Samtal',
    '',
    intro,
    '',
    `Meeting: ${input.meetingTitle}`,
    `Host: ${input.hostName}`,
    when ? `When: ${when}` : '',
    input.location?.trim() ? `Location: ${input.location.trim()}` : '',
    '',
    kind === 'cancel'
      ? `This cancellation is for ${input.inviteeEmail}.`
      : `This invitation is for ${input.inviteeEmail} only. Please don't forward it — the links are personal.`,
    '',
    ...(kind !== 'cancel' && input.rsvp
      ? [
          `Accept invitation: ${input.rsvp.accept}`,
          '',
        ]
      : kind === 'cancel'
        ? []
        : [`Join the meeting: ${joinUrl}`, '']),
    'This is a no-reply email. Replies are not monitored.',
    `Support: ${support}`,
    '',
    '— Samtal team',
  ]
    .filter((line) => line !== undefined)
    .join('\n');

  const html = `
    <div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a">
      <p style="color:#016BE6;font-size:14px;font-weight:600;margin:0 0 12px">Greetings from Samtal</p>
      <h2 style="margin:0 0 8px">${escapeHtml(headline)}</h2>
      <p style="color:#475569;font-size:15px;line-height:1.55">
        ${escapeHtml(intro)}
      </p>
      <table style="width:100%;border-collapse:collapse;margin:20px 0;background:#F8FAFC;border-radius:12px;overflow:hidden">
        <tr>
          <td style="padding:14px 16px;color:#64748b;font-size:12px;width:88px;vertical-align:top">Meeting</td>
          <td style="padding:14px 16px;color:#0f172a;font-size:14px;font-weight:600">${escapeHtml(input.meetingTitle)}</td>
        </tr>
        <tr>
          <td style="padding:0 16px 14px;color:#64748b;font-size:12px;vertical-align:top">Host</td>
          <td style="padding:0 16px 14px;color:#0f172a;font-size:14px">${escapeHtml(input.hostName)}</td>
        </tr>
        ${
          when
            ? `<tr>
          <td style="padding:0 16px 14px;color:#64748b;font-size:12px;vertical-align:top">When</td>
          <td style="padding:0 16px 14px;color:#0f172a;font-size:14px">${escapeHtml(when)}</td>
        </tr>`
            : ''
        }
        ${
          input.location?.trim()
            ? `<tr>
          <td style="padding:0 16px 14px;color:#64748b;font-size:12px;vertical-align:top">Location</td>
          <td style="padding:0 16px 14px;color:#0f172a;font-size:14px">${escapeHtml(input.location.trim())}</td>
        </tr>`
            : ''
        }
      </table>
      ${
        kind === 'cancel'
          ? `<p style="color:#475569;font-size:14px;line-height:1.55">
        This cancellation is for <strong>${escapeHtml(input.inviteeEmail)}</strong>.
      </p>`
          : `<p style="color:#475569;font-size:14px;line-height:1.55;margin:0 0 18px">
        This invitation is for <strong>${escapeHtml(input.inviteeEmail)}</strong> only.
        Please don't forward it — the links are personal to you.
      </p>
      ${
        input.rsvp
          ? `<p style="margin:0">
        <a href="${escapeHtml(input.rsvp.accept)}" style="display:inline-block;background:#016BE6;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:10px;font-size:15px;font-weight:600">Accept invitation</a>
      </p>`
          : `<p style="margin:0">
        <a href="${joinUrl}" style="display:inline-block;background:#016BE6;color:#ffffff;text-decoration:none;padding:12px 28px;border-radius:10px;font-size:15px;font-weight:600">Join meeting</a>
      </p>`
      }`
      }
      <hr style="border:none;border-top:1px solid #E2E8F0;margin:28px 0 16px" />
      <p style="color:#94a3b8;font-size:12px;margin:0 0 8px">This is a no-reply email. Replies are not monitored.</p>
      <table style="border-collapse:collapse">
        <tr>
          <td style="vertical-align:middle;padding-right:10px">
            <img src="${escapeHtml(logo)}" alt="Samtal" width="28" height="28" style="display:block;border-radius:6px" />
          </td>
          <td style="vertical-align:middle">
            <p style="margin:0;color:#0f172a;font-size:13px;font-weight:600">Samtal team</p>
            <p style="margin:2px 0 0;color:#64748b;font-size:12px">
              Support: <a href="mailto:${escapeHtml(support)}" style="color:#016BE6;text-decoration:none">${escapeHtml(support)}</a>
            </p>
          </td>
        </tr>
      </table>
    </div>`;

  return { subject, text, html, joinUrl };
}
