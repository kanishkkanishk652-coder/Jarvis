export type BriefingTab = 'schedule' | 'comms';
export type TaskFilter = 'all' | 'open' | 'done';
export type CaptureMode = 'Wake "Jarvis"' | 'Push-to-Talk' | 'Whisper Mode';
export type NavSection =
  | 'neural-core'
  | 'desktop-hands'
  | 'briefing'
  | 'voice-gesture-config'
  | 'task-manager'
  | 'work-hub'
  | 'website-studio';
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

export type WorkPlatform = 'instagram' | 'youtube' | 'work';
export type WorkStatus = 'idea' | 'drafted' | 'ready' | 'published';

export interface WorkItem {
  id: string;
  platform: WorkPlatform;
  format: string;
  title: string;
  content: string;
  tags: string;
  status: WorkStatus;
  updatedLabel?: string;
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
export type DesktopHandsSpeed = 'fast' | 'precise';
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

export interface DesktopHandsStep {
  id: string;
  index: number;
  action: DesktopHandsAction;
  status: DesktopHandsStepStatus;
  resultNote?: string;
  timestamp: string;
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





