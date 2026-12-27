import { User, DEFAULT_USER_SETTINGS, type PlatformRole } from '../models/User.model';
import { Workspace } from '../models/Workspace.model';
import { Subscription } from '../models/Subscription.model';
import { ensureWorkspaceForUser } from '../../modules/workspace/org.bootstrap';
import { hashPassword } from '../../modules/auth/security/password-hasher';
import { syncInvoiceForWorkspace } from '../../modules/billing/invoice.helpers';

/**
 * The built-in accounts. They are only created/updated when the seed is run
 * by hand (npm run seed, or dist/database/seeds/seed.js) — never on server
 * start or rebuild. Seeding never deletes data.
 */
export const SEED_ACCOUNTS: ReadonlyArray<{
  name: string;
  email: string;
  platformRole: PlatformRole;
  workspaceName: string;
}> = [
  {
    name: 'Habib',
    email: 'habib@gmail.com',
    platformRole: 'super_admin',
    workspaceName: "Habib's workspace",
  },
  {
    name: 'Tom',
    email: 'tom@gmail.com',
    platformRole: 'none',
    workspaceName: "Tom's workspace",
  },
];

/** Password for new seed accounts. Set SEED_PASSWORD in server/.env to change it. */
export function seedPassword(): string {
  return process.env.SEED_PASSWORD?.trim() || 'samtal123';
}

export type SeededAccount = {
  email: string;
  platformRole: PlatformRole;
  workspaceId: string;
  plan: string;
  created: boolean;
};

/**
 * Create or update every seed account (and its workspace).
 * - Missing account: created with seedPassword(), verified and active.
 * - Existing account: role, status and workspace name are brought in line
 *   with the list above (the workspace name is only set on creation). The password is left alone (so a password changed
 *   in the app survives a redeploy) unless `resetPasswords` is true.
 */
export async function ensureSeedAccounts(
  opts: { resetPasswords?: boolean } = {},
): Promise<SeededAccount[]> {
  const passwordHash = await hashPassword(seedPassword());
  const out: SeededAccount[] = [];

  for (const account of SEED_ACCOUNTS) {
    const role = account.platformRole === 'super_admin' ? 'Super Admin' : 'Admin';
    const existing = await User.findOne({ email: account.email });
    const user = existing
      ? await User.findByIdAndUpdate(
          existing._id,
          {
            $set: {
              platformRole: account.platformRole,
              accountStatus: 'active',
              emailVerifiedAt: existing.emailVerifiedAt ?? new Date(),
              'settings.account.role': role,
              ...(opts.resetPasswords
                ? {
                    name: account.name,
                    passwordHash,
                    authProvider: 'local',
                    mustChangePassword: false,
                    passwordChangedAt: new Date(),
                  }
                : {}),
            },
          },
          { returnDocument: 'after' },
        )
      : await User.create({
          name: account.name,
          email: account.email,
          passwordHash,
          authProvider: 'local',
          platformRole: account.platformRole,
          accountStatus: 'active',
          mustChangePassword: false,
          emailVerifiedAt: new Date(),
          settings: {
            ...DEFAULT_USER_SETTINGS,
            account: {
              ...DEFAULT_USER_SETTINGS.account,
              plan: 'Free',
              role,
              meetingCapacity: 5,
            },
          },
        });

    if (!user) throw new Error(`Failed to seed ${account.email}`);

    const membership = await ensureWorkspaceForUser({
      id: String(user._id),
      name: user.name,
      department: user.department,
    });
    if (!existing) {
      await Workspace.updateOne(
        { _id: membership.workspaceId },
        { $set: { email: account.email, name: account.workspaceName } },
      );
      await syncInvoiceForWorkspace(membership.workspaceId);
    }
    const sub = await Subscription.findOne({ workspaceId: membership.workspaceId }).lean();

    out.push({
      email: account.email,
      platformRole: account.platformRole,
      workspaceId: membership.workspaceId,
      plan: sub?.planKey ?? 'free',
      created: !existing,
    });
  }
  return out;
}
