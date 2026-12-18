export type BriefingTab = 'schedule' | 'comms';
export type TaskFilter = 'all' | 'open' | 'done';
export type CaptureMode = 'Wake "Jarvis"' | 'Push-to-Talk' | 'Whisper Mode';
export type NavSection =
  | 'neural-core'
  | 'briefing'
  | 'voice-gesture-config'
  | 'task-manager'
  | 'work-hub'
  | 'website-studio';
export type TtsVoiceName = 'Kore' | 'Puck' | 'Charon' | 'Fenrir' | 'Zephyr';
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

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  source?: 'voice' | 'text' | 'system';
  ctaLabel?: string;
  ctaAction?: 'open-review-brief';
  actionsApplied?: string[];
}

export interface VoiceGestureConfig {
  captureMode: CaptureMode;
  micSensitivity: number;
  palmWaveMute: boolean;
  airPinchScroll: boolean;
  gazeToWake: boolean;
  spokenReplies: boolean;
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



