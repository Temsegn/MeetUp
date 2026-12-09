import jwt from 'jsonwebtoken';
import { env } from '../../../config/env';

/**
 * Guest meeting JWT — scoped to ONE room, issued only after the guest proved
 * their invitation with a personal join token. Distinct audience + type from
 * user access tokens, so neither can be used in place of the other.
 */

const ISSUER = 'meetspace';
const AUDIENCE = 'meetspace-guest';
export const GUEST_TOKEN_TTL_SECONDS = 4 * 60 * 60;

export interface GuestTokenPayload {
  type: 'guest';
  guest: true;
  userId: string;
  name: string;
  email: string;
  roomId: string;
  iatMs: number;
}

export function signGuestToken(input: { userId: string; name: string; email: string; roomId: string }): string {
  const payload: GuestTokenPayload = {
    type: 'guest',
    guest: true,
    userId: input.userId,
    name: input.name,
    email: input.email,
    roomId: input.roomId,
    iatMs: Date.now(),
  };
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: GUEST_TOKEN_TTL_SECONDS,
    issuer: ISSUER,
    audience: AUDIENCE,
  });
}

/** Returns the payload, or null on any signature / expiry / shape failure. */
export function verifyGuestToken(token: string): GuestTokenPayload | null {
  try {
    const d = jwt.verify(token, env.JWT_SECRET, { issuer: ISSUER, audience: AUDIENCE }) as jwt.JwtPayload &
      Partial<GuestTokenPayload>;
    if (
      d.type !== 'guest' ||
      d.guest !== true ||
      typeof d.userId !== 'string' ||
      !d.userId.startsWith('guest_') ||
      typeof d.roomId !== 'string' ||
      typeof d.email !== 'string'
    ) {
      return null;
    }
    return {
      type: 'guest',
      guest: true,
      userId: d.userId,
      name: typeof d.name === 'string' ? d.name : 'Guest',
      email: d.email,
      roomId: d.roomId,
      iatMs: typeof d.iatMs === 'number' ? d.iatMs : 0,
    };
  } catch {
    return null;
  }
}
