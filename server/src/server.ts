import http from 'http';
import { Server as SocketIOServer } from 'socket.io';
import { createApp } from './app';
import { env, corsOrigins } from './config/env';
import { connectDB, disconnectDB } from './database/db';
import { mediaEngine } from './media/media-engine';
import { setupSocketServer } from './realtime/socket.server';
import { logger } from './infrastructure/logging/logger';
import { storage } from './infrastructure/storage/local.storage';
import { seedPlans } from './modules/workspace/org.bootstrap';
import { ensureSeedAccounts } from './database/seeds/seed-accounts';

let isShuttingDown = false;

const startServer = async () => {
  const app    = createApp();
  const server = http.createServer(app);

  const io = new SocketIOServer(server, {
    cors: {
      origin:      corsOrigins,
      methods:     ['GET', 'POST'],
      credentials: true,
    },
    // Whiteboard + DM call signaling / small payloads.
    maxHttpBufferSize: 8e6,
    // One missed pong behind nginx was dropping joins (ping timeout ~18s).
    // Still detect a dead socket within about 40s; the client announces
    // offline immediately so remotes do not wait on this timer.
    pingTimeout:  25_000,
    pingInterval: 15_000,
  });

  // Connect to MongoDB
  await connectDB();
  await seedPlans();
  // Built-in accounts: created if missing, updated if present, never deleted.
  // Existing passwords are kept (see database/seeds/seed-accounts.ts).
  await ensureSeedAccounts()
    .then((rows) =>
      logger.info('Seed accounts ready', {
        accounts: rows.map((r) => `${r.email}${r.created ? ' (created)' : ''}`),
      }),
    )
    .catch((err) =>
      logger.error('Seed accounts failed', { err: err instanceof Error ? err.message : String(err) }),
    );

  // Ensure storage/recordings, storage/photos, storage/files exist
  await storage.ensureBuckets();

  // Initialize MediaEngine (workers, router/transport wiring, stats collection)
  await mediaEngine.initialize(io);

  // Setup Socket.IO handlers
  setupSocketServer(io);

  // Surface broken mail config at boot (invitations depend on it).
  void import('./modules/auth/services/email.service').then(async ({ verifySmtp }) => {
    const r = await verifySmtp();
    if (r.ok) logger.info('SMTP login OK — invitation emails can be sent', { host: env.SMTP_HOST });
    else logger.error('SMTP NOT WORKING — invitation emails will FAIL', { error: r.error, fix: r.hint });
  });

  server.listen(env.PORT, () => {
    logger.info(`Server running on port ${env.PORT}`, {
      env: env.NODE_ENV,
      port: env.PORT,
      frontendUrl: env.FRONTEND_URL,
      googleRedirectUri: env.GOOGLE_REDIRECT_URI,
      cookieSecure: env.cookieSecure,
    });
    try {
      const callbackHost = new URL(env.GOOGLE_REDIRECT_URI).hostname;
      if (
        env.NODE_ENV === 'production' &&
        (callbackHost === 'localhost' || callbackHost === '127.0.0.1')
      ) {
        logger.error(
          'GOOGLE_REDIRECT_URI points at localhost while FRONTEND_URL is public. Google will return the browser to a different origin than the one that stored OAuth state.'
        );
      }
    } catch {
      logger.error('GOOGLE_REDIRECT_URI is not a valid URL');
    }
  });

  // ── Graceful shutdown ──────────────────────────────────────────────────────
  const gracefulShutdown = async (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;

    logger.info(`Received ${signal} — starting graceful shutdown`);

    // 1. Stop accepting new HTTP/WS connections
    server.close(() => logger.info('HTTP server closed'));

    // 2. Notify all connected clients before dropping connections
    io.emit('worker-died', { message: 'Server is restarting — please rejoin.' });

    // 3. Close all Socket.IO connections
    io.close(() => logger.info('Socket.IO server closed'));

    // 4. Brief pause for in-flight messages to drain
    await new Promise(r => setTimeout(r, 2_000));

    // 5. Shutdown media engine (routers → workers)
    await mediaEngine.shutdown();

    // 6. Disconnect database
    await disconnectDB();

    logger.info('Graceful shutdown complete — exiting');
    process.exit(0);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT',  () => gracefulShutdown('SIGINT'));

  process.on('uncaughtException', (err) => {
    logger.error('Uncaught exception', { err: err.message, stack: err.stack });
    if (!isShuttingDown) gracefulShutdown('uncaughtException');
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled promise rejection', { reason: String(reason) });
  });
};

startServer().catch((err) => {
  logger.error('Failed to start server', { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
