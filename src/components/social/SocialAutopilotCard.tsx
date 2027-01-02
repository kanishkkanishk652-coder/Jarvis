import { useEffect, useState } from 'react';
import { Clapperboard, KeyRound, Play, Sparkles } from 'lucide-react';
import { getWebAuthHeaders } from '../../lib/firebase';
import type { WorkPlatform } from '../../types/jarvis';
import type { SocialSectionId } from './socialMeta';

interface CoachPlan {
  summary: string;
  recommendedIdea: string;
  recommendedFormat: string;
  aspectRatio: '9:16' | '16:9' | '1:1';
  hook: string;
  steps: string[];
  postingCadence: string;
  captionTemplate: string;
  hashtags: string[];
  usedAi: boolean;
}

interface SocialAutopilotCardProps {
  connectedAccountsCount: number;
  onNavigate: (section: SocialSectionId) => void;
  onOpenApiKeysModal?: () => void;
  onAskJarvisCreate?: (payload: {
    platform: WorkPlatform;
    format: string;
    topic: string;
  }) => void;
}

const TARGET_PLATFORM_OPTIONS: Array<{ id: WorkPlatform; label: string }> = [
  { id: 'youtube', label: 'YouTube' },
  { id: 'instagram', label: 'Instagram' },
  { id: 'facebook', label: 'Facebook' },
  { id: 'linkedin', label: 'LinkedIn' },
  { id: 'x', label: 'X' },
  { id: 'threads', label: 'Threads' },
  { id: 'pinterest', label: 'Pinterest' },
];

export function SocialAutopilotCard({
  connectedAccountsCount,
  onNavigate,
  onOpenApiKeysModal,
  onAskJarvisCreate,
}: SocialAutopilotCardProps) {
  const [goal, setGoal] = useState('');
  const [selectedPlatforms, setSelectedPlatforms] = useState<WorkPlatform[]>(['youtube', 'instagram']);
  const [loadingPlan, setLoadingPlan] = useState(false);
  const [plan, setPlan] = useState<CoachPlan | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [videoReadyCount, setVideoReadyCount] = useState<number | null>(null);
  const [voiceReadyCount, setVoiceReadyCount] = useState<number | null>(null);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const headers = await getWebAuthHeaders();
        const res = await fetch('/api/studio/providers', { headers });
        if (!res.ok) return;
        const json = await res.json();
        if (!active) return;
        const videoProviders = Array.isArray(json?.videoProviders) ? json.videoProviders : [];
        const voiceProviders = Array.isArray(json?.voiceProviders) ? json.voiceProviders : [];
        setVideoReadyCount(
          videoProviders.filter((p: { configured?: boolean; available?: boolean }) => p.configured || p.available).length
        );
        setVoiceReadyCount(
          voiceProviders.filter((p: { configured?: boolean; available?: boolean }) => p.configured || p.available).length
        );
      } catch {
        // Leave counts null if studio providers endpoint is unavailable
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const togglePlatform = (id: WorkPlatform) => {
    setSelectedPlatforms((prev) =>
      prev.includes(id)
        ? prev.length > 1
          ? prev.filter((p) => p !== id)
          : prev
        : [...prev, id]
    );
  };

  const handleGeneratePlan = async () => {
    const clean = goal.trim();
    if (!clean) {
      setErrorMsg('Tell Jarvis what you want to create, grow, or upload.');
      return;
    }
    setLoadingPlan(true);
    setErrorMsg(null);
    try {
      const headers = { ...(await getWebAuthHeaders()), 'Content-Type': 'application/json' };
      const res = await fetch('/api/social/autopilot/coach', {
        method: 'POST',
        headers,
        body: JSON.stringify({ goal: clean, platforms: selectedPlatforms }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok || !json.plan) {
        throw new Error(json.error || 'Could not generate action plan.');
      }
      setPlan(json.plan as CoachPlan);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Could not build plan.');
    } finally {
      setLoadingPlan(false);
    }
  };

  const handleLaunchCreation = () => {
    if (!plan) return;
    if (onAskJarvisCreate) {
      onAskJarvisCreate({
        platform: selectedPlatforms[0] || 'youtube',
        format: plan.recommendedFormat,
        topic: `${plan.recommendedIdea}. Hook: ${plan.hook}`,
      });
    }
    onNavigate('studio');
  };

  return (
    <section
      aria-label="Jarvis Social Autopilot and Coach"
      className="rounded-xl bg-surface-container border border-outline-variant p-5 flex flex-col gap-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-primary shrink-0" aria-hidden="true" />
            <h4 className="font-title text-[15px] font-semibold text-on-surface">
              Jarvis Social Autopilot &amp; Coach
            </h4>
          </div>
          <p className="font-body text-[12px] text-on-surface-variant mt-1">
            Once your API keys and social accounts are connected, Jarvis coaches you step by step, creates scripts &amp; videos in Studio, and queues uploads across your platforms — always pausing for your approval before posting live.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenApiKeysModal && (
            <button
              type="button"
              onClick={onOpenApiKeysModal}
              className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-surface-container-low border border-outline-variant hover:border-primary/60 text-on-surface font-label text-[12px] cursor-pointer"
            >
              <KeyRound className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
              API keys
            </button>
          )}
          <button
            type="button"
            onClick={() => onNavigate('accounts')}
            className="px-3 h-8 rounded-lg bg-surface-container-low border border-outline-variant hover:border-primary/60 text-on-surface font-label text-[12px] cursor-pointer"
          >
            {connectedAccountsCount} connected
          </button>
          <button
            type="button"
            onClick={() => onNavigate('queue')}
            className="px-3 h-8 rounded-lg bg-surface-container-low border border-outline-variant hover:border-primary/60 text-on-surface font-label text-[12px] cursor-pointer"
          >
            Publish queue
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-on-surface-variant">
        <span>Accounts: {connectedAccountsCount > 0 ? `${connectedAccountsCount} ready` : 'connect in Accounts'}</span>
        <span>Video engines: {videoReadyCount === null ? 'checking…' : videoReadyCount > 0 ? `${videoReadyCount} ready` : 'add key in API keys'}</span>
        <span>Voiceover engines: {voiceReadyCount === null ? 'checking…' : voiceReadyCount > 0 ? `${voiceReadyCount} ready` : 'add key in API keys'}</span>
      </div>

      <div className="flex flex-wrap items-center gap-1.5">
        {TARGET_PLATFORM_OPTIONS.map((p) => {
          const active = selectedPlatforms.includes(p.id);
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={active}
              onClick={() => togglePlatform(p.id)}
              className={`px-2.5 h-7 rounded-md border font-label text-[11px] cursor-pointer ${
                active
                  ? 'bg-primary/15 border-primary/60 text-primary font-semibold'
                  : 'bg-surface-container-lowest border-outline-variant text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      <div className="flex flex-col sm:flex-row gap-2">
        <input
          type="text"
          value={goal}
          onChange={(e) => setGoal(e.target.value)}
          placeholder="Tell Jarvis your goal (e.g. Make a 30s tech tip video and upload to YouTube & Instagram)"
          className="flex-1 h-9 px-3 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface text-[13px] focus:outline-none focus:border-primary"
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleGeneratePlan();
          }}
        />
        <button
          type="button"
          disabled={loadingPlan}
          onClick={() => void handleGeneratePlan()}
          className="inline-flex items-center justify-center gap-1.5 px-4 h-9 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer disabled:opacity-60 whitespace-nowrap"
        >
          <Play className="w-3.5 h-3.5" aria-hidden="true" />
          {loadingPlan ? 'Planning…' : 'Instruct me'}
        </button>
      </div>

      {errorMsg && <p className="text-[12px] text-error">{errorMsg}</p>}

      {plan && (
        <div className="rounded-lg bg-surface-container-lowest border border-outline-variant p-4 flex flex-col gap-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <p className="font-title text-[14px] font-semibold text-on-surface">{plan.recommendedIdea}</p>
              <p className="font-body text-[12px] text-on-surface-variant mt-0.5">{plan.summary}</p>
            </div>
            <span className="font-mono text-[11px] text-secondary whitespace-nowrap">
              {plan.recommendedFormat} · {plan.aspectRatio}
            </span>
          </div>

          <p className="text-[12px] text-on-surface">
            <span className="font-semibold text-primary">Hook:</span> {plan.hook}
          </p>

          <ol className="list-decimal list-inside flex flex-col gap-1 text-[12px] text-on-surface-variant">
            {plan.steps.map((s, idx) => (
              <li key={idx}>{s}</li>
            ))}
          </ol>

          <div className="text-[12px] text-on-surface-variant flex flex-col gap-1">
            <p><span className="font-semibold text-on-surface">Cadence:</span> {plan.postingCadence}</p>
            <p><span className="font-semibold text-on-surface">Caption:</span> {plan.captionTemplate}</p>
            {plan.hashtags.length > 0 && (
              <p className="font-mono text-[11px] text-primary">{plan.hashtags.join(' ')}</p>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              onClick={handleLaunchCreation}
              className="inline-flex items-center gap-1.5 px-3.5 h-8 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold cursor-pointer"
            >
              <Clapperboard className="w-3.5 h-3.5" aria-hidden="true" />
              Create video in Studio
            </button>
            <button
              type="button"
              onClick={() => onNavigate('queue')}
              className="px-3 h-8 rounded-lg border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[12px] cursor-pointer"
            >
              Review publish queue
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
