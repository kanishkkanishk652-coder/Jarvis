import type {
  HumorStyle,
  JarvisLanguageCode,
  VoiceGestureConfig,
} from '../types/jarvis';

export interface LanguageOption {
  code: JarvisLanguageCode;
  label: string;
  speechLang: string;
  ttsLang: string;
  promptName: string;
}

export const LANGUAGE_OPTIONS: LanguageOption[] = [
  { code: 'en-US', label: 'English (US)', speechLang: 'en-US', ttsLang: 'en-US', promptName: 'English (US)' },
  { code: 'en-IN', label: 'English (India)', speechLang: 'en-IN', ttsLang: 'en-IN', promptName: 'English (India)' },
  { code: 'en-GB', label: 'English (UK)', speechLang: 'en-GB', ttsLang: 'en-GB', promptName: 'English (UK)' },
  { code: 'hi-IN', label: 'Hindi (हिन्दी)', speechLang: 'hi-IN', ttsLang: 'hi-IN', promptName: 'Hindi' },
  { code: 'hinglish', label: 'Hinglish (Hindi + EN)', speechLang: 'en-IN', ttsLang: 'en-IN', promptName: 'natural Hinglish (mix of Hindi and English)' },
  { code: 'es-ES', label: 'Spanish (Español)', speechLang: 'es-ES', ttsLang: 'es-ES', promptName: 'Spanish' },
  { code: 'fr-FR', label: 'French (Français)', speechLang: 'fr-FR', ttsLang: 'fr-FR', promptName: 'French' },
  { code: 'de-DE', label: 'German (Deutsch)', speechLang: 'de-DE', ttsLang: 'de-DE', promptName: 'German' },
  { code: 'ja-JP', label: 'Japanese (日本語)', speechLang: 'ja-JP', ttsLang: 'ja-JP', promptName: 'Japanese' },
  { code: 'ko-KR', label: 'Korean (한국어)', speechLang: 'ko-KR', ttsLang: 'ko-KR', promptName: 'Korean' },
  { code: 'pt-BR', label: 'Portuguese (Português)', speechLang: 'pt-BR', ttsLang: 'pt-BR', promptName: 'Portuguese' },
  { code: 'ar-SA', label: 'Arabic (العربية)', speechLang: 'ar-SA', ttsLang: 'ar-SA', promptName: 'Arabic' },
  { code: 'zh-CN', label: 'Chinese (中文)', speechLang: 'zh-CN', ttsLang: 'zh-CN', promptName: 'Mandarin Chinese' },
];

export const ALLOWED_LANGUAGE_CODES = new Set<JarvisLanguageCode>(
  LANGUAGE_OPTIONS.map((opt) => opt.code)
);

export function getLanguageOption(code?: string): LanguageOption {
  return LANGUAGE_OPTIONS.find((opt) => opt.code === code) ?? LANGUAGE_OPTIONS[0];
}

export const HUMOR_OPTIONS: Array<{
  value: HumorStyle;
  label: string;
  description: string;
}> = [
  { value: 'classic', label: 'Classic', description: 'Calm, composed, sharp assistant' },
  { value: 'witty', label: 'Witty', description: 'Dry charm and clever subtle wit' },
  { value: 'sarcastic', label: 'Sarcastic', description: 'Playful deadpan banter, still helpful' },
  { value: 'playful', label: 'Playful', description: 'Warm, upbeat, quick light jokes' },
];

export const ALLOWED_HUMOR_STYLES = new Set<HumorStyle>(
  HUMOR_OPTIONS.map((opt) => opt.value)
);

export const INITIAL_VOICE_CONFIG: VoiceGestureConfig = {
  captureMode: 'Wake "Jarvis"',
  micSensitivity: 75,
  palmWaveMute: true,
  airPinchScroll: true,
  gazeToWake: false,
  spokenReplies: true,
  voiceName: 'Kore',
  language: 'en-US',
  humorStyle: 'witty',
  customVoiceStyle: '',
  customGreeting: '',
};
