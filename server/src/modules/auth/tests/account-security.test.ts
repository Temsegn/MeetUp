/**
 * Account security: suspension enforcement, Google email verification,
 * and typed guest tokens.
 */
import assert from 'node:assert/strict';
import { describe, it, afterEach } from 'node:test';
import { AppError } from '../../../shared/errors/AppError';
import { makeStubDeps, seedUser, IP, UA } from './stub-deps';
import { createLoginService } from '../services/login.service';
import { createSessionService } from '../services/session.service';
import { assertAccountActive, isAccountBlocked } from '../services/session-check';
import { signGuestToken, verifyGuestToken } from '../security/guest-token';
import { tokenService } from '../services/token.service';

const ctx = { ip: IP, userAgent: UA };

function suspend(state: ReturnType<typeof makeStubDeps>['state'], userId: string, status: 'suspended' | 'banned') {
  const u = state.users.get(userId)!;
  state.users.set(userId, { ...u, accountStatus: status });
}

describe('account suspension', () => {
  it('blocks login for a suspended account without creating a session', async () => {
    const { deps, state } = makeStubDeps();
    const { user, password } = await seedUser(deps, { verified: true });
    suspend(state, user.id, 'suspended');

    await assert.rejects(
      createLoginService(deps).login({ email: user.email, password, rememberMe: false, ctx }),
      (err: unknown) => err instanceof AppError && err.code === 'ACCOUNT_SUSPENDED' && err.statusCode === 403,
    );
    assert.equal(state.sessions.size, 0);
  });

  it('blocks login for a banned account', async () => {
    const { deps, state } = makeStubDeps();
    const { user, password } = await seedUser(deps, { verified: true });
    suspend(state, user.id, 'banned');
    await assert.rejects(
      createLoginService(deps).login({ email: user.email, password, rememberMe: false, ctx }),
      (err: unknown) => err instanceof AppError && err.code === 'ACCOUNT_SUSPENDED',
    );
  });

  it('refuses to refresh a session once the account is suspended, and revokes it', async () => {
    const { deps, state } = makeStubDeps();
    const { user, password } = await seedUser(deps, { verified: true });
    const { session } = await createLoginService(deps).login({
      email: user.email, password, rememberMe: false, ctx,
    });
    suspend(state, user.id, 'suspended');

    await assert.rejects(
      createSessionService(deps).rotateSession({ refreshToken: session.refreshToken, ctx }),
      (err: unknown) => err instanceof AppError && err.code === 'ACCOUNT_SUSPENDED',
    );
    assert.ok(state.sessions.get(session.id)?.revokedAt, 'session should be revoked');
  });

  it('assertAccountActive passes active users and throws for blocked ones', () => {
    assert.equal(isAccountBlocked({ accountStatus: 'active' }), false);
    assert.doesNotThrow(() => assertAccountActive({ accountStatus: 'active' }));
    assert.throws(() => assertAccountActive({ accountStatus: 'suspended' }), /suspended/);
    assert.throws(() => assertAccountActive({ accountStatus: 'banned' }), /banned/);
  });
});

describe('guest tokens', () => {
  it('round-trips a guest token scoped to one room', () => {
    const token = signGuestToken({ userId: 'guest_abc', name: 'Ann', email: 'ann@example.com', roomId: 'room-1' });
    const parsed = verifyGuestToken(token);
    assert.ok(parsed);
    assert.equal(parsed.roomId, 'room-1');
    assert.equal(parsed.email, 'ann@example.com');
    assert.equal(parsed.type, 'guest');
  });

  it('a user access token is never accepted as a guest token, and vice versa', () => {
    const { accessToken } = tokenService.issueAccessToken('64b000000000000000000001', '64b000000000000000000002');
    assert.equal(verifyGuestToken(accessToken), null);

    const guest = signGuestToken({ userId: 'guest_x', name: 'G', email: 'g@example.com', roomId: 'r' });
    assert.throws(() => tokenService.verifyAccessToken(guest));
  });

  it('rejects a tampered guest token', () => {
    const token = signGuestToken({ userId: 'guest_abc', name: 'Ann', email: 'ann@example.com', roomId: 'room-1' });
    const [h, p, s] = token.split('.');
    const forged = JSON.parse(Buffer.from(p!, 'base64url').toString());
    forged.roomId = 'other-room';
    const tampered = `${h}.${Buffer.from(JSON.stringify(forged)).toString('base64url')}.${s}`;
    assert.equal(verifyGuestToken(tampered), null);
  });
});

describe('Google sign-in email verification', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function googleWith(profile: Record<string, unknown>) {
    process.env.GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID || 'test-client';
    process.env.GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET || 'test-secret';
    const { env } = await import('../../../config/env');
    (env as { GOOGLE_CLIENT_ID?: string }).GOOGLE_CLIENT_ID = 'test-client';
    (env as { GOOGLE_CLIENT_SECRET?: string }).GOOGLE_CLIENT_SECRET = 'test-secret';
    const { createGoogleAuthService } = await import('../services/google-auth.service');
    const { createOAuthState } = await import('../security/oauth-state');
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('oauth2.googleapis.com/token')) {
        return new Response(JSON.stringify({ access_token: 'g-token' }), { status: 200 });
      }
      return new Response(JSON.stringify(profile), { status: 200 });
    }) as typeof fetch;
    const state = createOAuthState();
    return { createGoogleAuthService, state };
  }

  it('refuses to link an existing account when Google says the email is NOT verified', async () => {
    const { deps, state: store } = makeStubDeps();
    await seedUser(deps, { email: 'victim@example.com', verified: true });
    const { createGoogleAuthService, state } = await googleWith({
      sub: 'attacker-sub',
      email: 'victim@example.com',
      email_verified: false,
    });

    await assert.rejects(
      createGoogleAuthService(deps).handleCallback('code', state, state, ctx),
      (err: unknown) => err instanceof AppError && err.code === 'GOOGLE_EMAIL_UNVERIFIED',
    );
    assert.equal(store.sessions.size, 0);
    const victim = [...store.users.values()].find((u) => u.email === 'victim@example.com')!;
    assert.equal(victim.googleId ?? null, null, 'googleId must not be linked');
  });
});
