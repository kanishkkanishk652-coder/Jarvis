/**
 * Stage 10.6: Jarvis Self-Extension Engine & Central Extension Registry
 *
 * Manages extension design, manifests, strict lifecycle transitions, isolated `node:vm`
 * sandbox execution (with timeout & zero fs/process/network/credential access),
 * cross-platform capability validation, version history/rollback, and owner-isolated
 * enable/disable/remove that preserves user data.
 *
 * Isolation note: `node:vm` enforces logical context separation (no `require`, `process`,
 * `fs`, `fetch`, or credential objects exposed) plus execution timeout. It is NOT a
 * full OS-level container/process boundary for adversarial native exploits; untrusted
 * extensions always require explicit owner approval prior to activation.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { performance } from 'node:perf_hooks';
import { createAdminPlan } from './server-backend-admin.ts';
import { classifyIntelligentRequest } from './server-ai-router.ts';

export const SELF_EXTENSION_API_VERSION = '1.0';
export const EXTENSION_ISOLATION_MODE = 'node_vm_restricted_context';

export type ExtensionCategory =
  | 'automation_skill'
  | 'backend_tool'
  | 'provider_integration'
  | 'external_integration'
  | 'ui_component'
  | 'workflow_template'
  | 'perception_adapter'
  | 'data_processor';

export type ExtensionPlatform = 'web' | 'windows' | 'android';

export type ExtensionLifecycleState =
  | 'PROPOSED'
  | 'DEVELOPING'
  | 'TESTING'
  | 'REVIEW_REQUIRED'
  | 'APPROVED'
  | 'INSTALLED'
  | 'ACTIVE'
  | 'TEST_FAILED'
  | 'DISABLED'
  | 'REVOKED'
  | 'ROLLBACK_REQUIRED';

export interface ExtensionVersionSnapshot {
  version: string;
  code: string;
  requiredPermissions: string[];
  supportedPlatforms: ExtensionPlatform[];
  savedAtMs: number;
}

export interface ExtensionDevCost {
  estimatedInputTokens: number;
  estimatedOutputTokens: number;
  aiCallsCount: number;
  classification: string;
}

export interface ExtensionManifest {
  id: string;
  name: string;
  description: string;
  category: ExtensionCategory;
  version: string;
  apiVersion: string;
  ownerId: string;
  requiredPermissions: string[];
  dependencies: string[];
  supportedPlatforms: ExtensionPlatform[];
  lifecycleState: ExtensionLifecycleState;
  healthStatus: 'healthy' | 'degraded' | 'failing' | 'untested';
  testPassed: boolean;
  lastError?: string | null;
  code?: string;
  previousVersions: ExtensionVersionSnapshot[];
  planId?: string;
  devCost?: ExtensionDevCost;
  userDataPreservedOnRemove: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface ExtensionExecutionResult {
  ok: boolean;
  extensionId: string;
  version: string;
  output?: unknown;
  error?: string;
  timedOut: boolean;
  elapsedMs: number;
  isolationMode: string;
  isolationCaveat: string;
}

const FORBIDDEN_PERMISSIONS = new Set<string>([
  'ADMIN_SECURITY_BYPASS',
  'ROOT_EXECUTION',
  'RAW_SECRET_ACCESS',
  'DISABLE_AUTH',
  'MODIFY_FIRESTORE_RULES',
  'UNRESTRICTED_SHELL',
  'UNRESTRICTED_FS',
]);

const ANDROID_ONLY_PERMISSIONS = new Set<string>([
  'ANDROID_ACCESSIBILITY',
  'ANDROID_MEDIA_PROJECTION',
  'ANDROID_NOTIFICATIONS',
  'ANDROID_FOREGROUND_SERVICE',
]);

const WINDOWS_ONLY_PERMISSIONS = new Set<string>([
  'WINDOWS_UIA',
  'WINDOWS_WIN32',
  'WINDOWS_DPAPI',
  'WINDOWS_CDP',
]);

const VALID_TRANSITIONS: Record<ExtensionLifecycleState, ExtensionLifecycleState[]> = {
  PROPOSED: ['DEVELOPING', 'TESTING', 'REVOKED'],
  DEVELOPING: ['TESTING', 'PROPOSED', 'REVOKED'],
  TESTING: ['REVIEW_REQUIRED', 'TEST_FAILED', 'DEVELOPING', 'REVOKED'],
  TEST_FAILED: ['DEVELOPING', 'TESTING', 'REVOKED'],
  REVIEW_REQUIRED: ['APPROVED', 'DEVELOPING', 'REVOKED'],
  APPROVED: ['INSTALLED', 'ACTIVE', 'DISABLED', 'REVOKED'],
  INSTALLED: ['ACTIVE', 'DISABLED', 'ROLLBACK_REQUIRED', 'REVOKED'],
  ACTIVE: ['DISABLED', 'ROLLBACK_REQUIRED', 'TESTING', 'REVOKED'],
  DISABLED: ['ACTIVE', 'TESTING', 'REVOKED'],
  ROLLBACK_REQUIRED: ['DEVELOPING', 'ACTIVE', 'DISABLED', 'REVOKED'],
  REVOKED: [],
};

const EXTENSIONS_DIR = path.resolve(process.cwd(), 'data', 'extensions');
const EXTENSIONS_REGISTRY_FILE = path.resolve(process.cwd(), 'data', 'extensions_registry.json');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;

export function ensureExtensionStore(): void {
  try {
    fs.mkdirSync(EXTENSIONS_DIR, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(EXTENSIONS_REGISTRY_FILE)) {
      fs.writeFileSync(EXTENSIONS_REGISTRY_FILE, JSON.stringify({ extensions: [] }, null, 2), {
        encoding: 'utf-8',
        mode: 0o600,
      });
    }
  } catch {}
}

export function loadExtensionRegistry(): { extensions: ExtensionManifest[] } {
  ensureExtensionStore();
  try {
    const raw = fs.readFileSync(EXTENSIONS_REGISTRY_FILE, 'utf-8');
    const parsed = JSON.parse(raw);
    return { extensions: Array.isArray(parsed?.extensions) ? parsed.extensions : [] };
  } catch {
    return { extensions: [] };
  }
}

export function saveExtensionRegistry(data: { extensions: ExtensionManifest[] }): void {
  ensureExtensionStore();
  const tmp = `${EXTENSIONS_REGISTRY_FILE}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, EXTENSIONS_REGISTRY_FILE);
}

export function validateExtensionManifest(input: {
  id: string;
  name: string;
  description: string;
  category: ExtensionCategory;
  version: string;
  apiVersion?: string;
  ownerId: string;
  requiredPermissions: string[];
  dependencies: string[];
  supportedPlatforms: ExtensionPlatform[];
}): { ok: true; cleanId: string; apiVersion: string } | { ok: false; error: string } {
  const cleanId = String(input.id || '').trim().toLowerCase();
  if (!/^[a-z0-9_-]{3,64}$/.test(cleanId)) {
    return { ok: false, error: 'Invalid extension identifier format (use 3-64 lowercase alphanumeric, underscore, or hyphen).' };
  }
  if (!input.ownerId || !input.ownerId.trim()) {
    return { ok: false, error: 'Authenticated ownerId is required.' };
  }
  if (!String(input.name || '').trim()) {
    return { ok: false, error: 'Extension name is required.' };
  }
  if (!SEMVER_RE.test(String(input.version || ''))) {
    return { ok: false, error: `Invalid semver version "${input.version}". Expected format X.Y.Z.` };
  }
  const apiVersion = String(input.apiVersion || SELF_EXTENSION_API_VERSION).trim();
  if (apiVersion !== SELF_EXTENSION_API_VERSION) {
    return { ok: false, error: `Incompatible API version "${apiVersion}". Supported version is ${SELF_EXTENSION_API_VERSION}.` };
  }
  if (!Array.isArray(input.supportedPlatforms) || input.supportedPlatforms.length === 0) {
    return { ok: false, error: 'At least one supported platform (web, windows, android) must be declared.' };
  }
  const perms = Array.isArray(input.requiredPermissions) ? input.requiredPermissions : [];
  for (const p of perms) {
    if (FORBIDDEN_PERMISSIONS.has(p)) {
      return { ok: false, error: `Forbidden permission "${p}" rejected: extensions cannot bypass security or access raw secrets.` };
    }
    if (ANDROID_ONLY_PERMISSIONS.has(p) && input.supportedPlatforms.some((pl) => pl === 'web' || pl === 'windows')) {
      return { ok: false, error: `Cross-platform mismatch: Android-only permission "${p}" cannot be requested on web or windows.` };
    }
    if (WINDOWS_ONLY_PERMISSIONS.has(p) && input.supportedPlatforms.includes('android')) {
      return { ok: false, error: `Cross-platform mismatch: Windows-only permission "${p}" cannot be advertised as Android-compatible.` };
    }
  }
  if (input.dependencies.some((d) => !/^[a-z0-9_@/-]{1,80}$/i.test(d))) {
    return { ok: false, error: 'Invalid dependency declaration format.' };
  }
  return { ok: true, cleanId, apiVersion };
}

export function listExtensionsForOwner(
  ownerId: string,
  opts?: { platform?: ExtensionPlatform; category?: ExtensionCategory }
): ExtensionManifest[] {
  if (!ownerId || !ownerId.trim()) throw new Error('Authenticated ownerId is required.');
  const registry = loadExtensionRegistry();
  return registry.extensions.filter((e) => {
    if (e.ownerId !== ownerId) return false;
    if (opts?.platform && !e.supportedPlatforms.includes(opts.platform)) return false;
    if (opts?.category && e.category !== opts.category) return false;
    return true;
  });
}

export function proposeExtension(
  manifest: Omit<
    ExtensionManifest,
    | 'apiVersion'
    | 'lifecycleState'
    | 'healthStatus'
    | 'testPassed'
    | 'previousVersions'
    | 'userDataPreservedOnRemove'
    | 'createdAtMs'
    | 'updatedAtMs'
  > & { apiVersion?: string }
): ExtensionManifest {
  const check = validateExtensionManifest(manifest);
  if (!check.ok) {
    throw new Error(check.error);
  }

  const registry = loadExtensionRegistry();
  if (registry.extensions.some((e) => e.id === check.cleanId)) {
    throw new Error('Extension with this ID already exists.');
  }

  // Reuse Stage 10.5 planner & classifier for cost tracking (zero duplicate routers/admins)
  const classification = classifyIntelligentRequest(`Implement extension: ${manifest.name}. ${manifest.description}`);
  const plan = createAdminPlan(manifest.ownerId, `Develop extension ${check.cleanId}`, [`data/extensions/${check.cleanId}.js`]);

  const now = Date.now();
  const newExtension: ExtensionManifest = {
    id: check.cleanId,
    name: manifest.name.trim(),
    description: manifest.description.trim(),
    category: manifest.category,
    version: manifest.version.trim(),
    apiVersion: check.apiVersion,
    ownerId: manifest.ownerId,
    requiredPermissions: [...new Set(manifest.requiredPermissions || [])],
    dependencies: [...new Set(manifest.dependencies || [])],
    supportedPlatforms: [...new Set(manifest.supportedPlatforms)],
    lifecycleState: 'PROPOSED',
    healthStatus: 'untested',
    testPassed: false,
    lastError: null,
    code: manifest.code,
    previousVersions: [],
    planId: plan.planId,
    devCost: {
      estimatedInputTokens: classification.tokenBudget.maxInputTokens,
      estimatedOutputTokens: classification.tokenBudget.maxOutputTokens,
      aiCallsCount: classification.aiCallsRequired,
      classification: classification.classification,
    },
    userDataPreservedOnRemove: true,
    createdAtMs: now,
    updatedAtMs: now,
  };

  registry.extensions.push(newExtension);
  saveExtensionRegistry(registry);
  return newExtension;
}

export function transitionExtensionLifecycle(
  id: string,
  targetState: ExtensionLifecycleState,
  ownerId: string,
  approvedByOwner = false
): ExtensionManifest {
  const registry = loadExtensionRegistry();
  const ext = registry.extensions.find((e) => e.id === id);
  if (!ext) throw new Error('Extension not found.');
  if (ext.ownerId !== ownerId) throw new Error('Unauthorized extension ownership.');

  const allowed = VALID_TRANSITIONS[ext.lifecycleState] || [];
  if (!allowed.includes(targetState) && ext.lifecycleState !== targetState) {
    throw new Error(`Invalid lifecycle transition from ${ext.lifecycleState} to ${targetState}.`);
  }

  if (ext.requiredPermissions.some((p) => FORBIDDEN_PERMISSIONS.has(p))) {
    throw new Error('Extensions are strictly prohibited from requesting security bypass or root execution privileges.');
  }

  if ((targetState === 'APPROVED' || targetState === 'INSTALLED' || targetState === 'ACTIVE') && !approvedByOwner && ext.lifecycleState === 'REVIEW_REQUIRED') {
    throw new Error('Explicit owner approval is required to approve or activate an extension.');
  }

  if (targetState === 'ACTIVE' && !ext.testPassed && ext.lifecycleState === 'TESTING') {
    throw new Error('Extension cannot become ACTIVE before passing isolated tests.');
  }

  ext.lifecycleState = targetState;
  ext.updatedAtMs = Date.now();
  if (targetState === 'ACTIVE') {
    ext.healthStatus = 'healthy';
    ext.testPassed = true;
    ext.lastError = null;
  } else if (targetState === 'TEST_FAILED' || targetState === 'ROLLBACK_REQUIRED') {
    ext.healthStatus = 'failing';
    ext.testPassed = false;
  } else if (targetState === 'DISABLED' || targetState === 'REVOKED') {
    ext.healthStatus = 'degraded';
  }

  saveExtensionRegistry(registry);
  return ext;
}

export function updateExtensionVersion(opts: {
  id: string;
  ownerId: string;
  newVersion: string;
  newCode: string;
  requiredPermissions?: string[];
  supportedPlatforms?: ExtensionPlatform[];
}): ExtensionManifest {
  const registry = loadExtensionRegistry();
  const ext = registry.extensions.find((e) => e.id === opts.id);
  if (!ext) throw new Error('Extension not found.');
  if (ext.ownerId !== opts.ownerId) throw new Error('Unauthorized extension ownership.');

  const validation = validateExtensionManifest({
    id: ext.id,
    name: ext.name,
    description: ext.description,
    category: ext.category,
    version: opts.newVersion,
    apiVersion: ext.apiVersion,
    ownerId: ext.ownerId,
    requiredPermissions: opts.requiredPermissions ?? ext.requiredPermissions,
    dependencies: ext.dependencies,
    supportedPlatforms: opts.supportedPlatforms ?? ext.supportedPlatforms,
  });
  if (!validation.ok) throw new Error(validation.error);

  // Preserve working snapshot for rollback
  if (ext.code) {
    ext.previousVersions.push({
      version: ext.version,
      code: ext.code,
      requiredPermissions: [...ext.requiredPermissions],
      supportedPlatforms: [...ext.supportedPlatforms],
      savedAtMs: Date.now(),
    });
    if (ext.previousVersions.length > 5) ext.previousVersions.shift();
  }

  ext.version = opts.newVersion;
  ext.code = opts.newCode;
  if (opts.requiredPermissions) ext.requiredPermissions = [...new Set(opts.requiredPermissions)];
  if (opts.supportedPlatforms) ext.supportedPlatforms = [...new Set(opts.supportedPlatforms)];
  ext.lifecycleState = 'TESTING';
  ext.testPassed = false;
  ext.healthStatus = 'untested';
  ext.updatedAtMs = Date.now();
  saveExtensionRegistry(registry);
  return ext;
}

export function rollbackExtensionVersion(id: string, ownerId: string): ExtensionManifest {
  const registry = loadExtensionRegistry();
  const ext = registry.extensions.find((e) => e.id === id);
  if (!ext) throw new Error('Extension not found.');
  if (ext.ownerId !== ownerId) throw new Error('Unauthorized extension ownership.');
  const prev = ext.previousVersions.pop();
  if (!prev) throw new Error('No previous version available to roll back to.');

  ext.version = prev.version;
  ext.code = prev.code;
  ext.requiredPermissions = prev.requiredPermissions;
  ext.supportedPlatforms = prev.supportedPlatforms;
  ext.lifecycleState = 'ACTIVE';
  ext.healthStatus = 'healthy';
  ext.testPassed = true;
  ext.lastError = null;
  ext.updatedAtMs = Date.now();
  saveExtensionRegistry(registry);
  return ext;
}

export function removeExtension(id: string, ownerId: string): { removed: boolean; userDataPreserved: true } {
  const registry = loadExtensionRegistry();
  const idx = registry.extensions.findIndex((e) => e.id === id);
  if (idx < 0) return { removed: false, userDataPreserved: true };
  if (registry.extensions[idx].ownerId !== ownerId) throw new Error('Unauthorized extension ownership.');
  registry.extensions.splice(idx, 1);
  saveExtensionRegistry(registry);
  // Intentionally never touches user workspace/Firestore/communication data
  return { removed: true, userDataPreserved: true };
}

/**
 * Executes extension code inside a restricted `node:vm` context:
 * - Zero `require`, `process`, `fs`, `fetch`, `globalThis`, or credential access.
 * - Strict timeout enforcement (default 200ms, max 2000ms).
 * - Extension script must define `run(input)` returning a JSON-serializable result.
 */
export function executeExtensionInSandbox(opts: {
  id: string;
  ownerId: string;
  input: unknown;
  timeoutMs?: number;
  signal?: AbortSignal;
}): ExtensionExecutionResult {
  const t0 = performance.now();
  const caveat = 'node:vm provides logical isolation (no fs/process/network/credentials) with timeout; it is not an OS-level process sandbox.';

  if (opts.signal?.aborted) {
    return {
      ok: false,
      extensionId: opts.id,
      version: 'unknown',
      error: 'Execution cancelled before start.',
      timedOut: false,
      elapsedMs: 0,
      isolationMode: EXTENSION_ISOLATION_MODE,
      isolationCaveat: caveat,
    };
  }

  const registry = loadExtensionRegistry();
  const ext = registry.extensions.find((e) => e.id === opts.id);
  if (!ext) {
    return {
      ok: false,
      extensionId: opts.id,
      version: 'unknown',
      error: 'Extension not found.',
      timedOut: false,
      elapsedMs: 0,
      isolationMode: EXTENSION_ISOLATION_MODE,
      isolationCaveat: caveat,
    };
  }
  if (ext.ownerId !== opts.ownerId) {
    return {
      ok: false,
      extensionId: opts.id,
      version: ext.version,
      error: 'Unauthorized extension ownership.',
      timedOut: false,
      elapsedMs: 0,
      isolationMode: EXTENSION_ISOLATION_MODE,
      isolationCaveat: caveat,
    };
  }
  if (!ext.code || !ext.code.trim()) {
    return {
      ok: false,
      extensionId: ext.id,
      version: ext.version,
      error: 'Extension has no executable code.',
      timedOut: false,
      elapsedMs: 0,
      isolationMode: EXTENSION_ISOLATION_MODE,
      isolationCaveat: caveat,
    };
  }

  const timeoutMs = Math.max(25, Math.min(2000, opts.timeoutMs ?? 200));
  const safeInput = JSON.parse(JSON.stringify(opts.input ?? null));
  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.INPUT = Object.freeze(safeInput);
  sandbox.RESULT = undefined;
  // Explicitly block dangerous ambient globals
  sandbox.process = undefined;
  sandbox.require = undefined;
  sandbox.fetch = undefined;
  sandbox.Buffer = undefined;

  const ctx = vm.createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });

  try {
    const wrapped = `"use strict";\n${ext.code}\nif (typeof run !== 'function') { throw new Error('Extension must define function run(input).'); }\nRESULT = run(INPUT);`;
    const script = new vm.Script(wrapped, { filename: `ext:${ext.id}@${ext.version}.js` });
    script.runInContext(ctx, { timeout: timeoutMs });
    const serialized = sandbox.RESULT === undefined ? null : JSON.parse(JSON.stringify(sandbox.RESULT));

    ext.healthStatus = 'healthy';
    ext.testPassed = true;
    ext.lastError = null;
    ext.updatedAtMs = Date.now();
    saveExtensionRegistry(registry);

    return {
      ok: true,
      extensionId: ext.id,
      version: ext.version,
      output: serialized,
      timedOut: false,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      isolationMode: EXTENSION_ISOLATION_MODE,
      isolationCaveat: caveat,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const timedOut = /timed out/i.test(msg);
    ext.healthStatus = 'failing';
    ext.testPassed = false;
    ext.lastError = msg.slice(0, 240);
    ext.updatedAtMs = Date.now();
    saveExtensionRegistry(registry);

    return {
      ok: false,
      extensionId: ext.id,
      version: ext.version,
      error: msg.slice(0, 240),
      timedOut,
      elapsedMs: Number((performance.now() - t0).toFixed(2)),
      isolationMode: EXTENSION_ISOLATION_MODE,
      isolationCaveat: caveat,
    };
  }
}
