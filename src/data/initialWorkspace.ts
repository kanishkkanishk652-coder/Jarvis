import type {
  AssistantPersonaId,
  HumorStyle,
  JarvisLanguageCode,
  TtsVoiceName,
  VoiceGestureConfig,
} from '../types/jarvis';

export interface AssistantPersonaOption {
  id: AssistantPersonaId;
  name: string;
  gender: 'male' | 'female';
  badge: string;
  description: string;
  icon: string;
  defaultVoice: TtsVoiceName;
  defaultHumor: HumorStyle;
  browserPitch: number;
  browserRate: number;
}

export const PERSONA_OPTIONS: AssistantPersonaOption[] = [
  {
    id: 'jarvis',
    name: 'Jarvis',
    gender: 'male',
    badge: 'Male · Sophisticated Butler',
    description:
      'Polished, discreet, and kind digital butler with articulate judgment and dry British wit.',
    icon: 'favorite',
    defaultVoice: 'Charon',
    defaultHumor: 'classic',
    browserPitch: 0.94,
    browserRate: 1.0,
  },
  {
    id: 'ultron',
    name: 'Ultron',
    gender: 'male',
    badge: 'Male · Intellectual Challenger',
    description:
      'Sharp, argumentative challenger who tests assumptions, flags risks, and uses intelligent sarcasm.',
    icon: 'local_fire_department',
    defaultVoice: 'Fenrir',
    defaultHumor: 'sarcastic',
    browserPitch: 0.8,
    browserRate: 1.02,
  },
  {
    id: 'friday',
    name: 'Friday',
    gender: 'female',
    badge: 'Female · Cooperative Assistant',
    description:
      'Friendly, calm, and action-oriented assistant focused on clear, dependable solutions.',
    icon: 'memory',
    defaultVoice: 'Kore',
    defaultHumor: 'classic',
    browserPitch: 1.08,
    browserRate: 1.03,
  },
  {
    id: 'kanishk',
    name: 'Kanishk',
    gender: 'male',
    badge: 'Male · Charming Intellectual',
    description:
      'Articulate, charismatic thinker balancing clever wit and playful teasing with serious depth.',
    icon: 'auto_awesome',
    defaultVoice: 'Puck',
    defaultHumor: 'playful',
    browserPitch: 1.02,
    browserRate: 1.05,
  },
];

export const ALLOWED_PERSONA_IDS = new Set<AssistantPersonaId>(
  PERSONA_OPTIONS.map((opt) => opt.id)
);

export function getPersonaOption(id?: string): AssistantPersonaOption {
  return PERSONA_OPTIONS.find((opt) => opt.id === id) ?? PERSONA_OPTIONS[0];
}

export const TTS_VOICE_OPTIONS: Array<{
  value: TtsVoiceName;
  label: string;
  gender: 'male' | 'female';
}> = [
  { value: 'Charon', label: 'Charon (Male · Steady)', gender: 'male' },
  { value: 'Fenrir', label: 'Fenrir (Male · Deep)', gender: 'male' },
  { value: 'Puck', label: 'Puck (Male · Upbeat)', gender: 'male' },
  { value: 'Kore', label: 'Kore (Female · Firm)', gender: 'female' },
  { value: 'Zephyr', label: 'Zephyr (Female · Bright)', gender: 'female' },
];

export const ALLOWED_TTS_VOICE_NAMES = new Set<TtsVoiceName>(
  TTS_VOICE_OPTIONS.map((opt) => opt.value)
);

const MALE_VOICE_HINT =
  /\b(male|david|mark|george|daniel|alex|oliver|rishi|aaron|fred|guy|ryan|prabhat|ravi|madhur|hemant|james|arthur|thomas|matthew|christopher|andrew|brian|eric|steffan|roger|liam|william|reed|eddy)\b/i;
const FEMALE_VOICE_HINT =
  /\b(female|zira|hazel|susan|samantha|victoria|karen|moira|tessa|lekha|veena|aria|jenny|neerja|swara|kalpana|heera|sonia|libby|ava|emma|michelle|clara|sara|fiona|allison|google us english)\b/i;

export function pickBrowserSpeechVoice(
  speechLang: string,
  preferredGender: 'male' | 'female'
): SpeechSynthesisVoice | null {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return null;
  }
  const voices = window.speechSynthesis.getVoices();
  if (!voices || voices.length === 0) return null;

  const target = (speechLang || 'en-IN').toLowerCase();
  const baseLang = target.split('-')[0];

  const exactLang = voices.filter((v) => v.lang.toLowerCase() === target);
  const sameBase = voices.filter((v) =>
    v.lang.toLowerCase().startsWith(`${baseLang}-`) || v.lang.toLowerCase() === baseLang
  );
  const indianFallback =
    baseLang === 'hi'
      ? voices.filter((v) => v.lang.toLowerCase() === 'en-in')
      : [];
  const pools =
    indianFallback.length > 0
      ? [exactLang, sameBase, indianFallback, voices]
      : [exactLang, sameBase, voices];

  const wanted = preferredGender === 'male' ? MALE_VOICE_HINT : FEMALE_VOICE_HINT;
  const unwanted = preferredGender === 'male' ? FEMALE_VOICE_HINT : MALE_VOICE_HINT;

  for (const pool of pools) {
    const matched = pool.find((v) => wanted.test(v.name));
    if (matched) return matched;
  }
  for (const pool of [exactLang, sameBase, indianFallback]) {
    if (pool.length === 0) continue;
    const neutral = pool.find((v) => !unwanted.test(v.name));
    if (neutral) return neutral;
    if (pool[0]) return pool[0];
  }
  return null;
}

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
  { value: 'classic', label: 'Balanced', description: 'Natural baseline for the selected persona' },
  { value: 'witty', label: 'Witty', description: 'Adds dry charm and clever subtle wit' },
  { value: 'sarcastic', label: 'Sarcastic', description: 'Sharpens playful deadpan banter' },
  { value: 'playful', label: 'Playful', description: 'Extra upbeat jokes and lighthearted energy' },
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
  persona: 'jarvis',
  voiceName: 'Charon',
  language: 'en-IN',
  humorStyle: 'classic',
  customVoiceStyle: '',
  customGreeting: '',
};
