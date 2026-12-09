import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import {
  CalendarClock,
  CalendarPlus,
  Check,
  Clock,
  HelpCircle,
  Loader2,
  MapPin,
  User,
  Video,
  X,
} from 'lucide-react';
import { API_URL } from '../lib/apiUrl';
import { cn } from '../lib/cn';
import type { RsvpResponse } from '../services/meetings/meetings.service';

type RsvpData = {
  email: string;
  meeting: {
    title: string;
    hostName: string;
    scheduledAt: string | null;
    endsAt: string | null;
    duration: number | null;
    timezone: string | null;
    location: string | null;
    description: string | null;
    type: string | null;
    status: string;
    roomId: string;
    joinUrl?: string;
    googleCalendarUrl: string | null;
  };
  response: RsvpResponse | null;
  respondedAt: string | null;
};

/** Join opens this long before the scheduled start. */
const JOIN_EARLY_MS = 10 * 60_000;

const STATUS: Record<
  RsvpResponse,
  { title: string; body: string; icon: typeof Check; ring: string; chip: string }
> = {
  accepted: {
    title: 'You accepted',
    body: 'The organizer has been notified. We’ll see you there.',
    icon: Check,
    ring: 'bg-[#DCFCE7] text-[#15803D]',
    chip: 'bg-[#DCFCE7] text-[#15803D]',
  },
  tentative: {
    title: 'You replied maybe',
    body: 'The organizer knows you might attend. You can change this any time.',
    icon: HelpCircle,
    ring: 'bg-[#FEF3C7] text-[#B45309]',
    chip: 'bg-[#FEF3C7] text-[#B45309]',
  },
  declined: {
    title: 'You declined',
    body: 'The organizer has been notified. Changed your mind? Accept below.',
    icon: X,
    ring: 'bg-[#F1F5F9] text-[#475569]',
    chip: 'bg-[#F1F5F9] text-[#475569]',
  },
};

function isResponse(v: string | null): v is RsvpResponse {
  return v === 'accepted' || v === 'tentative' || v === 'declined';
}

function fmtDate(d: Date, timeZone?: string): string {
  try {
    return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone });
  } catch {
    return d.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
  }
}

function fmtTime(d: Date, timeZone?: string, withZone = false): string {
  const opts: Intl.DateTimeFormatOptions = { hour: '2-digit', minute: '2-digit', timeZone };
  if (withZone) opts.timeZoneName = 'short';
  try {
    return d.toLocaleTimeString(undefined, opts);
  } catch {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  }
}

function countdown(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 1) return 'Starting now';
  if (min < 60) return `Starts in ${min} min`;
  const h = Math.floor(min / 60);
  if (h < 24) return `Starts in ${h} h ${min % 60} min`;
  const d = Math.floor(h / 24);
  return `Starts in ${d} day${d === 1 ? '' : 's'}${h % 24 ? ` ${h % 24} h` : ''}`;
}

function outlookCalendarUrl(m: RsvpData['meeting'], joinUrl: string): string | null {
  if (!m.scheduledAt || !m.endsAt) return null;
  const q = new URLSearchParams({
    path: '/calendar/action/compose',
    rru: 'addevent',
    subject: m.title,
    startdt: m.scheduledAt,
    enddt: m.endsAt,
    body: [m.description ?? '', `Join: ${joinUrl}`].filter(Boolean).join('\n\n'),
    location: m.location || joinUrl,
  });
  return `https://outlook.office.com/calendar/0/deeplink/compose?${q}`;
}

/**
 * Public page behind the Accept / Decline buttons in invitation emails.
 * The answer in the link (?r=) is recorded on open — one click from the
 * email — then the page shows the confirmation and meeting details, with a
 * Join button that opens shortly before the start.
 */
export function MeetingRsvpPage() {
  const { token = '' } = useParams<{ token: string }>();
  const [params, setParams] = useSearchParams();
  const [data, setData] = useState<RsvpData | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<RsvpResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const autoSubmitted = useRef(false);

  const endpoint = `${API_URL}/meetings/rsvp/${encodeURIComponent(token)}`;

  const answer = useCallback(
    async (response: RsvpResponse) => {
      setSaving(response);
      setError(null);
      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          credentials: 'omit',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ response }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'Could not save your answer.');
        setData(body as RsvpData);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not save your answer.');
      } finally {
        setSaving(null);
      }
    },
    [endpoint],
  );

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(endpoint, { credentials: 'omit' });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || 'This invitation link is not valid.');
        if (cancelled) return;
        const loaded = body as RsvpData;
        setData(loaded);

        // One click from the email: record the answer carried in the link.
        const wanted = params.get('r');
        const automated = (navigator as Navigator & { webdriver?: boolean }).webdriver === true;
        if (
          isResponse(wanted) &&
          !autoSubmitted.current &&
          !automated &&
          loaded.meeting.status !== 'cancelled' &&
          loaded.response !== wanted
        ) {
          autoSubmitted.current = true;
          await answer(wanted);
        }
        // Drop ?r= so a reload doesn't re-send it.
        if (wanted) {
          const next = new URLSearchParams(params);
          next.delete('r');
          setParams(next, { replace: true });
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Could not load invitation.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // Load once per token; `params` is read only for the initial answer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [endpoint]);

  useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const m = data?.meeting;
  const start = m?.scheduledAt ? new Date(m.scheduledAt) : null;
  const end = m?.endsAt ? new Date(m.endsAt) : null;
  const cancelledMeeting = m?.status === 'cancelled';
  const ended = m?.status === 'ended' || Boolean(end && end.getTime() < now);
  const live = !ended && (m?.status === 'live' || Boolean(start && start.getTime() <= now));
  const joinOpen = !ended && !cancelledMeeting && (live || Boolean(start && start.getTime() - now <= JOIN_EARLY_MS));
  // Only show the organizer's time when it actually differs from the viewer's
  // (different zone names can share the same offset, e.g. GMT+3).
  const showMeetingTz = Boolean(
    m?.timezone && start && fmtTime(start, m.timezone, true) !== fmtTime(start, undefined, true),
  );
  // The server returns the invitee's personal join link (with `?invite=`).
  const joinUrl = data
    ? data.meeting.joinUrl || `${window.location.origin}/join/${encodeURIComponent(data.meeting.roomId)}`
    : '';
  const joinPath = joinUrl ? joinUrl.replace(/^https?:\/\/[^/]+/, '') : '';
  const status = data?.response ? STATUS[data.response] : null;

  return (
    <div className="min-h-[100svh] bg-[#F4F7FB] px-4 py-8 sm:py-12">
      <div className="mx-auto w-full max-w-lg">
        <div className="mb-5 flex items-center justify-center">
          <img src="/auth/samtal-logo.png?v=4" alt="Samtal" className="h-8 w-auto" />
        </div>

        <div className="overflow-hidden rounded-2xl border border-[#E3E9F1] bg-white shadow-[0_8px_30px_rgba(15,23,42,0.06)]">
          {loading || (saving && !data?.response) ? (
            <div className="flex flex-col items-center gap-3 px-6 py-16 text-[13px] text-[#64748B]">
              <Loader2 className="size-6 animate-spin text-[#016BE6]" />
              {saving ? 'Saving your answer…' : 'Loading invitation…'}
            </div>
          ) : !data || !m ? (
            <div className="px-6 py-12 text-center">
              <p className="text-[15px] font-semibold text-[#151D2B]">Invitation unavailable</p>
              <p className="mt-1 text-[13px] text-[#64748B]">{error ?? 'This invitation link is not valid.'}</p>
            </div>
          ) : (
            <>
              {/* Answer banner */}
              {cancelledMeeting ? (
                <div className="flex items-center gap-3 border-b border-[#FDE2E2] bg-[#FEF2F2] px-6 py-5">
                  <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#FEE2E2] text-[#B91C1C]">
                    <X className="size-5" />
                  </span>
                  <div>
                    <p className="text-[15px] font-bold text-[#7F1D1D]">This meeting was cancelled</p>
                    <p className="text-[13px] text-[#991B1B]">No action is needed.</p>
                  </div>
                </div>
              ) : status ? (
                <div className="flex items-center gap-3 border-b border-[#EEF2F7] px-6 py-5">
                  <span className={cn('flex size-10 shrink-0 items-center justify-center rounded-full', status.ring)}>
                    <status.icon className="size-5" strokeWidth={2.5} />
                  </span>
                  <div className="min-w-0">
                    <p className="text-[16px] font-bold text-[#151D2B]">{status.title}</p>
                    <p className="text-[13px] text-[#64748B]">{status.body}</p>
                  </div>
                </div>
              ) : (
                <div className="border-b border-[#EEF2F7] px-6 py-5">
                  <p className="text-[16px] font-bold text-[#151D2B]">You’re invited</p>
                  <p className="text-[13px] text-[#64748B]">Let the organizer know if you can attend.</p>
                </div>
              )}

              {/* Meeting details */}
              <div className="px-6 py-5">
                <h1 className="text-[20px] font-bold leading-snug tracking-tight text-[#151D2B]">{m.title}</h1>

                <dl className="mt-4 space-y-3 text-[13px]">
                  {start ? (
                    <div className="flex gap-3">
                      <dt className="pt-0.5 text-[#94A3B8]">
                        <CalendarClock className="size-4" aria-label="When" />
                      </dt>
                      <dd className="text-[#334155]">
                        <span className="font-semibold text-[#151D2B]">{fmtDate(start)}</span>
                        <br />
                        {fmtTime(start)}
                        {end ? ` – ${fmtTime(end, undefined, true)}` : ''}
                        {m.duration ? <span className="text-[#94A3B8]"> · {m.duration} min</span> : null}
                        {showMeetingTz ? (
                          <span className="block text-[12px] text-[#94A3B8]">
                            {fmtTime(start, m.timezone!)}
                            {end ? ` – ${fmtTime(end, m.timezone!, true)}` : ''} organizer’s time
                          </span>
                        ) : null}
                      </dd>
                    </div>
                  ) : null}
                  <div className="flex gap-3">
                    <dt className="pt-0.5 text-[#94A3B8]">
                      <User className="size-4" aria-label="Organizer" />
                    </dt>
                    <dd className="text-[#334155]">
                      Organized by <span className="font-semibold text-[#151D2B]">{m.hostName}</span>
                    </dd>
                  </div>
                  <div className="flex gap-3">
                    <dt className="pt-0.5 text-[#94A3B8]">
                      {m.location ? <MapPin className="size-4" aria-label="Where" /> : <Video className="size-4" aria-label="Where" />}
                    </dt>
                    <dd className="text-[#334155]">{m.location || 'Samtal video meeting'}</dd>
                  </div>
                </dl>

                {m.description ? (
                  <p className="mt-4 whitespace-pre-line rounded-xl bg-[#F8FAFC] px-4 py-3 text-[13px] leading-relaxed text-[#475569]">
                    {m.description}
                  </p>
                ) : null}

                {/* Join / timing */}
                {!cancelledMeeting && data.response !== 'declined' ? (
                  <div className="mt-5 rounded-xl border border-[#E3E9F1] p-4">
                    {ended ? (
                      <p className="flex items-center gap-2 text-[13px] text-[#64748B]">
                        <Clock className="size-4" /> This meeting has ended.
                      </p>
                    ) : (
                      <>
                        <p
                          className={cn(
                            'flex items-center gap-2 text-[13px] font-semibold',
                            live ? 'text-[#DC2626]' : 'text-[#334155]',
                          )}
                        >
                          {live ? (
                            <span className="size-2 animate-pulse rounded-full bg-[#EF4444]" />
                          ) : (
                            <Clock className="size-4 text-[#94A3B8]" />
                          )}
                          {live ? 'Happening now' : start ? countdown(start.getTime() - now) : 'Waiting for the host'}
                        </p>
                        {joinOpen ? (
                          <Link
                            to={joinPath}
                            className="mt-3 inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-[#016BE6] text-[14px] font-semibold text-white hover:bg-[#0159C7]"
                          >
                            <Video className="size-4" /> Join meeting
                          </Link>
                        ) : (
                          <>
                            <button
                              type="button"
                              disabled
                              className="mt-3 inline-flex h-11 w-full cursor-not-allowed items-center justify-center gap-2 rounded-xl bg-[#E8EEF6] text-[14px] font-semibold text-[#94A3B8]"
                            >
                              <Video className="size-4" /> Join meeting
                            </button>
                            <p className="mt-1.5 text-center text-[11px] text-[#94A3B8]">
                              Join opens 10 minutes before the start. Keep this page or the email.
                            </p>
                          </>
                        )}
                      </>
                    )}
                  </div>
                ) : null}

                {/* Add to calendar */}
                {!cancelledMeeting && !ended && data.response !== 'declined' && start ? (
                  <div className="mt-4 flex flex-wrap gap-2">
                    {m.googleCalendarUrl ? (
                      <a
                        href={m.googleCalendarUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#E1E7EE] px-3 text-[12px] font-semibold text-[#334155] hover:bg-[#F8FAFC]"
                      >
                        <CalendarPlus className="size-3.5" /> Google Calendar
                      </a>
                    ) : null}
                    {outlookCalendarUrl(m, joinUrl) ? (
                      <a
                        href={outlookCalendarUrl(m, joinUrl)!}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-[#E1E7EE] px-3 text-[12px] font-semibold text-[#334155] hover:bg-[#F8FAFC]"
                      >
                        <CalendarPlus className="size-3.5" /> Outlook Calendar
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </div>

              {/* Change answer */}
              {!cancelledMeeting && !ended ? (
                <div className="border-t border-[#EEF2F7] bg-[#FAFBFD] px-6 py-4">
                  <p className="mb-2 text-[12px] font-semibold text-[#64748B]">
                    {data.response ? 'Change your answer' : 'Will you attend?'}
                  </p>
                  <div className="grid grid-cols-2 gap-2" role="group" aria-label="Your answer">
                    {(
                      [
                        ['accepted', 'Accept', Check],
                        ['declined', 'Decline', X],
                      ] as const
                    ).map(([value, label, Icon]) => {
                      const selected = data.response === value;
                      return (
                        <button
                          key={value}
                          type="button"
                          disabled={saving !== null}
                          aria-pressed={selected}
                          onClick={() => void answer(value)}
                          className={cn(
                            'inline-flex h-10 items-center justify-center gap-1.5 rounded-xl border text-[13px] font-semibold transition disabled:opacity-60',
                            value === 'accepted'
                              ? selected
                                ? 'border-[#016BE6] bg-[#016BE6] text-white'
                                : 'border-[#016BE6] bg-white text-[#016BE6] hover:bg-[#F0F6FF]'
                              : selected
                                ? 'border-[#DC2626] bg-[#FEF2F2] text-[#DC2626]'
                                : 'border-[#FCA5A5] bg-white text-[#DC2626] hover:bg-[#FEF2F2]',
                          )}
                        >
                          {saving === value ? <Loader2 className="size-4 animate-spin" /> : <Icon className="size-4" />}
                          {label}
                        </button>
                      );
                    })}
                  </div>
                  {error ? (
                    <p role="alert" className="mt-2 text-[12px] text-[#DC2626]">
                      {error}
                    </p>
                  ) : null}
                </div>
              ) : null}
            </>
          )}
        </div>

        {data ? (
          <p className="mt-4 text-center text-[11px] text-[#94A3B8]">
            Responding as <span className="font-medium text-[#64748B]">{data.email}</span>
          </p>
        ) : null}
      </div>
    </div>
  );
}
