/**
 * Create or update the built-in accounts (see seed-accounts.ts) and reset
 * their passwords to SEED_PASSWORD. Deletes nothing.
 *
 *   npm run seed                                            (local)
 *   docker compose exec server node dist/database/seeds/seed.js   (server)
 *
 * The server also creates/updates these accounts on every start, but there
 * it keeps existing passwords. Run this to force the passwords back.
 */
import { connectDB, disconnectDB } from '../db';
import { seedPlans } from '../../modules/workspace/org.bootstrap';
import { ensureSeedAccounts, seedPassword } from './seed-accounts';

async function main(): Promise<void> {
  await connectDB();
  await seedPlans();

  console.log('\nSeeding accounts…');
  for (const row of await ensureSeedAccounts({ resetPasswords: true })) {
    console.log(
      `  ${row.created ? 'created' : 'updated'}  ${row.email}  role=${row.platformRole}  workspace=${row.workspaceId}  plan=${row.plan}`,
    );
  }
  console.log(
    `\nPassword for both: ${process.env.SEED_PASSWORD ? '(SEED_PASSWORD from .env)' : seedPassword()}\n`,
  );

  await disconnectDB();
}

main().catch(async (err) => {
  console.error('Seed failed:', err instanceof Error ? err.message : err);
  try {
    await disconnectDB();
  } catch {
    /* ignore */
  }
  process.exit(1);
});
