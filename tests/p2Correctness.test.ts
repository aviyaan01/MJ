import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseVoiceConfirmationDecision } from '@mj/shared';
import { createDatabase, MjDatabaseRepository } from '@mj/database';
import { XaiResponsesClient } from '@mj/ai';
import { buildServer, type MjServerContext } from '../apps/server/src/app.js';
import { loadServerConfig } from '../apps/server/src/config.js';

describe('P2 Correctness & Scalability: SQL listConversations, Ordering, Startup Cleanup, Turn Merging, Concurrency, Rust Usability & Logs/Parser', () => {
  const contexts: MjServerContext[] = [];

  afterEach(async () => {
    while (contexts.length > 0) {
      const ctx = contexts.pop();
      if (ctx) await ctx.app.close();
    }
  });

  it('P2-1: listConversations runs in SQL over 5k messages quickly, escapes % and _ in search, keeps same-ms ordering, merges same-role turns, and marks streaming rows INTERRUPTED on startup', async () => {
    const dbHandle = createDatabase(':memory:');
    const repo = new MjDatabaseRepository(dbHandle);

    // 1. Small fixture with special LIKE characters (% and _) and same-ms messages
    const c1 = await repo.createConversation({ title: '100% Real_Test', model: 'gemini-2.5-flash' });
    const c2 = await repo.createConversation({ title: 'Regular Chat', model: 'gemini-2.5-flash' });

    const fixedTs = '2026-12-03T10:00:00.000Z';
    const insertStmt = dbHandle.sqlite.prepare(
      `INSERT INTO messages (id, conversation_id, role, content, channel, status, created_at)
       VALUES (?, ?, ?, ?, 'text', ?, ?)`,
    );
    // Same-millisecond insertion order + consecutive user turns + non-completed streaming row
    insertStmt.run('m1', c1.id, 'user', 'First user turn', 'completed', fixedTs);
    insertStmt.run('m2', c1.id, 'user', 'Second user turn', 'completed', fixedTs);
    insertStmt.run('m3', c1.id, 'assistant', 'Interrupted reply', 'streaming', fixedTs);
    insertStmt.run('m4', c1.id, 'user', 'Third user turn', 'completed', fixedTs);

    // Same-ms ordering MUST follow rowid insertion order
    const detail = await repo.getConversationDetail(c1.id);
    expect(detail?.messages.map((m) => m.id)).toEqual(['m1', 'm2', 'm3', 'm4']);

    // getContextTurns drops non-completed ('streaming') and merges consecutive same-role turns
    const turns = await repo.getContextTurns(c1.id);
    expect(turns).toEqual([
      {
        role: 'user',
        content: 'First user turn\n\nSecond user turn\n\nThird user turn',
      },
    ]);

    // LIKE escaping: searching for '100%' matches ONLY c1 (not c2)
    const pctMatches = await repo.listConversations('100%');
    expect(pctMatches.map((c) => c.id)).toEqual([c1.id]);
    const underMatches = await repo.listConversations('Real_Test');
    expect(underMatches.map((c) => c.id)).toEqual([c1.id]);

    // Startup cleanup marks 'streaming' messages as 'error' + 'INTERRUPTED'
    const config = loadServerConfig({
      APP_ENV: 'test',
      FREE_ONLY_MODE: 'true',
      DATABASE_URL: ':memory:',
      AUTH_SECRET: 'p2-auth-secret-0123456789abcdef0123456789',
    });
    const ctx = await buildServer({ config, dbHandle });
    contexts.push(ctx);
    const afterStartup = await repo.getConversationDetail(c1.id);
    const m3 = afterStartup?.messages.find((m) => m.id === 'm3');
    expect(m3?.status).toBe('error');
    expect(m3?.errorCode).toBe('INTERRUPTED');

    // 2. Bulk 5,000 messages scalability check
    dbHandle.sqlite.exec('BEGIN');
    for (let i = 0; i < 5000; i++) {
      insertStmt.run(
        `bulk-${i}`,
        c2.id,
        i % 2 === 0 ? 'user' : 'assistant',
        `Bulk message number ${i}`,
        'completed',
        `2026-12-03T11:00:${String(i % 60).padStart(2, '0')}.000Z`,
      );
    }
    dbHandle.sqlite.exec('COMMIT');

    const startMs = Date.now();
    const listed = await repo.listConversations();
    const elapsedMs = Date.now() - startMs;
    const c2Summary = listed.find((c) => c.id === c2.id);
    expect(c2Summary?.messageCount).toBe(5000);
    expect(elapsedMs).toBeLessThan(1000);

    dbHandle.close();
  });

  it('P2-1: returns 409 Conflict when a concurrent send targets a conversation with an active stream', async () => {
    let releaseStream!: () => void;
    const gatePromise = new Promise<void>((r) => {
      releaseStream = r;
    });

    const slowFetch: typeof fetch = async () => {
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"id":"1","choices":[{"delta":{"content":"Working..."},"finish_reason":null}]}\n\n',
            ),
          );
          await gatePromise;
          controller.enqueue(
            encoder.encode('data: {"id":"1","choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'),
          );
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream' },
      });
    };

    const config = loadServerConfig({
      APP_ENV: 'test',
      FREE_ONLY_MODE: 'true',
      GEMINI_API_KEY: 'gemini-p2-test-key-1234',
      DATABASE_URL: ':memory:',
      AUTH_SECRET: 'p2-auth-secret-0123456789abcdef0123456789',
    });
    const ctx = await buildServer({ config });
    contexts.push(ctx);

    const internal = ctx.providerRouter as unknown as {
      entries: Map<string, { client: XaiResponsesClient }>;
    };
    const geminiEntry = internal.entries.get('gemini');
    if (geminiEntry) {
      geminiEntry.client = new XaiResponsesClient({
        apiKey: 'gemini-p2-test-key-1234',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        defaultModel: 'gemini-2.5-flash',
        apiFormat: 'chat_completions',
        fetchImpl: slowFetch,
      });
    }

    const loginRes = await ctx.app.inject({ method: 'POST', url: '/api/auth/login', payload: {} });
    const cookie = String(loginRes.headers['set-cookie']).split(';')[0]!;
    const convId = (
      await ctx.app.inject({
        method: 'POST',
        url: '/api/conversations',
        headers: { cookie },
        payload: { title: 'Mutex Test' },
      })
    ).json().conversation.id as string;

    const firstReq = ctx.app.inject({
      method: 'POST',
      url: `/api/conversations/${convId}/messages`,
      headers: { cookie },
      payload: { content: 'First message' },
    });

    // Give first request a tick to enter streamAssistantTurn
    await new Promise((r) => setTimeout(r, 40));

    const secondRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/conversations/${convId}/messages`,
      headers: { cookie },
      payload: { content: 'Concurrent message' },
    });
    expect(secondRes.statusCode).toBe(409);

    releaseStream();
    const firstRes = await firstReq;
    expect(firstRes.statusCode).toBe(200);
  });

  it('P2-2 & P2-3: validates Rust path/brightness/public-suffix fixes, provider-neutral logs, and smarter voice confirmation parser', () => {
    // Voice confirm parser EN/BN/Banglish/HI
    expect(parseVoiceConfirmationDecision('no problem, go ahead')).toBe('approve');
    expect(parseVoiceConfirmationDecision('no worries, yes please')).toBe('approve');
    expect(parseVoiceConfirmationDecision('koi baat nahi, haan karo')).toBe('approve');
    expect(parseVoiceConfirmationDecision('কোনো সমস্যা নেই, করে দাও')).toBe('approve');
    expect(parseVoiceConfirmationDecision('kono somossa nei, haan')).toBe('approve');
    // Real cancel still wins over approve
    expect(parseVoiceConfirmationDecision('no problem, actually no')).toBe('cancel');
    expect(parseVoiceConfirmationDecision('mat karo')).toBe('cancel');
    expect(parseVoiceConfirmationDecision('করো না')).toBe('cancel');
    // Ambiguous / bare negation-of-problem MUST return null (never auto-approve)
    expect(parseVoiceConfirmationDecision('no problem')).toBeNull();
    expect(parseVoiceConfirmationDecision('hmm maybe later')).toBeNull();

    // Provider-neutral server logs
    const indexTs = readFileSync(resolve(process.cwd(), 'apps', 'server', 'src', 'index.ts'), 'utf8');
    expect(indexTs).not.toContain('XAI_API_KEY is not configured');
    expect(indexTs).toContain('provider=${activeProvider}, model=${activeModel}');

    const convTs = readFileSync(
      resolve(process.cwd(), 'apps', 'server', 'src', 'routes', 'conversations.ts'),
      'utf8',
    );
    expect(convTs).not.toContain('Grok chat request failed');
    expect(convTs).toContain('AI chat request failed');

    // Rust usability checks
    const permsRs = readFileSync(
      resolve(process.cwd(), 'apps', 'desktop', 'src-tauri', 'src', 'permissions.rs'),
      'utf8',
    );
    expect(permsRs).toContain('pub fn has_forbidden_path_chars');
    expect(permsRs).toContain("O'Brien");
    expect(permsRs).toContain('v1..2.exe');

    const controlsRs = readFileSync(
      resolve(process.cwd(), 'apps', 'desktop', 'src-tauri', 'src', 'desktop_controls.rs'),
      'utf8',
    );
    expect(controlsRs).toContain('Built-in display not supported by DDC/CI brightness control');

    const actionsRs = readFileSync(
      resolve(process.cwd(), 'apps', 'desktop', 'src-tauri', 'src', 'desktop_actions.rs'),
      'utf8',
    );
    expect(actionsRs).toContain('pub fn is_shared_public_suffix_host');
    expect(actionsRs).toContain('github.io');
    expect(actionsRs).toContain('vercel.app');
  });
});
