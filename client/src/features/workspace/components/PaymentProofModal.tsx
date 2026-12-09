import { useEffect, useRef, useState } from 'react';
import { FileText, ShieldCheck, Upload, X } from 'lucide-react';
import type { ProofFile } from '../../../services/workspace/workspace.service';
import { money } from './InvoiceDocument';

const MAX_BYTES = 5 * 1024 * 1024;
const ACCEPT = 'image/png,image/jpeg,image/webp,application/pdf';
const ALLOWED = new Set(['image/png', 'image/jpeg', 'image/webp', 'application/pdf']);

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read the file.'));
    reader.onload = () => {
      const result = String(reader.result ?? '');
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Manual payment: the admin uploads a receipt (image or PDF). Nothing changes
 * on the workspace until a Samtal super admin verifies it.
 */
export function PaymentProofModal({
  open,
  title,
  amount,
  currency = 'USD',
  currentPlanName,
  busy,
  error,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  amount: number;
  currency?: string;
  currentPlanName?: string;
  busy?: boolean;
  error?: string | null;
  onClose: () => void;
  onSubmit: (file: ProofFile) => Promise<void> | void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) {
      setFile(null);
      setLocalError(null);
    }
  }, [open]);

  useEffect(() => {
    if (!file || !file.type.startsWith('image/')) {
      setPreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, busy, onClose]);

  if (!open) return null;

  const pick = (f: File | null | undefined) => {
    setLocalError(null);
    if (!f) return;
    if (!ALLOWED.has(f.type)) {
      setLocalError('Upload the receipt as a PNG, JPG, WEBP or PDF file.');
      return;
    }
    if (f.size > MAX_BYTES) {
      setLocalError('The receipt file must be 5 MB or smaller.');
      return;
    }
    setFile(f);
  };

  const submit = async () => {
    if (!file) {
      setLocalError('Choose your payment receipt first.');
      return;
    }
    try {
      const dataBase64 = await readAsBase64(file);
      await onSubmit({ name: file.name, mimeType: file.type, dataBase64 });
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : 'Could not upload the receipt.');
    }
  };

  const shownError = localError || error;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="payment-proof-title"
    >
      <div className="max-h-[92vh] w-full max-w-[460px] overflow-y-auto rounded-t-2xl bg-white p-5 shadow-xl sm:rounded-2xl">
        <div className="mb-4 flex items-start justify-between gap-3">
          <div>
            <h2 id="payment-proof-title" className="text-[16px] font-bold text-[#151D2B]">
              {title}
            </h2>
            <p className="mt-0.5 text-[12px] text-[#6F7B8C]">
              Amount due: <span className="font-semibold text-[#151D2B]">{money(amount, currency)}</span>
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="inline-flex size-8 items-center justify-center rounded-lg text-[#6F7B8C] hover:bg-[#F1F4F8]"
            aria-label="Close"
          >
            <X className="size-4" />
          </button>
        </div>

        <div className="mb-4 flex gap-2.5 rounded-xl border border-[#DBEAFE] bg-[#F5F9FF] p-3 text-[12px] leading-snug text-[#1E3A8A]">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" />
          <p>
            Upload the receipt for your payment. Our team verifies it, then your plan is upgraded.
            {currentPlanName ? ` Until then you stay on ${currentPlanName}.` : ''}
          </p>
        </div>

        <input
          ref={inputRef}
          type="file"
          accept={ACCEPT}
          className="hidden"
          onChange={(e) => {
            pick(e.target.files?.[0]);
            e.target.value = '';
          }}
        />

        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            pick(e.dataTransfer.files?.[0]);
          }}
          className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-[#CBD5E1] bg-[#F8FAFC] px-4 py-6 text-center hover:border-[#016BE6] hover:bg-[#F5F9FF] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[#016BE6]"
        >
          {file ? (
            previewUrl ? (
              <img src={previewUrl} alt="Receipt preview" className="max-h-48 rounded-lg object-contain" />
            ) : (
              <FileText className="size-8 text-[#016BE6]" />
            )
          ) : (
            <Upload className="size-6 text-[#016BE6]" />
          )}
          <span className="text-[13px] font-semibold text-[#151D2B]">
            {file ? file.name : 'Choose receipt or drop it here'}
          </span>
          <span className="text-[11px] text-[#6F7B8C]">
            {file ? `${formatBytes(file.size)} · click to replace` : 'PNG, JPG, WEBP or PDF · up to 5 MB'}
          </span>
        </button>

        {shownError ? (
          <p className="mt-3 rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3 py-2 text-[12px] text-[#B91C1C]" role="alert">
            {shownError}
          </p>
        ) : null}

        <div className="mt-5 flex gap-2">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="h-10 flex-1 rounded-xl border border-[#E2E7ED] text-[13px] font-semibold text-[#475569] hover:bg-[#F8FAFC] disabled:opacity-60"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void submit()}
            disabled={busy || !file}
            className="h-10 flex-1 rounded-xl bg-[#016BE6] text-[13px] font-semibold text-white hover:bg-[#0056EF] disabled:opacity-60"
          >
            {busy ? 'Uploading…' : 'Submit for verification'}
          </button>
        </div>
      </div>
    </div>
  );
}
