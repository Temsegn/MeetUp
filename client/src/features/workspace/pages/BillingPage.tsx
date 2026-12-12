import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Clock, CreditCard, XCircle } from 'lucide-react';
import { AppHeader } from '../../dashboard/components/AppHeader';
import { useAuth } from '../../../contexts/AuthContext';
import {
  workspaceService,
  type BillingInvoice,
  type BillingUsage,
  type PlanInfo,
  type BillingSubscription,
  type PaymentRequest,
  type PlanUsageSnapshot,
  type ProofFile,
} from '../../../services/workspace/workspace.service';
import { fmtDate, InvoiceStatusPill, money } from '../components/InvoiceDocument';
import { PaymentProofModal } from '../components/PaymentProofModal';
import { Bone, KpiRowSkeleton, SAAS_CARD, TableSkeleton } from '../../admin/components/AdminUi';

export function BillingPage() {
  const { activeWorkspace } = useAuth();
  const [plans, setPlans] = useState<PlanInfo[]>([]);
  const [subscription, setSubscription] = useState<BillingSubscription | null>(null);
  const [plan, setPlan] = useState<PlanInfo | null>(null);
  const [usage, setUsage] = useState<BillingUsage | null>(null);
  const [invoices, setInvoices] = useState<BillingInvoice[]>([]);
  const [limits, setLimits] = useState<PlanUsageSnapshot | null>(null);
  const [pendingRequest, setPendingRequest] = useState<PaymentRequest | null>(null);
  const [lastReviewed, setLastReviewed] = useState<PaymentRequest | null>(null);
  const [meetings, setMeetings] = useState<
    { meetingId: string | null; title: string; participantMinutes: number; durationSeconds: number }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [checkout, setCheckout] = useState<{ plan: PlanInfo } | null>(null);

  const isAdmin = activeWorkspace?.role === 'admin';

  const applyPlanData = (planData: Awaited<ReturnType<typeof workspaceService.getBillingPlan>>) => {
    setSubscription(planData.subscription);
    setPlan(planData.plan);
    setLimits(planData.usage ?? null);
    setPendingRequest(planData.pendingRequest ?? null);
    setLastReviewed(planData.lastReviewedRequest ?? null);
  };

  const load = async () => {
    if (!activeWorkspace?.workspaceId) {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [planList, planData, usageData, invoiceData, meetingData] = await Promise.all([
        workspaceService.listPlans(activeWorkspace.workspaceId),
        workspaceService.getBillingPlan(activeWorkspace.workspaceId),
        workspaceService.getBillingUsage(activeWorkspace.workspaceId),
        workspaceService.listInvoices(activeWorkspace.workspaceId),
        isAdmin
          ? workspaceService.getBillingUsageByMeeting(activeWorkspace.workspaceId)
          : Promise.resolve({ meetings: [] }),
      ]);
      setPlans(planList);
      applyPlanData(planData);
      setUsage(usageData);
      setInvoices(invoiceData.invoices);
      setMeetings(meetingData.meetings);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load billing.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeWorkspace?.workspaceId, isAdmin]);

  const currentPrice = plan?.monthlyPrice ?? 0;

  const startPlanChange = (next: PlanInfo) => {
    if (!activeWorkspace?.workspaceId || !isAdmin) return;
    setError(null);
    setMessage(null);
    if ((next.monthlyPrice ?? 0) > currentPrice) {
      if (pendingRequest) {
        setError('A payment receipt is already waiting for verification.');
        return;
      }
      setCheckout({ plan: next });
      return;
    }
    void applyDowngrade(next.key);
  };

  const applyDowngrade = async (planKey: 'free' | 'pro' | 'enterprise') => {
    if (!activeWorkspace?.workspaceId) return;
    setBusy(true);
    setError(null);
    try {
      const data = await workspaceService.changePlan(activeWorkspace.workspaceId, planKey);
      setSubscription(data.subscription);
      setPlan(data.plan);
      setMessage(`Plan updated to ${data.plan.name}.`);
      await refreshAfterChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not change plan.');
    } finally {
      setBusy(false);
    }
  };

  const refreshAfterChange = async () => {
    if (!activeWorkspace?.workspaceId) return;
    const [planData, usageData, invoiceData] = await Promise.all([
      workspaceService.getBillingPlan(activeWorkspace.workspaceId),
      workspaceService.getBillingUsage(activeWorkspace.workspaceId),
      workspaceService.listInvoices(activeWorkspace.workspaceId),
    ]);
    applyPlanData(planData);
    setUsage(usageData);
    setInvoices(invoiceData.invoices);
  };

  /** Upload the receipt. The plan does NOT change until a super admin verifies it. */
  const submitProof = async (file: ProofFile) => {
    if (!activeWorkspace?.workspaceId || !checkout) return;
    setBusy(true);
    setError(null);
    try {
      const { request } = await workspaceService.submitPaymentRequest(activeWorkspace.workspaceId, {
        planKey: checkout.plan.key,
        file,
      });
      setPendingRequest(request);
      setMessage(
        `Receipt submitted for ${checkout.plan.name}. We'll upgrade your workspace once the payment is verified.`,
      );
      setCheckout(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit the receipt.');
    } finally {
      setBusy(false);
    }
  };

  const cancelPending = async () => {
    if (!activeWorkspace?.workspaceId || !pendingRequest) return;
    setBusy(true);
    setError(null);
    try {
      await workspaceService.cancelPaymentRequest(activeWorkspace.workspaceId, pendingRequest.id);
      setPendingRequest(null);
      setMessage('Payment request cancelled.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not cancel the request.');
    } finally {
      setBusy(false);
    }
  };

  const planName = (key: string) => plans.find((p) => p.key === key)?.name ?? key;

  const usedPct = usage
    ? Math.min(100, Math.round((usage.used / Math.max(1, usage.included)) * 100))
    : 0;

  return (
    <div className="-mx-3.5 flex h-full min-h-0 flex-col bg-white sm:-mx-5 md:-ml-6 lg:-mr-6">
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        <div className="border-b border-[#E8ECF1] px-3.5 pt-3.5 pb-3 sm:px-5 md:pl-6 lg:pr-6">
          <AppHeader
            title="Billing & Plan"
            subtitle="Live participant-minute usage, plan, and invoices for this workspace."
          />
        </div>

        <div className="space-y-4 px-3.5 py-4 sm:px-5 md:px-6 lg:pr-6">
          {loading ? (
            <div className="space-y-4">
              <div className={SAAS_CARD + ' p-4'}>
                <Bone className="h-4 w-40" />
                <div className="mt-4">
                  <KpiRowSkeleton count={4} />
                </div>
                <Bone className="mt-4 h-2 w-full rounded-full" />
              </div>
              <div className="grid gap-3 lg:grid-cols-3">
                {Array.from({ length: 3 }).map((_, i) => (
                  <div key={i} className={SAAS_CARD + ' p-4'}>
                    <Bone className="h-4 w-24" />
                    <Bone className="mt-3 h-7 w-20" />
                    <Bone className="mt-3 h-3 w-full" />
                    <Bone className="mt-2 h-3 w-3/4" />
                    <Bone className="mt-4 h-9 w-full rounded-[14px]" />
                  </div>
                ))}
              </div>
              <div className={SAAS_CARD}>
                <div className="border-b border-[#E2E7ED] px-4 py-3">
                  <Bone className="h-4 w-28" />
                </div>
                <TableSkeleton cols={4} rows={4} />
              </div>
            </div>
          ) : null}
          {error && !checkout ? <p className="text-[12px] text-[#DC2626]">{error}</p> : null}
          {message ? <p className="text-[12px] text-[#059669]">{message}</p> : null}

          {!loading && pendingRequest ? (
            <section
              className="flex flex-col gap-3 rounded-xl border border-[#FDE68A] bg-[#FFFBEB] p-4 sm:flex-row sm:items-center sm:justify-between"
              role="status"
            >
              <div className="flex gap-2.5">
                <Clock className="mt-0.5 size-4 shrink-0 text-[#B45309]" />
                <div>
                  <p className="text-[13px] font-semibold text-[#78350F]">
                    Payment receipt submitted — awaiting verification
                  </p>
                  <p className="mt-0.5 text-[12px] text-[#92400E]">
                    {planName(pendingRequest.planKey)} · {money(pendingRequest.amount, pendingRequest.currency)} ·
                    sent {fmtDate(pendingRequest.createdAt)}. You stay on {plan?.name ?? 'your current plan'} until
                    it&apos;s approved.
                  </p>
                </div>
              </div>
              {isAdmin ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void cancelPending()}
                  className="h-8 shrink-0 rounded-lg border border-[#FCD34D] bg-white px-3 text-[12px] font-semibold text-[#92400E] hover:bg-[#FEF3C7] disabled:opacity-60"
                >
                  Cancel request
                </button>
              ) : null}
            </section>
          ) : null}

          {!loading && !pendingRequest && lastReviewed?.status === 'rejected' ? (
            <section className="flex gap-2.5 rounded-xl border border-[#FECACA] bg-[#FEF2F2] p-4" role="status">
              <XCircle className="mt-0.5 size-4 shrink-0 text-[#B91C1C]" />
              <div>
                <p className="text-[13px] font-semibold text-[#7F1D1D]">Your last payment receipt was not accepted</p>
                <p className="mt-0.5 text-[12px] text-[#991B1B]">
                  {lastReviewed.reviewNote || 'No reason given.'} Your plan has not changed — you can upload a new
                  receipt below.
                </p>
              </div>
            </section>
          ) : null}

          {!loading && usage ? (
            <section className="rounded-xl border border-[#E8ECF1] bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
              <div className="mb-3 flex items-center gap-2">
                <CreditCard className="size-4 text-[#016BE6]" />
                <h2 className="text-[13px] font-semibold text-[#151D2B]">
                  Current plan · {plan?.name ?? usage.planKey}
                </h2>
              </div>
              <div className="grid gap-3 sm:grid-cols-4">
                <Stat label="Used" value={`${usage.used}`} />
                <Stat label="Included" value={`${usage.included}`} />
                <Stat label="Remaining" value={`${usage.remaining}`} />
                <Stat label="Overage" value={`${usage.overage}`} />
              </div>
              <div className="mt-4 h-2 overflow-hidden rounded-full bg-[#E8EEF5]">
                <div className="h-full rounded-full bg-[#016BE6]" style={{ width: `${usedPct}%` }} />
              </div>
              <p className="mt-2 text-[11px] text-[#8A94A6]">
                Period {fmtDate(usage.periodStart)} – {fmtDate(usage.periodEnd)}
                {subscription ? ` · ${subscription.status}` : ''}
                {plan ? ` · ${money(plan.monthlyPrice ?? 0)} / month` : ''}
              </p>
            </section>
          ) : null}

          {!loading && limits ? (
            <section className="rounded-xl border border-[#E8ECF1] bg-white p-4 shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
              <h2 className="mb-3 text-[13px] font-semibold text-[#151D2B]">Plan limits</h2>
              <div className="grid gap-3 sm:grid-cols-3">
                <Meter
                  label="Members (incl. pending invites)"
                  used={limits.members.seatsUsed}
                  limit={limits.members.limit}
                  format={(n) => String(n)}
                />
                <Meter
                  label="Meetings running at once"
                  used={limits.concurrentMeetings.used}
                  limit={limits.concurrentMeetings.limit}
                  format={(n) => String(n)}
                />
                <Meter
                  label="Recording storage"
                  used={limits.recordingStorage.usedBytes}
                  limit={limits.recordingStorage.limitBytes}
                  format={formatGb}
                  overNote="New recordings are still saved. Upgrade your plan or delete old recordings."
                />
              </div>
              {limits.minutes.hardCap ? (
                <p className="mt-3 text-[11px] text-[#8A94A6]">
                  The Free plan stops new meetings once its {limits.minutes.included.toLocaleString()} included minutes
                  are used. Paid plans bill extra minutes instead.
                </p>
              ) : null}
            </section>
          ) : null}

          <section className="grid gap-3 lg:grid-cols-3">
            {plans.map((p) => {
              const active = plan?.key === p.key || usage?.planKey === p.key;
              const isUpgrade = (p.monthlyPrice ?? 0) > currentPrice;
              return (
                <div
                  key={p.key}
                  className={`rounded-xl border p-4 ${
                    active ? 'border-[#016BE6] bg-[#F8FBFF]' : 'border-[#E8ECF1] bg-white'
                  }`}
                >
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-[14px] font-bold text-[#151D2B]">{p.name}</h3>
                    {active ? (
                      <span className="rounded-full bg-[#016BE6] px-2 py-0.5 text-[10px] font-semibold text-white">
                        Current
                      </span>
                    ) : null}
                  </div>
                  <p className="text-[20px] font-bold text-[#151D2B]">
                    {(p.monthlyPrice ?? 0) > 0 ? money(p.monthlyPrice ?? 0) : 'Free'}
                    <span className="ml-1 text-[12px] font-medium text-[#6F7B8C]">/ month</span>
                  </p>
                  <p className="mt-1 text-[12px] text-[#6F7B8C]">
                    {p.includedParticipantMinutes.toLocaleString()} participant-min included
                  </p>
                  <ul className="mt-3 space-y-1 text-[11px] text-[#6F7B8C]">
                    <li>Up to {p.maxMembers} members</li>
                    <li>{p.maxConcurrentMeetings} concurrent meetings</li>
                    <li>{p.recordingStorageGb} GB recordings</li>
                    <li>Overage {money(p.overageRatePerMinute)} / min</li>
                  </ul>
                  {isAdmin && !active ? (
                    <button
                      type="button"
                      disabled={busy || (isUpgrade && Boolean(pendingRequest))}
                      onClick={() => startPlanChange(p)}
                      className="mt-4 h-9 w-full rounded-xl bg-[#016BE6] text-[12px] font-semibold text-white hover:bg-[#0056EF] disabled:opacity-60"
                    >
                      {isUpgrade
                        ? pendingRequest?.planKey === p.key
                          ? 'Awaiting verification'
                          : `Upgrade to ${p.name} · ${money(p.monthlyPrice ?? 0)}`
                        : `Switch to ${p.name}`}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </section>

          {isAdmin && meetings.length > 0 ? (
            <section className="overflow-hidden rounded-xl border border-[#E8ECF1] bg-white shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
              <div className="border-b border-[#F1F4F8] px-4 py-3">
                <h2 className="text-[13px] font-semibold text-[#151D2B]">Usage by meeting</h2>
              </div>
              <ul className="divide-y divide-[#F1F4F8]">
                {meetings.map((m) => (
                  <li key={m.meetingId ?? m.title} className="flex items-center justify-between gap-3 px-4 py-3">
                    <p className="truncate text-[12px] font-semibold text-[#151D2B]">{m.title}</p>
                    <p className="shrink-0 text-[12px] text-[#475569]">{m.participantMinutes} min</p>
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {!isAdmin ? (
            <p className="text-[12px] text-[#8A94A6]">Only a workspace admin can change the billing plan.</p>
          ) : null}

          <section className="overflow-hidden rounded-xl border border-[#E8ECF1] bg-white shadow-[0_1px_3px_rgba(15,23,42,0.04)]">
            <div className="border-b border-[#F1F4F8] px-4 py-3">
              <h2 className="text-[13px] font-semibold text-[#151D2B]">Invoices</h2>
            </div>
            {invoices.length === 0 && !loading ? (
              <p className="px-4 py-6 text-[12px] text-[#6F7B8C]">
                No invoices yet. One is created for the current billing period when a plan is active.
              </p>
            ) : (
              <ul className="divide-y divide-[#F1F4F8]">
                {invoices.map((inv) => (
                  <li key={inv.id}>
                    <Link
                      to={`/app/billing/invoices/${inv.id}`}
                      className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-[#F8FAFC]"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-[12px] font-semibold text-[#151D2B]">{inv.number}</p>
                        <p className="text-[11px] text-[#8A94A6]">
                          {fmtDate(inv.issuedAt)} · {fmtDate(inv.periodStart)} – {fmtDate(inv.periodEnd)}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <span className="text-[12px] font-semibold text-[#151D2B]">
                          {money(inv.total, inv.currency)}
                        </span>
                        <InvoiceStatusPill status={inv.status} />
                      </div>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>

      <PaymentProofModal
        open={Boolean(checkout)}
        title={checkout ? `Upgrade to ${checkout.plan.name}` : 'Upgrade plan'}
        amount={checkout?.plan.monthlyPrice ?? 0}
        currentPlanName={plan?.name}
        busy={busy}
        error={error}
        onClose={() => {
          setCheckout(null);
          setError(null);
        }}
        onSubmit={submitProof}
      />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-[#F1F4F8] bg-[#F8FAFC] px-3 py-2.5">
      <p className="text-[10px] font-semibold uppercase tracking-wide text-[#8A94A6]">{label}</p>
      <p className="mt-1 text-[16px] font-bold text-[#151D2B]">{value}</p>
    </div>
  );
}

function formatGb(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 10 ? `${Math.round(gb)} GB` : `${gb.toFixed(gb >= 1 ? 1 : 2)} GB`;
}

function Meter({
  label,
  used,
  limit,
  format,
  overNote,
}: {
  label: string;
  used: number;
  limit: number;
  format: (n: number) => string;
  /** Extra line shown when usage is over the limit. */
  overNote?: string;
}) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  const over = limit > 0 && used > limit;
  const tone = pct >= 100 ? 'bg-[#DC2626]' : pct >= 80 ? 'bg-[#D97706]' : 'bg-[#016BE6]';
  return (
    <div
      className={`rounded-lg border px-3 py-2.5 ${over ? 'border-[#FCA5A5] bg-[#FEF2F2]' : 'border-[#F1F4F8] bg-[#F8FAFC]'}`}
    >
      <p className="text-[10px] font-semibold uppercase tracking-wide text-[#8A94A6]">{label}</p>
      <p className={`mt-1 text-[14px] font-bold ${over ? 'text-[#B91C1C]' : 'text-[#151D2B]'}`}>
        {format(used)} <span className="text-[12px] font-medium text-[#6F7B8C]">/ {format(limit)}</span>
      </p>
      <div
        className="mt-2 h-1.5 overflow-hidden rounded-full bg-[#E8EEF5]"
        role="progressbar"
        aria-label={label}
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${pct}%` }} />
      </div>
      {over ? (
        <p className="mt-1.5 text-[11px] font-medium text-[#B91C1C]">
          Over limit by {format(used - limit)}.{overNote ? ` ${overNote}` : ''}
        </p>
      ) : null}
    </div>
  );
}
