import { useEffect, useRef, useState, type FormEvent } from 'react';
import { getShortTimezoneLabel, sanitizeSearchCitations } from '../lib/location';
import type { LiveVoiceStatus } from '../lib/useJarvisLive';
import type { ChatMessage, JarvisLanguageCode, LocationPrefs } from '../types/jarvis';
import { NeuralSphereCanvas } from './NeuralSphereCanvas';

interface NeuralCorePanelProps {
  listening: boolean;
  onToggleListening: () => void;
  thinking: boolean;
  liveStatus: LiveVoiceStatus;
  liveVoiceMode?: 'gemini' | 'universal';
  assistantName?: string;
  speechLang?: string;
  language?: JarvisLanguageCode;
  onChangeLanguage?: (language: JarvisLanguageCode) => void;
  liveUserDraft: string;
  liveAssistantDraft: string;
  screenSharing: boolean;
  wakeWordEnabled: boolean;
  onStartWakeListener: () => void;
  onStopWakeListener: () => void;
  onStartLiveSession: () => void;
  onStopLiveSession: () => void;
  onStartScreenWatch: () => void;
  onStopScreenWatch: () => void;
  speakingMessageId: string | null;
  spokenReplies: boolean;
  onToggleSpokenReplies: () => void;
  onSpeakMessage: (msg: ChatMessage) => void;
  onStopSpeaking: () => void;
  messages: ChatMessage[];
  errorMessage: string | null;
  onSendMessage: (text: string, source: 'voice' | 'text') => void;
  onOpenReviewBrief: () => void;
  focusTimerSeconds: number | null;
  focusTimerRunning: boolean;
  onToggleFocusTimer: () => void;
  onResetFocusTimer: () => void;
  webSearchReady?: boolean;
  webSearchChecked?: boolean;
  webSearchProvider?: string | null;
  geminiLiveReady?: boolean;
  geminiStatus?: 'connected' | 'unverified' | 'missing' | 'rate-limited' | 'error';
  isOnline?: boolean;
  locationPrefs?: LocationPrefs;
  onOpenSetupModal?: () => void;
  onOpenApiKeysModal?: () => void;
}

interface SpeechRecognitionInstance {
  lang: string;
  interimResults: boolean;
  onresult: ((ev: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort?: () => void;
}

export function NeuralCorePanel({
  listening,
  onToggleListening,
  thinking,
  liveStatus,
  liveVoiceMode = 'gemini',
  assistantName = 'Jarvis',
  speechLang = 'en-IN',
  language = 'en-IN',
  onChangeLanguage,
  liveUserDraft,
  liveAssistantDraft,
  screenSharing,
  wakeWordEnabled,
  onStartWakeListener,
  onStopWakeListener,
  onStartLiveSession,
  onStopLiveSession,
  onStartScreenWatch,
  onStopScreenWatch,
  speakingMessageId,
  spokenReplies,
  onToggleSpokenReplies,
  onSpeakMessage,
  onStopSpeaking,
  messages,
  errorMessage,
  onSendMessage,
  onOpenReviewBrief,
  focusTimerSeconds,
  focusTimerRunning,
  onToggleFocusTimer,
  onResetFocusTimer,
  webSearchReady = true,
  webSearchChecked = false,
  webSearchProvider = null,
  geminiLiveReady = true,
  geminiStatus = 'connected',
  isOnline = true,
  locationPrefs,
  onOpenSetupModal,
  onOpenApiKeysModal,
}: NeuralCorePanelProps) {
  const [inputValue, setInputValue] = useState('');
  const [dictating, setDictating] = useState(false);
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const latestTranscriptRef = useRef('');
  const recognitionRef = useRef<SpeechRecognitionInstance | null>(null);

  useEffect(() => {
    streamEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }, [messages, thinking, liveUserDraft, liveAssistantDraft]);

  useEffect(() => {
    return () => {
      try {
        recognitionRef.current?.abort?.();
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
    };
  }, []);

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = inputValue.trim();
    if (!trimmed || thinking) return;
    setInputValue('');
    onSendMessage(trimmed, 'text');
  };

  const handleDictate = () => {
    if (thinking) return;
    if (liveStatus === 'live') {
      onStopLiveSession();
      return;
    }
    if (dictating && recognitionRef.current) {
      recognitionRef.current.stop();
      return;
    }
    if (!listening) {
      onToggleListening();
    }

    const win = window as unknown as {
      SpeechRecognition?: new () => SpeechRecognitionInstance;
      webkitSpeechRecognition?: new () => SpeechRecognitionInstance;
    };
    const SpeechRec = win.SpeechRecognition || win.webkitSpeechRecognition;

    if (SpeechRec) {
      try {
        if (liveStatus === 'wake-listening') {
          onStopWakeListener();
        }
        const rec = new SpeechRec();
        recognitionRef.current = rec;
        rec.lang = speechLang || 'en-IN';
        rec.interimResults = true;
        setDictating(true);
        latestTranscriptRef.current = '';

        rec.onresult = (ev) => {
          const transcript = Array.from(ev.results)
            .map((r) => r[0].transcript)
            .join('');
          latestTranscriptRef.current = transcript;
          setInputValue(transcript);
        };
        rec.onerror = () => {
          setDictating(false);
        };
        rec.onend = () => {
          setDictating(false);
          recognitionRef.current = null;
          const finalText = latestTranscriptRef.current.trim();
          if (finalText) {
            setInputValue('');
            onSendMessage(finalText, 'voice');
          }
        };
        rec.start();
        return;
      } catch {
        setDictating(false);
      }
    }

    document.getElementById('command-input')?.focus();
  };

  const handleSphereClick = () => {
    if (liveStatus === 'live' || liveStatus === 'connecting') {
      onStopLiveSession();
    } else if (liveStatus === 'wake-listening') {
      onStopWakeListener();
      onStartLiveSession();
    } else {
      onStartLiveSession();
    }
  };

  const statusBadge =
    screenSharing && liveStatus === 'live'
      ? 'Watching Screen · Live'
      : liveStatus === 'live'
        ? liveVoiceMode === 'universal'
          ? 'Hands-Free Voice Active'
          : 'Gemini Live Active'
        : liveStatus === 'connecting'
          ? 'Connecting Live...'
          : liveStatus === 'wake-listening'
            ? `Say "Wake up ${assistantName}"`
            : thinking
              ? 'Processing Command'
              : speakingMessageId
                ? 'Speaking'
                : listening
                  ? 'Neural Core Active'
                  : 'Standby';

  const micStatus =
    liveStatus === 'live'
      ? 'Live Audio'
      : liveStatus === 'wake-listening'
        ? 'Wake Ready'
        : dictating
          ? 'Listening...'
          : listening
            ? 'Mic Ready'
            : 'Muted';

  return (
    <div className="rounded-xl bg-surface-container-lowest border border-outline-variant p-6 flex flex-col items-center gap-4">
      <div className="w-full flex items-center justify-between gap-2">
        <span
          className={`font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium px-2.5 py-1 rounded-full border ${
            liveStatus === 'live'
              ? 'bg-secondary-container text-on-secondary-container border-secondary/40'
              : 'text-primary bg-surface-container-high border-primary/30'
          }`}
        >
          {statusBadge}
        </span>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={speakingMessageId ? onStopSpeaking : onToggleSpokenReplies}
            aria-label={
              speakingMessageId
                ? 'Stop spoken audio'
                : spokenReplies
                  ? 'Mute spoken replies'
                  : 'Enable spoken replies'
            }
            title={
              speakingMessageId
                ? 'Stop speaking'
                : spokenReplies
                  ? 'Spoken replies on'
                  : 'Spoken replies off'
            }
            className={`w-7 h-7 rounded-full border flex items-center justify-center transition-colors duration-100 cursor-pointer ${
              spokenReplies || speakingMessageId
                ? 'bg-secondary-container border-secondary/40 text-secondary'
                : 'bg-surface-container-high border-outline-variant text-on-surface-variant'
            }`}
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              {speakingMessageId
                ? 'stop_circle'
                : spokenReplies
                  ? 'volume_up'
                  : 'volume_off'}
            </span>
          </button>

          <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-secondary tabular-nums">
            {micStatus}
          </span>
        </div>
      </div>

      <NeuralSphereCanvas
        listening={listening || liveStatus !== 'idle'}
        thinking={thinking || liveStatus === 'connecting' || Boolean(speakingMessageId)}
        dictating={dictating || liveStatus === 'live'}
        onToggleListening={handleSphereClick}
      />

      <div className="text-center flex flex-col gap-1">
        <h2 className="font-headline text-[20px] leading-[26px] font-semibold text-on-surface text-balance">
          {liveStatus === 'live'
            ? `Live with ${assistantName}`
            : liveStatus === 'wake-listening'
              ? `Listening for "Wake up ${assistantName}"`
              : `Speak or type to ${assistantName}`}
        </h2>
        <p className="font-body text-[14px] leading-[20px] text-on-surface-variant text-pretty">
          {liveStatus === 'live'
            ? `Hands-free voice connected. Say "${assistantName} goodbye" to turn the mic completely off.`
            : !geminiLiveReady
              ? 'Live Voice requires a Gemini API key. Text chat uses your selected provider.'
              : `Tap the core for Gemini Live voice, or enable the "Wake up ${assistantName}" wake listener.`}
        </p>
      </div>

      {/* Live Voice Controls */}
      <div className="flex flex-wrap items-center justify-center gap-2">
        {liveStatus === 'live' || liveStatus === 'connecting' ? (
          <button
            type="button"
            onClick={onStopLiveSession}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-error-container text-on-error-container border border-error/40 font-label text-[13px] font-semibold hover:opacity-90 transition-opacity cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              call_end
            </span>
            <span>End Live Session</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={onStartLiveSession}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-full bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              graphic_eq
            </span>
            <span>Start Live Voice</span>
          </button>
        )}

        {wakeWordEnabled && liveStatus !== 'live' && liveStatus !== 'connecting' && (
          <button
            type="button"
            onClick={
              liveStatus === 'wake-listening'
                ? onStopWakeListener
                : onStartWakeListener
            }
            className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
              liveStatus === 'wake-listening'
                ? 'bg-secondary-container text-on-secondary-container border-secondary/40'
                : 'bg-surface-container-high text-on-surface border-outline-variant hover:border-secondary'
            }`}
          >
            <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
              hearing
            </span>
            <span>
              {liveStatus === 'wake-listening'
                ? 'Stop Wake Listener'
                : `Listen for "Wake up ${assistantName}"`}
            </span>
          </button>
        )}

        <button
          type="button"
          onClick={screenSharing ? onStopScreenWatch : onStartScreenWatch}
          className={`inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full border font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap ${
            screenSharing
              ? 'bg-secondary-container text-on-secondary-container border-secondary/40'
              : 'bg-surface-container-high text-on-surface border-outline-variant hover:border-primary'
          }`}
        >
          <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
            {screenSharing ? 'stop_screen_share' : 'screen_search_desktop'}
          </span>
          <span>{screenSharing ? 'Stop Screen Watch' : 'Watch Screen'}</span>
        </button>
      </div>

      {focusTimerSeconds !== null && (
        <div className="w-full rounded-lg bg-surface-container border border-secondary/40 px-4 py-2.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[18px] text-secondary" aria-hidden="true">
              timer
            </span>
            <span className="font-label text-[13px] font-semibold text-on-surface">
              Deep Focus
            </span>
            <span className="font-mono text-[13px] font-medium text-secondary tabular-nums">
              {formatDuration(focusTimerSeconds)}
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={onToggleFocusTimer}
              className="px-2.5 py-1 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[11px] font-semibold hover:border-secondary cursor-pointer"
            >
              {focusTimerRunning ? 'Pause' : 'Resume'}
            </button>
            <button
              type="button"
              onClick={onResetFocusTimer}
              className="px-2.5 py-1 rounded-full text-on-surface-variant hover:text-on-surface font-label text-[11px] font-semibold cursor-pointer"
            >
              Clear
            </button>
          </div>
        </div>
      )}

      {!geminiLiveReady && webSearchChecked && (
        <div
          role="status"
          className="w-full rounded-lg bg-surface-container border border-primary/35 px-3.5 py-2.5 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2 min-w-0">
            <span
              className="material-symbols-outlined text-[17px] text-primary shrink-0 mt-0.5"
              aria-hidden="true"
            >
              mic_off
            </span>
            <div className="min-w-0">
              <div className="font-mono text-[11px] leading-[16px] font-semibold text-primary">
                {geminiStatus === 'rate-limited'
                  ? 'Live Voice paused — Gemini quota reached'
                  : 'Live Voice requires a Gemini API key'}
              </div>
              <p className="font-body text-[12px] leading-[17px] text-on-surface-variant mt-0.5">
                {geminiStatus === 'rate-limited'
                  ? 'Your text chat provider keeps working normally. Update your Gemini key or retry after the quota resets.'
                  : 'Add your own Gemini key to enable real-time voice and screen-watch. Text chat continues with your chosen provider.'}
              </p>
            </div>
          </div>
          {(onOpenApiKeysModal || onOpenSetupModal) && (
            <button
              type="button"
              onClick={onOpenApiKeysModal || onOpenSetupModal}
              className="font-label text-[11px] font-semibold text-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer mt-0.5"
            >
              API Keys
            </button>
          )}
        </div>
      )}

      {!webSearchReady && (
        <div
          role="status"
          className="w-full rounded-lg bg-tertiary/10 border border-tertiary/40 px-3.5 py-2.5 flex items-start justify-between gap-3"
        >
          <div className="flex items-start gap-2 min-w-0">
            <span
              className="material-symbols-outlined text-[17px] text-tertiary shrink-0 mt-0.5"
              aria-hidden="true"
            >
              {isOnline ? 'key_off' : 'cloud_off'}
            </span>
            <div className="min-w-0">
              <div className="font-mono text-[11px] leading-[16px] font-semibold text-tertiary">
                Live Web Search: Offline / Needs API Key
              </div>
              <p className="font-body text-[12px] leading-[17px] text-on-surface-variant mt-0.5">
                {isOnline
                  ? 'Add a Gemini, Tavily, or Serper key in API Keys & Providers for live weather, scores, and news. Local tasks, notes, memories, and workflows still work.'
                  : 'Reconnect to run live web lookups. Local tasks, notes, memories, and workflows still work.'}
              </p>
            </div>
          </div>
          {(onOpenApiKeysModal || onOpenSetupModal) && (
            <button
              type="button"
              onClick={onOpenApiKeysModal || onOpenSetupModal}
              className="font-label text-[11px] font-semibold text-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer mt-0.5"
            >
              Setup
            </button>
          )}
        </div>
      )}

      {/* Location Default & Live Grounding Line */}
      <div className="w-full flex flex-wrap items-center justify-between gap-2 pt-1 text-[11px] font-mono text-on-surface-variant">
        {onOpenSetupModal ? (
          <button
            type="button"
            onClick={onOpenSetupModal}
            className="inline-flex items-center gap-1 hover:text-primary transition-colors cursor-pointer min-w-0"
            title="Configure default city and timezone for weather and local queries"
          >
            <span className="material-symbols-outlined text-[14px] shrink-0" aria-hidden="true">
              location_on
            </span>
            <span className="truncate">
              {locationPrefs?.defaultCity
                ? `${locationPrefs.defaultCity} · ${getShortTimezoneLabel(locationPrefs.defaultTimezone)}`
                : `Set default city · ${getShortTimezoneLabel(locationPrefs?.defaultTimezone || 'UTC')}`}
            </span>
          </button>
        ) : (
          <span />
        )}
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          {onChangeLanguage && (
            <div
              role="group"
              aria-label="Assistant language"
              className="inline-flex items-center rounded-lg bg-surface-container border border-outline-variant p-0.5"
            >
              <button
                type="button"
                aria-pressed={language !== 'hi-IN' && language.startsWith('en-')}
                onClick={() => onChangeLanguage('en-IN')}
                title="English (India · en-IN)"
                className={`px-2.5 py-1 rounded-md font-label text-[11px] font-medium transition-colors duration-150 whitespace-nowrap cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
                  language !== 'hi-IN' && language.startsWith('en-')
                    ? 'bg-surface-container-highest text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                English
              </button>
              <button
                type="button"
                aria-pressed={language === 'hi-IN'}
                onClick={() => onChangeLanguage('hi-IN')}
                title="Hindi (Devanagari · hi-IN)"
                lang="hi"
                className={`px-2.5 py-1 rounded-md font-label text-[11px] font-medium transition-colors duration-150 whitespace-nowrap cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
                  language === 'hi-IN'
                    ? 'bg-surface-container-highest text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                हिन्दी
              </button>
            </div>
          )}
          {webSearchReady && webSearchChecked && (
            <span className="inline-flex items-center gap-1 text-secondary whitespace-nowrap shrink-0">
              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                language
              </span>
              <span>
                {webSearchProvider === 'tavily'
                  ? 'Tavily Search ready'
                  : webSearchProvider === 'serper'
                    ? 'Serper Search ready'
                    : webSearchProvider === 'openrouter_online'
                      ? 'OpenRouter Web ready'
                      : 'Google Search grounded'}
              </span>
            </span>
          )}
        </div>
      </div>

      {/* Live Voice Transcript & AI Chat Box */}
      <div
        id="command-stream"
        className="w-full max-h-80 overflow-y-auto flex flex-col gap-2.5 border-t border-outline-variant pt-4 pr-1"
      >
        {messages.length === 0 && !liveUserDraft && !liveAssistantDraft ? (
          <div className="rounded-xl bg-surface-container p-4 border border-outline-variant text-center">
            <p className="font-body text-[13px] text-on-surface-variant">
              Tap Start Live Voice or say &ldquo;Wake up {assistantName}&rdquo; for a greeting and live chat. Say &ldquo;{assistantName} goodbye&rdquo; to turn the mic completely off.
            </p>
          </div>
        ) : (
          messages.map((msg) =>
            msg.role === 'user' ? (
              <div key={msg.id} className="flex flex-col items-end gap-1">
                <div className="flex items-center gap-1 text-on-surface-variant">
                  <span
                    className={`material-symbols-outlined text-[14px] ${
                      msg.source === 'voice' ? 'text-primary' : 'text-on-surface-variant'
                    }`}
                    aria-hidden="true"
                  >
                    {msg.source === 'voice' ? 'mic' : 'chat_bubble'}
                  </span>
                  <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums">
                    {msg.source === 'voice' ? 'Voice' : 'You'} • {msg.timestamp}
                  </span>
                </div>
                <div className="rounded-xl bg-surface-container-high border border-outline-variant px-4 py-2 max-w-full">
                  <p className="font-body text-[14px] leading-[20px] text-on-surface text-pretty">
                    {msg.text}
                  </p>
                </div>
              </div>
            ) : (
              <div key={msg.id} className="flex flex-col items-start gap-1">
                <div className="w-full flex items-center justify-between">
                  <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-primary">
                    {assistantName} • {msg.timestamp}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      speakingMessageId === msg.id
                        ? onStopSpeaking()
                        : onSpeakMessage(msg)
                    }
                    aria-label={
                      speakingMessageId === msg.id
                        ? 'Stop playback'
                        : 'Play spoken reply'
                    }
                    className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant hover:text-secondary cursor-pointer"
                  >
                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                      {speakingMessageId === msg.id ? 'stop' : 'volume_up'}
                    </span>
                    <span>{speakingMessageId === msg.id ? 'Stop' : 'Listen'}</span>
                  </button>
                </div>
                <div className="w-full rounded-xl bg-surface-container p-4 border border-outline-variant flex flex-col gap-2">
                  <p className="font-body text-[14px] leading-[20px] text-on-surface text-pretty">
                    {msg.text}
                  </p>
                  {msg.actionsApplied && msg.actionsApplied.length > 0 && (
                    <div className="font-mono text-[11px] text-secondary">
                      {msg.actionsApplied.join(' · ')}
                    </div>
                  )}
                  {(() => {
                    const safeSources = sanitizeSearchCitations(msg.sources);
                    if (safeSources.length === 0 && !msg.groundedAt) return null;
                    return (
                      <div className="border-t border-outline-variant/60 pt-2 mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] leading-[16px] text-on-surface-variant tabular-nums">
                        {msg.groundedAt && <span>Checked {msg.groundedAt}</span>}
                        {msg.groundedAt && safeSources.length > 0 && (
                          <span aria-hidden="true">·</span>
                        )}
                        {safeSources.length > 0 && (
                          <span className="inline-flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                            <span>Sources:</span>
                            {safeSources.map((src, idx) => (
                              <span key={src.url} className="inline-flex items-center">
                                <a
                                  href={src.url}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="text-primary hover:underline break-words"
                                >
                                  {src.title}
                                </a>
                                {idx < safeSources.length - 1 && (
                                  <span className="text-on-surface-variant">,</span>
                                )}
                              </span>
                            ))}
                          </span>
                        )}
                      </div>
                    );
                  })()}
                  {msg.ctaLabel && msg.ctaAction === 'open-review-brief' && (
                    <div className="pt-1 flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onOpenReviewBrief}
                        className="flex-1 inline-flex items-center justify-center px-4 py-1.5 rounded-full bg-primary text-on-primary font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 hover:bg-primary-container hover:text-on-primary-container cursor-pointer"
                      >
                        {msg.ctaLabel}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )
          )
        )}

        {liveUserDraft && (
          <div className="flex flex-col items-end gap-1">
            <span className="font-mono text-[11px] text-primary">Voice (live)</span>
            <div className="rounded-xl bg-surface-container-high border border-primary/40 px-4 py-2 max-w-full">
              <p className="font-body text-[14px] leading-[20px] text-on-surface text-pretty">
                {liveUserDraft}
              </p>
            </div>
          </div>
        )}

        {liveAssistantDraft && (
          <div className="flex flex-col items-start gap-1">
            <span className="font-mono text-[11px] text-secondary">
              {assistantName} (speaking)
            </span>
            <div className="w-full rounded-xl bg-surface-container p-4 border border-secondary/40">
              <p className="font-body text-[14px] leading-[20px] text-on-surface text-pretty">
                {liveAssistantDraft}
              </p>
            </div>
          </div>
        )}

        {thinking && (
          <div className="flex flex-col items-start gap-1">
            <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-primary">
              {assistantName}
            </span>
            <div className="w-full rounded-xl bg-surface-container p-4 border border-primary/30">
              <p className="font-mono text-[12px] text-on-surface-variant">
                Synthesizing response...
              </p>
            </div>
          </div>
        )}

        {errorMessage && (
          <div
            role="alert"
            className="w-full rounded-xl bg-error-container/60 border border-error/40 px-4 py-2.5 text-on-error-container font-body text-[13px]"
          >
            {errorMessage}
          </div>
        )}

        <div ref={streamEndRef} />
      </div>

      {/* Quick-Action Chips & Voice/Text Chat Input */}
      <form onSubmit={handleSubmit} className="w-full flex flex-col gap-2 pt-1">
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          <button
            type="button"
            disabled={thinking}
            onClick={() => onSendMessage('Summarize my unread priority emails', 'text')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[12px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 hover:bg-surface-bright hover:border-primary/50 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            Summarize inbox
          </button>
          <button
            type="button"
            disabled={thinking}
            onClick={() => onSendMessage('Plan my top 3 priorities for today', 'text')}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[12px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 hover:bg-surface-bright hover:text-primary cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            <span className="material-symbols-outlined text-[15px] text-primary" aria-hidden="true">
              auto_awesome
            </span>
            <span>Plan my day</span>
          </button>
          <button
            type="button"
            disabled={thinking}
            onClick={() =>
              onSendMessage(
                'Create an Instagram Reel script and hook using create_work_item about behind-the-scenes daily productivity.',
                'text'
              )
            }
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[12px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 hover:bg-surface-bright hover:border-primary/50 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            Plan IG Reel
          </button>
          <button
            type="button"
            disabled={thinking}
            onClick={() =>
              onSendMessage(
                'Build a sleek dark-mode portfolio website for a digital creator with projects, services, and a booking section.',
                'text'
              )
            }
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[12px] leading-[18px] tracking-[0.25px] font-semibold transition-colors duration-100 hover:bg-surface-bright hover:border-primary/50 cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
          >
            Build a website
          </button>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            id="dictate-btn"
            type="button"
            aria-label={dictating ? 'Stop dictation' : 'Dictate with voice'}
            onClick={handleDictate}
            disabled={thinking}
            className={`inline-flex items-center justify-center w-10 h-10 shrink-0 rounded-full border transition-colors duration-100 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
              dictating
                ? 'bg-primary text-on-primary border-primary'
                : 'bg-surface-container-high text-primary border-primary/40 hover:bg-surface-bright'
            }`}
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              {dictating ? 'mic_off' : 'mic'}
            </span>
          </button>

          <label className="flex-1 relative flex items-center">
            <span className="sr-only">Chat or dictate to Jarvis</span>
            <input
              id="command-input"
              type="text"
              lang={language === 'hi-IN' ? 'hi' : speechLang}
              value={inputValue}
              onChange={(e) => setInputValue(e.target.value)}
              placeholder={
                language === 'hi-IN'
                  ? 'संदेश लिखें या बोलने के लिए माइक दबाएं...'
                  : 'Type or tap mic to speak...'
              }
              className="w-full rounded-full bg-surface-container-low border border-outline-variant px-4 py-2 font-body text-[14px] leading-[20px] text-on-surface placeholder:text-outline focus:border-primary focus:ring-1 focus:ring-primary focus:outline-none"
            />
          </label>

          <button
            type="submit"
            disabled={thinking || !inputValue.trim()}
            aria-label="Send message"
            className="inline-flex items-center justify-center w-10 h-10 shrink-0 rounded-full bg-primary text-on-primary transition-colors duration-100 hover:bg-primary-container disabled:opacity-50 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary"
          >
            <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
              arrow_upward
            </span>
          </button>
        </div>
      </form>
    </div>
  );
}

function formatDuration(totalSeconds: number): string {
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}
