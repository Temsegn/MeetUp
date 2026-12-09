import { Types } from 'mongoose';
import { Plan } from '../../database/models/Plan.model';
import { Subscription } from '../../database/models/Subscription.model';
import { Invoice } from '../../database/models/Invoice.model';
import { ParticipantMinuteLog } from '../../database/models/ParticipantMinuteLog.model';
import { Meeting } from '../../database/models/Meeting.model';
import { PaymentRequest } from '../../database/models/PaymentRequest.model';
import { ForbiddenError, NotFoundError, ValidationError } from '../../shared/errors/AppError';
import type { WorkspaceRole } from '../workspace/workspace.types';
import type { PlanKey } from '../../database/models/Plan.model';
import { getWorkspaceUsageSnapshot, invalidateEntitlements } from './plan-limits';
import { toPaymentRequestDto } from './payment-requests.service';
import {
  getInvoiceForWorkspace,
  markInvoicePaid,
  planMonthlyPrice,
  syncInvoiceForWorkspace,
  toInvoiceDto,
} from './invoice.helpers';

/** The only place a workspace plan is activated. Exported for payment approval. */
export async function applyPlanChange(workspaceId: string, planKey: PlanKey, opts: { resetPeriod: boolean }) {
  const plan = await Plan.findOne({ key: planKey }).lean();
  if (!plan) throw new ValidationError('Unknown plan.');
  const now = new Date();
  const periodEnd = new Date(now);
  periodEnd.setMonth(periodEnd.getMonth() + 1);
  const sub = await Subscription.findOneAndUpdate(
    { workspaceId: new Types.ObjectId(workspaceId) },
    {
      $set: {
        planKey,
        status: 'active',
        participantMinutesIncluded: plan.includedParticipantMinutes,
        ...(opts.resetPeriod
          ? {
              currentPeriodStart: now,
              currentPeriodEnd: periodEnd,
              participantMinutesUsed: 0,
            }
          : {}),
      },
    },
    { returnDocument: 'after' },
  ).lean();
  if (!sub) throw new NotFoundError('Subscription');
  invalidateEntitlements(workspaceId);
  await syncInvoiceForWorkspace(workspaceId);
  return { subscription: sub, plan };
}

export function createBillingService() {
  return {
    async listPlans() {
      const plans = await Plan.find({}).sort({ includedParticipantMinutes: 1 }).lean();
      return plans.map((p) => ({
        key: p.key,
        name: p.name,
        monthlyPrice: p.monthlyPrice ?? 0,
        includedParticipantMinutes: p.includedParticipantMinutes,
        overageRatePerMinute: p.overageRatePerMinute,
        maxMembers: p.maxMembers,
        maxConcurrentMeetings: p.maxConcurrentMeetings,
        recordingStorageGb: p.recordingStorageGb,
        features: p.features,
      }));
    },

    async getPlan(workspaceId: string) {
      const sub = await Subscription.findOne({ workspaceId: new Types.ObjectId(workspaceId) }).lean();
      if (!sub) throw new NotFoundError('Subscription');
      const plan = await Plan.findOne({ key: sub.planKey }).lean();
      const [usage, pending, lastReviewed] = await Promise.all([
        getWorkspaceUsageSnapshot(workspaceId),
        PaymentRequest.findOne({ workspaceId: sub.workspaceId, status: 'pending' }).lean(),
        PaymentRequest.findOne({
          workspaceId: sub.workspaceId,
          status: { $in: ['approved', 'rejected'] },
        })
          .sort({ reviewedAt: -1 })
          .lean(),
      ]);
      return {
        usage,
        pendingRequest: pending ? toPaymentRequestDto(pending) : null,
        lastReviewedRequest: lastReviewed ? toPaymentRequestDto(lastReviewed) : null,
        subscription: {
          id: String(sub._id),
          workspaceId: String(sub.workspaceId),
          planKey: sub.planKey,
          status: sub.status,
          currentPeriodStart: sub.currentPeriodStart,
          currentPeriodEnd: sub.currentPeriodEnd,
          participantMinutesUsed: sub.participantMinutesUsed,
          participantMinutesIncluded: sub.participantMinutesIncluded,
        },
        plan: plan
          ? {
              key: plan.key,
              name: plan.name,
              monthlyPrice: plan.monthlyPrice ?? 0,
              includedParticipantMinutes: plan.includedParticipantMinutes,
              overageRatePerMinute: plan.overageRatePerMinute,
              maxMembers: plan.maxMembers,
              maxConcurrentMeetings: plan.maxConcurrentMeetings,
              recordingStorageGb: plan.recordingStorageGb,
              features: plan.features,
            }
          : null,
      };
    },

    async getUsage(workspaceId: string) {
      const sub = await Subscription.findOne({ workspaceId: new Types.ObjectId(workspaceId) }).lean();
      if (!sub) throw new NotFoundError('Subscription');
      const included = sub.participantMinutesIncluded;
      const used = sub.participantMinutesUsed;
      const overage = Math.max(0, used - included);

      const logs = await ParticipantMinuteLog.aggregate([
        {
          $match: {
            workspaceId: new Types.ObjectId(workspaceId),
            createdAt: { $gte: sub.currentPeriodStart, $lte: sub.currentPeriodEnd },
          },
        },
        {
          $group: {
            _id: { $dateToString: { format: '%Y-%m-%d', date: '$createdAt' } },
            participantMinutes: { $sum: '$participantMinutes' },
          },
        },
        { $sort: { _id: 1 } },
      ]);

      return {
        periodStart: sub.currentPeriodStart,
        periodEnd: sub.currentPeriodEnd,
        planKey: sub.planKey,
        included,
        used,
        remaining: Math.max(0, included - used),
        overage,
        byDay: logs.map((d) => ({ date: d._id as string, participantMinutes: d.participantMinutes as number })),
      };
    },

    async getUsageByMeeting(workspaceId: string) {
      const sub = await Subscription.findOne({ workspaceId: new Types.ObjectId(workspaceId) }).lean();
      if (!sub) throw new NotFoundError('Subscription');
      const rows = await ParticipantMinuteLog.aggregate([
        {
          $match: {
            workspaceId: new Types.ObjectId(workspaceId),
            createdAt: { $gte: sub.currentPeriodStart, $lte: sub.currentPeriodEnd },
          },
        },
        {
          $group: {
            _id: '$meetingId',
            participantMinutes: { $sum: '$participantMinutes' },
            durationSeconds: { $sum: '$durationSeconds' },
          },
        },
        { $sort: { participantMinutes: -1 } },
        { $limit: 50 },
      ]);

      const ids = rows.map((r) => r._id).filter(Boolean);
      const meetings = await Meeting.find({ _id: { $in: ids } }).lean();
      const byId = new Map(meetings.map((m) => [String(m._id), m]));

      return rows.map((r) => {
        const m = r._id ? byId.get(String(r._id)) : undefined;
        return {
          meetingId: r._id ? String(r._id) : null,
          title: m?.title || m?.roomId || 'Meeting',
          participantMinutes: r.participantMinutes as number,
          durationSeconds: r.durationSeconds as number,
        };
      });
    },

    async changePlan(workspaceId: string, actorRole: WorkspaceRole, planKey: PlanKey) {
      if (actorRole !== 'admin') throw new ForbiddenError('Only an admin can change the plan.');
      const plan = await Plan.findOne({ key: planKey }).lean();
      if (!plan) throw new ValidationError('Unknown plan.');
      const current = await Subscription.findOne({ workspaceId: new Types.ObjectId(workspaceId) }).lean();
      if (!current) throw new NotFoundError('Subscription');
      const currentPlan = await Plan.findOne({ key: current.planKey }).lean();
      const currentPrice = planMonthlyPrice(current.planKey, currentPlan?.monthlyPrice);
      const nextPrice = planMonthlyPrice(planKey, plan.monthlyPrice);
      if (nextPrice > currentPrice) {
        throw new ValidationError(
          'Upgrading to a paid plan requires a payment receipt. Upload it from Billing; your plan changes once it is verified.',
          'PAYMENT_REQUIRED',
        );
      }
      return applyPlanChange(workspaceId, planKey, { resetPeriod: false });
    },

    async addMinutes(workspaceId: string, minutes: number): Promise<void> {
      if (minutes <= 0) return;
      await Subscription.updateOne(
        { workspaceId: new Types.ObjectId(workspaceId) },
        { $inc: { participantMinutesUsed: minutes } },
      );
    },

    async listInvoices(workspaceId: string) {
      await syncInvoiceForWorkspace(workspaceId);
      const rows = await Invoice.find({ workspaceId: new Types.ObjectId(workspaceId) })
        .sort({ issuedAt: -1 })
        .exec();
      const invoices = await Promise.all(rows.map((row) => toInvoiceDto(row)));
      return { invoices };
    },

    async getInvoice(workspaceId: string, invoiceId: string) {
      await syncInvoiceForWorkspace(workspaceId);
      const inv = await getInvoiceForWorkspace(workspaceId, invoiceId);
      return toInvoiceDto(inv);
    },
  };
}

export const billingService = createBillingService();
