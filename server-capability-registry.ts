/**
 * Jarvis Central Capability Registry (Phase 1C)
 *
 * Single authoritative registry for discovering, validating, authorizing,
 * and executing capabilities owned by real Jarvis modules.
 *
 * Security invariants:
 * - Unknown capabilities are always rejected.
 * - Arguments are strictly validated against parameter specs.
 * - Client-supplied approval flags (e.g. args.approved = true) are NEVER trusted.
 * - No unrestricted OS/shell command execution is exposed.
 * - Executor kinds reserve clean abstraction slots for future native Windows
 *   executors (UIA, Win32, CDP, OCR, Rust) without changing the AI interface.
 */

export type CapabilityModule =
  | 'desktop-hands'
  | 'task-control'
  | 'video-studio'
  | 'media-engine'
  | 'publishing-engine'
  | 'skills'
  | 'workspace'
  | 'admin';

export type CapabilityRiskLevel = 'low' | 'medium' | 'high' | 'critical';

export type CapabilityExecutorKind =
  | 'builtin'
  | 'skill-engine'
  | 'desktop-bridge'
  | 'uia'
  | 'win32'
  | 'cdp'
  | 'ocr'
  | 'rust'
  | 'studio'
  | 'media'
  | 'publishing';

export type CapabilityParamType = 'string' | 'number' | 'boolean' | 'object' | 'array';

export interface CapabilityParameterSpec {
  type: CapabilityParamType;
  required?: boolean;
  description: string;
  enumValues?: readonly (string | number | boolean)[];
  minLength?: number;
  maxLength?: number;
  min?: number;
  max?: number;
}

export interface CapabilityAvailability {
  available: boolean;
  reason?: string;
  degraded?: boolean;
}

export interface CapabilityExecutionContext {
  ownerId: string;
  source: 'chat' | 'voice' | 'api' | 'ui' | 'system';
  taskId?: string;
  /** True ONLY when verified server-side (e.g. HMAC approval token or explicit authenticated control request). */
  approvalVerified?: boolean;
  /** Permissions granted to the calling principal on the server. */
  grantedPermissions?: ReadonlySet<string>;
  /** True when the caller is connected to the local Desktop Hands bridge (reported by client). */
  bridgeConnected?: boolean;
  /** Optional abort signal propagated from the Task Supervisor. */
  signal?: AbortSignal;
}

export interface CapabilityExecutionResult {
  ok: boolean;
  status?: 'completed' | 'pending_external' | 'cancelling' | 'blocked' | 'failed';
  message: string;
  data?: unknown;
  clientActions?: Array<{ name: string; args: Record<string, unknown> }>;
  errorCode?: string;
}

export interface CapabilityDefinition {
  id: string;
  module: CapabilityModule;
  executorKind: CapabilityExecutorKind;
  name: string;
  description: string;
  keywords: readonly string[];
  riskLevel: CapabilityRiskLevel;
  cancellable: boolean;
  idempotent: boolean;
  /** If true, execution requires server-side verified approval. */
  requiresApproval: boolean;
  /** If true, execution requires an authenticated/resolved owner ID. */
  requiresOwner: boolean;
  /** Optional permission tag required on ctx.grantedPermissions. */
  requiredPermission?: string;
  /** Always allow safe cancellation/inspection even when desktop action permissions are restricted. */
  bypassActionPermission?: boolean;
  parameters: Record<string, CapabilityParameterSpec>;
  allowExtraArgs?: boolean;
  checkAvailability?: (ctx?: Partial<CapabilityExecutionContext>) => CapabilityAvailability;
  handler: (
    args: Record<string, unknown>,
    ctx: CapabilityExecutionContext
  ) => Promise<CapabilityExecutionResult> | CapabilityExecutionResult;
}

export interface CapabilitySummary {
  id: string;
  module: CapabilityModule;
  executorKind: CapabilityExecutorKind;
  name: string;
  description: string;
  riskLevel: CapabilityRiskLevel;
  cancellable: boolean;
  idempotent: boolean;
  requiresApproval: boolean;
  available: boolean;
  availabilityReason?: string;
  parameters: Record<string, CapabilityParameterSpec>;
}

export interface ArgumentValidationResult {
  ok: boolean;
  sanitizedArgs: Record<string, unknown>;
  errors: string[];
}

export interface PermissionCheckResult {
  allowed: boolean;
  reason?: string;
  errorCode?: string;
}

const SAFE_CAPABILITY_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const FORBIDDEN_ARG_KEYS = new Set([
  '__proto__',
  'prototype',
  'constructor',
  'approved',
  'costConfirmed',
  'bypassApproval',
  'skipSafety',
  'forceAdmin',
]);

export class CapabilityRegistry {
  private readonly capabilities = new Map<string, CapabilityDefinition>();

  register(def: CapabilityDefinition): void {
    const id = String(def.id || '').trim();
    if (!SAFE_CAPABILITY_ID_RE.test(id)) {
      throw new Error(`Invalid capability id "${id}".`);
    }
    if (typeof def.handler !== 'function') {
      throw new Error(`Capability "${id}" must provide a real handler function.`);
    }
    if (this.capabilities.has(id)) {
      this.capabilities.delete(id);
    }
    this.capabilities.set(id, { ...def, id });
  }

  unregister(id: string): boolean {
    return this.capabilities.delete(String(id || '').trim());
  }

  clear(): void {
    this.capabilities.clear();
  }

  get(id: string): CapabilityDefinition | undefined {
    return this.capabilities.get(String(id || '').trim());
  }

  has(id: string): boolean {
    return this.capabilities.has(String(id || '').trim());
  }

  checkAvailability(id: string, ctx?: Partial<CapabilityExecutionContext>): CapabilityAvailability {
    const def = this.get(id);
    if (!def) {
      return { available: false, reason: `Unknown capability "${id}".` };
    }
    if (!def.checkAvailability) {
      return { available: true };
    }
    try {
      return def.checkAvailability(ctx);
    } catch (err) {
      return {
        available: false,
        reason: err instanceof Error ? err.message : 'Availability check failed.',
      };
    }
  }

  toSummary(def: CapabilityDefinition, ctx?: Partial<CapabilityExecutionContext>): CapabilitySummary {
    const avail = this.checkAvailability(def.id, ctx);
    return {
      id: def.id,
      module: def.module,
      executorKind: def.executorKind,
      name: def.name,
      description: def.description,
      riskLevel: def.riskLevel,
      cancellable: def.cancellable,
      idempotent: def.idempotent,
      requiresApproval: def.requiresApproval,
      available: avail.available,
      ...(avail.reason ? { availabilityReason: avail.reason } : {}),
      parameters: def.parameters,
    };
  }

  discover(filter?: {
    module?: CapabilityModule;
    query?: string;
    onlyAvailable?: boolean;
    limit?: number;
    ctx?: Partial<CapabilityExecutionContext>;
  }): CapabilitySummary[] {
    const q = String(filter?.query || '').trim().toLowerCase();
    const tokens = q ? q.split(/\s+/).filter((t) => t.length >= 2) : [];

    const scored: Array<{ summary: CapabilitySummary; score: number }> = [];
    for (const def of this.capabilities.values()) {
      if (filter?.module && def.module !== filter.module) continue;
      const summary = this.toSummary(def, filter?.ctx);
      if (filter?.onlyAvailable && !summary.available) continue;

      let score = 0;
      if (tokens.length > 0) {
        const hay = [
          def.id,
          def.module,
          def.name,
          def.description,
          ...def.keywords,
        ]
          .join(' ')
          .toLowerCase();
        for (const tok of tokens) {
          if (def.id.toLowerCase() === tok) score += 10;
          else if (def.keywords.some((k) => k.toLowerCase() === tok)) score += 6;
          else if (def.id.toLowerCase().includes(tok) || def.name.toLowerCase().includes(tok)) score += 4;
          else if (hay.includes(tok)) score += 2;
        }
        if (score === 0) continue;
      } else {
        score = 1;
      }
      scored.push({ summary, score });
    }

    scored.sort((a, b) => b.score - a.score || a.summary.id.localeCompare(b.summary.id));
    const limit = filter?.limit && filter.limit > 0 ? Math.min(filter.limit, 100) : scored.length;
    return scored.slice(0, limit).map((entry) => entry.summary);
  }

  validateArguments(id: string, rawArgs: unknown): ArgumentValidationResult {
    const def = this.get(id);
    if (!def) {
      return { ok: false, sanitizedArgs: {}, errors: [`Unknown capability "${id}".`] };
    }
    if (rawArgs !== undefined && rawArgs !== null && (typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      return { ok: false, sanitizedArgs: {}, errors: ['Arguments must be a plain JSON object.'] };
    }
    const input = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
    const sanitizedArgs: Record<string, unknown> = {};
    const errors: string[] = [];

    for (const key of Object.keys(input)) {
      if (FORBIDDEN_ARG_KEYS.has(key)) {
        errors.push(`Argument "${key}" is reserved and cannot be supplied by callers.`);
        continue;
      }
      const spec = def.parameters[key];
      if (!spec) {
        if (!def.allowExtraArgs) {
          errors.push(`Unexpected argument "${key}" for capability "${id}".`);
        } else {
          sanitizedArgs[key] = input[key];
        }
        continue;
      }

      const val = input[key];
      if (val === undefined || val === null) {
        if (spec.required) {
          errors.push(`Missing required argument "${key}".`);
        }
        continue;
      }

      if (spec.type === 'string') {
        if (typeof val !== 'string') {
          errors.push(`Argument "${key}" must be a string.`);
          continue;
        }
        if (spec.minLength !== undefined && val.length < spec.minLength) {
          errors.push(`Argument "${key}" must be at least ${spec.minLength} characters.`);
          continue;
        }
        if (spec.maxLength !== undefined && val.length > spec.maxLength) {
          errors.push(`Argument "${key}" exceeds maximum length of ${spec.maxLength} characters.`);
          continue;
        }
        if (spec.enumValues && !spec.enumValues.includes(val)) {
          errors.push(`Argument "${key}" must be one of: ${spec.enumValues.join(', ')}.`);
          continue;
        }
        sanitizedArgs[key] = val;
      } else if (spec.type === 'number') {
        if (typeof val !== 'number' || !Number.isFinite(val)) {
          errors.push(`Argument "${key}" must be a finite number.`);
          continue;
        }
        if (spec.min !== undefined && val < spec.min) {
          errors.push(`Argument "${key}" must be >= ${spec.min}.`);
          continue;
        }
        if (spec.max !== undefined && val > spec.max) {
          errors.push(`Argument "${key}" must be <= ${spec.max}.`);
          continue;
        }
        if (spec.enumValues && !spec.enumValues.includes(val)) {
          errors.push(`Argument "${key}" must be one of: ${spec.enumValues.join(', ')}.`);
          continue;
        }
        sanitizedArgs[key] = val;
      } else if (spec.type === 'boolean') {
        if (typeof val !== 'boolean') {
          errors.push(`Argument "${key}" must be a boolean.`);
          continue;
        }
        if (spec.enumValues && !spec.enumValues.includes(val)) {
          errors.push(`Argument "${key}" must be one of: ${spec.enumValues.join(', ')}.`);
          continue;
        }
        sanitizedArgs[key] = val;
      } else if (spec.type === 'array') {
        if (!Array.isArray(val)) {
          errors.push(`Argument "${key}" must be an array.`);
          continue;
        }
        sanitizedArgs[key] = val;
      } else if (spec.type === 'object') {
        if (typeof val !== 'object' || Array.isArray(val)) {
          errors.push(`Argument "${key}" must be an object.`);
          continue;
        }
        sanitizedArgs[key] = val;
      }
    }

    for (const [paramName, spec] of Object.entries(def.parameters)) {
      if (spec.required && sanitizedArgs[paramName] === undefined) {
        if (!errors.some((e) => e.includes(`"${paramName}"`))) {
          errors.push(`Missing required argument "${paramName}".`);
        }
      }
    }

    return { ok: errors.length === 0, sanitizedArgs, errors };
  }

  checkPermissions(id: string, ctx: CapabilityExecutionContext): PermissionCheckResult {
    const def = this.get(id);
    if (!def) {
      return { allowed: false, reason: `Unknown capability "${id}".`, errorCode: 'UNKNOWN_CAPABILITY' };
    }
    if (def.requiresOwner && (!ctx.ownerId || !String(ctx.ownerId).trim())) {
      return {
        allowed: false,
        reason: `Capability "${id}" requires a valid owner context.`,
        errorCode: 'OWNER_REQUIRED',
      };
    }
    if (def.bypassActionPermission) {
      return { allowed: true };
    }
    if (def.requiredPermission) {
      if (!ctx.grantedPermissions || !ctx.grantedPermissions.has(def.requiredPermission)) {
        return {
          allowed: false,
          reason: `Permission "${def.requiredPermission}" is required for "${id}".`,
          errorCode: 'PERMISSION_DENIED',
        };
      }
    }
    if (def.requiresApproval && ctx.approvalVerified !== true) {
      return {
        allowed: false,
        reason: `Server-verified approval is required before executing "${id}".`,
        errorCode: 'APPROVAL_REQUIRED',
      };
    }
    return { allowed: true };
  }

  async execute(
    id: string,
    rawArgs: unknown,
    ctx: CapabilityExecutionContext
  ): Promise<CapabilityExecutionResult> {
    const def = this.get(id);
    if (!def) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'UNKNOWN_CAPABILITY',
        message: `Capability "${id}" is not registered.`,
      };
    }

    const perm = this.checkPermissions(id, ctx);
    if (!perm.allowed) {
      return {
        ok: false,
        status: 'blocked',
        errorCode: perm.errorCode || 'PERMISSION_DENIED',
        message: perm.reason || 'Permission denied.',
      };
    }

    const avail = this.checkAvailability(id, ctx);
    if (!avail.available) {
      return {
        ok: false,
        status: 'blocked',
        errorCode: 'UNAVAILABLE',
        message: avail.reason || `Capability "${id}" is currently unavailable.`,
      };
    }

    const validation = this.validateArguments(id, rawArgs);
    if (!validation.ok) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'INVALID_ARGUMENTS',
        message: validation.errors.join(' '),
      };
    }

    try {
      return await def.handler(validation.sanitizedArgs, ctx);
    } catch (err) {
      return {
        ok: false,
        status: 'failed',
        errorCode: 'HANDLER_ERROR',
        message: err instanceof Error ? err.message : `Capability "${id}" failed.`,
      };
    }
  }

  /**
   * Produces a compact capability index tailored to the user query so the AI
   * router discovers only relevant capabilities without bloating prompt tokens.
   */
  getCompactForPrompt(query: string, maxItems = 8): string {
    const relevant = this.discover({ query, limit: maxItems });
    const picks = relevant.length > 0 ? relevant : this.discover({ limit: Math.min(maxItems, 6) });
    if (picks.length === 0) return '';
    return picks
      .map((c) => `- ${c.id} [${c.module}${c.available ? '' : ', unavailable'}]: ${c.description}`)
      .join('\n');
  }

  getStats(): { total: number; byModule: Record<string, number> } {
    const byModule: Record<string, number> = {};
    for (const def of this.capabilities.values()) {
      byModule[def.module] = (byModule[def.module] || 0) + 1;
    }
    return { total: this.capabilities.size, byModule };
  }
}

export const capabilityRegistry = new CapabilityRegistry();
