import { randomUUID } from 'crypto';
import { Types } from 'mongoose';
import { PaymentRequest, type IPaymentRequest } from '../../database/models/PaymentRequest.model';
import { Plan, type PlanKey } from '../../database/models/Plan.model';
import { Subscription } from '../../database/models/Subscription.model';
import { Invoice } from '../../database/models/Invoice.model';
import { WorkspaceMember } from '../../database/models/WorkspaceMember.model';
import { Workspace } from '../../database/models/Workspace.model';
import { User } from '../../database/models/User.model';
import { AppNotification } from '../../database/models/AppNotification.model';
import { storage } from '../../infrastructure/storage/local.storage';
import { logger } from '../../infrastructure/logging/logger';
import {
  AppError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../shared/errors/AppError';
import { publicFrontendUrl } from '../../config/env';
import { emailService } from '../auth/services/email.service';
import type { WorkspaceRole } from '../workspace/workspace.types';
import { planMonthlyPrice, markInvoicePaid, syncInvoiceForWorkspace } from './invoice.helpers';

/**
 * Manual payment verification.
 *
 *  1. A workspace admin uploads a payment receipt (image or PDF) for a plan
 *     upgrade or an issued invoice → request is `pending`.
 *  2. The workspace KEEPS its current plan (e.g. Free) while pending.
 *  3. A platform super_admin reviews the receipt and approves (plan activates,
 *     invoice marked paid) or rejects (reason shown to the customer).
 */

export const MAX_PROOF_BYTES = 5 * 1024 * 1024;

type ProofType = { mime: string; ext: string };

const PROOF_TYPES: Record<string, ProofType> = {
  'image/png': { mime: 'image/png', ext: 'png' },
  'image/jpeg': { mime: 'image/jpeg', ext: 'jpg' },
  'image/jpg': { mime: 'image/jpeg', ext: 'jpg' },
  'image/webp': { mime: 'image/webp', ext: 'webp' },
  'application/pdf': { mime: 'application/pdf', ext: 'pdf' },
};

/** Detect the real file type from its first bytes — never trust the client MIME. */
export function sniffProofType(buf: Buffer): ProofType | null {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return PROOF_TYPES['image/png']!;
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return PROOF_TYPES['image/jpeg']!;
  }
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return PROOF_TYPES['image/webp']!;
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return PROOF_TYPES['application/pdf']!;
  }
  return null;
}

export function decodeProofFile(file: unknown): { data: Buffer; type: ProofType; name: string } {
  const f = (file ?? {}) as { name?: unknown; mimeType?: unknown; dataBase64?: unknown };
  const raw = typeof f.dataBase64 === 'string' ? f.dataBase64.replace(/^data:[^;]+;base64,/, '') : '';
  if (!raw) throw new ValidationError('Attach your payment receipt (image or PDF).', 'PROOF_REQUIRED');
  // base64 inflates by 4/3 — reject oversize before decoding.
  if (raw.length > Math.ceil((MAX_PROOF_BYTES * 4) / 3) + 8) {
    throw new ValidationError('The receipt file must be 5 MB or smaller.', 'PROOF_TOO_LARGE');
  }
  const data = Buffer.from(raw, 'base64');
  if (data.length === 0) throw new ValidationError('The receipt file is empty.', 'PROOF_REQUIRED');
  if (data.length > MAX_PROOF_BYTES) {
    throw new ValidationError('The receipt file must be 5 MB or smaller.', 'PROOF_TOO_LARGE');
  }
  const type = sniffProofType(data);
  if (!type) {
    throw new ValidationError('Upload the receipt as a PNG, JPG, WEBP or PDF file.', 'PROOF_TYPE');
  }
  const declared = typeof f.mimeType === 'string' ? PROOF_TYPES[f.mimeType.toLowerCase()] : undefined;
  if (declared && declared.mime !== type.mime) {
    throw new ValidationError('The receipt file type does not match its contents.', 'PROOF_TYPE');
  }
  const name =
    (typeof f.name === 'string' ? f.name : '')
      .replace(/[\u0000-\u001f"\\/]+/g, '')
      .trim()
      .slice(0, 120) || `receipt.${type.ext}`;
  return { data, type, name };
}

type RequestLean = Pick<
  IPaymentRequest,
  | 'workspaceId'
  | 'requestedBy'
  | 'planKey'
  | 'invoiceId'
  | 'amount'
  | 'currency'
  | 'proofMime'
  | 'proofName'
  | 'proofBytes'
  | 'status'
  | 'reviewedBy'
  | 'reviewedAt'
  | 'reviewNote'
  | 'createdAt'
  | 'updatedAt'
> & { _id: unknown };

export function toPaymentRequestDto(r: RequestLean) {
  return {
    id: String(r._id),
    workspaceId: String(r.workspaceId),
    requestedBy: String(r.requestedBy),
    planKey: r.planKey,
    invoiceId: r.invoiceId ? String(r.invoiceId) : null,
    amount: r.amount,
    currency: r.currency,
    proof: { mimeType: r.proofMime, name: r.proofName, bytes: r.proofBytes },
    status: r.status,
    reviewedBy: r.reviewedBy ? String(r.reviewedBy) : null,
    reviewedAt: r.reviewedAt ? new Date(r.reviewedAt).toISOString() : null,
    reviewNote: r.reviewNote ?? '',
    createdAt: new Date(r.createdAt).toISOString(),
    updatedAt: new Date(r.updatedAt).toISOString(),
  };
}

async function workspaceAdminUsers(workspaceId: Types.ObjectId) {
  // Legacy rows may still carry role 'owner'.
  const filter: Record<string, unknown> = { workspaceId, status: 'active', role: { $in: ['owner', 'admin'] } };
  const rows = (await WorkspaceMember.find(filter).select('userId').lean()) as Array<{ userId: Types.ObjectId }>;
  const ids = rows.map((r) => r.userId);
  return User.find({ _id: { $in: ids } }).select('email name').lean();
}

async function notifyWorkspaceAdmins(
  workspaceId: Types.ObjectId,
  title: string,
  body: string,
): Promise<void> {
  try {
    const admins = await workspaceAdminUsers(workspaceId);
    await AppNotification.insertMany(
      admins.map((u) => ({
        userId: u._id,
        workspaceId,
        title,
        body,
        kind: 'workspace',
        href: '/app/billing',
      })),
    );
    const link = publicFrontendUrl('/app/billing');
    for (const u of admins) {
      if (!u.email) continue;
      void emailService
        .send({
          to: u.email,
          subject: title,
          text: `${body}\n\nOpen billing: ${link}\n\n— Samtal`,
          html: `<div style="font-family:Inter,Arial,sans-serif;max-width:560px;margin:0 auto;color:#0f172a"><h2 style="margin:0 0 8px">${escapeHtml(title)}</h2><p>${escapeHtml(body)}</p><p><a href="${link}" style="display:inline-block;background:#2563eb;color:#fff;padding:10px 16px;border-radius:8px;text-decoration:none">Open billing</a></p></div>`,
        })
        .catch((err: unknown) => logger.warn('Payment notification email failed', { err: String(err) }));
    }
  } catch (err) {
    logger.warn('Payment notification failed', { err: String(err), workspaceId: String(workspaceId) });
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function relKey(storageKey: string): string {
  return storageKey.replace(/^files\//, '');
}

export function createPaymentRequestsService() {
  return {
    /** Workspace admin submits a receipt. Plan is NOT changed here. */
    async submit(
      workspaceId: string,
      user: { id: string },
      actorRole: WorkspaceRole,
      input: { planKey?: unknown; invoiceId?: unknown; file?: unknown },
    ) {
      if (actorRole !== 'admin') throw new ForbiddenError('Only a workspace admin can submit a payment.');
      const ws = new Types.ObjectId(workspaceId);

      const existing = await PaymentRequest.findOne({ workspaceId: ws, status: 'pending' }).lean();
      if (existing) {
        throw new AppError(
          'A payment receipt is already waiting for verification. Cancel it first to submit a new one.',
          'PAYMENT_PENDING',
          409,
        );
      }

      const sub = await Subscription.findOne({ workspaceId: ws }).lean();
      if (!sub) throw new NotFoundError('Subscription');

      let planKey: PlanKey;
      let amount: number;
      let invoiceOid: Types.ObjectId | null = null;
      let currency = 'USD';

      if (input.invoiceId) {
        const invoiceId = String(input.invoiceId);
        if (!Types.ObjectId.isValid(invoiceId)) throw new NotFoundError('Invoice');
        const inv = await Invoice.findOne({ _id: invoiceId, workspaceId: ws }).lean();
        if (!inv) throw new NotFoundError('Invoice');
        if (inv.status !== 'issued') throw new ValidationError('This invoice is not awaiting payment.');
        if (inv.total <= 0) throw new ValidationError('This invoice has nothing to pay.');
        planKey = inv.planKey as PlanKey;
        amount = inv.total;
        currency = inv.currency || 'USD';
        invoiceOid = inv._id as Types.ObjectId;
      } else {
        const key = String(input.planKey ?? '') as PlanKey;
        const plan = await Plan.findOne({ key }).lean();
        if (!plan) throw new ValidationError('Choose a plan to upgrade to.');
        const currentPlan = await Plan.findOne({ key: sub.planKey }).lean();
        const currentPrice = planMonthlyPrice(sub.planKey, currentPlan?.monthlyPrice);
        const nextPrice = planMonthlyPrice(key, plan.monthlyPrice);
        if (nextPrice <= currentPrice && sub.status === 'active') {
          throw new ValidationError('Choose a higher plan than your current one. Downgrades do not need payment.');
        }
        planKey = key;
        amount = nextPrice;
      }

      const { data, type, name } = decodeProofFile(input.file);
      const storageKey = await storage.put(
        'files',
        `billing-proofs/${workspaceId}/${randomUUID()}.${type.ext}`,
        data,
      );

      try {
        const doc = await PaymentRequest.create({
          workspaceId: ws,
          requestedBy: new Types.ObjectId(user.id),
          planKey,
          invoiceId: invoiceOid,
          amount,
          currency,
          proofStorageKey: storageKey,
          proofMime: type.mime,
          proofName: name,
          proofBytes: data.length,
          status: 'pending',
        });
        logger.info('Payment receipt submitted', { workspaceId, planKey, amount, requestId: String(doc._id) });
        return toPaymentRequestDto(doc.toObject());
      } catch (err) {
        await storage.delete('files', relKey(storageKey)).catch(() => undefined);
        if ((err as { code?: number })?.code === 11000) {
          throw new AppError('A payment receipt is already waiting for verification.', 'PAYMENT_PENDING', 409);
        }
        throw err;
      }
    },

    async listForWorkspace(workspaceId: string) {
      const rows = await PaymentRequest.find({ workspaceId: new Types.ObjectId(workspaceId) })
        .sort({ createdAt: -1 })
        .limit(50)
        .lean();
      return { requests: rows.map(toPaymentRequestDto) };
    },

    async cancel(workspaceId: string, actorRole: WorkspaceRole, requestId: string) {
      if (actorRole !== 'admin') throw new ForbiddenError('Only a workspace admin can cancel a payment.');
      if (!Types.ObjectId.isValid(requestId)) throw new NotFoundError('Payment request');
      const doc = await PaymentRequest.findOneAndUpdate(
        { _id: requestId, workspaceId: new Types.ObjectId(workspaceId), status: 'pending' },
        { $set: { status: 'cancelled' } },
        { returnDocument: 'after' },
      ).lean();
      if (!doc) throw new NotFoundError('Pending payment request');
      return toPaymentRequestDto(doc);
    },

    /** Load receipt bytes. Caller must already have authorised the viewer. */
    async loadProof(requestId: string, workspaceId?: string) {
      if (!Types.ObjectId.isValid(requestId)) throw new NotFoundError('Payment request');
      const filter: Record<string, unknown> = { _id: requestId };
      if (workspaceId) filter.workspaceId = new Types.ObjectId(workspaceId);
      const doc = await PaymentRequest.findOne(filter).lean();
      if (!doc) throw new NotFoundError('Payment request');
      const data = await storage.get('files', relKey(doc.proofStorageKey)).catch(() => {
        throw new NotFoundError('Receipt file');
      });
      return { data, mime: doc.proofMime, name: doc.proofName };
    },

    // ── Platform super_admin ───────────────────────────────────────────────

    async listAll(q: { status?: string; page?: number; limit?: number }) {
      const filter: Record<string, unknown> = {};
      if (q.status && ['pending', 'approved', 'rejected', 'cancelled'].includes(q.status)) {
        filter.status = q.status;
      }
      const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
      const page = Math.max(q.page ?? 1, 1);
      const [rows, total, pendingCount] = await Promise.all([
        PaymentRequest.find(filter)
          .sort({ status: 1, createdAt: -1 })
          .skip((page - 1) * limit)
          .limit(limit)
          .lean(),
        PaymentRequest.countDocuments(filter),
        PaymentRequest.countDocuments({ status: 'pending' }),
      ]);
      const wsIds = [...new Set(rows.map((r) => String(r.workspaceId)))];
      const userIds = [...new Set(rows.flatMap((r) => [String(r.requestedBy), r.reviewedBy ? String(r.reviewedBy) : '']).filter(Boolean))];
      const [workspaces, users, subs] = await Promise.all([
        Workspace.find({ _id: { $in: wsIds } }).select('name').lean(),
        User.find({ _id: { $in: userIds } }).select('name email').lean(),
        Subscription.find({ workspaceId: { $in: wsIds } }).select('workspaceId planKey status').lean(),
      ]);
      const wsName = new Map(workspaces.map((w) => [String(w._id), w.name]));
      const userById = new Map(users.map((u) => [String(u._id), { name: u.name, email: u.email }]));
      const subByWs = new Map(subs.map((s) => [String(s.workspaceId), { planKey: s.planKey, status: s.status }]));
      return {
        total,
        pendingCount,
        page,
        limit,
        requests: rows.map((r) => ({
          ...toPaymentRequestDto(r),
          workspaceName: wsName.get(String(r.workspaceId)) ?? 'Workspace',
          currentPlan: subByWs.get(String(r.workspaceId)) ?? null,
          requester: userById.get(String(r.requestedBy)) ?? null,
          reviewer: r.reviewedBy ? userById.get(String(r.reviewedBy)) ?? null : null,
        })),
      };
    },

    async approve(
      requestId: string,
      reviewer: { id: string },
      applyPlanChange: (ws: string, key: PlanKey, opts: { resetPeriod: boolean }) => Promise<unknown>,
      note = '',
    ) {
      if (!Types.ObjectId.isValid(requestId)) throw new NotFoundError('Payment request');
      // Atomic claim so two reviewers cannot approve twice.
      const doc = await PaymentRequest.findOneAndUpdate(
        { _id: requestId, status: 'pending' },
        {
          $set: {
            status: 'approved',
            reviewedBy: new Types.ObjectId(reviewer.id),
            reviewedAt: new Date(),
            reviewNote: String(note ?? '').slice(0, 500),
          },
        },
        { returnDocument: 'after' },
      ).lean();
      if (!doc) throw new AppError('This payment request is no longer pending.', 'NOT_PENDING', 409);

      const ws = String(doc.workspaceId);
      try {
        if (doc.invoiceId) {
          await markInvoicePaid(String(doc.invoiceId));
          const sub = await Subscription.findOne({ workspaceId: doc.workspaceId }).lean();
          if (sub && (sub.status !== 'active' || sub.planKey !== doc.planKey)) {
            await applyPlanChange(ws, doc.planKey, { resetPeriod: false });
          }
        } else {
          await applyPlanChange(ws, doc.planKey, { resetPeriod: true });
          const inv = await syncInvoiceForWorkspace(ws);
          if (inv && inv.status === 'issued' && inv.total > 0) await markInvoicePaid(String(inv._id));
        }
      } catch (err) {
        // Roll the claim back so the request can be retried.
        await PaymentRequest.updateOne(
          { _id: doc._id },
          { $set: { status: 'pending', reviewedBy: null, reviewedAt: null } },
        );
        throw err;
      }

      const plan = await Plan.findOne({ key: doc.planKey }).select('name').lean();
      await notifyWorkspaceAdmins(
        doc.workspaceId,
        'Payment verified — plan activated',
        `Your payment of ${doc.currency} ${doc.amount} was verified. Your workspace is now on the ${plan?.name ?? doc.planKey} plan.`,
      );
      return toPaymentRequestDto(doc);
    },

    async reject(requestId: string, reviewer: { id: string }, reason: unknown) {
      const text = String(reason ?? '').trim().slice(0, 500);
      if (!text) throw new ValidationError('Give a reason so the customer knows what to fix.');
      if (!Types.ObjectId.isValid(requestId)) throw new NotFoundError('Payment request');
      const doc = await PaymentRequest.findOneAndUpdate(
        { _id: requestId, status: 'pending' },
        {
          $set: {
            status: 'rejected',
            reviewedBy: new Types.ObjectId(reviewer.id),
            reviewedAt: new Date(),
            reviewNote: text,
          },
        },
        { returnDocument: 'after' },
      ).lean();
      if (!doc) throw new AppError('This payment request is no longer pending.', 'NOT_PENDING', 409);
      await notifyWorkspaceAdmins(
        doc.workspaceId,
        'Payment receipt was not accepted',
        `Your payment receipt could not be verified: ${text}. Your plan has not changed. You can upload a new receipt from Billing.`,
      );
      return toPaymentRequestDto(doc);
    },
  };
}

export const paymentRequestsService = createPaymentRequestsService();
