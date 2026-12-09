import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, Download, FileText, XCircle } from 'lucide-react';
import { useAuth } from '../../../contexts/AuthContext';
import { getAccessToken } from '../../../services/auth/auth.service';
import { API_URL } from '../../../lib/apiUrl';
import { adminApi, type AdminPaymentRequest } from '../api/admin.service';
import {
  AdminPageHeader,
  AlertBanner,
  FilterChips,
  SAAS_CARD,
  SAAS_PRIMARY,
  SAAS_SECONDARY,
  StatusBadge,
  TableSkeleton,
} from '../components/AdminUi';
import { money, fmtDate } from '../../workspace/components/InvoiceDocument';

const FILTERS = [
  { key: 'pending', label: 'Pending' },
  { key: 'approved', label: 'Approved' },
  { key: 'rejected', label: 'Rejected' },
  { key: '', label: 'All' },
];

function planLabel(key: string): string {
  return key ? key.charAt(0).toUpperCase() + key.slice(1) : '—';
}

/** Fetch the receipt with the bearer token (it is never exposed via a URL). */
async function fetchProof(id: string): Promise<Blob> {
  const token = getAccessToken();
  const res = await fetch(`${API_URL}/admin/payment-requests/${id}/proof`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: 'include',
  });
  if (!res.ok) throw new Error('Could not load the receipt.');
  return res.blob();
}

/**
 * Super-admin queue: verify uploaded payment receipts. Approving activates the
 * requested plan; rejecting keeps the workspace on its current plan.
 */
export function AdminPaymentRequestsPage() {
  const { user } = useAuth();
  const isSuperAdmin = user?.platformRole === 'super_admin';
  const [status, setStatus] = useState('pending');
  const [rows, setRows] = useState<AdminPaymentRequest[]>([]);
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [selected, setSelected] = useState<AdminPaymentRequest | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await adminApi.listPaymentRequests({ status: status || undefined, limit: 100 });
      setRows(data.requests);
      setPendingCount(data.pendingCount);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load payment requests.');
    } finally {
      setLoading(false);
    }
  }, [status]);

  useEffect(() => {
    if (isSuperAdmin) void load();
  }, [isSuperAdmin, load]);

  if (!isSuperAdmin) {
    return (
      <div>
        <AdminPageHeader title="Payments" />
        <AlertBanner tone="info">Only a super admin can verify payments.</AlertBanner>
      </div>
    );
  }

  return (
    <div>
      <AdminPageHeader
        title="Payment verification"
        subtitle="Customers upload a receipt to upgrade. Their workspace stays on its current plan until you approve the payment here."
        breadcrumb={[{ label: 'Admin', to: '/admin' }, { label: 'Payments' }]}
      />

      {notice ? (
        <p className="mb-3 rounded-lg border border-[#BBF7D0] bg-[#F0FDF4] px-3 py-2 text-[12px] text-[#166534]" role="status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className="mb-3 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[12px] text-[#B91C1C]" role="alert">
          {error}
        </p>
      ) : null}

      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <FilterChips value={status} onChange={setStatus} options={FILTERS} />
        <p className="text-[12px] text-[#6F7B8C]">
          {pendingCount} pending {pendingCount === 1 ? 'request' : 'requests'}
        </p>
      </div>

      <div className={SAAS_CARD + ' overflow-hidden'}>
        {loading ? (
          <TableSkeleton cols={5} rows={5} />
        ) : rows.length === 0 ? (
          <p className="px-4 py-12 text-center text-[13px] text-[#6F7B8C]">
            {status === 'pending' ? 'No payments are waiting for verification.' : 'Nothing here yet.'}
          </p>
        ) : (
          <ul className="divide-y divide-[#F1F4F8]">
            {rows.map((r) => (
              <li key={r.id}>
                <button
                  type="button"
                  onClick={() => setSelected(r)}
                  className="flex w-full flex-col gap-2 px-4 py-3 text-left hover:bg-[#F8FAFC] sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0">
                    <p className="truncate text-[13px] font-semibold text-[#151D2B]">{r.workspaceName}</p>
                    <p className="truncate text-[11px] text-[#8A94A6]">
                      {r.requester ? `${r.requester.name} · ${r.requester.email}` : 'Unknown requester'} ·{' '}
                      {fmtDate(r.createdAt)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-3">
                    <span className="text-[12px] text-[#475569]">
                      {planLabel(r.currentPlan?.planKey ?? '')} → <b>{planLabel(r.planKey)}</b>
                    </span>
                    <span className="text-[12px] font-semibold text-[#151D2B]">{money(r.amount, r.currency)}</span>
                    <StatusBadge status={r.status} />
                  </div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {selected ? (
        <ReviewPanel
          request={selected}
          onClose={() => setSelected(null)}
          onDone={(msg) => {
            setSelected(null);
            setNotice(msg);
            void load();
          }}
        />
      ) : null}
    </div>
  );
}

function ReviewPanel({
  request,
  onClose,
  onDone,
}: {
  request: AdminPaymentRequest;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [proofError, setProofError] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [rejecting, setRejecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isPdf = request.proof.mimeType === 'application/pdf';

  useEffect(() => {
    let url: string | null = null;
    let cancelled = false;
    fetchProof(request.id)
      .then((blob) => {
        if (cancelled) return;
        // Re-type the blob from the server's verified type (never trust a sniffed one).
        url = URL.createObjectURL(new Blob([blob], { type: request.proof.mimeType }));
        setBlobUrl(url);
      })
      .catch((err) => !cancelled && setProofError(err instanceof Error ? err.message : 'Could not load receipt.'));
    return () => {
      cancelled = true;
      if (url) URL.revokeObjectURL(url);
    };
  }, [request.id, request.proof.mimeType]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const approve = async () => {
    setBusy(true);
    setError(null);
    try {
      await adminApi.approvePaymentRequest(request.id);
      onDone(`Approved. ${request.workspaceName} is now on ${planLabel(request.planKey)}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not approve.');
    } finally {
      setBusy(false);
    }
  };

  const reject = async () => {
    if (!reason.trim()) {
      setError('Give a reason so the customer knows what to fix.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await adminApi.rejectPaymentRequest(request.id, reason.trim());
      onDone(`Rejected. ${request.workspaceName} stays on its current plan.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not reject.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="review-title"
    >
      <div className="flex max-h-[94vh] w-full max-w-3xl flex-col overflow-hidden rounded-t-2xl bg-white shadow-xl sm:rounded-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-[#E8ECF1] px-5 py-4">
          <div className="min-w-0">
            <h2 id="review-title" className="truncate text-[16px] font-bold text-[#151D2B]">
              {request.workspaceName}
            </h2>
            <p className="mt-0.5 text-[12px] text-[#6F7B8C]">
              {planLabel(request.currentPlan?.planKey ?? '')} → {planLabel(request.planKey)} ·{' '}
              {money(request.amount, request.currency)}
              {request.invoiceId ? ' · invoice payment' : ' · plan upgrade'} · submitted {fmtDate(request.createdAt)}
            </p>
            <Link
              to={`/admin/workspaces/${request.workspaceId}`}
              className="mt-1 inline-block text-[11px] font-semibold text-[#016BE6]"
            >
              Open organization
            </Link>
          </div>
          <StatusBadge status={request.status} />
        </div>

        <div className="min-h-0 flex-1 overflow-auto bg-[#F8FAFC] p-4">
          {proofError ? (
            <p className="text-[12px] text-[#B91C1C]">{proofError}</p>
          ) : !blobUrl ? (
            <p className="text-[12px] text-[#6F7B8C]">Loading receipt…</p>
          ) : isPdf ? (
            // Browsers refuse to render PDFs in sandboxed frames, so open the
            // verified PDF in the browser's own viewer instead of embedding it.
            <div className="flex flex-col items-center gap-3 rounded-lg border border-[#E2E7ED] bg-white px-4 py-10 text-center">
              <FileText className="size-10 text-[#016BE6]" />
              <p className="text-[13px] font-semibold text-[#151D2B]">{request.proof.name}</p>
              <a
                href={blobUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={SAAS_PRIMARY}
              >
                Open PDF receipt
              </a>
            </div>
          ) : (
            <img src={blobUrl} alt="Payment receipt" className="mx-auto max-h-[60vh] rounded-lg object-contain" />
          )}
          {blobUrl ? (
            <a
              href={blobUrl}
              download={request.proof.name}
              className="mt-2 inline-flex items-center gap-1.5 text-[12px] font-semibold text-[#016BE6]"
            >
              {isPdf ? <FileText className="size-3.5" /> : <Download className="size-3.5" />} Download{' '}
              {request.proof.name}
            </a>
          ) : null}
        </div>

        <div className="border-t border-[#E8ECF1] px-5 py-4">
          {request.status !== 'pending' ? (
            <p className="text-[12px] text-[#475569]">
              {request.status === 'rejected' ? 'Rejected' : request.status === 'approved' ? 'Approved' : 'Cancelled'}
              {request.reviewedAt ? ` on ${fmtDate(request.reviewedAt)}` : ''}
              {request.reviewer ? ` by ${request.reviewer.name}` : ''}
              {request.reviewNote ? ` — ${request.reviewNote}` : ''}
            </p>
          ) : rejecting ? (
            <label className="block text-[12px] font-semibold text-[#334155]">
              Reason (shown to the customer)
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={500}
                rows={3}
                className="mt-1.5 w-full rounded-xl border border-[#E1E7EE] px-3 py-2 text-[13px] font-normal text-[#151D2B] focus:border-[#016BE6] focus:outline-none"
                placeholder="e.g. The amount on the receipt does not match the plan price."
              />
            </label>
          ) : null}
          {error ? (
            <p className="mt-2 text-[12px] text-[#B91C1C]" role="alert">
              {error}
            </p>
          ) : null}
          <div className="mt-3 flex flex-wrap justify-end gap-2">
            <button type="button" className={SAAS_SECONDARY} onClick={onClose} disabled={busy}>
              Close
            </button>
            {request.status === 'pending' ? (
              rejecting ? (
                <>
                  <button type="button" className={SAAS_SECONDARY} onClick={() => setRejecting(false)} disabled={busy}>
                    Back
                  </button>
                  <button
                    type="button"
                    onClick={() => void reject()}
                    disabled={busy}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl bg-[#DC2626] px-3.5 text-[12px] font-semibold text-white hover:bg-[#B91C1C] disabled:opacity-60"
                  >
                    <XCircle className="size-4" /> Reject payment
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => setRejecting(true)}
                    disabled={busy}
                    className="inline-flex h-9 items-center gap-1.5 rounded-xl border border-[#FECACA] px-3.5 text-[12px] font-semibold text-[#B91C1C] hover:bg-[#FEF2F2] disabled:opacity-60"
                  >
                    <XCircle className="size-4" /> Reject
                  </button>
                  <button type="button" className={SAAS_PRIMARY} onClick={() => void approve()} disabled={busy || !blobUrl}>
                    <CheckCircle2 className="size-4" /> {busy ? 'Approving…' : 'Approve & activate plan'}
                  </button>
                </>
              )
            ) : null}
          </div>
        </div>
      </div>
    </div>
  );
}
