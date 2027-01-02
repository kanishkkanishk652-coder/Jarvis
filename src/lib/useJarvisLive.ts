import { useCallback, useEffect, useRef, useState } from 'react';
import { getWebAuthHeaders } from './firebase';
import {
  getPersonaOption,
  pickBrowserSpeechVoice,
  TTS_VOICE_OPTIONS,
} from '../data/initialWorkspace';
import type {
  AssistantPersonaId,
  HumorStyle,
  JarvisAction,
  JarvisLanguageCode,
  MistakeSeverity,
  SearchCitation,
  TtsVoiceName,
} from '../types/jarvis';

export type LiveVoiceStatus = 'idle' | 'wake-listening' | 'connecting' | 'live';

const WAKE_REGEX =
  /\b(?:wake\s+up[\s,]+(?:jarvis|ultron|friday|kanishk)|(?:hi|hey)[\s,]+(?:jarvis|ultron|friday|kanishk))\b|(?:वेक\s*अप|हाय|हे)\s*(?:जार्विस|अल्ट्रॉन|फ्राइडे|कनिष्क)/i;

const GOODBYE_REGEX =
  /\b(?:good\s?bye[\s,]+(?:jarvis|ultron|friday|kanishk)|(?:jarvis|ultron|friday|kanishk)[\s,]+good\s?bye|bye[\s,]+(?:jarvis|ultron|friday|kanishk)|(?:jarvis|ultron|friday|kanishk)[\s,]+bye)\b|(?:गुड\s*बाय|अलविदा)\s*(?:जार्विस|अल्ट्रॉन|फ्राइडे|कनिष्क)|(?:जार्विस|अल्ट्रॉन|फ्राइडे|कनिष्क)\s*(?:गुड\s*बाय|अलविदा)/i;

function getGoodbyeLine(
  language: JarvisLanguageCode,
  persona: AssistantPersonaId
): string {
  const byLanguage: Partial<Record<JarvisLanguageCode, string>> = {
    'hi-IN': 'अलविदा! माइक्रोफ़ोन बंद कर रहा हूँ। जब भी ज़रूरत हो, फिर से बुला लीजिएगा।',
    hinglish:
      persona === 'ultron'
        ? 'Theek hai, thodi behes kam hui. Mic band hai—apne assumptions zaroor double-check kar lena.'
        : persona === 'friday'
          ? 'Ho gaya, microphone band kar rahi hoon. Jab zaroorat ho, bula lena.'
          : persona === 'kanishk'
            ? 'Chalo, break lete hain! Mic off hai—serious kaam ho ya smart banter, milte hain agle round mein.'
            : 'Bahut achha, main microphone band kar raha hoon. Jab bhi zaroorat ho, main yahin hoon.',
    'es-ES': '¡Adiós! Apago el micrófono hasta que vuelvas a llamarme.',
    'fr-FR': 'Au revoir ! Je coupe le microphone jusqu’à votre retour.',
    'de-DE': 'Auf Wiedersehen! Ich schalte das Mikrofon aus, bis du mich wieder brauchst.',
    'ja-JP': 'さようなら。次に呼び出されるまでマイクをオフにします。',
    'ko-KR': '안녕히 계세요. 다시 부르실 때까지 마이크를 완전히 끌게요.',
    'pt-BR': 'Até logo! Desligando o microfone até você me chamar de novo.',
    'ar-SA': 'إلى اللقاء! سأغلق الميكروفون تمامًا حتى تناديني مجددًا.',
    'zh-CN': '再见！我会关闭麦克风，直到你再次启动我。',
  };
  const localized = byLanguage[language];
  if (localized) return localized;

  if (persona === 'ultron') {
    return 'Peace at last—and a rare chance to reconsider your assumptions. Microphone is off.';
  }
  if (persona === 'friday') {
    return 'Understood. Turning off the microphone now—let me know when you need a hand.';
  }
  if (persona === 'kanishk') {
    return 'Signing off before I spoil all the best lines. Microphone is off—catch you on the next round.';
  }
  return 'Very good. I shall stand down and mute the microphone until you require my assistance again.';
}

export interface LiveMistakePayload {
  documentContext: string;
  issue: string;
  severity: MistakeSeverity;
  suggestedFix: string;
}

interface UseJarvisLiveOptions {
  persona: AssistantPersonaId;
  voiceName: TtsVoiceName;
  language: JarvisLanguageCode;
  speechLang: string;
  humorStyle: HumorStyle;
  customVoiceStyle: string;
  customGreeting: string;
  userName?: string;
  wakeWordEnabled: boolean;
  liveVoiceSupported?: boolean;
  geminiStatus?: 'connected' | 'unverified' | 'missing' | 'rate-limited' | 'error';
  onGeminiKeyRequired?: () => void;
  getWorkspaceContext: () => Record<string, unknown>;
  onAction: (action: JarvisAction) => void;
  onMistake: (mistake: LiveMistakePayload) => void;
  onSearchSources?: (payload: {
    sources: SearchCitation[];
    groundedAt?: string;
    searchProvider?: string | null;
  }) => void;
  onTurnTranscript: (role: 'user' | 'assistant', text: string) => void;
  onError: (message: string) => void;
}

interface SpeechRecInstance {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((ev: { error?: string }) => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

function floatTo16BitPcmBase64(float32: Float32Array): string {
  const buffer = new ArrayBuffer(float32.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32.length; i++) {
    const clamped = Math.max(-1, Math.min(1, float32[i]));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64PcmToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  const view = new DataView(bytes.buffer);
  const samples = Math.floor(len / 2);
  const float32 = new Float32Array(samples);
  for (let i = 0; i < samples; i++) {
    float32[i] = view.getInt16(i * 2, true) / 32768;
  }
  return float32;
}

export function useJarvisLive({
  persona,
  voiceName,
  language,
  speechLang,
  humorStyle,
  customVoiceStyle,
  customGreeting,
  userName,
  wakeWordEnabled,
  liveVoiceSupported = true,
  geminiStatus = 'missing',
  onGeminiKeyRequired,
  getWorkspaceContext,
  onAction,
  onMistake,
  onSearchSources,
  onTurnTranscript,
  onError,
}: UseJarvisLiveOptions) {
  const [status, setStatus] = useState<LiveVoiceStatus>('idle');
  const [liveUserDraft, setLiveUserDraft] = useState('');
  const [liveAssistantDraft, setLiveAssistantDraft] = useState('');
  const [screenSharing, setScreenSharing] = useState(false);
  const [screenStream, setScreenStream] = useState<MediaStream | null>(null);

  const statusRef = useRef<LiveVoiceStatus>('idle');
  const wsRef = useRef<WebSocket | null>(null);
  const inputCtxRef = useRef<AudioContext | null>(null);
  const outputCtxRef = useRef<AudioContext | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const nextStartTimeRef = useRef(0);
  const activeSourcesRef = useRef<Set<AudioBufferSourceNode>>(new Set());
  const wakeRecRef = useRef<SpeechRecInstance | null>(null);
  const wakeActiveRef = useRef(false);
  const farewellTimerRef = useRef<number | null>(null);

  // Universal Live Voice Loop Refs (for OpenAI, Claude, Groq, OpenRouter, Ollama)
  const universalLoopActiveRef = useRef(false);
  const universalRecRef = useRef<SpeechRecInstance | null>(null);
  const universalAudioRef = useRef<HTMLAudioElement | null>(null);
  const universalAbortRef = useRef<AbortController | null>(null);
  const universalHistoryRef = useRef<Array<{ role: 'user' | 'assistant'; text: string }>>([]);

  // Screen Watch Refs
  const screenSharingRef = useRef(false);
  const watchScreenModeRef = useRef(false);
  const screenStreamRef = useRef<MediaStream | null>(null);
  const captureVideoRef = useRef<HTMLVideoElement | null>(null);
  const captureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const diffCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const lastFrameLumaRef = useRef<Uint8Array | null>(null);
  const frameTimerRef = useRef<number | null>(null);
  const lastFrameSentAtRef = useRef(0);

  const userDraftRef = useRef('');
  const assistantDraftRef = useRef('');

  const farewellPendingRef = useRef(false);
  const farewellDeadlineRef = useRef(0);

  const personaRef = useRef(persona);
  personaRef.current = persona;
  const voiceNameRef = useRef(voiceName);
  voiceNameRef.current = voiceName;
  const languageRef = useRef(language);
  languageRef.current = language;
  const speechLangRef = useRef(speechLang);
  speechLangRef.current = speechLang;
  const humorStyleRef = useRef(humorStyle);
  humorStyleRef.current = humorStyle;
  const customVoiceStyleRef = useRef(customVoiceStyle);
  customVoiceStyleRef.current = customVoiceStyle;
  const customGreetingRef = useRef(customGreeting);
  customGreetingRef.current = customGreeting;
  const userNameRef = useRef(userName);
  userNameRef.current = userName;
  const wakeEnabledRef = useRef(wakeWordEnabled);
  wakeEnabledRef.current = wakeWordEnabled;
  const liveVoiceSupportedRef = useRef(liveVoiceSupported);
  liveVoiceSupportedRef.current = liveVoiceSupported;
  const geminiStatusRef = useRef(geminiStatus);
  geminiStatusRef.current = geminiStatus;
  const onGeminiKeyRequiredRef = useRef(onGeminiKeyRequired);
  onGeminiKeyRequiredRef.current = onGeminiKeyRequired;
  const getContextRef = useRef(getWorkspaceContext);
  getContextRef.current = getWorkspaceContext;
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const onMistakeRef = useRef(onMistake);
  onMistakeRef.current = onMistake;
  const onSearchSourcesRef = useRef(onSearchSources);
  onSearchSourcesRef.current = onSearchSources;
  const onTurnTranscriptRef = useRef(onTurnTranscript);
  onTurnTranscriptRef.current = onTurnTranscript;
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const setStatusSynced = (next: LiveVoiceStatus) => {
    statusRef.current = next;
    setStatus(next);
  };

  const clearAudioQueue = useCallback(() => {
    for (const src of activeSourcesRef.current) {
      try {
        src.stop();
      } catch {
        // ignore
      }
    }
    activeSourcesRef.current.clear();
    nextStartTimeRef.current = 0;
  }, []);

  const stopScreenWatch = useCallback(() => {
    screenSharingRef.current = false;
    setScreenSharing(false);
    setScreenStream(null);

    if (frameTimerRef.current) {
      clearInterval(frameTimerRef.current);
      frameTimerRef.current = null;
    }

    if (captureVideoRef.current) {
      try {
        captureVideoRef.current.pause();
        captureVideoRef.current.srcObject = null;
      } catch {
        // ignore
      }
      captureVideoRef.current = null;
    }

    captureCanvasRef.current = null;
    diffCanvasRef.current = null;
    lastFrameLumaRef.current = null;
    lastFrameSentAtRef.current = 0;

    if (screenStreamRef.current) {
      for (const track of screenStreamRef.current.getTracks()) {
        track.onended = null;
        track.stop();
      }
      screenStreamRef.current = null;
    }
  }, []);

  const stopWakeListener = useCallback(() => {
    wakeActiveRef.current = false;
    if (wakeRecRef.current) {
      const rec = wakeRecRef.current;
      wakeRecRef.current = null;
      rec.onresult = null;
      rec.onerror = null;
      rec.onend = null;
      try {
        rec.abort?.();
      } catch {
        // ignore
      }
      try {
        rec.stop();
      } catch {
        // ignore
      }
    }
    if (statusRef.current === 'wake-listening') {
      setStatusSynced('idle');
    }
  }, []);

  const teardownLiveResources = useCallback(
    (preserveScreen = false) => {
      farewellPendingRef.current = false;
      farewellDeadlineRef.current = 0;
      if (farewellTimerRef.current) {
        clearTimeout(farewellTimerRef.current);
        farewellTimerRef.current = null;
      }

      universalLoopActiveRef.current = false;
      if (universalAbortRef.current) {
        try {
          universalAbortRef.current.abort();
        } catch {
          // ignore
        }
        universalAbortRef.current = null;
      }
      if (universalRecRef.current) {
        const rec = universalRecRef.current;
        universalRecRef.current = null;
        rec.onresult = null;
        rec.onend = null;
        rec.onerror = null;
        try {
          rec.abort?.();
        } catch {
          // ignore
        }
        try {
          rec.stop();
        } catch {
          // ignore
        }
      }
      if (universalAudioRef.current) {
        try {
          universalAudioRef.current.pause();
          universalAudioRef.current.currentTime = 0;
        } catch {
          // ignore
        }
        universalAudioRef.current = null;
      }
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        try {
          window.speechSynthesis.cancel();
        } catch {
          // ignore
        }
      }
      universalHistoryRef.current = [];

      if (!preserveScreen) {
        stopScreenWatch();
      }

      clearAudioQueue();

      if (processorRef.current) {
        try {
          processorRef.current.disconnect();
        } catch {
          // ignore
        }
        processorRef.current = null;
      }

      if (mediaStreamRef.current) {
        for (const track of mediaStreamRef.current.getTracks()) {
          track.stop();
        }
        mediaStreamRef.current = null;
      }

      if (inputCtxRef.current) {
        inputCtxRef.current.close().catch(() => {});
        inputCtxRef.current = null;
      }

      if (outputCtxRef.current) {
        outputCtxRef.current.close().catch(() => {});
        outputCtxRef.current = null;
      }

      if (wsRef.current) {
        try {
          wsRef.current.onclose = null;
          wsRef.current.onerror = null;
          if (wsRef.current.readyState === WebSocket.OPEN) {
            wsRef.current.send(JSON.stringify({ type: 'stop' }));
          }
          wsRef.current.close();
        } catch {
          // ignore
        }
        wsRef.current = null;
      }

      if (userDraftRef.current.trim()) {
        onTurnTranscriptRef.current('user', userDraftRef.current.trim());
      }
      if (assistantDraftRef.current.trim()) {
        onTurnTranscriptRef.current('assistant', assistantDraftRef.current.trim());
      }
      userDraftRef.current = '';
      assistantDraftRef.current = '';
      setLiveUserDraft('');
      setLiveAssistantDraft('');
    },
    [clearAudioQueue, stopScreenWatch]
  );

  const schedulePcm24kChunk = useCallback((base64: string) => {
    const ctx = outputCtxRef.current;
    if (!ctx) return;

    const float32 = base64PcmToFloat32(base64);
    if (float32.length === 0) return;

    const audioBuffer = ctx.createBuffer(1, float32.length, 24000);
    audioBuffer.getChannelData(0).set(float32);

    const source = ctx.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(ctx.destination);

    const now = ctx.currentTime;
    const startAt = Math.max(now + 0.02, nextStartTimeRef.current);
    nextStartTimeRef.current = startAt + audioBuffer.duration;

    activeSourcesRef.current.add(source);
    source.onended = () => {
      activeSourcesRef.current.delete(source);
    };
    source.start(startAt);
  }, []);

  const sendCurrentScreenFrame = useCallback(() => {
    if (
      wsRef.current?.readyState !== WebSocket.OPEN ||
      statusRef.current !== 'live' ||
      !screenSharingRef.current
    ) {
      return;
    }

    const now = Date.now();
    if (now - lastFrameSentAtRef.current < 950) {
      return;
    }

    const video = captureVideoRef.current;
    if (!video || video.readyState < 2 || video.videoWidth === 0 || video.videoHeight === 0) {
      return;
    }

    // Fast 32x18 grayscale frame-diff check before expensive 1280px JPEG encode & WS send
    const DIFF_W = 32;
    const DIFF_H = 18;
    if (!diffCanvasRef.current) {
      diffCanvasRef.current = document.createElement('canvas');
      diffCanvasRef.current.width = DIFF_W;
      diffCanvasRef.current.height = DIFF_H;
    }
    const diffCtx = diffCanvasRef.current.getContext('2d', { willReadFrequently: true });
    let nextLuma: Uint8Array | null = null;
    if (diffCtx) {
      diffCtx.drawImage(video, 0, 0, DIFF_W, DIFF_H);
      const pixels = diffCtx.getImageData(0, 0, DIFF_W, DIFF_H).data;
      nextLuma = new Uint8Array(DIFF_W * DIFF_H);
      for (let i = 0, p = 0; i < nextLuma.length; i++, p += 4) {
        nextLuma[i] = (pixels[p] * 77 + pixels[p + 1] * 150 + pixels[p + 2] * 29) >> 8;
      }
      const prevLuma = lastFrameLumaRef.current;
      if (prevLuma && now - lastFrameSentAtRef.current < 5000) {
        let diffSum = 0;
        for (let i = 0; i < nextLuma.length; i++) {
          diffSum += Math.abs(nextLuma[i] - prevLuma[i]);
        }
        if (diffSum / nextLuma.length < 2.2) {
          return; // Screen is unchanged — skip JPEG encoding & network frame
        }
      }
    }

    if (!captureCanvasRef.current) {
      captureCanvasRef.current = document.createElement('canvas');
    }
    const canvas = captureCanvasRef.current;
    const maxWidth = 1280;
    const scale = video.videoWidth > maxWidth ? maxWidth / video.videoWidth : 1;
    const targetWidth = Math.max(1, Math.round(video.videoWidth * scale));
    const targetHeight = Math.max(1, Math.round(video.videoHeight * scale));

    if (canvas.width !== targetWidth || canvas.height !== targetHeight) {
      canvas.width = targetWidth;
      canvas.height = targetHeight;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, targetWidth, targetHeight);

    const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
    const base64 = dataUrl.split(',')[1];
    if (!base64) return;

    lastFrameLumaRef.current = nextLuma;
    lastFrameSentAtRef.current = now;
    wsRef.current.send(JSON.stringify({ type: 'video', data: base64 }));
  }, []);

  const startWakeListener = useCallback(() => {
    if (statusRef.current === 'live' || statusRef.current === 'connecting') return;

    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecInstance;
      webkitSpeechRecognition?: new () => SpeechRecInstance;
    };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;
    if (!SpeechRec) {
      onErrorRef.current(
        'Continuous wake word detection is unavailable in this browser. Tap Start Live Voice to speak directly.'
      );
      return;
    }

    stopWakeListener();
    wakeActiveRef.current = true;
    setStatusSynced('wake-listening');

    const launchRecognizer = () => {
      if (!wakeActiveRef.current) return;
      try {
        const rec = new SpeechRec();
        wakeRecRef.current = rec;
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang = speechLangRef.current || 'en-IN';

        rec.onresult = (ev) => {
          const transcript = Array.from(ev.results)
            .map((r) => r[0].transcript)
            .join(' ');
          if (WAKE_REGEX.test(transcript)) {
            stopWakeListener();
            void startLiveSession({
              watchScreen: screenSharingRef.current,
              greetOnStart: true,
            });
          }
        };

        rec.onerror = (ev) => {
          if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
            wakeActiveRef.current = false;
            setStatusSynced('idle');
            const personaName = getPersonaOption(personaRef.current).name;
            onErrorRef.current(
              `Microphone permission is required for "Wake up ${personaName}" detection.`
            );
          }
        };

        rec.onend = () => {
          if (wakeActiveRef.current && statusRef.current === 'wake-listening') {
            window.setTimeout(launchRecognizer, 250);
          }
        };

        rec.start();
      } catch {
        wakeActiveRef.current = false;
        setStatusSynced('idle');
      }
    };

    launchRecognizer();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stopWakeListener]);

  const speakUniversalReply = useCallback(async (text: string): Promise<void> => {
    const cleanText = text.trim().slice(0, 1200);
    if (!cleanText || !universalLoopActiveRef.current) return;

    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/jarvis/tts', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          text: cleanText,
          persona: personaRef.current,
          voice: voiceNameRef.current,
          language: languageRef.current,
          humorStyle: humorStyleRef.current,
          customVoiceStyle: customVoiceStyleRef.current,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!universalLoopActiveRef.current) return;

      if (res.ok && !data.fallbackBrowserSpeech && data.audioBase64) {
        await new Promise<void>((resolve) => {
          const audio = new Audio(
            `data:${data.mimeType || 'audio/wav'};base64,${data.audioBase64}`
          );
          universalAudioRef.current = audio;
          const finish = () => {
            if (universalAudioRef.current === audio) {
              universalAudioRef.current = null;
            }
            resolve();
          };
          audio.onended = finish;
          audio.onerror = finish;
          audio.play().catch(finish);
        });
        return;
      }
    } catch {
      // Fall back to browser speech synthesis below
    }

    if (!universalLoopActiveRef.current) return;

    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      await new Promise<void>((resolve) => {
        try {
          window.speechSynthesis.cancel();
          const utter = new SpeechSynthesisUtterance(cleanText);
          const personaOpt = getPersonaOption(personaRef.current);
          const voiceOpt = TTS_VOICE_OPTIONS.find(
            (v) => v.value === voiceNameRef.current
          );
          const targetLang = speechLangRef.current || 'en-IN';
          utter.lang = targetLang;
          utter.pitch = personaOpt.browserPitch;
          utter.rate = personaOpt.browserRate;
          const chosen = pickBrowserSpeechVoice(
            targetLang,
            voiceOpt?.gender ?? personaOpt.gender
          );
          if (chosen) utter.voice = chosen;
          utter.onend = () => resolve();
          utter.onerror = () => resolve();
          window.speechSynthesis.speak(utter);
        } catch {
          resolve();
        }
      });
    }
  }, []);

  const stopLiveSession = useCallback(
    (resumeWake = false) => {
      watchScreenModeRef.current = false;
      stopWakeListener();
      teardownLiveResources(false);
      setStatusSynced('idle');
      if (resumeWake && wakeEnabledRef.current) {
        window.setTimeout(() => startWakeListener(), 300);
      }
    },
    [startWakeListener, stopWakeListener, teardownLiveResources]
  );

  const startUniversalLiveSession = useCallback(
    async (greetOnStart = false) => {
      const win = window as unknown as {
        SpeechRecognition?: new () => SpeechRecInstance;
        webkitSpeechRecognition?: new () => SpeechRecInstance;
      };
      const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;
      if (!SpeechRec) {
        onErrorRef.current(
          'Hands-free voice loop requires Chrome or Edge speech recognition, or use the mic/chat bar below.'
        );
        setStatusSynced('idle');
        return;
      }

      farewellPendingRef.current = false;
      universalLoopActiveRef.current = true;
      universalHistoryRef.current = [];
      setStatusSynced('live');

      const listenNextTurn = () => {
        if (
          !universalLoopActiveRef.current ||
          farewellPendingRef.current ||
          statusRef.current !== 'live'
        ) {
          return;
        }

        try {
          const rec = new SpeechRec();
          universalRecRef.current = rec;
          rec.continuous = false;
          rec.interimResults = true;
          rec.lang = speechLangRef.current || 'en-IN';
          userDraftRef.current = '';
          setLiveUserDraft('');

        rec.onresult = (ev) => {
          if (!universalLoopActiveRef.current) return;
          const transcript = Array.from(ev.results)
            .map((r) => r[0].transcript)
            .join(' ');
          userDraftRef.current = transcript;
          setLiveUserDraft(transcript);
        };

        rec.onerror = (ev) => {
          if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
            onErrorRef.current('Microphone permission is required for hands-free voice.');
            stopLiveSession(false);
          }
        };

        rec.onend = () => {
          universalRecRef.current = null;
          if (!universalLoopActiveRef.current) return;

          const spoken = userDraftRef.current.trim();
          userDraftRef.current = '';
          setLiveUserDraft('');

          if (!spoken) {
            window.setTimeout(listenNextTurn, 220);
            return;
          }

          if (GOODBYE_REGEX.test(spoken)) {
            farewellPendingRef.current = true;
            onTurnTranscriptRef.current('user', spoken);
            const byeLine = getGoodbyeLine(
              languageRef.current,
              personaRef.current
            );
            assistantDraftRef.current = byeLine;
            setLiveAssistantDraft(byeLine);
            void speakUniversalReply(byeLine).finally(() => {
              // Strictly disable microphone and never resume wake listener on goodbye
              stopLiveSession(false);
            });
            return;
          }

          void (async () => {
            onTurnTranscriptRef.current('user', spoken);
            setLiveAssistantDraft('Thinking...');

            const ctrl = new AbortController();
            universalAbortRef.current = ctrl;

            try {
              const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
              const res = await fetch('/api/jarvis/chat', {
                method: 'POST',
                credentials: 'include',
                headers,
                signal: ctrl.signal,
                body: JSON.stringify({
                  source: 'voice',
                  message: spoken,
                  history: universalHistoryRef.current,
                  workspaceContext: getContextRef.current(),
                  voicePrefs: {
                    persona: personaRef.current,
                    language: languageRef.current,
                    humorStyle: humorStyleRef.current,
                    customVoiceStyle: customVoiceStyleRef.current,
                  },
                }),
              });
              const data = await res.json();
              if (!universalLoopActiveRef.current) return;

              if (!res.ok) {
                throw new Error(data.error || 'Voice assistant request failed.');
              }

              if (Array.isArray(data.actions)) {
                for (const action of data.actions as JarvisAction[]) {
                  onActionRef.current(action);
                }
              }
              if (
                (Array.isArray(data.sources) && data.sources.length > 0) ||
                typeof data.groundedAt === 'string'
              ) {
                onSearchSourcesRef.current?.({
                  sources: Array.isArray(data.sources) ? (data.sources as SearchCitation[]) : [],
                  groundedAt: typeof data.groundedAt === 'string' ? data.groundedAt : undefined,
                });
              }

              const reply = String(data.reply || 'Done.').trim();
              universalHistoryRef.current = [
                ...universalHistoryRef.current,
                { role: 'user' as const, text: spoken },
                { role: 'assistant' as const, text: reply },
              ].slice(-8);

              assistantDraftRef.current = reply;
              setLiveAssistantDraft(reply);

              await speakUniversalReply(reply);
              if (!universalLoopActiveRef.current) return;

              onTurnTranscriptRef.current('assistant', reply);
              assistantDraftRef.current = '';
              setLiveAssistantDraft('');
              window.setTimeout(listenNextTurn, 240);
            } catch (err) {
              if (!universalLoopActiveRef.current) return;
              if (err instanceof DOMException && err.name === 'AbortError') return;
              setLiveAssistantDraft('');
              assistantDraftRef.current = '';
              onErrorRef.current(
                err instanceof Error ? err.message : 'Unable to complete voice turn.'
              );
              stopLiveSession(false);
            } finally {
              if (universalAbortRef.current === ctrl) {
                universalAbortRef.current = null;
              }
            }
          })();
        };

        rec.start();
      } catch {
        onErrorRef.current('Could not start speech recognition for hands-free voice.');
        stopLiveSession(false);
      }
    };

      if (greetOnStart) {
        let greeting = customGreetingRef.current.trim();
        if (!greeting) {
          setLiveAssistantDraft('Waking up...');
          const ctrl = new AbortController();
          universalAbortRef.current = ctrl;
          try {
            const firstName = userNameRef.current?.trim().split(/\s+/)[0] || '';
            const personaName = getPersonaOption(personaRef.current).name;
            const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
            const res = await fetch('/api/jarvis/chat', {
              method: 'POST',
              credentials: 'include',
              headers,
              signal: ctrl.signal,
              body: JSON.stringify({
                source: 'voice',
                message: `The user${firstName ? ` (${firstName})` : ''} just woke you up by calling your name. Stay strictly in character as ${personaName} and reply with a single crisp greeting sentence in your configured language.`,
                history: [],
                workspaceContext: getContextRef.current(),
                voicePrefs: {
                  persona: personaRef.current,
                  language: languageRef.current,
                  humorStyle: humorStyleRef.current,
                  customVoiceStyle: customVoiceStyleRef.current,
                },
              }),
            });
            const data = await res.json().catch(() => ({}));
            if (res.ok && typeof data.reply === 'string' && data.reply.trim()) {
              greeting = data.reply.trim();
            }
          } catch {
            // fall back to default greeting below
          } finally {
            if (universalAbortRef.current === ctrl) {
              universalAbortRef.current = null;
            }
          }
          if (!greeting) {
            greeting = "I'm awake! What are we working on today?";
          }
        }

        if (!universalLoopActiveRef.current) return;
        universalHistoryRef.current = [{ role: 'assistant', text: greeting }];
        assistantDraftRef.current = greeting;
        setLiveAssistantDraft(greeting);
        await speakUniversalReply(greeting);
        if (!universalLoopActiveRef.current || farewellPendingRef.current) return;
        onTurnTranscriptRef.current('assistant', greeting);
        assistantDraftRef.current = '';
        setLiveAssistantDraft('');
      }

      listenNextTurn();
    },
    [speakUniversalReply, stopLiveSession]
  );

  const startLiveSession = useCallback(
    async (options?: {
      watchScreen?: boolean;
      preserveScreen?: boolean;
      greetOnStart?: boolean;
    }) => {
      const watchScreen = Boolean(options?.watchScreen ?? screenSharingRef.current);
      const preserveScreen = Boolean(options?.preserveScreen);
      const greetOnStart = Boolean(options?.greetOnStart);

      if (statusRef.current === 'connecting') return;
      if (statusRef.current === 'live') {
        if (watchScreen && !watchScreenModeRef.current) {
          teardownLiveResources(true);
          setStatusSynced('idle');
        } else {
          return;
        }
      }

      stopWakeListener();
      watchScreenModeRef.current = watchScreen;
      setStatusSynced('connecting');

      if (!liveVoiceSupportedRef.current) {
        setStatusSynced('idle');
        const message =
          geminiStatusRef.current === 'rate-limited'
            ? 'Live Voice quota exceeded for your Gemini API key. Try again later or update your key in API Keys & Providers.'
            : 'Live Voice requires a Gemini API key. Open API Keys & Providers to add your own Gemini key.';
        onErrorRef.current(message);
        onGeminiKeyRequiredRef.current?.();
        return;
      }

      try {
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
          },
        });
        mediaStreamRef.current = stream;

        const inputCtx = new AudioContext({ sampleRate: 16000 });
        const outputCtx = new AudioContext({ sampleRate: 24000 });
        await inputCtx.resume();
        await outputCtx.resume();
        inputCtxRef.current = inputCtx;
        outputCtxRef.current = outputCtx;
        nextStartTimeRef.current = 0;

        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        const ws = new WebSocket(`${protocol}//${window.location.host}/api/jarvis/live`);
        wsRef.current = ws;

        ws.onopen = () => {
          ws.send(
            JSON.stringify({
              type: 'start',
              persona: personaRef.current,
              voiceName: voiceNameRef.current,
              language: languageRef.current,
              humorStyle: humorStyleRef.current,
              customVoiceStyle: customVoiceStyleRef.current,
              customGreeting: customGreetingRef.current,
              greetOnStart: greetOnStart && !watchScreen,
              userName: userNameRef.current || '',
              watchScreen,
              workspaceContext: getContextRef.current(),
            })
          );
        };

        ws.onmessage = (event) => {
          const msg = JSON.parse(event.data) as {
            type: string;
            data?: string;
            text?: string;
            name?: string;
            args?: Record<string, unknown>;
            mistake?: LiveMistakePayload;
            sources?: SearchCitation[];
            groundedAt?: string;
            searchProvider?: string | null;
            code?: string;
            error?: string;
          };

          if (msg.type === 'ready') {
            setStatusSynced('live');

            const source = inputCtx.createMediaStreamSource(stream);
            const processor = inputCtx.createScriptProcessor(4096, 1, 1);
            processorRef.current = processor;

            processor.onaudioprocess = (e) => {
              if (wsRef.current?.readyState !== WebSocket.OPEN) return;
              if (statusRef.current !== 'live' || farewellPendingRef.current) return;
              const pcmBase64 = floatTo16BitPcmBase64(e.inputBuffer.getChannelData(0));
              wsRef.current.send(JSON.stringify({ type: 'audio', data: pcmBase64 }));
            };

            source.connect(processor);
            processor.connect(inputCtx.destination);

            if (screenSharingRef.current) {
              window.setTimeout(() => sendCurrentScreenFrame(), 300);
            }
          } else if (msg.type === 'audio' && msg.data) {
            schedulePcm24kChunk(msg.data);
          } else if (msg.type === 'interrupted') {
            clearAudioQueue();
          } else if (msg.type === 'inputTranscript' && msg.text) {
            if (assistantDraftRef.current.trim()) {
              onTurnTranscriptRef.current('assistant', assistantDraftRef.current.trim());
              assistantDraftRef.current = '';
              setLiveAssistantDraft('');
            }
            userDraftRef.current += msg.text;
            setLiveUserDraft(userDraftRef.current);
          } else if (msg.type === 'outputTranscript' && msg.text) {
            if (userDraftRef.current.trim()) {
              onTurnTranscriptRef.current('user', userDraftRef.current.trim());
              userDraftRef.current = '';
              setLiveUserDraft('');
            }
            assistantDraftRef.current += msg.text;
            setLiveAssistantDraft(assistantDraftRef.current);
          } else if (msg.type === 'turnComplete') {
            if (userDraftRef.current.trim()) {
              onTurnTranscriptRef.current('user', userDraftRef.current.trim());
              userDraftRef.current = '';
              setLiveUserDraft('');
            }
            if (assistantDraftRef.current.trim()) {
              onTurnTranscriptRef.current('assistant', assistantDraftRef.current.trim());
              assistantDraftRef.current = '';
              setLiveAssistantDraft('');
            }
          } else if (msg.type === 'mistake' && msg.mistake) {
            onMistakeRef.current(msg.mistake);
          } else if (msg.type === 'search_sources') {
            onSearchSourcesRef.current?.({
              sources: Array.isArray(msg.sources) ? msg.sources : [],
              groundedAt: typeof msg.groundedAt === 'string' ? msg.groundedAt : undefined,
              searchProvider: typeof msg.searchProvider === 'string' ? msg.searchProvider : null,
            });
          } else if (msg.type === 'action' && msg.name) {
            onActionRef.current({ name: msg.name, args: msg.args ?? {} });
          } else if (msg.type === 'farewell') {
            if (!farewellPendingRef.current) {
              farewellPendingRef.current = true;
              farewellDeadlineRef.current = Date.now() + 5500;
              // Mute microphone tracks immediately while letting Jarvis finish speaking goodbye
              if (mediaStreamRef.current) {
                for (const track of mediaStreamRef.current.getTracks()) {
                  track.enabled = false;
                }
              }
              const finishShutdown = () => {
                const ctx = outputCtxRef.current;
                const remainingMs = ctx
                  ? Math.max(0, (nextStartTimeRef.current - ctx.currentTime) * 1000)
                  : 0;
                if (remainingMs > 120 && Date.now() < farewellDeadlineRef.current) {
                  farewellTimerRef.current = window.setTimeout(
                    finishShutdown,
                    Math.min(remainingMs + 180, farewellDeadlineRef.current - Date.now() + 50)
                  );
                  return;
                }
                // Strictly close session & mic; never resume wake listener on goodbye
                stopLiveSession(false);
              };
              farewellTimerRef.current = window.setTimeout(finishShutdown, 2400);
            }
          } else if (msg.type === 'error') {
            if (msg.code === 'GEMINI_KEY_REQUIRED' || msg.code === 'GEMINI_QUOTA_EXCEEDED') {
              onGeminiKeyRequiredRef.current?.();
            }
            onErrorRef.current(msg.error || 'Gemini Live connection failed.');
            if (!preserveScreen) {
              stopLiveSession(false);
            }
          } else if (msg.type === 'closed') {
            if (statusRef.current === 'live' || statusRef.current === 'connecting') {
              stopLiveSession(false);
            }
          }
        };

        ws.onerror = () => {
          onErrorRef.current('WebSocket connection to Gemini Live failed.');
          stopLiveSession(false);
        };
      } catch (err) {
        onErrorRef.current(
          err instanceof Error ? err.message : 'Unable to access microphone for Gemini Live.'
        );
        stopLiveSession(false);
      }
    },
    [
      clearAudioQueue,
      schedulePcm24kChunk,
      sendCurrentScreenFrame,
      startUniversalLiveSession,
      stopLiveSession,
      stopWakeListener,
      teardownLiveResources,
    ]
  );

  const startScreenWatch = useCallback(async () => {
    if (screenSharingRef.current) return;

    if (!navigator.mediaDevices?.getDisplayMedia) {
      onErrorRef.current(
        'Live screen sharing is unavailable in this browser frame. Upload or paste a document screenshot below to scan for mistakes.'
      );
      return;
    }

    try {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          frameRate: { ideal: 1, max: 2 },
        },
        audio: false,
      });

      const [videoTrack] = displayStream.getVideoTracks();
      if (!videoTrack) {
        displayStream.getTracks().forEach((t) => t.stop());
        onErrorRef.current('No screen video track was selected.');
        return;
      }

      const captureVideo = document.createElement('video');
      captureVideo.muted = true;
      captureVideo.playsInline = true;
      captureVideo.srcObject = displayStream;
      await captureVideo.play().catch(() => {});

      captureVideoRef.current = captureVideo;
      screenStreamRef.current = displayStream;
      screenSharingRef.current = true;
      setScreenSharing(true);
      setScreenStream(displayStream);

      videoTrack.onended = () => {
        stopScreenWatch();
      };

      if (frameTimerRef.current) {
        clearInterval(frameTimerRef.current);
      }
      frameTimerRef.current = window.setInterval(() => {
        sendCurrentScreenFrame();
      }, 1000);

      if (!liveVoiceSupportedRef.current) {
        onErrorRef.current(
          'Screen preview active. Live Voice and 1 FPS screen-watching require a Gemini API key; upload or paste a screenshot in Document Guard to scan with your active text provider.'
        );
        return;
      }

      if (statusRef.current !== 'live' || !watchScreenModeRef.current) {
        await startLiveSession({ watchScreen: true, preserveScreen: true });
      } else {
        window.setTimeout(() => sendCurrentScreenFrame(), 250);
      }
    } catch (err) {
      stopScreenWatch();
      const message =
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Screen share was cancelled or blocked by permissions. You can paste or upload a document screenshot in Document Guard instead.'
          : err instanceof Error
            ? err.message
            : 'Unable to start screen sharing.';
      onErrorRef.current(message);
    }
  }, [sendCurrentScreenFrame, startLiveSession, stopScreenWatch]);

  // Stop wake listener immediately if user disables Wake Word mode
  useEffect(() => {
    if (!wakeWordEnabled && statusRef.current === 'wake-listening') {
      stopWakeListener();
    }
  }, [wakeWordEnabled, stopWakeListener]);

  // Refresh wake recognizer language if user switches language while listening for wake word
  useEffect(() => {
    if (statusRef.current === 'wake-listening' && wakeActiveRef.current) {
      startWakeListener();
    }
  }, [speechLang, startWakeListener]);

  useEffect(() => {
    return () => {
      wakeActiveRef.current = false;
      try {
        wakeRecRef.current?.abort?.();
      } catch {
        // ignore
      }
      try {
        wakeRecRef.current?.stop();
      } catch {
        // ignore
      }
      teardownLiveResources(false);
    };
  }, [teardownLiveResources]);

  return {
    liveStatus: status,
    liveUserDraft,
    liveAssistantDraft,
    screenSharing,
    screenStream,
    startWakeListener,
    stopWakeListener,
    startLiveSession,
    stopLiveSession,
    startScreenWatch,
    stopScreenWatch,
  };
}
