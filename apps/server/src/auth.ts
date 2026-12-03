import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError, ErrorCodes } from '@mj/shared';
import type { MjDatabaseRepository } from '@mj/database';
import type { ServerConfig } from './config.js';

export const SESSION_COOKIE_NAME = 'mj_session';
export const CSRF_HEADER_NAME = 'x-mj-csrf';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7;

export interface SessionPayload {
  sid: string;
  mode: 'passcode' | 'local-dev';
  iat: number;
  exp: number;
}

export class ServerSessionStore {
  private readonly activeCache = new Map<string, number>();

  constructor(private readonly repo: MjDatabaseRepository) {}

  public register(payload: SessionPayload): void {
    const expiresAtIso = new Date(payload.exp * 1000).toISOString();
    this.repo.createSession(payload.sid, payload.mode, expiresAtIso);
    this.activeCache.set(payload.sid, payload.exp * 1000);
  }

  public isActive(sid: string): boolean {
    const cachedExp = this.activeCache.get(sid);
    if (cachedExp !== undefined) {
      if (Date.now() < cachedExp) {
        return true;
      }
      this.activeCache.delete(sid);
      return false;
    }
    const active = this.repo.isSessionActive(sid);
    if (active) {
      this.activeCache.set(sid, Date.now() + 60_000);
    }
    return active;
  }

  public revoke(sid: string): void {
    this.activeCache.delete(sid);
    this.repo.revokeSession(sid);
  }

  public revokeAll(): number {
    this.activeCache.clear();
    return this.repo.revokeAllSessions();
  }
}

export function extractSessionToken(
  request: FastifyRequest,
): { token: string; transport: 'bearer' | 'cookie' } | null {
  const authHeader = request.headers.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(.+)$/i);
    if (match?.[1]?.trim()) {
      return { token: match[1].trim(), transport: 'bearer' };
    }
  }
  const cookieToken = request.cookies?.[SESSION_COOKIE_NAME];
  if (typeof cookieToken === 'string' && cookieToken.trim()) {
    return { token: cookieToken.trim(), transport: 'cookie' };
  }
  return null;
}

export function isOriginAllowedForRequest(
  origin: string,
  request: FastifyRequest,
  config: ServerConfig,
): boolean {
  const normalizedOrigin = origin.trim().replace(/\/+$/, '');
  if (!normalizedOrigin) return false;
  if (config.corsOrigins.includes(normalizedOrigin)) {
    return true;
  }
  if (config.publicOrigin && normalizedOrigin === config.publicOrigin) {
    return true;
  }
  if (config.serveWebDist) {
    const hostHeader = typeof request.headers.host === 'string' ? request.headers.host.trim() : '';
    if (hostHeader) {
      const proto = request.protocol || 'http';
      const sameOrigin = `${proto}://${hostHeader}`;
      if (normalizedOrigin === sameOrigin) {
        return true;
      }
    }
  }
  return false;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function verifyPasscodeConstantTime(input: string, expected: string): boolean {
  if (!expected) return false;
  return timingSafeEqual(sha256Buffer(input), sha256Buffer(expected));
}

export function signSessionToken(
  mode: SessionPayload['mode'],
  authSecret: string,
  ttlSeconds = SESSION_TTL_SECONDS,
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    sid: randomUUID(),
    mode,
    iat: nowSec,
    exp: nowSec + ttlSeconds,
  };
  const encodedPayload = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signature = createHmac('sha256', authSecret).update(encodedPayload).digest('base64url');
  return `${encodedPayload}.${signature}`;
}

export function verifySessionToken(
  token: string | undefined,
  authSecret: string,
): SessionPayload | null {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;

  const [encodedPayload, providedSig] = parts;
  if (!encodedPayload || !providedSig) return null;

  const expectedSig = createHmac('sha256', authSecret)
    .update(encodedPayload)
    .digest('base64url');

  const providedBuf = Buffer.from(providedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encodedPayload, 'base64url').toString('utf8'),
    ) as SessionPayload;
    const nowSec = Math.floor(Date.now() / 1000);
    if (!parsed.sid || typeof parsed.exp !== 'number' || parsed.exp <= nowSec) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function isLoopbackHost(hostname: string | undefined): boolean {
  if (!hostname) return false;
  const host = hostname.split(':')[0]?.trim().toLowerCase() ?? '';
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function shouldUseSecureCookie(
  request: FastifyRequest,
  config: ServerConfig,
): boolean {
  if (config.cookieSameSite === 'none') return true;
  if (config.appEnv !== 'production') return false;
  if (request.protocol === 'https') return true;
  return !isLoopbackHost(request.hostname);
}

export function setSessionCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  token: string,
  config: ServerConfig,
): void {
  reply.setCookie(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    sameSite: config.cookieSameSite,
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
    path: '/',
    secure: shouldUseSecureCookie(request, config),
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function clearSessionCookie(
  request: FastifyRequest,
  reply: FastifyReply,
  config: ServerConfig,
): void {
  reply.clearCookie(SESSION_COOKIE_NAME, {
    httpOnly: true,
    sameSite: config.cookieSameSite,
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
    path: '/',
    secure: shouldUseSecureCookie(request, config),
  });
}

export function createSessionGuard(config: ServerConfig, sessionStore?: ServerSessionStore) {
  return async function requireSession(request: FastifyRequest): Promise<void> {
    const extracted = extractSessionToken(request);
    const session = verifySessionToken(extracted?.token, config.authSecret);

    if (!session || (sessionStore && !sessionStore.isActive(session.sid))) {
      throw new AppError({
        code: ErrorCodes.UNAUTHORIZED,
        category: 'auth',
        statusCode: 401,
        message: 'Session missing, expired, or revoked. Unlock MJ Assistant to continue.',
      });
    }

    // CSRF defense-in-depth on mutating cookie-authenticated requests.
    // Bearer token requests are immune to ambient cookie CSRF.
    const method = request.method.toUpperCase();
    if (
      extracted?.transport === 'cookie' &&
      method !== 'GET' &&
      method !== 'HEAD' &&
      method !== 'OPTIONS'
    ) {
      const origin = typeof request.headers.origin === 'string' ? request.headers.origin.trim() : '';
      const csrfHeader =
        typeof request.headers[CSRF_HEADER_NAME] === 'string'
          ? request.headers[CSRF_HEADER_NAME].trim()
          : '';

      if (origin) {
        if (!isOriginAllowedForRequest(origin, request, config)) {
          throw new AppError({
            code: ErrorCodes.UNAUTHORIZED,
            category: 'auth',
            statusCode: 403,
            message: 'Cross-origin request blocked.',
          });
        }
      } else if (config.requireCsrfHeader && !csrfHeader) {
        throw new AppError({
          code: ErrorCodes.UNAUTHORIZED,
          category: 'auth',
          statusCode: 403,
          message: 'Missing Origin or X-MJ-CSRF header on mutating request.',
        });
      }
    }
  };
}
