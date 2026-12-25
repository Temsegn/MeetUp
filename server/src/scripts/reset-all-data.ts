/**
 * ONE-TIME CLEAN START: delete every record and every stored file, then
 * recreate the plans and the built-in accounts (dev-admin / dev-user).
 *
 * Without the flag it only shows what would be deleted:
 *   docker compose exec server node dist/scripts/reset-all-data.js
 * To really delete (cannot be undone):
 *   docker compose exec server node dist/scripts/reset-all-data.js --confirm-delete-everything
 *
 * Normal redeploys never run this: the server only creates/updates the
 * built-in accounts and keeps all other data.
 */
import fs from 'fs/promises';
import path from 'path';
import mongoose from 'mongoose';
import { connectDB, disconnectDB } from '../database/db';
import { seedPlans } from '../modules/workspace/org.bootstrap';
import { storage } from '../infrastructure/storage/local.storage';
import { ensureSeedAccounts, seedPassword } from '../database/seeds/seed-accounts';

const BUCKETS = ['recordings', 'photos', 'files'] as const;
const CONFIRM = '--confirm-delete-everything';

async function dirStats(dir: string): Promise<{ files: number; bytes: number }> {
  let files = 0;
  let bytes = 0;
  const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const s = await dirStats(p);
      files += s.files;
      bytes += s.bytes;
    } else {
      files += 1;
      bytes += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
    }
  }
  return { files, bytes };
}

/** Empty a folder but keep the folder itself (it may be a mounted volume). */
async function emptyDir(dir: string): Promise<void> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  await Promise.all(entries.map((name) => fs.rm(path.join(dir, name), { recursive: true, force: true })));
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

async function main() {
  const really = process.argv.includes(CONFIRM);
  await connectDB();
  const db = mongoose.connection.db;
  if (!db) throw new Error('No database connection');

  console.log(`Database: ${db.databaseName}`);
  const collections = await db.listCollections().toArray();
  for (const c of collections) {
    const n = await db.collection(c.name).countDocuments();
    console.log(`  ${c.name.padEnd(28)} ${n} record(s)`);
  }
  for (const b of BUCKETS) {
    const s = await dirStats(storage.dir(b));
    console.log(`  files/${b.padEnd(22)} ${s.files} file(s), ${mb(s.bytes)}  (${storage.dir(b)})`);
  }

  if (!really) {
    console.log(`\nNothing deleted. To delete ALL of the above, run again with ${CONFIRM}`);
    await disconnectDB();
    return;
  }

  console.log('\nDeleting everything…');
  await db.dropDatabase();
  for (const b of BUCKETS) await emptyDir(storage.dir(b));
  await storage.ensureBuckets();

  await seedPlans();
  const rows = await ensureSeedAccounts({ resetPasswords: true });
  console.log('Done. Fresh accounts:');
  for (const r of rows) console.log(`  ${r.email}  role=${r.platformRole}`);
  console.log(
    `Password: ${process.env.SEED_PASSWORD ? '(SEED_PASSWORD from .env)' : seedPassword()}`,
  );
  console.log('Restart the server afterwards: docker compose restart server');
  await disconnectDB();
}

main()
  .then(() => process.exit(0))
  .catch(async (err) => {
    console.error(err);
    await disconnectDB().catch(() => {});
    process.exit(1);
  });
