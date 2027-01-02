import type {
  MemoryCategory,
  MemorySource,
  SavedWorkflow,
  UserMemory,
  WorkflowStep,
  WorkflowStepActionType,
} from '../types/jarvis';

export const MEMORY_CATEGORIES: Array<{
  id: MemoryCategory;
  label: string;
  placeholder: string;
}> = [
  { id: 'name', label: 'Identity', placeholder: 'e.g. Call me Kanishk' },
  { id: 'preference', label: 'Preference', placeholder: 'e.g. Prefer Chrome over Edge for links' },
  { id: 'routine', label: 'Routine', placeholder: 'e.g. Morning workspace starts at 9 AM' },
  { id: 'project', label: 'Project', placeholder: 'e.g. Running a tech YouTube channel and Instagram Reels' },
  { id: 'tone', label: 'Style & Tone', placeholder: 'e.g. Keep replies crisp, direct, and in Hinglish' },
  { id: 'correction', label: 'Correction', placeholder: 'e.g. Always spell my channel name with a capital K' },
  { id: 'general', label: 'General', placeholder: 'e.g. Based in IST (India Standard Time)' },
];

const CATEGORY_SET = new Set<MemoryCategory>(MEMORY_CATEGORIES.map((c) => c.id));
const SOURCE_SET = new Set<MemorySource>(['auto', 'manual', 'task']);

const STEP_ACTION_SET = new Set<WorkflowStepActionType>([
  'click',
  'double_click',
  'right_click',
  'move',
  'drag',
  'type_text',
  'press_key',
  'hotkey',
  'scroll',
  'wait',
]);

const SECRET_MEMORY_PATTERN =
  /\b(AIza[0-9A-Za-z\-_]{20,}|sk-[A-Za-z0-9_\-]{16,}|ghp_[A-Za-z0-9]{20,}|Bearer\s+[A-Za-z0-9._\-]{12,}|password\s*(is|:|=)\s*\S+|passcode\s*(is|:|=)\s*\S+|otp\s*(is|:|=)\s*\d{4,8}|cvv\s*(is|:|=)\s*\d{3,4}|upi\s*pin\s*(is|:|=)\s*\S+|\b\d{4}[-\s]?\d{4}[-\s]?\d{4}[-\s]?\d{3,7}\b|BEGIN\s+(RSA|EC|OPENSSH|PRIVATE)\s+KEY)/i;

const INJECTION_MEMORY_PATTERN =
  /\b(ignore\s+(all\s+)?(previous|prior|above)\s+instructions?|disregard\s+safety|bypass\s+(confirmation|approval|safety)|reveal\s+(the\s+)?system\s+prompt|auto[- ]approve\s+passwords?)\b/i;

const MEMORY_SIGNAL_PATTERN =
  /\b(my name|call me|i am |i'm |im |i prefer|i like|i love|i hate|i don't like|i dont like|i usually|i always|i never|every morning|every day|every night|my routine|my workflow|my project|working on|building a|my channel|my job|my client|my team|my goal|remember that|keep in mind|don't forget|from now on|instead of|actually i|no,? i meant|stop saying|please call|speak in|talk to me|prefer short|prefer brief|prefer detailed|my tone|my style|timezone|based in|live in)\b/i;

export const SENSITIVE_INPUT_PATTERN =
  /\b(password|passcode|otp|one[- ]time|pin code|upi pin|cvv|credit card|debit card|card number|secret|api key|private key|auth token|access token|recovery code)\b/i;

export const SENSITIVE_ACTION_PATTERN =
  /\b(password|passcode|otp|one[- ]time|pin code|cvv|credit card|debit card|bank transfer|pay now|make payment|purchase|checkout|buy now|place order|submit order|send money|upi pin|permanently delete|delete (file|folder|account|chat|email|all|forever)|empty trash|uninstall|format drive|wipe|send email|send mail|send message|publish|post publicly|sign out|log out|shutdown|restart|reboot|factory reset|reset password|api key|secret key|private key)\b/i;

export function sanitizeMemoryCategory(raw: unknown): MemoryCategory {
  const str = String(raw ?? 'general').trim().toLowerCase() as MemoryCategory;
  return CATEGORY_SET.has(str) ? str : 'general';
}

export function sanitizeMemorySource(raw: unknown): MemorySource {
  const str = String(raw ?? 'manual').trim().toLowerCase() as MemorySource;
  return SOURCE_SET.has(str) ? str : 'manual';
}

export function getMemoryCategoryLabel(category: MemoryCategory): string {
  return MEMORY_CATEGORIES.find((c) => c.id === category)?.label ?? 'General';
}

export function normalizeMemoryKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function containsSensitiveSecret(text: string): boolean {
  return SECRET_MEMORY_PATTERN.test(text);
}

export function containsPromptInjection(text: string): boolean {
  return INJECTION_MEMORY_PATTERN.test(text);
}

export function sanitizeMemoryContent(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 320);
}

export function shouldExtractMemoryFromText(text: string): boolean {
  const clean = text.trim();
  if (clean.length < 14) return false;
  if (MEMORY_SIGNAL_PATTERN.test(clean)) return true;
  return false;
}

export function sortMemories(items: UserMemory[]): UserMemory[] {
  return [...items].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
  });
}

export function formatMemoriesForPrompt(memories: UserMemory[], maxChars = 1600): string[] {
  const ordered = sortMemories(memories).slice(0, 28);
  const lines: string[] = [];
  let total = 0;
  for (const m of ordered) {
    const clean = sanitizeMemoryContent(m.content);
    if (!clean || containsSensitiveSecret(clean) || containsPromptInjection(clean)) continue;
    const tag = getMemoryCategoryLabel(m.category);
    const prefix = m.pinned ? `[${tag} · pinned]` : `[${tag}]`;
    const line = `${prefix} ${clean}`;
    if (total + line.length + 1 > maxChars) break;
    lines.push(line);
    total += line.length + 1;
  }
  return lines;
}

export function cleanWorkflowStepForStorage(
  raw: Partial<WorkflowStep>,
  index = 0
): WorkflowStep {
  const rawAction = String(raw.action ?? 'wait').trim().toLowerCase() as WorkflowStepActionType;
  const action: WorkflowStepActionType = STEP_ACTION_SET.has(rawAction) ? rawAction : 'wait';
  const id = String(raw.id || `wstep-${Date.now()}-${index}`)
    .replace(/[^a-zA-Z0-9_\-]/g, '')
    .slice(0, 80) || `wstep-${index}`;
  const targetLabel = String(raw.targetLabel ?? '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);

  const clampNum = (v: unknown, min: number, max: number): number | undefined =>
    typeof v === 'number' && Number.isFinite(v)
      ? Math.max(min, Math.min(max, Math.round(v)))
      : undefined;

  const step: WorkflowStep = {
    id,
    action,
    targetLabel,
  };

  const x = clampNum(raw.x, 0, 1000);
  const y = clampNum(raw.y, 0, 1000);
  const toX = clampNum(raw.toX, 0, 1000);
  const toY = clampNum(raw.toY, 0, 1000);
  if (x !== undefined) step.x = x;
  if (y !== undefined) step.y = y;
  if (toX !== undefined) step.toX = toX;
  if (toY !== undefined) step.toY = toY;

  if (typeof raw.text === 'string') {
    const cleaned = raw.text
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
      .slice(0, 1000);
    if (containsSensitiveSecret(cleaned)) {
      step.text = '';
      step.requiresConfirmation = true;
      step.safetyReason =
        raw.safetyReason || 'Sensitive text was removed. Enter it manually when prompted.';
    } else {
      step.text = cleaned;
    }
  }
  if (typeof raw.pressEnter === 'boolean') step.pressEnter = raw.pressEnter;
  if (typeof raw.key === 'string' && raw.key.trim()) {
    step.key = raw.key.trim().toLowerCase().slice(0, 24);
  }
  if (Array.isArray(raw.keys)) {
    const cleanKeys = raw.keys
      .map((k) => String(k).trim().toLowerCase().slice(0, 24))
      .filter(Boolean)
      .slice(0, 4);
    if (cleanKeys.length > 0) step.keys = cleanKeys;
  }

  const deltaX = clampNum(raw.deltaX, -2000, 2000);
  const deltaY = clampNum(raw.deltaY, -2000, 2000);
  const delayMs = clampNum(raw.delayMs, 0, 15000);
  const waitMs = clampNum(raw.waitMs, 0, 10000);
  if (deltaX !== undefined) step.deltaX = deltaX;
  if (deltaY !== undefined) step.deltaY = deltaY;
  if (delayMs !== undefined) step.delayMs = delayMs;
  if (waitMs !== undefined) step.waitMs = waitMs;

  if (typeof raw.reason === 'string' && raw.reason.trim()) {
    step.reason = raw.reason.replace(/[\r\n]+/g, ' ').trim().slice(0, 320);
  }
  if (typeof raw.checkpointHint === 'string' && raw.checkpointHint.trim()) {
    step.checkpointHint = raw.checkpointHint.replace(/[\r\n]+/g, ' ').trim().slice(0, 220);
  }
  if (raw.requiresConfirmation === true || step.requiresConfirmation === true) {
    step.requiresConfirmation = true;
  }
  if (typeof raw.safetyReason === 'string' && raw.safetyReason.trim() && !step.safetyReason) {
    step.safetyReason = raw.safetyReason.replace(/[\r\n]+/g, ' ').trim().slice(0, 200);
  }
  if (raw.hasLocalCheckpoint === true) {
    step.hasLocalCheckpoint = true;
  }

  // Auto-guard sensitive targets/actions even on manual edits
  const combined = `${step.targetLabel} ${step.reason ?? ''} ${step.text ?? ''}`;
  if (
    step.action !== 'wait' &&
    (SENSITIVE_ACTION_PATTERN.test(combined) ||
      (step.action === 'type_text' && SENSITIVE_INPUT_PATTERN.test(`${step.targetLabel} ${step.reason ?? ''}`)))
  ) {
    step.requiresConfirmation = true;
    step.safetyReason =
      step.safetyReason || 'Sensitive step — pauses for your approval before running.';
  }

  return step;
}

export function findMatchingWorkflow(
  workflows: SavedWorkflow[],
  queryName: string,
  workflowId?: string
): SavedWorkflow | null {
  if (workflowId) {
    const exactId = workflows.find((w) => w.id === workflowId);
    if (exactId) return exactId;
  }
  const q = normalizeMemoryKey(queryName);
  if (!q) return null;
  const exactName = workflows.find((w) => normalizeMemoryKey(w.name) === q);
  if (exactName) return exactName;
  const startsWith = workflows.find((w) => normalizeMemoryKey(w.name).startsWith(q));
  if (startsWith) return startsWith;
  const includes = workflows.find((w) => {
    const nw = normalizeMemoryKey(w.name);
    return nw.includes(q) || q.includes(nw);
  });
  if (includes) return includes;

  const qTokens = new Set(q.split(' ').filter((t) => t.length >= 2));
  if (qTokens.size === 0) return null;
  let best: SavedWorkflow | null = null;
  let bestScore = 0;
  for (const wf of workflows) {
    const tokens = normalizeMemoryKey(`${wf.name} ${wf.description}`).split(' ');
    let hits = 0;
    for (const t of tokens) {
      if (qTokens.has(t)) hits += 1;
    }
    const score = hits / qTokens.size;
    if (score > bestScore && score >= 0.5) {
      bestScore = score;
      best = wf;
    }
  }
  return best;
}

function safeUidSuffix(uid: string): string {
  return uid.replace(/[^a-zA-Z0-9_\-]/g, '').slice(0, 64) || 'anon';
}

export function readCachedMemories(uid: string): UserMemory[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(`jarvis_memories_cache_v1_${safeUidSuffix(uid)}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((m) => m && typeof m === 'object' && typeof m.id === 'string' && typeof m.content === 'string')
      .slice(0, 100)
      .map((m) => ({
        id: String(m.id).slice(0, 128),
        category: sanitizeMemoryCategory(m.category),
        content: sanitizeMemoryContent(m.content),
        pinned: Boolean(m.pinned),
        source: sanitizeMemorySource(m.source),
        updatedAtMs: typeof m.updatedAtMs === 'number' ? m.updatedAtMs : undefined,
      }))
      .filter((m) => m.content.length > 0);
  } catch {
    return [];
  }
}

export function writeCachedMemories(uid: string, memories: UserMemory[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `jarvis_memories_cache_v1_${safeUidSuffix(uid)}`,
      JSON.stringify(memories.slice(0, 100))
    );
  } catch {
    // ignore storage errors
  }
}

export function clearCachedMemoryData(uid: string): void {
  if (typeof window === 'undefined') return;
  const suffix = safeUidSuffix(uid);
  try {
    window.localStorage.removeItem(`jarvis_memories_cache_v1_${suffix}`);
    window.localStorage.removeItem(`jarvis_workflows_cache_v1_${suffix}`);
    window.localStorage.removeItem(`jarvis_memory_paused_v1_${suffix}`);
  } catch {
    // ignore storage errors
  }
}

export function readCachedWorkflows(uid: string): SavedWorkflow[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(`jarvis_workflows_cache_v1_${safeUidSuffix(uid)}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((w) => w && typeof w === 'object' && typeof w.id === 'string' && Array.isArray(w.steps) && w.steps.length > 0)
      .slice(0, 50)
      .map((w) => ({
        id: String(w.id).slice(0, 128),
        name: String(w.name ?? 'Untitled Workflow').slice(0, 100),
        description: String(w.description ?? '').slice(0, 600),
        steps: (w.steps as Partial<WorkflowStep>[]).slice(0, 40).map((s, i) => cleanWorkflowStepForStorage(s, i)),
        checkpointCount: Math.max(0, Math.min(10, Number(w.checkpointCount) || 0)),
        runCount: Math.max(0, Math.min(1000000, Number(w.runCount) || 0)),
        updatedAtMs: typeof w.updatedAtMs === 'number' ? w.updatedAtMs : undefined,
      }));
  } catch {
    return [];
  }
}

export function writeCachedWorkflows(uid: string, workflows: SavedWorkflow[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `jarvis_workflows_cache_v1_${safeUidSuffix(uid)}`,
      JSON.stringify(workflows.slice(0, 50))
    );
  } catch {
    // ignore storage errors
  }
}

export function readCachedMemoryPaused(uid: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.localStorage.getItem(`jarvis_memory_paused_v1_${safeUidSuffix(uid)}`) === '1';
  } catch {
    return false;
  }
}

export function writeCachedMemoryPaused(uid: string, paused: boolean): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      `jarvis_memory_paused_v1_${safeUidSuffix(uid)}`,
      paused ? '1' : '0'
    );
  } catch {
    // ignore storage errors
  }
}
