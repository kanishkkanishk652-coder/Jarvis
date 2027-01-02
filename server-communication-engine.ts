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
  const combined = `${opts?.subject || ''}\n${text || ''}`;
  const lower = combined.toLowerCase();
  const injectionDetected = INJECTION_PATTERNS.some((re) => re.test(combined));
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
}): ConnectedCommAccount {
  const store = loadOwnerCommStore(opts.ownerId);
  const scopes =
    opts.provider === 'gmail'
      ? (opts.scopes?.length ? opts.scopes : [GMAIL_READ_SCOPE, GMAIL_SEND_SCOPE]).filter(
          (s) => !s.includes('mail.google.com') && !s.toLowerCase().includes('delete')
        )
      : opts.scopes || [];

  const accountId = `acc_${opts.provider}_${crypto.randomBytes(5).toString('hex')}`;
  const account: ConnectedCommAccount = {
    accountId,
    provider: opts.provider,
    displayName: String(opts.displayName || opts.provider).trim().slice(0, 80),
    handleOrEmail: String(opts.handleOrEmail || '').trim().slice(0, 120),
    scopes,
    connectedAtMs: Date.now(),
    status: 'connected',
    limitationNotice: PROVIDER_LIMITATION_NOTICES[opts.provider],
    whatsappPhoneNumberId: opts.whatsappPhoneNumberId?.trim() || undefined,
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
  const intel = classifyMessageIntelligence(raw.text, {
    sender: raw.sender,
    subject: raw.subject,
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
    subject: raw.subject,
    text: raw.text,
    sanitizedTextForAi: intel.sanitizedTextForAi,
    timestampMs: raw.timestampMs ?? Date.now(),
    unread: raw.unread ?? true,
    attachments: Array.isArray(raw.attachments) ? raw.attachments : [],
    permissions: Array.isArray(raw.permissions) ? raw.permissions : ['read', 'draft_reply'],
    syncStatus: 'synced',
    importance: intel.importance,
    importanceReason: intel.reason,
    extractedDeadline: intel.extractedDeadline,
    promptInjectionDetected: intel.injectionDetected,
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
  const store = loadOwnerCommStore(ownerId);
  const idempotencyKey =
    opts.idempotencyKey?.trim() ||
    `idem_${crypto.createHash('sha256').update(`${ownerId}:${opts.provider}:${opts.accountId}:${opts.recipient}:${opts.subject || ''}:${opts.body}`).digest('hex').slice(0, 20)}`;

  // Return existing pending/sent approval if same idempotency key already queued
  const dup = [...store.approvals, ...store.sentHistory].find((a) => a.idempotencyKey === idempotencyKey);
  if (dup) return dup;

  if (opts.provider === 'whatsapp') {
    const win = checkWhatsAppSendWindow({
      lastInboundTimestampMs: opts.lastInboundTimestampMs,
      templateName: opts.templateName,
    });
    if (!win.allowed) {
      throw new Error(win.reason);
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
  if (typeof patch.recipient === 'string' && patch.recipient.trim()) item.recipient = patch.recipient.trim();
  if (typeof patch.subject === 'string') item.subject = patch.subject.trim();
  if (typeof patch.body === 'string' && patch.body.trim()) item.body = patch.body.trim();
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

  if (item.provider === 'whatsapp') {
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
