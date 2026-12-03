import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  ConfirmToolActionSchema,
  ErrorCodes,
  ExecuteVoiceToolSchema,
  validateInput,
  z,
  type AuditSource,
} from '@mj/shared';
import {
  executeToolCallSafely,
  type ToolExecutionContext,
  type ToolRegistry,
} from '@mj/ai';
import type { MjDatabaseRepository } from '@mj/database';
import type { ServerConfig } from '../config.js';
import type { PermissionsStore } from '../permissionsStore.js';
import type { RuntimeSettingsStore } from '../settingsStore.js';
import { collectHostTelemetry } from '../systemTelemetry.js';
import type { ToolConfirmationManager } from '../toolConfirmations.js';
import {
  AppClipboardStore,
  executeServerWeatherReport,
  executeServerWebSearch,
} from '../webTools.js';

export interface ToolRouteDeps {
  config?: ServerConfig;
  repo: MjDatabaseRepository;
  permissionsStore: PermissionsStore;
  settingsStore: RuntimeSettingsStore;
  toolRegistry: ToolRegistry;
  confirmationManager: ToolConfirmationManager;
  appClipboardStore?: AppClipboardStore;
  fetchImpl?: typeof fetch;
  requireSession: (request: FastifyRequest) => Promise<void>;
  launchApprovedApp?: (target: string) => Promise<{ executed: boolean; detail?: string }>;
}

const SetAppClipboardSchema = z.object({
  text: z.string().min(1).max(12000),
  label: z.string().max(80).optional(),
});

export function buildServerToolExecutionContext(
  deps: ToolRouteDeps,
  options: {
    source?: AuditSource;
    channel: 'chat' | 'voice';
    conversationId?: string;
    confirmed?: boolean;
    turnState?: import('@mj/ai').ToolTurnGuardState;
    requestConfirmation?: ToolExecutionContext['requestConfirmation'];
  },
): ToolExecutionContext {
  const fetchFn = deps.fetchImpl ?? fetch;
  return {
    source: options.source ?? 'server',
    channel: options.channel,
    ...(options.conversationId ? { conversationId: options.conversationId } : {}),
    ...(options.confirmed !== undefined ? { confirmed: options.confirmed } : {}),
    serverFileToolsEnabled: deps.config?.enableServerFileTools ?? true,
    ...(options.turnState ? { turnState: options.turnState } : {}),
    getPermissions: () => deps.permissionsStore.getPermissions(),
    recordAuditLog: (entry) => deps.repo.recordAuditLog(entry),
    listAllowlist: (kind) => deps.repo.listAllowlist(kind),
    getUsageSummary: async () => {
      const settings = await deps.settingsStore.getPublicSettings();
      return deps.repo.getUsageSummary(settings.budget);
    },
    searchConversations: async (query, limit) => {
      const matches = await deps.repo.listConversations(query);
      return matches.slice(0, limit ?? 5);
    },
    getSystemTelemetry: () => collectHostTelemetry(),
    ...(deps.config
      ? {
          webSearch: (params) => executeServerWebSearch(deps.config!, params, fetchFn),
          getWeatherReport: (params) => executeServerWeatherReport(deps.config!, params, fetchFn),
        }
      : {}),
    ...(deps.appClipboardStore
      ? {
          getAppClipboard: async () => deps.appClipboardStore!.get(),
          setAppClipboard: async (entry) => {
            deps.appClipboardStore!.set(entry);
          },
        }
      : {}),
    ...(options.requestConfirmation ? { requestConfirmation: options.requestConfirmation } : {}),
    ...(deps.launchApprovedApp ? { launchApprovedApp: deps.launchApprovedApp } : {}),
  };
}

export function registerToolRoutes(app: FastifyInstance, deps: ToolRouteDeps): void {
  app.get('/api/tools/list', { preHandler: deps.requireSession }, async () => {
    const permissions = await deps.permissionsStore.getPermissions();
    const permittedNames = new Set(
      deps.toolRegistry.listPermittedTools(permissions).map((t) => t.name),
    );
    return {
      toolCallingEnabled: permissions.toolCalling,
      tools: deps.toolRegistry.listCatalog(false).map((item) => ({
        ...item,
        currentlyPermitted: permittedNames.has(item.name),
      })),
    };
  });

  app.get('/api/tools/pending', { preHandler: deps.requireSession }, async () => {
    return {
      pending: deps.confirmationManager.listPending(),
    };
  });

  app.get('/api/tools/clipboard', { preHandler: deps.requireSession }, async () => {
    return {
      clipboard: deps.appClipboardStore?.get() ?? null,
    };
  });

  app.post('/api/tools/clipboard', { preHandler: deps.requireSession }, async (request) => {
    const body = validateInput(SetAppClipboardSchema, request.body ?? {});
    const saved = deps.appClipboardStore?.set({ text: body.text, label: body.label }) ?? {
      text: body.text,
      ...(body.label ? { label: body.label } : {}),
      updatedAt: new Date().toISOString(),
    };
    return { saved: true, clipboard: saved };
  });

  /**
   * Executes a tool call requested by Gemini Live voice session (or verifies permission & returns
   * a 20-second `confirmation_required` challenge for `confirm`-risk tools).
   */
  app.post('/api/voice/tools/execute', { preHandler: deps.requireSession }, async (request) => {
    const body = validateInput(ExecuteVoiceToolSchema, request.body ?? {});

    // Never trust a client-supplied `confirmed` flag. Confirmation-gated tools
    // may only execute via a server-issued pending confirmationId resolved at /api/tools/confirm.
    const ctx = buildServerToolExecutionContext(deps, {
      channel: 'voice',
      conversationId: body.conversationId,
      confirmed: false,
    });

    const outcome = await executeToolCallSafely(
      deps.toolRegistry,
      { name: body.name, args: body.args },
      ctx,
    );

    if (outcome.status === 'confirmation_required') {
      const tool = deps.toolRegistry.get(body.name.trim());
      const argsObj = body.args ?? {};
      const summary = tool?.summarizeAction
        ? tool.summarizeAction(argsObj)
        : `Confirm execution of "${body.name}"`;
      const target = tool?.getTarget ? tool.getTarget(argsObj) : body.name;
      const requiredPermission = tool?.requiredPermission ?? 'toolCalling';

      const pendingConfirmation = deps.confirmationManager.createActionPending({
        toolName: tool?.name ?? body.name.trim(),
        args: argsObj,
        summary,
        requiredPermission,
        conversationId: body.conversationId,
        channel: 'voice',
        callId: body.callId,
        executeOnApprove: async (meta) => {
          if (meta.viaVoice) {
            await deps.repo.recordAuditLog({
              capability: requiredPermission,
              action: `Confirmed AI tool "${tool?.name ?? body.name}" via voice`,
              target,
              outcome: 'allowed',
              source: 'server',
              detail: 'channel=voice; spoken confirmation approved',
            });
          }
          return executeToolCallSafely(
            deps.toolRegistry,
            { name: body.name, args: argsObj },
            buildServerToolExecutionContext(deps, {
              channel: 'voice',
              conversationId: body.conversationId,
              confirmed: true,
            }),
          );
        },
        onCancelAudit: async (timedOut, viaVoice) => {
          await deps.repo.recordAuditLog({
            capability: requiredPermission,
            action: timedOut
              ? `Timed out confirmation for AI tool "${tool?.name ?? body.name}"`
              : `Cancelled AI tool "${tool?.name ?? body.name}"`,
            target,
            outcome: 'cancelled',
            source: 'server',
            detail: timedOut
              ? `Confirmation timed out after ${Math.round(deps.confirmationManager.getTimeoutMs() / 1000)} seconds.`
              : viaVoice
                ? 'channel=voice; user cancelled tool confirmation by voice.'
                : 'User cancelled tool confirmation.',
          });
        },
      });

      return {
        ...outcome,
        pendingConfirmation,
      };
    }

    return outcome;
  });

  app.post('/api/tools/confirm', { preHandler: deps.requireSession }, async (request) => {
    const body = validateInput(ConfirmToolActionSchema, request.body ?? {});
    const resolved = await deps.confirmationManager.resolveConfirmation({
      confirmationId: body.confirmationId,
      decision: body.decision,
      spokenText: body.spokenText,
      conversationId: body.conversationId,
      toolName: body.toolName,
    });

    if (!resolved.resolved) {
      if (resolved.status === 'timed_out') {
        return {
          ok: false,
          status: 'timed_out' as const,
          errorCode: ErrorCodes.CONFIRMATION_REQUIRED,
          error: 'Confirmation timed out after 20 seconds.',
        };
      }
      if (resolved.status === 'unrecognized_voice_reply') {
        return {
          ok: false,
          status: 'confirmation_required' as const,
          pendingConfirmation: resolved.dto,
          error: 'Did not catch a clear confirmation ("yes/haan/করো/हाँ" or "no/na/না/नहीं").',
        };
      }
      return {
        ok: false,
        status: 'denied' as const,
        errorCode: ErrorCodes.NOT_FOUND,
        error: 'Pending confirmation not found or already resolved.',
      };
    }

    if (resolved.mode === 'action') {
      return resolved.execution;
    }

    return {
      ok: resolved.decision === 'approved',
      toolName: resolved.dto.toolName,
      status: resolved.decision === 'approved' ? ('approved' as const) : ('cancelled' as const),
    };
  });
}
