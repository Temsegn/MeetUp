import { Socket } from 'socket.io';
import { tokenService } from '../../modules/auth/services/token.service';
import { verifyGuestToken } from '../../modules/auth/security/guest-token';
import { isAccountBlocked, isSessionActive } from '../../modules/auth/services/session-check';
import { User } from '../../database/models/User.model';
import { logger } from '../../infrastructure/logging/logger';
import { metrics } from '../../infrastructure/metrics/metrics.service';

/**
 * Socket.IO authentication middleware.
 *
 * Clients MUST send their JWT in the socket handshake:
 *   socket = io(URL, { auth: { token: 'Bearer eyJ...' } })
 *
 * On success: attaches socket.data.user = { userId, name, email }
 * On failure: calls next(new Error(...)) — connection is rejected
 */
export async function socketAuthMiddleware(
  socket: Socket,
  next: (err?: Error) => void,
): Promise<void> {
  try {
    const raw: unknown = socket.handshake.auth?.token;

    if (typeof raw !== 'string' || !raw) {
      metrics.authFailures.inc();
      return next(new Error('AUTH_REQUIRED: No token provided'));
    }

    const token = raw.startsWith('Bearer ') ? raw.slice(7) : raw;

    // Guest tokens: separate audience/type, scoped to one room.
    const guest = verifyGuestToken(token);
    if (guest) {
      const guestName = guest.name.trim() ? guest.name.trim().slice(0, 80) : 'Guest';
      const guestEmail = guest.email.trim().toLowerCase();
      socket.data.user = {
        userId: guest.userId,
        name: guestName,
        email: guestEmail,
        avatarUrl: null,
        avatarColor: null,
        isGuest: true,
        guestRoomId: guest.roomId,
        guestEmail,
      };
      return next();
    }

    // User access tokens: same issuer/audience/type checks as REST.
    let decoded: { userId: string; sessionId: string; iatMs?: number };
    try {
      decoded = tokenService.verifyAccessToken(token);
    } catch {
      metrics.authFailures.inc();
      return next(new Error('AUTH_INVALID: Invalid or expired token'));
    }

    const [user, sessionOk] = await Promise.all([
      User.findById(decoded.userId)
        .select('name email passwordChangedAt avatarUrl avatarColor accountStatus')
        .lean(),
      isSessionActive(decoded.sessionId),
    ]);
    if (!user) {
      metrics.authFailures.inc();
      return next(new Error('AUTH_INVALID: User not found'));
    }
    if (isAccountBlocked(user)) {
      metrics.authFailures.inc();
      return next(new Error('ACCOUNT_SUSPENDED: This account is suspended'));
    }
    if (!sessionOk) {
      metrics.authFailures.inc();
      return next(new Error('AUTH_INVALID: Session ended — please sign in again'));
    }

    // Reject access tokens issued before the user's last password change.
    // iatMs (millisecond precision) avoids same-second JWT collisions.
    if (
      typeof decoded.iatMs === 'number' &&
      user.passwordChangedAt &&
      decoded.iatMs < new Date(user.passwordChangedAt).getTime()
    ) {
      metrics.authFailures.inc();
      return next(new Error('AUTH_INVALID: Password changed — please sign in again'));
    }

    socket.data.user = {
      userId: decoded.userId,
      name:   user.name,
      email:  user.email,
      avatarUrl: user.avatarUrl ?? null,
      avatarColor: user.avatarColor ?? null,
      isGuest: false,
    };

    logger.debug('Socket authenticated', {
      socketId: socket.id,
      userId: decoded.userId,
    });

    next();
  } catch (err) {
    metrics.authFailures.inc();
    logger.error('Socket auth middleware error', { err });
    next(new Error('AUTH_ERROR: Internal authentication error'));
  }
}
