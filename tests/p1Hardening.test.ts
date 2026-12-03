import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CANONICAL_FORBIDDEN_EXECUTABLE_STEMS,
  CANONICAL_FORBIDDEN_SCRIPT_EXTENSIONS,
  ErrorCodes,
  isForbiddenShellTarget,
} from '@mj/shared';
import { isSensitiveFilePath } from '@mj/ai';
import { buildServer, type MjServerContext } from '../apps/server/src/app.js';
import { loadServerConfig } from '../apps/server/src/config.js';

describe('P1 Security Hardening: Symlinks, Auth/Proxy/CSRF/Revocation, Production CORS/Bearer/CSP & Shared Policy', () => {
  const contexts: MjServerContext[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) await ctx.app.close();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  it('P1-1: blocks sensitive files, symlink escapes, and disables server file tools in production by default', async () => {
    // Sensitive file denylist checks
    for (const sensitive of [
      'C:\\Users\\x\\project\\.env',
      'C:\\Users\\x\\project\\.env.production',
      '/home/user/.ssh/id_rsa',
      '/home/user/certs/server.key',
      '/home/user/certs/client.pem',
      '/home/user/vault/passwords.kdbx',
      '/home/user/repo/.git/config',
      '/home/user/app/my_credentials.json',
      'C:\\Users\\x\\AppData\\Local\\Google\\Chrome\\User Data\\Default\\Login Data',
    ]) {
      expect(isSensitiveFilePath(sensitive)).toBe(true);
    }
    expect(isSensitiveFilePath('C:\\Users\\x\\Docs\\notes.md')).toBe(false);

    // Production disables server file tools by default
    const prodConfig = loadServerConfig({
      APP_ENV: 'production',
      FREE_ONLY_MODE: 'true',
      GEMINI_API_KEY: 'gemini-prod-test-key-1234',
      DATABASE_URL: ':memory:',
      AUTH_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
      APP_ACCESS_PASSCODE: 'prod-passcode-123456',
      SERVE_WEB_DIST: 'false',
    });
    expect(prodConfig.enableServerFileTools).toBe(false);

    const rootDir = mkdtempSync(join(tmpdir(), 'mj-p1-symlink-'));
    tempDirs.push(rootDir);
    const approvedDir = join(rootDir, 'approved');
    const outsideDir = join(rootDir, 'outside');
    mkdirSync(approvedDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, 'secret.txt');
    writeFileSync(outsideFile, 'outside-secret', 'utf8');
    writeFileSync(join(approvedDir, '.env'), 'SECRET=1', 'utf8');
    writeFileSync(join(approvedDir, 'ok.txt'), 'hello world', 'utf8');

    const devConfig = loadServerConfig({
      APP_ENV: 'test',
      FREE_ONLY_MODE: 'true',
      GEMINI_API_KEY: 'gemini-test-key-p1-1234',
      DATABASE_URL: ':memory:',
      AUTH_SECRET: 'p1-test-auth-secret-0123456789abcdef',
      APP_ACCESS_PASSCODE: 'p1-passcode-123456',
    });
    const ctx = await buildServer({ config: devConfig });
    contexts.push(ctx);

    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { passcode: 'p1-passcode-123456' },
    });
    const cookie = String(loginRes.headers['set-cookie']).split(';')[0]!;

    for (const key of ['toolCalling', 'fileRead', 'fileWrite']) {
      await ctx.app.inject({
        method: 'PATCH',
        url: '/api/privacy/permissions',
        headers: { cookie },
        payload: { key, enabled: true },
      });
    }
    await ctx.app.inject({
      method: 'POST',
      url: '/api/privacy/allowlist',
      headers: { cookie },
      payload: { kind: 'folder', label: 'Approved', target: approvedDir },
    });

    // Reading .env inside approved folder MUST be denied
    const envRead = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/voice/tools/execute',
        headers: { cookie },
        payload: { name: 'read_approved_file', args: { path: join(approvedDir, '.env') } },
      })
    ).json();
    expect(envRead.ok).toBe(false);
    expect(envRead.status).toBe('denied');

    // Reading regular file inside approved folder MUST succeed
    const okRead = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/voice/tools/execute',
        headers: { cookie },
        payload: { name: 'read_approved_file', args: { path: join(approvedDir, 'ok.txt') } },
      })
    ).json();
    expect(okRead.ok).toBe(true);
    expect(okRead.result?.content).toBe('hello world');

    // Symlink escape test (skip symlink creation gracefully on Windows if unprivileged)
    let symlinkCreated = false;
    const linkPath = join(approvedDir, 'escape.txt');
    try {
      symlinkSync(outsideFile, linkPath);
      symlinkCreated = true;
    } catch {
      symlinkCreated = false;
    }

    if (symlinkCreated) {
      const escapeRead = (
        await ctx.app.inject({
          method: 'POST',
          url: '/api/voice/tools/execute',
          headers: { cookie },
          payload: { name: 'read_approved_file', args: { path: linkPath } },
        })
      ).json();
      expect(escapeRead.ok).toBe(false);
      expect(escapeRead.status).toBe('denied');
      expect(escapeRead.errorCode).toBe(ErrorCodes.UNAPPROVED_TARGET);
    }

    // Rust desktop_actions.rs must skip symlinks and Windows reparse points
    const actionsRs = readFileSync(
      resolve(process.cwd(), 'apps', 'desktop', 'src-tauri', 'src', 'desktop_actions.rs'),
      'utf8',
    );
    expect(actionsRs).toContain('is_reparse_or_symlink');
    expect(actionsRs).toContain('FILE_ATTRIBUTE_REPARSE_POINT');
  });

  it('P1-2: enforces TRUST_PROXY default false, 12-char prod passcode, brute-force lockout, session revocation, CSRF guard, and static 400', async () => {
    // Passcode < 12 chars rejected in production
    expect(() =>
      loadServerConfig({
        APP_ENV: 'production',
        AUTH_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
        APP_ACCESS_PASSCODE: 'short-10ch',
      }),
    ).toThrow(/min 12 characters/i);

    // TRUST_PROXY defaults to false even in production, supports hops and CIDR list
    const prodDefault = loadServerConfig({
      APP_ENV: 'production',
      AUTH_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
      APP_ACCESS_PASSCODE: 'prod-passcode-123456',
    });
    expect(prodDefault.trustProxy).toBe(false);

    const hopsCfg = loadServerConfig({
      APP_ENV: 'production',
      AUTH_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
      APP_ACCESS_PASSCODE: 'prod-passcode-123456',
      TRUST_PROXY: '1',
    });
    expect(hopsCfg.trustProxy).toBe(1);

    const cidrCfg = loadServerConfig({
      APP_ENV: 'production',
      AUTH_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
      APP_ACCESS_PASSCODE: 'prod-passcode-123456',
      TRUST_PROXY: '127.0.0.1,10.0.0.0/8',
    });
    expect(cidrCfg.trustProxy).toEqual(['127.0.0.1', '10.0.0.0/8']);

    // Build server with REQUIRE_CSRF_HEADER=true and temporary webDistDir for malformed URL 400 test
    const fakeDist = mkdtempSync(join(tmpdir(), 'mj-p1-dist-'));
    tempDirs.push(fakeDist);
    writeFileSync(join(fakeDist, 'index.html'), '<html><body>ok</body></html>', 'utf8');

    const config = loadServerConfig({
      APP_ENV: 'test',
      FREE_ONLY_MODE: 'true',
      DATABASE_URL: ':memory:',
      AUTH_SECRET: 'p1-auth-secret-0123456789abcdef0123456789',
      APP_ACCESS_PASSCODE: 'p1-passcode-123456',
      REQUIRE_CSRF_HEADER: 'true',
      SERVE_WEB_DIST: 'true',
    });
    const ctx = await buildServer({ config, webDistDir: fakeDist });
    contexts.push(ctx);

    // Malformed percent-encoding in static handler returns 400 instead of 500
    const badStatic = await ctx.app.inject({
      method: 'GET',
      url: '/%E0%A4%A',
    });
    expect(badStatic.statusCode).toBe(400);

    // Login brute-force lockout: 5 wrong passcodes -> 6th attempt returns 429
    for (let i = 0; i < 5; i++) {
      const fail = await ctx.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        remoteAddress: '10.99.0.5',
        payload: { passcode: 'wrong-passcode-123' },
      });
      expect(fail.statusCode).toBe(401);
    }
    const locked = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '10.99.0.5',
      payload: { passcode: 'p1-passcode-123456' },
    });
    expect(locked.statusCode).toBe(429);

    // Fresh IP login succeeds
    const loginA = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '10.99.0.6',
      payload: { passcode: 'p1-passcode-123456' },
    });
    expect(loginA.statusCode).toBe(200);
    const cookieA = String(loginA.headers['set-cookie']).split(';')[0]!;

    // Missing Origin AND missing X-MJ-CSRF on mutating cookie request -> 403
    const noCsrf = await ctx.app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: cookieA },
      payload: { title: 'Blocked' },
    });
    expect(noCsrf.statusCode).toBe(403);

    // Adding X-MJ-CSRF: 1 succeeds -> 201
    const withCsrf = await ctx.app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: { cookie: cookieA, 'x-mj-csrf': '1' },
      payload: { title: 'Allowed' },
    });
    expect(withCsrf.statusCode).toBe(201);

    // Logout revokes session server-side: reusing cookieA MUST return 401
    await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: cookieA, 'x-mj-csrf': '1' },
    });
    const afterLogout = await ctx.app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: cookieA },
    });
    expect(afterLogout.statusCode).toBe(401);

    // Two concurrent sessions -> /api/auth/revoke-all invalidates BOTH
    const loginB = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '10.99.0.7',
      payload: { passcode: 'p1-passcode-123456' },
    });
    const cookieB = String(loginB.headers['set-cookie']).split(';')[0]!;
    const loginC = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      remoteAddress: '10.99.0.8',
      payload: { passcode: 'p1-passcode-123456' },
    });
    const cookieC = String(loginC.headers['set-cookie']).split(';')[0]!;

    const revokeAllRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/revoke-all',
      headers: { cookie: cookieB, 'x-mj-csrf': '1' },
    });
    expect(revokeAllRes.statusCode).toBe(200);
    expect(revokeAllRes.json().revoked).toBe(true);

    const checkC = await ctx.app.inject({
      method: 'GET',
      url: '/api/conversations',
      headers: { cookie: cookieC },
    });
    expect(checkC.statusCode).toBe(401);
  });

  it('P1-3: allows same-origin POST in production when SERVE_WEB_DIST=true without CORS_ORIGIN, supports Bearer auth, and validates CSP hosts', async () => {
    const prodConfig = loadServerConfig({
      APP_ENV: 'production',
      FREE_ONLY_MODE: 'true',
      DATABASE_URL: ':memory:',
      AUTH_SECRET: 'prod-secret-0123456789abcdef0123456789abcdef',
      APP_ACCESS_PASSCODE: 'prod-passcode-123456',
      SERVE_WEB_DIST: 'true',
    });
    const ctx = await buildServer({ config: prodConfig });
    contexts.push(ctx);

    // Same-origin login + POST with Host matching Origin succeeds even with no CORS_ORIGIN set
    const loginRes = await ctx.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: {
        host: 'mj.local.example',
        origin: 'http://mj.local.example',
        'x-mj-auth-transport': 'bearer',
      },
      payload: { passcode: 'prod-passcode-123456' },
    });
    expect(loginRes.statusCode).toBe(200);
    const cookie = String(loginRes.headers['set-cookie']).split(';')[0]!;
    const bearerToken = loginRes.json().sessionToken as string;
    expect(bearerToken).toBeTruthy();

    const sameOriginPost = await ctx.app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: {
        host: 'mj.local.example',
        origin: 'http://mj.local.example',
        cookie,
      },
      payload: { title: 'Same Origin Prod' },
    });
    expect(sameOriginPost.statusCode).toBe(201);

    // Foreign Origin MUST be blocked with 403
    const foreignPost = await ctx.app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: {
        host: 'mj.local.example',
        origin: 'https://evil.example',
        cookie,
      },
      payload: { title: 'Foreign Origin' },
    });
    expect(foreignPost.statusCode).toBe(403);

    // Bearer token auth works without cookie or CSRF header (Tauri cross-site path)
    const bearerPost = await ctx.app.inject({
      method: 'POST',
      url: '/api/conversations',
      headers: {
        authorization: `Bearer ${bearerToken}`,
      },
      payload: { title: 'Bearer Desktop Call' },
    });
    expect(bearerPost.statusCode).toBe(201);

    // CSP verification across tauri.conf.json, nginx.frontend.conf, and Dockerfile.frontend
    const tauriConf = JSON.parse(
      readFileSync(resolve(process.cwd(), 'apps', 'desktop', 'src-tauri', 'tauri.conf.json'), 'utf8'),
    ) as { app: { security: { csp: string } } };
    const tauriCsp = tauriConf.app.security.csp;
    expect(tauriCsp).toContain("script-src 'self'");
    expect(tauriCsp).toContain('https://generativelanguage.googleapis.com');
    expect(tauriCsp).toContain('wss://generativelanguage.googleapis.com');
    expect(tauriCsp).toContain('ws://127.0.0.1:3001');
    expect(tauriCsp).toContain('ws://localhost:3001');
    expect(tauriCsp).not.toContain('api.x.ai');

    const nginxFrontend = readFileSync(
      resolve(process.cwd(), 'deploy', 'nginx.frontend.conf'),
      'utf8',
    );
    expect(nginxFrontend).toContain('wss://api.yourdomain.com');
    expect(nginxFrontend).toContain('wss://generativelanguage.googleapis.com');
    expect(nginxFrontend).toContain('https://generativelanguage.googleapis.com');

    const dockerfileFrontend = readFileSync(
      resolve(process.cwd(), 'Dockerfile.frontend'),
      'utf8',
    );
    expect(dockerfileFrontend).toContain('WS_ORIGIN=');
    expect(dockerfileFrontend).toContain('wss://api.yourdomain.com');
  });

  it('P1-4: keeps TS and Rust blocked-executables policy synchronized from one canonical JSON file', () => {
    const policyJson = JSON.parse(
      readFileSync(
        resolve(process.cwd(), 'packages', 'shared', 'policy', 'blocked-executables.json'),
        'utf8',
      ),
    ) as { forbiddenExecutableStems: string[]; forbiddenScriptExtensions: string[] };

    expect(CANONICAL_FORBIDDEN_EXECUTABLE_STEMS).toEqual(policyJson.forbiddenExecutableStems);
    expect(CANONICAL_FORBIDDEN_SCRIPT_EXTENSIONS).toEqual(policyJson.forbiddenScriptExtensions);

    // Previously drifted LOLBins MUST now be blocked in TypeScript too
    for (const lolbin of [
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\msbuild.exe',
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\vbc.exe',
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\regasm.exe',
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\regsvcs.exe',
      'C:\\Tools\\msxsl.exe',
      'C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\installutil.exe',
      'C:\\Windows\\System32\\odbcconf.exe',
    ]) {
      expect(isForbiddenShellTarget(lolbin)).toBe(true);
    }

    const permsRs = readFileSync(
      resolve(process.cwd(), 'apps', 'desktop', 'src-tauri', 'src', 'permissions.rs'),
      'utf8',
    );
    expect(permsRs).toContain(
      'include_str!("../../../../packages/shared/policy/blocked-executables.json")',
    );
  });
});
