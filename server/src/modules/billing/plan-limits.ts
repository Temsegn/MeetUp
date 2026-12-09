import { Types } from 'mongoose';
import type { NextFunction, Response } from 'express';
import { DEFAULT_PLANS, Plan, type IPlanFeatures, type PlanKey } from '../../database/models/Plan.model';
import { Subscription } from '../../database/models/Subscription.model';
import { WorkspaceMember } from '../../database/models/WorkspaceMember.model';
import { WorkspaceInvite } from '../../database/models/WorkspaceInvite.model';
import { Meeting } from '../../database/models/Meeting.model';
import { Recording } from '../../database/models/Recording.model';
import { AppError } from '../../shared/errors/AppError';
import { mediaEngine } from '../../media/media-engine';
import type { AuthRequest } from '../auth/auth.types';

/**
 * Plan entitlements — enforced server-side (not display-only).
 *
 * A workspace whose subscription is cancelled / past_due falls back to the
 * Free limits until a super_admin approves a payment.
 */

export type PlanFeature = keyof IPlanFeatures;
export type PlanLimitKind = 'members' | 'concurrentMeetings' | 'recordingStorage' | 'minutes';

export type Entitlements = {
  planKey: PlanKey;
  planName: string;
  effectivePlanKey: PlanKey;
  maxMembers: number;
  maxConcurrentMeetings: number;
  recordingStorageBytes: number;
  includedMinutes: number;
  minutesUsed: number;
  /** Free plan has no overage billing — minutes are a hard cap. */
  hardMinuteCap: boolean;
  features: IPlanFeatures;
};

export class PlanLimitError extends AppError {
  constructor(message: string, details: { kind: PlanLimitKind | PlanFeature; limit?: number; current?: number; planKey: PlanKey }) {
    super(message, 'PLAN_LIMIT', 403, details);
  }
}

const GB = 1024 ** 3;
const CACHE_TTL_MS = 30_000;
const cache = new Map<string, { at: number; value: Entitlements }>();

/** Drop cached entitlements (call after any plan / subscription change). */
export function invalidateEntitlements(workspaceId?: string): void {
  if (workspaceId) cache.delete(String(workspaceId));
  else cache.clear();
}

function fallbackPlan(key: PlanKey) {
  return DEFAULT_PLANS.find((p) => p.key === key) ?? DEFAULT_PLANS[0]!;
}

export async function getWorkspaceEntitlements(workspaceId: string): Promise<Entitlements> {
  const key = String(workspaceId);
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;

  const sub = Types.ObjectId.isValid(key)
    ? await Subscription.findOne({ workspaceId: new Types.ObjectId(key) }).lean()
    : null;
  const planKey: PlanKey = (sub?.planKey as PlanKey) ?? 'free';
  const effectivePlanKey: PlanKey = sub && sub.status === 'active' ? planKey : 'free';
  const planDoc = (await Plan.findOne({ key: effectivePlanKey }).lean()) ?? fallbackPlan(effectivePlanKey);

  const value: Entitlements = {
    planKey,
    planName: planDoc.name,
    effectivePlanKey,
    maxMembers: planDoc.maxMembers,
    maxConcurrentMeetings: planDoc.maxConcurrentMeetings,
    recordingStorageBytes: Math.round(planDoc.recordingStorageGb * GB),
    includedMinutes: sub?.participantMinutesIncluded ?? planDoc.includedParticipantMinutes,
    minutesUsed: sub?.participantMinutesUsed ?? 0,
    hardMinuteCap: effectivePlanKey === 'free',
    features: {
      messages: planDoc.features?.messages ?? true,
      reports: planDoc.features?.reports ?? false,
      waitingRoom: planDoc.features?.waitingRoom ?? true,
      autoRecord: planDoc.features?.autoRecord ?? false,
    },
  };
  cache.set(key, { at: Date.now(), value });
  return value;
}

// ── Usage counters ───────────────────────────────────────────────────────────

export async function countSeats(workspaceId: string): Promise<number> {
  const ws = new Types.ObjectId(workspaceId);
  const now = new Date();
  const [members, invites] = await Promise.all([
    WorkspaceMember.countDocuments({ workspaceId: ws, status: 'active' }),
    WorkspaceInvite.countDocuments({
      workspaceId: ws,
      acceptedAt: null,
      revokedAt: null,
      expiresAt: { $gt: now },
    }),
  ]);
  return members + invites;
}

export async function countActiveMembers(workspaceId: string): Promise<number> {
  return WorkspaceMember.countDocuments({ workspaceId: new Types.ObjectId(workspaceId), status: 'active' });
}

/**
 * Meetings that are actually running right now: a media room with at least
 * one participant. (Meeting.status 'live' is set by the schedule window, so an
 * empty scheduled meeting must not use up the concurrency limit.)
 */
export async function countLiveMeetings(workspaceId: string, excludeRoomId?: string): Promise<number> {
  const occupied = mediaEngine
    .getRoomStats()
    .filter((r) => r.participantCount > 0 && r.roomId !== excludeRoomId)
    .map((r) => r.roomId);
  if (occupied.length === 0) return 0;
  return Meeting.countDocuments({
    workspaceId: new Types.ObjectId(workspaceId),
    roomId: { $in: occupied },
  });
}

export async function recordingBytesUsed(workspaceId: string): Promise<number> {
  const rows = await Recording.aggregate<{ total: number }>([
    { $match: { workspaceId: new Types.ObjectId(workspaceId) } },
    { $group: { _id: null, total: { $sum: '$bytes' } } },
  ]);
  return rows[0]?.total ?? 0;
}

export async function getWorkspaceUsageSnapshot(workspaceId: string) {
  const [ent, members, seats, liveMeetings, storageBytes] = await Promise.all([
    getWorkspaceEntitlements(workspaceId),
    countActiveMembers(workspaceId),
    countSeats(workspaceId),
    countLiveMeetings(workspaceId),
    recordingBytesUsed(workspaceId),
  ]);
  return {
    effectivePlanKey: ent.effectivePlanKey,
    members: { used: members, seatsUsed: seats, limit: ent.maxMembers },
    concurrentMeetings: { used: liveMeetings, limit: ent.maxConcurrentMeetings },
    recordingStorage: { usedBytes: storageBytes, limitBytes: ent.recordingStorageBytes },
    minutes: { used: ent.minutesUsed, included: ent.includedMinutes, hardCap: ent.hardMinuteCap },
    features: ent.features,
  };
}

// ── Assertions ───────────────────────────────────────────────────────────────

const UPGRADE_HINT = 'Upgrade your plan to continue.';

/**
 * Throw PlanLimitError when the action would exceed the workspace plan.
 *  - members:            `adding` seats (default 1) on top of members + pending invites
 *  - concurrentMeetings: one more running meeting (`excludeRoomId` = the room being joined)
 *  - recordingStorage:   `adding` bytes on top of stored recordings
 *  - minutes:            Free plan only — blocks once included minutes are used up
 */
export async function assertPlanLimit(
  workspaceId: string | null | undefined,
  kind: PlanLimitKind,
  opts: { adding?: number; excludeRoomId?: string; countPendingInvites?: boolean } = {},
): Promise<void> {
  if (!workspaceId || !Types.ObjectId.isValid(String(workspaceId))) return;
  const ws = String(workspaceId);
  const ent = await getWorkspaceEntitlements(ws);

  switch (kind) {
    case 'members': {
      const adding = opts.adding ?? 1;
      const current =
        opts.countPendingInvites === false ? await countActiveMembers(ws) : await countSeats(ws);
      if (current + adding > ent.maxMembers) {
        throw new PlanLimitError(
          `Your ${ent.planName} plan allows ${ent.maxMembers} members (including pending invites). ${UPGRADE_HINT}`,
          { kind, limit: ent.maxMembers, current, planKey: ent.effectivePlanKey },
        );
      }
      return;
    }
    case 'concurrentMeetings': {
      const current = await countLiveMeetings(ws, opts.excludeRoomId);
      if (current + 1 > ent.maxConcurrentMeetings) {
        throw new PlanLimitError(
          `Your ${ent.planName} plan allows ${ent.maxConcurrentMeetings} meeting(s) at the same time. ${UPGRADE_HINT}`,
          { kind, limit: ent.maxConcurrentMeetings, current, planKey: ent.effectivePlanKey },
        );
      }
      return;
    }
    case 'recordingStorage': {
      const adding = Math.max(0, opts.adding ?? 0);
      const current = await recordingBytesUsed(ws);
      if (current + adding > ent.recordingStorageBytes) {
        const gb = Math.round((ent.recordingStorageBytes / GB) * 10) / 10;
        throw new PlanLimitError(
          `Recording storage is full (${gb} GB on the ${ent.planName} plan). Delete old recordings or upgrade your plan.`,
          { kind, limit: ent.recordingStorageBytes, current, planKey: ent.effectivePlanKey },
        );
      }
      return;
    }
    case 'minutes': {
      if (!ent.hardMinuteCap) return;
      if (ent.minutesUsed >= ent.includedMinutes) {
        throw new PlanLimitError(
          `This workspace has used all ${ent.includedMinutes} meeting minutes included in the ${ent.planName} plan. ${UPGRADE_HINT}`,
          { kind, limit: ent.includedMinutes, current: ent.minutesUsed, planKey: ent.effectivePlanKey },
        );
      }
      return;
    }
  }
}

export async function planHasFeature(workspaceId: string | null | undefined, feature: PlanFeature): Promise<boolean> {
  if (!workspaceId || !Types.ObjectId.isValid(String(workspaceId))) return true;
  const ent = await getWorkspaceEntitlements(String(workspaceId));
  return Boolean(ent.features[feature]);
}

const FEATURE_LABEL: Record<PlanFeature, string> = {
  messages: 'Messages',
  reports: 'Reports',
  waitingRoom: 'Waiting room',
  autoRecord: 'Auto-recording',
};

export async function assertPlanFeature(workspaceId: string | null | undefined, feature: PlanFeature): Promise<void> {
  if (!workspaceId || !Types.ObjectId.isValid(String(workspaceId))) return;
  const ent = await getWorkspaceEntitlements(String(workspaceId));
  if (!ent.features[feature]) {
    throw new PlanLimitError(
      `${FEATURE_LABEL[feature]} is not included in the ${ent.planName} plan. ${UPGRADE_HINT}`,
      { kind: feature, planKey: ent.effectivePlanKey },
    );
  }
}

/** Express middleware — use after requireWorkspace(). */
export function requirePlanFeature(feature: PlanFeature) {
  return async (req: AuthRequest, _res: Response, next: NextFunction): Promise<void> => {
    try {
      await assertPlanFeature(req.workspaceId, feature);
      next();
    } catch (err) {
      next(err);
    }
  };
}
