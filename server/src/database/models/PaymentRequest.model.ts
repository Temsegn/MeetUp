import mongoose, { Document, Schema } from 'mongoose';
import type { PlanKey } from './Plan.model';

/**
 * Manual payment: a workspace admin uploads a payment receipt for a plan
 * upgrade (or an issued invoice). The workspace keeps its current plan until a
 * platform super_admin reviews the receipt and approves it.
 */
export type PaymentRequestStatus = 'pending' | 'approved' | 'rejected' | 'cancelled';

export interface IPaymentRequest extends Document {
  workspaceId: mongoose.Types.ObjectId;
  requestedBy: mongoose.Types.ObjectId;
  planKey: PlanKey;
  invoiceId: mongoose.Types.ObjectId | null;
  amount: number;
  currency: string;
  proofStorageKey: string;
  proofMime: string;
  proofName: string;
  proofBytes: number;
  status: PaymentRequestStatus;
  reviewedBy: mongoose.Types.ObjectId | null;
  reviewedAt: Date | null;
  reviewNote: string;
  createdAt: Date;
  updatedAt: Date;
}

const schema = new Schema<IPaymentRequest>(
  {
    workspaceId: { type: Schema.Types.ObjectId, ref: 'Workspace', required: true, index: true },
    requestedBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    planKey: { type: String, enum: ['free', 'pro', 'enterprise'], required: true },
    invoiceId: { type: Schema.Types.ObjectId, ref: 'Invoice', default: null },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, default: 'USD' },
    proofStorageKey: { type: String, required: true },
    proofMime: { type: String, required: true },
    proofName: { type: String, default: 'receipt' },
    proofBytes: { type: Number, required: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'cancelled'],
      default: 'pending',
      index: true,
    },
    reviewedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    reviewedAt: { type: Date, default: null },
    reviewNote: { type: String, default: '', maxlength: 500 },
  },
  { timestamps: true },
);

// At most one pending request per workspace.
schema.index(
  { workspaceId: 1 },
  { unique: true, partialFilterExpression: { status: 'pending' }, name: 'one_pending_per_workspace' },
);
schema.index({ status: 1, createdAt: -1 });

export const PaymentRequest = mongoose.model<IPaymentRequest>('PaymentRequest', schema);
