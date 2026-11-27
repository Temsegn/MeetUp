import { ConflictError } from '../../../shared/errors/AppError';
import { AuthDeps, authRepository } from '../auth.repository';
import { assertPasswordStrength } from './password.service';
import { hashPassword } from '../security/password-hasher';
import { generateSecureToken } from '../security/token-generator';
import { hashToken } from '../security/token-hasher';
import { EMAIL_VERIFICATION_TOKEN_TTL_SECONDS, normalizeEmail } from '../auth.constants';
import { emailService } from './email.service';
import { createSessionService } from './session.service';
import { verificationEmail } from '../templates/verification-email';
import { welcomeEmail } from '../templates/welcome-email';
import { DEFAULT_USER_SETTINGS, mergeSettings, RequestContext, UserRecord } from '../auth.types';
import { ensureWorkspaceForUser } from '../../workspace/org.bootstrap';

/**
 * Account registration.
 *
 * Responsibilities: normalize + uniqueness check (with a race-safe unique
 * index backstop), secure hashing, email-verification token issuance,
 * welcome/verification emails, and a temporary session (clients should
 * sign out and prompt email verification before full app access).
 */

export interface SignupResult {
  user: UserRecord;
  session: { id: string; refreshToken: string; rememberMe: boolean; expiresAt: Date };
}

const isDuplicateKeyError = (err: unknown): boolean => {
  const e = err as { code?: number };
  return e?.code === 11000;
};

function teamSizeToCapacity(teamSize: string): number {
  if (teamSize.includes('1000+') || teamSize.includes('201')) return 500;
  if (teamSize.includes('51')) return 200;
  if (teamSize.includes('11')) return 100;
  if (teamSize.includes('1')) return 50;
  return 100;
}

/** Creates/finds the user's workspace; returns its display name for emails. */
export type SignupWorkspaceBootstrap = (user: UserRecord) => Promise<{ organizationName?: string }>;

const defaultWorkspaceBootstrap: SignupWorkspaceBootstrap = async (user) => {
  const { workspaceId } = await ensureWorkspaceForUser(user);
  const { Workspace } = await import('../../../database/models/Workspace.model');
  const ws = await Workspace.findById(workspaceId).lean();
  return { organizationName: ws?.name ?? user.department?.trim() ?? undefined };
};

export function createSignupService(
  deps: AuthDeps = authRepository,
  bootstrapWorkspace: SignupWorkspaceBootstrap = defaultWorkspaceBootstrap,
) {
  const sessions = createSessionService(deps);

  return {
    async signup(input: {
      name: string;
      email: string;
      password: string;
      rememberMe: boolean;
      company?: string;
      teamSize?: string;
      ctx?: RequestContext;
    }): Promise<SignupResult> {
      const email = normalizeEmail(input.email);
      assertPasswordStrength(input.password);

      const existing = await deps.findUserByEmail(email);
      if (existing) {
        deps.audit({
          action: 'SIGNUP_DUPLICATE',
          email,
          ip: input.ctx?.ip,
          userAgent: input.ctx?.userAgent,
        });
        throw new ConflictError(
          'An account with this email already exists. Try signing in instead.'
        );
      }

      const passwordHash = await hashPassword(input.password);
      const company = (input.company ?? '').trim();
      const teamSize = (input.teamSize ?? '').trim();
      const settings = mergeSettings({
        ...DEFAULT_USER_SETTINGS,
        account: {
          ...DEFAULT_USER_SETTINGS.account,
          meetingCapacity: teamSize
            ? teamSizeToCapacity(teamSize)
            : DEFAULT_USER_SETTINGS.account.meetingCapacity,
        },
      });

      let user: UserRecord;
      try {
        user = await deps.createUser({
          name: input.name.trim(),
          email,
          passwordHash,
          authProvider: 'local',
          department: company,
          settings,
        });
      } catch (err: unknown) {
        if (isDuplicateKeyError(err)) {
          throw new ConflictError(
            'An account with this email already exists. Try signing in instead.'
          );
        }
        throw err;
      }

      const rawToken = generateSecureToken();
      await deps.createEmailVerificationToken({
        userId: user.id,
        tokenHash: hashToken(rawToken),
        expiresAt: new Date(Date.now() + EMAIL_VERIFICATION_TOKEN_TTL_SECONDS * 1000),
      });
      const { organizationName } = await bootstrapWorkspace(user);

      await safeSend(
        () => emailService.send({ to: user.email, ...verificationEmail(user, rawToken) }),
        'verification email',
        user.id
      );
      await safeSend(
        () =>
          emailService.send({
            to: user.email,
            ...welcomeEmail(user, { organizationName }),
          }),
        'welcome email',
        user.id
      );

      deps.audit({
        action: 'EMAIL_VERIFICATION_SENT',
        userId: user.id,
        ip: input.ctx?.ip,
        userAgent: input.ctx?.userAgent,
      });

      const { session, refreshToken } = await sessions.createSession({
        userId: user.id,
        rememberMe: input.rememberMe,
        ctx: input.ctx,
      });

      deps.audit({
        action: 'SIGNUP',
        userId: user.id,
        email: user.email,
        ip: input.ctx?.ip,
        userAgent: input.ctx?.userAgent,
      });

      return {
        user,
        session: {
          id: session.id,
          refreshToken,
          rememberMe: session.rememberMe,
          expiresAt: session.expiresAt,
        },
      };
    },
  };
}

async function safeSend(
  send: () => Promise<unknown>,
  label: string,
  userId: string
): Promise<void> {
  try {
    await send();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(`Failed to send ${label}`, {
      userId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}
