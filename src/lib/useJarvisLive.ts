import { useCallback, useEffect, useRef, useState } from 'react';
import type { JarvisAction, MistakeSeverity, TtsVoiceName } from '../types/jarvis';

export type LiveVoiceStatus = 'idle' | 'wake-listening' | 'connecting' | 'live';

export interface LiveMistakePayload {
  documentContext: string;
  issue: string;
  severity: MistakeSeverity;
  suggestedFix: string;
}

interface UseJarvisLiveOptions {
  voiceName: TtsVoiceName;
  wakeWordEnabled: boolean;
  liveVoiceSupported?: boolean;
  getWorkspaceContext: () => Record<string, unknown>;
  onAction: (action: JarvisAction) => void;
  onMistake: (mistake: LiveMistakePayload) => void;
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
  voiceName,
  wakeWordEnabled,
  liveVoiceSupported = true,
  getWorkspaceContext,
  onAction,
  onMistake,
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
  const frameTimerRef = useRef<number | null>(null);
  const lastFrameSentAtRef = useRef(0);

  const userDraftRef = useRef('');
  const assistantDraftRef = useRef('');

  const voiceNameRef = useRef(voiceName);
  voiceNameRef.current = voiceName;
  const wakeEnabledRef = useRef(wakeWordEnabled);
  wakeEnabledRef.current = wakeWordEnabled;
  const liveVoiceSupportedRef = useRef(liveVoiceSupported);
  liveVoiceSupportedRef.current = liveVoiceSupported;
  const getContextRef = useRef(getWorkspaceContext);
  getContextRef.current = getWorkspaceContext;
  const onActionRef = useRef(onAction);
  onActionRef.current = onAction;
  const onMistakeRef = useRef(onMistake);
  onMistakeRef.current = onMistake;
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
      try {
        wakeRecRef.current.onend = null;
        wakeRecRef.current.stop();
      } catch {
        // ignore
      }
      wakeRecRef.current = null;
    }
    if (statusRef.current === 'wake-listening') {
      setStatusSynced('idle');
    }
  }, []);

  const teardownLiveResources = useCallback(
    (preserveScreen = false) => {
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
        try {
          universalRecRef.current.onresult = null;
          universalRecRef.current.onend = null;
          universalRecRef.current.onerror = null;
          universalRecRef.current.stop();
        } catch {
          // ignore
        }
        universalRecRef.current = null;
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
        rec.lang = 'en-US';

        rec.onresult = (ev) => {
          const transcript = Array.from(ev.results)
            .map((r) => r[0].transcript)
            .join(' ');
          if (/\b(hi|hey)[\s,]+jarvis\b/i.test(transcript)) {
            stopWakeListener();
            void startLiveSession({ watchScreen: screenSharingRef.current });
          }
        };

        rec.onerror = (ev) => {
          if (ev.error === 'not-allowed' || ev.error === 'service-not-allowed') {
            wakeActiveRef.current = false;
            setStatusSynced('idle');
            onErrorRef.current('Microphone permission is required for "Hi Jarvis" wake detection.');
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
      const res = await fetch('/api/jarvis/tts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          text: cleanText,
          voice: voiceNameRef.current,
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
          utter.rate = 1.03;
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
      teardownLiveResources(false);
      setStatusSynced('idle');
      if (resumeWake && wakeEnabledRef.current) {
        window.setTimeout(() => startWakeListener(), 300);
      }
    },
    [startWakeListener, teardownLiveResources]
  );

  const startUniversalLiveSession = useCallback(async () => {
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

    universalLoopActiveRef.current = true;
    universalHistoryRef.current = [];
    setStatusSynced('live');

    const listenNextTurn = () => {
      if (!universalLoopActiveRef.current || statusRef.current !== 'live') return;

      try {
        const rec = new SpeechRec();
        universalRecRef.current = rec;
        rec.continuous = false;
        rec.interimResults = true;
        rec.lang = 'en-US';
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

          if (/\bgood\s?bye[\s,]+jarvis\b/i.test(spoken)) {
            onTurnTranscriptRef.current('user', spoken);
            const byeLine = 'Standing by whenever you need me.';
            assistantDraftRef.current = byeLine;
            setLiveAssistantDraft(byeLine);
            void speakUniversalReply(byeLine).then(() => {
              if (universalLoopActiveRef.current) {
                stopLiveSession(true);
              }
            });
            return;
          }

          void (async () => {
            onTurnTranscriptRef.current('user', spoken);
            setLiveAssistantDraft('Thinking...');

            const ctrl = new AbortController();
            universalAbortRef.current = ctrl;

            try {
              const res = await fetch('/api/jarvis/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: ctrl.signal,
                body: JSON.stringify({
                  message: spoken,
                  history: universalHistoryRef.current,
                  workspaceContext: getContextRef.current(),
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

    listenNextTurn();
  }, [speakUniversalReply, stopLiveSession]);

  const startLiveSession = useCallback(
    async (options?: { watchScreen?: boolean; preserveScreen?: boolean }) => {
      const watchScreen = Boolean(options?.watchScreen ?? screenSharingRef.current);
      const preserveScreen = Boolean(options?.preserveScreen);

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
        await startUniversalLiveSession();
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
              voiceName: voiceNameRef.current,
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
            error?: string;
          };

          if (msg.type === 'ready') {
            setStatusSynced('live');

            const source = inputCtx.createMediaStreamSource(stream);
            const processor = inputCtx.createScriptProcessor(4096, 1, 1);
            processorRef.current = processor;

            processor.onaudioprocess = (e) => {
              if (wsRef.current?.readyState !== WebSocket.OPEN) return;
              if (statusRef.current !== 'live') return;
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
          } else if (msg.type === 'action' && msg.name) {
            onActionRef.current({ name: msg.name, args: msg.args ?? {} });
          } else if (msg.type === 'farewell') {
            if (!farewellTimerRef.current) {
              farewellTimerRef.current = window.setTimeout(() => {
                stopLiveSession(true);
              }, 2200);
            }
          } else if (msg.type === 'error') {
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
          'Screen preview active. Live 1 FPS video watching requires GEMINI_API_KEY; upload or paste a screenshot in Document Guard to scan with your active AI.'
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

  useEffect(() => {
    return () => {
      wakeActiveRef.current = false;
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
