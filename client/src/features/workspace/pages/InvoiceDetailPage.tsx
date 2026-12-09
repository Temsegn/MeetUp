import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../../../contexts/AuthContext';
import {
  workspaceService,
  type BillingInvoice,
  type PaymentRequest,
  type ProofFile,
} from '../../../services/workspace/workspace.service';
import { InvoiceDocument, money } from '../components/InvoiceDocument';
import { PaymentProofModal } from '../components/PaymentProofModal';
import { InvoiceDocSkeleton } from '../../admin/components/AdminUi';

export function InvoiceDetailPage() {
  const { invoiceId } = useParams<{ invoiceId: string }>();
  const navigate = useNavigate();
  const { activeWorkspace } = useAuth();
  const [invoice, setInvoice] = useState<BillingInvoice | null>(null);
  const [pending, setPending] = useState<PaymentRequest | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [proofOpen, setProofOpen] = useState(false);

  const isAdmin = activeWorkspace?.role === 'admin';

  useEffect(() => {
    if (!activeWorkspace?.workspaceId || !invoiceId) return;
    workspaceService
      .getInvoice(activeWorkspace.workspaceId, invoiceId)
      .then(setInvoice)
      .catch((err) => setError(err instanceof Error ? err.message : 'Invoice not found.'));
    workspaceService
      .getBillingPlan(activeWorkspace.workspaceId)
      .then((data) => setPending(data.pendingRequest ?? null))
      .catch(() => setPending(null));
  }, [activeWorkspace?.workspaceId, invoiceId]);

  /** Receipt goes to verification — the invoice is marked paid only after approval. */
  const submitProof = async (file: ProofFile) => {
    if (!activeWorkspace?.workspaceId || !invoiceId) return;
    setBusy(true);
    setError(null);
    try {
      const { request } = await workspaceService.submitPaymentRequest(activeWorkspace.workspaceId, {
        invoiceId,
        file,
      });
      setPending(request);
      setProofOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not submit the receipt.');
    } finally {
      setBusy(false);
    }
  };

  if (error && !invoice) {
    return (
      <div className="p-6">
        <p className="text-[13px] text-[#DC2626]">{error}</p>
        <button
          type="button"
          className="mt-3 text-[12px] font-semibold text-[#016BE6]"
          onClick={() => navigate('/app/billing')}
        >
          Back to billing
        </button>
      </div>
    );
  }

  if (!invoice) {
    return <InvoiceDocSkeleton />;
  }

  const pendingForThis = pending && pending.invoiceId === invoice.id;

  return (
    <div className="-mx-3.5 min-h-0 flex-1 overflow-y-auto bg-white px-3.5 py-4 sm:-mx-5 sm:px-5 md:-ml-6 md:px-6 lg:-mr-6">
      {error && !proofOpen ? <p className="mb-3 text-[12px] text-[#DC2626]">{error}</p> : null}
      {pending ? (
        <p className="mb-3 rounded-lg border border-[#FDE68A] bg-[#FFFBEB] px-3 py-2 text-[12px] text-[#92400E]" role="status">
          {pendingForThis
            ? 'Your payment receipt for this invoice is awaiting verification.'
            : `A payment receipt (${money(pending.amount, pending.currency)}) is already awaiting verification.`}
        </p>
      ) : null}
      <InvoiceDocument
        invoice={invoice}
        backTo="/app/billing"
        canPay={isAdmin && invoice.total > 0 && !pending}
        paying={busy}
        payLabel="Upload payment receipt"
        onPay={() => {
          setError(null);
          setProofOpen(true);
        }}
        onPrint={() => window.print()}
      />
      <PaymentProofModal
        open={proofOpen}
        title={`Pay ${invoice.number}`}
        amount={invoice.total}
        currency={invoice.currency}
        busy={busy}
        error={error}
        onClose={() => {
          setProofOpen(false);
          setError(null);
        }}
        onSubmit={submitProof}
      />
    </div>
  );
}
