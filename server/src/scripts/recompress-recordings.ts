/**
 * Shrink recordings made before the size improvements (e.g. "Meeting Test 33").
 *
 *   docker compose exec server node dist/scripts/recompress-recordings.js --dry-run
 *   docker compose exec server node dist/scripts/recompress-recordings.js
 *
 * Options:
 *   --dry-run        encode to a temp file and report sizes; change nothing
 *   --min-mb <n>     only recordings at least this big (default 5)
 *   --limit <n>      at most this many recordings (default: all)
 *   --id <recordingId>  just one recording
 *
 * Any recording still stored as WebM is converted to MP4 (so downloads open in
 * every player). An MP4 is re-encoded with the current settings and replaced
 * only if the result is at least 10% smaller. Runs one at a time (CPU-heavy) — run it
 * outside busy meeting hours.
 */
import { connectDB, disconnectDB } from '../database/db';
import { Recording } from '../database/models/Recording.model';
import { recordingsService } from '../modules/recordings/services/recordings.service';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

const mb = (n: number) => `${(n / 1024 / 1024).toFixed(1)} MB`;

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const minBytes = Number(arg('--min-mb') ?? 5) * 1024 * 1024;
  const limit = Number(arg('--limit') ?? 0);
  const one = arg('--id');

  await connectDB();
  const filter: Record<string, unknown> = one
    ? { recordingId: one }
    : {
        status: 'ready',
        $or: [
          // Any WebM left over is converted to MP4, whatever its size.
          { mimeType: { $ne: 'video/mp4' } },
          { optimizedAt: null, bytes: { $gte: minBytes } },
        ],
      };
  let query = Recording.find(filter).sort({ bytes: -1 }).select('_id recordingId title bytes');
  if (limit > 0) query = query.limit(limit);
  const rows = await query.lean();

  console.log(`${rows.length} recording(s) to check${dryRun ? ' (dry run — nothing will change)' : ''}\n`);
  let saved = 0;
  let converted = 0;
  for (const r of rows) {
    const started = Date.now();
    const res = await recordingsService.recompressRecording(String(r._id), { dryRun });
    const secs = Math.round((Date.now() - started) / 1000);
    const delta = res.after ? ` → ${mb(res.after)}` : '';
    console.log(`${res.status.padEnd(9)} ${r.title} (${r.recordingId}): ${mb(res.before)}${delta}  [${secs}s]`);
    if (res.status === 'smaller') saved += res.before - res.after;
    if (res.status === 'converted') converted++;
  }
  console.log(`\n${dryRun ? 'Would save' : 'Saved'} ${mb(saved)} in total.`);
  console.log(`${dryRun ? 'Would convert' : 'Converted'} ${converted} WebM recording(s) to MP4.`);
  await disconnectDB();
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
