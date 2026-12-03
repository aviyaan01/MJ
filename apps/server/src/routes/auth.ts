import type { FastifyInstance, FastifyRequest } from 'fastify';
import { AppError, ErrorCodes, LoginSchema, validateInput, type AuthSessionDTO } from '@mj/shared';
import type { MjDatabaseRepository } from '@mj/database';
import type { AlertMonitor } from '../alerting.js';
import {
  clearSessionCookie,
  extractSessionToken,
  setSessionCookie,
  signSessionToken,
  verifyPasscodeConstantTime,
  verifySessionToken,
  type ServerSessionStore,
} from '../auth.js';
import type { ServerConfig } from '../config.js';

export interface AuthRouteDeps {
  config: ServerConfig;
  repo?: MjDatabaseRepository;
  alertMonitor?: AlertMonitor;
  sessionStore?: ServerSessionStore;
  requireSession?: (request: FastifyRequest) => Promise<void>;
}

interface LoginAttemptBucket {
  failures: number;
  lockedUntilMs: number;
}

const IP_LOCKOUT_THRESHOLD = 5;
const GLOBAL_LOCKOUT_THRESHOLD = 25;
const GLOBAL_WINDOW_MS = 5 * 60 * 1000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

export function registerAuthRoutes(
  app: FastifyInstance,
  configOrDeps: ServerConfig | AuthRouteDeps,
): void {
  const deps: AuthRouteDeps =
    'config' in configOrDeps ? configOrDeps : { config: configOrDeps };
  const { config, repo, alertMonitor, sessionStore, requireSession } = deps;

  const ipFailures = new Map<string, LoginAttemptBucket>();
  let globalFailureTimestamps: number[] = [];
  let globalLockedUntilMs = 0;

  app.get('/api/auth/session', async (request) => {
    const extracted = extractSessionToken(request);
    const session = verifySessionToken(extracted?.token, config.authSecret);
    const isValid = Boolean(session && (!sessionStore || sessionStore.isActive(session.sid)));

    const dto: AuthSessionDTO = {
      authenticated: isValid,
      passcodeRequired: config.passcodeRequired,
      mode: config.passcodeRequired ? 'passcode' : 'local-dev',
      appEnv: config.appEnv,
    };

    return dto;
  });

  app.post(
    '/api/auth/login',
    {
      config: {
        rateLimit: {
          max: 15,
          timeWindow: '1 minute',
        },
      },
    },
    async (request, reply) => {
      const now = Date.now();
      const clientIp = request.ip || 'unknown';

      if (globalLockedUntilMs > now) {
        const retryAfterMs = globalLockedUntilMs - now;
        await repo?.recordAuditLog({
          capability: 'auth',
          action: 'Blocked login during global brute-force lockout',
          target: 'auth_login',
          outcome: 'denied',
          source: 'server',
          detail: `Global login lockout active (${Math.ceil(retryAfterMs / 1000)}s remaining).`,
        });
        throw new AppError({
          code: ErrorCodes.RATE_LIMITED,
          category: 'auth',
          statusCode: 429,
          retryAfterMs,
          message: 'Too many failed unlock attempts. Please wait before trying again.',
        });
      }

      const ipBucket = ipFailures.get(clientIp);
      if (ipBucket && ipBucket.lockedUntilMs > now) {
        const retryAfterMs = ipBucket.lockedUntilMs - now;
        await repo?.recordAuditLog({
          capability: 'auth',
          action: 'Blocked login during per-IP exponential backoff lockout',
          target: 'auth_login',
          outcome: 'denied',
          source: 'server',
          detail: `Lockout active (${Math.ceil(retryAfterMs / 1000)}s remaining, failures=${ipBucket.failures}).`,
        });
        throw new AppError({
          code: ErrorCodes.RATE_LIMITED,
          category: 'auth',
          statusCode: 429,
          retryAfterMs,
          message: 'Too many failed unlock attempts. Please wait before trying again.',
        });
      }

      const body = validateInput(LoginSchema, request.body ?? {});

      if (config.passcodeRequired) {
        const provided = body.passcode ?? '';
        if (!verifyPasscodeConstantTime(provided, config.accessPasscode)) {
          const nextFailures = (ipBucket?.failures ?? 0) + 1;
          const backoffMs =
            nextFailures >= IP_LOCKOUT_THRESHOLD
              ? Math.min(MAX_BACKOFF_MS, Math.pow(2, nextFailures - IP_LOCKOUT_THRESHOLD) * 5_000)
              : 0;
          ipFailures.set(clientIp, {
            failures: nextFailures,
            lockedUntilMs: backoffMs > 0 ? now + backoffMs : 0,
          });

          globalFailureTimestamps = globalFailureTimestamps.filter(
            (ts) => now - ts < GLOBAL_WINDOW_MS,
          );
          globalFailureTimestamps.push(now);
          if (globalFailureTimestamps.length >= GLOBAL_LOCKOUT_THRESHOLD) {
            globalLockedUntilMs = now + 60_000;
          }

          await repo?.recordAuditLog({
            capability: 'auth',
            action: 'Failed passcode unlock attempt',
            target: 'auth_login',
            outcome: 'denied',
            source: 'server',
            detail:
              backoffMs > 0
                ? `Invalid passcode (failures=${nextFailures}; locked out ${Math.round(backoffMs / 1000)}s).`
                : `Invalid passcode (failures=${nextFailures}).`,
          });

          if (backoffMs > 0 && alertMonitor) {
            void alertMonitor.recordApiOutcome({ ok: false, code: ErrorCodes.UNAUTHORIZED });
          }

          throw new AppError({
            code: ErrorCodes.UNAUTHORIZED,
            category: 'auth',
            statusCode: 401,
            message: 'Invalid access passcode.',
          });
        }
      } else if (config.appEnv === 'production') {
        throw new AppError({
          code: ErrorCodes.UNAUTHORIZED,
          category: 'auth',
          statusCode: 401,
          message: 'Passcode authentication is required in production.',
        });
      }

      ipFailures.delete(clientIp);

      const mode = config.passcodeRequired ? 'passcode' : 'local-dev';
      const token = signSessionToken(mode, config.authSecret);
      const parsed = verifySessionToken(token, config.authSecret);
      if (parsed && sessionStore) {
        sessionStore.register(parsed);
      }
      setSessionCookie(request, reply, token, config);

      const wantsBearer =
        typeof request.headers['x-mj-auth-transport'] === 'string' &&
        request.headers['x-mj-auth-transport'].trim().toLowerCase() === 'bearer';

      const dto: AuthSessionDTO & { sessionToken?: string } = {
        authenticated: true,
        passcodeRequired: config.passcodeRequired,
        mode,
        appEnv: config.appEnv,
        ...(wantsBearer ? { sessionToken: token } : {}),
      };
      return dto;
    },
  );

  app.post('/api/auth/logout', async (request, reply) => {
    const extracted = extractSessionToken(request);
    const session = verifySessionToken(extracted?.token, config.authSecret);
    if (session && sessionStore) {
      sessionStore.revoke(session.sid);
    }
    clearSessionCookie(request, reply, config);
    const dto: AuthSessionDTO = {
      authenticated: false,
      passcodeRequired: config.passcodeRequired,
      mode: config.passcodeRequired ? 'passcode' : 'local-dev',
      appEnv: config.appEnv,
    };
    return dto;
  });

  if (requireSession) {
    app.post('/api/auth/revoke-all', { preHandler: requireSession }, async (request, reply) => {
      const revokedCount = sessionStore ? sessionStore.revokeAll() : 0;
      clearSessionCookie(request, reply, config);
      await repo?.recordAuditLog({
        capability: 'auth',
        action: 'Revoked all active sessions',
        target: 'all_sessions',
        outcome: 'allowed',
        source: 'server',
        detail: `Revoked ${revokedCount} active session(s).`,
      });
      return {
        revoked: true,
        revokedCount,
      };
    });
  }
}
