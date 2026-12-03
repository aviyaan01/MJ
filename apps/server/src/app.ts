import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve, sep } from 'node:path';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import { AppError, ErrorCodes, sanitizeDiagnosticText, sanitizeUrlForLog } from '@mj/shared';
import {
  ProviderRouterClient,
  XaiResponsesClient,
  createDefaultToolRegistry,
  type ToolRegistry,
} from '@mj/ai';
import {
  MjDatabaseRepository,
  createDatabase,
  type MjDatabaseHandle,
} from '@mj/database';
import { AlertMonitor, type PersistedAlertMonitorState } from './alerting.js';
import { ServerSessionStore, createSessionGuard, isOriginAllowedForRequest } from './auth.js';
import { DailyBackupScheduler } from './backupScheduler.js';
import { loadServerConfig, type ServerConfig } from './config.js';
import { PermissionsStore } from './permissionsStore.js';
import { RuntimeSettingsStore } from './settingsStore.js';
import { ShortcutsStore } from './shortcutsStore.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerConversationRoutes } from './routes/conversations.js';
import { registerDesktopRoutes } from './routes/desktop.js';
import { HealthWatchdog, VoiceHealthTracker, registerHealthRoutes } from './routes/health.js';
import { registerPrivacyRoutes } from './routes/privacy.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerToolRoutes } from './routes/tools.js';
import { registerUsageRoutes } from './routes/usage.js';
import { ToolConfirmationManager } from './toolConfirmations.js';
import { AppClipboardStore } from './webTools.js';
import {
  createDefaultVoiceGateway,
  registerVoiceRoutes,
  type VoiceGateway,
} from './routes/voice.js';

export interface BuildServerOptions {
  config?: ServerConfig;
  xaiClient?: XaiResponsesClient;
  providerRouter?: ProviderRouterClient;
  toolRegistry?: ToolRegistry;
  confirmationManager?: ToolConfirmationManager;
  appClipboardStore?: AppClipboardStore;
  toolConfirmationTimeoutMs?: number;
  toolsFetchImpl?: typeof fetch;
  voiceGateway?: VoiceGateway;
  voiceTracker?: VoiceHealthTracker;
  alertMonitor?: AlertMonitor;
  watchdogIntervalMs?: number;
  dbHandle?: MjDatabaseHandle;
  logger?: boolean;
  webDistDir?: string;
}

export interface MjServerContext {
  app: FastifyInstance;
  config: ServerConfig;
  dbHandle: MjDatabaseHandle;
  repo: MjDatabaseRepository;
  settingsStore: RuntimeSettingsStore;
  permissionsStore: PermissionsStore;
  alertMonitor: AlertMonitor;
  healthWatchdog: HealthWatchdog;
  voiceTracker: VoiceHealthTracker;
  backupScheduler: DailyBackupScheduler;
  providerRouter: ProviderRouterClient;
  toolRegistry: ToolRegistry;
  confirmationManager: ToolConfirmationManager;
}

const ALERT_STATE_STORAGE_KEY = 'mj.alert_monitor.state.v1';

export async function buildServer(options: BuildServerOptions = {}): Promise<MjServerContext> {
  const config = options.config ?? loadServerConfig();
  const dbHandle = options.dbHandle ?? createDatabase(config.databaseUrl);
  const repo = new MjDatabaseRepository(dbHandle);
  repo.markInterruptedStreamingMessages();
  const xaiClient =
    options.xaiClient ??
    new XaiResponsesClient({
      apiKey: config.xaiApiKey,
      baseUrl: config.xaiBaseUrl,
      defaultModel: config.xaiTextModel,
      timeoutMs: config.xaiTimeoutMs,
      maxRetries: 2,
    });
  const providerRouter =
    options.providerRouter ??
    new ProviderRouterClient({
      freeOnlyMode: config.freeOnlyMode,
      xai: {
        apiKey: config.xaiApiKey,
        baseUrl: config.xaiBaseUrl,
        model: config.xaiTextModel,
        models: config.availableModels,
      },
      ollama: config.aiProviders.ollama,
      groq: config.aiProviders.groq,
      gemini: config.aiProviders.gemini,
      openrouter: config.aiProviders.openrouter,
      cerebras: config.aiProviders.cerebras,
      mistral: config.aiProviders.mistral,
      github: config.aiProviders.github,
      timeoutMs: config.xaiTimeoutMs,
      maxRetries: 2,
      xaiClientOverride: options.xaiClient,
    });
  const settingsStore = new RuntimeSettingsStore(repo, config, providerRouter);
  const permissionsStore = new PermissionsStore(repo);
  const shortcutsStore = new ShortcutsStore(repo);
  const toolRegistry = options.toolRegistry ?? createDefaultToolRegistry();
  const confirmationManager =
    options.confirmationManager ??
    new ToolConfirmationManager({ timeoutMs: options.toolConfirmationTimeoutMs });
  const appClipboardStore = options.appClipboardStore ?? new AppClipboardStore();
  let dbClosing = false;
  const alertMonitor =
    options.alertMonitor ??
    new AlertMonitor(config.alerting, {
      stateStore: {
        load: () => repo.getStoredSettings<PersistedAlertMonitorState>(ALERT_STATE_STORAGE_KEY),
        save: async (state) => {
          if (dbClosing) return;
          await repo.saveStoredSettings(ALERT_STATE_STORAGE_KEY, state);
        },
      },
    });
  await alertMonitor.hydrate();
  const healthWatchdog = new HealthWatchdog({
    dbHandle,
    alertMonitor,
    intervalMs: options.watchdogIntervalMs,
  });
  healthWatchdog.start();
  const backupScheduler = new DailyBackupScheduler(dbHandle, config.backup, alertMonitor);
  const voiceTracker = options.voiceTracker ?? new VoiceHealthTracker();
  const voiceGateway = options.voiceGateway ?? createDefaultVoiceGateway(config);

  const startedAtMs = Date.now();

  const app = Fastify({
    logger:
      options.logger ??
      (config.appEnv !== 'test'
        ? {
          level: config.appEnv === 'production' ? 'info' : 'warn',
          redact: [
            'req.headers.authorization',
            'req.headers.cookie',
            'req.headers["x-api-key"]',
            'req.headers["x-forwarded-for"]',
            'req.headers["x-real-ip"]',
            'req.headers["proxy-authorization"]',
            'req.remoteAddress',
            'res.headers["set-cookie"]',
          ],
          serializers: {
            req(request) {
              return {
                method: request.method,
                url: sanitizeUrlForLog(request.url),
              };
            },
            err(err) {
              return {
                type: err.name || 'Error',
                message: sanitizeDiagnosticText(err.message || 'Server error'),
                stack: sanitizeDiagnosticText(err.stack || ''),
              };
            },
          },
        }
        : false),
    bodyLimit: 256 * 1024,
    trustProxy:
      typeof config.trustProxy === 'number'
        ? (_address: string, hop: number) => hop <= (config.trustProxy as number)
        : config.trustProxy,
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        connectSrc: [
          "'self'",
          'wss://generativelanguage.googleapis.com',
          'https://generativelanguage.googleapis.com',
          'wss://api.x.ai',
          'https://api.x.ai',
        ],
        mediaSrc: ["'self'", 'blob:'],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    crossOriginEmbedderPolicy: false,
  });

  await app.register(cors, {
    delegator: (request, callback) => {
      const origin = typeof request.headers.origin === 'string' ? request.headers.origin : undefined;
      if (!origin || isOriginAllowedForRequest(origin, request, config)) {
        callback(null, {
          origin: true,
          credentials: true,
          methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
          allowedHeaders: ['Content-Type', 'Authorization', 'X-MJ-CSRF', 'X-MJ-Auth-Transport'],
        });
        return;
      }
      callback(
        new AppError({
          code: ErrorCodes.UNAUTHORIZED,
          category: 'auth',
          statusCode: 403,
          message: 'Origin not permitted by CORS policy.',
        }),
        { origin: false },
      );
    },
  });

  await app.register(cookie);

  await app.register(rateLimit, {
    max: 90,
    timeWindow: '1 minute',
    errorResponseBuilder: (_req, context) => {
      const err = new AppError({
        code: ErrorCodes.RATE_LIMITED,
        category: 'api',
        statusCode: 429,
        message: 'Too many requests to the MJ server. Please pause briefly and try again.',
        retryAfterMs: context.ttl,
      });
      return { error: err.toPayload() };
    },
  });

  const sessionStore = new ServerSessionStore(repo);
  const requireSession = createSessionGuard(config, sessionStore);

  registerHealthRoutes(app, {
    config,
    dbHandle,
    settingsStore,
    permissionsStore,
    startedAtMs,
    alertMonitor,
    providerRouter,
    voiceTracker,
  });
  registerAuthRoutes(app, {
    config,
    repo,
    alertMonitor,
    sessionStore,
    requireSession,
  });
  registerSettingsRoutes(app, { settingsStore, requireSession });
  registerUsageRoutes(app, {
    config,
    repo,
    settingsStore,
    xaiClient,
    providerRouter,
    voiceGateway,
    alertMonitor,
    requireSession,
  });
  registerPrivacyRoutes(app, {
    repo,
    permissionsStore,
    settingsStore,
    requireSession,
  });
  registerDesktopRoutes(app, {
    repo,
    permissionsStore,
    shortcutsStore,
    requireSession,
  });
  registerToolRoutes(app, {
    config,
    repo,
    permissionsStore,
    settingsStore,
    toolRegistry,
    confirmationManager,
    appClipboardStore,
    fetchImpl: options.toolsFetchImpl,
    requireSession,
  });
  registerVoiceRoutes(app, {
    config,
    repo,
    settingsStore,
    permissionsStore,
    voiceGateway,
    voiceTracker,
    toolRegistry,
    alertMonitor,
    requireSession,
  });
  registerConversationRoutes(app, {
    config,
    repo,
    settingsStore,
    permissionsStore,
    xaiClient,
    providerRouter,
    toolRegistry,
    confirmationManager,
    appClipboardStore,
    fetchImpl: options.toolsFetchImpl,
    alertMonitor,
    requireSession,
  });

  // Optional production single-server static frontend serving (built apps/web/dist)
  const resolvedWebDist =
    options.webDistDir ??
    (config.serveWebDist ? resolve(config.rootDir, 'apps', 'web', 'dist') : null);

  if (resolvedWebDist && existsSync(resolve(resolvedWebDist, 'index.html'))) {
    const distRoot = resolve(resolvedWebDist);
    const mimeByExt: Record<string, string> = {
      '.html': 'text/html; charset=utf-8',
      '.js': 'application/javascript; charset=utf-8',
      '.css': 'text/css; charset=utf-8',
      '.json': 'application/json; charset=utf-8',
      '.svg': 'image/svg+xml',
      '.png': 'image/png',
      '.ico': 'image/x-icon',
      '.woff2': 'font/woff2',
    };

    app.get('/*', async (request, reply) => {
      const urlPath = request.url.split('?')[0] ?? '/';
      if (urlPath === '/api' || urlPath.startsWith('/api/')) {
        throw new AppError({
          code: ErrorCodes.NOT_FOUND,
          category: 'validation',
          statusCode: 404,
          requestId: request.id,
          message: `API endpoint "${urlPath}" not found.`,
        });
      }

      let decodedPath: string;
      try {
        decodedPath = decodeURIComponent(urlPath);
      } catch {
        throw new AppError({
          code: ErrorCodes.VALIDATION_ERROR,
          category: 'validation',
          statusCode: 400,
          requestId: request.id,
          message: 'Malformed URL encoding in static asset path.',
        });
      }
      const safeRel = decodedPath.replace(/^\/+/, '');
      const candidate = resolve(distRoot, safeRel);
      const insideDist =
        candidate === distRoot || candidate.startsWith(`${distRoot}${sep}`);

      if (insideDist && safeRel.length > 0 && existsSync(candidate) && statSync(candidate).isFile()) {
        const ext = extname(candidate).toLowerCase();
        const isHashedAsset = urlPath.startsWith('/assets/');
        return reply
          .header('Content-Type', mimeByExt[ext] ?? 'application/octet-stream')
          .header(
            'Cache-Control',
            isHashedAsset ? 'public, max-age=31536000, immutable' : 'no-cache',
          )
          .send(readFileSync(candidate));
      }

      return reply
        .header('Content-Type', 'text/html; charset=utf-8')
        .header('Cache-Control', 'no-cache')
        .send(readFileSync(resolve(distRoot, 'index.html')));
    });
  }

  app.setErrorHandler((err, request, reply) => {
    if (err instanceof AppError) {
      err.requestId = err.requestId ?? request.id;
      return reply.status(err.statusCode).send({ error: err.toPayload() });
    }

    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    if (fastifyErr.statusCode === 429) {
      const rateErr = new AppError({
        code: ErrorCodes.RATE_LIMITED,
        category: 'api',
        statusCode: 429,
        requestId: request.id,
      });
      return reply.status(429).send({ error: rateErr.toPayload() });
    }

    if (fastifyErr.statusCode && fastifyErr.statusCode >= 400 && fastifyErr.statusCode < 500) {
      const valErr = new AppError({
        code: ErrorCodes.VALIDATION_ERROR,
        category: 'validation',
        statusCode: fastifyErr.statusCode,
        message: fastifyErr.message || 'Invalid request.',
        requestId: request.id,
      });
      return reply.status(valErr.statusCode).send({ error: valErr.toPayload() });
    }

    const sanitizedDetail =
      err instanceof Error ? sanitizeDiagnosticText(err.message) : 'Unexpected server error';

    request.log.error(
      {
        reqId: request.id,
        errName: err instanceof Error ? err.name : 'UnknownError',
        detail: sanitizedDetail,
      },
      'Unhandled server error',
    );

    void alertMonitor.recordApiOutcome({ ok: false, code: ErrorCodes.INTERNAL_ERROR });
    void alertMonitor.notifyCrash('http_request_handler', err);

    const internalErr = new AppError({
      code: ErrorCodes.INTERNAL_ERROR,
      category: 'internal',
      statusCode: 500,
      requestId: request.id,
    });
    return reply.status(500).send({ error: internalErr.toPayload() });
  });

  app.addHook('onClose', async () => {
    dbClosing = true;
    confirmationManager.clearAll();
    healthWatchdog.stop();
    await alertMonitor.flushPersistence();
    backupScheduler.stop();
    if (!options.dbHandle) {
      dbHandle.close();
    }
  });

  return {
    app,
    config,
    dbHandle,
    repo,
    settingsStore,
    permissionsStore,
    alertMonitor,
    healthWatchdog,
    voiceTracker,
    backupScheduler,
    providerRouter,
    toolRegistry,
    confirmationManager,
  };
}
