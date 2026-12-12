/**
 * Seed a production-like meeting into a THROWAWAY database (it is dropped first):
 * workspace owned by the host, a workspace meeting, an invited member who joins
 * late, and a guest invited by email. Prints JSON with tokens for the test.
 *
 *   cd server && MONGODB_URI=mongodb://localhost:27017/meet_e2e npx tsx ../e2e/seed-meeting.mts > ../e2e/.seed.json
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../server/src');
const uri = process.env.MONGODB_URI ?? '';
if (!/e2e|test|scratch/i.test(uri)) {
  console.error('Refusing to run: MONGODB_URI must name a throwaway database (contain e2e/test/scratch).');
  process.exit(1);
}

const mongoose = (await import(`${SRC}/../node_modules/mongoose/index.js`)).default;
const { User } = await import(`${SRC}/database/models/User.model.ts`);
const { Meeting } = await import(`${SRC}/database/models/Meeting.model.ts`);
const { MeetingParticipant } = await import(`${SRC}/database/models/MeetingParticipant.model.ts`);
const { WorkspaceMember } = await import(`${SRC}/database/models/WorkspaceMember.model.ts`);
const { seedPlans, ensureWorkspaceForUser } = await import(`${SRC}/modules/workspace/org.bootstrap.ts`);
const { createSessionService } = await import(`${SRC}/modules/auth/services/session.service.ts`);
const { createMeetingJoinToken } = await import(`${SRC}/modules/meetings/services/meeting-join-token.ts`);

await mongoose.connect(uri);
await mongoose.connection.db!.dropDatabase();
await seedPlans();

const mk = (name: string, email: string) =>
  User.create({ name, email, passwordHash: 'x', emailVerifiedAt: new Date(), accountStatus: 'active' });
const host = await mk('E2E Host', 'host@e2e.test');
const late = await mk('Late Member', 'late@e2e.test');
const { workspaceId } = await ensureWorkspaceForUser({ id: String(host._id), name: host.name });
await WorkspaceMember.create({ workspaceId, userId: late._id, role: 'member', status: 'active' });

const roomId = 'e2e-room-' + Date.now();
const m = await Meeting.create({
  roomId,
  title: 'E2E meeting',
  workspaceId,
  createdBy: host._id,
  createdByName: host.name,
  status: 'live',
  type: 'instant',
  guestEmails: ['guest@e2e.test'],
  settings: {
    waitingRoom: false,
    autoRecord: process.env.AUTO_RECORD === '1',
    joinBeforeHost: false,
    muteOnEntry: false,
  },
});
await MeetingParticipant.create({ meetingId: m._id, workspaceId, userId: late._id, name: late.name, email: late.email });

const sess = createSessionService();
const refresh = async (u: { _id: unknown }) =>
  (await sess.createSession({ userId: String(u._id), rememberMe: true })).refreshToken;
const invite = createMeetingJoinToken(String(m._id), 'guest@e2e.test', Math.floor(Date.now() / 1000) + 86400);
console.log(JSON.stringify({ roomId, invite, host: await refresh(host), late: await refresh(late), autoRecord: process.env.AUTO_RECORD === '1' }));
await mongoose.disconnect();
