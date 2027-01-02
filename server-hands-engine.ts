import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { JarvisTaskRecord, TaskSupervisor } from './server-task-supervisor.ts';

export interface SkillVariableDef {
  name: string;
  description?: string;
  defaultValue?: string;
  required?: boolean;
  type?: 'text' | 'query' | 'url' | 'path' | 'app' | 'filename';
  allowedValues?: string[];
  maxLength?: number;
  pattern?: string;
}

export interface StepVerificationSpec {
  method:
    | 'window_title'
    | 'dom_loaded'
    | 'file_exists'
    | 'process_running'
    | 'ui_element'
    | 'none';
  target?: string;
  expected?: string;
}

export interface StepRetryPolicy {
  maxRetries: number;
  backoffMs: number;
}

export interface CompiledSkillRecord {
  id: string;
  name: string;
  description?: string;
  triggers: string[];
  aliases: string[];
  appRequirements: string[];
  variables: SkillVariableDef[];
  strategy: 'direct' | 'ui' | 'hybrid' | 'vision';
  steps: Array<Record<string, unknown>>;
  dependencies: string[];
  expectedResults: string[];
  verificationConditions: StepVerificationSpec[];
  timeoutMs: number;
  retryPolicy: StepRetryPolicy;
  permissions: string[];
  version: number;
  source:
    | 'ai_compiled'
    | 'recorded'
    | 'manual'
    | 'fast_path'
    | 'migrated_workflow'
    | 'migrated_json';
  compiledCacheKey: string;
  coordinateDependent: boolean;
  referenceScreen?: { width: number; height: number };
  useCount: number;
  runCount: number;
  successCount: number;
  failureCount: number;
  avgDurationMs: number;
  lastRunAtMs?: number;
  lastSuccessAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
  ownerId?: string;
}

export interface ExecutionHistoryRecord {
  id: string;
  skillId?: string;
  skillName?: string;
  goal: string;
  planSource: 'skill' | 'fast_path' | 'compiled_ai' | 'workflow';
  status: 'completed' | 'failed' | 'stopped' | 'paused';
  aiCalls: number;
  intentMs: number;
  skillLookupMs: number;
  aiPlanMs: number;
  compileMs: number;
  dispatchMs: number;
  totalMs: number;
  recoveryAttempts: number;
  stepsCompleted: number;
  stepsTotal: number;
  variables?: Record<string, string>;
  errorMessage?: string;
  createdAtMs: number;
  ownerId?: string;
}

export interface EngineCapabilities {
  system: boolean;
  browser: boolean;
  uia: boolean;
  vision: boolean;
}

export type IntentRouteType =
  | 'learned_skill'
  | 'skill_with_variables'
  | 'fast_path'
  | 'workflow_modification'
  | 'new_task'
  | 'ambiguous_or_sensitive';

export interface AmbiguousSkillCandidate {
  id: string;
  name: string;
  triggers: string[];
  confidence: number;
  source: CompiledSkillRecord['source'];
}

export interface IntentRouteResult {
  routeType: IntentRouteType;
  confidence: number;
  skill?: CompiledSkillRecord;
  candidates?: AmbiguousSkillCandidate[];
  extractedVariables: Record<string, string>;
  intentMs: number;
  skillLookupMs: number;
  paramExtractMs?: number;
  matchTier?: 'exact_name' | 'exact_trigger' | 'exact_alias' | 'template' | 'canonical_alias' | 'fuzzy';
  reason: string;
}

export interface RouteIntentContext {
  ownerId?: string;
  activeApp?: string;
  activeWindowTitle?: string;
  platform?: string;
  capabilities?: Partial<EngineCapabilities>;
}

export const DEFAULT_HYBRID_MAX_STEPS = 6;
export const MAX_ALLOWED_HYBRID_STEPS = 25;

export const HYBRID_ALLOWED_SYSTEM_ACTIONS = new Set([
  'open_application',
  'open_url',
  'open_url_or_search',
  'list_files',
  'create_folder',
  'find_window',
  'type_text',
  'write_text',
  'paste_block',
  'press_key',
  'hotkey',
  'wait',
]);

export const HYBRID_PARALLEL_SAFE_ACTIONS = new Set([
  'list_files',
  'find_window',
  'browser_extract',
  'browser_extract_text',
  'browser_list_tabs',
  'browser_get_active_tab',
  'browser_get_page_info',
  'browser_inspect_ax_tree',
  'browser_find_element',
  'browser_wait_for_navigation',
  'browser_wait_for_element',
  'browser_capture_screenshot',
  'ui_find',
  'ui_list_controls',
]);

export const HYBRID_ALLOWED_BROWSER_ACTIONS = new Set([
  'browser_open_url',
  'browser_search',
  'open_url_or_search',
  'browser_click',
  'browser_fill',
  'browser_extract',
  'browser_extract_text',
  'browser_press_key',
  'browser_scroll',
  'browser_scroll_to_element',
  'browser_close',
  'browser_list_tabs',
  'browser_get_active_tab',
  'browser_switch_tab',
  'browser_open_tab',
  'browser_close_tab',
  'browser_back',
  'browser_forward',
  'browser_reload',
  'browser_get_page_info',
  'browser_inspect_ax_tree',
  'browser_find_element',
  'browser_select_option',
  'browser_wait_for_navigation',
  'browser_wait_for_element',
  'browser_capture_screenshot',
]);

/**
 * Stage 4 deterministic execution routing precedence:
 *   1. Approved learned skill fast path (handled upstream by routeIntent)
 *   2. Browser CDP for browser tasks when a loopback CDP session is connected
 *   3. Native Windows UIA for desktop tasks when grounded & available
 *   4. Vision/OCR fallback when structured interaction is unavailable
 *   5. AI planner only when reasoning/interpretation is required
 */
export function resolveDeterministicRoutePreference(step: {
  mode?: string;
  action?: string;
  url?: string;
  selector?: string;
  automationId?: string;
  controlName?: string;
  windowTitle?: string;
}, caps: { browserCdpConnected?: boolean; browser?: boolean; uia?: boolean; system?: boolean }): 'browser_cdp' | 'browser' | 'uia' | 'system' | 'vision' {
  const mode = String(step.mode || '').toLowerCase();
  const action = String(step.action || '').toLowerCase();
  const isBrowserTask =
    mode === 'browser' ||
    action.startsWith('browser_') ||
    action === 'open_url_or_search' ||
    (action === 'open_url' && Boolean(step.url));
  const hasUiaGrounding = Boolean(step.automationId || (step.controlName && step.windowTitle));
  const isNativeDesktopTask = mode === 'uia' || action.startsWith('ui_') || (hasUiaGrounding && !isBrowserTask);

  if (isBrowserTask) {
    if (caps.browserCdpConnected) return 'browser_cdp';
    if (caps.browser) return 'browser';
    return 'vision';
  }
  if (isNativeDesktopTask) {
    return caps.uia ? 'uia' : 'vision';
  }
  if (mode === 'system' || action === 'open_application' || action === 'open_path' || action === 'hotkey') {
    return caps.system !== false ? 'system' : 'vision';
  }
  return 'vision';
}

export const HYBRID_ALLOWED_UIA_ACTIONS = new Set([
  'ui_find',
  'ui_click',
  'ui_type',
  'ui_focus',
  'ui_list_controls',
]);

export const HYBRID_ALLOWED_VISION_ACTIONS = new Set([
  'visual_fallback',
  'click',
  'double_click',
  'right_click',
  'move',
  'drag',
  'scroll',
]);

const HYBRID_TEXT_MACRO_ACTIONS = new Set(['type_text', 'write_text', 'paste_block']);

export const HYBRID_SENSITIVE_RULES: Array<{ re: RegExp; reason: string }> = [
  {
    re: /\b(delete|remove|erase|wipe|format|unlink|trash|rmdir|recycle\s*bin|del\s+)\b/i,
    reason: 'Deletes or removes files or data',
  },
  {
    re: /\b(install|installer|uninstall|winget|choco|pip\s+install|npm\s+install|brew\s+install|apt\s+install|setup\.exe|\.msi\b|\.dmg\b|\.pkg\b)\b/i,
    reason: 'Installs or uninstalls software',
  },
  {
    re: /\b(buy|purchase|checkout|place\s+order|pay\b|payment|credit\s*card|debit\s*card|cvv|billing|subscribe|transfer|upi|wire)\b/i,
    reason: 'Makes a purchase or payment',
  },
  {
    re: /\b(submit|send\s+email|send\s+message|publish|post\b|confirm\s+submission|file\s+tax|authorize|apply\s+now|register)\b/i,
    reason: 'Submits an important form or message',
  },
  {
    re: /\b(password|passcode|otp|one[-\s]*time|2fa|two[-\s]*factor|verification\s+code|pin\b|secret\s+key|api\s+key|token\b)\b/i,
    reason: 'Enters sensitive credentials or verification codes',
  },
];

const SECRET_VALUE_RE =
  /(\bsk-[a-zA-Z0-9_-]{16,}\b|\bAIza[0-9A-Za-z\-_]{24,}\b|\bghp_[A-Za-z0-9]{20,}\b|\bBearer\s+[A-Za-z0-9\-._~+/=]{12,}\b|\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b|\b(?:password|passcode|otp|pin|cvv|api[-_]?key|auth[-_]?token|access[-_]?token|secret)\s*[:=]\s*\S+)/i;

const CREDENTIAL_VAR_NAME_RE =
  /(?:^|[_-])(password|passcode|secret|api[-_]?key|(?:api[-_]?|auth[-_]?|access[-_]?|session[-_]?|refresh[-_]?)?token|private[-_]?key|credential|cookie|authorization|cvv|otp|pin)(?:$|[_-])/i;

function sanitizeHistoryText(input: string | undefined, maxLen: number): string | undefined {
  if (typeof input !== 'string') return undefined;
  const trimmed = input.slice(0, maxLen);
  if (SECRET_VALUE_RE.test(trimmed)) return '[REDACTED_SENSITIVE_INPUT]';
  return trimmed;
}

function sanitizeHistoryVariables(
  vars: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (!vars || typeof vars !== 'object') return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(vars)) {
    if (CREDENTIAL_VAR_NAME_RE.test(k) || (typeof v === 'string' && SECRET_VALUE_RE.test(v))) {
      out[k] = '[REDACTED]';
    } else if (typeof v === 'string') {
      out[k] = v.slice(0, 200);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

let SKILLS_DIR = path.resolve(process.cwd(), 'skills');
let DATA_DIR = path.resolve(process.cwd(), 'data');
let SQLITE_PATH = path.resolve(DATA_DIR, 'jarvis_skills.db');
let FALLBACK_JSON_PATH = path.resolve(DATA_DIR, 'jarvis_skills_fallback.json');
const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const FB_LEGACY_OWNER_RE = /^fb:[A-Za-z0-9_-]{4,128}$/;
const VAR_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z_][a-zA-Z0-9_]{0,31})\s*\}\}/g;
const SINGLE_BRACE_VAR_RE = /\{([a-zA-Z_][a-zA-Z0-9_]{0,31})\}/g;

export function isValidLegacyOwnerId(ownerId: string | undefined): ownerId is string {
  return typeof ownerId === 'string' && FB_LEGACY_OWNER_RE.test(ownerId.trim());
}

function normalizeOwnerKey(ownerId: string | undefined): string {
  return typeof ownerId === 'string' ? ownerId.trim() : '';
}

function requireOwnerKey(ownerId: string | undefined): string {
  const clean = normalizeOwnerKey(ownerId);
  if (!clean) {
    throw new Error('Authenticated ownerId is required for skill registry operations.');
  }
  return clean;
}

function ownerMirrorHash(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId).digest('hex').slice(0, 24);
}

export function slugifySkillId(raw: string): string {
  const cleaned = String(raw || '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 56);
  return cleaned || `skill-${Date.now().toString(36)}`;
}

export function safeSkillFilePath(rawId: string, ownerId?: string): string | null {
  const id = String(rawId || '').trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(id)) return null;
  if (ownerId) {
    const cleanOwner = normalizeOwnerKey(ownerId);
    if (!cleanOwner) return null;
    const ownerDir = path.resolve(SKILLS_DIR, ownerMirrorHash(cleanOwner));
    const resolved = path.resolve(ownerDir, `${id}.json`);
    if (!resolved.startsWith(ownerDir + path.sep)) return null;
    return resolved;
  }
  const resolved = path.resolve(SKILLS_DIR, `${id}.json`);
  if (!resolved.startsWith(SKILLS_DIR + path.sep)) return null;
  return resolved;
}

export function redactSensitiveText(text: string | undefined): {
  text: string;
  redacted: boolean;
} {
  if (typeof text !== 'string' || !text) return { text: '', redacted: false };
  if (text === '[REDACTED]' || SECRET_VALUE_RE.test(text)) {
    return { text: '', redacted: true };
  }
  return { text, redacted: false };
}

export function sanitizeHybridUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return undefined;
    if (parsed.username || parsed.password) return undefined;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'metadata.google.internal' ||
      host === 'metadata' ||
      host === 'instance-data' ||
      host.startsWith('169.254.')
    ) {
      return undefined;
    }
    return parsed.toString().slice(0, 1024);
  } catch {
    return undefined;
  }
}

export function sanitizeHybridPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  const cleaned = raw.trim().replace(/\0/g, '').slice(0, 260);
  if (cleaned.includes('..')) return undefined;
  if (/\.(ssh|aws|gnupg|env|git)\b/i.test(cleaned)) return undefined;
  if (/^(\/etc|\/system|\/usr|c:\\windows|c:\\program files)/i.test(cleaned)) return undefined;
  return cleaned;
}

export function classifyHybridStepSafety(step: Record<string, unknown>): {
  requiresConfirmation: boolean;
  safetyReason?: string;
} {
  if (step.requiresConfirmation === true) {
    return {
      requiresConfirmation: true,
      safetyReason:
        typeof step.safetyReason === 'string' && step.safetyReason.trim()
          ? step.safetyReason.trim().slice(0, 160)
          : 'Sensitive action requires your approval.',
    };
  }
  const combined = [
    step.action,
    step.targetLabel,
    step.reason,
    step.app,
    step.path,
    step.url,
    step.selector,
    step.controlName,
    step.windowTitle,
    step.text,
    step.query,
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().slice(0, 240))
    .join(' | ');

  if (typeof step.action === 'string' && step.action === 'open_application') {
    const appRaw = String(step.app || '').toLowerCase();
    if (/\.(exe|msi|bat|cmd|ps1|sh|dmg|pkg)\b/i.test(appRaw)) {
      return {
        requiresConfirmation: true,
        safetyReason: 'Launches an executable or installer file',
      };
    }
  }

  for (const rule of HYBRID_SENSITIVE_RULES) {
    if (rule.re.test(combined)) {
      return { requiresConfirmation: true, safetyReason: rule.reason };
    }
  }
  return { requiresConfirmation: false };
}

function inferDefaultVerification(step: Record<string, unknown>): StepVerificationSpec {
  const existing = step.verification;
  if (existing && typeof existing === 'object') {
    const rec = existing as Record<string, unknown>;
    const method = String(rec.method || '').toLowerCase();
    if (
      ['window_title', 'dom_loaded', 'file_exists', 'process_running', 'ui_element', 'none'].includes(
        method
      )
    ) {
      return {
        method: method as StepVerificationSpec['method'],
        ...(typeof rec.target === 'string' && rec.target.trim()
          ? { target: rec.target.trim().slice(0, 180) }
          : {}),
        ...(typeof rec.expected === 'string' && rec.expected.trim()
          ? { expected: rec.expected.trim().slice(0, 180) }
          : {}),
      };
    }
  }

  const action = String(step.action || '').toLowerCase();
  const mode = String(step.mode || '').toLowerCase();
  if (action === 'open_application' && typeof step.app === 'string') {
    return { method: 'process_running', target: step.app };
  }
  if (action === 'find_window' || action === 'ui_focus') {
    return { method: 'window_title', target: String(step.windowTitle || step.targetLabel || '') };
  }
  if (action === 'create_folder' || action === 'list_files') {
    return { method: 'file_exists', target: String(step.path || '') };
  }
  if (
    mode === 'browser' &&
    ['browser_open_url', 'browser_search', 'open_url_or_search'].includes(action)
  ) {
    return { method: 'dom_loaded', target: String(step.url || step.query || '') };
  }
  if (mode === 'uia' && typeof step.controlName === 'string' && step.controlName.trim()) {
    return { method: 'ui_element', target: step.controlName };
  }
  return { method: 'none' };
}

function inferDefaultRecoveryHints(step: Record<string, unknown>): string[] {
  const mode = String(step.mode || '').toLowerCase();
  const action = String(step.action || '').toLowerCase();
  if (step.requiresConfirmation === true) return ['ask_user'];
  if (mode === 'browser') {
    return ['retry_once', 'fallback_browser_system', 'fallback_vision'];
  }
  if (mode === 'uia') {
    return ['refocus_window', 'retry_once', 'fallback_vision'];
  }
  if (['open_application', 'create_folder', 'list_files', 'find_window'].includes(action)) {
    return ['retry_once'];
  }
  return ['refocus_window', 'retry_once', 'fallback_vision'];
}

export function sanitizeHybridSteps(
  rawSteps: unknown[],
  caps: EngineCapabilities,
  opts?: { allowUnavailableBrowser?: boolean; idPrefix?: string; redactSecrets?: boolean }
): Array<Record<string, unknown>> {
  const sanitizedSteps: Array<Record<string, unknown>> = [];
  const prefix = opts?.idPrefix || `h-${Date.now().toString(36)}`;

  for (let i = 0; i < Math.min(MAX_ALLOWED_HYBRID_STEPS, rawSteps.length); i++) {
    const item = rawSteps[i];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const mode = String(rec.mode || '').trim().toLowerCase();
    const action = String(rec.action || '').trim().toLowerCase();

    if (mode === 'system' && !HYBRID_ALLOWED_SYSTEM_ACTIONS.has(action)) continue;
    if (
      mode === 'browser' &&
      ((!caps.browser && !opts?.allowUnavailableBrowser) || !HYBRID_ALLOWED_BROWSER_ACTIONS.has(action))
    ) {
      continue;
    }
    if (mode === 'uia' && (!caps.uia || !HYBRID_ALLOWED_UIA_ACTIONS.has(action))) continue;
    if (mode === 'vision' && !HYBRID_ALLOWED_VISION_ACTIONS.has(action)) continue;
    if (!['system', 'browser', 'uia', 'vision'].includes(mode)) continue;

    const rawGroup = Number(rec.group);
    const safeGroup = Number.isFinite(rawGroup)
      ? Math.max(0, Math.min(MAX_ALLOWED_HYBRID_STEPS, Math.floor(rawGroup)))
      : i;
    const allowParallel = HYBRID_PARALLEL_SAFE_ACTIONS.has(action) && rec.parallel === true;

    const stepOut: Record<string, unknown> = {
      id: typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim().slice(0, 48) : `${prefix}-${i + 1}`,
      mode,
      action,
      targetLabel: String(rec.targetLabel || action).trim().slice(0, 120),
      timeoutMs: Math.max(1000, Math.min(30000, Math.round(Number(rec.timeoutMs) || 8000))),
      group: safeGroup,
      parallel: allowParallel,
    };

    if (typeof rec.reason === 'string' && rec.reason.trim()) {
      stepOut.reason = rec.reason.trim().slice(0, 180);
    }
    if (typeof rec.expectedResult === 'string' && rec.expectedResult.trim()) {
      stepOut.expectedResult = rec.expectedResult.trim().slice(0, 180);
    }
    if (typeof rec.app === 'string' && rec.app.trim()) {
      stepOut.app = rec.app.trim().slice(0, 60);
    }
    const cleanPath = typeof rec.path === 'string' && rec.path.includes('{{')
      ? rec.path.trim().slice(0, 260)
      : sanitizeHybridPath(rec.path);
    if (cleanPath) stepOut.path = cleanPath;

    const cleanUrl = typeof rec.url === 'string' && rec.url.includes('{{')
      ? rec.url.trim().slice(0, 1024)
      : sanitizeHybridUrl(rec.url);
    if (cleanUrl) stepOut.url = cleanUrl;
    if ((action === 'browser_open_url' || action === 'open_url') && !cleanUrl) continue;

    if (typeof rec.query === 'string' && rec.query.trim()) {
      stepOut.query = rec.query.trim().slice(0, 240);
    }
    if (action === 'open_url_or_search' && !cleanUrl && !stepOut.query) continue;

    if (typeof rec.engine === 'string') {
      const eng = rec.engine.trim().toLowerCase();
      if (['google', 'youtube', 'bing', 'duckduckgo'].includes(eng)) {
        stepOut.engine = eng;
      }
    }
    if (typeof rec.selector === 'string' && rec.selector.trim()) {
      stepOut.selector = rec.selector.trim().slice(0, 220);
    }
    if (typeof rec.windowTitle === 'string' && rec.windowTitle.trim()) {
      stepOut.windowTitle = rec.windowTitle.trim().slice(0, 120);
    }
    if (typeof rec.controlName === 'string' && rec.controlName.trim()) {
      stepOut.controlName = rec.controlName.trim().slice(0, 120);
    }
    if (typeof rec.controlType === 'string' && rec.controlType.trim()) {
      stepOut.controlType = rec.controlType.trim().slice(0, 60);
    }
    if (typeof rec.automationId === 'string' && rec.automationId.trim()) {
      stepOut.automationId = rec.automationId.trim().slice(0, 120);
    }
    if (rec.preconditions && typeof rec.preconditions === 'object' && !Array.isArray(rec.preconditions)) {
      const pre = rec.preconditions as Record<string, unknown>;
      const cleanPre: Record<string, unknown> = {};
      if (typeof pre.activeWindowContains === 'string' && pre.activeWindowContains.trim()) {
        cleanPre.activeWindowContains = pre.activeWindowContains.trim().slice(0, 120);
      }
      if (Object.keys(cleanPre).length > 0) {
        stepOut.preconditions = cleanPre;
      }
    }
    if (rec.redacted === true) {
      stepOut.text = '';
      stepOut.redacted = true;
      stepOut.requiresConfirmation = true;
      stepOut.safetyReason =
        typeof rec.safetyReason === 'string' && rec.safetyReason.trim()
          ? rec.safetyReason.trim().slice(0, 160)
          : 'Sensitive input was redacted during recording — enter manually on replay.';
    } else if (typeof rec.text === 'string') {
      const maxTextLen = action === 'paste_block' || action === 'write_text' ? 12000 : 2000;
      const clipped = rec.text.slice(0, maxTextLen);
      if (opts?.redactSecrets !== false) {
        const red = redactSensitiveText(clipped);
        if (red.redacted) {
          stepOut.text = '';
          stepOut.redacted = true;
          stepOut.requiresConfirmation = true;
          stepOut.safetyReason = 'Sensitive value redacted — enter manually when running.';
        } else {
          stepOut.text = red.text;
        }
      } else {
        stepOut.text = clipped;
      }
    }
    if (typeof rec.key === 'string' && rec.key.trim()) {
      stepOut.key = rec.key.trim().slice(0, 32);
    }
    if (Array.isArray(rec.keys)) {
      const cleanKeys = rec.keys
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .slice(0, 4)
        .map((k) => k.trim().slice(0, 24));
      if (cleanKeys.length > 0) stepOut.keys = cleanKeys;
    }
    if (typeof rec.x === 'number' && Number.isFinite(rec.x)) {
      stepOut.x = Math.max(0, Math.min(1000, Math.round(rec.x)));
    }
    if (typeof rec.y === 'number' && Number.isFinite(rec.y)) {
      stepOut.y = Math.max(0, Math.min(1000, Math.round(rec.y)));
    }
    if (typeof rec.toX === 'number' && Number.isFinite(rec.toX)) {
      stepOut.toX = Math.max(0, Math.min(1000, Math.round(rec.toX)));
    }
    if (typeof rec.toY === 'number' && Number.isFinite(rec.toY)) {
      stepOut.toY = Math.max(0, Math.min(1000, Math.round(rec.toY)));
    }
    if (action === 'drag') {
      if (
        typeof stepOut.x !== 'number' ||
        typeof stepOut.y !== 'number' ||
        typeof stepOut.toX !== 'number' ||
        typeof stepOut.toY !== 'number'
      ) {
        continue;
      }
    }
    if (typeof rec.pressEnter === 'boolean') stepOut.pressEnter = rec.pressEnter;
    if (typeof rec.focus === 'boolean') stepOut.focus = rec.focus;
    if (typeof rec.deltaX === 'number' && Number.isFinite(rec.deltaX)) {
      stepOut.deltaX = Math.max(-2000, Math.min(2000, Math.round(rec.deltaX)));
    }
    if (typeof rec.deltaY === 'number' && Number.isFinite(rec.deltaY)) {
      stepOut.deltaY = Math.max(-2000, Math.min(2000, Math.round(rec.deltaY)));
    }
    if (typeof rec.waitMs === 'number' && Number.isFinite(rec.waitMs)) {
      stepOut.waitMs = Math.max(50, Math.min(10000, Math.round(rec.waitMs)));
    }
    if (typeof rec.delayBeforeMs === 'number' && Number.isFinite(rec.delayBeforeMs)) {
      stepOut.delayBeforeMs = Math.max(0, Math.min(5000, Math.round(rec.delayBeforeMs)));
    }
    if (typeof rec.checkpointHint === 'string' && rec.checkpointHint.trim()) {
      stepOut.checkpointHint = rec.checkpointHint.trim().slice(0, 220);
    }
    if (Array.isArray(rec.dependsOn)) {
      const deps = rec.dependsOn
        .filter((d): d is string => typeof d === 'string' && d.trim().length > 0)
        .slice(0, 6)
        .map((d) => d.trim().slice(0, 48));
      if (deps.length > 0) stepOut.dependsOn = deps;
    }

    const retryRec =
      rec.retryPolicy && typeof rec.retryPolicy === 'object'
        ? (rec.retryPolicy as Record<string, unknown>)
        : undefined;
    stepOut.retryPolicy = {
      maxRetries: Math.max(0, Math.min(2, Math.round(Number(retryRec?.maxRetries ?? 1)))),
      backoffMs: Math.max(100, Math.min(2500, Math.round(Number(retryRec?.backoffMs ?? 350)))),
    };

    const safety = classifyHybridStepSafety({ ...rec, ...stepOut });
    stepOut.requiresConfirmation = safety.requiresConfirmation;
    if (safety.safetyReason) stepOut.safetyReason = safety.safetyReason;

    stepOut.verification = inferDefaultVerification(rec.verification ? rec : stepOut);
    stepOut.recoveryHints = Array.isArray(rec.recoveryHints)
      ? rec.recoveryHints
          .filter((h): h is string => typeof h === 'string' && h.trim().length > 0)
          .slice(0, 4)
      : inferDefaultRecoveryHints(stepOut);

    sanitizedSteps.push(stepOut);
  }

  return sanitizedSteps;
}

export function compressHybridSteps(
  steps: Array<Record<string, unknown>>,
  maxSteps: number = DEFAULT_HYBRID_MAX_STEPS,
  opts?: { preserveRecordedSteps?: boolean }
): Array<Record<string, unknown>> {
  const safeCap = Math.max(
    1,
    Math.min(MAX_ALLOWED_HYBRID_STEPS, Math.floor(Number(maxSteps) || DEFAULT_HYBRID_MAX_STEPS))
  );
  if (steps.length === 0) return [];

  if (opts?.preserveRecordedSteps) {
    // Preserve explicit recorded steps (waits, drags, coordinates, confirmations) while compacting group numbers
    return steps.slice(0, safeCap).map((raw, idx) => ({
      ...raw,
      group: idx,
      parallel: false,
    }));
  }

  // Pass 1: strip no-op wait/hover/move and fold launch waits into inline delayBeforeMs
  const withoutNoOps: Array<Record<string, unknown>> = [];
  let pendingLaunchDelayMs = 0;

  for (let i = 0; i < steps.length; i++) {
    const raw = { ...steps[i] };
    const action = String(raw.action || '').toLowerCase();

    if (action === 'hover' || action === 'move') continue;

    if (action === 'wait') {
      const prev = withoutNoOps[withoutNoOps.length - 1];
      const next = steps[i + 1];
      const prevAction = prev ? String(prev.action || '').toLowerCase() : '';
      const nextAction = next ? String(next.action || '').toLowerCase() : '';
      if (prevAction === 'open_application' && next && HYBRID_TEXT_MACRO_ACTIONS.has(nextAction)) {
        const ms = Math.max(0, Math.min(5000, Math.round(Number(raw.waitMs) || 500)));
        pendingLaunchDelayMs = Math.max(pendingLaunchDelayMs, ms);
      }
      continue;
    }

    if (pendingLaunchDelayMs > 0 && HYBRID_TEXT_MACRO_ACTIONS.has(action)) {
      const existingDelay = Math.max(0, Math.min(5000, Math.round(Number(raw.delayBeforeMs) || 0)));
      raw.delayBeforeMs = Math.max(existingDelay, pendingLaunchDelayMs);
      pendingLaunchDelayMs = 0;
    } else if (action !== 'find_window' && action !== 'ui_focus') {
      pendingLaunchDelayMs = 0;
    }

    if (action === 'find_window' || action === 'ui_focus') {
      const prev = withoutNoOps[withoutNoOps.length - 1];
      const winTitle = String(raw.windowTitle || raw.targetLabel || '').toLowerCase();
      if (prev && String(prev.action || '').toLowerCase() === 'open_application') {
        const prevApp = String(prev.app || '').toLowerCase();
        if (prevApp && (winTitle.includes(prevApp) || prevApp.includes(winTitle))) {
          continue;
        }
      }
      if (
        prev &&
        (String(prev.action || '').toLowerCase() === 'find_window' ||
          String(prev.action || '').toLowerCase() === 'ui_focus')
      ) {
        const prevWin = String(prev.windowTitle || prev.targetLabel || '').toLowerCase();
        if (winTitle && prevWin === winTitle) continue;
      }
      if (raw.parallel !== true && raw.focus === false && steps.length > 1) continue;
    }

    withoutNoOps.push(raw);
  }

  // Pass 2: drop trailing pure focus/no-op steps
  while (withoutNoOps.length > 1) {
    const last = withoutNoOps[withoutNoOps.length - 1];
    const lastAction = String(last.action || '').toLowerCase();
    if (lastAction === 'ui_focus' || lastAction === 'hover' || lastAction === 'move' || lastAction === 'wait') {
      withoutNoOps.pop();
    } else {
      break;
    }
  }

  // Pass 3: merge adjacent text steps into paste_block, fold trailing Enter, deduplicate URL opens
  const merged: Array<Record<string, unknown>> = [];
  for (let i = 0; i < withoutNoOps.length; i++) {
    const cur = { ...withoutNoOps[i] };
    const action = String(cur.action || '').toLowerCase();
    const prev = merged[merged.length - 1];
    const prevAction = prev ? String(prev.action || '').toLowerCase() : '';

    if (
      prev &&
      ['open_url', 'open_url_or_search', 'browser_open_url'].includes(action) &&
      ['open_url', 'open_url_or_search', 'browser_open_url'].includes(prevAction)
    ) {
      const sameUrl = Boolean(cur.url) && cur.url === prev.url;
      const sameQuery = Boolean(cur.query) && cur.query === prev.query && cur.engine === prev.engine;
      if (sameUrl || sameQuery) continue;
    }

    if (
      prev &&
      action === 'press_key' &&
      String(cur.key || '').toLowerCase() === 'enter' &&
      HYBRID_TEXT_MACRO_ACTIONS.has(prevAction) &&
      prev.requiresConfirmation !== true &&
      cur.requiresConfirmation !== true
    ) {
      prev.pressEnter = true;
      continue;
    }

    if (
      prev &&
      cur.mode === 'system' &&
      prev.mode === 'system' &&
      HYBRID_TEXT_MACRO_ACTIONS.has(action) &&
      HYBRID_TEXT_MACRO_ACTIONS.has(prevAction) &&
      prev.requiresConfirmation !== true &&
      cur.requiresConfirmation !== true
    ) {
      const prevText = typeof prev.text === 'string' ? prev.text : '';
      const curText = typeof cur.text === 'string' ? cur.text : '';
      const combined = prevText && curText ? `${prevText}\n${curText}` : prevText || curText;
      prev.action = 'paste_block';
      prev.text = combined.slice(0, 12000);
      prev.pressEnter = Boolean(cur.pressEnter);
      prev.targetLabel = `Paste ${combined.split('\n').length > 1 ? 'text block' : `"${combined.slice(0, 32)}"`}`;
      prev.reason = 'Compressed multi-step text input into single paste_block macro';
      const safety = classifyHybridStepSafety(prev);
      prev.requiresConfirmation = safety.requiresConfirmation;
      if (safety.safetyReason) prev.safetyReason = safety.safetyReason;
      continue;
    }

    if (
      cur.mode === 'system' &&
      action === 'type_text' &&
      typeof cur.text === 'string' &&
      (cur.text.includes('\n') || cur.text.length > 120)
    ) {
      cur.action = 'paste_block';
    }

    merged.push(cur);
  }

  // Pass 4: compact group numbers preserving parallel-safe waves, keep dependencies accurate
  const capped = merged.slice(0, safeCap);
  let nextGroup = 0;
  let lastOrigGroup: number | null = null;
  let lastWasParallel = false;
  for (let i = 0; i < capped.length; i++) {
    const s = capped[i];
    const origGroup = typeof s.group === 'number' && Number.isFinite(s.group) ? s.group : i;
    const isParallelSafe =
      s.parallel === true && HYBRID_PARALLEL_SAFE_ACTIONS.has(String(s.action || '').toLowerCase());
    if (i === 0) {
      s.group = 0;
    } else if (isParallelSafe && lastWasParallel && lastOrigGroup === origGroup) {
      s.group = nextGroup;
    } else {
      nextGroup += 1;
      s.group = nextGroup;
    }
    lastOrigGroup = origGroup;
    lastWasParallel = isParallelSafe;
  }

  return capped;
}

export function extractVariablesFromSteps(
  steps: Array<Record<string, unknown>>
): SkillVariableDef[] {
  const found = new Map<string, SkillVariableDef>();
  for (const step of steps) {
    for (const field of ['query', 'url', 'path', 'text', 'app', 'windowTitle'] as const) {
      const val = step[field];
      if (typeof val !== 'string') continue;
      let match: RegExpExecArray | null;
      VAR_PLACEHOLDER_RE.lastIndex = 0;
      while ((match = VAR_PLACEHOLDER_RE.exec(val)) !== null) {
        const name = match[1];
        if (!found.has(name)) {
          const type: SkillVariableDef['type'] =
            field === 'query'
              ? 'query'
              : field === 'url'
                ? 'url'
                : field === 'path'
                  ? 'path'
                  : field === 'app'
                    ? 'app'
                    : 'text';
          found.set(name, {
            name,
            description: `Value for ${name.replace(/_/g, ' ')}`,
            required: true,
            type,
          });
        }
      }
    }
  }
  return Array.from(found.values());
}

export function bindSkillVariables(
  steps: Array<Record<string, unknown>>,
  variables: Record<string, string>,
  defs: SkillVariableDef[] = []
): Array<Record<string, unknown>> {
  const mergedVars: Record<string, string> = {};
  const defTypes = new Map<string, SkillVariableDef['type']>();
  for (const def of defs) {
    defTypes.set(def.name, def.type);
    if (typeof def.defaultValue === 'string' && def.defaultValue.length > 0) {
      mergedVars[def.name] = def.type === 'text' ? def.defaultValue : def.defaultValue.trim();
    }
  }
  for (const [k, v] of Object.entries(variables || {})) {
    if (typeof v === 'string') {
      const isText = defTypes.get(k) === 'text';
      mergedVars[k] = (isText ? v : v.trim()).slice(0, 12000);
    }
  }

  const replaceInStr = (input: string, urlEncode: boolean): string =>
    input.replace(VAR_PLACEHOLDER_RE, (_m, varName: string) => {
      const val = mergedVars[varName] ?? '';
      return urlEncode ? encodeURIComponent(val) : val;
    });

  const out: Array<Record<string, unknown>> = [];
  for (const step of steps) {
    const clone: Record<string, unknown> = { ...step };
    if (typeof clone.query === 'string') clone.query = replaceInStr(clone.query, false).slice(0, 240);
    if (clone.redacted === true) {
      clone.text = '';
      clone.requiresConfirmation = true;
    } else if (typeof clone.text === 'string') {
      clone.text = replaceInStr(clone.text, false).slice(0, 12000);
    }
    if (typeof clone.targetLabel === 'string') {
      clone.targetLabel = replaceInStr(clone.targetLabel, false).slice(0, 120);
    }
    if (typeof clone.app === 'string') clone.app = replaceInStr(clone.app, false).slice(0, 60);
    if (typeof clone.windowTitle === 'string') {
      clone.windowTitle = replaceInStr(clone.windowTitle, false).slice(0, 120);
    }
    if (typeof clone.path === 'string') {
      const replaced = replaceInStr(clone.path, false);
      const safe = sanitizeHybridPath(replaced);
      if (!safe) continue;
      clone.path = safe;
    }
    if (typeof clone.url === 'string') {
      const replaced = replaceInStr(clone.url, true);
      // Restore protocol if user supplied a full URL variable
      const candidate = /^https?%3A/i.test(replaced) ? decodeURIComponent(replaced) : replaced;
      const safe = sanitizeHybridUrl(candidate);
      if (!safe) {
        if (clone.action === 'open_url' || clone.action === 'browser_open_url') continue;
        delete clone.url;
      } else {
        clone.url = safe;
      }
    }
    const safety = classifyHybridStepSafety(clone);
    clone.requiresConfirmation = Boolean(step.requiresConfirmation) || safety.requiresConfirmation;
    if (safety.safetyReason) {
      clone.safetyReason = safety.safetyReason;
    } else if (typeof step.safetyReason === 'string' && step.safetyReason.trim()) {
      clone.safetyReason = step.safetyReason.trim().slice(0, 160);
    }
    // Ensure template substitution can never overwrite structural security fields
    clone.mode = step.mode;
    clone.action = step.action;
    if (step.preconditions !== undefined) clone.preconditions = step.preconditions;
    out.push(clone);
  }
  return out;
}

export function computeCompiledCacheKey(steps: Array<Record<string, unknown>>, version: number): string {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ version, steps }))
    .digest('hex')
    .slice(0, 16);
  return `cmp-${hash}`;
}

export interface WorkflowMappingIssue {
  stepIndex: number;
  action: string;
  label: string;
  reason: string;
}

export interface WorkflowToHybridResult {
  mappedSteps: Array<Record<string, unknown>>;
  unsupportedSteps: WorkflowMappingIssue[];
  sensitiveStepIndexes: number[];
  warnings: string[];
}

const RECORDED_VISION_ACTIONS = new Set([
  'click',
  'double_click',
  'right_click',
  'scroll',
  'drag',
  'move',
]);
const RECORDED_SYSTEM_ACTIONS = new Set(['type_text', 'press_key', 'hotkey', 'wait']);

/**
 * Maps reviewed Teach-Once WorkflowStep records into HybridPlanStep objects strictly
 * matching the Python bridge executor, preserving normalized coordinates, drag targets,
 * horizontal/vertical scroll, Enter behavior, delays, verification hints, and redaction.
 * Never silently drops unsupported or unsafe steps — reports them explicitly.
 */
export function mapWorkflowStepsToHybridSteps(
  rawSteps: unknown[],
  opts?: { idPrefix?: string; screenWidth?: number; screenHeight?: number }
): WorkflowToHybridResult {
  const mappedSteps: Array<Record<string, unknown>> = [];
  const unsupportedSteps: WorkflowMappingIssue[] = [];
  const sensitiveStepIndexes: number[] = [];
  const warnings: string[] = [];
  const prefix = opts?.idPrefix || 'rec';

  if (rawSteps.length > MAX_ALLOWED_HYBRID_STEPS) {
    warnings.push(
      `Only the first ${MAX_ALLOWED_HYBRID_STEPS} of ${rawSteps.length} steps can be compiled into a single skill.`
    );
  }

  for (let i = 0; i < Math.min(rawSteps.length, MAX_ALLOWED_HYBRID_STEPS); i++) {
    const raw = rawSteps[i];
    if (!raw || typeof raw !== 'object') {
      unsupportedSteps.push({
        stepIndex: i + 1,
        action: 'unknown',
        label: `Step ${i + 1}`,
        reason: 'Step entry is empty or malformed.',
      });
      continue;
    }
    const s = raw as Record<string, unknown>;
    const action = String(s.action || '').trim().toLowerCase();
    const label = String(s.targetLabel || action || `Step ${i + 1}`).trim().slice(0, 120);

    const isVision = RECORDED_VISION_ACTIONS.has(action);
    const isSystem = RECORDED_SYSTEM_ACTIONS.has(action);

    if (!isVision && !isSystem) {
      unsupportedSteps.push({
        stepIndex: i + 1,
        action: action || 'unknown',
        label,
        reason: `Action "${action || 'unknown'}" is not supported by the recorded skill executor.`,
      });
      continue;
    }

    // Validate required geometry/fields strictly so we explain fixes instead of silently dropping
    if (['click', 'double_click', 'right_click', 'move'].includes(action)) {
      if (typeof s.x !== 'number' || !Number.isFinite(s.x) || typeof s.y !== 'number' || !Number.isFinite(s.y)) {
        unsupportedSteps.push({
          stepIndex: i + 1,
          action,
          label,
          reason: `Missing normalized (X, Y) coordinates for ${action}.`,
        });
        continue;
      }
    }

    if (action === 'drag') {
      if (
        typeof s.x !== 'number' ||
        !Number.isFinite(s.x) ||
        typeof s.y !== 'number' ||
        !Number.isFinite(s.y) ||
        typeof s.toX !== 'number' ||
        !Number.isFinite(s.toX) ||
        typeof s.toY !== 'number' ||
        !Number.isFinite(s.toY)
      ) {
        unsupportedSteps.push({
          stepIndex: i + 1,
          action,
          label,
          reason: 'Drag step requires start (X, Y) and destination (toX, toY) normalized coordinates (0–1000).',
        });
        continue;
      }
    }

    if (action === 'press_key' && (typeof s.key !== 'string' || !s.key.trim())) {
      unsupportedSteps.push({
        stepIndex: i + 1,
        action,
        label,
        reason: 'press_key step is missing the key name (e.g. enter, tab, win).',
      });
      continue;
    }

    if (
      action === 'hotkey' &&
      (!Array.isArray(s.keys) || s.keys.filter((k) => typeof k === 'string' && k.trim()).length === 0)
    ) {
      unsupportedSteps.push({
        stepIndex: i + 1,
        action,
        label,
        reason: 'hotkey step is missing shortcut keys (e.g. ctrl+t).',
      });
      continue;
    }

    // Preserve sensitive-text redaction rigorously
    const rawText = typeof s.text === 'string' ? s.text : '';
    const redCheck = action === 'type_text' ? redactSensitiveText(rawText) : { text: rawText, redacted: false };
    const isRedacted = Boolean(s.redacted === true || redCheck.redacted);

    const mapped: Record<string, unknown> = {
      id: typeof s.id === 'string' && s.id.trim() ? s.id.trim().slice(0, 48) : `${prefix}-${i + 1}`,
      mode: isSystem ? 'system' : 'vision',
      action,
      targetLabel: label,
      timeoutMs: Math.max(2000, Math.min(30000, Math.round(Number(s.timeoutMs) || 8000))),
      group: i,
      parallel: false,
    };

    if (typeof s.x === 'number' && Number.isFinite(s.x)) {
      mapped.x = Math.max(0, Math.min(1000, Math.round(s.x)));
    }
    if (typeof s.y === 'number' && Number.isFinite(s.y)) {
      mapped.y = Math.max(0, Math.min(1000, Math.round(s.y)));
    }
    if (typeof s.toX === 'number' && Number.isFinite(s.toX)) {
      mapped.toX = Math.max(0, Math.min(1000, Math.round(s.toX)));
    }
    if (typeof s.toY === 'number' && Number.isFinite(s.toY)) {
      mapped.toY = Math.max(0, Math.min(1000, Math.round(s.toY)));
    }
    if (action === 'type_text') {
      if (isRedacted) {
        mapped.text = '';
        mapped.redacted = true;
        mapped.requiresConfirmation = true;
        mapped.safetyReason =
          typeof s.safetyReason === 'string' && s.safetyReason.trim()
            ? s.safetyReason.trim().slice(0, 160)
            : 'Sensitive input redacted during recording — enter manually on replay.';
      } else {
        mapped.text = redCheck.text.slice(0, 2000);
      }
      if (typeof s.pressEnter === 'boolean') mapped.pressEnter = s.pressEnter;
    }
    if (action === 'press_key' && typeof s.key === 'string') {
      mapped.key = s.key.trim().slice(0, 32);
    }
    if (action === 'hotkey' && Array.isArray(s.keys)) {
      mapped.keys = s.keys
        .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        .slice(0, 4)
        .map((k) => k.trim().slice(0, 24));
    }
    if (action === 'scroll') {
      if (typeof s.deltaX === 'number' && Number.isFinite(s.deltaX)) {
        mapped.deltaX = Math.max(-2000, Math.min(2000, Math.round(s.deltaX)));
      }
      if (typeof s.deltaY === 'number' && Number.isFinite(s.deltaY)) {
        mapped.deltaY = Math.max(-2000, Math.min(2000, Math.round(s.deltaY)));
      } else if (mapped.deltaX === undefined) {
        mapped.deltaY = -400;
      }
    }
    if (typeof s.delayMs === 'number' && Number.isFinite(s.delayMs) && s.delayMs > 0) {
      mapped.delayBeforeMs = Math.max(0, Math.min(5000, Math.round(s.delayMs)));
    } else if (typeof s.delayBeforeMs === 'number' && Number.isFinite(s.delayBeforeMs) && s.delayBeforeMs > 0) {
      mapped.delayBeforeMs = Math.max(0, Math.min(5000, Math.round(s.delayBeforeMs)));
    }
    if (action === 'wait') {
      const w = Number(s.waitMs ?? s.delayMs ?? 500);
      mapped.waitMs = Math.max(50, Math.min(10000, Math.round(Number.isFinite(w) ? w : 500)));
    }
    if (typeof s.reason === 'string' && s.reason.trim()) {
      mapped.reason = s.reason.trim().slice(0, 180);
    }
    if (typeof s.checkpointHint === 'string' && s.checkpointHint.trim()) {
      mapped.checkpointHint = s.checkpointHint.trim().slice(0, 220);
      mapped.expectedResult = s.checkpointHint.trim().slice(0, 180);
    }
    if (s.requiresConfirmation === true) {
      mapped.requiresConfirmation = true;
      if (typeof s.safetyReason === 'string' && s.safetyReason.trim()) {
        mapped.safetyReason = s.safetyReason.trim().slice(0, 160);
      }
    }

    const safety = classifyHybridStepSafety(mapped);
    if (safety.requiresConfirmation || isRedacted) {
      mapped.requiresConfirmation = true;
      mapped.safetyReason =
        (typeof mapped.safetyReason === 'string' && mapped.safetyReason) ||
        safety.safetyReason ||
        'Sensitive step requires confirmation before running.';
      sensitiveStepIndexes.push(i + 1);
    }

    mappedSteps.push(mapped);
  }

  if (sensitiveStepIndexes.length > 0) {
    warnings.push(
      `Step${sensitiveStepIndexes.length === 1 ? '' : 's'} ${sensitiveStepIndexes.join(', ')} marked sensitive — Jarvis will pause for approval or manual input on replay.`
    );
  }

  return { mappedSteps, unsupportedSteps, sensitiveStepIndexes, warnings };
}

export function compileSkillMetadata(
  raw: {
    id?: string;
    name: string;
    description?: string;
    triggers?: string[];
    aliases?: string[];
    variables?: SkillVariableDef[];
    strategy?: 'direct' | 'ui' | 'hybrid' | 'vision';
    steps: unknown[];
    source?: CompiledSkillRecord['source'];
    version?: number;
    referenceScreen?: { width: number; height: number };
    existing?: CompiledSkillRecord;
  },
  caps: EngineCapabilities = { system: true, browser: true, uia: true, vision: true },
  maxSteps: number = MAX_ALLOWED_HYBRID_STEPS
): { skill: CompiledSkillRecord; compileMs: number; originalStepCount: number } {
  const t0 = performance.now();
  const id = raw.existing?.id || (raw.id ? slugifySkillId(raw.id) : slugifySkillId(raw.name));
  const effectiveSource = raw.source || raw.existing?.source || 'ai_compiled';
  const sanitized = sanitizeHybridSteps(raw.steps, caps, {
    allowUnavailableBrowser: true,
    idPrefix: `sk-${id}`,
    redactSecrets: true,
  });
  const compressed = compressHybridSteps(sanitized, maxSteps, {
    preserveRecordedSteps: effectiveSource === 'recorded',
  });
  const detectedVars = extractVariablesFromSteps(compressed);
  const suppliedVars = Array.isArray(raw.variables) ? raw.variables : [];
  const varMap = new Map<string, SkillVariableDef>();
  for (const v of [...detectedVars, ...suppliedVars]) {
    if (v && typeof v.name === 'string' && /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(v.name)) {
      varMap.set(v.name, {
        name: v.name,
        description: typeof v.description === 'string' ? v.description.slice(0, 140) : undefined,
        defaultValue:
          typeof v.defaultValue === 'string' && !SECRET_VALUE_RE.test(v.defaultValue)
            ? v.defaultValue.slice(0, 240)
            : undefined,
        required: v.required !== false,
        type: v.type || 'text',
        ...(Array.isArray(v.allowedValues) && v.allowedValues.length > 0
          ? { allowedValues: v.allowedValues.map((x) => String(x).trim().slice(0, 80)).filter(Boolean).slice(0, 25) }
          : {}),
        ...(typeof v.maxLength === 'number' && Number.isFinite(v.maxLength) && v.maxLength > 0
          ? { maxLength: Math.min(12000, Math.floor(v.maxLength)) }
          : {}),
        ...(typeof v.pattern === 'string' && v.pattern.trim() && v.pattern.length <= 120
          ? { pattern: v.pattern.trim() }
          : {}),
      });
    }
  }

  const appReqs = Array.from(
    new Set(
      compressed
        .map((s) => (typeof s.app === 'string' ? s.app.toLowerCase().trim() : ''))
        .filter(Boolean)
    )
  ).slice(0, 10);

  const permissions = Array.from(
    new Set(
      compressed.map((s) => {
        if (s.requiresConfirmation) return 'user_confirmation';
        const m = String(s.mode || 'system');
        return m === 'browser' ? 'browser_control' : m === 'uia' ? 'desktop_uia' : m === 'vision' ? 'screen_vision' : 'os_direct';
      })
    )
  );

  const expectedResults = compressed
    .map((s) => (typeof s.expectedResult === 'string' ? s.expectedResult : ''))
    .filter(Boolean)
    .slice(0, 12);

  const verificationConditions = compressed
    .map((s) => s.verification as StepVerificationSpec)
    .filter((v): v is StepVerificationSpec => Boolean(v && v.method && v.method !== 'none'))
    .slice(0, 12);

  const coordDependent = compressed.some(
    (s) => s.mode === 'vision' || (typeof s.x === 'number' && typeof s.y === 'number')
  );

  const triggers = Array.from(
    new Set(
      (raw.triggers && raw.triggers.length > 0 ? raw.triggers : raw.existing?.triggers || [raw.name])
        .map((t) => String(t).trim().slice(0, 140))
        .filter(Boolean)
    )
  ).slice(0, 16);
  if (!triggers.length) triggers.push(raw.name);

  const aliases = Array.from(
    new Set(
      (raw.aliases || raw.existing?.aliases || [])
        .map((a) => String(a).trim().slice(0, 100))
        .filter(Boolean)
    )
  ).slice(0, 12);

  const version = raw.existing ? raw.existing.version + 1 : Math.max(1, raw.version || 1);
  const now = Date.now();
  const maxStepTimeout = compressed.reduce(
    (acc, s) => acc + Math.max(1000, Math.min(30000, Number(s.timeoutMs) || 8000)),
    0
  );

  const skill: CompiledSkillRecord = {
    id,
    name: raw.name.trim().slice(0, 80),
    ...(raw.description?.trim() ? { description: raw.description.trim().slice(0, 260) } : {}),
    triggers,
    aliases,
    appRequirements: appReqs,
    variables: Array.from(varMap.values()),
    strategy:
      raw.strategy === 'direct' ||
      raw.strategy === 'ui' ||
      raw.strategy === 'hybrid' ||
      raw.strategy === 'vision'
        ? raw.strategy
        : compressed.every((s) => s.mode === 'system')
          ? 'direct'
          : compressed.every((s) => s.mode === 'browser' || s.mode === 'uia')
            ? 'ui'
            : compressed.every((s) => s.mode === 'vision')
              ? 'vision'
              : 'hybrid',
    steps: compressed,
    dependencies: appReqs,
    expectedResults,
    verificationConditions,
    timeoutMs: Math.max(5000, Math.min(120000, maxStepTimeout || 15000)),
    retryPolicy: { maxRetries: 1, backoffMs: 350 },
    permissions,
    version,
    source: raw.source || raw.existing?.source || 'ai_compiled',
    compiledCacheKey: computeCompiledCacheKey(compressed, version),
    coordinateDependent: coordDependent,
    referenceScreen: raw.referenceScreen || raw.existing?.referenceScreen,
    useCount: raw.existing?.useCount ?? 0,
    runCount: raw.existing?.runCount ?? 0,
    successCount: raw.existing?.successCount ?? 0,
    failureCount: raw.existing?.failureCount ?? 0,
    avgDurationMs: raw.existing?.avgDurationMs ?? 0,
    lastRunAtMs: raw.existing?.lastRunAtMs,
    lastSuccessAtMs: raw.existing?.lastSuccessAtMs,
    createdAtMs: raw.existing?.createdAtMs ?? now,
    updatedAtMs: now,
  };

  return {
    skill,
    compileMs: Number((performance.now() - t0).toFixed(2)),
    originalStepCount: sanitized.length,
  };
}

// ---------------------------------------------------------------------------
// Layer B — Persistent Local SQLite Skill Registry (with safe JSON fallback)
// ---------------------------------------------------------------------------

interface SqliteDbLike {
  exec(sql: string): void;
  close?: () => void;
  prepare(sql: string): {
    run(...params: unknown[]): unknown;
    get(...params: unknown[]): Record<string, unknown> | undefined;
    all(...params: unknown[]): Array<Record<string, unknown>>;
  };
}

export interface HandsMigrationResult {
  status: 'created' | 'already_migrated' | 'migrated' | 'blocked_missing_legacy_owner';
  skillsCount: number;
  historyCount: number;
  backupPath?: string;
  error?: string;
}

let sqliteDb: SqliteDbLike | null = null;
let storageInitialized = false;
let storageMode: 'sqlite' | 'json-fallback' = 'json-fallback';
let skillsMigrationStatus: HandsMigrationResult = {
  status: 'created',
  skillsCount: 0,
  historyCount: 0,
};

interface OwnerFallbackBucket {
  skills: Record<string, CompiledSkillRecord>;
  history: ExecutionHistoryRecord[];
}

interface FallbackStoreDataV2 {
  version: 2;
  owners: Record<string, OwnerFallbackBucket>;
}

function readFallbackStore(): FallbackStoreDataV2 {
  try {
    if (!fs.existsSync(FALLBACK_JSON_PATH)) return { version: 2, owners: {} };
    const parsed = JSON.parse(fs.readFileSync(FALLBACK_JSON_PATH, 'utf-8')) as Record<string, unknown>;
    if (parsed && parsed.version === 2 && parsed.owners && typeof parsed.owners === 'object') {
      return {
        version: 2,
        owners: parsed.owners as Record<string, OwnerFallbackBucket>,
      };
    }
    // Legacy flat v1 fallback file — only migrate if JARVIS_LEGACY_OWNER_ID is explicitly set
    const legacySkills =
      parsed && parsed.skills && typeof parsed.skills === 'object'
        ? (parsed.skills as Record<string, CompiledSkillRecord>)
        : {};
    const legacyHistory = parsed && Array.isArray(parsed.history) ? (parsed.history as ExecutionHistoryRecord[]) : [];
    const hasLegacyRows = Object.keys(legacySkills).length > 0 || legacyHistory.length > 0;
    if (!hasLegacyRows) return { version: 2, owners: {} };
    const legacyOwner = process.env.JARVIS_LEGACY_OWNER_ID?.trim();
    if (!isValidLegacyOwnerId(legacyOwner)) {
      return { version: 2, owners: {} };
    }
    return {
      version: 2,
      owners: {
        [legacyOwner]: {
          skills: Object.fromEntries(
            Object.entries(legacySkills).map(([id, sk]) => [id, { ...sk, ownerId: legacyOwner }])
          ),
          history: legacyHistory.map((h) => ({ ...h, ownerId: legacyOwner })),
        },
      },
    };
  } catch {
    return { version: 2, owners: {} };
  }
}

function getOrCreateFallbackBucket(store: FallbackStoreDataV2, ownerId: string): OwnerFallbackBucket {
  if (!store.owners[ownerId]) {
    store.owners[ownerId] = { skills: {}, history: [] };
  }
  return store.owners[ownerId];
}

function writeFallbackStore(data: FallbackStoreDataV2): void {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${FALLBACK_JSON_PATH}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, FALLBACK_JSON_PATH);
}

function isSkillsMigrationBlocked(): boolean {
  return skillsMigrationStatus.status === 'blocked_missing_legacy_owner';
}

function assertMigrationUnblocked(): void {
  if (isSkillsMigrationBlocked()) {
    throw new Error(
      skillsMigrationStatus.error ||
        'MIGRATION_BLOCKED_LEGACY_OWNER_REQUIRED: Set JARVIS_LEGACY_OWNER_ID=fb:<uid> before accessing legacy skills data.'
    );
  }
}

function rowToSkill(row: Record<string, unknown>): CompiledSkillRecord | null {
  try {
    const parse = <T,>(val: unknown, fallback: T): T =>
      typeof val === 'string' && val ? (JSON.parse(val) as T) : fallback;
    const steps = parse<Array<Record<string, unknown>>>(row.steps_json, []);
    if (!Array.isArray(steps) || steps.length === 0) return null;
    const id = String(row.id || '');
    if (!id) return null;
    return {
      id,
      name: String(row.name || id),
      ...(row.description ? { description: String(row.description) } : {}),
      triggers: parse<string[]>(row.triggers_json, []),
      aliases: parse<string[]>(row.aliases_json, []),
      appRequirements: parse<string[]>(row.app_requirements_json, []),
      variables: parse<SkillVariableDef[]>(row.variables_json, []),
      strategy:
        row.strategy === 'direct' ||
        row.strategy === 'ui' ||
        row.strategy === 'hybrid' ||
        row.strategy === 'vision'
          ? row.strategy
          : 'hybrid',
      steps,
      dependencies: parse<string[]>(row.dependencies_json, []),
      expectedResults: parse<string[]>(row.expected_results_json, []),
      verificationConditions: parse<StepVerificationSpec[]>(row.verification_conditions_json, []),
      timeoutMs: Number(row.timeout_ms) || 15000,
      retryPolicy: parse<StepRetryPolicy>(row.retry_policy_json, { maxRetries: 1, backoffMs: 350 }),
      permissions: parse<string[]>(row.permissions_json, []),
      version: Number(row.version) || 1,
      source: (String(row.source || 'ai_compiled') as CompiledSkillRecord['source']),
      compiledCacheKey: String(row.compiled_cache_key || ''),
      coordinateDependent: Boolean(row.coordinate_dependent),
      referenceScreen: row.reference_screen_json
        ? parse<{ width: number; height: number } | undefined>(row.reference_screen_json, undefined)
        : undefined,
      useCount: Number(row.use_count) || 0,
      runCount: Number(row.run_count) || 0,
      successCount: Number(row.success_count) || 0,
      failureCount: Number(row.failure_count) || 0,
      avgDurationMs: Number(row.avg_duration_ms) || 0,
      lastRunAtMs: typeof row.last_run_at_ms === 'number' ? row.last_run_at_ms : undefined,
      lastSuccessAtMs: typeof row.last_success_at_ms === 'number' ? row.last_success_at_ms : undefined,
      createdAtMs: Number(row.created_at_ms) || Date.now(),
      updatedAtMs: Number(row.updated_at_ms) || Date.now(),
      ownerId: typeof row.owner_id === 'string' && row.owner_id ? row.owner_id : undefined,
    };
  } catch {
    return null;
  }
}

function rowToHistory(row: Record<string, unknown>): ExecutionHistoryRecord {
  let vars: Record<string, string> | undefined;
  try {
    if (typeof row.variables_json === 'string' && row.variables_json) {
      vars = JSON.parse(row.variables_json) as Record<string, string>;
    }
  } catch {
    vars = undefined;
  }
  return {
    id: String(row.id || ''),
    skillId: row.skill_id ? String(row.skill_id) : undefined,
    skillName: row.skill_name ? String(row.skill_name) : undefined,
    goal: String(row.goal || ''),
    planSource: (String(row.plan_source || 'compiled_ai') as ExecutionHistoryRecord['planSource']),
    status: (String(row.status || 'completed') as ExecutionHistoryRecord['status']),
    aiCalls: Number(row.ai_calls) || 0,
    intentMs: Number(row.intent_ms) || 0,
    skillLookupMs: Number(row.skill_lookup_ms) || 0,
    aiPlanMs: Number(row.ai_plan_ms) || 0,
    compileMs: Number(row.compile_ms) || 0,
    dispatchMs: Number(row.dispatch_ms) || 0,
    totalMs: Number(row.total_ms) || 0,
    recoveryAttempts: Number(row.recovery_attempts) || 0,
    stepsCompleted: Number(row.steps_completed) || 0,
    stepsTotal: Number(row.steps_total) || 0,
    variables: vars,
    errorMessage: row.error_message ? String(row.error_message) : undefined,
    createdAtMs: Number(row.created_at_ms) || Date.now(),
    ownerId: typeof row.owner_id === 'string' && row.owner_id ? row.owner_id : undefined,
  };
}

const SKILLS_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS skills (
    owner_id TEXT NOT NULL,
    id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT,
    triggers_json TEXT NOT NULL,
    aliases_json TEXT NOT NULL,
    app_requirements_json TEXT NOT NULL,
    variables_json TEXT NOT NULL,
    strategy TEXT NOT NULL,
    steps_json TEXT NOT NULL,
    dependencies_json TEXT NOT NULL,
    expected_results_json TEXT NOT NULL,
    verification_conditions_json TEXT NOT NULL,
    timeout_ms INTEGER NOT NULL,
    retry_policy_json TEXT NOT NULL,
    permissions_json TEXT NOT NULL,
    version INTEGER NOT NULL,
    source TEXT NOT NULL,
    compiled_cache_key TEXT NOT NULL,
    coordinate_dependent INTEGER NOT NULL DEFAULT 0,
    reference_screen_json TEXT,
    use_count INTEGER NOT NULL DEFAULT 0,
    run_count INTEGER NOT NULL DEFAULT 0,
    success_count INTEGER NOT NULL DEFAULT 0,
    failure_count INTEGER NOT NULL DEFAULT 0,
    avg_duration_ms REAL NOT NULL DEFAULT 0,
    last_run_at_ms INTEGER,
    last_success_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    PRIMARY KEY (owner_id, id)
  );
`;

const HISTORY_TABLE_DDL = `
  CREATE TABLE IF NOT EXISTS execution_history (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    skill_id TEXT,
    skill_name TEXT,
    goal TEXT NOT NULL,
    plan_source TEXT NOT NULL,
    status TEXT NOT NULL,
    ai_calls INTEGER NOT NULL DEFAULT 0,
    intent_ms REAL NOT NULL DEFAULT 0,
    skill_lookup_ms REAL NOT NULL DEFAULT 0,
    ai_plan_ms REAL NOT NULL DEFAULT 0,
    compile_ms REAL NOT NULL DEFAULT 0,
    dispatch_ms REAL NOT NULL DEFAULT 0,
    total_ms REAL NOT NULL DEFAULT 0,
    recovery_attempts INTEGER NOT NULL DEFAULT 0,
    steps_completed INTEGER NOT NULL DEFAULT 0,
    steps_total INTEGER NOT NULL DEFAULT 0,
    variables_json TEXT,
    error_message TEXT,
    created_at_ms INTEGER NOT NULL
  );
`;

const OWNER_INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_skills_owner_rank ON skills(owner_id, run_count DESC, use_count DESC, updated_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_history_skill_id ON execution_history(skill_id);
  CREATE INDEX IF NOT EXISTS idx_history_created_at ON execution_history(created_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_history_owner_created ON execution_history(owner_id, created_at_ms DESC);
  CREATE INDEX IF NOT EXISTS idx_history_owner_skill_created ON execution_history(owner_id, skill_id, created_at_ms DESC);
`;

function getTableColumns(db: SqliteDbLike, tableName: string): Set<string> | null {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName);
  if (!exists) return null;
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  return new Set(cols.map((c) => String(c.name || '')));
}

function getRowCount(db: SqliteDbLike, tableName: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS c FROM ${tableName}`).get();
  return Number(row?.c) || 0;
}

/**
 * Fail-safe Stage M2 migration for SQLite `skills` and `execution_history`.
 * Never infers or guesses a legacy owner. If existing rows lack `owner_id`,
 * migration aborts cleanly unless `JARVIS_LEGACY_OWNER_ID` is explicitly set
 * to a valid `fb:<uid>` identity.
 */
export function migrateSkillsSchemaIfNeeded(
  db: SqliteDbLike,
  opts?: { dbFilePath?: string; legacyOwnerId?: string; createBackup?: boolean }
): HandsMigrationResult {
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
  } catch {
    // ignore if unsupported by mock db
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at_ms INTEGER NOT NULL,
      details_json TEXT
    );
  `);

  const skillsCols = getTableColumns(db, 'skills');
  const historyCols = getTableColumns(db, 'execution_history');

  if (!skillsCols && !historyCols) {
    db.exec(SKILLS_TABLE_DDL);
    db.exec(HISTORY_TABLE_DDL);
    db.exec(OWNER_INDEXES_DDL);
    db.prepare(
      'INSERT OR IGNORE INTO schema_migrations (id, applied_at_ms, details_json) VALUES (?, ?, ?)'
    ).run('m2_owner_isolation_v1', Date.now(), JSON.stringify({ status: 'created' }));
    return { status: 'created', skillsCount: 0, historyCount: 0 };
  }

  const skillsMigrated = !skillsCols || skillsCols.has('owner_id');
  const historyMigrated = !historyCols || historyCols.has('owner_id');

  if (skillsMigrated && historyMigrated) {
    if (!skillsCols) db.exec(SKILLS_TABLE_DDL);
    if (!historyCols) db.exec(HISTORY_TABLE_DDL);
    db.exec(OWNER_INDEXES_DDL);
    db.prepare(
      'INSERT OR IGNORE INTO schema_migrations (id, applied_at_ms, details_json) VALUES (?, ?, ?)'
    ).run('m2_owner_isolation_v1', Date.now(), JSON.stringify({ status: 'already_migrated' }));
    return {
      status: 'already_migrated',
      skillsCount: getRowCount(db, 'skills'),
      historyCount: getRowCount(db, 'execution_history'),
    };
  }

  const preSkillsCount = skillsCols ? getRowCount(db, 'skills') : 0;
  const preHistoryCount = historyCols ? getRowCount(db, 'execution_history') : 0;
  const hasExistingRows = preSkillsCount > 0 || preHistoryCount > 0;

  const rawLegacyOwner = (opts?.legacyOwnerId ?? process.env.JARVIS_LEGACY_OWNER_ID ?? '').trim();
  if (hasExistingRows && !isValidLegacyOwnerId(rawLegacyOwner)) {
    return {
      status: 'blocked_missing_legacy_owner',
      skillsCount: preSkillsCount,
      historyCount: preHistoryCount,
      error:
        'MIGRATION_BLOCKED_LEGACY_OWNER_REQUIRED: Existing unscoped SQLite skills/execution_history records require an explicit JARVIS_LEGACY_OWNER_ID=fb:<uid> before migration.',
    };
  }

  const assignedOwner = hasExistingRows ? rawLegacyOwner : '';

  let backupPath: string | undefined;
  if (hasExistingRows && opts?.createBackup !== false && opts?.dbFilePath && fs.existsSync(opts.dbFilePath)) {
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // best effort checkpoint before copy
    }
    backupPath = `${opts.dbFilePath}.pre-m2.${Date.now()}.bak`;
    fs.copyFileSync(opts.dbFilePath, backupPath);
    try {
      fs.chmodSync(backupPath, 0o600);
    } catch {
      // ignore if filesystem lacks chmod
    }
  }

  const colOr = (cols: Set<string> | null, col: string, fallbackSql: string) =>
    cols && cols.has(col) ? col : fallbackSql;

  db.exec('BEGIN IMMEDIATE');
  try {
    if (!skillsMigrated) {
      db.exec(`DROP TABLE IF EXISTS skills_m2;`);
      db.exec(SKILLS_TABLE_DDL.replace('CREATE TABLE IF NOT EXISTS skills', 'CREATE TABLE skills_m2'));
      if (skillsCols && preSkillsCount > 0) {
        const now = Date.now();
        const insertSql = `
          INSERT INTO skills_m2 (
            owner_id, id, name, description, triggers_json, aliases_json, app_requirements_json,
            variables_json, strategy, steps_json, dependencies_json, expected_results_json,
            verification_conditions_json, timeout_ms, retry_policy_json, permissions_json,
            version, source, compiled_cache_key, coordinate_dependent, reference_screen_json,
            use_count, run_count, success_count, failure_count, avg_duration_ms,
            last_run_at_ms, last_success_at_ms, created_at_ms, updated_at_ms
          )
          SELECT
            ?,
            id,
            ${colOr(skillsCols, 'name', 'id')},
            ${colOr(skillsCols, 'description', 'NULL')},
            ${colOr(skillsCols, 'triggers_json', "'[]'")},
            ${colOr(skillsCols, 'aliases_json', "'[]'")},
            ${colOr(skillsCols, 'app_requirements_json', "'[]'")},
            ${colOr(skillsCols, 'variables_json', "'[]'")},
            ${colOr(skillsCols, 'strategy', "'hybrid'")},
            ${colOr(skillsCols, 'steps_json', "'[]'")},
            ${colOr(skillsCols, 'dependencies_json', "'[]'")},
            ${colOr(skillsCols, 'expected_results_json', "'[]'")},
            ${colOr(skillsCols, 'verification_conditions_json', "'[]'")},
            ${colOr(skillsCols, 'timeout_ms', '15000')},
            ${colOr(skillsCols, 'retry_policy_json', "'{\"maxRetries\":1,\"backoffMs\":350}'")},
            ${colOr(skillsCols, 'permissions_json', "'[]'")},
            ${colOr(skillsCols, 'version', '1')},
            ${colOr(skillsCols, 'source', "'migrated_json'")},
            ${colOr(skillsCols, 'compiled_cache_key', "''")},
            ${colOr(skillsCols, 'coordinate_dependent', '0')},
            ${colOr(skillsCols, 'reference_screen_json', 'NULL')},
            ${colOr(skillsCols, 'use_count', '0')},
            ${colOr(skillsCols, 'run_count', '0')},
            ${colOr(skillsCols, 'success_count', '0')},
            ${colOr(skillsCols, 'failure_count', '0')},
            ${colOr(skillsCols, 'avg_duration_ms', '0')},
            ${colOr(skillsCols, 'last_run_at_ms', 'NULL')},
            ${colOr(skillsCols, 'last_success_at_ms', 'NULL')},
            ${colOr(skillsCols, 'created_at_ms', String(now))},
            ${colOr(skillsCols, 'updated_at_ms', String(now))}
          FROM skills
        `;
        db.prepare(insertSql).run(assignedOwner);
      }
      const postSkillsCount = getRowCount(db, 'skills_m2');
      if (postSkillsCount !== preSkillsCount) {
        throw new Error(`Data preservation invariant failed for skills: before=${preSkillsCount}, after=${postSkillsCount}`);
      }
      if (skillsCols) db.exec('DROP TABLE skills;');
      db.exec('ALTER TABLE skills_m2 RENAME TO skills;');
    } else if (!skillsCols) {
      db.exec(SKILLS_TABLE_DDL);
    }

    if (!historyMigrated) {
      db.exec(`DROP TABLE IF EXISTS execution_history_m2;`);
      db.exec(HISTORY_TABLE_DDL.replace('CREATE TABLE IF NOT EXISTS execution_history', 'CREATE TABLE execution_history_m2'));
      if (historyCols && preHistoryCount > 0) {
        const now = Date.now();
        const insertSql = `
          INSERT INTO execution_history_m2 (
            id, owner_id, skill_id, skill_name, goal, plan_source, status, ai_calls,
            intent_ms, skill_lookup_ms, ai_plan_ms, compile_ms, dispatch_ms, total_ms,
            recovery_attempts, steps_completed, steps_total, variables_json, error_message, created_at_ms
          )
          SELECT
            id,
            ?,
            ${colOr(historyCols, 'skill_id', 'NULL')},
            ${colOr(historyCols, 'skill_name', 'NULL')},
            ${colOr(historyCols, 'goal', "''")},
            ${colOr(historyCols, 'plan_source', "'compiled_ai'")},
            ${colOr(historyCols, 'status', "'completed'")},
            ${colOr(historyCols, 'ai_calls', '0')},
            ${colOr(historyCols, 'intent_ms', '0')},
            ${colOr(historyCols, 'skill_lookup_ms', '0')},
            ${colOr(historyCols, 'ai_plan_ms', '0')},
            ${colOr(historyCols, 'compile_ms', '0')},
            ${colOr(historyCols, 'dispatch_ms', '0')},
            ${colOr(historyCols, 'total_ms', '0')},
            ${colOr(historyCols, 'recovery_attempts', '0')},
            ${colOr(historyCols, 'steps_completed', '0')},
            ${colOr(historyCols, 'steps_total', '0')},
            ${colOr(historyCols, 'variables_json', 'NULL')},
            ${colOr(historyCols, 'error_message', 'NULL')},
            ${colOr(historyCols, 'created_at_ms', String(now))}
          FROM execution_history
        `;
        db.prepare(insertSql).run(assignedOwner);
      }
      const postHistoryCount = getRowCount(db, 'execution_history_m2');
      if (postHistoryCount !== preHistoryCount) {
        throw new Error(`Data preservation invariant failed for execution_history: before=${preHistoryCount}, after=${postHistoryCount}`);
      }
      if (historyCols) db.exec('DROP TABLE execution_history;');
      db.exec('ALTER TABLE execution_history_m2 RENAME TO execution_history;');
    } else if (!historyCols) {
      db.exec(HISTORY_TABLE_DDL);
    }

    db.exec(OWNER_INDEXES_DDL);
    db.prepare(
      'INSERT OR REPLACE INTO schema_migrations (id, applied_at_ms, details_json) VALUES (?, ?, ?)'
    ).run(
      'm2_owner_isolation_v1',
      Date.now(),
      JSON.stringify({
        status: 'migrated',
        skillsCount: preSkillsCount,
        historyCount: preHistoryCount,
        backupCreated: Boolean(backupPath),
      })
    );
    db.exec('COMMIT');
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  }

  return {
    status: 'migrated',
    skillsCount: preSkillsCount,
    historyCount: preHistoryCount,
    backupPath,
  };
}

async function initSqliteIfPossible(): Promise<void> {
  if (storageInitialized) return;
  storageInitialized = true;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    // Dynamic import so builds stay clean across Node versions
    const sqliteMod = (await import('node:sqlite' as string)) as {
      DatabaseSync: new (filePath: string) => SqliteDbLike;
    };
    const db = new sqliteMod.DatabaseSync(SQLITE_PATH);
    try {
      if (fs.existsSync(SQLITE_PATH)) fs.chmodSync(SQLITE_PATH, 0o600);
    } catch {
      // ignore if unsupported by filesystem
    }
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;');
    const migration = migrateSkillsSchemaIfNeeded(db, {
      dbFilePath: SQLITE_PATH,
      createBackup: true,
    });
    skillsMigrationStatus = migration;
    sqliteDb = db;
    storageMode = 'sqlite';
    if (migration.status === 'blocked_missing_legacy_owner') {
      console.error(`[Jarvis Hands] ${migration.error}`);
    }
  } catch {
    sqliteDb = null;
    storageMode = 'json-fallback';
  }
  if (!isSkillsMigrationBlocked()) {
    migrateLegacyJsonSkills();
  }
}

export async function ensureHandsRegistryReady(): Promise<'sqlite' | 'json-fallback'> {
  await initSqliteIfPossible();
  return storageMode;
}

export function getRegistryStorageMode(): 'sqlite' | 'json-fallback' {
  return storageMode;
}

export function getHandsMigrationStatus(): HandsMigrationResult {
  return { ...skillsMigrationStatus };
}

export function getHandsSqliteDb(): SqliteDbLike | null {
  return sqliteDb;
}

/**
 * Test-only helper so automated suites run exclusively against isolated temporary
 * SQLite files / fallback stores without touching live `data/jarvis_skills.db`.
 */
export async function __configureHandsRegistryForTests(opts: {
  dataDir: string;
  skillsDir?: string;
  dbFileName?: string;
  forceJsonFallback?: boolean;
}): Promise<'sqlite' | 'json-fallback'> {
  try {
    sqliteDb?.close?.();
  } catch {
    // ignore close error
  }
  sqliteDb = null;
  storageInitialized = false;
  invalidateSkillsCache();
  DATA_DIR = path.resolve(opts.dataDir);
  SKILLS_DIR = path.resolve(opts.skillsDir ?? path.join(DATA_DIR, 'skills'));
  SQLITE_PATH = path.resolve(DATA_DIR, opts.dbFileName ?? 'jarvis_skills.db');
  FALLBACK_JSON_PATH = path.resolve(DATA_DIR, 'jarvis_skills_fallback.json');
  skillsMigrationStatus = { status: 'created', skillsCount: 0, historyCount: 0 };
  if (opts.forceJsonFallback) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
    storageInitialized = true;
    storageMode = 'json-fallback';
    return 'json-fallback';
  }
  return ensureHandsRegistryReady();
}

function migrateLegacyJsonSkills(): void {
  try {
    if (!fs.existsSync(SKILLS_DIR)) return;
    const legacyOwner = process.env.JARVIS_LEGACY_OWNER_ID?.trim();
    if (!isValidLegacyOwnerId(legacyOwner)) {
      // Do not import unscoped flat JSON files without explicit legacy owner
      return;
    }
    const files = fs.readdirSync(SKILLS_DIR).filter((f) => f.endsWith('.json'));
    for (const file of files.slice(0, 100)) {
      const slug = file.slice(0, -5);
      const safePath = safeSkillFilePath(slug);
      if (!safePath) continue;
      if (getSkillByIdSync(slug, legacyOwner)) continue;
      try {
        const parsed = JSON.parse(fs.readFileSync(safePath, 'utf-8')) as Record<string, unknown>;
        if (!parsed || !parsed.name || !Array.isArray(parsed.steps) || parsed.steps.length === 0) {
          continue;
        }
        const { skill } = compileSkillMetadata({
          id: slug,
          name: String(parsed.name),
          description: typeof parsed.description === 'string' ? parsed.description : undefined,
          triggers: Array.isArray(parsed.triggers) ? parsed.triggers.map(String) : [String(parsed.name)],
          strategy:
            parsed.strategy === 'direct' ||
            parsed.strategy === 'ui' ||
            parsed.strategy === 'hybrid' ||
            parsed.strategy === 'vision'
              ? parsed.strategy
              : 'hybrid',
          steps: parsed.steps,
          source: 'migrated_json',
        });
        skill.useCount = Number(parsed.useCount) || 0;
        skill.createdAtMs = Number(parsed.createdAtMs) || Date.now();
        skill.updatedAtMs = Number(parsed.updatedAtMs) || Date.now();
        skill.ownerId = legacyOwner;
        upsertSkillSync(skill, false, legacyOwner);
      } catch {
        // Leave malformed legacy files untouched
      }
    }
  } catch {
    // Non-fatal migration
  }
}

interface CompiledTemplateMatcher {
  raw: string;
  varNames: string[];
  regex: RegExp;
}

interface IndexedSkillEntry {
  skill: CompiledSkillRecord;
  normName: string;
  normDescription: string;
  normTriggers: string[];
  normAliases: string[];
  canonicalTriggers: string[];
  canonicalAliases: string[];
  templates: CompiledTemplateMatcher[];
  canonicalTemplates: CompiledTemplateMatcher[];
  descTokens: Set<string>;
  appReqSet: Set<string>;
  fuzzyCandidates: Array<{
    raw: string;
    tokens: Set<string>;
    bigrams: Set<string>;
    isDescription?: boolean;
  }>;
}

interface OwnerSkillsCacheBucket {
  skills: CompiledSkillRecord[];
  byId: Map<string, CompiledSkillRecord>;
  indexed: IndexedSkillEntry[] | null;
  lastAccessMs: number;
}

const MAX_CACHED_OWNERS = 64;
const ownerSkillsCache = new Map<string, OwnerSkillsCacheBucket>();
let handsCacheHits = 0;
let handsCacheMisses = 0;
const ownerHistoryInsertsSincePrune = new Map<string, number>();

function invalidateSkillsCache(ownerId?: string): void {
  if (ownerId) {
    ownerSkillsCache.delete(normalizeOwnerKey(ownerId));
    return;
  }
  ownerSkillsCache.clear();
}

function pruneOwnerCacheIfNeeded(): void {
  if (ownerSkillsCache.size <= MAX_CACHED_OWNERS) return;
  let oldestKey: string | null = null;
  let oldestTs = Infinity;
  for (const [k, v] of ownerSkillsCache) {
    if (v.lastAccessMs < oldestTs) {
      oldestTs = v.lastAccessMs;
      oldestKey = k;
    }
  }
  if (oldestKey) ownerSkillsCache.delete(oldestKey);
}

export function getHandsCacheStats(ownerId?: string): {
  cacheHits: number;
  cacheMisses: number;
  indexedSkills: number;
  storageMode: 'sqlite' | 'json-fallback';
  migrationStatus: HandsMigrationResult['status'];
} {
  const cleanOwner = normalizeOwnerKey(ownerId);
  const bucket = cleanOwner ? ownerSkillsCache.get(cleanOwner) : undefined;
  let totalIndexed = 0;
  if (cleanOwner) {
    totalIndexed = bucket?.indexed?.length ?? bucket?.skills.length ?? 0;
  } else {
    for (const v of ownerSkillsCache.values()) {
      totalIndexed += v.indexed?.length ?? v.skills.length;
    }
  }
  return {
    cacheHits: handsCacheHits,
    cacheMisses: handsCacheMisses,
    indexedSkills: totalIndexed,
    storageMode,
    migrationStatus: skillsMigrationStatus.status,
  };
}

function loadSkillsCache(ownerId: string): OwnerSkillsCacheBucket {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || isSkillsMigrationBlocked()) {
    return { skills: [], byId: new Map(), indexed: [], lastAccessMs: Date.now() };
  }
  const existing = ownerSkillsCache.get(cleanOwner);
  if (existing) {
    handsCacheHits += 1;
    existing.lastAccessMs = Date.now();
    return existing;
  }
  handsCacheMisses += 1;
  let rows: CompiledSkillRecord[] = [];
  if (sqliteDb) {
    const rawRows = sqliteDb
      .prepare(
        'SELECT * FROM skills WHERE owner_id = ? ORDER BY run_count DESC, use_count DESC, updated_at_ms DESC LIMIT 200'
      )
      .all(cleanOwner);
    rows = rawRows.map(rowToSkill).filter((s): s is CompiledSkillRecord => Boolean(s));
  } else {
    const store = readFallbackStore();
    const bucketData = store.owners[cleanOwner];
    rows = bucketData
      ? Object.values(bucketData.skills).sort(
          (a, b) => b.runCount - a.runCount || b.useCount - a.useCount || b.updatedAtMs - a.updatedAtMs
        )
      : [];
  }
  const bucket: OwnerSkillsCacheBucket = {
    skills: rows,
    byId: new Map(rows.map((s) => [s.id, s])),
    indexed: null,
    lastAccessMs: Date.now(),
  };
  ownerSkillsCache.set(cleanOwner, bucket);
  pruneOwnerCacheIfNeeded();
  return bucket;
}

function getIndexedSkills(ownerId: string): IndexedSkillEntry[] {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || isSkillsMigrationBlocked()) return [];
  const bucket = loadSkillsCache(cleanOwner);
  if (bucket.indexed !== null) {
    handsCacheHits += 1;
    return bucket.indexed;
  }
  bucket.indexed = bucket.skills.map((skill) => {
    const normName = normalizeIntent(skill.name);
    const normDescription = normalizeIntent(skill.description || '');
    const normTriggers = skill.triggers.map(normalizeIntent).filter(Boolean);
    const normAliases = skill.aliases.map(normalizeIntent).filter(Boolean);
    const canonicalTriggers = Array.from(new Set(skill.triggers.map(canonicalizeIntentPhrase).filter(Boolean)));
    const canonicalAliases = Array.from(new Set(skill.aliases.map(canonicalizeIntentPhrase).filter(Boolean)));
    const templates: CompiledTemplateMatcher[] = [];
    const canonicalTemplates: CompiledTemplateMatcher[] = [];
    for (const cand of [...skill.triggers, ...skill.aliases]) {
      const compiled = compileTemplateTrigger(cand);
      if (compiled) templates.push(compiled);
      if (cand.includes('{')) {
        const canonCand = canonicalizeIntentPhrase(cand);
        if (canonCand) {
          const canonCompiled = compileTemplateTrigger(canonCand);
          if (canonCompiled && canonCompiled.regex.source !== compiled?.regex.source) {
            canonicalTemplates.push(canonCompiled);
          }
        }
      }
    }
    const descTokens = tokenizeIntent(skill.description || '');
    const appReqSet = new Set(skill.appRequirements.map((a) => a.toLowerCase().trim()).filter(Boolean));
    const fuzzyCandidates: IndexedSkillEntry['fuzzyCandidates'] = [];
    for (const cand of [skill.name, ...skill.triggers, ...skill.aliases]) {
      if (!cand || cand.includes('{')) continue;
      fuzzyCandidates.push({
        raw: cand,
        tokens: tokenizeIntent(cand),
        bigrams: charBigrams(cand),
      });
    }
    if (skill.description && skill.description.trim().length >= 8 && !skill.description.includes('{')) {
      fuzzyCandidates.push({
        raw: skill.description,
        tokens: descTokens,
        bigrams: charBigrams(skill.description),
        isDescription: true,
      });
    }
    return {
      skill,
      normName,
      normDescription,
      normTriggers,
      normAliases,
      canonicalTriggers,
      canonicalAliases,
      templates,
      canonicalTemplates,
      descTokens,
      appReqSet,
      fuzzyCandidates,
    };
  });
  return bucket.indexed;
}

export function getSkillByIdSync(id: string, ownerId?: string): CompiledSkillRecord | null {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || isSkillsMigrationBlocked()) return null;
  const cleanId = String(id || '').trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(cleanId)) return null;
  const bucket = ownerSkillsCache.get(cleanOwner);
  if (bucket) {
    const cached = bucket.byId.get(cleanId);
    if (cached) {
      handsCacheHits += 1;
      bucket.lastAccessMs = Date.now();
      return cached;
    }
  }
  if (sqliteDb) {
    const row = sqliteDb
      .prepare('SELECT * FROM skills WHERE owner_id = ? AND id = ?')
      .get(cleanOwner, cleanId);
    return row ? rowToSkill(row) : null;
  }
  const store = readFallbackStore();
  return store.owners[cleanOwner]?.skills[cleanId] || null;
}

export function listSkillsSync(query?: string, ownerId?: string): CompiledSkillRecord[] {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || isSkillsMigrationBlocked()) return [];
  const rows = loadSkillsCache(cleanOwner).skills;
  const q = typeof query === 'string' ? query.trim().toLowerCase() : '';
  if (!q) return rows;
  return rows.filter(
    (s) =>
      s.name.toLowerCase().includes(q) ||
      (s.description || '').toLowerCase().includes(q) ||
      s.triggers.some((t) => t.toLowerCase().includes(q)) ||
      s.aliases.some((a) => a.toLowerCase().includes(q)) ||
      s.appRequirements.some((a) => a.toLowerCase().includes(q))
  );
}

/**
 * Lightweight 1-column use-count bump scoped strictly by owner_id + id.
 */
export function incrementSkillUseCountSync(id: string, ownerId?: string): void {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || isSkillsMigrationBlocked()) return;
  const cleanId = String(id || '').trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(cleanId)) return;
  const now = Date.now();
  if (sqliteDb) {
    sqliteDb
      .prepare('UPDATE skills SET use_count = use_count + 1, updated_at_ms = ? WHERE owner_id = ? AND id = ?')
      .run(now, cleanOwner, cleanId);
  } else {
    const store = readFallbackStore();
    const skill = store.owners[cleanOwner]?.skills[cleanId];
    if (skill) {
      skill.useCount += 1;
      skill.updatedAtMs = now;
      writeFallbackStore(store);
    }
  }
  const cached = ownerSkillsCache.get(cleanOwner)?.byId.get(cleanId);
  if (cached) {
    cached.useCount += 1;
    cached.updatedAtMs = now;
  }
}

export function upsertSkillSync(
  skill: CompiledSkillRecord,
  syncJsonFile: boolean = true,
  ownerId?: string
): CompiledSkillRecord {
  assertMigrationUnblocked();
  const effectiveOwner = requireOwnerKey(ownerId ?? skill.ownerId);
  if (!SKILL_SLUG_RE.test(skill.id)) {
    throw new Error('Invalid skill identifier.');
  }
  const ownedSkill: CompiledSkillRecord = { ...skill, ownerId: effectiveOwner };
  if (sqliteDb) {
    sqliteDb
      .prepare(
        `INSERT INTO skills (
          owner_id, id, name, description, triggers_json, aliases_json, app_requirements_json,
          variables_json, strategy, steps_json, dependencies_json, expected_results_json,
          verification_conditions_json, timeout_ms, retry_policy_json, permissions_json,
          version, source, compiled_cache_key, coordinate_dependent, reference_screen_json,
          use_count, run_count, success_count, failure_count, avg_duration_ms,
          last_run_at_ms, last_success_at_ms, created_at_ms, updated_at_ms
        ) VALUES (
          ?, ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?, ?, ?, ?,
          ?, ?
        )
        ON CONFLICT(owner_id, id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          triggers_json = excluded.triggers_json,
          aliases_json = excluded.aliases_json,
          app_requirements_json = excluded.app_requirements_json,
          variables_json = excluded.variables_json,
          strategy = excluded.strategy,
          steps_json = excluded.steps_json,
          dependencies_json = excluded.dependencies_json,
          expected_results_json = excluded.expected_results_json,
          verification_conditions_json = excluded.verification_conditions_json,
          timeout_ms = excluded.timeout_ms,
          retry_policy_json = excluded.retry_policy_json,
          permissions_json = excluded.permissions_json,
          version = excluded.version,
          source = excluded.source,
          compiled_cache_key = excluded.compiled_cache_key,
          coordinate_dependent = excluded.coordinate_dependent,
          reference_screen_json = excluded.reference_screen_json,
          use_count = excluded.use_count,
          run_count = excluded.run_count,
          success_count = excluded.success_count,
          failure_count = excluded.failure_count,
          avg_duration_ms = excluded.avg_duration_ms,
          last_run_at_ms = excluded.last_run_at_ms,
          last_success_at_ms = excluded.last_success_at_ms,
          updated_at_ms = excluded.updated_at_ms`
      )
      .run(
        effectiveOwner,
        ownedSkill.id,
        ownedSkill.name,
        ownedSkill.description ?? null,
        JSON.stringify(ownedSkill.triggers),
        JSON.stringify(ownedSkill.aliases),
        JSON.stringify(ownedSkill.appRequirements),
        JSON.stringify(ownedSkill.variables),
        ownedSkill.strategy,
        JSON.stringify(ownedSkill.steps),
        JSON.stringify(ownedSkill.dependencies),
        JSON.stringify(ownedSkill.expectedResults),
        JSON.stringify(ownedSkill.verificationConditions),
        ownedSkill.timeoutMs,
        JSON.stringify(ownedSkill.retryPolicy),
        JSON.stringify(ownedSkill.permissions),
        ownedSkill.version,
        ownedSkill.source,
        ownedSkill.compiledCacheKey,
        ownedSkill.coordinateDependent ? 1 : 0,
        ownedSkill.referenceScreen ? JSON.stringify(ownedSkill.referenceScreen) : null,
        ownedSkill.useCount,
        ownedSkill.runCount,
        ownedSkill.successCount,
        ownedSkill.failureCount,
        ownedSkill.avgDurationMs,
        ownedSkill.lastRunAtMs ?? null,
        ownedSkill.lastSuccessAtMs ?? null,
        ownedSkill.createdAtMs,
        ownedSkill.updatedAtMs
      );
  } else {
    const store = readFallbackStore();
    const bucket = getOrCreateFallbackBucket(store, effectiveOwner);
    bucket.skills[ownedSkill.id] = ownedSkill;
    writeFallbackStore(store);
  }

  // Keep owner-partitioned skills/<ownerHash>/<id>.json mirror for portability without collisions
  if (syncJsonFile) {
    try {
      const jsonPath = safeSkillFilePath(ownedSkill.id, effectiveOwner);
      if (jsonPath) {
        fs.mkdirSync(path.dirname(jsonPath), { recursive: true, mode: 0o700 });
        const tmp = `${jsonPath}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(ownedSkill, null, 2), { encoding: 'utf-8', mode: 0o600 });
        fs.renameSync(tmp, jsonPath);
      }
    } catch {
      // Non-fatal mirror write
    }
  }
  invalidateSkillsCache(effectiveOwner);
  return ownedSkill;
}

export function deleteSkillSync(id: string, ownerId?: string): boolean {
  assertMigrationUnblocked();
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner) return false;
  const cleanId = String(id || '').trim().toLowerCase();
  if (!SKILL_SLUG_RE.test(cleanId)) return false;

  if (sqliteDb) {
    sqliteDb.prepare('DELETE FROM skills WHERE owner_id = ? AND id = ?').run(cleanOwner, cleanId);
  } else {
    const store = readFallbackStore();
    if (store.owners[cleanOwner]) {
      delete store.owners[cleanOwner].skills[cleanId];
      writeFallbackStore(store);
    }
  }
  invalidateSkillsCache(cleanOwner);

  const jsonPath = safeSkillFilePath(cleanId, cleanOwner);
  if (jsonPath && fs.existsSync(jsonPath)) {
    try {
      fs.unlinkSync(jsonPath);
    } catch {
      // Ignore cleanup failure
    }
  }
  return true;
}

export function purgeHandsDataForOwner(ownerId: string): {
  status: 'purged' | 'skipped_migration_blocked' | 'skipped_invalid_owner';
  deletedSkills: number;
  deletedHistory: number;
  removedMirrorDir: boolean;
} {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || !cleanOwner.startsWith('fb:')) {
    return { status: 'skipped_invalid_owner', deletedSkills: 0, deletedHistory: 0, removedMirrorDir: false };
  }
  if (isSkillsMigrationBlocked()) {
    // NEVER touch unscoped legacy rows while JARVIS_LEGACY_OWNER_ID is unset.
    invalidateSkillsCache(cleanOwner);
    ownerFastPathTelemetry.delete(cleanOwner);
    ownerHistoryInsertsSincePrune.delete(cleanOwner);
    return { status: 'skipped_migration_blocked', deletedSkills: 0, deletedHistory: 0, removedMirrorDir: false };
  }

  let deletedSkills = 0;
  let deletedHistory = 0;
  if (sqliteDb) {
    sqliteDb.exec('BEGIN IMMEDIATE');
    try {
      const sRes = sqliteDb.prepare('DELETE FROM skills WHERE owner_id = ?').run(cleanOwner);
      const hRes = sqliteDb.prepare('DELETE FROM execution_history WHERE owner_id = ?').run(cleanOwner);
      sqliteDb.exec('COMMIT');
      deletedSkills = Number((sRes as { changes?: number })?.changes || 0);
      deletedHistory = Number((hRes as { changes?: number })?.changes || 0);
    } catch (err) {
      try {
        sqliteDb.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  } else {
    const store = readFallbackStore();
    const bucket = store.owners[cleanOwner];
    if (bucket) {
      deletedSkills = Object.keys(bucket.skills || {}).length;
      deletedHistory = Array.isArray(bucket.history) ? bucket.history.length : 0;
      delete store.owners[cleanOwner];
      writeFallbackStore(store);
    }
  }

  let removedMirrorDir = false;
  const ownerHash = crypto.createHash('sha256').update(cleanOwner).digest('hex').slice(0, 24);
  const ownerDir = path.resolve(SKILLS_DIR, ownerHash);
  if (ownerDir.startsWith(SKILLS_DIR + path.sep) && fs.existsSync(ownerDir)) {
    fs.rmSync(ownerDir, { recursive: true, force: true });
    removedMirrorDir = true;
  }

  invalidateSkillsCache(cleanOwner);
  ownerFastPathTelemetry.delete(cleanOwner);
  ownerHistoryInsertsSincePrune.delete(cleanOwner);
  return { status: 'purged', deletedSkills, deletedHistory, removedMirrorDir };
}

export function recordExecutionHistorySync(
  entry: Omit<ExecutionHistoryRecord, 'id' | 'createdAtMs'>,
  ownerId?: string
): ExecutionHistoryRecord {
  assertMigrationUnblocked();
  const effectiveOwner = requireOwnerKey(ownerId ?? entry.ownerId);
  const safeGoal = sanitizeHistoryText(entry.goal, 300) || '';
  const safeError = sanitizeHistoryText(entry.errorMessage, 260);
  const safeVars = sanitizeHistoryVariables(entry.variables);
  const toNum = (v: unknown): number => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : 0;
  };
  const record: ExecutionHistoryRecord = {
    ...entry,
    ownerId: effectiveOwner,
    goal: safeGoal,
    aiCalls: toNum(entry.aiCalls),
    intentMs: toNum(entry.intentMs),
    skillLookupMs: toNum(entry.skillLookupMs),
    aiPlanMs: toNum(entry.aiPlanMs),
    compileMs: toNum(entry.compileMs),
    dispatchMs: toNum(entry.dispatchMs),
    totalMs: toNum(entry.totalMs),
    recoveryAttempts: toNum(entry.recoveryAttempts),
    stepsCompleted: toNum(entry.stepsCompleted),
    stepsTotal: toNum(entry.stepsTotal),
    errorMessage: safeError,
    variables: safeVars,
    id: `run-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
    createdAtMs: Date.now(),
  };

  if (sqliteDb) {
    let parentSkillUpdated = false;
    sqliteDb.exec('BEGIN IMMEDIATE');
    try {
      sqliteDb
        .prepare(
          `INSERT INTO execution_history (
            id, owner_id, skill_id, skill_name, goal, plan_source, status, ai_calls,
            intent_ms, skill_lookup_ms, ai_plan_ms, compile_ms, dispatch_ms, total_ms,
            recovery_attempts, steps_completed, steps_total, variables_json, error_message, created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          record.id,
          effectiveOwner,
          record.skillId ?? null,
          record.skillName ?? null,
          record.goal,
          record.planSource,
          record.status,
          record.aiCalls,
          record.intentMs,
          record.skillLookupMs,
          record.aiPlanMs,
          record.compileMs,
          record.dispatchMs,
          record.totalMs,
          record.recoveryAttempts,
          record.stepsCompleted,
          record.stepsTotal,
          record.variables ? JSON.stringify(record.variables) : null,
          record.errorMessage ?? null,
          record.createdAtMs
        );

      // Update parent skill stats strictly for the same owner_id inside the same transaction
      if (record.skillId) {
        const rawSkill = sqliteDb
          .prepare('SELECT run_count, success_count, failure_count, avg_duration_ms, last_success_at_ms FROM skills WHERE owner_id = ? AND id = ?')
          .get(effectiveOwner, record.skillId.toLowerCase());
        if (rawSkill) {
          const prevRuns = Number(rawSkill.run_count) || 0;
          const prevAvg = Number(rawSkill.avg_duration_ms) || 0;
          const nextRuns = prevRuns + 1;
          const nextAvg =
            prevRuns === 0
              ? record.totalMs
              : Math.round((prevAvg * prevRuns + record.totalMs) / nextRuns);
          const nextSuccess = (Number(rawSkill.success_count) || 0) + (record.status === 'completed' ? 1 : 0);
          const nextFail = (Number(rawSkill.failure_count) || 0) + (record.status === 'failed' ? 1 : 0);
          const nextLastSuccess =
            record.status === 'completed' ? record.createdAtMs : rawSkill.last_success_at_ms ?? null;
          sqliteDb
            .prepare(
              `UPDATE skills SET
                run_count = ?, success_count = ?, failure_count = ?, avg_duration_ms = ?,
                last_run_at_ms = ?, last_success_at_ms = ?, updated_at_ms = ?
               WHERE owner_id = ? AND id = ?`
            )
            .run(
              nextRuns,
              nextSuccess,
              nextFail,
              nextAvg,
              record.createdAtMs,
              nextLastSuccess,
              record.createdAtMs,
              effectiveOwner,
              record.skillId.toLowerCase()
            );
          parentSkillUpdated = true;
        }
      }

      // Per-owner history cap (500 entries per owner — one user can never evict another user's history)
      const nextCount = (ownerHistoryInsertsSincePrune.get(effectiveOwner) ?? 0) + 1;
      if (nextCount >= 25) {
        ownerHistoryInsertsSincePrune.set(effectiveOwner, 0);
        sqliteDb
          .prepare(
            `DELETE FROM execution_history
             WHERE owner_id = ?
               AND id NOT IN (
                 SELECT id FROM execution_history
                 WHERE owner_id = ?
                 ORDER BY created_at_ms DESC
                 LIMIT 500
               )`
          )
          .run(effectiveOwner, effectiveOwner);
      } else {
        ownerHistoryInsertsSincePrune.set(effectiveOwner, nextCount);
      }

      sqliteDb.exec('COMMIT');
    } catch (err) {
      try {
        sqliteDb.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
    if (parentSkillUpdated) {
      invalidateSkillsCache(effectiveOwner);
    }
  } else {
    const store = readFallbackStore();
    const bucket = getOrCreateFallbackBucket(store, effectiveOwner);
    bucket.history.unshift(record);
    bucket.history = bucket.history.slice(0, 500);
    if (record.skillId) {
      const skill = bucket.skills[record.skillId.toLowerCase()];
      if (skill) {
        const nextRuns = skill.runCount + 1;
        skill.avgDurationMs =
          skill.runCount === 0
            ? record.totalMs
            : Math.round((skill.avgDurationMs * skill.runCount + record.totalMs) / nextRuns);
        skill.runCount = nextRuns;
        if (record.status === 'completed') {
          skill.successCount += 1;
          skill.lastSuccessAtMs = record.createdAtMs;
        } else if (record.status === 'failed') {
          skill.failureCount += 1;
        }
        skill.lastRunAtMs = record.createdAtMs;
        skill.updatedAtMs = record.createdAtMs;
        invalidateSkillsCache(effectiveOwner);
      }
    }
    writeFallbackStore(store);
  }

  return record;
}

export function listExecutionHistorySync(
  skillId?: string,
  limit: number = 40,
  ownerId?: string
): ExecutionHistoryRecord[] {
  const cleanOwner = normalizeOwnerKey(ownerId);
  if (!cleanOwner || isSkillsMigrationBlocked()) return [];
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 40)));
  if (sqliteDb) {
    if (skillId && SKILL_SLUG_RE.test(skillId.trim().toLowerCase())) {
      const rows = sqliteDb
        .prepare(
          'SELECT * FROM execution_history WHERE owner_id = ? AND skill_id = ? ORDER BY created_at_ms DESC LIMIT ?'
        )
        .all(cleanOwner, skillId.trim().toLowerCase(), safeLimit);
      return rows.map(rowToHistory);
    }
    const rows = sqliteDb
      .prepare('SELECT * FROM execution_history WHERE owner_id = ? ORDER BY created_at_ms DESC LIMIT ?')
      .all(cleanOwner, safeLimit);
    return rows.map(rowToHistory);
  }
  const store = readFallbackStore();
  const list = store.owners[cleanOwner]?.history ?? [];
  const filtered = skillId ? list.filter((h) => h.skillId === skillId.trim().toLowerCase()) : list;
  return filtered.slice(0, safeLimit);
}

// ---------------------------------------------------------------------------
// Layer A — Intent Router (Exact -> Template Variables -> Similarity -> AI)
// ---------------------------------------------------------------------------

function normalizeIntent(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^\w\s./:{}-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.!?]+$/, '')
    .trim();
}

function tokenizeIntent(raw: string): Set<string> {
  const stopWords = new Set([
    'please',
    'the',
    'a',
    'an',
    'my',
    'me',
    'to',
    'on',
    'for',
    'can',
    'you',
    'jarvis',
    'run',
    'start',
    'do',
  ]);
  return new Set(
    normalizeIntent(raw)
      .split(' ')
      .filter((t) => t.length > 0 && !stopWords.has(t))
  );
}

function charBigrams(str: string): Set<string> {
  const s = normalizeIntent(str).replace(/\s+/g, ' ');
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function compileTemplateTrigger(trigger: string): CompiledTemplateMatcher | null {
  if (!trigger.includes('{')) return null;
  const varNames: string[] = [];
  const escaped = trigger
    .replace(VAR_PLACEHOLDER_RE, '{{$1}}')
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\{\\\{([a-zA-Z_][a-zA-Z0-9_]{0,31})\\\}\\\}/g, (_m, name: string) => {
      varNames.push(name);
      return '(.+?)';
    })
    .replace(/\\\{([a-zA-Z_][a-zA-Z0-9_]{0,31})\\\}/g, (_m, name: string) => {
      varNames.push(name);
      return '(.+?)';
    });

  if (varNames.length === 0) return null;
  try {
    return {
      raw: trigger,
      varNames,
      regex: new RegExp(`^${escaped}$`, 'i'),
    };
  } catch {
    return null;
  }
}

function matchCompiledTemplate(
  goalTrimmed: string,
  matcher: CompiledTemplateMatcher
): Record<string, string> | null {
  const match = goalTrimmed.match(matcher.regex);
  if (!match) return null;
  const out: Record<string, string> = {};
  matcher.varNames.forEach((name, idx) => {
    const val = (match[idx + 1] || '').trim().replace(/[.!?]+$/, '').trim();
    if (val) out[name] = val;
  });
  return Object.keys(out).length === matcher.varNames.length ? out : null;
}

function computeSimilarityFromSets(
  ta: Set<string>,
  ba: Set<string>,
  tb: Set<string>,
  bb: Set<string>
): number {
  let jaccard = 0;
  if (ta.size > 0 && tb.size > 0) {
    let overlap = 0;
    for (const tok of ta) if (tb.has(tok)) overlap += 1;
    jaccard = overlap / (ta.size + tb.size - overlap);
  }
  let dice = 0;
  if (ba.size > 0 && bb.size > 0) {
    let overlap = 0;
    for (const g of ba) if (bb.has(g)) overlap += 1;
    dice = (2 * overlap) / (ba.size + bb.size);
  }
  return jaccard * 0.65 + dice * 0.35;
}

export const SKILL_MATCH_THRESHOLDS = {
  exactName: 1.0,
  exactTrigger: 0.99,
  exactAlias: 0.98,
  template: 0.96,
  canonicalExact: 0.91,
  canonicalTemplate: 0.89,
  highConfidence: 0.78,
  ambiguousMargin: 0.06,
  contextBonus: 0.02,
} as const;

const CANONICAL_INTENT_REPLACEMENTS: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:please|kindly|could you|can you|would you|hey jarvis|jarvis)\b/g, ' '],
  [/\b(?:my|the|a|an)\b/g, ' '],
  [/\b(?:open up|bring up|fire up|launch|start|boot)\b/g, 'open'],
  [/\b(?:navigate to|go to|head to|browse to|visit|pull up)\b/g, 'open'],
  [/\b(?:look up|search for|find)\b/g, 'search'],
  [/\b(?:create a new|create new|make new|make|build|new)\b/g, 'create'],
  [/\b(?:directory|dir)\b/g, 'folder'],
  [/\b(?:web browser|internet browser|google chrome|microsoft edge|chrome|edge|firefox|brave|browser)\b/g, 'browser'],
  [/\b(?:doc|text document|document)\b/g, 'document'],
];

function canonicalizeIntentPhrase(raw: string): string {
  let s = normalizeIntent(raw);
  if (!s) return '';
  for (const [re, rep] of CANONICAL_INTENT_REPLACEMENTS) {
    s = s.replace(re, rep);
  }
  return s.replace(/\s+/g, ' ').trim();
}

export interface FastPathMatchDecision {
  atMs: number;
  routeType: IntentRouteType;
  confidence: number;
  skillId?: string;
  skillName?: string;
  matchTier?: IntentRouteResult['matchTier'];
  intentMs: number;
  skillLookupMs: number;
  paramExtractMs: number;
  reason: string;
}

const MAX_MATCH_DECISION_LOG = 100;

interface FastPathTelemetryStore {
  matchAttempts: number;
  fastPathMatches: number;
  ambiguousMatches: number;
  failedMatches: number;
  fallbackCount: number;
  fastPathSuccesses: number;
  fastPathFailures: number;
  fastPathCancelled: number;
  aiCallsSaved: number;
  totalMatcherMs: number;
  totalLookupMs: number;
  totalParamExtractMs: number;
  totalParamValidationMs: number;
  totalBatchBuildMs: number;
  totalDispatchMs: number;
  totalCancelMs: number;
  dispatchCount: number;
  cancelCount: number;
  lastMatchConfidence: number;
  recentDecisions: FastPathMatchDecision[];
  lastAccessMs: number;
}

function emptyFastPathTelemetry(): FastPathTelemetryStore {
  return {
    matchAttempts: 0,
    fastPathMatches: 0,
    ambiguousMatches: 0,
    failedMatches: 0,
    fallbackCount: 0,
    fastPathSuccesses: 0,
    fastPathFailures: 0,
    fastPathCancelled: 0,
    aiCallsSaved: 0,
    totalMatcherMs: 0,
    totalLookupMs: 0,
    totalParamExtractMs: 0,
    totalParamValidationMs: 0,
    totalBatchBuildMs: 0,
    totalDispatchMs: 0,
    totalCancelMs: 0,
    dispatchCount: 0,
    cancelCount: 0,
    lastMatchConfidence: 0,
    recentDecisions: [],
    lastAccessMs: Date.now(),
  };
}

const ownerFastPathTelemetry = new Map<string, FastPathTelemetryStore>();
const TELEMETRY_DEFAULT_BUCKET = '__unscoped__';

function getFastPathStore(ownerId?: string): FastPathTelemetryStore {
  const key = normalizeOwnerKey(ownerId) || TELEMETRY_DEFAULT_BUCKET;
  let store = ownerFastPathTelemetry.get(key);
  if (!store) {
    if (ownerFastPathTelemetry.size >= MAX_CACHED_OWNERS) {
      let oldestKey: string | null = null;
      let oldestTs = Infinity;
      for (const [k, v] of ownerFastPathTelemetry) {
        if (v.lastAccessMs < oldestTs) {
          oldestTs = v.lastAccessMs;
          oldestKey = k;
        }
      }
      if (oldestKey) ownerFastPathTelemetry.delete(oldestKey);
    }
    store = emptyFastPathTelemetry();
    ownerFastPathTelemetry.set(key, store);
  }
  store.lastAccessMs = Date.now();
  return store;
}

function recordMatchDecision(decision: FastPathMatchDecision, ownerId?: string): void {
  const t = getFastPathStore(ownerId);
  t.matchAttempts += 1;
  t.totalMatcherMs += decision.intentMs;
  t.totalLookupMs += decision.skillLookupMs;
  t.totalParamExtractMs += decision.paramExtractMs;
  t.lastMatchConfidence = decision.confidence;
  if (decision.routeType === 'learned_skill' || decision.routeType === 'skill_with_variables') {
    t.fastPathMatches += 1;
  } else if (decision.routeType === 'ambiguous_or_sensitive' && decision.skillId === undefined) {
    t.ambiguousMatches += 1;
  } else if (decision.routeType === 'new_task') {
    t.failedMatches += 1;
    t.fallbackCount += 1;
  }
  const safeDecision: FastPathMatchDecision = {
    ...decision,
    reason: sanitizeHistoryText(decision.reason, 220) || '',
  };
  t.recentDecisions.unshift(safeDecision);
  if (t.recentDecisions.length > MAX_MATCH_DECISION_LOG) {
    t.recentDecisions.length = MAX_MATCH_DECISION_LOG;
  }
}

export function recordFastPathDispatchMetrics(
  input: {
    status: 'completed' | 'failed' | 'cancelled' | 'paused';
    paramValidationMs?: number;
    batchBuildMs?: number;
    dispatchMs?: number;
    cancelMs?: number;
    aiCallsSaved?: number;
  },
  ownerId?: string
): void {
  const t = getFastPathStore(ownerId);
  if (typeof input.paramValidationMs === 'number' && Number.isFinite(input.paramValidationMs)) {
    t.totalParamValidationMs += Math.max(0, input.paramValidationMs);
  }
  if (typeof input.batchBuildMs === 'number' && Number.isFinite(input.batchBuildMs)) {
    t.totalBatchBuildMs += Math.max(0, input.batchBuildMs);
  }
  if (typeof input.dispatchMs === 'number' && Number.isFinite(input.dispatchMs)) {
    t.totalDispatchMs += Math.max(0, input.dispatchMs);
    t.dispatchCount += 1;
  }
  if (typeof input.cancelMs === 'number' && Number.isFinite(input.cancelMs)) {
    t.totalCancelMs += Math.max(0, input.cancelMs);
    t.cancelCount += 1;
  }
  if (typeof input.aiCallsSaved === 'number' && input.aiCallsSaved > 0) {
    t.aiCallsSaved += Math.floor(input.aiCallsSaved);
  }
  if (input.status === 'completed') t.fastPathSuccesses += 1;
  else if (input.status === 'failed') t.fastPathFailures += 1;
  else if (input.status === 'cancelled') t.fastPathCancelled += 1;
}

export function getSkillFastPathMetrics(ownerId?: string) {
  const t = ownerId
    ? ownerFastPathTelemetry.get(normalizeOwnerKey(ownerId)) ?? emptyFastPathTelemetry()
    : getFastPathStore(undefined);
  const attempts = t.matchAttempts;
  const dispatches = t.dispatchCount;
  const outcomes = t.fastPathSuccesses + t.fastPathFailures;
  return {
    matchAttempts: attempts,
    fastPathMatches: t.fastPathMatches,
    ambiguousMatches: t.ambiguousMatches,
    failedMatches: t.failedMatches,
    fallbackCount: t.fallbackCount,
    fallbackRate: attempts > 0 ? Number((t.fallbackCount / attempts).toFixed(4)) : 0,
    fastPathSuccesses: t.fastPathSuccesses,
    fastPathFailures: t.fastPathFailures,
    fastPathCancelled: t.fastPathCancelled,
    fastPathSuccessRate: outcomes > 0 ? Number((t.fastPathSuccesses / outcomes).toFixed(4)) : 0,
    aiCallsSaved: t.aiCallsSaved,
    avgMatcherLatencyMs: attempts > 0 ? Number((t.totalMatcherMs / attempts).toFixed(3)) : 0,
    avgSkillLookupMs: attempts > 0 ? Number((t.totalLookupMs / attempts).toFixed(3)) : 0,
    avgParamExtractMs: attempts > 0 ? Number((t.totalParamExtractMs / attempts).toFixed(3)) : 0,
    avgParamValidationMs: dispatches > 0 ? Number((t.totalParamValidationMs / dispatches).toFixed(3)) : 0,
    avgBatchBuildMs: dispatches > 0 ? Number((t.totalBatchBuildMs / dispatches).toFixed(3)) : 0,
    avgDispatchLatencyMs: dispatches > 0 ? Number((t.totalDispatchMs / dispatches).toFixed(3)) : 0,
    avgCancelLatencyMs: t.cancelCount > 0 ? Number((t.totalCancelMs / t.cancelCount).toFixed(3)) : 0,
    lastMatchConfidence: t.lastMatchConfidence,
    thresholds: { ...SKILL_MATCH_THRESHOLDS },
    recentDecisions: t.recentDecisions.slice(0, 20),
  };
}

export function resetSkillFastPathMetrics(ownerId?: string): void {
  if (ownerId) {
    ownerFastPathTelemetry.delete(normalizeOwnerKey(ownerId));
    return;
  }
  ownerFastPathTelemetry.clear();
}

export function routeIntent(
  goal: string,
  suppliedVariables?: Record<string, string>,
  context?: RouteIntentContext
): IntentRouteResult {
  const t0 = performance.now();
  const ownerId = normalizeOwnerKey(context?.ownerId);
  const goalTrimmed = goal.trim();
  const normGoal = normalizeIntent(goal);
  const canonGoal = canonicalizeIntentPhrase(goal);
  const lookupStart = performance.now();
  const indexed = ownerId ? getIndexedSkills(ownerId) : [];
  const skills = indexed.map((e) => e.skill);
  const goalTokens = tokenizeIntent(goal);
  const goalBigrams = charBigrams(goal);
  const activeAppNorm = String(context?.activeApp || '').trim().toLowerCase();
  const activeWinNorm = String(context?.activeWindowTitle || '').trim().toLowerCase();
  let paramExtractMs = 0;

  interface SkillMatchScore {
    skill: CompiledSkillRecord;
    score: number;
    tier: NonNullable<IntentRouteResult['matchTier']>;
    vars: Record<string, string>;
    reason: string;
  }

  const perSkillBest: SkillMatchScore[] = [];

  for (const entry of indexed) {
    const { skill } = entry;
    let bestForSkill: SkillMatchScore | null = null;
    let bestForSkillScore = 0;

    // Priority 1: Exact skill name
    if (entry.normName && normGoal === entry.normName) {
      bestForSkill = {
        skill,
        score: SKILL_MATCH_THRESHOLDS.exactName,
        tier: 'exact_name',
        vars: { ...(suppliedVariables || {}) },
        reason: `Exact skill name match: "${skill.name}"`,
      };
      bestForSkillScore = SKILL_MATCH_THRESHOLDS.exactName;
    }

    // Priority 2: Exact trigger phrase
    if (bestForSkillScore < SKILL_MATCH_THRESHOLDS.exactTrigger) {
      for (const normTrig of entry.normTriggers) {
        if (normGoal === normTrig) {
          bestForSkill = {
            skill,
            score: SKILL_MATCH_THRESHOLDS.exactTrigger,
            tier: 'exact_trigger',
            vars: { ...(suppliedVariables || {}) },
            reason: `Exact trigger phrase match for "${skill.name}"`,
          };
          bestForSkillScore = SKILL_MATCH_THRESHOLDS.exactTrigger;
          break;
        }
      }
    }

    // Priority 3: Exact alias
    if (bestForSkillScore < SKILL_MATCH_THRESHOLDS.exactAlias) {
      for (const normAlias of entry.normAliases) {
        if (normGoal === normAlias) {
          bestForSkill = {
            skill,
            score: SKILL_MATCH_THRESHOLDS.exactAlias,
            tier: 'exact_alias',
            vars: { ...(suppliedVariables || {}) },
            reason: `Exact alias match for "${skill.name}"`,
          };
          bestForSkillScore = SKILL_MATCH_THRESHOLDS.exactAlias;
          break;
        }
      }
    }

    // Priority 4: Precompiled parameterized trigger / alias matching
    if (bestForSkillScore < SKILL_MATCH_THRESHOLDS.template) {
      for (const matcher of entry.templates) {
        const px0 = performance.now();
        const extracted = matchCompiledTemplate(goalTrimmed, matcher);
        paramExtractMs += performance.now() - px0;
        if (extracted) {
          const merged = { ...extracted, ...(suppliedVariables || {}) };
          bestForSkill = {
            skill,
            score: SKILL_MATCH_THRESHOLDS.template,
            tier: 'template',
            vars: merged,
            reason: `Matched template "${matcher.raw}" with variables`,
          };
          bestForSkillScore = SKILL_MATCH_THRESHOLDS.template;
          break;
        }
      }
    }

    // Priority 5: Lightweight canonical synonym phrase matching (0 network / 0 AI)
    if (canonGoal && bestForSkillScore < SKILL_MATCH_THRESHOLDS.canonicalExact) {
      const canonExactHit =
        entry.canonicalTriggers.some((ct) => ct === canonGoal) ||
        entry.canonicalAliases.some((ca) => ca === canonGoal);
      if (canonExactHit) {
        bestForSkill = {
          skill,
          score: SKILL_MATCH_THRESHOLDS.canonicalExact,
          tier: 'canonical_alias',
          vars: { ...(suppliedVariables || {}) },
          reason: `Canonical intent phrasing match for "${skill.name}"`,
        };
        bestForSkillScore = SKILL_MATCH_THRESHOLDS.canonicalExact;
      }
    }

    // Priority 6: Canonicalized parameterized template matching
    if (canonGoal && bestForSkillScore < SKILL_MATCH_THRESHOLDS.canonicalTemplate) {
      for (const matcher of entry.canonicalTemplates) {
        const px0 = performance.now();
        const extracted = matchCompiledTemplate(canonGoal, matcher);
        paramExtractMs += performance.now() - px0;
        if (extracted) {
          const merged = { ...extracted, ...(suppliedVariables || {}) };
          bestForSkill = {
            skill,
            score: SKILL_MATCH_THRESHOLDS.canonicalTemplate,
            tier: 'canonical_alias',
            vars: merged,
            reason: `Matched canonical template "${matcher.raw}" with variables`,
          };
          bestForSkillScore = SKILL_MATCH_THRESHOLDS.canonicalTemplate;
          break;
        }
      }
    }

    // Priority 7: High-confidence local fuzzy matching (name, triggers, aliases, description)
    if (bestForSkillScore < SKILL_MATCH_THRESHOLDS.highConfidence) {
      for (const cand of entry.fuzzyCandidates) {
        let sharedTokens = 0;
        for (const tok of goalTokens) {
          if (cand.tokens.has(tok)) sharedTokens += 1;
        }
        if (sharedTokens === 0 && goalTokens.size > 0 && cand.tokens.size > 0) continue;
        let sim = computeSimilarityFromSets(goalTokens, goalBigrams, cand.tokens, cand.bigrams);
        if (cand.isDescription) {
          // Slightly discount prose description matches so only strong matches clear the threshold.
          sim *= 0.94;
        }
        if (sim >= SKILL_MATCH_THRESHOLDS.highConfidence && sim > bestForSkillScore) {
          bestForSkill = {
            skill,
            score: sim,
            tier: 'fuzzy',
            vars: { ...(suppliedVariables || {}) },
            reason: `High-confidence local match (${Math.round(sim * 100)}%) for "${skill.name}"`,
          };
          bestForSkillScore = sim;
        }
      }
    }

    if (bestForSkill) {
      // Context bonus only applies to already-valid high-confidence matches (never promotes unrelated intents).
      if (
        (activeAppNorm && entry.appReqSet.has(activeAppNorm)) ||
        (activeWinNorm && Array.from(entry.appReqSet).some((req) => activeWinNorm.includes(req)))
      ) {
        bestForSkill.score = Math.min(1.0, bestForSkill.score + SKILL_MATCH_THRESHOLDS.contextBonus);
      }
      perSkillBest.push(bestForSkill);
    }
  }

  perSkillBest.sort((a, b) => b.score - a.score);
  const skillLookupMs = Number((performance.now() - lookupStart).toFixed(2));
  const extractMsRounded = Number(paramExtractMs.toFixed(2));

  if (perSkillBest.length > 0) {
    const top = perSkillBest[0];
    const tied = perSkillBest.filter(
      (m) =>
        m.skill.id !== top.skill.id &&
        m.score >= top.score - SKILL_MATCH_THRESHOLDS.ambiguousMargin &&
        !(top.tier === 'exact_name' && m.tier !== 'exact_name') &&
        !(top.tier === 'exact_trigger' && m.tier !== 'exact_trigger')
    );

    if (tied.length > 0) {
      const candidates: AmbiguousSkillCandidate[] = [top, ...tied].slice(0, 4).map((m) => ({
        id: m.skill.id,
        name: m.skill.name,
        triggers: m.skill.triggers,
        confidence: Number(m.score.toFixed(3)),
        source: m.skill.source,
      }));
      const intentMs = Number((performance.now() - t0).toFixed(2));
      const reason = `Multiple saved skills match "${goal.slice(0, 60)}" (${candidates.map((c) => c.name).join(', ')}). Please pick which one to run.`;
      recordMatchDecision(
        {
          atMs: Date.now(),
          routeType: 'ambiguous_or_sensitive',
          confidence: Number(top.score.toFixed(3)),
          matchTier: top.tier,
          intentMs,
          skillLookupMs,
          paramExtractMs: extractMsRounded,
          reason,
        },
        ownerId
      );
      return {
        routeType: 'ambiguous_or_sensitive',
        confidence: Number(top.score.toFixed(3)),
        candidates,
        extractedVariables: suppliedVariables || {},
        intentMs,
        skillLookupMs,
        paramExtractMs: extractMsRounded,
        matchTier: top.tier,
        reason,
      };
    }

    const hasExtractedVars = Object.keys(top.vars).length > 0;
    const routeType: IntentRouteType = hasExtractedVars ? 'skill_with_variables' : 'learned_skill';
    const intentMs = Number((performance.now() - t0).toFixed(2));
    const confidence = Number(top.score.toFixed(3));
    recordMatchDecision(
      {
        atMs: Date.now(),
        routeType,
        confidence,
        skillId: top.skill.id,
        skillName: top.skill.name,
        matchTier: top.tier,
        intentMs,
        skillLookupMs,
        paramExtractMs: extractMsRounded,
        reason: top.reason,
      },
      ownerId
    );
    return {
      routeType,
      confidence,
      skill: top.skill,
      extractedVariables: top.vars,
      intentMs,
      skillLookupMs,
      paramExtractMs: extractMsRounded,
      matchTier: top.tier,
      reason: top.reason,
    };
  }

  // Detect modification requests referencing an existing skill name
  const modifyVerb = /\b(update|edit|change|modify|add to|remove from|also|instead)\b/i.test(goal);
  if (modifyVerb && skills.length > 0) {
    const partial = skills.find((s) => normGoal.includes(normalizeIntent(s.name)));
    if (partial) {
      const intentMs = Number((performance.now() - t0).toFixed(2));
      const reason = `Looks like a modification to "${partial.name}"`;
      recordMatchDecision(
        {
          atMs: Date.now(),
          routeType: 'workflow_modification',
          confidence: 0.65,
          skillId: partial.id,
          skillName: partial.name,
          intentMs,
          skillLookupMs,
          paramExtractMs: extractMsRounded,
          reason,
        },
        ownerId
      );
      return {
        routeType: 'workflow_modification',
        confidence: 0.65,
        skill: partial,
        extractedVariables: suppliedVariables || {},
        intentMs,
        skillLookupMs,
        paramExtractMs: extractMsRounded,
        reason,
      };
    }
  }

  // Detect consequential / sensitive requests
  const sensitiveHit = HYBRID_SENSITIVE_RULES.find((r) => r.re.test(goal));
  if (sensitiveHit) {
    const intentMs = Number((performance.now() - t0).toFixed(2));
    const reason = `Sensitive task requires approval: ${sensitiveHit.reason}`;
    recordMatchDecision(
      {
        atMs: Date.now(),
        routeType: 'ambiguous_or_sensitive',
        confidence: 0.5,
        intentMs,
        skillLookupMs,
        paramExtractMs: extractMsRounded,
        reason,
      },
      ownerId
    );
    return {
      routeType: 'ambiguous_or_sensitive',
      confidence: 0.5,
      extractedVariables: suppliedVariables || {},
      intentMs,
      skillLookupMs,
      paramExtractMs: extractMsRounded,
      reason,
    };
  }

  const intentMs = Number((performance.now() - t0).toFixed(2));
  const reason = 'No matching local skill found — ready for single-shot AI planner.';
  recordMatchDecision(
    {
      atMs: Date.now(),
      routeType: 'new_task',
      confidence: 0,
      intentMs,
      skillLookupMs,
      paramExtractMs: extractMsRounded,
      reason,
    },
    ownerId
  );
  return {
    routeType: 'new_task',
    confidence: 0,
    extractedVariables: suppliedVariables || {},
    intentMs,
    skillLookupMs,
    paramExtractMs: extractMsRounded,
    reason,
  };
}

// ---------------------------------------------------------------------------
// Stage 3 — Strict Parameter Validation, Skill-to-Batch Builder & Supervision
// ---------------------------------------------------------------------------

const SHELL_INJECTION_RE = /(?:&&|\|\||;\s*(?:rm|del|rmdir|curl|wget|powershell|cmd|bash|sh|python)\b|`[^`]+`|\$\([^)]+\))/i;
const SAFE_FILENAME_RE = /^[a-zA-Z0-9._ -]{1,120}$/;
const SAFE_APP_NAME_RE = /^[a-zA-Z0-9._ -]{1,60}$/;
const CONTROL_CHAR_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;

export interface ParameterValidationResult {
  ok: boolean;
  validVars: Record<string, string>;
  missingRequired: string[];
  invalidParams: Array<{ name: string; reason: string }>;
  validationMs: number;
  error?: string;
}

export function validateSkillParameters(
  defs: SkillVariableDef[],
  suppliedVars: Record<string, unknown> = {}
): ParameterValidationResult {
  const t0 = performance.now();
  const validVars: Record<string, string> = {};
  const missingRequired: string[] = [];
  const invalidParams: Array<{ name: string; reason: string }> = [];
  const defMap = new Map<string, SkillVariableDef>();
  for (const d of defs) defMap.set(d.name, d);

  for (const def of defs) {
    const rawSupplied = Object.prototype.hasOwnProperty.call(suppliedVars, def.name)
      ? suppliedVars[def.name]
      : undefined;

    if (rawSupplied === undefined || rawSupplied === null || rawSupplied === '') {
      if (typeof def.defaultValue === 'string' && def.defaultValue.length > 0) {
        validVars[def.name] = def.defaultValue;
        continue;
      }
      if (def.required !== false) {
        missingRequired.push(def.name);
      }
      continue;
    }

    if (typeof rawSupplied !== 'string') {
      invalidParams.push({ name: def.name, reason: `Expected string value for "${def.name}".` });
      continue;
    }

    const rawVal = rawSupplied;
    const trimmed = rawVal.trim();
    if (!trimmed && def.required !== false) {
      missingRequired.push(def.name);
      continue;
    }

    const maxLen = Math.max(1, Math.min(12000, def.maxLength || (def.type === 'text' ? 12000 : def.type === 'url' ? 1024 : 260)));
    if (rawVal.length > maxLen) {
      invalidParams.push({ name: def.name, reason: `Value for "${def.name}" exceeds maximum length (${maxLen}).` });
      continue;
    }

    if (CONTROL_CHAR_RE.test(rawVal)) {
      invalidParams.push({ name: def.name, reason: `Control characters are not allowed in "${def.name}".` });
      continue;
    }

    if (CREDENTIAL_VAR_NAME_RE.test(def.name) || SECRET_VALUE_RE.test(rawVal)) {
      invalidParams.push({
        name: def.name,
        reason: `Parameter "${def.name}" looks like a credential or secret and cannot be passed into a skill template.`,
      });
      continue;
    }

    const varType = def.type || 'text';
    if (varType !== 'text' && SHELL_INJECTION_RE.test(rawVal)) {
      invalidParams.push({ name: def.name, reason: `Unsafe command sequence rejected in "${def.name}".` });
      continue;
    }

    if (Array.isArray(def.allowedValues) && def.allowedValues.length > 0 && !def.allowedValues.includes(trimmed)) {
      invalidParams.push({
        name: def.name,
        reason: `Value for "${def.name}" must be one of: ${def.allowedValues.join(', ')}.`,
      });
      continue;
    }

    if (def.pattern) {
      try {
        const re = new RegExp(def.pattern);
        if (!re.test(trimmed)) {
          invalidParams.push({ name: def.name, reason: `Value for "${def.name}" does not match required format.` });
          continue;
        }
      } catch {
        invalidParams.push({ name: def.name, reason: `Invalid validation pattern configured for "${def.name}".` });
        continue;
      }
    }

    if (varType === 'url') {
      const safe = sanitizeHybridUrl(trimmed);
      if (!safe) {
        invalidParams.push({ name: def.name, reason: `Invalid or disallowed URL for "${def.name}".` });
        continue;
      }
      validVars[def.name] = safe;
    } else if (varType === 'path') {
      const safe = sanitizeHybridPath(trimmed);
      if (!safe || SHELL_INJECTION_RE.test(trimmed)) {
        invalidParams.push({ name: def.name, reason: `Invalid or unsafe path for "${def.name}".` });
        continue;
      }
      validVars[def.name] = safe;
    } else if (varType === 'filename') {
      if (!SAFE_FILENAME_RE.test(trimmed) || trimmed.includes('..') || trimmed === '.' || trimmed === '..') {
        invalidParams.push({ name: def.name, reason: `Invalid filename for "${def.name}".` });
        continue;
      }
      validVars[def.name] = trimmed;
    } else if (varType === 'app') {
      if (!SAFE_APP_NAME_RE.test(trimmed) || /\.(exe|msi|bat|cmd|ps1|sh)$/i.test(trimmed)) {
        invalidParams.push({ name: def.name, reason: `Unsafe or invalid app name for "${def.name}".` });
        continue;
      }
      validVars[def.name] = trimmed;
    } else if (varType === 'query') {
      validVars[def.name] = trimmed;
    } else {
      // Preserve exact supplied text where workflow requires it (no trimming/mangling).
      validVars[def.name] = rawVal;
    }
  }

  // Reject unexpected credential-like extra parameters as well
  for (const [key, val] of Object.entries(suppliedVars || {})) {
    if (defMap.has(key)) continue;
    if (CREDENTIAL_VAR_NAME_RE.test(key) || (typeof val === 'string' && SECRET_VALUE_RE.test(val))) {
      invalidParams.push({ name: key, reason: `Unexpected credential-like value rejected in "${key}".` });
    }
  }

  const validationMs = Number((performance.now() - t0).toFixed(2));
  const ok = missingRequired.length === 0 && invalidParams.length === 0;
  let error: string | undefined;
  if (!ok) {
    const parts: string[] = [];
    if (missingRequired.length > 0) parts.push(`Missing required parameter(s): ${missingRequired.join(', ')}`);
    if (invalidParams.length > 0) parts.push(invalidParams.map((p) => p.reason).join(' '));
    error = parts.join('. ');
  }
  return { ok, validVars, missingRequired, invalidParams, validationMs, error };
}

export interface CompoundBatchBuildResult {
  ok: boolean;
  steps: Array<Record<string, unknown>>;
  validVars: Record<string, string>;
  missingRequired: string[];
  invalidParams: Array<{ name: string; reason: string }>;
  permissions: string[];
  requiresConfirmation: boolean;
  validationMs: number;
  batchBuildMs: number;
  error?: string;
  code?:
    | 'CANCELLED'
    | 'MISSING_PARAMETERS'
    | 'INVALID_PARAMETERS'
    | 'PROVIDER_INCOMPATIBLE'
    | 'INVALID_STEP'
    | 'INVALID_PRECONDITION';
}

export function buildSkillCompoundBatch(
  skill: CompiledSkillRecord,
  suppliedVars: Record<string, unknown> = {},
  caps: EngineCapabilities = { system: true, browser: true, uia: true, vision: true },
  opts?: { maxSteps?: number; cancelled?: boolean; doneStepIds?: Set<string> }
): CompoundBatchBuildResult {
  const buildStart = performance.now();
  if (opts?.cancelled) {
    return {
      ok: false,
      steps: [],
      validVars: {},
      missingRequired: [],
      invalidParams: [],
      permissions: skill.permissions,
      requiresConfirmation: false,
      validationMs: 0,
      batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
      code: 'CANCELLED',
      error: 'Task was cancelled before batch construction.',
    };
  }

  const effectiveVars = validateSkillParameters(skill.variables, suppliedVars);
  if (!effectiveVars.ok) {
    return {
      ok: false,
      steps: [],
      validVars: {},
      missingRequired: effectiveVars.missingRequired,
      invalidParams: effectiveVars.invalidParams,
      permissions: skill.permissions,
      requiresConfirmation: false,
      validationMs: effectiveVars.validationMs,
      batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
      code: effectiveVars.missingRequired.length > 0 ? 'MISSING_PARAMETERS' : 'INVALID_PARAMETERS',
      error: effectiveVars.error,
    };
  }

  // Validate provider compatibility + raw step schema BEFORE substitution (never execute partial batches)
  const rawSteps = Array.isArray(skill.steps) ? skill.steps : [];
  if (rawSteps.length === 0) {
    return {
      ok: false,
      steps: [],
      validVars: effectiveVars.validVars,
      missingRequired: [],
      invalidParams: [],
      permissions: skill.permissions,
      requiresConfirmation: false,
      validationMs: effectiveVars.validationMs,
      batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
      code: 'INVALID_STEP',
      error: `Skill "${skill.name}" contains no executable steps.`,
    };
  }

  for (let i = 0; i < rawSteps.length; i++) {
    const s = rawSteps[i];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      return {
        ok: false,
        steps: [],
        validVars: effectiveVars.validVars,
        missingRequired: [],
        invalidParams: [],
        permissions: skill.permissions,
        requiresConfirmation: false,
        validationMs: effectiveVars.validationMs,
        batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
        code: 'INVALID_STEP',
        error: `Skill step #${i + 1} is malformed.`,
      };
    }
    const mode = String(s.mode || '').trim().toLowerCase();
    const action = String(s.action || '').trim().toLowerCase();
    if (
      (mode === 'system' && !HYBRID_ALLOWED_SYSTEM_ACTIONS.has(action)) ||
      (mode === 'browser' && !HYBRID_ALLOWED_BROWSER_ACTIONS.has(action)) ||
      (mode === 'uia' && !HYBRID_ALLOWED_UIA_ACTIONS.has(action)) ||
      (mode === 'vision' && !HYBRID_ALLOWED_VISION_ACTIONS.has(action)) ||
      !['system', 'browser', 'uia', 'vision'].includes(mode)
    ) {
      return {
        ok: false,
        steps: [],
        validVars: effectiveVars.validVars,
        missingRequired: [],
        invalidParams: [],
        permissions: skill.permissions,
        requiresConfirmation: false,
        validationMs: effectiveVars.validationMs,
        batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
        code: 'INVALID_STEP',
        error: `Skill step #${i + 1} has unsupported mode/action (${mode}/${action}).`,
      };
    }
    if ((mode === 'uia' && !caps.uia) || (mode === 'browser' && !caps.browser) || (mode === 'system' && !caps.system) || (mode === 'vision' && !caps.vision)) {
      return {
        ok: false,
        steps: [],
        validVars: effectiveVars.validVars,
        missingRequired: [],
        invalidParams: [],
        permissions: skill.permissions,
        requiresConfirmation: false,
        validationMs: effectiveVars.validationMs,
        batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
        code: 'PROVIDER_INCOMPATIBLE',
        error: `Skill "${skill.name}" requires "${mode}" mode which is unavailable on the active execution provider.`,
      };
    }
    if (s.preconditions !== undefined && (!s.preconditions || typeof s.preconditions !== 'object' || Array.isArray(s.preconditions))) {
      return {
        ok: false,
        steps: [],
        validVars: effectiveVars.validVars,
        missingRequired: [],
        invalidParams: [],
        permissions: skill.permissions,
        requiresConfirmation: false,
        validationMs: effectiveVars.validationMs,
        batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
        code: 'INVALID_PRECONDITION',
        error: `Skill step #${i + 1} has an invalid preconditions definition.`,
      };
    }
  }

  const bound =
    Object.keys(effectiveVars.validVars).length > 0 || skill.variables.length > 0
      ? bindSkillVariables(rawSteps, effectiveVars.validVars, skill.variables)
      : rawSteps.map((s) => ({ ...s }));

  if (bound.length !== rawSteps.length) {
    return {
      ok: false,
      steps: [],
      validVars: effectiveVars.validVars,
      missingRequired: [],
      invalidParams: [],
      permissions: skill.permissions,
      requiresConfirmation: false,
      validationMs: effectiveVars.validationMs,
      batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
      code: 'INVALID_PARAMETERS',
      error: 'One or more steps could not be safely bound with the supplied parameters.',
    };
  }

  const sanitized = sanitizeHybridSteps(bound, caps, { idPrefix: `sk-${skill.id}`, redactSecrets: true });
  if (sanitized.length !== bound.length) {
    return {
      ok: false,
      steps: [],
      validVars: effectiveVars.validVars,
      missingRequired: [],
      invalidParams: [],
      permissions: skill.permissions,
      requiresConfirmation: false,
      validationMs: effectiveVars.validationMs,
      batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
      code: 'INVALID_STEP',
      error: 'One or more bound steps failed Stage 2 batch validation.',
    };
  }

  const maxSteps = Math.max(1, Math.min(MAX_ALLOWED_HYBRID_STEPS, opts?.maxSteps || MAX_ALLOWED_HYBRID_STEPS));
  const compressed = compressHybridSteps(sanitized, maxSteps, {
    preserveRecordedSteps: skill.source === 'recorded',
  });
  const remaining = opts?.doneStepIds
    ? compressed.filter((s) => !opts.doneStepIds!.has(String(s.id)))
    : compressed;
  const requiresConfirmation = remaining.some((s) => s.requiresConfirmation === true);

  return {
    ok: true,
    steps: remaining,
    validVars: effectiveVars.validVars,
    missingRequired: [],
    invalidParams: [],
    permissions: skill.permissions,
    requiresConfirmation,
    validationMs: effectiveVars.validationMs,
    batchBuildMs: Number((performance.now() - buildStart).toFixed(2)),
  };
}

export interface SuggestedSkillParameter {
  name: string;
  stepIndex: number;
  field: 'url' | 'query' | 'path' | 'text' | 'app';
  currentValue: string;
  type: NonNullable<SkillVariableDef['type']>;
}

/** Identify likely variable inputs vs fixed actions during skill review without exposing secrets. */
export function suggestSkillParametersFromSteps(
  steps: Array<Record<string, unknown>>
): SuggestedSkillParameter[] {
  const suggestions: SuggestedSkillParameter[] = [];
  const usedNames = new Set<string>();
  const nextName = (base: string): string => {
    if (!usedNames.has(base)) {
      usedNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedNames.has(`${base}_${idx}`)) idx += 1;
    const out = `${base}_${idx}`;
    usedNames.add(out);
    return out;
  };

  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || typeof s !== 'object' || s.redacted === true) continue;
    for (const field of ['url', 'query', 'path', 'text', 'app'] as const) {
      const val = s[field];
      if (typeof val !== 'string' || !val.trim() || val.includes('{{')) continue;
      if (SECRET_VALUE_RE.test(val)) continue;
      if (field === 'text' && val.trim().length < 2) continue;
      const base = field === 'url' ? 'url' : field === 'query' ? 'query' : field === 'path' ? 'path' : field === 'app' ? 'app' : 'text';
      suggestions.push({
        name: nextName(base),
        stepIndex: i + 1,
        field,
        currentValue: val.trim().slice(0, 120),
        type: field,
      });
    }
  }
  return suggestions;
}

export interface SkillBatchDispatchResult {
  ok: boolean;
  halted?: boolean;
  paused?: boolean;
  requiresConfirmation?: boolean;
  sensitiveWindow?: boolean;
  completed?: number;
  failed?: number;
  error?: string;
  cancelConfirmed?: boolean;
}

export interface ExecuteLearnedSkillFastPathInput {
  goal: string;
  ownerId: string;
  supervisor: TaskSupervisor;
  capabilities: EngineCapabilities;
  suppliedVariables?: Record<string, unknown>;
  context?: RouteIntentContext;
  explicitSkillId?: string;
  source?: 'chat' | 'voice' | 'api' | 'ui' | 'system';
  maxSteps?: number;
  onAiPlannerFallback?: () => Promise<{ ok: boolean; summary?: string }>;
  onCancelExecutor?: (task: JarvisTaskRecord, reason: string) => Promise<{ confirmed: boolean; pending?: boolean; message: string }>;
  executeBatch: (
    steps: Array<Record<string, unknown>>,
    ctx: {
      taskId: string;
      abortSignal?: AbortSignal;
      reportProgress: (stage: string, progressPct: number) => void;
    }
  ) => Promise<SkillBatchDispatchResult>;
}

export interface ExecuteLearnedSkillFastPathOutput {
  ok: boolean;
  handledByFastPath: boolean;
  needsClarification?: boolean;
  ambiguousSkills?: AmbiguousSkillCandidate[];
  fallbackToAi?: boolean;
  aiCalls: number;
  route: IntentRouteResult;
  task?: JarvisTaskRecord;
  batch?: CompoundBatchBuildResult;
  error?: string;
  code?: string;
  telemetry: {
    intentMs: number;
    skillLookupMs: number;
    paramExtractMs: number;
    paramValidationMs: number;
    batchBuildMs: number;
    dispatchMs: number;
    totalMs: number;
  };
}

/**
 * End-to-end Stage 3 Learned Skill Fast Path orchestrated through the existing
 * Phase 1C TaskSupervisor and Stage 2 compound batch contract.
 * Executes with ZERO AI planning calls on a validated local match.
 */
export async function executeLearnedSkillFastPath(
  input: ExecuteLearnedSkillFastPathInput
): Promise<ExecuteLearnedSkillFastPathOutput> {
  const started = performance.now();
  const explicitSkill =
    input.explicitSkillId && input.explicitSkillId.trim()
      ? getSkillByIdSync(input.explicitSkillId.trim(), input.ownerId)
      : null;

  const route: IntentRouteResult = explicitSkill
    ? {
        routeType:
          input.suppliedVariables && Object.keys(input.suppliedVariables).length > 0
            ? 'skill_with_variables'
            : 'learned_skill',
        confidence: 1,
        skill: explicitSkill,
        extractedVariables: Object.fromEntries(
          Object.entries(input.suppliedVariables || {}).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string'
          )
        ),
        intentMs: 0,
        skillLookupMs: 0,
        paramExtractMs: 0,
        matchTier: 'exact_name',
        reason: `Explicitly selected skill "${explicitSkill.name}"`,
      }
    : routeIntent(
        input.goal,
        Object.fromEntries(
          Object.entries(input.suppliedVariables || {}).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string'
          )
        ),
        { ...input.context, ownerId: input.ownerId }
      );

  const baseTelemetry = {
    intentMs: route.intentMs,
    skillLookupMs: route.skillLookupMs,
    paramExtractMs: route.paramExtractMs ?? 0,
    paramValidationMs: 0,
    batchBuildMs: 0,
    dispatchMs: 0,
  };

  if (route.routeType === 'ambiguous_or_sensitive' && (route.candidates?.length || 0) >= 2) {
    return {
      ok: false,
      handledByFastPath: false,
      needsClarification: true,
      ambiguousSkills: route.candidates,
      aiCalls: 0,
      route,
      error: route.reason,
      code: 'AMBIGUOUS_MATCH',
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  }

  if (!route.skill || (route.routeType !== 'learned_skill' && route.routeType !== 'skill_with_variables')) {
    if (input.onAiPlannerFallback) {
      await input.onAiPlannerFallback();
    }
    return {
      ok: false,
      handledByFastPath: false,
      fallbackToAi: true,
      aiCalls: 0,
      route,
      error: route.reason,
      code: 'NO_HIGH_CONFIDENCE_MATCH',
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  }

  const mergedVars: Record<string, unknown> = {
    ...route.extractedVariables,
    ...(input.suppliedVariables || {}),
  };

  const batch = buildSkillCompoundBatch(route.skill, mergedVars, input.capabilities, {
    maxSteps: input.maxSteps,
  });
  baseTelemetry.paramValidationMs = batch.validationMs;
  baseTelemetry.batchBuildMs = batch.batchBuildMs;

  if (!batch.ok) {
    recordFastPathDispatchMetrics(
      {
        status: 'failed',
        paramValidationMs: batch.validationMs,
        batchBuildMs: batch.batchBuildMs,
      },
      input.ownerId
    );
    return {
      ok: false,
      handledByFastPath: true,
      aiCalls: 0,
      route,
      batch,
      error: batch.error,
      code: batch.code,
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  }

  // Register task in existing Phase 1C TaskSupervisor
  const task = input.supervisor.startTask({
    ownerId: input.ownerId,
    name: route.skill.name,
    module: 'desktop-hands',
    capabilityId: 'desktop.skill.run',
    state: batch.requiresConfirmation ? 'waiting_for_approval' : 'running',
    stage: batch.requiresConfirmation ? 'Waiting for Phase 1A safety approval' : 'Dispatching learned skill batch',
    progressPct: 10,
    cancellable: true,
    idempotent: false,
    requiresExternalAck: true,
    source: input.source || 'api',
    approvalPrompt: batch.requiresConfirmation
      ? `Skill "${route.skill.name}" contains sensitive actions requiring confirmation.`
      : undefined,
    metadata: {
      skillId: route.skill.id,
      planSource: 'skill',
      matchConfidence: route.confidence,
      aiCalls: 0,
      stepCount: batch.steps.length,
    },
    onCancel: input.onCancelExecutor,
  });

  if (batch.requiresConfirmation) {
    recordFastPathDispatchMetrics(
      {
        status: 'paused',
        paramValidationMs: batch.validationMs,
        batchBuildMs: batch.batchBuildMs,
        aiCallsSaved: 1,
      },
      input.ownerId
    );
    return {
      ok: false,
      handledByFastPath: true,
      aiCalls: 0,
      route,
      task,
      batch,
      code: 'REQUIRES_APPROVAL',
      error: 'Sensitive skill step requires explicit user approval before execution.',
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  }

  const abortSignal = input.supervisor.getAbortSignal(task.id);
  if (abortSignal?.aborted) {
    const confirmed = input.supervisor.confirmTaskCancelled(task.id, input.ownerId, 'Cancelled before execution.');
    recordFastPathDispatchMetrics(
      { status: 'cancelled', paramValidationMs: batch.validationMs, batchBuildMs: batch.batchBuildMs },
      input.ownerId
    );
    return {
      ok: false,
      handledByFastPath: true,
      aiCalls: 0,
      route,
      task: confirmed || task,
      batch,
      code: 'CANCELLED',
      error: 'Cancelled before execution.',
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  }

  const dispatchStart = performance.now();
  try {
    const execRes = await input.executeBatch(batch.steps, {
      taskId: task.id,
      abortSignal,
      reportProgress: (stage, progressPct) => {
        input.supervisor.updateTaskProgress(task.id, { state: 'running', stage, progressPct }, input.ownerId);
      },
    });
    const dispatchMs = Number((performance.now() - dispatchStart).toFixed(2));
    baseTelemetry.dispatchMs = dispatchMs;

    if (execRes.halted || abortSignal?.aborted) {
      const updated = execRes.cancelConfirmed
        ? input.supervisor.confirmTaskCancelled(task.id, input.ownerId, execRes.error || 'Cancelled by user.')
        : input.supervisor.getTask(task.id, input.ownerId);
      recordFastPathDispatchMetrics(
        {
          status: 'cancelled',
          paramValidationMs: batch.validationMs,
          batchBuildMs: batch.batchBuildMs,
          dispatchMs,
          aiCallsSaved: 1,
        },
        input.ownerId
      );
      recordExecutionHistorySync(
        {
          skillId: route.skill.id,
          skillName: route.skill.name,
          goal: input.goal.slice(0, 300),
          planSource: 'skill',
          status: 'stopped',
          aiCalls: 0,
          intentMs: route.intentMs,
          skillLookupMs: route.skillLookupMs,
          aiPlanMs: 0,
          compileMs: batch.batchBuildMs,
          dispatchMs,
          totalMs: Number((performance.now() - started).toFixed(2)),
          recoveryAttempts: 0,
          stepsCompleted: execRes.completed || 0,
          stepsTotal: batch.steps.length,
          errorMessage: execRes.error,
        },
        input.ownerId
      );
      return {
        ok: false,
        handledByFastPath: true,
        aiCalls: 0,
        route,
        task: updated || task,
        batch,
        code: 'CANCELLED',
        error: execRes.error || 'Batch cancelled.',
        telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
      };
    }

    if (execRes.requiresConfirmation || execRes.paused || execRes.sensitiveWindow) {
      const updated = input.supervisor.updateTaskProgress(
        task.id,
        {
          state: 'waiting_for_approval',
          stage: execRes.sensitiveWindow
            ? 'Paused: sensitive window detected'
            : 'Paused: approval required',
        },
        input.ownerId
      );
      recordFastPathDispatchMetrics(
        {
          status: 'paused',
          paramValidationMs: batch.validationMs,
          batchBuildMs: batch.batchBuildMs,
          dispatchMs,
        },
        input.ownerId
      );
      return {
        ok: false,
        handledByFastPath: true,
        aiCalls: 0,
        route,
        task: updated || task,
        batch,
        code: execRes.sensitiveWindow ? 'SENSITIVE_WINDOW' : 'REQUIRES_APPROVAL',
        error: execRes.error || 'Paused for safety confirmation.',
        telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
      };
    }

    if (!execRes.ok) {
      const failedTask = input.supervisor.failTask(task.id, input.ownerId, execRes.error || 'Skill execution failed.');
      recordFastPathDispatchMetrics(
        {
          status: 'failed',
          paramValidationMs: batch.validationMs,
          batchBuildMs: batch.batchBuildMs,
          dispatchMs,
        },
        input.ownerId
      );
      recordExecutionHistorySync(
        {
          skillId: route.skill.id,
          skillName: route.skill.name,
          goal: input.goal.slice(0, 300),
          planSource: 'skill',
          status: 'failed',
          aiCalls: 0,
          intentMs: route.intentMs,
          skillLookupMs: route.skillLookupMs,
          aiPlanMs: 0,
          compileMs: batch.batchBuildMs,
          dispatchMs,
          totalMs: Number((performance.now() - started).toFixed(2)),
          recoveryAttempts: 0,
          stepsCompleted: execRes.completed || 0,
          stepsTotal: batch.steps.length,
          errorMessage: execRes.error,
        },
        input.ownerId
      );
      return {
        ok: false,
        handledByFastPath: true,
        aiCalls: 0,
        route,
        task: failedTask || task,
        batch,
        code: 'EXECUTION_FAILED',
        error: execRes.error || 'Skill execution failed.',
        telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
      };
    }

    if (input.supervisor.getAbortSignal(task.id)?.aborted) {
      const cancelled = input.supervisor.getTask(task.id, input.ownerId);
      recordFastPathDispatchMetrics(
        {
          status: 'cancelled',
          paramValidationMs: batch.validationMs,
          batchBuildMs: batch.batchBuildMs,
          dispatchMs,
        },
        input.ownerId
      );
      return {
        ok: false,
        handledByFastPath: true,
        aiCalls: 0,
        route,
        task: cancelled || task,
        batch,
        code: 'CANCELLED',
        error: 'Task was cancelled before completion could be recorded.',
        telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
      };
    }

    const doneTask = input.supervisor.completeTask(
      task.id,
      input.ownerId,
      `Completed learned skill "${route.skill.name}" (0 AI calls).`
    );
    incrementSkillUseCountSync(route.skill.id, input.ownerId);
    recordFastPathDispatchMetrics(
      {
        status: 'completed',
        paramValidationMs: batch.validationMs,
        batchBuildMs: batch.batchBuildMs,
        dispatchMs,
        aiCallsSaved: 1,
      },
      input.ownerId
    );
    recordExecutionHistorySync(
      {
        skillId: route.skill.id,
        skillName: route.skill.name,
        goal: input.goal.slice(0, 300),
        planSource: 'skill',
        status: 'completed',
        aiCalls: 0,
        intentMs: route.intentMs,
        skillLookupMs: route.skillLookupMs,
        aiPlanMs: 0,
        compileMs: batch.batchBuildMs,
        dispatchMs,
        totalMs: Number((performance.now() - started).toFixed(2)),
        recoveryAttempts: 0,
        stepsCompleted: execRes.completed ?? batch.steps.length,
        stepsTotal: batch.steps.length,
      },
      input.ownerId
    );
    return {
      ok: true,
      handledByFastPath: true,
      aiCalls: 0,
      route,
      task: doneTask || task,
      batch,
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  } catch (err) {
    const dispatchMs = Number((performance.now() - dispatchStart).toFixed(2));
    baseTelemetry.dispatchMs = dispatchMs;
    const msg = err instanceof Error ? err.message : 'Unexpected skill execution error.';
    const failedTask = input.supervisor.failTask(task.id, input.ownerId, msg);
    recordFastPathDispatchMetrics(
      {
        status: 'failed',
        paramValidationMs: batch.validationMs,
        batchBuildMs: batch.batchBuildMs,
        dispatchMs,
      },
      input.ownerId
    );
    return {
      ok: false,
      handledByFastPath: true,
      aiCalls: 0,
      route,
      task: failedTask || task,
      batch,
      code: 'EXECUTION_FAILED',
      error: msg,
      telemetry: { ...baseTelemetry, totalMs: Number((performance.now() - started).toFixed(2)) },
    };
  }
}
