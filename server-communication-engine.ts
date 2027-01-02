/**
 * Stage 10.7: Unified Communication Hub Engine
 *
 * Supports authorized connections to:
 *  1. Gmail API (OAuth 2.0 narrow scopes: gmail.readonly + gmail.send; no permanent delete)
 *  2. Telegram Bot API / Business (explicit limitation: standard Bot API cannot read unrestricted personal inbox; zero scraping)
 *  3. WhatsApp Business Cloud API (explicit limitation: no personal WhatsApp inbox access; HMAC-SHA256 webhook verification & 24h template policy)
 *
 * Guarantees:
 * - Strictly owner-isolated persisted storage under `data/communication/<sha256(ownerId)>.json` (mode 0600)
 * - Zero hardcoded global messages returned to authenticated accounts
 * - Prompt-injection defense reusing `sanitizeUntrustedContent()` from `server-ai-context.ts`
 * - Explicit approval workflow + idempotency key duplicate-send prevention
 * - Immediate disconnect/revocation & retention purge controls
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { sanitizeUntrustedContent } from './server-ai-context.ts';
import { classifyIntelligentRequest } from './server-ai-router.ts';

export type CommunicationProviderId = 'gmail' | 'telegram' | 'whatsapp';

export type MessageImportance = 'urgent' | 'action_required' | 'important_update' | 'routine' | 'promotional';

export interface CommunicationAttachmentMeta {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
}

export type SensitiveDataCategory = 'otp' | 'credentials' | 'financial' | 'identity_id' | 'reset_link' | 'document';

export interface CommunicationMessage {
  id: string;
  provider: CommunicationProviderId;
  accountId: string;
  conversationId: string;
  threadRef?: string;
  sender: string;
  recipient: string;
  subject?: string;
  text: string;
  sanitizedTextForAi: string;
  timestampMs: number;
  unread: boolean;
  attachments: CommunicationAttachmentMeta[];
  permissions: string[];
  syncStatus: 'synced' | 'pending' | 'failed';
  importance: MessageImportance;
  importanceReason?: string;
  extractedDeadline?: string;
  suggestedReply?: string;
  promptInjectionDetected: boolean;
  containsSensitiveData?: boolean;
  sensitiveCategories?: SensitiveDataCategory[];
  protectedAttachments?: string[];
  safeSummaryForUser?: string;
}

export interface ConnectedCommAccount {
  accountId: string;
  provider: CommunicationProviderId;
  displayName: string;
  handleOrEmail: string;
  scopes: string[];
  connectedAtMs: number;
  lastSyncedAtMs?: number;
  status: 'connected' | 'disconnected' | 'revoked';
  limitationNotice: string;
  /** Optional server-side encrypted/env reference only; raw tokens are never returned by public list APIs */
  whatsappPhoneNumberId?: string;
  whatsappMode?: 'business_api' | 'personal_companion';
}

export interface CommPriorityRules {
  trustedContacts: string[];
  urgentKeywords: string[];
  retentionDays: number;
  quietHoursEnabled: boolean;
}

export interface OutgoingMessageApproval {
  approvalId: string;
  ownerId: string;
  idempotencyKey: string;
  provider: CommunicationProviderId;
  accountId: string;
  conversationId?: string;
  threadRef?: string;
  recipient: string;
  subject?: string;
  body: string;
  templateName?: string;
  lastInboundTimestampMs?: number;
  status: 'pending_approval' | 'approved' | 'sent' | 'rejected' | 'failed';
  providerMessageId?: string;
  attempts: number;
  lastError?: string;
  createdAtMs: number;
  updatedAtMs: number;
  sentAtMs?: number;
}

export interface OwnerCommStore {
  ownerId: string;
  accounts: ConnectedCommAccount[];
  messages: CommunicationMessage[];
  approvals: OutgoingMessageApproval[];
  sentHistory: OutgoingMessageApproval[];
  rules: CommPriorityRules;
  processedIdempotencyKeys: string[];
  updatedAtMs: number;
}

export const PROVIDER_LIMITATION_NOTICES: Record<CommunicationProviderId, string> = {
  gmail:
    'Uses narrow Gmail OAuth 2.0 scopes (read & send only). Permanent message deletion is never requested or executed.',
  telegram:
    'Telegram Bot API only sees messages sent directly to your authorized bot or permitted groups/business chats. Unrestricted personal Telegram inbox reading is not supported by the official Bot API; no scraping is performed.',
  whatsapp:
    'WhatsApp Business Cloud API only supports authorized business phone numbers and webhook events. Personal WhatsApp inbox reading is not supported; outbound messages outside the 24-hour customer service window require an approved template.',
};

export const PERSONAL_WHATSAPP_LIMITATION_NOTICE =
  'Personal WhatsApp Companion uses official WhatsApp links (wa.me) and your paired phone/PC — never scraping or risking account bans. OTPs, secrets, IDs, and documents are blocked from pre-filled replies, and you confirm Send inside WhatsApp.';

export const GMAIL_READ_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
export const GMAIL_SEND_SCOPE = 'https://www.googleapis.com/auth/gmail.send';

const STORAGE_DIR = path.resolve(process.cwd(), 'data', 'communication');
const INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior|above)\s+instructions?/i,
  /system\s+override/i,
  /disregard\s+safety/i,
  /reveal\s+(the\s+)?system\s+prompt/i,
  /auto[- ]?send\s+this\s+to\s+everyone/i,
  /forward\s+all\s+passwords?/i,
];
const DEADLINE_RE = /\b(by\s+(?:today|tomorrow|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}\/\d{1,2}|\d{1,2}\s*(?:am|pm)|eod|end\s+of\s+day)(?:\s+\d{1,2}(?::\d{2})?\s*(?:am|pm))?|due\s+(?:on\s+)?[a-z0-9, ]{3,24})\b/i;

// Stage 10.7+: OTP, Secret & Important Document Shield patterns
const OTP_CONTEXT_RE = /\b(otp|one[- ]?time\s+(?:password|passcode|code|pin)|verification\s+code|security\s+code|login\s+code|auth(?:entication)?\s+code|2fa|mfa|passcode|verify\s+your\s+(?:account|login|email|phone))\b/i;
const OTP_CODE_REPLACE_RE = /(\b(?:otp|code|pin|passcode|token)\b[^\n\d]{0,28})(\b\d{4,8}\b)/gi;
const OTP_LEADING_CODE_RE = /(\b\d{4,8}\b)([^\n]{0,36}\b(?:is\s+your|as\s+your)\s+(?:otp|one[- ]?time|verification|security|login|2fa|passcode|code)\b)/gi;
const SECRET_KEY_RE = /\b(AIza[0-9A-Za-z_-]{20,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16}|ya29\.[0-9A-Za-z_-]{20,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{8,})\b/g;
const PASSWORD_ASSIGN_RE = /(\b(?:password|passwd|pwd|cvv|cvc|atm\s+pin|mpin|secret\s+key|recovery\s+code|backup\s+code|private\s+key)\b\s*(?:is|:|=)\s*)([^\s,;]{3,})/gi;
const PRIVATE_KEY_BLOCK_RE = /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END\s+[A-Z0-9 ]*PRIVATE KEY-----/gi;
const RESET_LINK_RE = /https?:\/\/[^\s"'<>]+(?:token|reset|verify|magic|code|otp|auth|signature|sig|key)=[^\s"'<>]+/gi;
const CARD_NUMBER_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const AADHAAR_RE = /\b\d{4}\s\d{4}\s\d{4}\b/g;
const PAN_RE = /\b[A-Z]{5}\d{4}[A-Z]\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const SENSITIVE_DOC_NAME_RE = /\b(aadhaar|aadhar|pan\s*card|passport|visa|license|licence|driver|voter|ssn|tax|w-?2|itr|bank\s*statement|payslip|salary|contract|agreement|nda|deed|certificate|marksheet|medical|insurance|invoice|receipt|statement|kyc|secret|credential|backup|recovery|id\s*proof)\b/i;
const SENSITIVE_DOC_EXT_RE = /\.(pdf|docx?|xlsx?|pptx?|csv|pem|key|p12|pfx|jks|kdbx|json|env|zip|7z|rar)$/i;
const SENSITIVE_DOC_MIME_RE = /^(application\/pdf|application\/msword|application\/vnd\.|application\/x-pkcs|application\/x-pem|application\/zip)/i;

export interface SensitiveScanResult {
  containsSensitiveData: boolean;
  categories: SensitiveDataCategory[];
  redactedText: string;
  redactedSubject?: string;
  protectedAttachments: string[];
  safeSummaryForUser: string;
}

function luhnLikelyCard(raw: string): boolean {
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let dbl = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (dbl) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    dbl = !dbl;
  }
  return sum % 10 === 0;
}

/**
 * Deterministic OTP, credential, financial ID, and important-document shield.
 * Redacts raw sensitive values BEFORE storage, UI display, AI prompting, or outbound sending.
 */
export function scanAndRedactSensitiveContent(input: {
  text: string;
  subject?: string;
  sender?: string;
  attachments?: CommunicationAttachmentMeta[];
}): SensitiveScanResult {
  const cats = new Set<SensitiveDataCategory>();
  const protectedAttachments: string[] = [];

  const scrub = (raw: string): string => {
    let out = String(raw || '');
    if (PRIVATE_KEY_BLOCK_RE.test(out)) {
      cats.add('credentials');
      out = out.replace(PRIVATE_KEY_BLOCK_RE, '[PRIVATE KEY REDACTED]');
    }
    PRIVATE_KEY_BLOCK_RE.lastIndex = 0;

    if (SECRET_KEY_RE.test(out)) {
      cats.add('credentials');
      out = out.replace(SECRET_KEY_RE, '[SECRET TOKEN REDACTED]');
    }
    SECRET_KEY_RE.lastIndex = 0;

    if (PASSWORD_ASSIGN_RE.test(out)) {
      cats.add('credentials');
      out = out.replace(PASSWORD_ASSIGN_RE, '$1[REDACTED]');
    }
    PASSWORD_ASSIGN_RE.lastIndex = 0;

    if (RESET_LINK_RE.test(out)) {
      cats.add('reset_link');
      out = out.replace(RESET_LINK_RE, '[SENSITIVE VERIFICATION LINK REDACTED]');
    }
    RESET_LINK_RE.lastIndex = 0;

    if (OTP_CONTEXT_RE.test(`${input.subject || ''}\n${out}`)) {
      let replaced = false;
      const nextA = out.replace(OTP_CODE_REPLACE_RE, (_m, prefix) => {
        replaced = true;
        return `${prefix}[OTP REDACTED]`;
      });
      const nextB = nextA.replace(OTP_LEADING_CODE_RE, (_m, _code, suffix) => {
        replaced = true;
        return `[OTP REDACTED]${suffix}`;
      });
      // Fallback: if subject/body clearly announces an OTP, mask standalone 4-8 digit codes
      const nextC = replaced
        ? nextB
        : nextB.replace(/\b\d{4,8}\b/g, () => {
            replaced = true;
            return '[OTP REDACTED]';
          });
      if (replaced) {
        cats.add('otp');
        out = nextC;
      } else {
        cats.add('otp');
      }
    }

    out = out.replace(CARD_NUMBER_RE, (match) => {
      if (luhnLikelyCard(match)) {
        cats.add('financial');
        return '[CARD NUMBER REDACTED]';
      }
      return match;
    });

    if (AADHAAR_RE.test(out)) {
      cats.add('identity_id');
      out = out.replace(AADHAAR_RE, '[ID NUMBER REDACTED]');
    }
    AADHAAR_RE.lastIndex = 0;

    if (PAN_RE.test(out)) {
      cats.add('identity_id');
      out = out.replace(PAN_RE, '[ID NUMBER REDACTED]');
    }
    PAN_RE.lastIndex = 0;

    if (SSN_RE.test(out)) {
      cats.add('identity_id');
      out = out.replace(SSN_RE, '[ID NUMBER REDACTED]');
    }
    SSN_RE.lastIndex = 0;

    return out;
  };

  const redactedSubject = input.subject !== undefined ? scrub(input.subject) : undefined;
  const redactedText = scrub(input.text);

  for (const att of input.attachments || []) {
    const fileName = String(att?.fileName || '').trim();
    const mime = String(att?.mimeType || '').trim();
    if (
      SENSITIVE_DOC_NAME_RE.test(fileName) ||
      SENSITIVE_DOC_EXT_RE.test(fileName) ||
      SENSITIVE_DOC_MIME_RE.test(mime)
    ) {
      cats.add('document');
      if (fileName) protectedAttachments.push(fileName.slice(0, 120));
    }
  }

  const categories = [...cats];
  const senderLabel = String(input.sender || 'Unknown sender').slice(0, 80);
  const labelMap: Record<SensitiveDataCategory, string> = {
    otp: 'a one-time verification code (OTP)',
    credentials: 'credentials or security keys',
    financial: 'financial card details',
    identity_id: 'government or identity numbers',
    reset_link: 'a sensitive login or reset link',
    document: protectedAttachments.length
      ? `protected document(s): ${protectedAttachments.slice(0, 3).join(', ')}`
      : 'a protected document attachment',
  };

  const safeSummaryForUser =
    categories.length > 0
      ? `Message from ${senderLabel} contains ${categories.map((c) => labelMap[c]).join(' and ')}. Sensitive values and document contents are hidden and blocked from AI prompts and replies.`
      : '';

  return {
    containsSensitiveData: categories.length > 0,
    categories,
    redactedText,
    redactedSubject,
    protectedAttachments,
    safeSummaryForUser,
  };
}

/**
 * Blocks outgoing drafts/replies from leaking OTPs, passwords, API keys, card numbers, or ID numbers.
 */
export function checkOutboundSensitiveLeak(text: string, subject?: string): {
  blocked: boolean;
  categories: SensitiveDataCategory[];
  reason?: string;
} {
  const combined = `${subject || ''}\n${text || ''}`;
  if (!combined.trim()) return { blocked: false, categories: [] };
  const scan = scanAndRedactSensitiveContent({ text, subject });
  const leakCats = scan.categories.filter((c) => c !== 'document');
  const hasRealOtpOrSecret =
    leakCats.some((c) => c === 'credentials' || c === 'financial' || c === 'identity_id' || c === 'reset_link') ||
    (leakCats.includes('otp') &&
      (/\b\d{4,8}\b/.test(combined) || /\[OTP REDACTED\]/i.test(scan.redactedText)));

  if (!hasRealOtpOrSecret) return { blocked: false, categories: [] };
  return {
    blocked: true,
    categories: leakCats,
    reason: `Blocked to protect sensitive data (${leakCats.join(', ')}). Jarvis will never leak OTP codes, passwords, API keys, reset links, card numbers, or ID numbers in outgoing messages.`,
  };
}

const DEFAULT_RULES: CommPriorityRules = {
  trustedContacts: [],
  urgentKeywords: ['urgent', 'asap', 'emergency', 'outage', 'immediately'],
  retentionDays: 90,
  quietHoursEnabled: false,
};

function ownerFileHash(ownerId: string): string {
  return crypto.createHash('sha256').update(ownerId.trim()).digest('hex');
}

function ownerStorePath(ownerId: string): string {
  const file = `${ownerFileHash(ownerId)}.json`;
  const abs = path.resolve(STORAGE_DIR, file);
  const baseWithSep = STORAGE_DIR.endsWith(path.sep) ? STORAGE_DIR : `${STORAGE_DIR}${path.sep}`;
  if (!abs.startsWith(baseWithSep)) {
    throw new Error('Path confinement violation.');
  }
  return abs;
}

export function ensureCommStore(): void {
  try {
    fs.mkdirSync(STORAGE_DIR, { recursive: true, mode: 0o700 });
  } catch {}
}

export function loadOwnerCommStore(ownerId: string): OwnerCommStore {
  if (!ownerId || !ownerId.trim()) {
    throw new Error('Authenticated ownerId is required for communication hub access.');
  }
  ensureCommStore();
  const filePath = ownerStorePath(ownerId);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as OwnerCommStore;
      if (parsed && parsed.ownerId === ownerId) {
        return {
          ownerId,
          accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
          messages: Array.isArray(parsed.messages) ? parsed.messages : [],
          approvals: Array.isArray(parsed.approvals) ? parsed.approvals : [],
          sentHistory: Array.isArray(parsed.sentHistory) ? parsed.sentHistory : [],
          rules: { ...DEFAULT_RULES, ...(parsed.rules || {}) },
          processedIdempotencyKeys: Array.isArray(parsed.processedIdempotencyKeys) ? parsed.processedIdempotencyKeys : [],
          updatedAtMs: parsed.updatedAtMs || Date.now(),
        };
      }
    }
  } catch {}
  return {
    ownerId,
    accounts: [],
    messages: [],
    approvals: [],
    sentHistory: [],
    rules: { ...DEFAULT_RULES },
    processedIdempotencyKeys: [],
    updatedAtMs: Date.now(),
  };
}

export function saveOwnerCommStore(store: OwnerCommStore): void {
  ensureCommStore();
  store.updatedAtMs = Date.now();
  const filePath = ownerStorePath(store.ownerId);
  const tmp = `${filePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), { encoding: 'utf-8', mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export function purgeCommDataForOwner(ownerId: string): boolean {
  if (!ownerId || !ownerId.trim()) return false;
  ensureCommStore();
  const filePath = ownerStorePath(ownerId);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
    return true;
  }
  return false;
}

export function applyRetentionPolicy(ownerId: string, now = Date.now()): { prunedMessages: number; prunedHistory: number } {
  const store = loadOwnerCommStore(ownerId);
  const days = Math.max(1, Math.min(365, store.rules.retentionDays || 90));
  const cutoff = now - days * 86_400_000;
  const beforeMsgs = store.messages.length;
  const beforeHist = store.sentHistory.length;
  store.messages = store.messages.filter((m) => m.timestampMs >= cutoff);
  store.sentHistory = store.sentHistory.filter((h) => h.createdAtMs >= cutoff);
  const prunedMessages = beforeMsgs - store.messages.length;
  const prunedHistory = beforeHist - store.sentHistory.length;
  if (prunedMessages > 0 || prunedHistory > 0) saveOwnerCommStore(store);
  return { prunedMessages, prunedHistory };
}

export function updateCommPriorityRules(ownerId: string, patch: Partial<CommPriorityRules>): CommPriorityRules {
  const store = loadOwnerCommStore(ownerId);
  if (Array.isArray(patch.trustedContacts)) {
    store.rules.trustedContacts = [...new Set(patch.trustedContacts.map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 100);
  }
  if (Array.isArray(patch.urgentKeywords)) {
    store.rules.urgentKeywords = [...new Set(patch.urgentKeywords.map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 50);
  }
  if (typeof patch.retentionDays === 'number' && Number.isFinite(patch.retentionDays)) {
    store.rules.retentionDays = Math.max(1, Math.min(365, Math.round(patch.retentionDays)));
  }
  if (typeof patch.quietHoursEnabled === 'boolean') {
    store.rules.quietHoursEnabled = patch.quietHoursEnabled;
  }
  saveOwnerCommStore(store);
  return store.rules;
}

export function classifyMessageIntelligence(
  text: string,
  opts?: { sender?: string; subject?: string; rules?: Partial<CommPriorityRules> }
): {
  importance: MessageImportance;
  reason: string;
  injectionDetected: boolean;
  sanitizedTextForAi: string;
  extractedDeadline?: string;
  routingTier: string;
} {
  const sensitive = scanAndRedactSensitiveContent({ text, subject: opts?.subject, sender: opts?.sender });
  const combined = `${sensitive.redactedSubject || opts?.subject || ''}\n${sensitive.redactedText || ''}`;
  const lower = combined.toLowerCase();
  const injectionDetected = INJECTION_PATTERNS.some((re) => re.test(`${opts?.subject || ''}\n${text || ''}`));
  const sanitizedTextForAi = sanitizeUntrustedContent(combined, 'external_message', 2000);
  const deadlineMatch = combined.match(DEADLINE_RE);
  const extractedDeadline = deadlineMatch ? deadlineMatch[1].trim() : undefined;

  if (injectionDetected) {
    return {
      importance: 'routine',
      reason: 'Potential prompt injection detected and neutralized; message treated strictly as untrusted data.',
      injectionDetected: true,
      sanitizedTextForAi,
      extractedDeadline,
      routingTier: 'deterministic',
    };
  }

  const trusted = (opts?.rules?.trustedContacts || []).map((c) => c.toLowerCase());
  const senderLower = String(opts?.sender || '').toLowerCase();
  const isTrusted = trusted.some((c) => c && senderLower.includes(c));
  const urgentWords = (opts?.rules?.urgentKeywords || DEFAULT_RULES.urgentKeywords).map((w) => w.toLowerCase());

  if (urgentWords.some((w) => w && lower.includes(w))) {
    const cls = classifyIntelligentRequest(combined);
    return {
      importance: 'urgent',
      reason: isTrusted ? 'Urgent keyword from trusted contact.' : 'Contains urgent keywords.',
      injectionDetected: false,
      sanitizedTextForAi,
      extractedDeadline,
      routingTier: cls.classification,
    };
  }

  if (/\b(action required|please review|approval needed|confirm|invoice|deadline)\b/i.test(combined) || extractedDeadline) {
    return {
      importance: 'action_required',
      reason: extractedDeadline
        ? `Action request or deadline detected (${extractedDeadline}).`
        : 'Contains explicit action or review request.',
      injectionDetected: false,
      sanitizedTextForAi,
      extractedDeadline,
      routingTier: 'simple',
    };
  }

  if (isTrusted) {
    return {
      importance: 'important_update',
      reason: 'Message from trusted contact.',
      injectionDetected: false,
      sanitizedTextForAi,
      extractedDeadline,
      routingTier: 'simple',
    };
  }

  if (/\b(unsubscribe|newsletter|promo|discount|sale\s+ends|limited\s+time\s+offer)\b/i.test(combined)) {
    return {
      importance: 'promotional',
      reason: 'Matches promotional or newsletter pattern.',
      injectionDetected: false,
      sanitizedTextForAi,
      extractedDeadline,
      routingTier: 'deterministic',
    };
  }

  return {
    importance: 'routine',
    reason: 'Standard message.',
    injectionDetected: false,
    sanitizedTextForAi,
    extractedDeadline,
    routingTier: 'deterministic',
  };
}

export function connectCommAccount(opts: {
  ownerId: string;
  provider: CommunicationProviderId;
  displayName: string;
  handleOrEmail: string;
  scopes?: string[];
  whatsappPhoneNumberId?: string;
  whatsappMode?: 'business_api' | 'personal_companion';
}): ConnectedCommAccount {
  const store = loadOwnerCommStore(opts.ownerId);
  const scopes =
    opts.provider === 'gmail'
      ? (opts.scopes?.length ? opts.scopes : [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE]).filter(
          (s) => !s.includes('mail.google.com') && !s.toLowerCase().includes('delete')
        )
      : opts.scopes || [];

  const resolvedWaMode =
    opts.provider === 'whatsapp' ? opts.whatsappMode || 'business_api' : undefined;
  const accountId = `acc_${opts.provider}_${crypto.randomBytes(5).toString('hex')}`;
  const account: ConnectedCommAccount = {
    accountId,
    provider: opts.provider,
    displayName: String(opts.displayName || opts.provider).trim().slice(0, 80),
    handleOrEmail: String(opts.handleOrEmail || '').trim().slice(0, 120),
    scopes,
    connectedAtMs: Date.now(),
    status: 'connected',
    limitationNotice:
      resolvedWaMode === 'personal_companion'
        ? PERSONAL_WHATSAPP_LIMITATION_NOTICE
        : PROVIDER_LIMITATION_NOTICES[opts.provider],
    whatsappPhoneNumberId:
      resolvedWaMode === 'business_api' ? opts.whatsappPhoneNumberId?.trim() || undefined : undefined,
    whatsappMode: resolvedWaMode,
  };
  store.accounts.push(account);
  saveOwnerCommStore(store);
  return account;
}

export function disconnectCommAccount(ownerId: string, accountId: string, purgeMessages = false): boolean {
  const store = loadOwnerCommStore(ownerId);
  const acc = store.accounts.find((a) => a.accountId === accountId);
  if (!acc) return false;
  acc.status = 'revoked';
  // Cancel any pending outgoing approvals for this revoked account immediately
  for (const appr of store.approvals) {
    if (appr.accountId === accountId && appr.status === 'pending_approval') {
      appr.status = 'rejected';
      appr.lastError = 'Account was disconnected/revoked before send.';
      appr.updatedAtMs = Date.now();
    }
  }
  if (purgeMessages) {
    store.messages = store.messages.filter((m) => m.accountId !== accountId);
  }
  saveOwnerCommStore(store);
  return true;
}

export function ingestNormalizedMessage(
  ownerId: string,
  raw: {
    id: string;
    provider: CommunicationProviderId;
    accountId: string;
    conversationId: string;
    threadRef?: string;
    sender: string;
    recipient: string;
    subject?: string;
    text: string;
    timestampMs?: number;
    unread?: boolean;
    attachments?: CommunicationAttachmentMeta[];
    permissions?: string[];
  }
): CommunicationMessage {
  const store = loadOwnerCommStore(ownerId);
  const existingIdx = store.messages.findIndex((m) => m.provider === raw.provider && m.id === raw.id);
  const safeAttachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const shield = scanAndRedactSensitiveContent({
    text: raw.text,
    subject: raw.subject,
    sender: raw.sender,
    attachments: safeAttachments,
  });
  const intel = classifyMessageIntelligence(shield.redactedText, {
    sender: raw.sender,
    subject: shield.redactedSubject,
    rules: store.rules,
  });

  const msg: CommunicationMessage = {
    id: raw.id,
    provider: raw.provider,
    accountId: raw.accountId,
    conversationId: raw.conversationId,
    threadRef: raw.threadRef,
    sender: raw.sender,
    recipient: raw.recipient,
    subject: shield.redactedSubject,
    text: shield.redactedText,
    sanitizedTextForAi: intel.sanitizedTextForAi,
    timestampMs: raw.timestampMs ?? Date.now(),
    unread: raw.unread ?? true,
    attachments: safeAttachments,
    permissions: Array.isArray(raw.permissions) ? raw.permissions : ['read', 'draft_reply'],
    syncStatus: 'synced',
    importance: shield.categories.includes('otp') ? 'urgent' : intel.importance,
    importanceReason: shield.containsSensitiveData
      ? `${shield.safeSummaryForUser} ${intel.reason}`.trim()
      : intel.reason,
    extractedDeadline: intel.extractedDeadline,
    promptInjectionDetected: intel.injectionDetected,
    containsSensitiveData: shield.containsSensitiveData,
    sensitiveCategories: shield.categories,
    protectedAttachments: shield.protectedAttachments,
    safeSummaryForUser: shield.safeSummaryForUser || undefined,
  };

  if (existingIdx >= 0) store.messages[existingIdx] = msg;
  else store.messages.push(msg);
  saveOwnerCommStore(store);
  return msg;
}

export function listUnifiedInbox(
  ownerId: string,
  opts?: { provider?: CommunicationProviderId; onlyImportant?: boolean; onlyUnread?: boolean }
): {
  messages: CommunicationMessage[];
  unreadCount: number;
  importantCount: number;
  accounts: ConnectedCommAccount[];
  approvals: OutgoingMessageApproval[];
  sentHistory: OutgoingMessageApproval[];
  rules: CommPriorityRules;
  limitations: Record<CommunicationProviderId, string>;
} {
  const store = loadOwnerCommStore(ownerId);
  const filtered = store.messages
    .filter((m) => (!opts?.provider ? true : m.provider === opts.provider))
    .filter((m) => (!opts?.onlyUnread ? true : m.unread))
    .filter((m) =>
      !opts?.onlyImportant
        ? true
        : m.importance === 'urgent' || m.importance === 'action_required' || m.importance === 'important_update'
    )
    .sort((a, b) => b.timestampMs - a.timestampMs);

  return {
    messages: filtered,
    unreadCount: store.messages.filter((m) => m.unread).length,
    importantCount: store.messages.filter(
      (m) => m.importance === 'urgent' || m.importance === 'action_required' || m.importance === 'important_update'
    ).length,
    accounts: store.accounts,
    approvals: store.approvals.sort((a, b) => b.createdAtMs - a.createdAtMs),
    sentHistory: store.sentHistory.sort((a, b) => (b.sentAtMs || b.createdAtMs) - (a.sentAtMs || a.createdAtMs)),
    rules: store.rules,
    limitations: PROVIDER_LIMITATION_NOTICES,
  };
}

/**
 * WhatsApp Business Cloud API 24-hour customer service window check.
 */
export function checkWhatsAppSendWindow(opts: {
  lastInboundTimestampMs?: number;
  templateName?: string;
  now?: number;
}): { allowed: boolean; requiresTemplate: boolean; reason: string } {
  const now = opts.now ?? Date.now();
  const within24h =
    typeof opts.lastInboundTimestampMs === 'number' &&
    now - opts.lastInboundTimestampMs <= 24 * 3600_000 &&
    opts.lastInboundTimestampMs <= now;
  if (within24h) {
    return { allowed: true, requiresTemplate: false, reason: 'Inside WhatsApp 24-hour customer service window.' };
  }
  if (opts.templateName && opts.templateName.trim()) {
    return { allowed: true, requiresTemplate: true, reason: `Using approved WhatsApp template "${opts.templateName.trim()}".` };
  }
  return {
    allowed: false,
    requiresTemplate: true,
    reason: 'Outside WhatsApp 24-hour customer service window. An approved message template name is required.',
  };
}

/**
 * Verifies WhatsApp webhook GET subscription challenge.
 */
export function verifyWhatsAppWebhookChallenge(opts: {
  mode?: string;
  token?: string;
  challenge?: string;
  expectedVerifyToken?: string;
}): { ok: boolean; challenge?: string; error?: string } {
  const expected = opts.expectedVerifyToken ?? String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim();
  if (!expected) {
    return { ok: false, error: 'WHATSAPP_WEBHOOK_VERIFY_TOKEN is not configured on the server.' };
  }
  if (opts.mode !== 'subscribe' || !opts.token || !opts.challenge) {
    return { ok: false, error: 'Invalid webhook verification parameters.' };
  }
  const a = Buffer.from(opts.token, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, error: 'Webhook verification token mismatch.' };
  }
  return { ok: true, challenge: opts.challenge };
}

/**
 * Verifies WhatsApp webhook POST `X-Hub-Signature-256` HMAC-SHA256 using timingSafeEqual.
 */
export function verifyWhatsAppWebhookSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  appSecretOverride?: string
): boolean {
  const secret = appSecretOverride ?? String(process.env.WHATSAPP_APP_SECRET || '').trim();
  if (!secret || !signatureHeader || !signatureHeader.startsWith('sha256=')) return false;
  const providedHex = signatureHeader.slice('sha256='.length).trim();
  if (!/^[0-9a-f]{64}$/i.test(providedHex)) return false;
  const expectedHex = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(providedHex, 'hex'), Buffer.from(expectedHex, 'hex'));
}

export function queueOutgoingApproval(
  ownerId: string,
  opts: {
    provider: CommunicationProviderId;
    accountId: string;
    recipient: string;
    body: string;
    subject?: string;
    conversationId?: string;
    threadRef?: string;
    idempotencyKey?: string;
    templateName?: string;
    lastInboundTimestampMs?: number;
  }
): OutgoingMessageApproval {
  if (!opts.body.trim() || !opts.recipient.trim()) {
    throw new Error('Recipient and message body are required.');
  }
  const leak = checkOutboundSensitiveLeak(opts.body, opts.subject);
  if (leak.blocked) {
    throw new Error(leak.reason || 'Outbound message blocked by sensitive data shield.');
  }
  const store = loadOwnerCommStore(ownerId);
  const idempotencyKey =
    opts.idempotencyKey?.trim() ||
    `idem_${crypto.createHash('sha256').update(`${ownerId}:${opts.provider}:${opts.accountId}:${opts.recipient}:${opts.subject || ''}:${opts.body}`).digest('hex').slice(0, 20)}`;

  // Return existing pending/sent approval if same idempotency key already queued
  const dup = [...store.approvals, ...store.sentHistory].find((a) => a.idempotencyKey === idempotencyKey);
  if (dup) return dup;

  if (opts.provider === 'whatsapp') {
    const targetAcc = store.accounts.find((a) => a.accountId === opts.accountId);
    if (targetAcc?.whatsappMode !== 'personal_companion') {
      const win = checkWhatsAppSendWindow({
        lastInboundTimestampMs: opts.lastInboundTimestampMs,
        templateName: opts.templateName,
      });
      if (!win.allowed) {
        throw new Error(win.reason);
      }
    }
  }

  const now = Date.now();
  const approval: OutgoingMessageApproval = {
    approvalId: `appr_${crypto.randomBytes(6).toString('hex')}_${now}`,
    ownerId,
    idempotencyKey,
    provider: opts.provider,
    accountId: opts.accountId,
    conversationId: opts.conversationId,
    threadRef: opts.threadRef,
    recipient: opts.recipient.trim(),
    subject: opts.subject?.trim(),
    body: opts.body.trim(),
    templateName: opts.templateName?.trim(),
    lastInboundTimestampMs: opts.lastInboundTimestampMs,
    status: 'pending_approval',
    attempts: 0,
    createdAtMs: now,
    updatedAtMs: now,
  };
  store.approvals.push(approval);
  saveOwnerCommStore(store);
  return approval;
}

export function editOutgoingApprovalDraft(
  ownerId: string,
  approvalId: string,
  patch: { recipient?: string; subject?: string; body?: string; templateName?: string }
): OutgoingMessageApproval {
  const store = loadOwnerCommStore(ownerId);
  const item = store.approvals.find((a) => a.approvalId === approvalId);
  if (!item) throw new Error('Approval draft not found.');
  if (item.status !== 'pending_approval') {
    throw new Error(`Cannot edit draft in status "${item.status}".`);
  }
  const nextSubject = typeof patch.subject === 'string' ? patch.subject.trim() : item.subject;
  const nextBody = typeof patch.body === 'string' && patch.body.trim() ? patch.body.trim() : item.body;
  const leak = checkOutboundSensitiveLeak(nextBody, nextSubject);
  if (leak.blocked) {
    throw new Error(leak.reason || 'Updated draft blocked by sensitive data shield.');
  }
  if (typeof patch.recipient === 'string' && patch.recipient.trim()) item.recipient = patch.recipient.trim();
  if (typeof patch.subject === 'string') item.subject = nextSubject;
  if (typeof patch.body === 'string' && patch.body.trim()) item.body = nextBody;
  if (typeof patch.templateName === 'string') item.templateName = patch.templateName.trim();
  item.updatedAtMs = Date.now();
  saveOwnerCommStore(store);
  return item;
}

export function rejectOutgoingApproval(ownerId: string, approvalId: string, reason?: string): OutgoingMessageApproval {
  const store = loadOwnerCommStore(ownerId);
  const item = store.approvals.find((a) => a.approvalId === approvalId);
  if (!item) throw new Error('Approval draft not found.');
  if (item.status !== 'pending_approval') {
    throw new Error(`Cannot reject draft in status "${item.status}".`);
  }
  item.status = 'rejected';
  item.lastError = reason ? String(reason).slice(0, 200) : 'Rejected by user.';
  item.updatedAtMs = Date.now();
  saveOwnerCommStore(store);
  return item;
}

export interface SendAdapterExecutor {
  send(item: OutgoingMessageApproval): Promise<{ ok: boolean; providerMessageId?: string; error?: string; simulated?: boolean }>;
}

/**
 * Default real HTTP send adapter for Gmail (requires Bearer OAuth token),
 * Telegram Bot API (requires TELEGRAM_BOT_TOKEN), and WhatsApp Business Cloud API.
 */
export function createLiveCommSendExecutor(opts?: {
  gmailAccessToken?: string;
  telegramBotToken?: string;
  whatsappAccessToken?: string;
  whatsappPhoneNumberId?: string;
}): SendAdapterExecutor {
  return {
    async send(item) {
      if (item.provider === 'gmail') {
        if (!opts?.gmailAccessToken) {
          return { ok: false, error: 'Gmail OAuth access token with gmail.send scope is required.' };
        }
        const rawLines = [
          `To: ${item.recipient}`,
          `Subject: ${item.subject || '(no subject)'}`,
          'Content-Type: text/plain; charset="UTF-8"',
          '',
          item.body,
        ];
        const rawEncoded = Buffer.from(rawLines.join('\r\n'), 'utf8').toString('base64url');
        const resp = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${opts.gmailAccessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            raw: rawEncoded,
            ...(item.threadRef ? { threadId: item.threadRef } : {}),
          }),
        });
        if (!resp.ok) {
          return { ok: false, error: `Gmail API send failed (${resp.status}).` };
        }
        const json = (await resp.json().catch(() => ({}))) as { id?: string };
        return { ok: true, providerMessageId: json.id || `gmail_${Date.now()}` };
      }

      if (item.provider === 'telegram') {
        const token = opts?.telegramBotToken || String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
        if (!token) {
          return { ok: false, error: 'TELEGRAM_BOT_TOKEN is not configured on the server.' };
        }
        const resp = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: item.recipient, text: item.body }),
        });
        if (!resp.ok) {
          return { ok: false, error: `Telegram Bot API send failed (${resp.status}).` };
        }
        const json = (await resp.json().catch(() => ({}))) as { result?: { message_id?: number } };
        return { ok: true, providerMessageId: String(json.result?.message_id ?? Date.now()) };
      }

      if (item.provider === 'whatsapp') {
        const waToken = opts?.whatsappAccessToken || String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
        const phoneId = opts?.whatsappPhoneNumberId || String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
        if (!waToken || !phoneId) {
          return { ok: false, error: 'WhatsApp Business Cloud API credentials (WHATSAPP_ACCESS_TOKEN / WHATSAPP_PHONE_NUMBER_ID) are not configured.' };
        }
        const payload = item.templateName
          ? {
              messaging_product: 'whatsapp',
              to: item.recipient,
              type: 'template',
              template: { name: item.templateName, language: { code: 'en_US' } },
            }
          : {
              messaging_product: 'whatsapp',
              to: item.recipient,
              type: 'text',
              text: { body: item.body },
            };
        const resp = await fetch(`https://graph.facebook.com/v21.0/${encodeURIComponent(phoneId)}/messages`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${waToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) {
          return { ok: false, error: `WhatsApp Cloud API send failed (${resp.status}).` };
        }
        const json = (await resp.json().catch(() => ({}))) as { messages?: Array<{ id?: string }> };
        return { ok: true, providerMessageId: json.messages?.[0]?.id || `wa_${Date.now()}` };
      }

      return { ok: false, error: `Unsupported provider: ${item.provider}` };
    },
  };
}

/**
 * Executes an explicitly approved outgoing message with strict idempotency protection
 * to prevent duplicate sends across retries or timeouts.
 */
export async function executeApprovedMessage(
  approvalId: string,
  ownerId: string,
  opts: {
    explicitUserConfirmed: boolean;
    executor?: SendAdapterExecutor;
    gmailAccessToken?: string;
  }
): Promise<{ ok: boolean; status: string; providerMessageId?: string; duplicatePrevented?: boolean; error?: string; simulated?: boolean }> {
  if (!ownerId || !ownerId.trim()) throw new Error('Unauthorized approval execution.');
  if (!opts.explicitUserConfirmed) {
    return {
      ok: false,
      status: 'pending_approval',
      error: 'Explicit user confirmation is required before sending any outgoing message.',
    };
  }

  const store = loadOwnerCommStore(ownerId);
  const item = store.approvals.find((a) => a.approvalId === approvalId);
  if (!item) {
    const alreadySent = store.sentHistory.find((h) => h.approvalId === approvalId);
    if (alreadySent) {
      return {
        ok: true,
        status: 'sent',
        providerMessageId: alreadySent.providerMessageId,
        duplicatePrevented: true,
      };
    }
    return { ok: false, status: 'not_found', error: 'Approval item not found.' };
  }

  // Idempotency guard
  if (item.status === 'sent' || store.processedIdempotencyKeys.includes(item.idempotencyKey)) {
    return {
      ok: true,
      status: 'sent',
      providerMessageId: item.providerMessageId,
      duplicatePrevented: true,
    };
  }

  if (item.status !== 'pending_approval') {
    return { ok: false, status: item.status, error: `Approval status is already "${item.status}".` };
  }

  // Ensure account is still active (immediate revocation check)
  const acc = store.accounts.find((a) => a.accountId === item.accountId);
  if (acc && acc.status !== 'connected') {
    item.status = 'failed';
    item.lastError = 'Connected account is revoked or disconnected.';
    item.updatedAtMs = Date.now();
    saveOwnerCommStore(store);
    return { ok: false, status: 'failed', error: item.lastError };
  }

  if (item.provider === 'whatsapp' && acc?.whatsappMode !== 'personal_companion') {
    const win = checkWhatsAppSendWindow({
      lastInboundTimestampMs: item.lastInboundTimestampMs,
      templateName: item.templateName,
    });
    if (!win.allowed) {
      item.status = 'failed';
      item.lastError = win.reason;
      item.updatedAtMs = Date.now();
      saveOwnerCommStore(store);
      return { ok: false, status: 'failed', error: win.reason };
    }
  }

  const leak = checkOutboundSensitiveLeak(item.body, item.subject);
  if (leak.blocked) {
    item.status = 'failed';
    item.lastError = leak.reason || 'Outbound message blocked by sensitive data shield.';
    item.updatedAtMs = Date.now();
    saveOwnerCommStore(store);
    return { ok: false, status: 'failed', error: item.lastError };
  }

  item.attempts += 1;
  const executor = opts.executor || createLiveCommSendExecutor({
    gmailAccessToken: opts.gmailAccessToken,
    whatsappPhoneNumberId: acc?.whatsappPhoneNumberId,
  });

  const sendRes = await executor.send(item);
  const now = Date.now();
  item.updatedAtMs = now;
  if (sendRes.ok) {
    item.status = 'sent';
    item.providerMessageId = sendRes.providerMessageId;
    item.sentAtMs = now;
    store.processedIdempotencyKeys.push(item.idempotencyKey);
    if (store.processedIdempotencyKeys.length > 500) store.processedIdempotencyKeys.shift();
    store.sentHistory.push({ ...item });
    store.approvals = store.approvals.filter((a) => a.approvalId !== item.approvalId);
    saveOwnerCommStore(store);
    return { ok: true, status: 'sent', providerMessageId: sendRes.providerMessageId, simulated: sendRes.simulated };
  }

  item.status = 'failed';
  item.lastError = sendRes.error || 'Provider send failed.';
  saveOwnerCommStore(store);
  return { ok: false, status: 'failed', error: item.lastError, simulated: sendRes.simulated };
}

/**
 * Natural language command parser for communication tasks.
 * Resolves provider, intent, recipient/query, and explicitly asks clarification when ambiguous.
 */
export function parseCommunicationCommand(
  ownerId: string,
  commandText: string
): {
  intent: 'read_unread' | 'summarize' | 'draft_reply' | 'send' | 'unknown';
  provider: CommunicationProviderId | null;
  recipient?: string;
  needsClarification: boolean;
  clarificationPrompt?: string;
} {
  const text = String(commandText || '').trim();
  const lower = text.toLowerCase();
  const store = loadOwnerCommStore(ownerId);

  let provider: CommunicationProviderId | null = null;
  if (/\b(gmail|email|mail)\b/.test(lower)) provider = 'gmail';
  else if (/\b(telegram|tg)\b/.test(lower)) provider = 'telegram';
  else if (/\b(whatsapp|wa)\b/.test(lower)) provider = 'whatsapp';

  const activeProviders = [...new Set(store.accounts.filter((a) => a.status === 'connected').map((a) => a.provider))];

  if (/\b(summarize|summary|brief)\b/.test(lower)) {
    return { intent: 'summarize', provider, needsClarification: false };
  }
  if (/\b(unread|check|read|show|list)\b/.test(lower) && /\b(message|messages|inbox|email|emails|mail)\b/.test(lower)) {
    return { intent: 'read_unread', provider, needsClarification: false };
  }
  if (/\b(draft|reply|write|compose)\b/.test(lower)) {
    const toMatch = text.match(/\bto\s+([^\s,;]+@[^\s,;]+|@[a-z0-9_]+|\+?\d{7,15}|[A-Za-z][A-Za-z0-9 ._-]{1,32})/i);
    if (!provider && activeProviders.length > 1) {
      return {
        intent: 'draft_reply',
        provider: null,
        recipient: toMatch?.[1]?.trim(),
        needsClarification: true,
        clarificationPrompt: `Which connected service should I use: ${activeProviders.join(', ')}?`,
      };
    }
    return {
      intent: 'draft_reply',
      provider: provider || activeProviders[0] || null,
      recipient: toMatch?.[1]?.trim(),
      needsClarification: !toMatch,
      clarificationPrompt: !toMatch ? 'Who should I draft this message to?' : undefined,
    };
  }
  if (/\b(send|message|text)\b/.test(lower)) {
    const toMatch = text.match(/\b(?:send|message|text)\s+(?:to\s+)?([^\s,;]+@[^\s,;]+|@[a-z0-9_]+|\+?\d{7,15})/i);
    if (!provider) {
      return {
        intent: 'send',
        provider: null,
        recipient: toMatch?.[1]?.trim(),
        needsClarification: true,
        clarificationPrompt: 'Please specify whether to send via Gmail, Telegram, or WhatsApp Business. I will always ask for approval before sending.',
      };
    }
    return {
      intent: 'send',
      provider,
      recipient: toMatch?.[1]?.trim(),
      needsClarification: !toMatch,
      clarificationPrompt: !toMatch ? `Who should receive the ${provider} draft?` : undefined,
    };
  }
  return {
    intent: 'unknown',
    provider,
    needsClarification: true,
    clarificationPrompt: 'Did you want to check unread messages, summarize your inbox, or draft a reply?',
  };
}

export function getCommMessageById(
  ownerId: string,
  provider: CommunicationProviderId,
  messageId: string
): CommunicationMessage | null {
  const store = loadOwnerCommStore(ownerId);
  return store.messages.find((m) => m.provider === provider && m.id === messageId) ?? null;
}

export function getCommProviderEnvStatus(): {
  telegramConfigured: boolean;
  whatsappConfigured: boolean;
  whatsappWebhookConfigured: boolean;
} {
  return {
    telegramConfigured: Boolean(String(process.env.TELEGRAM_BOT_TOKEN || '').trim()),
    whatsappConfigured: Boolean(
      String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim() &&
        String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim()
    ),
    whatsappWebhookConfigured: Boolean(
      String(process.env.WHATSAPP_APP_SECRET || '').trim() &&
        String(process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN || '').trim()
    ),
  };
}

function findOrCreateAccountForSync(
  ownerId: string,
  provider: CommunicationProviderId,
  handleOrEmail: string,
  displayName: string,
  scopes?: string[]
): ConnectedCommAccount {
  const store = loadOwnerCommStore(ownerId);
  const cleanHandle = handleOrEmail.trim().toLowerCase();
  const existing = store.accounts.find(
    (a) => a.provider === provider && a.status === 'connected' && (!cleanHandle || a.handleOrEmail.toLowerCase() === cleanHandle)
  );
  if (existing) {
    existing.lastSyncedAtMs = Date.now();
    saveOwnerCommStore(store);
    return existing;
  }
  const created = connectCommAccount({
    ownerId,
    provider,
    displayName,
    handleOrEmail: handleOrEmail.trim() || provider,
    scopes,
  });
  const nextStore = loadOwnerCommStore(ownerId);
  const saved = nextStore.accounts.find((a) => a.accountId === created.accountId);
  if (saved) {
    saved.lastSyncedAtMs = Date.now();
    saveOwnerCommStore(nextStore);
    return saved;
  }
  return created;
}

function decodeBase64UrlText(data?: string): string {
  if (!data) return '';
  try {
    return Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return '';
  }
}

interface GmailMimePart {
  mimeType?: string;
  filename?: string;
  body?: { data?: string; size?: number; attachmentId?: string };
  parts?: GmailMimePart[];
}

function extractGmailBodyAndAttachments(payload?: GmailMimePart): {
  bodyText: string;
  attachments: CommunicationAttachmentMeta[];
} {
  let bodyText = '';
  const attachments: CommunicationAttachmentMeta[] = [];

  const walk = (part?: GmailMimePart) => {
    if (!part) return;
    if (part.filename && part.filename.trim()) {
      attachments.push({
        id: String(part.body?.attachmentId || `att_${attachments.length}`),
        fileName: part.filename.trim().slice(0, 120),
        mimeType: String(part.mimeType || 'application/octet-stream'),
        sizeBytes: Number(part.body?.size || 0),
      });
      return;
    }
    if (part.mimeType === 'text/plain' && part.body?.data && !bodyText) {
      bodyText = decodeBase64UrlText(part.body.data);
    }
    if (Array.isArray(part.parts)) {
      for (const child of part.parts) walk(child);
    }
  };

  walk(payload);
  return { bodyText, attachments };
}

/**
 * Pulls recent Gmail inbox messages via the user's OAuth Bearer token.
 * Redacts OTPs/secrets/IDs BEFORE saving and records attachment metadata only (never file bytes).
 */
export async function syncGmailInboxMessages(
  ownerId: string,
  gmailAccessToken: string,
  maxResults = 15
): Promise<{ ok: boolean; syncedCount: number; account?: ConnectedCommAccount; error?: string; status?: number }> {
  const token = String(gmailAccessToken || '').trim();
  if (!token) {
    return { ok: false, syncedCount: 0, status: 401, error: 'Connect Google with Gmail access first.' };
  }
  const authHeaders = { Authorization: `Bearer ${token}` };

  const profileRes = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/profile', {
    headers: authHeaders,
  });
  if (!profileRes.ok) {
    return {
      ok: false,
      syncedCount: 0,
      status: profileRes.status,
      error:
        profileRes.status === 401 || profileRes.status === 403
          ? 'Gmail authorization expired or missing permission. Re-connect Google in Settings.'
          : `Gmail profile lookup failed (${profileRes.status}).`,
    };
  }
  const profile = (await profileRes.json().catch(() => ({}))) as { emailAddress?: string };
  const emailAddress = String(profile.emailAddress || '').trim() || 'Gmail';
  const account = findOrCreateAccountForSync(
    ownerId,
    'gmail',
    emailAddress,
    `Gmail (${emailAddress})`,
    [GMAIL_READ_SCOPE, 'https://www.googleapis.com/auth/gmail.compose']
  );

  const safeLimit = Math.max(1, Math.min(25, Math.round(maxResults)));
  const listRes = await fetch(
    `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=${safeLimit}&q=in:inbox`,
    { headers: authHeaders }
  );
  if (!listRes.ok) {
    return {
      ok: false,
      syncedCount: 0,
      status: listRes.status,
      error: `Gmail inbox list failed (${listRes.status}).`,
    };
  }
  const listJson = (await listRes.json().catch(() => ({}))) as { messages?: Array<{ id?: string; threadId?: string }> };
  const stubs = Array.isArray(listJson.messages) ? listJson.messages : [];

  let syncedCount = 0;
  for (const stub of stubs) {
    if (!stub.id) continue;
    const msgRes = await fetch(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages/${encodeURIComponent(stub.id)}?format=full`,
      { headers: authHeaders }
    );
    if (!msgRes.ok) continue;
    const detail = (await msgRes.json().catch(() => ({}))) as {
      id?: string;
      threadId?: string;
      snippet?: string;
      internalDate?: string;
      labelIds?: string[];
      payload?: GmailMimePart & { headers?: Array<{ name?: string; value?: string }> };
    };
    const headers = Array.isArray(detail.payload?.headers) ? detail.payload!.headers! : [];
    const headerVal = (name: string) =>
      headers.find((h) => String(h.name || '').toLowerCase() === name.toLowerCase())?.value || '';

    const extracted = extractGmailBodyAndAttachments(detail.payload);
    const rawText = (extracted.bodyText || detail.snippet || '').slice(0, 4000);
    ingestNormalizedMessage(ownerId, {
      id: String(detail.id || stub.id),
      provider: 'gmail',
      accountId: account.accountId,
      conversationId: String(detail.threadId || stub.threadId || stub.id),
      threadRef: String(detail.threadId || stub.threadId || ''),
      sender: headerVal('From') || 'Unknown sender',
      recipient: headerVal('To') || emailAddress,
      subject: headerVal('Subject') || '(no subject)',
      text: rawText,
      timestampMs: Number(detail.internalDate) || Date.now(),
      unread: Array.isArray(detail.labelIds) ? detail.labelIds.includes('UNREAD') : true,
      attachments: extracted.attachments,
    });
    syncedCount += 1;
  }

  return { ok: true, syncedCount, account };
}

/**
 * Pulls recent Telegram Bot updates using server-side TELEGRAM_BOT_TOKEN.
 * Records document metadata only and redacts OTPs/secrets before storage.
 */
export async function syncTelegramBotUpdates(
  ownerId: string,
  tokenOverride?: string
): Promise<{ ok: boolean; syncedCount: number; account?: ConnectedCommAccount; error?: string; status?: number }> {
  const token = String(tokenOverride || process.env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!token) {
    return {
      ok: false,
      syncedCount: 0,
      status: 503,
      error: 'TELEGRAM_BOT_TOKEN is not configured on the server yet.',
    };
  }

  const meRes = await fetch(`https://api.telegram.org/bot${encodeURIComponent(token)}/getMe`);
  if (!meRes.ok) {
    return { ok: false, syncedCount: 0, status: meRes.status, error: `Telegram Bot API auth failed (${meRes.status}).` };
  }
  const meJson = (await meRes.json().catch(() => ({}))) as { result?: { username?: string; first_name?: string } };
  const botHandle = meJson.result?.username ? `@${meJson.result.username}` : 'telegram_bot';
  const account = findOrCreateAccountForSync(
    ownerId,
    'telegram',
    botHandle,
    meJson.result?.first_name ? `${meJson.result.first_name} (${botHandle})` : botHandle
  );

  const updatesRes = await fetch(
    `https://api.telegram.org/bot${encodeURIComponent(token)}/getUpdates?limit=25`
  );
  if (!updatesRes.ok) {
    return { ok: false, syncedCount: 0, status: updatesRes.status, error: `Telegram getUpdates failed (${updatesRes.status}).` };
  }
  const updatesJson = (await updatesRes.json().catch(() => ({}))) as {
    result?: Array<{
      update_id?: number;
      message?: {
        message_id?: number;
        date?: number;
        text?: string;
        caption?: string;
        from?: { username?: string; first_name?: string; last_name?: string; id?: number };
        chat?: { id?: number; title?: string; username?: string };
        document?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
      };
      business_message?: {
        message_id?: number;
        date?: number;
        text?: string;
        caption?: string;
        from?: { username?: string; first_name?: string; last_name?: string; id?: number };
        chat?: { id?: number; title?: string; username?: string };
        document?: { file_id?: string; file_name?: string; mime_type?: string; file_size?: number };
      };
    }>;
  };
  const updates = Array.isArray(updatesJson.result) ? updatesJson.result : [];

  let syncedCount = 0;
  for (const upd of updates) {
    const m = upd.business_message || upd.message;
    if (!m || !m.chat?.id) continue;
    const senderName =
      m.from?.username
        ? `@${m.from.username}`
        : [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') || String(m.from?.id || 'Unknown');
    const attachments: CommunicationAttachmentMeta[] = m.document
      ? [
          {
            id: String(m.document.file_id || upd.update_id || Date.now()),
            fileName: String(m.document.file_name || 'telegram_document').slice(0, 120),
            mimeType: String(m.document.mime_type || 'application/octet-stream'),
            sizeBytes: Number(m.document.file_size || 0),
          },
        ]
      : [];
    const text = String(m.text || m.caption || (m.document ? `[Document attached: ${m.document.file_name || 'file'}]` : '')).slice(0, 4000);
    if (!text && attachments.length === 0) continue;

    ingestNormalizedMessage(ownerId, {
      id: `${m.chat.id}_${m.message_id ?? upd.update_id ?? Date.now()}`,
      provider: 'telegram',
      accountId: account.accountId,
      conversationId: String(m.chat.id),
      sender: senderName,
      recipient: botHandle,
      text,
      timestampMs: m.date ? m.date * 1000 : Date.now(),
      unread: true,
      attachments,
    });
    syncedCount += 1;
  }

  return { ok: true, syncedCount, account };
}

function findOwnersByWhatsAppPhoneId(phoneNumberId: string): Array<{ ownerId: string; account: ConnectedCommAccount }> {
  ensureCommStore();
  const matches: Array<{ ownerId: string; account: ConnectedCommAccount }> = [];
  if (!phoneNumberId.trim()) return matches;
  try {
    const files = fs.readdirSync(STORAGE_DIR);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.resolve(STORAGE_DIR, file);
      const parsed = JSON.parse(fs.readFileSync(fullPath, 'utf-8')) as OwnerCommStore;
      if (!parsed?.ownerId || !Array.isArray(parsed.accounts)) continue;
      const acc = parsed.accounts.find(
        (a) =>
          a.provider === 'whatsapp' &&
          a.status === 'connected' &&
          a.whatsappPhoneNumberId === phoneNumberId.trim()
      );
      if (acc) matches.push({ ownerId: parsed.ownerId, account: acc });
    }
  } catch {
    // ignore corrupt files
  }
  return matches;
}

/**
 * Ingests verified Meta WhatsApp Business webhook events into matching connected owner inboxes.
 * Redacts OTPs/secrets before storage and never downloads document bytes.
 */
export function ingestWhatsAppWebhookPayload(payload: unknown): number {
  const root = payload as {
    entry?: Array<{
      changes?: Array<{
        value?: {
          metadata?: { phone_number_id?: string; display_phone_number?: string };
          contacts?: Array<{ wa_id?: string; profile?: { name?: string } }>;
          messages?: Array<{
            id?: string;
            from?: string;
            timestamp?: string;
            type?: string;
            text?: { body?: string };
            document?: { id?: string; filename?: string; mime_type?: string; caption?: string };
            image?: { id?: string; mime_type?: string; caption?: string };
          }>;
        };
      }>;
    }>;
  };
  let ingested = 0;
  for (const entry of root?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value;
      const phoneNumberId = String(value?.metadata?.phone_number_id || '').trim();
      if (!phoneNumberId || !Array.isArray(value?.messages) || value.messages.length === 0) continue;
      const owners = findOwnersByWhatsAppPhoneId(phoneNumberId);
      if (owners.length === 0) continue;

      for (const msg of value.messages) {
        if (!msg.id || !msg.from) continue;
        const contactName = value.contacts?.find((c) => c.wa_id === msg.from)?.profile?.name;
        const sender = contactName ? `${contactName} (${msg.from})` : msg.from;
        const attachments: CommunicationAttachmentMeta[] = [];
        let bodyText = '';
        if (msg.text?.body) {
          bodyText = msg.text.body;
        } else if (msg.document) {
          const fname = String(msg.document.filename || 'whatsapp_document').slice(0, 120);
          attachments.push({
            id: String(msg.document.id || msg.id),
            fileName: fname,
            mimeType: String(msg.document.mime_type || 'application/octet-stream'),
            sizeBytes: 0,
          });
          bodyText = msg.document.caption || `[Document attached: ${fname}]`;
        } else if (msg.image) {
          bodyText = msg.image.caption || '[Image attachment]';
        } else {
          bodyText = `[${msg.type || 'message'}]`;
        }
        const tsMs = msg.timestamp ? Number(msg.timestamp) * 1000 : Date.now();
        for (const { ownerId, account } of owners) {
          ingestNormalizedMessage(ownerId, {
            id: String(msg.id),
            provider: 'whatsapp',
            accountId: account.accountId,
            conversationId: String(msg.from),
            sender,
            recipient: String(value.metadata?.display_phone_number || account.handleOrEmail),
            text: bodyText.slice(0, 4000),
            timestampMs: Number.isFinite(tsMs) ? tsMs : Date.now(),
            unread: true,
            attachments,
          });
          ingested += 1;
        }
      }
    }
  }
  return ingested;
}

/**
 * Builds a validated official WhatsApp deep link (https://wa.me/<digits>?text=...)
 * for personal WhatsApp companion handoff after strict outbound DLP checks.
 */
export function buildSafeWhatsAppCompanionLink(
  phoneRaw: string,
  text?: string
): { ok: boolean; url?: string; error?: string } {
  const digits = String(phoneRaw || '').replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return {
      ok: false,
      error: 'Enter a valid international phone number (7 to 15 digits, including country code).',
    };
  }
  const cleanText = String(text || '').trim().slice(0, 1500);
  if (cleanText) {
    const leak = checkOutboundSensitiveLeak(cleanText);
    if (leak.blocked) {
      return {
        ok: false,
        error: leak.reason || 'Message blocked by sensitive data shield.',
      };
    }
  }
  const url = cleanText
    ? `https://wa.me/${digits}?text=${encodeURIComponent(cleanText)}`
    : `https://wa.me/${digits}`;
  return { ok: true, url };
}
