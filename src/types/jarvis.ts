export type BriefingTab = 'schedule' | 'comms';
export type TaskFilter = 'all' | 'open' | 'done';
export type CaptureMode = 'Wake "Jarvis"' | 'Push-to-Talk' | 'Whisper Mode';
export type NavSection =
  | 'overview'
  | 'assistant'
  | 'computer-control'
  | 'devices'
  | 'social-studio'
  | 'workspace'
  | 'communication'
  | 'automation'
  | 'notifications'
  | 'settings';
export type TtsVoiceName = 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
export type AssistantPersonaId = 'jarvis' | 'ultron' | 'friday' | 'kanishk';
export type HumorStyle = 'classic' | 'witty' | 'sarcastic' | 'playful';
export type JarvisLanguageCode =
  | 'en-US'
  | 'en-IN'
  | 'en-GB'
  | 'hi-IN'
  | 'hinglish'
  | 'es-ES'
  | 'fr-FR'
  | 'de-DE'
  | 'ja-JP'
  | 'ko-KR'
  | 'pt-BR'
  | 'ar-SA'
  | 'zh-CN';

export interface ScheduleItem {
  id: string;
  title: string;
  subtitle: string;
  time: string;
  highlighted?: boolean;
  agenda?: string[];
  attendees?: string[];
  location?: string;
  htmlLink?: string;
  startIso?: string;
}

export interface CommItem {
  id: string;
  threadId?: string;
  sender: string;
  senderEmail?: string;
  subject?: string;
  timestamp: string;
  message: string;
  unread: boolean;
}

export interface GmailDraftItem {
  draftId: string;
  messageId?: string;
  threadId?: string;
  to: string;
  recipientName: string;
  subject: string;
  body: string;
  snippet: string;
  updatedLabel: string;
}

export interface TaskItem {
  id: string;
  title: string;
  status: 'open' | 'done';
  tag: string;
}

export interface SearchCitation {
  title: string;
  url: string;
  domain?: string;
}

export interface LocationPrefs {
  defaultCity: string;
  defaultTimezone: string;
}

export type TextProviderId =
  | 'gemini'
  | 'openrouter'
  | 'groq'
  | 'openai'
  | 'anthropic'
  | 'ollama';

export type SearchProviderId =
  | 'google_search'
  | 'tavily'
  | 'serper'
  | 'openrouter_online';

export type KeySlotId =
  | 'gemini'
  | 'openrouter'
  | 'groq'
  | 'openai'
  | 'anthropic'
  | 'tavily'
  | 'serper';

export type ProviderHealthState =
  | 'connected'
  | 'unverified'
  | 'missing'
  | 'rate-limited'
  | 'error';

export interface ModelCapabilities {
  provider: TextProviderId;
  model: string;
  supportsTools: boolean;
  supportsJsonMode: boolean;
  supportsVision: boolean;
  supportsStreaming: boolean;
  isFree: boolean;
  isAutoRouter: boolean;
  contextWindow: number;
  speedTier: 'fast' | 'balanced' | 'slow';
  reasoningTier: 'basic' | 'standard' | 'strong';
  notes?: string;
}

export interface OpenRouterCatalogEntry {
  id: string;
  label: string;
  isFree: boolean;
  isAutoRouter?: boolean;
  capabilities: Pick<
    ModelCapabilities,
    'supportsTools' | 'supportsJsonMode' | 'supportsVision' | 'supportsStreaming' | 'contextWindow' | 'speedTier' | 'reasoningTier'
  >;
  note?: string;
}

export interface ProviderDiagnosticsSnapshot {
  provider: TextProviderId;
  model: string;
  lastSuccessfulTest: number | null;
  lastTestOk: boolean | null;
  lastError: string | null;
  lastErrorKind: string | null;
  lastErrorAt: number | null;
  avgResponseMs: number;
  lastLatencyMs: number;
  lastTtftMs: number | null;
  totalRequests: number;
  failedRequests: number;
  emptyResponses: number;
  rateLimitEvents: number;
  inputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  cachedTokens?: number;
  actualTokenRequests: number;
  estimatedTokenRequests: number;
  lastReturnedModel: string | null;
  lastReturnedProvider: string | null;
}

export interface TelemetrySummary {
  activeProvider: TextProviderId | null;
  activeModel: string | null;
  session: {
    startedAt: number;
    totalRequests: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens?: number;
    actualUsageRequests: number;
    estimatedUsageRequests: number;
    avgLatencyMs: number;
    lastTtftMs: number | null;
    failedRequests: number;
    emptyResponses: number;
    rateLimitEvents: number;
    providerSwitches: number;
    desktopTaskRuns: number;
    totalAiCallsForDesktop: number;
    avgAiCallsPerDesktopTask: number;
    estimatedTokensSaved: number;
  };
  historical: {
    totalRequests: number;
    inputTokens: number;
    outputTokens: number;
    reasoningTokens: number;
    cachedTokens?: number;
    failedRequests: number;
    emptyResponses: number;
    rateLimitEvents: number;
    providerSwitches: number;
    desktopTaskRuns: number;
    totalAiCallsForDesktop: number;
    updatedAt: number;
  };
  providers: ProviderDiagnosticsSnapshot[];
  recentEvents: Array<{
    ts: number;
    kind: 'ok' | 'retry' | 'switch' | 'error' | 'empty' | 'rate_limit';
    provider: TextProviderId;
    model: string;
    detail: string;
    latencyMs?: number;
  }>;
}

export interface ProviderSlotPublicStatus {
  slot: KeySlotId | 'ollama';
  label: string;
  configured: boolean;
  status: ProviderHealthState;
  source: 'vault' | 'account' | 'session' | 'env' | 'none';
  maskedKey: string | null;
  model: string;
  defaultModel: string;
  baseUrl?: string;
  lastError?: string;
  lastErrorKind?: string | null;
  lastSuccessfulTest?: number | null;
  avgResponseMs?: number;
  lastReturnedModel?: string | null;
  rateLimitedUntil?: number;
  capabilities?: ModelCapabilities;
  note?: string;
}

export interface PublicProvidersStatus {
  vaultMode: 'local-encrypted' | 'account-encrypted' | 'session-isolated';
  activeTextProvider: TextProviderId | 'auto';
  secondaryTextProvider?: TextProviderId | 'none';
  tertiaryTextProvider?: TextProviderId | 'none';
  freeOnlyMode?: boolean;
  effectiveTextProvider: TextProviderId | null;
  effectiveTextModel: string | null;
  aiConfigured: boolean;
  geminiLiveReady: boolean;
  geminiStatus: ProviderHealthState;
  openRouterOnlineEnabled: boolean;
  openRouterOnlineWarning?: string;
  webSearchConfigured: boolean;
  webSearchProviders: SearchProviderId[];
  webSearchProvider: SearchProviderId | null;
  envFallbackAllowed: boolean;
  providers: ProviderSlotPublicStatus[];
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  source?: 'voice' | 'text' | 'system';
  ctaLabel?: string;
  ctaAction?: 'open-review-brief';
  actionsApplied?: string[];
  sources?: SearchCitation[];
  groundedAt?: string;
  webSearched?: boolean;
  searchProvider?: SearchProviderId | null;
}

export interface VoiceGestureConfig {
  captureMode: CaptureMode;
  micSensitivity: number;
  palmWaveMute: boolean;
  airPinchScroll: boolean;
  gazeToWake: boolean;
  spokenReplies: boolean;
  persona: AssistantPersonaId;
  voiceName: TtsVoiceName;
  language: JarvisLanguageCode;
  humorStyle: HumorStyle;
  customVoiceStyle: string;
  customGreeting: string;
}

export interface NotificationItem {
  id: string;
  title: string;
  detail: string;
  time: string;
  read: boolean;
  tone: 'primary' | 'secondary' | 'tertiary';
}

export interface JarvisAction {
  name: string;
  args: Record<string, unknown>;
}

export interface EmailDraftPayload {
  draftId?: string;
  to: string;
  recipientName: string;
  subject: string;
  body: string;
  threadId?: string;
  savedInGmail?: boolean;
}

export type MistakeSeverity = 'high' | 'medium' | 'low';

export interface DocumentMistake {
  id: string;
  documentContext: string;
  issue: string;
  severity: MistakeSeverity;
  suggestedFix: string;
  timestamp: string;
  source: 'live-screen' | 'document-scan';
  location?: string;
}

export type WorkPlatform =
  | 'instagram'
  | 'youtube'
  | 'facebook'
  | 'linkedin'
  | 'x'
  | 'pinterest'
  | 'threads'
  | 'work';

export type SocialPlatform = Exclude<WorkPlatform, 'work'>;
export type WorkStatus = 'idea' | 'drafted' | 'ready' | 'published';

export type SocialAccountStatus =
  | 'connected'
  | 'disconnected'
  | 'expired'
  | 'pending_review';

export interface SocialAccount {
  id: string;
  platform: SocialPlatform;
  handle: string;
  displayName: string;
  status: SocialAccountStatus;
  externalAccountId?: string;
  profileUrl?: string;
  avatarUrl?: string;
  scopes?: string[];
  capabilities?: {
    canPublish?: boolean;
    canSchedule?: boolean;
    canReadAnalytics?: boolean;
    supportsVideo?: boolean;
    supportsCarousel?: boolean;
  };
  tokenExpiresAt?: string;
  connectedAt?: string;
  updatedAt?: string;
}

export type MediaAssetKind =
  | 'video'
  | 'image'
  | 'audio'
  | 'subtitle'
  | 'thumbnail'
  | 'document';

export type MediaAssetStorage =
  | 'local_indexeddb'
  | 'firebase_storage'
  | 'external_url';

export type MediaAssetRole =
  | 'original'
  | 'converted'
  | 'thumbnail'
  | 'cover'
  | 'subtitle'
  | 'generated';

export interface VideoMetadata {
  durationSec?: number;
  width?: number;
  height?: number;
  aspectRatio?: string;
  fps?: number;
  codec?: string;
  audioCodec?: string;
  bitrateKbps?: number;
  hasAudio?: boolean;
  fileFormat?: string;
  orientation?: 'portrait' | 'landscape' | 'square';
}

export interface VideoTechnicalValidation {
  passed: boolean;
  checkedAt: string;
  platform?: SocialPlatform;
  targetFormat?: string;
  errors: string[];
  warnings: string[];
  detected?: VideoMetadata;
  recommendedPreset?: string;
}

export interface MediaAsset {
  id: string;
  workItemId?: string;
  kind: MediaAssetKind;
  storage: MediaAssetStorage;
  assetRole?: MediaAssetRole;
  fileName: string;
  originalFileName?: string;
  mimeType: string;
  sizeBytes: number;
  storagePath?: string;
  downloadUrl?: string;
  localKey?: string;
  checksum?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  videoMetadata?: VideoMetadata;
  technicalValidation?: VideoTechnicalValidation;
  isDerivative?: boolean;
  sourceAssetId?: string;
  derivativeAssetIds?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface PlatformVariant {
  id: string;
  platform: WorkPlatform;
  format: string;
  title?: string;
  caption?: string;
  description?: string;
  tags?: string;
  hashtags?: string[];
  firstComment?: string;
  callToAction?: string;
  linkUrl?: string;
  status?: WorkStatus;
  scheduledAt?: string;
  mediaAssetIds?: string[];
  thumbnailAssetId?: string;
  subtitleAssetId?: string;
  validation?: VideoTechnicalValidation;
  externalPostId?: string;
  externalPostUrl?: string;
  updatedAt?: string;
}

export type PublishingJobStatus =
  | 'draft'
  | 'queued'
  | 'scheduled'
  | 'publishing'
  | 'published'
  | 'failed'
  | 'cancelled'
  | 'needs_approval';

export interface PublishingJob {
  id: string;
  workItemId?: string;
  platform: SocialPlatform;
  variantId?: string;
  connectedAccountId?: string;
  status: PublishingJobStatus;
  mode?: 'api' | 'assisted_bridge' | 'manual';
  scheduledAt?: string;
  startedAt?: string;
  completedAt?: string;
  attempts: number;
  maxAttempts?: number;
  lastError?: string;
  externalPostId?: string;
  externalPostUrl?: string;
  approvedAt?: string;
  idempotencyKey?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface SocialCampaign {
  id: string;
  name: string;
  description?: string;
  objective?: string;
  status: 'planning' | 'active' | 'paused' | 'completed';
  platforms: WorkPlatform[];
  workItemIds?: string[];
  startDate?: string;
  endDate?: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
}

export interface SocialAnalytics {
  id: string;
  workItemId?: string;
  platform: SocialPlatform;
  externalPostId?: string;
  period?: 'lifetime' | '24h' | '7d' | '30d' | 'custom';
  impressions?: number;
  reach?: number;
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  clicks?: number;
  watchTimeSec?: number;
  avgViewDurationSec?: number;
  engagementRate?: number;
  followerDelta?: number;
  capturedAt: string;
  source?: 'api' | 'manual';
}

export interface WorkItem {
  id: string;
  platform: WorkPlatform;
  format: string;
  title: string;
  content: string;
  tags: string;
  status: WorkStatus;
  updatedLabel?: string;
  mediaAssets?: MediaAsset[];
  platformVariants?: PlatformVariant[];
  publishingJobs?: PublishingJob[];
  connectedAccountId?: string;
  scheduledAt?: string;
  approvedAt?: string;
  publishedAt?: string;
  externalPostId?: string;
  externalPostUrl?: string;
  technicalValidation?: VideoTechnicalValidation;
  derivativeAssetIds?: string[];
  thumbnailAssetId?: string;
  subtitleAssetId?: string;
}

export interface BuiltWebsite {
  id: string;
  title: string;
  prompt: string;
  html: string;
  previousHtml?: string;
  updatedLabel?: string;
}

export type DesktopHandsMode = 'hands' | 'guide' | 'record' | 'workflows';
export type DesktopHandsRunPolicy = 'approve' | 'auto';
export type DesktopHandsSpeed = 'turbo' | 'fast' | 'precise';
export type DesktopHandsActionType =
  | 'click'
  | 'double_click'
  | 'right_click'
  | 'move'
  | 'drag'
  | 'type_text'
  | 'press_key'
  | 'hotkey'
  | 'scroll'
  | 'wait'
  | 'done';

export interface DesktopHandsAction {
  action: DesktopHandsActionType;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  targetLabel: string;
  text?: string;
  pressEnter?: boolean;
  key?: string;
  keys?: string[];
  deltaX?: number;
  deltaY?: number;
  waitMs?: number;
  reason: string;
  verifiedOnScreen?: string;
  spokenLine: string;
  requiresConfirmation: boolean;
  safetyReason?: string;
}

export interface DesktopHandsFrame {
  dataUrl: string;
  base64: string;
  mimeType: string;
  width: number;
  height: number;
  screenWidth: number;
  screenHeight: number;
  source: 'bridge' | 'display' | 'upload';
  capturedAt: number;
  halted?: boolean;
  haltReason?: string;
}

export type DesktopHandsStepStatus =
  | 'pending'
  | 'running'
  | 'done'
  | 'skipped'
  | 'error'
  | 'guided';

export type HybridExecutionMode = 'system' | 'browser' | 'uia' | 'vision';

export interface HybridBridgeCapabilities {
  system: boolean;
  browser: boolean;
  uia: boolean;
  vision: boolean;
  websocket: boolean;
}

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
  method: 'window_title' | 'dom_loaded' | 'file_exists' | 'process_running' | 'ui_element' | 'none';
  target?: string;
  expected?: string;
}

export interface StepRetryPolicy {
  maxRetries: number;
  backoffMs: number;
}

export type ExecutionModePhase =
  | 'idle'
  | 'learning'
  | 'planning'
  | 'executing'
  | 'verifying'
  | 'recovering'
  | 'completed'
  | 'failed'
  | 'stopped';

export interface ExecutionTelemetry {
  intentMs: number;
  skillLookupMs: number;
  paramExtractMs?: number;
  paramValidationMs?: number;
  batchBuildMs?: number;
  aiPlanMs: number;
  compileMs: number;
  dispatchMs?: number;
  totalPlanMs?: number;
  totalMs?: number;
  aiCalls?: number;
  recoveryAttempts?: number;
}

export interface HybridPlanStep {
  id: string;
  mode: HybridExecutionMode;
  action: string;
  targetLabel: string;
  app?: string;
  path?: string;
  url?: string;
  query?: string;
  engine?: string;
  selector?: string;
  windowTitle?: string;
  controlName?: string;
  controlType?: string;
  text?: string;
  key?: string;
  keys?: string[];
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  pressEnter?: boolean;
  focus?: boolean;
  deltaX?: number;
  deltaY?: number;
  delayBeforeMs?: number;
  waitMs?: number;
  timeoutMs?: number;
  group?: number;
  parallel?: boolean;
  dependsOn?: string[];
  checkpointHint?: string;
  expectedResult?: string;
  verification?: StepVerificationSpec;
  retryPolicy?: StepRetryPolicy;
  recoveryHints?: string[];
  reason?: string;
  redacted?: boolean;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  approved?: boolean;
  approvalToken?: string;
  approvalExpiresAt?: number;
  sensitiveWindow?: boolean;
}

export interface CompiledSkill {
  id: string;
  name: string;
  triggers: string[];
  aliases?: string[];
  description?: string;
  appRequirements?: string[];
  variables?: SkillVariableDef[];
  strategy: 'direct' | 'ui' | 'hybrid' | 'vision';
  steps: HybridPlanStep[];
  dependencies?: string[];
  expectedResults?: string[];
  verificationConditions?: StepVerificationSpec[];
  timeoutMs?: number;
  retryPolicy?: StepRetryPolicy;
  permissions?: string[];
  version?: number;
  source?: 'ai_compiled' | 'recorded' | 'manual' | 'fast_path' | 'migrated_workflow' | 'migrated_json';
  compiledCacheKey?: string;
  coordinateDependent?: boolean;
  referenceScreen?: { width: number; height: number };
  useCount: number;
  runCount?: number;
  successCount?: number;
  failureCount?: number;
  avgDurationMs?: number;
  lastRunAtMs?: number;
  lastSuccessAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface AmbiguousSkillCandidate {
  id: string;
  name: string;
  triggers: string[];
  confidence: number;
  source?: string;
}

export interface ExecutionHistoryEntry {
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
}

export interface HybridBatchPlan {
  strategy: 'direct' | 'ui' | 'hybrid' | 'vision';
  summary: string;
  spokenLine: string;
  steps: HybridPlanStep[];
  originalStepCount?: number;
  compressedStepCount?: number;
  planSource?: 'skill' | 'fast_path' | 'compiled_ai';
  routeType?: string;
  extractedVariables?: Record<string, string>;
  cacheKey?: string;
  coordinateDependent?: boolean;
  requiresConfirmation?: boolean;
  missingParameters?: string[];
  invalidParameters?: Array<{ name: string; reason: string }>;
  aiCalls?: number;
  fallbackUsed?: boolean;
  matchedSkillId?: string;
  matchedSkillName?: string;
  needsClarification?: boolean;
  ambiguousSkills?: AmbiguousSkillCandidate[];
  provider?: string;
  model?: string;
  telemetry?: ExecutionTelemetry;
}

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  type: string;
  active: boolean;
  attached: boolean;
}

export interface BrowserCdpStatus {
  state: 'disconnected' | 'connecting' | 'connected' | 'error';
  connected: boolean;
  authorized: boolean;
  endpoint?: string;
  browserName?: string;
  browserVersion?: string;
  protocolVersion?: string;
  activeTabId?: string;
  activeTabTitle?: string;
  activeTabUrl?: string;
  tabCount: number;
  tabs: BrowserTabInfo[];
  reconnectAttempts: number;
  lastError?: string;
  checkedAt: number;
}

export interface BrowserPerceptionEvent {
  type:
    | 'navigation_completed'
    | 'tab_created'
    | 'tab_closed'
    | 'page_loaded'
    | 'element_appeared'
    | 'element_disappeared'
    | 'browser_disconnected'
    | 'execution_failed'
    | 'connected';
  atMs: number;
  tabId?: string;
  url?: string;
  title?: string;
  selector?: string;
  message?: string;
}

export type PerceptionSource =
  | 'browser_cdp'
  | 'windows_uia'
  | 'bridge_input'
  | 'adaptive_engine'
  | 'vision_fallback'
  | 'system';

export type PerceptionEventType =
  | 'window_created'
  | 'window_closed'
  | 'window_focused'
  | 'window_title_changed'
  | 'uia_element_appeared'
  | 'uia_element_disappeared'
  | 'uia_element_changed'
  | 'browser_navigation_completed'
  | 'browser_tab_created'
  | 'browser_tab_closed'
  | 'browser_page_loaded'
  | 'browser_target_disconnected'
  | 'dialog_appeared'
  | 'active_app_changed'
  | 'user_input_detected'
  | 'screenshot_requested'
  | 'observation_invalidated';

export interface PerceptionEvent {
  id: string;
  timestamp: number;
  source: PerceptionSource;
  type: PerceptionEventType;
  category: string;
  ownerId: string;
  appContext?: string;
  windowOrTabId?: string;
  target?: string;
  confidence: number;
  taskId?: string;
  synthetic?: boolean;
  sensitiveWindow?: boolean;
}

export interface PerceptionMetricsSnapshot {
  eventsReceived: number;
  eventsDeduped: number;
  eventsPerSecond: number;
  eventProcessP50Ms: number;
  eventProcessP95Ms: number;
  cacheEntries: number;
  cacheHits: number;
  cacheMisses: number;
  cacheHitRate: number;
  cacheInvalidations: number;
  cacheInvalidateP50Ms: number;
  cacheInvalidateP95Ms: number;
  fullScreenshots: number;
  targetedScreenshots: number;
  ocrCalls: number;
  axTreeRefreshes: number;
  aiVisionCalls: number;
  takeoverDetections: number;
  takeoverLatencyP50Ms: number;
  takeoverLatencyP95Ms: number;
  cancelLatencyP50Ms: number;
  cancelLatencyP95Ms: number;
  uiaEventRegistrationMs: number;
}

export interface PerceptionStatusSnapshot {
  streamState: 'active' | 'idle';
  lastObservationSource: string;
  activeWindow?: string;
  activeBrowserTab?: string;
  lastObservationAtMs: number;
  taskObservationState: 'idle' | 'monitoring' | 'paused_takeover' | 'warning';
  visualFallbackRequired: boolean;
  userTakeoverPaused: boolean;
  takeoverReason?: string;
  pausedTaskId?: string;
  recentWarning?: string;
  metrics: PerceptionMetricsSnapshot;
}

export interface BrowserLaunchSetupGuide {
  defaultPort: number;
  loopbackHost: string;
  windowsPowerShell: string;
  macOS: string;
  linux: string;
  securityNotes: string[];
}

export interface BrowserBatchResult {
  ok: boolean;
  taskId?: string;
  completedStepIds: string[];
  stepsCompleted: number;
  stepsTotal: number;
  failedStepIndex?: number;
  failedStepId?: string;
  failedAction?: string;
  error?: string;
  code?: string;
  paused?: boolean;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  halted?: boolean;
  screenshots: number;
  aiCalls: number;
  elapsedMs: number;
  status?: BrowserCdpStatus;
}

export interface BridgeWsEvent {
  type:
    | 'auth_ok'
    | 'auth_error'
    | 'status'
    | 'screen'
    | 'step_started'
    | 'step_progress'
    | 'step_result'
    | 'batch_paused'
    | 'batch_done'
    | 'halted'
    | 'resumed'
    | 'pong'
    | 'error';
  runId?: string;
  stepId?: string;
  index?: number;
  mode?: HybridExecutionMode;
  action?: string;
  label?: string;
  ok?: boolean;
  summary?: string;
  message?: string;
  activeWindow?: string;
  verification?: Record<string, unknown>;
  verified?: boolean;
  verificationMethod?: string;
  recoveryAttempts?: number;
  diagnostics?: Record<string, unknown>;
  elapsedMs?: number;
  totalMs?: number;
  error?: string;
  fallbackRecommended?: boolean;
  halted?: boolean;
  haltReason?: string;
  reason?: string;
  safetyReason?: string;
  approvalToken?: string;
  approvalExpiresAt?: number;
  sensitiveWindow?: boolean;
  completed?: number;
  completedIds?: string[];
  failed?: number;
  status?: Record<string, unknown>;
}

export interface DesktopHandsStep {
  id: string;
  index: number;
  action: DesktopHandsAction;
  status: DesktopHandsStepStatus;
  resultNote?: string;
  timestamp: string;
  mode?: HybridExecutionMode;
  elapsedMs?: number;
  verification?: Record<string, unknown>;
  hybridStep?: HybridPlanStep;
}

export type MemoryCategory =
  | 'name'
  | 'preference'
  | 'routine'
  | 'project'
  | 'tone'
  | 'correction'
  | 'general';

export type MemorySource = 'auto' | 'manual' | 'task';

export interface UserMemory {
  id: string;
  category: MemoryCategory;
  content: string;
  pinned: boolean;
  source: MemorySource;
  updatedAtMs?: number;
}

export type WorkflowStepActionType = Exclude<DesktopHandsActionType, 'done'>;

export interface RecordedRawEvent {
  action: WorkflowStepActionType;
  x?: number;
  y?: number;
  text?: string;
  pressEnter?: boolean;
  key?: string;
  keys?: string[];
  deltaX?: number;
  deltaY?: number;
  delayMs?: number;
  redacted?: boolean;
  checkpointId?: string;
}

export interface RecordedCheckpoint {
  id: string;
  eventIndex: number;
  imageBase64: string;
  mimeType: string;
  width: number;
  height: number;
}

export interface WorkflowStep {
  id: string;
  action: WorkflowStepActionType;
  targetLabel: string;
  x?: number;
  y?: number;
  toX?: number;
  toY?: number;
  text?: string;
  pressEnter?: boolean;
  key?: string;
  keys?: string[];
  deltaX?: number;
  deltaY?: number;
  delayMs?: number;
  waitMs?: number;
  reason?: string;
  checkpointHint?: string;
  requiresConfirmation?: boolean;
  safetyReason?: string;
  hasLocalCheckpoint?: boolean;
}

export interface SavedWorkflow {
  id: string;
  name: string;
  description: string;
  steps: WorkflowStep[];
  checkpointCount: number;
  runCount: number;
  updatedAtMs?: number;
}

export interface IncomingWorkflowRun {
  workflowId: string;
  workflowName: string;
  nonce: number;
}

export type JarvisTaskState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'waiting_for_approval'
  | 'cancelling'
  | 'cancelled'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'blocked';

export interface JarvisTaskRecord {
  id: string;
  ownerId: string;
  name: string;
  module:
    | 'desktop-hands'
    | 'task-control'
    | 'video-studio'
    | 'media-engine'
    | 'publishing-engine'
    | 'skills'
    | 'workspace';
  capabilityId?: string;
  state: JarvisTaskState;
  stage: string;
  progressPct: number;
  paused: boolean;
  cancellable: boolean;
  idempotent: boolean;
  requiresExternalAck: boolean;
  externalRefId?: string;
  source: 'chat' | 'voice' | 'api' | 'ui' | 'system';
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
  cancelRequestedAtMs?: number;
  cancelReason?: string;
  errorMessage?: string;
  resultSummary?: string;
  interruptedByRestart: boolean;
  quarantined: boolean;
  approvalPrompt?: string;
}

export interface DesktopControlSignal {
  type: 'stop' | 'pause' | 'resume';
  taskId?: string;
  runId?: string;
  reason?: string;
  nonce: number;
}

export interface DesktopTaskLifecycleEvent {
  type:
    | 'started'
    | 'progress'
    | 'waiting_for_approval'
    | 'paused'
    | 'resumed'
    | 'cancelled'
    | 'cancel_failed'
    | 'completed'
    | 'failed'
    | 'timed_out';
  taskId?: string;
  name: string;
  stage: string;
  progressPct?: number;
  externalRefId?: string;
  approvalPrompt?: string | null;
  quarantined?: boolean;
  message?: string;
}
