import type {
  AllowlistEntryDTO,
  AllowlistKind,
  AuditLogEntryDTO,
  AuditOutcome,
  AuditSource,
  ControllablePermissionKey,
  ConversationDTO,
  DesktopClientAction,
  HostTelemetryDTO,
  PermissionsStateDTO,
  ToolRiskLevel,
  UsageSummaryDTO,
  WebSearchSourceDTO,
  z,
} from '@mj/shared';

export type ToolConfirmDecision = 'approved' | 'cancelled' | 'timed_out';

export interface ToolAuditInput {
  capability: string;
  action: string;
  target: string;
  outcome: AuditOutcome;
  source: AuditSource;
  detail?: string;
}

export interface ToolConfirmationRequest {
  toolName: string;
  args: Record<string, unknown>;
  summary: string;
  requiredPermission: ControllablePermissionKey;
  target: string;
}

export interface ToolTurnGuardState {
  toolCallsCount: number;
  sawUntrustedContent: boolean;
  maxToolCallsPerTurn?: number;
}

export interface ToolExecutionContext {
  source: AuditSource;
  channel: 'chat' | 'voice';
  conversationId?: string;
  confirmed?: boolean;
  serverFileToolsEnabled?: boolean;
  turnState?: ToolTurnGuardState;
  getPermissions: () => Promise<PermissionsStateDTO>;
  recordAuditLog: (entry: ToolAuditInput) => Promise<AuditLogEntryDTO | void>;
  listAllowlist: (kind?: AllowlistKind) => Promise<AllowlistEntryDTO[]>;
  getUsageSummary: () => Promise<UsageSummaryDTO>;
  searchConversations: (query: string, limit?: number) => Promise<ConversationDTO[]>;
  getSystemTelemetry: () => Promise<HostTelemetryDTO>;
  requestConfirmation?: (req: ToolConfirmationRequest) => Promise<ToolConfirmDecision>;
  launchApprovedApp?: (target: string) => Promise<{ executed: boolean; detail?: string }>;
  webSearch?: (params: {
    query: string;
    maxResults: number;
  }) => Promise<{
    summary: string;
    sources: WebSearchSourceDTO[];
    queriesUsed?: string[];
    provider: string;
  }>;
  getWeatherReport?: (params: {
    location: string;
    units: 'metric' | 'imperial';
  }) => Promise<Record<string, unknown>>;
  getAppClipboard?: () => Promise<{ text: string; label?: string; updatedAt?: string } | null>;
  setAppClipboard?: (entry: { text: string; label?: string }) => Promise<void>;
  onClientAction?: (action: DesktopClientAction) => void;
}

export interface MjToolDefinition<
  TSchema extends z.ZodObject<Record<string, z.ZodTypeAny>> = z.ZodObject<Record<string, z.ZodTypeAny>>,
> {
  name: string;
  description: string;
  schema: TSchema;
  jsonSchema: Record<string, unknown>;
  geminiParameters?: Record<string, unknown>;
  risk: ToolRiskLevel;
  resolveRisk?: (args: z.infer<TSchema>) => ToolRiskLevel;
  hasSideEffect?: boolean;
  untrustedOutput?: boolean;
  requiredPermission: ControllablePermissionKey;
  requiredPermissions?: ControllablePermissionKey[];
  getTarget?: (args: z.infer<TSchema>) => string;
  summarizeAction?: (args: z.infer<TSchema>) => string;
  validatePreflight?: (
    args: z.infer<TSchema>,
    ctx: ToolExecutionContext,
  ) => Promise<{ ok: true } | { ok: false; errorCode: string; detail: string; target?: string }>;
  execute: (
    args: z.infer<TSchema>,
    ctx: ToolExecutionContext,
  ) => Promise<Record<string, unknown>>;
}

export interface ToolExecutionResult {
  ok: boolean;
  toolName: string;
  status: 'executed' | 'denied' | 'cancelled' | 'timed_out' | 'confirmation_required' | 'error';
  result?: Record<string, unknown>;
  errorCode?: string;
  error?: string;
  clientAction?: DesktopClientAction;
  sources?: WebSearchSourceDTO[];
}
