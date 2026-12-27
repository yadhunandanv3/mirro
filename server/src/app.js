import cors from 'cors';
import express from 'express';
import path from 'node:path';
import helmet from 'helmet';
import { toErrorBody } from '@mirro/shared/errors';
import { createRealtimeGatewayClient } from './clients/realtimeGatewayClient.js';
import { createRealtimeNotifier } from './clients/realtimeNotifier.js';
import { createRequireAuth, createRequireBoardRole, createRequireWorkspaceAccess } from './middleware/auth.js';
import { errorHandler, notFoundHandler } from './middleware/errors.js';
import { requestLogger } from './middleware/requestLogger.js';
import { createLimiters, csrfGuard } from './middleware/security.js';
import { createAuthRouter } from './routes/auth.js';
import { createBoardRouter } from './routes/boards.js';
import { createEvalRouter } from './routes/eval.js';
import { createObjectsRouter } from './routes/objects.js';
import { compressedStatic } from './lib/staticCompression.js';
import { createHealthRouter } from './routes/health.js';
import { createShareRouter } from './routes/share.js';
import { createWorkspaceRouter } from './routes/workspaces.js';
import { createAiRouters } from './routes/ai.js';
import { createCommentRouters } from './routes/comments.js';
import { createNotificationsRouter } from './routes/notifications.js';
import { createVersionsRouter } from './routes/versions.js';
import { createCommentService } from './services/commentService.js';
import { createNotificationService } from './services/notificationService.js';
import { createVersionService } from './services/versionService.js';
import { createAiService } from './services/aiService.js';
import { createAuthService } from './services/authService.js';
import { createBoardService } from './services/boardService.js';
import { createEvalService } from './services/evalService.js';
import { createShareService } from './services/shareService.js';
import { createWorkspaceService } from './services/workspaceService.js';

/**
 * Build the Express app. Dependencies are injected so tests can run without real infrastructure:
 *   config  - result of parseServerConfig()
 *   probes  - { database(), realtime(), worker() } each returning a status object
 *   logger  - object with info/warn/error
 *   db      - mysql2 pool. When omitted (Phase 0 style tests, or the database/JWT secret is not configured)
 *             only /api/health is served and every other /api route answers 503.
 *   limits  - optional per-limiter overrides for tests
 */
export function createApp({ config, probes, logger, version, db, limits, notifier, gateway }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);
  app.locals.db = db;

  app.use(requestLogger(logger));
  // When this process also serves the built client, the page may connect to its own origin plus the listed ones (the realtime WebSocket).
  app.use(
    helmet(
      config.clientDistDir
        ? { contentSecurityPolicy: { directives: { ...helmet.contentSecurityPolicy.getDefaultDirectives(), 'connect-src': ["'self'", ...(config.cspConnectSrc ?? [])], 'img-src': ["'self'", 'data:', 'blob:'] } } }
        : undefined,
    ),
  );
  app.use(
    cors({
      origin: config.corsOrigins,
      credentials: true,
      methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
      maxAge: 600,
    }),
  );
  app.use(express.json({ limit: '1mb' }));

  app.use('/api', createHealthRouter({ config, probes, version }));

  if (db) {
    const limiters = createLimiters(config, limits);
    // Tells the realtime service when access changes (role change, removal, board delete, logout). No-op without INTERNAL_SECRET.
    const realtimeNotifier = notifier ?? createRealtimeNotifier({ config, logger });
    const authService = createAuthService({ db, config, notifier: realtimeNotifier });
    const workspaceService = createWorkspaceService({ db, notifier: realtimeNotifier });
    const boardService = createBoardService({ db, notifier: realtimeNotifier });
    const shareService = createShareService({ db });
    const requireAuth = createRequireAuth({ db, config });
    const requireWorkspace = createRequireWorkspaceAccess({ db });
    const requireBoard = createRequireBoardRole({ db });

    app.get('/api/config', (_req, res) => res.json({ evalEnabled: config.evalEnabled }));
    app.use('/api/auth', createAuthRouter({ authService, config, requireAuth, limiters, csrf: csrfGuard(config) }));
    app.use('/api/workspaces', createWorkspaceRouter({ workspaceService, boardService, requireAuth, requireWorkspace, limiters }));
    // The company's evaluation hooks (404 unless EVAL_ENABLED=true). Objects live in the realtime service's Yjs documents.
    const gatewayClient = gateway ?? createRealtimeGatewayClient({ config });
    app.use('/api/eval', createEvalRouter({ evalService: createEvalService({ db, config }), config, limiters }));
    const aiService = createAiService({ db, config, gateway: gatewayClient });
    const aiRouters = createAiRouters({ aiService, requireAuth, requireBoard, limiters });
    app.use('/api/boards/:boardId/versions', createVersionsRouter({ versionService: createVersionService({ db, gateway: gatewayClient }), requireAuth, requireBoard, limiters }));
    const commentRouters = createCommentRouters({ commentService: createCommentService({ db, gateway: gatewayClient }), people: boardService.people, requireAuth, requireBoard, limiters });
    app.use('/api/boards/:boardId/comments', commentRouters.board);
    app.use('/api/comments', commentRouters.comments);
    app.use('/api/notifications', createNotificationsRouter({ notificationService: createNotificationService({ db }), requireAuth, limiters }));
    app.use('/api/boards/:boardId/ai', aiRouters.board);
    app.use('/api/ai/jobs', aiRouters.jobs);
    app.use('/api/boards/:boardId/objects', createObjectsRouter({ gateway: gatewayClient, requireAuth, requireBoard, config, limiters }));
    app.use('/api/boards', createBoardRouter({ boardService, shareService, requireAuth, requireBoard, limiters }));
    app.use('/api/share', createShareRouter({ shareService, requireAuth, limiters }));
  } else {
    // Only the application routes answer 503 here; unknown routes still get the normal 404.
    app.use(['/api/config', '/api/auth', '/api/eval', '/api/workspaces', '/api/boards', '/api/share', '/api/ai', '/api/comments', '/api/notifications'], (_req, res) =>
      res.status(503).json(toErrorBody('service_unavailable', 'The API is not fully configured: check the database settings and JWT_SECRET in .env')),
    );
  }

  if (config.clientDistDir) mountClient(app, config.clientDistDir);
  app.use(notFoundHandler);
  app.use(errorHandler(logger));
  return app;
}

/**
 * Optional same-origin hosting of the built client: static files with long caching for hashed assets, and the single-page-app
 * fallback so a refresh or a pasted link such as /board/<id> (or an evaluation link with a #fragment) returns index.html.
 * `/api/*` and `/internal/*` never fall through to the page: an unknown route there answers a 404 (the internal gateway lives only on the private realtime process).
 */
function mountClient(app, dir) {
  const root = path.resolve(dir);
  const isAsset = (file) => file.includes(`${path.sep}assets${path.sep}`);
  app.use(compressedStatic(root, { cacheControl: (file) => (isAsset(file) ? 'public, max-age=31536000, immutable' : 'public, max-age=3600') }));
  app.use(express.static(root, { index: false, maxAge: '1h', setHeaders: (res, file) => file.includes(`${path.sep}assets${path.sep}`) && res.setHeader('Cache-Control', 'public, max-age=31536000, immutable') }));
  app.get(/^\/(?!(api|internal)(\/|$)).*/, (_req, res, next) => res.sendFile(path.join(root, 'index.html'), { headers: { 'Cache-Control': 'no-cache' } }, (err) => err && next()));
}
