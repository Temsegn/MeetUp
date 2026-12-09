import { Types } from 'mongoose';
import { RefreshSession } from '../../../database/models/RefreshSession.model';
import { AppError } from '../../../shared/errors/AppError';

/**
 * Access-token guards shared by REST (authenticate) and Socket.IO auth.
 *
 *  - Account status: suspended / banned users are blocked everywhere.
 *  - Session liveness: an access token whose refresh session was revoked
 *    (logout, logout-all, password reset, suspension) stops working within
 *    SESSION_CACHE_TTL_MS instead of living out its full 15-minute TTL.
 *    Revocations made through auth.repository clear the cache immediately.
 */

export const ACCOUNT_SUSPENDED = 'ACCOUNT_SUSPENDED';

export class AccountSuspendedError extends AppError {
  constructor(status: 'suspended' | 'banned') {
    super(
      status === 'banned'
        ? 'This account has been banned.'
        : 'This account has been suspended. Contact support for help.',
      ACCOUNT_SUSPENDED,
      403,
      { accountStatus: status },
    );
  }
}

export function isAccountBlocked(user: { accountStatus?: string | null } | null | undefined): boolean {
  return user?.accountStatus === 'suspended' || user?.accountStatus === 'banned';
}

/** Throw when the account is suspended or banned. */
export function assertAccountActive(user: { accountStatus?: string | null } | null | undefined): void {
  if (isAccountBlocked(user)) {
    throw new AccountSuspendedError(user!.accountStatus as 'suspended' | 'banned');
  }
}

const SESSION_CACHE_TTL_MS = 30_000;
const MAX_ENTRIES = 10_000;
const cache = new Map<string, { at: number; active: boolean }>();

export function invalidateSessionCache(sessionId?: string): void {
  if (sessionId) cache.delete(sessionId);
  else cache.clear();
}

/** True when the refresh session behind an access token is still live. */
export async function isSessionActive(sessionId: string | undefined | null): Promise<boolean> {
  if (!sessionId || !Types.ObjectId.isValid(sessionId)) return false;
  const hit = cache.get(sessionId);
  if (hit && Date.now() - hit.at < SESSION_CACHE_TTL_MS) return hit.active;

  const exists = await RefreshSession.exists({
    _id: new Types.ObjectId(sessionId),
    revokedAt: null,
    expiresAt: { $gt: new Date() },
  });
  const active = Boolean(exists);
  if (cache.size >= MAX_ENTRIES) cache.clear();
  cache.set(sessionId, { at: Date.now(), active });
  return active;
}
