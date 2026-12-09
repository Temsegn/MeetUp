import express, { Express, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { createHash } from 'crypto';
import cookieParser from 'cookie-parser';
import compression from 'compression';
import { env, corsOrigins } from './config/env';
import { authRouter } from './modules/auth/auth.routes';
import { createGuestAuthRouter } from './modules/auth/guest-auth.routes';
import { meetingsRouter } from './modules/meetings/meetings.routes';
import { recordingsRouter } from './modules/recordings/recordings.routes';
import { meetingRsvpRouter } from './modules/meetings/rsvp/meeting-rsvp.routes';
import { adminRouter } from './modules/admin/admin.routes';
import { workspaceMeetingsRouter } from './modules/meetings/workspace-meetings.routes';
import { workspaceRoomsRouter } from './modules/rooms/workspace-rooms.routes';
import { workspaceTeamsRouter } from './modules/teams/workspace-teams.routes';
import { workspaceTemplatesRouter } from './modules/templates/workspace-templates.routes';
import { dashboardRouter } from './modules/dashboard/dashboard.routes';
import { calendarRouter } from './modules/calendar/calendar.routes';
import { messagesRouter } from './modules/messages/messages.routes';
import { reportsRouter } from './modules/reports/reports.routes';
import { workspaceRouter } from './modules/workspace/workspace.routes';
import { billingRouter } from './modules/billing/billing.routes';
import { logger } from './infrastructure/logging/logger';
import { metrics } from './infrastructure/metrics/metrics.service';
import { errorHandler } from './shared/middleware/error-handler';
import { workerManager } from './media/managers/worker-manager';
import { mediaEngine } from './media/media-engine';
import { isMongoConnected } from './database/db';
import { authenticate } from './modules/auth/middleware/authenticate.middleware';
import { requirePlatformAdmin } from './modules/admin/admin.middleware';
import { tokenService } from './modules/auth/services/token.service';
import { authRepository } from './modules/auth/auth.repository';
import type { AuthRequest } from './modules/auth/auth.types';

/** When this API process started (see /health/live). */
const PROCESS_STARTED_AT = new Date().toISOString();
/** Bump when realtime behaviour changes, so a deploy can be verified from outside. */
const SERVER_BUILD = 'meeting-notices-3';

/** Direct socket peer is this host (container healthcheck, local scrapers). */
function isLoopback(req: Request): boolean {
  const addr = req.socket.remoteAddress ?? '';
  const direct = addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
  // A proxied request (nginx) is never treated as loopback.
  return direct && !req.headers['x-forwarded-for'];
}

async function isPlatformAdminRequest(req: Request): Promise<boolean> {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return false;
  try {
    const payload = tokenService.verifyAccessToken(header.slice(7).trim());
    const user = await authRepository.findUserById(payload.userId);
    return Boolean(
      user &&
        user.accountStatus === 'active' &&
        (user.platformRole === 'admin' || user.platformRole === 'super_admin'),
    );
  } catch {
    return false;
  }
}

export const createApp = (): Express => {
  const app = express();

  // Nginx (client container / host reverse proxy) sets X-Forwarded-*.
  const trustProxy = env.TRUST_PROXY.trim();
  app.set('trust proxy', /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy === 'true' ? true : trustProxy);

  // ── Security headers ───────────────────────────────────────────────────────
  app.use(helmet());

  // ── Response compression ───────────────────────────────────────────────────
  // Compresses JSON, text, and other compressible API responses with gzip/deflate.
  // We explicitly skip video and image content-types — MP4s and JPEGs are already
  // compressed binaries; trying to gzip them wastes CPU with zero size benefit.
  app.use(
    compression({
      // Only compress when the response body is larger than 1 KB
      threshold: 1024,
      filter(req, res) {
        const type = res.getHeader('Content-Type');
        if (typeof type === 'string') {
          // Skip video streams, images, and binary attachments
          if (
            type.startsWith('video/') ||
            type.startsWith('image/') ||
            type.startsWith('audio/')
          ) {
            return false;
          }
        }
        // Use the default compression filter for everything else
        return compression.filter(req, res);
      },
    }),
  );

  // ── CORS ───────────────────────────────────────────────────────────────────
  app.use(cors({
    origin: (origin, cb) => {
      if (!origin) return cb(null, true);
      if (corsOrigins.includes('*') || corsOrigins.includes(origin)) {
        return cb(null, true);
      }
      cb(new Error(`CORS: Origin ${origin} not allowed`));
    },
    credentials: true,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  }));

  // ── Body parsing ───────────────────────────────────────────────────────────
  // Chat attachments (images/audio/short video) travel as base64 JSON — allow headroom.
  app.use(express.json({ limit: '8mb' }));
  app.use(express.urlencoded({ extended: true, limit: '8mb' }));
  // Required for reading the HttpOnly refresh cookie in auth routes.
  app.use(cookieParser());

  // ── Global rate limit ──────────────────────────────────────────────────────
  // Per signed-in session (hash of the bearer token) so users behind one
  // proxy/NAT don't share a budget; per client IP for anonymous traffic.
  // Video streaming issues many Range requests while seeking → exempt.
  const globalLimiter = rateLimit({
    windowMs: env.RATE_LIMIT_WINDOW_MS,
    limit: env.RATE_LIMIT_MAX,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      if (auth?.startsWith('Bearer ') && auth.length > 20) {
        return `t:${createHash('sha256').update(auth.slice(7)).digest('base64url').slice(0, 32)}`;
      }
      return `ip:${ipKeyGenerator(req.ip ?? '')}`;
    },
    skip: (req) =>
      req.method === 'OPTIONS' ||
      /^\/(health|metrics)(\/|$)/.test(req.path) ||
      /^\/recordings\/[^/]+\/(stream|poster)$/.test(req.path),
    message: { error: 'Too many requests — please try again later.', code: 'RATE_LIMITED' },
  });
  app.use(globalLimiter);

  // const authLimiter = rateLimit({
  //   windowMs:       15 * 60 * 1000,
  //   max:            env.AUTH_RATE_LIMIT_MAX,
  //   standardHeaders: true,
  //   legacyHeaders:  false,
  //   message: { error: 'Too many auth attempts — please try again later.' },
  // });

  // ── Health endpoints ───────────────────────────────────────────────────────

  /**
   * Liveness — always 200 if process is alive. `startedAt` and `build` let an
   * operator confirm a deploy actually restarted the API on new code.
   */
  app.get('/health/live', (_req, res) => {
    res.status(200).json({
      status: 'alive',
      timestamp: new Date().toISOString(),
      startedAt: PROCESS_STARTED_AT,
      build: SERVER_BUILD,
    });
  });

  /** Readiness — checks MongoDB + mediasoup workers. Details only for operators. */
  app.get('/health/ready', async (req: AuthRequest, res) => {
    const mongoOk = isMongoConnected();
    const workersOk = workerManager.hasHealthyWorkers();
    const workerInfo = workerManager.getHealthStatus();
    const announcedIp = (process.env.MEDIASOUP_ANNOUNCED_IP ?? '').trim();
    const announcedOk =
      !!announcedIp &&
      announcedIp !== '127.0.0.1' &&
      announcedIp !== '0.0.0.0' &&
      announcedIp !== 'localhost' &&
      announcedIp !== '::1';
    const turnConfigured = Boolean(process.env.TURN_URL?.trim());
    const ready = mongoOk && workersOk && announcedOk;

    // Public callers only learn up/down — never IPs, ports, TURN or worker info.
    if (!(isLoopback(req) || (await isPlatformAdminRequest(req)))) {
      res.status(ready ? 200 : 503).json({ status: ready ? 'ready' : 'not_ready' });
      return;
    }

    res.status(ready ? 200 : 503).json({
      status: ready ? 'ready' : 'not_ready',
      checks: {
        mongodb: mongoOk ? 'ok' : 'error',
        workers: workersOk ? 'ok' : 'error',
        announcedIp: announcedOk ? 'ok' : 'error',
      },
      webrtc: {
        announcedIp: announcedIp || null,
        listenIp: process.env.MEDIASOUP_LISTEN_IP ?? null,
        rtcPorts: `${process.env.MEDIASOUP_MIN_PORT ?? ''}-${process.env.MEDIASOUP_MAX_PORT ?? ''}`,
        turnConfigured,
        turnUrl: process.env.TURN_URL ? String(process.env.TURN_URL).replace(/:[^:@/]+@/, ':***@') : null,
      },
      workers: workerInfo,
      metrics: metrics.toJSON(),
      timestamp: new Date().toISOString(),
    });
  });

  /** Prometheus metrics scrape endpoint */
  app.get('/metrics', (req, res) => {
    // Scrapers authenticate with METRICS_TOKEN; without one, loopback only.
    const expected = env.METRICS_TOKEN?.trim();
    const auth = req.headers.authorization ?? '';
    const allowed = expected
      ? auth === `Bearer ${expected}`
      : isLoopback(req);
    if (!allowed) {
      res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
      return;
    }
    res.set('Content-Type', 'text/plain; version=0.0.4');
    res.send(metrics.toPrometheusText());
  });

  // ── Media observability endpoints ─────────────────────────────────────────

  /**
   * GET /media/stats
   * Returns per-room stats: participant count, transport/producer/consumer counts,
   * worker PID, and room age.
   * Useful for capacity planning and load monitoring.
   */
  app.get('/media/stats', authenticate, requirePlatformAdmin, async (_req, res) => {
    try {
      const [roomStats, workerStats] = await Promise.all([
        Promise.resolve(mediaEngine.getRoomStats()),
        mediaEngine.getWorkerStats(),
      ]);

      res.json({
        rooms: roomStats,
        workers: workerStats,
        summary: {
          activeRooms: metrics.activeRooms.get(),
          activeParticipants: metrics.activeParticipants.get(),
          activeProducers: metrics.activeProducers.get(),
          activeConsumers: metrics.activeConsumers.get(),
          activeTransports: metrics.activeTransports.get(),
          activeWorkers: metrics.activeWorkers.get(),
          iceDisconnects: metrics.iceDisconnects.get(),
          iceFailures: metrics.iceFailures.get(),
          dtlsFailures: metrics.dtlsFailures.get(),
          workerDeaths: metrics.workerDeaths.get(),
        },
        timestamp: new Date().toISOString(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('GET /media/stats error', { err: msg });
      res.status(500).json({ error: msg });
    }
  });

  /**
   * GET /media/diagnostics/:roomId/:participantId
   * Returns full media state for a single peer:
   *   transport ICE/DTLS state + bitrate, all producers, all consumers with layers.
   * Operator debugging — platform admins only (also blocked at nginx).
   */
  app.get('/media/diagnostics/:roomId/:participantId', authenticate, requirePlatformAdmin, async (req: Request, res: Response) => {
    const roomId = String(req.params['roomId'] ?? '');
    const participantId = String(req.params['participantId'] ?? '');
    try {
      const state = await mediaEngine.getPeerDiagnostics(roomId, participantId);
      if (!state) {
        return res.status(404).json({ error: 'Peer not found' });
      }
      res.json(state);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error('GET /media/diagnostics error', { err: msg });
      res.status(500).json({ error: msg });
    }
  });

  // ── Application routes ─────────────────────────────────────────────────────
  app.use('/auth', authRouter);
  app.use('/auth', createGuestAuthRouter());
  app.use('/workspaces', workspaceRouter);
  app.use('/billing', billingRouter);
  // Public, token-authorised RSVP links (before /meetings, which requires auth).
  app.use('/meetings/rsvp', meetingRsvpRouter);
  app.use('/meetings', meetingsRouter);
  app.use('/workspace-meetings', workspaceMeetingsRouter);
  app.use('/workspace-rooms', workspaceRoomsRouter);
  app.use('/workspace-teams', workspaceTeamsRouter);
  app.use('/workspace-templates', workspaceTemplatesRouter);
  app.use('/dashboard', dashboardRouter);
  app.use('/calendar', calendarRouter);
  app.use('/messages', messagesRouter);
  app.use('/reports', reportsRouter);
  app.use('/recordings', recordingsRouter);
  app.use('/admin', adminRouter);

  // ── 404 ────────────────────────────────────────────────────────────────────
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
  });

  // ── Global error handler ───────────────────────────────────────────────────
  app.use(errorHandler);

  return app;
};
