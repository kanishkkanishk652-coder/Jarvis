import {
  getPersonaOption,
  HUMOR_OPTIONS,
  LANGUAGE_OPTIONS,
  PERSONA_OPTIONS,
  TTS_VOICE_OPTIONS,
} from '../data/initialWorkspace';
import type {
  CaptureMode,
  HumorStyle,
  JarvisLanguageCode,
  TtsVoiceName,
  VoiceGestureConfig,
} from '../types/jarvis';

interface VoiceGestureCardProps {
  config: VoiceGestureConfig;
  onChange: (next: VoiceGestureConfig) => void;
  onTestVoice?: () => void;
  testingVoice?: boolean;
  geminiLiveReady?: boolean;
  onOpenApiKeysModal?: () => void;
}

const CAPTURE_MODES: Array<{ value: CaptureMode; label: string }> = [
  { value: 'Wake "Jarvis"', label: 'Wake Word' },
  { value: 'Push-to-Talk', label: 'Push-to-Talk' },
  { value: 'Whisper Mode', label: 'Whisper' },
];

export function VoiceGestureCard({
  config,
  onChange,
  onTestVoice,
  testingVoice = false,
  geminiLiveReady = true,
  onOpenApiKeysModal,
}: VoiceGestureCardProps) {
  const activePersona = getPersonaOption(config.persona);
  const activeHumor =
    HUMOR_OPTIONS.find((opt) => opt.value === config.humorStyle) ??
    HUMOR_OPTIONS[0];
  const isPureAi = activePersona.id === 'friday';

  return (
    <div
      id="voice-gesture-config"
      className="rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
          Voice &amp; Gesture
        </h2>
        <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-secondary">
          Audio &amp; Cam
        </span>
      </div>

      {!geminiLiveReady && (
        <div className="rounded-lg bg-surface-container border border-primary/35 px-3 py-2 flex items-center justify-between gap-2">
          <span className="font-body text-[11px] text-on-surface-variant">
            Live Voice requires a Gemini API key.
          </span>
          {onOpenApiKeysModal && (
            <button
              type="button"
              onClick={onOpenApiKeysModal}
              className="font-label text-[11px] font-semibold text-primary hover:underline whitespace-nowrap shrink-0 cursor-pointer"
            >
              Add Key
            </button>
          )}
        </div>
      )}

      {/* Spoken Replies Toggle, Voice Personas, Language & Humor */}
      <div className="rounded-lg bg-surface-container p-4 border border-outline-variant flex flex-col gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <span
              className="material-symbols-outlined text-[20px] text-primary shrink-0"
              aria-hidden="true"
            >
              record_voice_over
            </span>
            <div className="flex flex-col min-w-0">
              <span className="font-body text-[14px] leading-[20px] text-on-surface truncate">
                Spoken Replies
              </span>
              <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-on-surface-variant truncate">
                Speak {activePersona.name}&rsquo;s answers aloud
              </span>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={config.spokenReplies}
            aria-label="Spoken Replies"
            onClick={() =>
              onChange({ ...config, spokenReplies: !config.spokenReplies })
            }
            className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-secondary ${
              config.spokenReplies ? 'bg-secondary' : 'bg-surface-container-highest'
            }`}
          >
            <span
              className={`pointer-events-none inline-block h-5 w-5 rounded-full transition-transform duration-100 ${
                config.spokenReplies
                  ? 'translate-x-5 bg-on-secondary'
                  : 'translate-x-0 bg-outline'
              }`}
            />
          </button>
        </div>

        {/* Assistant Persona Selector */}
        <div className="flex flex-col gap-2 pt-2 border-t border-outline-variant">
          <div className="flex items-center justify-between gap-2">
            <span className="font-label text-[12px] font-semibold text-on-surface-variant">
              AI Voice Persona
            </span>
            <span className="font-mono text-[11px] text-primary">
              {activePersona.badge}
            </span>
          </div>
          <div
            className="grid grid-cols-2 gap-1.5"
            role="radiogroup"
            aria-label="Select AI voice persona"
          >
            {PERSONA_OPTIONS.map((persona) => {
              const selected = activePersona.id === persona.id;
              return (
                <button
                  key={persona.id}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  onClick={() =>
                    onChange({
                      ...config,
                      persona: persona.id,
                      voiceName: persona.defaultVoice,
                      humorStyle: persona.defaultHumor,
                    })
                  }
                  className={`flex items-start gap-2 rounded-lg border p-2.5 text-left transition-colors duration-100 cursor-pointer focus-visible:outline-2 focus-visible:outline-primary ${
                    selected
                      ? 'bg-primary/12 border-primary/60 text-on-surface'
                      : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant hover:border-primary/40 hover:text-on-surface'
                  }`}
                >
                  <span
                    className={`material-symbols-outlined text-[18px] mt-0.5 shrink-0 ${
                      selected ? 'text-primary' : 'text-on-surface-variant'
                    }`}
                    aria-hidden="true"
                  >
                    {persona.icon}
                  </span>
                  <div className="flex flex-col min-w-0">
                    <span className="font-label text-[13px] leading-[16px] font-semibold text-on-surface truncate">
                      {persona.name}
                    </span>
                    <span className="font-mono text-[10px] leading-[14px] text-on-surface-variant truncate">
                      {persona.badge}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
          <p className="font-body text-[11px] leading-[15px] text-on-surface-variant">
            {activePersona.description}
          </p>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-outline-variant">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            Voice Sound
          </span>
          <select
            aria-label="Underlying voice sound"
            value={config.voiceName}
            onChange={(e) =>
              onChange({ ...config, voiceName: e.target.value as TtsVoiceName })
            }
            className="max-w-[190px] rounded-full bg-surface-container-lowest border border-outline-variant px-3 py-1 font-mono text-[11px] text-primary focus:border-primary focus:outline-none cursor-pointer truncate"
          >
            {TTS_VOICE_OPTIONS.map((voice) => (
              <option key={voice.value} value={voice.value}>
                {voice.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-outline-variant">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            Language
          </span>
          <select
            aria-label="Assistant language"
            value={config.language}
            onChange={(e) =>
              onChange({
                ...config,
                language: e.target.value as JarvisLanguageCode,
              })
            }
            className="max-w-[190px] rounded-full bg-surface-container-lowest border border-outline-variant px-3 py-1 font-mono text-[11px] text-primary focus:border-primary focus:outline-none cursor-pointer truncate"
          >
            {LANGUAGE_OPTIONS.map((opt) => (
              <option key={opt.code} value={opt.code}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        <div className="flex flex-col gap-1.5 pt-2 border-t border-outline-variant">
          <div className="flex items-center justify-between gap-2">
            <span className="font-label text-[12px] font-semibold text-on-surface-variant">
              Humor &amp; Tone
            </span>
            <select
              aria-label="Humor and tone"
              value={isPureAi ? 'classic' : config.humorStyle}
              disabled={isPureAi}
              onChange={(e) =>
                onChange({ ...config, humorStyle: e.target.value as HumorStyle })
              }
              className="rounded-full bg-surface-container-lowest border border-outline-variant px-3 py-1 font-mono text-[11px] text-primary focus:border-primary focus:outline-none cursor-pointer disabled:opacity-55 disabled:cursor-not-allowed"
            >
              {HUMOR_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>
          <span className="font-body text-[11px] leading-[15px] text-on-surface-variant">
            {isPureAi
              ? 'Friday stays strictly objective and purely functional.'
              : activeHumor.description}
          </span>
        </div>

        <label className="flex flex-col gap-1 pt-2 border-t border-outline-variant">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            Custom Style Note
          </span>
          <input
            type="text"
            maxLength={240}
            value={config.customVoiceStyle}
            onChange={(e) =>
              onChange({
                ...config,
                customVoiceStyle: e.target.value.slice(0, 240),
              })
            }
            placeholder="e.g. Dry jokes about coffee & coding"
            className="w-full rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-1.5 font-body text-[12px] leading-[18px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
          />
        </label>

        <label className="flex flex-col gap-1">
          <span className="font-label text-[12px] font-semibold text-on-surface-variant">
            Custom Wake Greeting
          </span>
          <input
            type="text"
            maxLength={160}
            value={config.customGreeting}
            onChange={(e) =>
              onChange({
                ...config,
                customGreeting: e.target.value.slice(0, 160),
              })
            }
            placeholder={`e.g. ${activePersona.name} online. What's first?`}
            className="w-full rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-1.5 font-body text-[12px] leading-[18px] text-on-surface placeholder:text-outline focus:border-primary focus:outline-none"
          />
        </label>

        <div className="flex items-center justify-between gap-2 pt-2 border-t border-outline-variant">
          <span className="font-body text-[11px] leading-[15px] text-on-surface-variant">
            &ldquo;Wake up {activePersona.name}&rdquo; greets &middot; &ldquo;{activePersona.name} goodbye&rdquo; shuts mic off
          </span>
          {onTestVoice && (
            <button
              type="button"
              onClick={onTestVoice}
              disabled={testingVoice}
              className="inline-flex items-center gap-1 rounded-full bg-surface-container-high border border-outline-variant px-3 py-1 font-label text-[11px] font-semibold text-on-surface hover:border-primary hover:text-primary transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
            >
              <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                {testingVoice ? 'graphic_eq' : 'play_arrow'}
              </span>
              <span>{testingVoice ? 'Playing...' : 'Test Voice'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Voice Capture Mode */}
      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <span className="font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold text-on-surface">
            Capture Mode
          </span>
          <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-primary">
            {config.captureMode === 'Wake "Jarvis"'
              ? `Wake "${activePersona.name}"`
              : config.captureMode}
          </span>
        </div>
        <div
          className="grid grid-cols-3 gap-1 rounded-full bg-surface-container-lowest p-1 border border-outline-variant"
          role="group"
          aria-label="Voice capture mode"
        >
          {CAPTURE_MODES.map((mode) => {
            const active = config.captureMode === mode.value;
            return (
              <button
                key={mode.value}
                type="button"
                onClick={() => onChange({ ...config, captureMode: mode.value })}
                className={`px-2 py-1 rounded-full font-label text-[11px] leading-[16px] tracking-[0.5px] font-semibold transition-colors duration-100 cursor-pointer whitespace-nowrap truncate ${
                  active
                    ? 'bg-surface-container-high text-primary'
                    : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {mode.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Mic Sensitivity Slider */}
      <div className="rounded-lg bg-surface-container p-4 border border-outline-variant flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold text-on-surface">
            Wake Sensitivity
          </span>
          <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-secondary tabular-nums">
            {config.micSensitivity}%
          </span>
        </div>
        <input
          id="mic-sens-slider"
          type="range"
          min={10}
          max={100}
          value={config.micSensitivity}
          onChange={(e) =>
            onChange({ ...config, micSensitivity: Number(e.target.value) })
          }
          aria-label="Wake word microphone sensitivity"
          className="w-full accent-primary bg-surface-container-lowest h-1.5 rounded-full cursor-pointer"
        />
      </div>

      {/* Spatial Gesture Toggles */}
      <div className="flex flex-col gap-2">
        <GestureToggleRow
          icon="waving_hand"
          iconTone="text-primary"
          title="Palm-Wave Mute"
          subtitle="Pause mic & alerts"
          checked={config.palmWaveMute}
          onToggle={() =>
            onChange({ ...config, palmWaveMute: !config.palmWaveMute })
          }
        />
        <GestureToggleRow
          icon="pinch"
          iconTone="text-secondary"
          title="Air-Pinch Scroll"
          subtitle="Scroll chat & briefings"
          checked={config.airPinchScroll}
          onToggle={() =>
            onChange({ ...config, airPinchScroll: !config.airPinchScroll })
          }
        />
        <GestureToggleRow
          icon="visibility"
          iconTone="text-on-surface-variant"
          title="Gaze-to-Wake"
          subtitle="Wake when facing display"
          checked={config.gazeToWake}
          onToggle={() =>
            onChange({ ...config, gazeToWake: !config.gazeToWake })
          }
        />
      </div>
    </div>
  );
}

interface GestureToggleRowProps {
  icon: string;
  iconTone: string;
  title: string;
  subtitle: string;
  checked: boolean;
  onToggle: () => void;
}

function GestureToggleRow({
  icon,
  iconTone,
  title,
  subtitle,
  checked,
  onToggle,
}: GestureToggleRowProps) {
  return (
    <div className="flex items-center justify-between rounded-lg bg-surface-container p-4 border border-outline-variant gap-2">
      <div className="flex items-center gap-2.5 min-w-0">
        <span
          className={`material-symbols-outlined text-[20px] shrink-0 ${iconTone}`}
          aria-hidden="true"
        >
          {icon}
        </span>
        <div className="flex flex-col min-w-0">
          <span className="font-body text-[14px] leading-[20px] text-on-surface truncate">
            {title}
          </span>
          <span className="font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium text-on-surface-variant truncate">
            {subtitle}
          </span>
        </div>
      </div>

      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={title}
        onClick={onToggle}
        className={`relative inline-flex h-6 w-11 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-100 focus-visible:outline-2 focus-visible:outline-secondary ${
          checked ? 'bg-secondary' : 'bg-surface-container-highest'
        }`}
      >
        <span
          className={`pointer-events-none inline-block h-5 w-5 rounded-full transition-transform duration-100 ${
            checked ? 'translate-x-5 bg-on-secondary' : 'translate-x-0 bg-outline'
          }`}
        />
      </button>
    </div>
  );
}
