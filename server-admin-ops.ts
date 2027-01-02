/**
 * Jarvis Stage 10.2 — Autonomous Administration & Owner-Controlled Operations
 *
 * Smallest safe increment reusing existing Jarvis infrastructure:
 * - Reuses `data/jarvis_skills.db` via CREATE TABLE IF NOT EXISTS:
 *     `admin_approvals`, `admin_audit_log`, `admin_extension_proposals`
 * - Reuses `CapabilityRegistry` (`server-capability-registry.ts`)
 * - Reuses `TaskSupervisor` (`server-task-supervisor.ts`)
 * - Reuses `ControlPlaneEngine` (`server-control-plane.ts`)
 * - Reuses `server-byok.ts` encrypted vaults + `server-ai-router.ts` diagnostics
 *
 * Security invariants:
 * - Risk tiers are derived strictly server-side; client `riskLevel`, `approved`,
 *   `bypassApproval`, `skipSafety`, or `forceAdmin` flags are NEVER trusted.
 * - Conversational statements are NEVER accepted as authorization tokens.
 * - Raw API keys/tokens/secrets are rejected from admin args and deeply redacted
 *   before persisting approvals, snapshots, or audit entries.
 * - `HIGH` and `CRITICAL` actions are never auto-approved; `CRITICAL` actions
 *   cannot disable authentication, approval gates, or credential secrecy.
 * - No unrestricted filesystem, shell, OS, or database access is exposed.
 * - Extension proposals store metadata/diff refs and approval state only — they
 *   never write arbitrary files or execute untrusted code.
 */

import crypto from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import {
  DEFAULT_MODELS,
  KEY_SLOT_IDS,
  TEXT_PROVIDER_IDS,
  clearSlotHealth,
  getEffectiveKey,
  getEffectiveOllamaBaseUrl,
  getPublicProvidersStatus,
  getRoutingPreferences,
  isAccountScopedOwner,
  readAccountVault,
  recordSlotError,
  recordSlotRateLimit,
  recordSlotVerified,
  sanitizeModelInput,
  testProviderCredential,
  writeAccountVault,
  type KeySlotId,
  type ProviderHealthState,
  type PublicProvidersStatus,
  type TextProviderId,
} from './server-byok.ts';
import {
  OPENROUTER_FREE_MODELS,
  detectModelCapabilities,
  redactSecrets,
  type AiErrorKind,
} from './server-ai-providers.ts';
import {
  getCircuitBreakerSnapshot,
  getTelemetrySummary,
  hasOwnerCircuitActivity,
  hasOwnerTelemetryActivity,
  recordProviderSwitch,
} from './server-ai-router.ts';
import type {
  CapabilityExecutionResult,
  CapabilityRegistry,
  CapabilityRiskLevel,
} from './server-capability-registry.ts';
import type { ControlPlaneEngine } from './server-control-plane.ts';
import type { SqliteLike, TaskSupervisor } from './server-task-supervisor.ts';

export type AdminClientSource = 'web' | 'windows' | 'android' | 'chat' | 'voice' | 'api' | 'system';

export type AdminApprovalState =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'executed'
  | 'failed';

export type AdminExtensionState =
  | 'proposed'
  | 'tested'
  | 'approved'
  | 'rejected'
  | 'rolled_back';

export type AdminReversibility = 'reversible' | 'partially_reversible' | 'irreversible';

export interface AdminApprovalRecord {
  id: string;
  ownerId: string;
  source: AdminClientSource;
  deviceId?: string;
  capabilityId: string;
  riskLevel: CapabilityRiskLevel;
  autoApprovable: boolean;
  state: AdminApprovalState;
  actionLabel: string;
  reason: string;
  expectedImpact: string;
  affectedResources: string[];
  reversibility: AdminReversibility;
  estimatedCost: string;
  args: Record<string, unknown>;
  beforeSnapshot?: Record<string, unknown>;
  afterSnapshot?: Record<string, unknown>;
  resultSummary?: string;
  errorMessage?: string;
  supervisorTaskId?: string;
  decidedBy?: string;
  decisionReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
  decidedAtMs?: number;
  expiresAtMs: number;
}

export interface AdminAuditRecord {
  id: string;
  ownerId: string;
  actorSource: AdminClientSource;
  deviceId?: string;
  eventType: string;
  capabilityId?: string;
  approvalId?: string;
  riskLevel: CapabilityRiskLevel;
  outcome: 'allowed' | 'pending' | 'executed' | 'rejected' | 'cancelled' | 'blocked' | 'failed' | 'rolled_back';
  summary: string;
  reversible: boolean;
  beforeSnapshot?: Record<string, unknown>;
  afterSnapshot?: Record<string, unknown>;
  rolledBackAtMs?: number;
  createdAtMs: number;
}

export interface AdminExtensionProposalRecord {
  id: string;
  ownerId: string;
  capabilityGap: string;
  rationale: string;
  proposedImplementationSummary: string;
  isolatedWorkspaceRef: string;
  testPlan: string;
  testResult?: Record<string, unknown>;
  state: AdminExtensionState;
  approvalId?: string;
  rollbackRef?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AdminProviderSnapshot {
  activeTextProvider: TextProviderId | 'auto';
  secondaryTextProvider: TextProviderId | 'none';
  tertiaryTextProvider: TextProviderId | 'none';
  freeOnlyMode: boolean;
  models: Partial<Record<TextProviderId, string>>;
}

export interface AdminProviderInspection {
  vaultMode: string;
  activeTextProvider: TextProviderId | 'auto';
  secondaryTextProvider: TextProviderId | 'none';
  tertiaryTextProvider: TextProviderId | 'none';
  freeOnlyMode: boolean;
  effectiveTextProvider: TextProviderId | null;
  effectiveTextModel: string | null;
  configuredCount: number;
  providers: Array<{
    slot: KeySlotId | 'ollama';
    label: string;
    configured: boolean;
    status: ProviderHealthState;
    source: string;
    maskedKey: string | null;
    model: string;
    defaultModel: string;
    costTier: 'free' | 'local' | 'paid_metered' | 'unknown';
    lastError?: string;
    lastErrorKind?: AiErrorKind | null;
    rateLimitedUntil?: number;
    avgResponseMs?: number;
  }>;
  circuitBreakers: ReturnType<typeof getCircuitBreakerSnapshot>;
  fallbackRecommendations: Array<{
    provider: TextProviderId;
    model: string;
    reason: string;
    costTier: 'free' | 'local' | 'paid_metered';
  }>;
  openRouterFreeCatalogCount: number;
  telemetrySession: ReturnType<typeof getTelemetrySummary>['session'];
}

export interface AdminOpsResult<T = unknown> {
  ok: boolean;
  status: number;
  data?: T;
  errorCode?: string;
  error?: string;
}

export interface AdminVaultContext {
  req?: IncomingMessage;
  sidOverride?: string;
}

export interface AdminProviderBridge {
  getPublicStatus: (ownerId: string, ctx?: AdminVaultContext) => PublicProvidersStatus | null;
  getSnapshot: (ownerId: string) => AdminProviderSnapshot;
  isProviderConfigured: (ownerId: string, provider: TextProviderId, ctx?: AdminVaultContext) => boolean;
  applyProviderSwitch: (
    ownerId: string,
    input: { activeTextProvider: TextProviderId | 'auto'; model?: string }
  ) => { before: AdminProviderSnapshot; after: AdminProviderSnapshot };
  applyRoutingUpdate: (
    ownerId: string,
    input: {
      primary?: TextProviderId | 'auto';
      secondary?: TextProviderId | 'none';
      tertiary?: TextProviderId | 'none';
      freeOnlyMode?: boolean;
    }
  ) => { before: AdminProviderSnapshot; after: AdminProviderSnapshot };
  restoreSnapshot: (
    ownerId: string,
    snapshot: AdminProviderSnapshot
  ) => { before: AdminProviderSnapshot; after: AdminProviderSnapshot };
  testConfiguredProvider: (
    ownerId: string,
    slot: KeySlotId | 'ollama',
    ctx?: AdminVaultContext
  ) => Promise<{
    ok: boolean;
    status: ProviderHealthState;
    message: string;
    model?: string;
    errorKind?: AiErrorKind;
    latencyMs?: number;
  }>;
}

interface AdminCapabilityPolicy {
  riskLevel: CapabilityRiskLevel;
  autoApprovable: boolean;
  requiresApproval: boolean;
  actionLabel: string;
  defaultImpact: string;
  affectedResources: readonly string[];
  reversibility: AdminReversibility;
  defaultEstimatedCost: string;
}

const DEFAULT_APPROVAL_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_AUDIT_RETURN = 200;
const MAX_APPROVALS_RETURN = 100;
const MAX_EXTENSIONS_RETURN = 100;
const MAX_TEXT_LEN = 600;

const VALID_SOURCES: ReadonlySet<string> = new Set([
  'web',
  'windows',
  'android',
  'chat',
  'voice',
  'api',
  'system',
]);

const FORBIDDEN_INPUT_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'approved',
  'approvalVerified',
  'costConfirmed',
  'bypassApproval',
  'skipSafety',
  'forceAdmin',
  'riskLevel',
  'autoApprovable',
]);

const SECRET_KEY_NAME_RE =
  /(api[-_]?key|secret|token|credential|password|authorization|cookie|private[-_]?key|bearer|lease[-_]?token|session[-_]?id)/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bAIza[0-9A-Za-z_-]{16,}\b/g,
  /\bsk-(?:proj-|ant-|or-v1-)?[0-9A-Za-z_-]{12,}\b/g,
  /\bgsk_[0-9A-Za-z_-]{12,}\b/g,
  /\bgh[pousr]_[0-9A-Za-z]{16,}\b/g,
  /\btvly-[0-9A-Za-z_-]{12,}\b/g,
  /\bdc_[0-9A-Za-z_-]{16,}\b/g,
  /\blt_[0-9A-Za-z_-]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{12,}=*/gi,
];

const SECURITY_DISABLE_ATTEMPT_RE =
  /\b(disable|remove|bypass|turn\s*off|weaken|skip|drop)\b.{0,40}\b(auth|authentication|approval|owner|security|secret|redaction|rbac|local\s+approval|verification|audit)\b/i;

export const PLATFORM_OWNER_ONLY_CAPABILITIES: ReadonlySet<string> = new Set([
  'admin.platform.health',
  'admin.extensions.list',
  'admin.extensions.propose',
  'admin.security.policy_change_request',
]);

export function isPlatformOwnerCapability(capabilityId: string): boolean {
  return PLATFORM_OWNER_ONLY_CAPABILITIES.has(String(capabilityId || '').trim());
}

const ADMIN_CAPABILITY_POLICIES: Readonly<Record<string, AdminCapabilityPolicy>> = {
  'admin.providers.inspect': {
    riskLevel: 'low',
    autoApprovable: true,
    requiresApproval: false,
    actionLabel: 'Inspect AI providers and health',
    defaultImpact: 'Read-only status check across configured providers without exposing keys.',
    affectedResources: ['ai-providers', 'telemetry'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (read-only)',
  },
  'admin.platform.health': {
    riskLevel: 'low',
    autoApprovable: true,
    requiresApproval: false,
    actionLabel: 'Inspect platform health',
    defaultImpact: 'Read-only health summary of modules, tasks, devices, and control plane.',
    affectedResources: ['platform', 'control-plane', 'task-supervisor'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (read-only)',
  },
  'admin.devices.inspect': {
    riskLevel: 'low',
    autoApprovable: true,
    requiresApproval: false,
    actionLabel: 'Inspect authorized devices',
    defaultImpact: 'Read-only listing of registered devices without exposing device credentials.',
    affectedResources: ['devices', 'control-plane'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (read-only)',
  },
  'admin.tasks.inspect': {
    riskLevel: 'low',
    autoApprovable: true,
    requiresApproval: false,
    actionLabel: 'Inspect active and recent tasks',
    defaultImpact: 'Read-only listing of supervised task state and history.',
    affectedResources: ['task-supervisor'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (read-only)',
  },
  'admin.audit.inspect': {
    riskLevel: 'low',
    autoApprovable: true,
    requiresApproval: false,
    actionLabel: 'Inspect admin audit trail',
    defaultImpact: 'Read-only listing of owner-scoped administrative audit events.',
    affectedResources: ['admin-audit-log'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (read-only)',
  },
  'admin.extensions.list': {
    riskLevel: 'low',
    autoApprovable: true,
    requiresApproval: false,
    actionLabel: 'List extension proposals',
    defaultImpact: 'Read-only listing of extension proposals and approval status.',
    affectedResources: ['extension-proposals'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (read-only)',
  },
  'admin.providers.test': {
    riskLevel: 'medium',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Test configured AI provider connectivity',
    defaultImpact: 'Sends one minimal health-check request using an already-configured credential.',
    affectedResources: ['ai-providers'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'Minimal (single test prompt token usage, if metered)',
  },
  'admin.providers.switch': {
    riskLevel: 'medium',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Switch active AI provider or model',
    defaultImpact: 'Changes which already-configured provider/model handles future AI requests. Prior config snapshot is saved for rollback.',
    affectedResources: ['ai-providers', 'account-vault-preferences'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'Depends on target provider pricing tier',
  },
  'admin.routing.update': {
    riskLevel: 'medium',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Update AI routing and fallback preferences',
    defaultImpact: 'Updates primary/fallback provider order or free-only mode. Prior routing snapshot is saved for rollback.',
    affectedResources: ['ai-routing', 'account-vault-preferences'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'May reduce or shift metered token spend depending on fallback order',
  },
  'admin.providers.credential_change_request': {
    riskLevel: 'high',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Request AI provider credential change',
    defaultImpact: 'Records owner approval for rotating or removing a provider key. Raw keys must still be submitted only through the encrypted BYOK route.',
    affectedResources: ['ai-credentials', 'account-vault'],
    reversibility: 'partially_reversible',
    defaultEstimatedCost: 'Provider billing depends on newly supplied account key',
  },
  'admin.extensions.propose': {
    riskLevel: 'high',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Record self-extension proposal',
    defaultImpact: 'Registers an isolated extension proposal record for owner review. Does not modify code, filesystem, or runtime behavior.',
    affectedResources: ['extension-proposals'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (proposal metadata only)',
  },
  'admin.approvals.rollback': {
    riskLevel: 'high',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Roll back prior reversible admin change',
    defaultImpact: 'Restores the saved before-change provider/routing snapshot from a previous audit entry.',
    affectedResources: ['ai-providers', 'ai-routing', 'admin-audit-log'],
    reversibility: 'reversible',
    defaultEstimatedCost: 'None (restores previous configuration)',
  },
  'admin.security.policy_change_request': {
    riskLevel: 'critical',
    autoApprovable: false,
    requiresApproval: true,
    actionLabel: 'Request critical security policy change',
    defaultImpact: 'High-sensitivity request affecting security/access/control-plane policy. Never auto-approved; cannot disable core auth or approval invariants.',
    affectedResources: ['security-policy', 'auth-boundaries', 'control-plane'],
    reversibility: 'partially_reversible',
    defaultEstimatedCost: 'None directly (security-impacting)',
  },
};

export function sanitizePlainText(raw: unknown, maxLen = MAX_TEXT_LEN): string {
  if (typeof raw !== 'string') return '';
  return redactSecretText(raw.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()).slice(0, maxLen);
}

export function redactSecretText(text: string): string {
  let out = redactSecrets(String(text || ''));
  for (const pattern of SECRET_VALUE_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }
  return out;
}

export function containsRawSecretValue(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    for (const pattern of SECRET_VALUE_PATTERNS) {
      pattern.lastIndex = 0;
      if (pattern.test(value)) return true;
    }
    return false;
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsRawSecretValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_NAME_RE.test(key) && typeof val === 'string' && val.trim().length >= 8) {
        return true;
      }
      if (containsRawSecretValue(val, depth + 1)) return true;
    }
  }
  return false;
}

export function redactSecretsDeep<T>(value: T, depth = 0): T {
  if (depth > 6 || value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactSecretText(value) as T;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsDeep(item, depth + 1)) as T;
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_NAME_RE.test(key)) {
        out[key] = '[REDACTED_SECRET]';
      } else {
        out[key] = redactSecretsDeep(val, depth + 1);
      }
    }
    return out as T;
  }
  return value;
}

function stripForbiddenKeys(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (FORBIDDEN_INPUT_KEYS.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function normalizeSource(raw: unknown): AdminClientSource {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return VALID_SOURCES.has(s) ? (s as AdminClientSource) : 'api';
}

function safeJsonParseObject(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function safeJsonParseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function inferCostTier(
  slot: KeySlotId | 'ollama',
  model: string
): 'free' | 'local' | 'paid_metered' | 'unknown' {
  if (slot === 'ollama') return 'local';
  if (slot === 'tavily' || slot === 'serper') return 'paid_metered';
  const caps = detectModelCapabilities(slot, model);
  if (caps.isFree) return 'free';
  if (slot === 'openai' || slot === 'anthropic') return 'paid_metered';
  if (slot === 'openrouter') return model.includes(':free') ? 'free' : 'paid_metered';
  if (slot === 'groq' || slot === 'gemini') return 'unknown';
  return 'unknown';
}

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
}

function mapApprovalRow(row: Record<string, unknown>): AdminApprovalRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    source: normalizeSource(row.source),
    ...(row.device_id ? { deviceId: String(row.device_id) } : {}),
    capabilityId: String(row.capability_id),
    riskLevel: String(row.risk_level) as CapabilityRiskLevel,
    autoApprovable: Boolean(row.auto_approvable),
    state: String(row.state) as AdminApprovalState,
    actionLabel: String(row.action_label),
    reason: String(row.reason),
    expectedImpact: String(row.expected_impact),
    affectedResources: safeJsonParseStringArray(row.affected_resources_json),
    reversibility: String(row.reversibility) as AdminReversibility,
    estimatedCost: String(row.estimated_cost),
    args: safeJsonParseObject(row.args_json) ?? {},
    ...(row.before_snapshot_json ? { beforeSnapshot: safeJsonParseObject(row.before_snapshot_json) } : {}),
    ...(row.after_snapshot_json ? { afterSnapshot: safeJsonParseObject(row.after_snapshot_json) } : {}),
    ...(row.result_summary ? { resultSummary: String(row.result_summary) } : {}),
    ...(row.error_message ? { errorMessage: String(row.error_message) } : {}),
    ...(row.supervisor_task_id ? { supervisorTaskId: String(row.supervisor_task_id) } : {}),
    ...(row.decided_by ? { decidedBy: String(row.decided_by) } : {}),
    ...(row.decision_reason ? { decisionReason: String(row.decision_reason) } : {}),
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
    ...(row.decided_at_ms !== null && row.decided_at_ms !== undefined
      ? { decidedAtMs: Number(row.decided_at_ms) }
      : {}),
    expiresAtMs: Number(row.expires_at_ms) || 0,
  };
}

function mapAuditRow(row: Record<string, unknown>): AdminAuditRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    actorSource: normalizeSource(row.actor_source),
    ...(row.device_id ? { deviceId: String(row.device_id) } : {}),
    eventType: String(row.event_type),
    ...(row.capability_id ? { capabilityId: String(row.capability_id) } : {}),
    ...(row.approval_id ? { approvalId: String(row.approval_id) } : {}),
    riskLevel: String(row.risk_level) as CapabilityRiskLevel,
    outcome: String(row.outcome) as AdminAuditRecord['outcome'],
    summary: String(row.summary),
    reversible: Boolean(row.reversible),
    ...(row.before_snapshot_json ? { beforeSnapshot: safeJsonParseObject(row.before_snapshot_json) } : {}),
    ...(row.after_snapshot_json ? { afterSnapshot: safeJsonParseObject(row.after_snapshot_json) } : {}),
    ...(row.rolled_back_at_ms !== null && row.rolled_back_at_ms !== undefined
      ? { rolledBackAtMs: Number(row.rolled_back_at_ms) }
      : {}),
    createdAtMs: Number(row.created_at_ms) || 0,
  };
}

function mapExtensionRow(row: Record<string, unknown>): AdminExtensionProposalRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    capabilityGap: String(row.capability_gap),
    rationale: String(row.rationale),
    proposedImplementationSummary: String(row.proposed_implementation_summary),
    isolatedWorkspaceRef: String(row.isolated_workspace_ref),
    testPlan: String(row.test_plan),
    ...(row.test_result_json ? { testResult: safeJsonParseObject(row.test_result_json) } : {}),
    state: String(row.state) as AdminExtensionState,
    ...(row.approval_id ? { approvalId: String(row.approval_id) } : {}),
    ...(row.rollback_ref ? { rollbackRef: String(row.rollback_ref) } : {}),
    createdAtMs: Number(row.created_at_ms) || 0,
    updatedAtMs: Number(row.updated_at_ms) || 0,
  };
}

function createDefaultProviderBridge(): AdminProviderBridge {
  const buildSnapshot = (ownerId: string): AdminProviderSnapshot => {
    const data = isAccountScopedOwner(ownerId) ? readAccountVault(ownerId) : null;
    return {
      activeTextProvider: data?.activeTextProvider ?? 'auto',
      secondaryTextProvider: data?.secondaryTextProvider ?? 'none',
      tertiaryTextProvider: data?.tertiaryTextProvider ?? 'none',
      freeOnlyMode: data?.freeOnlyMode === true,
      models: data?.models ? { ...data.models } : {},
    };
  };

  return {
    getPublicStatus: (_ownerId, ctx) => {
      if (!ctx?.req) return null;
      return getPublicProvidersStatus(ctx.req, ctx.sidOverride);
    },
    getSnapshot: buildSnapshot,
    isProviderConfigured: (ownerId, provider, ctx) => {
      if (ctx?.req) {
        const pub = getPublicProvidersStatus(ctx.req, ctx.sidOverride);
        return pub.providers.some((p) => p.slot === provider && p.configured);
      }
      if (!isAccountScopedOwner(ownerId)) return false;
      const data = readAccountVault(ownerId);
      if (provider === 'ollama') {
        if (data.ollamaBaseUrl) return true;
      } else if (data.keys[provider]) {
        return true;
      }
      if (data.disabledEnvSlots?.[provider]) return false;
      // Ordinary public users are BYOK-only unless explicitly allowed server-side.
      if (process.env.ALLOW_SHARED_ENV_KEYS === 'false') return false;
      const rawOwners = String(process.env.JARVIS_PLATFORM_OWNER_UIDS || '').trim();
      const uid = ownerId.slice(3).trim();
      const isOwner = Boolean(
        uid && rawOwners && rawOwners.split(',').some((p) => p.trim().replace(/^fb:/, '') === uid)
      );
      const allowEnv = isOwner
        ? process.env.ALLOW_SHARED_ENV_KEYS !== 'false'
        : process.env.ALLOW_PUBLIC_SHARED_ENV_KEYS === 'true';
      if (!allowEnv) return false;
      if (provider === 'ollama') return Boolean(process.env.OLLAMA_BASE_URL);
      const envKeyMap: Record<Exclude<TextProviderId, 'ollama'>, string | undefined> = {
        gemini: process.env.GEMINI_API_KEY,
        openrouter: process.env.OPENROUTER_API_KEY,
        groq: process.env.GROQ_API_KEY,
        openai: process.env.OPENAI_API_KEY,
        anthropic: process.env.ANTHROPIC_API_KEY,
      };
      return Boolean(envKeyMap[provider]);
    },
    applyProviderSwitch: (ownerId, input) => {
      if (!isAccountScopedOwner(ownerId)) {
        throw new Error('Authenticated account-scoped owner required to switch provider preferences.');
      }
      const before = buildSnapshot(ownerId);
      const next = readAccountVault(ownerId);
      next.activeTextProvider = input.activeTextProvider;
      if (input.activeTextProvider !== 'auto' && input.model) {
        const cleanModel = sanitizeModelInput(input.model);
        if (!cleanModel) throw new Error('Model override contains invalid characters.');
        next.models[input.activeTextProvider] = cleanModel;
      }
      next.updatedAt = Date.now();
      writeAccountVault(ownerId, next);
      const after = buildSnapshot(ownerId);
      if (input.activeTextProvider !== 'auto') {
        const fromProvider: TextProviderId =
          before.activeTextProvider === 'auto' ? 'gemini' : before.activeTextProvider;
        recordProviderSwitch(
          fromProvider,
          input.activeTextProvider,
          after.models[input.activeTextProvider] || DEFAULT_MODELS[input.activeTextProvider],
          'owner-approved admin switch',
          ownerId
        );
      }
      return { before, after };
    },
    applyRoutingUpdate: (ownerId, input) => {
      if (!isAccountScopedOwner(ownerId)) {
        throw new Error('Authenticated account-scoped owner required to update routing preferences.');
      }
      const before = buildSnapshot(ownerId);
      const next = readAccountVault(ownerId);
      if (input.primary !== undefined) next.activeTextProvider = input.primary;
      if (input.secondary !== undefined) next.secondaryTextProvider = input.secondary;
      if (input.tertiary !== undefined) next.tertiaryTextProvider = input.tertiary;
      if (typeof input.freeOnlyMode === 'boolean') next.freeOnlyMode = input.freeOnlyMode;
      next.updatedAt = Date.now();
      writeAccountVault(ownerId, next);
      return { before, after: buildSnapshot(ownerId) };
    },
    restoreSnapshot: (ownerId, snapshot) => {
      if (!isAccountScopedOwner(ownerId)) {
        throw new Error('Authenticated account-scoped owner required to roll back preferences.');
      }
      const before = buildSnapshot(ownerId);
      const next = readAccountVault(ownerId);
      next.activeTextProvider = snapshot.activeTextProvider;
      next.secondaryTextProvider = snapshot.secondaryTextProvider;
      next.tertiaryTextProvider = snapshot.tertiaryTextProvider;
      next.freeOnlyMode = snapshot.freeOnlyMode;
      next.models = { ...snapshot.models };
      next.updatedAt = Date.now();
      writeAccountVault(ownerId, next);
      return { before, after: buildSnapshot(ownerId) };
    },
    testConfiguredProvider: async (ownerId, slot, ctx) => {
      if (ctx?.req) {
        const savedKey = slot === 'ollama' ? undefined : getEffectiveKey(ctx.req, slot, ctx.sidOverride).key;
        const savedOllamaUrl =
          slot === 'ollama' ? getEffectiveOllamaBaseUrl(ctx.req, ctx.sidOverride).url : undefined;
        if (slot === 'ollama' && !savedOllamaUrl) {
          return { ok: false, status: 'missing', message: 'Ollama endpoint is not configured.' };
        }
        if (slot !== 'ollama' && !savedKey) {
          return { ok: false, status: 'missing', message: `No credential configured for "${slot}".` };
        }
        const res = await testProviderCredential({
          slot,
          apiKey: savedKey,
          baseUrl: savedOllamaUrl,
          ownerId,
        });
        if (res.ok) recordSlotVerified(ctx.req, slot);
        else if (res.status === 'rate-limited') recordSlotRateLimit(ctx.req, slot, 5 * 60 * 1000, res.message);
        else if (res.status === 'error') recordSlotError(ctx.req, slot, res.message);
        return {
          ok: res.ok,
          status: res.status,
          message: redactSecretText(res.message),
          ...(res.model ? { model: res.model } : {}),
          ...(res.errorKind ? { errorKind: res.errorKind } : {}),
          ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
        };
      }
      if (!isAccountScopedOwner(ownerId)) {
        return { ok: false, status: 'missing', message: 'Authenticated owner context required to test provider.' };
      }
      const data = readAccountVault(ownerId);
      if (slot === 'ollama') {
        if (!data.ollamaBaseUrl) {
          return { ok: false, status: 'missing', message: 'Ollama endpoint is not configured.' };
        }
        const res = await testProviderCredential({
          slot: 'ollama',
          baseUrl: data.ollamaBaseUrl,
          model: data.models.ollama,
          ownerId,
        });
        return {
          ok: res.ok,
          status: res.status,
          message: redactSecretText(res.message),
          ...(res.model ? { model: res.model } : {}),
          ...(res.errorKind ? { errorKind: res.errorKind } : {}),
          ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
        };
      }
      const key = data.keys[slot];
      if (!key) {
        return { ok: false, status: 'missing', message: `No credential configured for "${slot}".` };
      }
      const res = await testProviderCredential({
        slot,
        apiKey: key,
        model: TEXT_PROVIDER_IDS.includes(slot as TextProviderId)
          ? data.models[slot as TextProviderId]
          : undefined,
        ownerId,
      });
      return {
        ok: res.ok,
        status: res.status,
        message: redactSecretText(res.message),
        ...(res.model ? { model: res.model } : {}),
        ...(res.errorKind ? { errorKind: res.errorKind } : {}),
        ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
      };
    },
  };
}

export class AdminOpsEngine {
  private db: SqliteLike | null = null;
  private supervisor: TaskSupervisor | null = null;
  private registry: CapabilityRegistry | null = null;
  private controlPlane: ControlPlaneEngine | null = null;
  private providerBridge: AdminProviderBridge = createDefaultProviderBridge();
  private initialized = false;

  init(deps: {
    db: SqliteLike;
    supervisor: TaskSupervisor;
    registry: CapabilityRegistry;
    controlPlane?: ControlPlaneEngine | null;
    providerBridge?: AdminProviderBridge;
  }): void {
    this.db = deps.db;
    this.supervisor = deps.supervisor;
    this.registry = deps.registry;
    this.controlPlane = deps.controlPlane ?? null;
    if (deps.providerBridge) {
      this.providerBridge = deps.providerBridge;
    }
    this.ensureSchema();
    this.registerCapabilities();
    this.initialized = true;
  }

  isInitialized(): boolean {
    return this.initialized && this.db !== null;
  }

  private requireDb(): SqliteLike {
    if (!this.db) {
      throw new Error('AdminOpsEngine has not been initialized with a SQLite database.');
    }
    return this.db;
  }

  private ensureSchema(): void {
    const db = this.requireDb();
    db.exec(`
      CREATE TABLE IF NOT EXISTS admin_approvals (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'api',
        device_id TEXT,
        capability_id TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        auto_approvable INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL,
        action_label TEXT NOT NULL,
        reason TEXT NOT NULL,
        expected_impact TEXT NOT NULL,
        affected_resources_json TEXT NOT NULL,
        reversibility TEXT NOT NULL,
        estimated_cost TEXT NOT NULL,
        args_json TEXT NOT NULL,
        before_snapshot_json TEXT,
        after_snapshot_json TEXT,
        result_summary TEXT,
        error_message TEXT,
        supervisor_task_id TEXT,
        decided_by TEXT,
        decision_reason TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL,
        decided_at_ms INTEGER,
        expires_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_approvals_owner_state
        ON admin_approvals(owner_id, state, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS admin_audit_log (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        actor_source TEXT NOT NULL DEFAULT 'api',
        device_id TEXT,
        event_type TEXT NOT NULL,
        capability_id TEXT,
        approval_id TEXT,
        risk_level TEXT NOT NULL,
        outcome TEXT NOT NULL,
        summary TEXT NOT NULL,
        reversible INTEGER NOT NULL DEFAULT 0,
        before_snapshot_json TEXT,
        after_snapshot_json TEXT,
        rolled_back_at_ms INTEGER,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_audit_owner_created
        ON admin_audit_log(owner_id, created_at_ms DESC);

      CREATE TABLE IF NOT EXISTS admin_extension_proposals (
        id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        capability_gap TEXT NOT NULL,
        rationale TEXT NOT NULL,
        proposed_implementation_summary TEXT NOT NULL,
        isolated_workspace_ref TEXT NOT NULL,
        test_plan TEXT NOT NULL,
        test_result_json TEXT,
        state TEXT NOT NULL,
        approval_id TEXT,
        rollback_ref TEXT,
        created_at_ms INTEGER NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_admin_ext_owner_created
        ON admin_extension_proposals(owner_id, created_at_ms DESC);
    `);
  }

  getPolicy(capabilityId: string): AdminCapabilityPolicy | undefined {
    return ADMIN_CAPABILITY_POLICIES[capabilityId];
  }

  listPolicies(): Record<string, AdminCapabilityPolicy> {
    return { ...ADMIN_CAPABILITY_POLICIES };
  }

  private writeAudit(entry: {
    ownerId: string;
    actorSource: AdminClientSource;
    deviceId?: string;
    eventType: string;
    capabilityId?: string;
    approvalId?: string;
    riskLevel: CapabilityRiskLevel;
    outcome: AdminAuditRecord['outcome'];
    summary: string;
    reversible?: boolean;
    beforeSnapshot?: Record<string, unknown>;
    afterSnapshot?: Record<string, unknown>;
  }): AdminAuditRecord {
    const db = this.requireDb();
    const id = makeId('adm-aud');
    const now = Date.now();
    const cleanSummary = redactSecretText(entry.summary).slice(0, MAX_TEXT_LEN);
    const beforeClean = entry.beforeSnapshot ? redactSecretsDeep(entry.beforeSnapshot) : undefined;
    const afterClean = entry.afterSnapshot ? redactSecretsDeep(entry.afterSnapshot) : undefined;

    db.prepare(
      `INSERT INTO admin_audit_log (
        id, owner_id, actor_source, device_id, event_type, capability_id, approval_id,
        risk_level, outcome, summary, reversible, before_snapshot_json, after_snapshot_json,
        created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      entry.ownerId,
      entry.actorSource,
      entry.deviceId ?? null,
      entry.eventType,
      entry.capabilityId ?? null,
      entry.approvalId ?? null,
      entry.riskLevel,
      entry.outcome,
      cleanSummary,
      entry.reversible ? 1 : 0,
      beforeClean ? JSON.stringify(beforeClean) : null,
      afterClean ? JSON.stringify(afterClean) : null,
      now
    );

    return {
      id,
      ownerId: entry.ownerId,
      actorSource: entry.actorSource,
      ...(entry.deviceId ? { deviceId: entry.deviceId } : {}),
      eventType: entry.eventType,
      ...(entry.capabilityId ? { capabilityId: entry.capabilityId } : {}),
      ...(entry.approvalId ? { approvalId: entry.approvalId } : {}),
      riskLevel: entry.riskLevel,
      outcome: entry.outcome,
      summary: cleanSummary,
      reversible: Boolean(entry.reversible),
      ...(beforeClean ? { beforeSnapshot: beforeClean } : {}),
      ...(afterClean ? { afterSnapshot: afterClean } : {}),
      createdAtMs: now,
    };
  }

  inspectProviders(
    ownerId: string,
    ctx?: AdminVaultContext,
    opts?: { isPlatformOwner?: boolean }
  ): AdminProviderInspection {
    const isPlatOwner = opts?.isPlatformOwner === true;
    const pub = this.providerBridge.getPublicStatus(ownerId, ctx);
    const snap = this.providerBridge.getSnapshot(ownerId);
    const breakers = isPlatOwner
      ? getCircuitBreakerSnapshot()
      : hasOwnerCircuitActivity(ownerId)
        ? getCircuitBreakerSnapshot(Date.now(), ownerId)
        : [];
    const telemetry = isPlatOwner
      ? getTelemetrySummary()
      : hasOwnerTelemetryActivity(ownerId)
        ? getTelemetrySummary(ownerId)
        : null;

    const providers = pub
      ? pub.providers.map((p) => ({
          slot: p.slot,
          label: p.label,
          configured: p.configured,
          status: p.status,
          source: p.source,
          maskedKey: p.maskedKey,
          model: p.model,
          defaultModel: p.defaultModel,
          costTier: inferCostTier(p.slot, p.model),
          ...(p.lastError ? { lastError: redactSecretText(p.lastError) } : {}),
          ...(p.lastErrorKind ? { lastErrorKind: p.lastErrorKind } : {}),
          ...(p.rateLimitedUntil ? { rateLimitedUntil: p.rateLimitedUntil } : {}),
          ...(p.avgResponseMs !== undefined ? { avgResponseMs: p.avgResponseMs } : {}),
        }))
      : [...TEXT_PROVIDER_IDS, 'tavily', 'serper'].map((slot) => {
          const typedSlot = slot as KeySlotId | 'ollama';
          const isText = TEXT_PROVIDER_IDS.includes(slot as TextProviderId);
          const configured = isText
            ? this.providerBridge.isProviderConfigured(ownerId, slot as TextProviderId, ctx)
            : false;
          const model = isText ? snap.models[slot as TextProviderId] || DEFAULT_MODELS[slot as TextProviderId] : 'default';
          return {
            slot: typedSlot,
            label: slot,
            configured,
            status: (configured ? 'unverified' : 'missing') as ProviderHealthState,
            source: configured ? 'account' : 'none',
            maskedKey: null,
            model,
            defaultModel: isText ? DEFAULT_MODELS[slot as TextProviderId] : 'default',
            costTier: inferCostTier(typedSlot, model),
          };
        });

    const configuredText = providers.filter(
      (p) => TEXT_PROVIDER_IDS.includes(p.slot as TextProviderId) && p.configured
    );
    const openBreakerProviders = new Set(
      breakers.filter((b) => b.state === 'open').map((b) => b.provider)
    );
    const fallbackRecommendations: AdminProviderInspection['fallbackRecommendations'] = [];
    for (const p of configuredText) {
      const pid = p.slot as TextProviderId;
      if (pid === snap.activeTextProvider) continue;
      if (p.status === 'rate-limited' || p.status === 'error' || openBreakerProviders.has(pid)) continue;
      const tier: 'free' | 'local' | 'paid_metered' =
        p.costTier === 'free' ? 'free' : p.costTier === 'local' ? 'local' : 'paid_metered';
      fallbackRecommendations.push({
        provider: pid,
        model: p.model,
        costTier: tier,
        reason:
          tier === 'free'
            ? 'Configured free-tier fallback.'
            : tier === 'local'
              ? 'Configured local provider fallback with no metered API cost.'
              : 'Configured healthy fallback provider.',
      });
    }

    return {
      vaultMode: pub?.vaultMode ?? 'account-encrypted',
      activeTextProvider: pub?.activeTextProvider ?? snap.activeTextProvider,
      secondaryTextProvider: pub?.secondaryTextProvider ?? snap.secondaryTextProvider,
      tertiaryTextProvider: pub?.tertiaryTextProvider ?? snap.tertiaryTextProvider,
      freeOnlyMode: pub?.freeOnlyMode ?? snap.freeOnlyMode,
      effectiveTextProvider: pub?.effectiveTextProvider ?? (snap.activeTextProvider === 'auto' ? null : snap.activeTextProvider),
      effectiveTextModel: pub?.effectiveTextModel ?? null,
      configuredCount: configuredText.length,
      providers,
      circuitBreakers: breakers,
      fallbackRecommendations,
      openRouterFreeCatalogCount: OPENROUTER_FREE_MODELS.length,
      telemetrySession: telemetry
        ? telemetry.session
        : ({
            startedAt: 0,
            totalRequests: 0,
            inputTokens: 0,
            outputTokens: 0,
            reasoningTokens: 0,
            actualUsageRequests: 0,
            estimatedUsageRequests: 0,
            avgLatencyMs: 0,
            lastTtftMs: null,
            failedRequests: 0,
            emptyResponses: 0,
            rateLimitEvents: 0,
            providerSwitches: 0,
            desktopTaskRuns: 0,
            totalAiCallsForDesktop: 0,
            estimatedTokensSaved: 0,
          } as ReturnType<typeof getTelemetrySummary>['session']),
    };
  }

  getOverview(
    ownerId: string,
    ctx?: AdminVaultContext,
    opts?: { isPlatformOwner?: boolean }
  ) {
    const isPlatOwner = opts?.isPlatformOwner === true;
    const providers = this.inspectProviders(ownerId, ctx, { isPlatformOwner: isPlatOwner });
    const devicesRes = this.controlPlane?.isInitialized()
      ? this.controlPlane.listDevices(ownerId)
      : null;
    const devices = devicesRes?.ok && devicesRes.data ? devicesRes.data : [];
    const activeTasks = this.supervisor?.getActiveTasks(ownerId) ?? [];
    const pendingApprovals = this.listApprovals(ownerId, 'pending');
    const recentAudit = this.listAuditLogs(ownerId, 20);
    const extensions = isPlatOwner ? this.listExtensionProposals(ownerId) : [];

    return {
      ok: true,
      scope: isPlatOwner ? 'platform' : 'workspace',
      ...(isPlatOwner
        ? {
            platform: {
              storageEngine: this.controlPlane?.isInitialized()
                ? this.controlPlane.getDeploymentStatus().storageEngine
                : 'sqlite_single_instance',
              capabilityStats: this.registry?.getStats() ?? null,
              selfExtensionEngine: {
                implemented: false,
                mode: 'proposal_registry_only',
                note: 'No autonomous filesystem self-extension engine is installed; proposals are tracked for owner approval only.',
              },
              crossPlatformPolicy: {
                webWindowsAndroidSharedAuth: true,
                windowsLocalApprovalPreserved: true,
                conversationalApprovalsAccepted: false,
              },
            },
          }
        : {}),
      providers,
      devices: {
        total: devices.length,
        online: devices.filter((d) => d.online).length,
        revoked: devices.filter((d) => d.status === 'revoked' || Boolean(d.revokedAtMs)).length,
        items: devices.map((d) => ({
          id: d.deviceId,
          name: d.displayName,
          deviceType: d.deviceType,
          status: d.status,
          online: d.online,
          capabilities: d.capabilities,
          lastSeenAtMs: d.lastSeenAtMs,
          revoked: d.status === 'revoked' || Boolean(d.revokedAtMs),
        })),
      },
      tasks: {
        activeCount: activeTasks.length,
        waitingForApprovalCount: activeTasks.filter((t) => t.state === 'waiting_for_approval').length,
        items: activeTasks.slice(0, 25),
      },
      approvals: {
        pendingCount: pendingApprovals.length,
        pending: pendingApprovals,
      },
      ...(isPlatOwner
        ? {
            extensions: {
              total: extensions.length,
              items: extensions.slice(0, 20),
            },
          }
        : {}),
      audit: recentAudit,
    };
  }

  listApprovals(ownerId: string, state?: AdminApprovalState): AdminApprovalRecord[] {
    const db = this.requireDb();
    this.expireStaleApprovals(ownerId);
    const rows = state
      ? db
          .prepare(
            `SELECT * FROM admin_approvals
             WHERE owner_id = ? AND state = ?
             ORDER BY created_at_ms DESC LIMIT ?`
          )
          .all(ownerId, state, MAX_APPROVALS_RETURN)
      : db
          .prepare(
            `SELECT * FROM admin_approvals
             WHERE owner_id = ?
             ORDER BY created_at_ms DESC LIMIT ?`
          )
          .all(ownerId, MAX_APPROVALS_RETURN);
    return rows.map(mapApprovalRow);
  }

  getApproval(ownerId: string, approvalId: string): AdminApprovalRecord | null {
    const db = this.requireDb();
    const row = db
      .prepare(`SELECT * FROM admin_approvals WHERE id = ? AND owner_id = ?`)
      .get(approvalId, ownerId);
    return row ? mapApprovalRow(row) : null;
  }

  listAuditLogs(ownerId: string, limit = 50): AdminAuditRecord[] {
    const db = this.requireDb();
    const safeLimit = Math.max(1, Math.min(MAX_AUDIT_RETURN, Math.round(limit)));
    const rows = db
      .prepare(
        `SELECT * FROM admin_audit_log
         WHERE owner_id = ?
         ORDER BY created_at_ms DESC LIMIT ?`
      )
      .all(ownerId, safeLimit);
    return rows.map(mapAuditRow);
  }

  listExtensionProposals(ownerId: string): AdminExtensionProposalRecord[] {
    const db = this.requireDb();
    const rows = db
      .prepare(
        `SELECT * FROM admin_extension_proposals
         WHERE owner_id = ?
         ORDER BY created_at_ms DESC LIMIT ?`
      )
      .all(ownerId, MAX_EXTENSIONS_RETURN);
    return rows.map(mapExtensionRow);
  }

  private expireStaleApprovals(ownerId: string): void {
    const db = this.requireDb();
    const now = Date.now();
    const stale = db
      .prepare(
        `SELECT id, supervisor_task_id, capability_id, risk_level
         FROM admin_approvals
         WHERE owner_id = ? AND state = 'pending' AND expires_at_ms <= ?`
      )
      .all(ownerId, now);
    for (const row of stale) {
      db.prepare(
        `UPDATE admin_approvals SET state = 'cancelled', decision_reason = ?, updated_at_ms = ?
         WHERE id = ? AND owner_id = ? AND state = 'pending'`
      ).run('Approval expired before owner decision.', now, String(row.id), ownerId);
      if (row.supervisor_task_id && this.supervisor) {
        this.supervisor.confirmTaskCancelled(
          String(row.supervisor_task_id),
          ownerId,
          'Admin approval expired.'
        );
      }
      this.writeAudit({
        ownerId,
        actorSource: 'system',
        eventType: 'approval_expired',
        capabilityId: String(row.capability_id),
        approvalId: String(row.id),
        riskLevel: String(row.risk_level) as CapabilityRiskLevel,
        outcome: 'cancelled',
        summary: `Approval ${String(row.id)} expired before explicit owner decision.`,
      });
    }
  }

  submitApprovalRequest(params: {
    ownerId: string;
    isPlatformOwner?: boolean;
    source?: unknown;
    deviceId?: unknown;
    capabilityId: string;
    reason?: unknown;
    expectedImpact?: unknown;
    estimatedCost?: unknown;
    args?: unknown;
    ttlMs?: number;
  }): AdminOpsResult<AdminApprovalRecord> {
    if (!params.ownerId || !params.ownerId.trim()) {
      return { ok: false, status: 401, errorCode: 'UNAUTHORIZED', error: 'Authentication required.' };
    }
    const capabilityId = String(params.capabilityId || '').trim();
    const policy = ADMIN_CAPABILITY_POLICIES[capabilityId];
    if (!policy) {
      return {
        ok: false,
        status: 404,
        errorCode: 'UNKNOWN_ADMIN_CAPABILITY',
        error: `Unknown administrative capability "${capabilityId}".`,
      };
    }
    if (isPlatformOwnerCapability(capabilityId) && params.isPlatformOwner !== true) {
      this.writeAudit({
        ownerId: params.ownerId,
        actorSource: normalizeSource(params.source),
        deviceId: sanitizePlainText(params.deviceId, 80) || undefined,
        eventType: 'platform_owner_denied',
        capabilityId,
        riskLevel: policy.riskLevel,
        outcome: 'blocked',
        summary: `Denied platform-owner capability "${capabilityId}" for non-platform-owner account.`,
      });
      return {
        ok: false,
        status: 403,
        errorCode: 'PLATFORM_OWNER_REQUIRED',
        error: 'Platform owner authorization required for this administrative action.',
      };
    }

    const rawArgs = stripForbiddenKeys(params.args);
    // Reject raw API keys / bearer tokens from any admin request payload without echoing them.
    if (containsRawSecretValue(rawArgs)) {
      this.writeAudit({
        ownerId: params.ownerId,
        actorSource: normalizeSource(params.source),
        deviceId: sanitizePlainText(params.deviceId, 80) || undefined,
        eventType: 'secret_in_admin_args_blocked',
        capabilityId,
        riskLevel: policy.riskLevel,
        outcome: 'blocked',
        summary: `Blocked admin request for ${capabilityId}: raw secret material is not permitted in admin arguments.`,
      });
      return {
        ok: false,
        status: 400,
        errorCode: 'SECRET_NOT_ALLOWED',
        error:
          'Raw API keys or tokens are not permitted in administrative requests. Use the encrypted BYOK route directly.',
      };
    }

    const reason = sanitizePlainText(params.reason, 400);
    if (!reason) {
      return {
        ok: false,
        status: 400,
        errorCode: 'REASON_REQUIRED',
        error: 'Provide a clear reason describing why this administrative action is requested.',
      };
    }

    // Hard security boundary: never accept critical requests that try to disable core safeguards.
    if (
      capabilityId === 'admin.security.policy_change_request' &&
      SECURITY_DISABLE_ATTEMPT_RE.test(
        `${reason} ${sanitizePlainText(rawArgs.policyChange, 400)} ${sanitizePlainText(rawArgs.description, 400)}`
      )
    ) {
      this.writeAudit({
        ownerId: params.ownerId,
        actorSource: normalizeSource(params.source),
        deviceId: sanitizePlainText(params.deviceId, 80) || undefined,
        eventType: 'security_boundary_blocked',
        capabilityId,
        riskLevel: 'critical',
        outcome: 'blocked',
        summary: 'Blocked critical policy request attempting to weaken authentication, approval, or secrecy controls.',
      });
      return {
        ok: false,
        status: 403,
        errorCode: 'SECURITY_BOUNDARY_VIOLATION',
        error: 'Disabling or weakening authentication, approval gates, or credential secrecy is not permitted.',
      };
    }

    // Pre-validate switch targets early so unconfigured providers cannot even create bogus pending switches.
    if (capabilityId === 'admin.providers.switch') {
      const target = String(rawArgs.provider || '').trim();
      if (target !== 'auto' && !TEXT_PROVIDER_IDS.includes(target as TextProviderId)) {
        return {
          ok: false,
          status: 400,
          errorCode: 'INVALID_PROVIDER',
          error: `Unsupported provider "${target}".`,
        };
      }
      if (
        target !== 'auto' &&
        !this.providerBridge.isProviderConfigured(params.ownerId, target as TextProviderId)
      ) {
        return {
          ok: false,
          status: 400,
          errorCode: 'PROVIDER_NOT_CONFIGURED',
          error: `Provider "${target}" is not configured for this account. Configure it securely before switching.`,
        };
      }
    }

    const db = this.requireDb();
    const id = makeId('adm-apr');
    const now = Date.now();
    const ttl = Math.max(60_000, Math.min(24 * 60 * 60 * 1000, params.ttlMs ?? DEFAULT_APPROVAL_TTL_MS));
    const expiresAtMs = now + ttl;
    const source = normalizeSource(params.source);
    const deviceId = sanitizePlainText(params.deviceId, 80) || undefined;
    const expectedImpact = sanitizePlainText(params.expectedImpact, 400) || policy.defaultImpact;
    const estimatedCost = sanitizePlainText(params.estimatedCost, 200) || policy.defaultEstimatedCost;
    const sanitizedArgs = redactSecretsDeep(rawArgs);

    let supervisorTaskId: string | undefined;
    if (this.supervisor) {
      const task = this.supervisor.startTask({
        ownerId: params.ownerId,
        name: policy.actionLabel,
        module: 'admin',
        capabilityId,
        state: 'waiting_for_approval',
        stage: 'Awaiting explicit owner approval',
        cancellable: true,
        idempotent: policy.riskLevel === 'low',
        source: source === 'web' || source === 'windows' || source === 'android' ? 'api' : source,
        approvalPrompt: `${policy.actionLabel}: ${reason}`,
        metadata: { approvalId: id, riskLevel: policy.riskLevel, originSource: source },
      });
      supervisorTaskId = task.id;
    }

    db.prepare(
      `INSERT INTO admin_approvals (
        id, owner_id, source, device_id, capability_id, risk_level, auto_approvable, state,
        action_label, reason, expected_impact, affected_resources_json, reversibility,
        estimated_cost, args_json, supervisor_task_id, created_at_ms, updated_at_ms, expires_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      params.ownerId,
      source,
      deviceId ?? null,
      capabilityId,
      policy.riskLevel,
      policy.autoApprovable ? 1 : 0,
      policy.actionLabel,
      reason,
      expectedImpact,
      JSON.stringify(policy.affectedResources),
      policy.reversibility,
      estimatedCost,
      JSON.stringify(sanitizedArgs),
      supervisorTaskId ?? null,
      now,
      now,
      expiresAtMs
    );

    const record = this.getApproval(params.ownerId, id)!;
    this.writeAudit({
      ownerId: params.ownerId,
      actorSource: source,
      deviceId,
      eventType: 'approval_requested',
      capabilityId,
      approvalId: id,
      riskLevel: policy.riskLevel,
      outcome: 'pending',
      summary: `Requested ${policy.riskLevel.toUpperCase()} action "${policy.actionLabel}" from ${source}.`,
    });

    return { ok: true, status: 201, data: record };
  }

  async approveRequest(params: {
    ownerId: string;
    isPlatformOwner?: boolean;
    approvalId: string;
    decisionReason?: unknown;
    source?: unknown;
    deviceId?: unknown;
    vaultCtx?: AdminVaultContext;
  }): Promise<AdminOpsResult<AdminApprovalRecord>> {
    const db = this.requireDb();
    this.expireStaleApprovals(params.ownerId);

    const existing = this.getApproval(params.ownerId, params.approvalId);
    if (!existing) {
      return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Approval request not found.' };
    }
    if (isPlatformOwnerCapability(existing.capabilityId) && params.isPlatformOwner !== true) {
      return {
        ok: false,
        status: 403,
        errorCode: 'PLATFORM_OWNER_REQUIRED',
        error: 'Platform owner authorization required to approve this action.',
      };
    }
    if (existing.state !== 'pending') {
      return {
        ok: false,
        status: 409,
        errorCode: 'INVALID_STATE',
        error: `Approval request is already "${existing.state}" and cannot be approved again.`,
      };
    }

    const now = Date.now();
    const decisionReason = sanitizePlainText(params.decisionReason, 300) || 'Approved explicitly by owner.';
    const source = normalizeSource(params.source);
    const deviceId = sanitizePlainText(params.deviceId, 80) || undefined;

    // Atomic single-use transition so concurrent approve calls cannot double-execute.
    const changed = db
      .prepare(
        `UPDATE admin_approvals
         SET state = 'approved', decided_by = ?, decision_reason = ?, decided_at_ms = ?, updated_at_ms = ?
         WHERE id = ? AND owner_id = ? AND state = 'pending' AND expires_at_ms > ?`
      )
      .run(params.ownerId, decisionReason, now, now, params.approvalId, params.ownerId, now) as {
      changes?: number;
    };
    if (!changed || (typeof changed.changes === 'number' && changed.changes !== 1)) {
      return {
        ok: false,
        status: 409,
        errorCode: 'ALREADY_DECIDED',
        error: 'Approval request could not be transitioned (already decided or expired).',
      };
    }

    if (existing.supervisorTaskId && this.supervisor) {
      this.supervisor.updateTaskProgress(
        existing.supervisorTaskId,
        { state: 'running', stage: 'Executing approved admin action', progressPct: 40 },
        params.ownerId
      );
    }

    if (!this.registry) {
      return { ok: false, status: 500, errorCode: 'REGISTRY_UNAVAILABLE', error: 'Capability registry unavailable.' };
    }

    let beforeSnapshot: Record<string, unknown> | undefined;
    let afterSnapshot: Record<string, unknown> | undefined;
    if (
      existing.capabilityId === 'admin.providers.switch' ||
      existing.capabilityId === 'admin.routing.update' ||
      existing.capabilityId === 'admin.approvals.rollback'
    ) {
      beforeSnapshot = this.providerBridge.getSnapshot(params.ownerId) as unknown as Record<string, unknown>;
    }

    const execResult = await this.registry.execute(existing.capabilityId, existing.args, {
      ownerId: params.ownerId,
      source: source === 'web' || source === 'windows' || source === 'android' ? 'api' : source,
      taskId: existing.supervisorTaskId,
      approvalVerified: true, // Strictly server-side after atomic owner approval check above
      ...(params.isPlatformOwner ? { grantedPermissions: new Set(['platform_owner']) } : {}),
    });

    if (beforeSnapshot) {
      afterSnapshot = this.providerBridge.getSnapshot(params.ownerId) as unknown as Record<string, unknown>;
    }

    const finishTime = Date.now();
    const reversible =
      existing.capabilityId === 'admin.providers.switch' ||
      existing.capabilityId === 'admin.routing.update';

    if (execResult.ok) {
      db.prepare(
        `UPDATE admin_approvals
         SET state = 'executed', result_summary = ?, before_snapshot_json = ?, after_snapshot_json = ?, updated_at_ms = ?
         WHERE id = ? AND owner_id = ?`
      ).run(
        redactSecretText(execResult.message).slice(0, MAX_TEXT_LEN),
        beforeSnapshot ? JSON.stringify(redactSecretsDeep(beforeSnapshot)) : null,
        afterSnapshot ? JSON.stringify(redactSecretsDeep(afterSnapshot)) : null,
        finishTime,
        existing.id,
        params.ownerId
      );
      if (existing.supervisorTaskId && this.supervisor) {
        this.supervisor.completeTask(
          existing.supervisorTaskId,
          params.ownerId,
          redactSecretText(execResult.message).slice(0, 220)
        );
      }
      this.writeAudit({
        ownerId: params.ownerId,
        actorSource: source,
        deviceId,
        eventType: 'approval_executed',
        capabilityId: existing.capabilityId,
        approvalId: existing.id,
        riskLevel: existing.riskLevel,
        outcome: 'executed',
        summary: execResult.message,
        reversible,
        beforeSnapshot,
        afterSnapshot,
      });
      return { ok: true, status: 200, data: this.getApproval(params.ownerId, existing.id)! };
    }

    db.prepare(
      `UPDATE admin_approvals
       SET state = 'failed', error_message = ?, before_snapshot_json = ?, updated_at_ms = ?
       WHERE id = ? AND owner_id = ?`
    ).run(
      redactSecretText(execResult.message).slice(0, MAX_TEXT_LEN),
      beforeSnapshot ? JSON.stringify(redactSecretsDeep(beforeSnapshot)) : null,
      finishTime,
      existing.id,
      params.ownerId
    );
    if (existing.supervisorTaskId && this.supervisor) {
      this.supervisor.failTask(
        existing.supervisorTaskId,
        params.ownerId,
        redactSecretText(execResult.message).slice(0, 220)
      );
    }
    this.writeAudit({
      ownerId: params.ownerId,
      actorSource: source,
      deviceId,
      eventType: 'approval_execution_failed',
      capabilityId: existing.capabilityId,
      approvalId: existing.id,
      riskLevel: existing.riskLevel,
      outcome: 'failed',
      summary: execResult.message,
    });
    return {
      ok: false,
      status: execResult.errorCode === 'SECURITY_BOUNDARY_VIOLATION' ? 403 : 400,
      errorCode: execResult.errorCode || 'EXECUTION_FAILED',
      error: redactSecretText(execResult.message),
      data: this.getApproval(params.ownerId, existing.id)!,
    };
  }

  rejectRequest(params: {
    ownerId: string;
    approvalId: string;
    decisionReason?: unknown;
    source?: unknown;
    deviceId?: unknown;
  }): AdminOpsResult<AdminApprovalRecord> {
    const db = this.requireDb();
    this.expireStaleApprovals(params.ownerId);

    const existing = this.getApproval(params.ownerId, params.approvalId);
    if (!existing) {
      return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Approval request not found.' };
    }
    if (existing.state !== 'pending') {
      return {
        ok: false,
        status: 409,
        errorCode: 'INVALID_STATE',
        error: `Approval request is already "${existing.state}".`,
      };
    }

    const now = Date.now();
    const reason = sanitizePlainText(params.decisionReason, 300) || 'Rejected by owner.';
    db.prepare(
      `UPDATE admin_approvals
       SET state = 'rejected', decided_by = ?, decision_reason = ?, decided_at_ms = ?, updated_at_ms = ?
       WHERE id = ? AND owner_id = ? AND state = 'pending'`
    ).run(params.ownerId, reason, now, now, existing.id, params.ownerId);

    if (existing.supervisorTaskId && this.supervisor) {
      this.supervisor.confirmTaskCancelled(
        existing.supervisorTaskId,
        params.ownerId,
        `Rejected by owner: ${reason}`
      );
    }

    this.writeAudit({
      ownerId: params.ownerId,
      actorSource: normalizeSource(params.source),
      deviceId: sanitizePlainText(params.deviceId, 80) || undefined,
      eventType: 'approval_rejected',
      capabilityId: existing.capabilityId,
      approvalId: existing.id,
      riskLevel: existing.riskLevel,
      outcome: 'rejected',
      summary: `Rejected "${existing.actionLabel}": ${reason}`,
    });

    return { ok: true, status: 200, data: this.getApproval(params.ownerId, existing.id)! };
  }

  async cancelRequest(params: {
    ownerId: string;
    approvalId: string;
    reason?: unknown;
    source?: unknown;
    deviceId?: unknown;
  }): Promise<AdminOpsResult<AdminApprovalRecord>> {
    const db = this.requireDb();
    const existing = this.getApproval(params.ownerId, params.approvalId);
    if (!existing) {
      return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Approval request not found.' };
    }
    if (existing.state !== 'pending') {
      return {
        ok: false,
        status: 409,
        errorCode: 'INVALID_STATE',
        error: `Approval request is already "${existing.state}".`,
      };
    }

    const now = Date.now();
    const reason = sanitizePlainText(params.reason, 300) || 'Cancelled by owner.';
    db.prepare(
      `UPDATE admin_approvals
       SET state = 'cancelled', decided_by = ?, decision_reason = ?, decided_at_ms = ?, updated_at_ms = ?
       WHERE id = ? AND owner_id = ? AND state = 'pending'`
    ).run(params.ownerId, reason, now, now, existing.id, params.ownerId);

    if (existing.supervisorTaskId && this.supervisor) {
      await this.supervisor.cancelTask(existing.supervisorTaskId, params.ownerId, reason);
    }

    this.writeAudit({
      ownerId: params.ownerId,
      actorSource: normalizeSource(params.source),
      deviceId: sanitizePlainText(params.deviceId, 80) || undefined,
      eventType: 'approval_cancelled',
      capabilityId: existing.capabilityId,
      approvalId: existing.id,
      riskLevel: existing.riskLevel,
      outcome: 'cancelled',
      summary: `Cancelled "${existing.actionLabel}": ${reason}`,
    });

    return { ok: true, status: 200, data: this.getApproval(params.ownerId, existing.id)! };
  }

  rollbackAuditEntry(params: {
    ownerId: string;
    auditId: string;
    source?: unknown;
    deviceId?: unknown;
  }): AdminOpsResult<{
    restoredFromAuditId: string;
    before: AdminProviderSnapshot;
    after: AdminProviderSnapshot;
    auditEntry: AdminAuditRecord;
  }> {
    const db = this.requireDb();
    const row = db
      .prepare(`SELECT * FROM admin_audit_log WHERE id = ? AND owner_id = ?`)
      .get(params.auditId, params.ownerId);
    if (!row) {
      return { ok: false, status: 404, errorCode: 'NOT_FOUND', error: 'Audit record not found.' };
    }
    const audit = mapAuditRow(row);
    if (!audit.reversible || !audit.beforeSnapshot) {
      return {
        ok: false,
        status: 400,
        errorCode: 'NOT_REVERSIBLE',
        error: 'This audit entry does not have a reversible configuration snapshot.',
      };
    }
    if (audit.rolledBackAtMs) {
      return {
        ok: false,
        status: 409,
        errorCode: 'ALREADY_ROLLED_BACK',
        error: 'This audit entry has already been rolled back.',
      };
    }

    const snap = audit.beforeSnapshot as unknown as AdminProviderSnapshot;
    const restored = this.providerBridge.restoreSnapshot(params.ownerId, {
      activeTextProvider:
        snap.activeTextProvider === 'auto' || TEXT_PROVIDER_IDS.includes(snap.activeTextProvider)
          ? snap.activeTextProvider
          : 'auto',
      secondaryTextProvider:
        snap.secondaryTextProvider === 'none' || TEXT_PROVIDER_IDS.includes(snap.secondaryTextProvider)
          ? snap.secondaryTextProvider
          : 'none',
      tertiaryTextProvider:
        snap.tertiaryTextProvider === 'none' || TEXT_PROVIDER_IDS.includes(snap.tertiaryTextProvider)
          ? snap.tertiaryTextProvider
          : 'none',
      freeOnlyMode: snap.freeOnlyMode === true,
      models: snap.models && typeof snap.models === 'object' ? { ...snap.models } : {},
    });

    const now = Date.now();
    db.prepare(`UPDATE admin_audit_log SET rolled_back_at_ms = ? WHERE id = ? AND owner_id = ?`).run(
      now,
      audit.id,
      params.ownerId
    );

    const newAudit = this.writeAudit({
      ownerId: params.ownerId,
      actorSource: normalizeSource(params.source),
      deviceId: sanitizePlainText(params.deviceId, 80) || undefined,
      eventType: 'config_rolled_back',
      capabilityId: audit.capabilityId,
      approvalId: audit.approvalId,
      riskLevel: 'high',
      outcome: 'rolled_back',
      summary: `Rolled back "${audit.capabilityId || audit.eventType}" to snapshot from ${audit.id}.`,
      reversible: false,
      beforeSnapshot: restored.before as unknown as Record<string, unknown>,
      afterSnapshot: restored.after as unknown as Record<string, unknown>,
    });

    return {
      ok: true,
      status: 200,
      data: {
        restoredFromAuditId: audit.id,
        before: restored.before,
        after: restored.after,
        auditEntry: newAudit,
      },
    };
  }

  proposeExtension(params: {
    ownerId: string;
    isPlatformOwner?: boolean;
    capabilityGap: unknown;
    rationale: unknown;
    proposedImplementationSummary: unknown;
    isolatedWorkspaceRef?: unknown;
    testPlan?: unknown;
    source?: unknown;
    deviceId?: unknown;
  }): AdminOpsResult<{ proposal: AdminExtensionProposalRecord; approval: AdminApprovalRecord }> {
    if (params.isPlatformOwner !== true) {
      return {
        ok: false,
        status: 403,
        errorCode: 'PLATFORM_OWNER_REQUIRED',
        error: 'Platform owner authorization required to propose extensions.',
      };
    }
    const gap = sanitizePlainText(params.capabilityGap, 300);
    const rationale = sanitizePlainText(params.rationale, 500);
    const summary = sanitizePlainText(params.proposedImplementationSummary, 600);
    if (!gap || !rationale || !summary) {
      return {
        ok: false,
        status: 400,
        errorCode: 'INVALID_PROPOSAL',
        error: 'Provide capabilityGap, rationale, and proposedImplementationSummary.',
      };
    }
    const workspaceRef =
      sanitizePlainText(params.isolatedWorkspaceRef, 160) || `isolated-proposal/${makeId('ext')}`;
    const testPlan =
      sanitizePlainText(params.testPlan, 400) ||
      'Run unit tests, permission checks, and rollback check before owner review.';

    const approvalRes = this.submitApprovalRequest({
      ownerId: params.ownerId,
      isPlatformOwner: params.isPlatformOwner,
      source: params.source,
      deviceId: params.deviceId,
      capabilityId: 'admin.extensions.propose',
      reason: `Extension proposal for gap: ${gap}`,
      expectedImpact:
        'Creates a reviewable extension proposal record only. No filesystem writes or runtime code execution occur.',
      args: { capabilityGap: gap, isolatedWorkspaceRef: workspaceRef },
    });
    if (!approvalRes.ok || !approvalRes.data) {
      return { ok: false, status: approvalRes.status, errorCode: approvalRes.errorCode, error: approvalRes.error };
    }

    const db = this.requireDb();
    const id = makeId('adm-ext');
    const now = Date.now();
    db.prepare(
      `INSERT INTO admin_extension_proposals (
        id, owner_id, capability_gap, rationale, proposed_implementation_summary,
        isolated_workspace_ref, test_plan, state, approval_id, rollback_ref,
        created_at_ms, updated_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?, ?, ?)`
    ).run(
      id,
      params.ownerId,
      gap,
      rationale,
      summary,
      workspaceRef,
      testPlan,
      approvalRes.data.id,
      `rollback:${id}`,
      now,
      now
    );

    const row = db
      .prepare(`SELECT * FROM admin_extension_proposals WHERE id = ? AND owner_id = ?`)
      .get(id, params.ownerId)!;

    return {
      ok: true,
      status: 201,
      data: { proposal: mapExtensionRow(row), approval: approvalRes.data },
    };
  }

  private registerCapabilities(): void {
    const reg = this.registry;
    if (!reg) return;

    const executeLow = (
      id: string,
      description: string,
      keywords: readonly string[],
      handler: (args: Record<string, unknown>, ownerId: string) => Promise<CapabilityExecutionResult> | CapabilityExecutionResult
    ) => {
      const policy = ADMIN_CAPABILITY_POLICIES[id];
      reg.register({
        id,
        module: 'admin',
        executorKind: 'builtin',
        name: policy.actionLabel,
        description,
        keywords,
        riskLevel: policy.riskLevel,
        cancellable: false,
        idempotent: true,
        requiresApproval: false,
        requiresOwner: true,
        ...(isPlatformOwnerCapability(id) ? { requiredPermission: 'platform_owner' } : {}),
        parameters: {},
        handler: async (args, ctx) => {
          const result = await handler(args, ctx.ownerId);
          this.writeAudit({
            ownerId: ctx.ownerId,
            actorSource: normalizeSource(ctx.source),
            eventType: 'low_risk_inspection',
            capabilityId: id,
            riskLevel: 'low',
            outcome: result.ok ? 'allowed' : 'failed',
            summary: result.message,
          });
          return result;
        },
      });
    };

    executeLow(
      'admin.providers.inspect',
      'Inspect configured AI providers, health, circuit breakers, and fallback options without exposing keys.',
      ['admin', 'providers', 'health', 'models', 'diagnostics'],
      (_args, ownerId) => ({
        ok: true,
        status: 'completed',
        message: 'Inspected configured AI providers.',
        data: this.inspectProviders(ownerId),
      })
    );

    executeLow(
      'admin.platform.health',
      'Inspect overall Jarvis module health, task counts, and control-plane status (platform owner only).',
      ['admin', 'platform', 'health', 'status'],
      (_args, ownerId) => {
        const overview = this.getOverview(ownerId, undefined, { isPlatformOwner: true });
        return {
          ok: true,
          status: 'completed',
          message: 'Collected platform health summary.',
          data: {
            platform: overview.platform,
            activeTasks: overview.tasks.activeCount,
            pendingApprovals: overview.approvals.pendingCount,
            devicesOnline: overview.devices.online,
            configuredProviders: overview.providers.configuredCount,
          },
        };
      }
    );

    executeLow(
      'admin.devices.inspect',
      'Inspect registered devices authorized for the current owner (no credentials exposed).',
      ['admin', 'devices', 'control-plane'],
      (_args, ownerId) => {
        const res = this.controlPlane?.isInitialized()
          ? this.controlPlane.listDevices(ownerId)
          : null;
        const items = res?.ok && res.data
          ? res.data.map((d) => ({
              id: d.deviceId,
              name: d.displayName,
              deviceType: d.deviceType,
              status: d.status,
              online: d.online,
              capabilities: d.capabilities,
              lastSeenAtMs: d.lastSeenAtMs,
              revoked: d.status === 'revoked' || Boolean(d.revokedAtMs),
            }))
          : [];
        return {
          ok: true,
          status: 'completed',
          message: `Found ${items.length} authorized device(s).`,
          data: items,
        };
      }
    );

    executeLow(
      'admin.tasks.inspect',
      'Inspect active and recent supervised tasks for the current owner.',
      ['admin', 'tasks', 'supervisor'],
      (_args, ownerId) => ({
        ok: true,
        status: 'completed',
        message: 'Collected active and recent tasks.',
        data: {
          active: this.supervisor?.getActiveTasks(ownerId) ?? [],
          history: this.supervisor?.getTaskHistory(ownerId, 20) ?? [],
        },
      })
    );

    executeLow(
      'admin.audit.inspect',
      'Inspect owner-scoped administrative audit events.',
      ['admin', 'audit', 'history'],
      (_args, ownerId) => ({
        ok: true,
        status: 'completed',
        message: 'Loaded administrative audit trail.',
        data: this.listAuditLogs(ownerId, 50),
      })
    );

    executeLow(
      'admin.extensions.list',
      'List self-extension proposals and approval statuses.',
      ['admin', 'extensions', 'proposals'],
      (_args, ownerId) => ({
        ok: true,
        status: 'completed',
        message: 'Loaded extension proposals.',
        data: this.listExtensionProposals(ownerId),
      })
    );

    reg.register({
      id: 'admin.providers.test',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.providers.test'].actionLabel,
      description: 'Test connectivity of an already-configured provider slot without accepting raw keys.',
      keywords: ['admin', 'provider', 'test', 'connectivity'],
      riskLevel: 'medium',
      cancellable: true,
      idempotent: true,
      requiresApproval: true,
      requiresOwner: true,
      parameters: {
        slot: {
          type: 'string',
          required: true,
          enumValues: [...KEY_SLOT_IDS, 'ollama'],
          description: 'Configured provider slot to test.',
        },
      },
      handler: async (args, ctx) => {
        const slot = String(args.slot) as KeySlotId | 'ollama';
        const res = await this.providerBridge.testConfiguredProvider(ctx.ownerId, slot);
        return {
          ok: res.ok,
          status: res.ok ? 'completed' : 'failed',
          message: res.message,
          data: {
            slot,
            status: res.status,
            ...(res.model ? { model: res.model } : {}),
            ...(res.errorKind ? { errorKind: res.errorKind } : {}),
            ...(res.latencyMs !== undefined ? { latencyMs: res.latencyMs } : {}),
          },
          ...(res.ok ? {} : { errorCode: res.errorKind ? `PROVIDER_${res.errorKind.toUpperCase()}` : 'PROVIDER_TEST_FAILED' }),
        };
      },
    });

    reg.register({
      id: 'admin.providers.switch',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.providers.switch'].actionLabel,
      description: 'Switch active text provider/model among already-configured slots with rollback snapshot.',
      keywords: ['admin', 'provider', 'switch', 'model'],
      riskLevel: 'medium',
      cancellable: true,
      idempotent: true,
      requiresApproval: true,
      requiresOwner: true,
      parameters: {
        provider: {
          type: 'string',
          required: true,
          enumValues: ['auto', ...TEXT_PROVIDER_IDS],
          description: 'Target configured text provider or auto.',
        },
        model: {
          type: 'string',
          required: false,
          maxLength: 140,
          description: 'Optional model override for the target provider.',
        },
      },
      handler: (args, ctx) => {
        const provider = String(args.provider) as TextProviderId | 'auto';
        const model = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
        if (provider !== 'auto' && !this.providerBridge.isProviderConfigured(ctx.ownerId, provider)) {
          return {
            ok: false,
            status: 'blocked',
            errorCode: 'PROVIDER_NOT_CONFIGURED',
            message: `Provider "${provider}" is not configured for this account.`,
          };
        }
        try {
          const { before, after } = this.providerBridge.applyProviderSwitch(ctx.ownerId, {
            activeTextProvider: provider,
            model,
          });
          return {
            ok: true,
            status: 'completed',
            message: `Switched active provider from "${before.activeTextProvider}" to "${after.activeTextProvider}"${model ? ` (model: ${model})` : ''}.`,
            data: { before, after },
          };
        } catch (err) {
          return {
            ok: false,
            status: 'failed',
            errorCode: 'SWITCH_FAILED',
            message: err instanceof Error ? redactSecretText(err.message) : 'Provider switch failed.',
          };
        }
      },
    });

    reg.register({
      id: 'admin.routing.update',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.routing.update'].actionLabel,
      description: 'Update primary/fallback provider order and free-only routing mode.',
      keywords: ['admin', 'routing', 'fallback', 'free-only'],
      riskLevel: 'medium',
      cancellable: true,
      idempotent: true,
      requiresApproval: true,
      requiresOwner: true,
      parameters: {
        primary: {
          type: 'string',
          enumValues: ['auto', ...TEXT_PROVIDER_IDS],
          description: 'Primary provider.',
        },
        secondary: {
          type: 'string',
          enumValues: ['none', ...TEXT_PROVIDER_IDS],
          description: 'Secondary fallback provider.',
        },
        tertiary: {
          type: 'string',
          enumValues: ['none', ...TEXT_PROVIDER_IDS],
          description: 'Tertiary fallback provider.',
        },
        freeOnlyMode: {
          type: 'boolean',
          description: 'Restrict routing to free/local models only.',
        },
      },
      handler: (args, ctx) => {
        try {
          const { before, after } = this.providerBridge.applyRoutingUpdate(ctx.ownerId, {
            primary: args.primary as TextProviderId | 'auto' | undefined,
            secondary: args.secondary as TextProviderId | 'none' | undefined,
            tertiary: args.tertiary as TextProviderId | 'none' | undefined,
            freeOnlyMode: typeof args.freeOnlyMode === 'boolean' ? args.freeOnlyMode : undefined,
          });
          return {
            ok: true,
            status: 'completed',
            message: 'Updated AI provider routing preferences.',
            data: { before, after },
          };
        } catch (err) {
          return {
            ok: false,
            status: 'failed',
            errorCode: 'ROUTING_UPDATE_FAILED',
            message: err instanceof Error ? redactSecretText(err.message) : 'Routing update failed.',
          };
        }
      },
    });

    reg.register({
      id: 'admin.providers.credential_change_request',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.providers.credential_change_request'].actionLabel,
      description: 'Authorize intent to rotate/remove a provider credential via the encrypted BYOK route (never handles raw keys).',
      keywords: ['admin', 'credential', 'rotate', 'key'],
      riskLevel: 'high',
      cancellable: true,
      idempotent: false,
      requiresApproval: true,
      requiresOwner: true,
      parameters: {
        slot: {
          type: 'string',
          required: true,
          enumValues: [...KEY_SLOT_IDS, 'ollama'],
          description: 'Provider slot for the credential change.',
        },
        operation: {
          type: 'string',
          required: true,
          enumValues: ['rotate', 'remove'],
          description: 'Whether to rotate or remove the credential.',
        },
      },
      handler: (args) => ({
        ok: true,
        status: 'pending_external',
        message: `Owner approved "${String(args.operation)}" request for provider slot "${String(args.slot)}". Complete the operation via the encrypted BYOK endpoint (/api/providers/key).`,
      }),
    });

    reg.register({
      id: 'admin.extensions.propose',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.extensions.propose'].actionLabel,
      description: 'Mark an extension proposal approved for isolated human/developer review (no autonomous code writes).',
      keywords: ['admin', 'extension', 'proposal'],
      riskLevel: 'high',
      cancellable: true,
      idempotent: true,
      requiresApproval: true,
      requiresOwner: true,
      requiredPermission: 'platform_owner',
      parameters: {
        capabilityGap: { type: 'string', required: true, maxLength: 300, description: 'Missing capability description.' },
        isolatedWorkspaceRef: { type: 'string', required: false, maxLength: 160, description: 'Isolated proposal reference.' },
      },
      handler: (args, ctx) => {
        const db = this.requireDb();
        const ref = String(args.isolatedWorkspaceRef || '');
        if (ref) {
          db.prepare(
            `UPDATE admin_extension_proposals
             SET state = 'approved', updated_at_ms = ?
             WHERE owner_id = ? AND isolated_workspace_ref = ? AND state = 'proposed'`
          ).run(Date.now(), ctx.ownerId, ref);
        }
        return {
          ok: true,
          status: 'completed',
          message: `Approved extension proposal record for "${String(args.capabilityGap)}" (no runtime files modified).`,
        };
      },
    });

    reg.register({
      id: 'admin.approvals.rollback',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.approvals.rollback'].actionLabel,
      description: 'Roll back a previous reversible admin change using its stored audit snapshot.',
      keywords: ['admin', 'rollback', 'restore', 'undo'],
      riskLevel: 'high',
      cancellable: true,
      idempotent: false,
      requiresApproval: true,
      requiresOwner: true,
      parameters: {
        auditId: { type: 'string', required: true, maxLength: 120, description: 'Reversible audit entry ID.' },
      },
      handler: (args, ctx) => {
        const res = this.rollbackAuditEntry({
          ownerId: ctx.ownerId,
          auditId: String(args.auditId),
          source: ctx.source,
        });
        return {
          ok: res.ok,
          status: res.ok ? 'completed' : 'failed',
          message: res.ok ? `Rolled back configuration from audit entry ${String(args.auditId)}.` : res.error || 'Rollback failed.',
          ...(res.data ? { data: res.data } : {}),
          ...(res.errorCode ? { errorCode: res.errorCode } : {}),
        };
      },
    });

    reg.register({
      id: 'admin.security.policy_change_request',
      module: 'admin',
      executorKind: 'builtin',
      name: ADMIN_CAPABILITY_POLICIES['admin.security.policy_change_request'].actionLabel,
      description: 'Record an owner-approved critical security policy review item (never weakens core safeguards).',
      keywords: ['admin', 'security', 'policy', 'critical'],
      riskLevel: 'critical',
      cancellable: true,
      idempotent: false,
      requiresApproval: true,
      requiresOwner: true,
      requiredPermission: 'platform_owner',
      parameters: {
        policyChange: { type: 'string', required: true, maxLength: 400, description: 'Proposed policy change summary.' },
      },
      handler: (args) => {
        const desc = sanitizePlainText(args.policyChange, 400);
        if (SECURITY_DISABLE_ATTEMPT_RE.test(desc)) {
          return {
            ok: false,
            status: 'blocked',
            errorCode: 'SECURITY_BOUNDARY_VIOLATION',
            message: 'Cannot weaken authentication, approval, or credential secrecy invariants.',
          };
        }
        return {
          ok: true,
          status: 'pending_external',
          message: `Recorded critical policy change approval for manual review: "${desc}".`,
        };
      },
    });
  }

  purgeOwnerAdminData(
    ownerId: string,
    opts?: { retentionDays?: number }
  ): {
    deletedApprovals: number;
    deletedProposals: number;
    anonymizedAuditLogs: number;
    prunedExpiredAuditLogs: number;
  } {
    const cleanOwner = typeof ownerId === 'string' ? ownerId.trim() : '';
    if (!cleanOwner.startsWith('fb:') || cleanOwner.length <= 3) {
      return {
        deletedApprovals: 0,
        deletedProposals: 0,
        anonymizedAuditLogs: 0,
        prunedExpiredAuditLogs: 0,
      };
    }
    const db = this.requireDb();
    const configuredDays = Number(process.env.JARVIS_AUDIT_RETENTION_DAYS);
    const retentionDays =
      typeof opts?.retentionDays === 'number' && Number.isFinite(opts.retentionDays) && opts.retentionDays >= 0
        ? opts.retentionDays
        : Number.isFinite(configuredDays) && configuredDays >= 0
          ? configuredDays
          : 90;
    const anonymizedOwner = `deleted:${crypto.createHash('sha256').update(cleanOwner).digest('hex').slice(0, 16)}`;
    const cutoffMs = Date.now() - Math.floor(retentionDays * 24 * 60 * 60 * 1000);

    db.exec('BEGIN IMMEDIATE');
    try {
      const apRes = db.prepare('DELETE FROM admin_approvals WHERE owner_id = ?').run(cleanOwner);
      const exRes = db.prepare('DELETE FROM admin_extension_proposals WHERE owner_id = ?').run(cleanOwner);
      const auRes = db
        .prepare(
          `UPDATE admin_audit_log
           SET owner_id = ?, device_id = NULL, summary = 'redacted_on_account_deletion',
               before_snapshot_json = NULL, after_snapshot_json = NULL
           WHERE owner_id = ?`
        )
        .run(anonymizedOwner, cleanOwner);
      const prRes = db
        .prepare(`DELETE FROM admin_audit_log WHERE owner_id LIKE 'deleted:%' AND created_at_ms < ?`)
        .run(cutoffMs);
      db.exec('COMMIT');
      return {
        deletedApprovals: Number((apRes as { changes?: number })?.changes || 0),
        deletedProposals: Number((exRes as { changes?: number })?.changes || 0),
        anonymizedAuditLogs: Number((auRes as { changes?: number })?.changes || 0),
        prunedExpiredAuditLogs: Number((prRes as { changes?: number })?.changes || 0),
      };
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }
}

export const sharedAdminOps = new AdminOpsEngine();

export { getRoutingPreferences, clearSlotHealth };
