import type { VoiceGestureConfig } from '../types/jarvis';

export const INITIAL_VOICE_CONFIG: VoiceGestureConfig = {
  captureMode: 'Wake "Jarvis"',
  micSensitivity: 75,
  palmWaveMute: true,
  airPinchScroll: true,
  gazeToWake: false,
  spokenReplies: true,
  voiceName: 'Kore',
};
