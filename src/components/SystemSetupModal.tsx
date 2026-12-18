import { useState } from 'react';
import { usePWAInstall } from '../lib/usePWAInstall';
import { PWAInstallButton } from './PWAInstallButton';

interface SystemSetupModalProps {
  open: boolean;
  onClose: () => void;
  aiConfigured: boolean;
  aiProvider: string | null;
  liveVoiceSupported: boolean;
  workspaceConnected: boolean;
  onReconnectWorkspace: () => void;
  onOpenDesktopHandsSetup?: () => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  gemini: 'Google Gemini',
  openai: 'OpenAI GPT',
  anthropic: 'Anthropic Claude',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  ollama: 'Local / Custom AI',
};

export function SystemSetupModal({
  open,
  onClose,
  aiConfigured,
  aiProvider,
  liveVoiceSupported,
  workspaceConnected,
  onReconnectWorkspace,
  onOpenDesktopHandsSetup,
}: SystemSetupModalProps) {
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);
  const { isInstalled } = usePWAInstall();

  if (!open) return null;

  const providerLabel = aiProvider
    ? PROVIDER_LABELS[aiProvider] || aiProvider
    : 'Not Configured';

  const handleCopy = async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      window.setTimeout(() => {
        setCopiedCmd((prev) => (prev === cmd ? null : prev));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="System Status & Local Setup"
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-xl max-h-[90vh] overflow-y-auto rounded-2xl bg-surface-container border border-outline-variant p-6 flex flex-col gap-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3 border-b border-outline-variant pb-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-primary/15 border border-primary/30 flex items-center justify-center text-primary">
              <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
                tune
              </span>
            </div>
            <div>
              <h2 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
                System Status &amp; Computer Setup
              </h2>
              <p className="font-body text-[12px] text-on-surface-variant">
                Live diagnostics and one-command local installation
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup modal"
            className="w-8 h-8 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        {/* Live Diagnostics */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3.5 flex flex-col gap-1">
            <span className="font-mono text-[11px] text-on-surface-variant uppercase tracking-wider">
              AI Engine
            </span>
            <div className="flex items-center justify-between gap-2">
              <span className="font-title text-[14px] font-semibold text-on-surface">
                {providerLabel}
              </span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  aiConfigured ? 'text-secondary' : 'text-error'
                }`}
              >
                {aiConfigured ? 'Connected' : 'Missing Key'}
              </span>
            </div>
            <p className="font-body text-[11px] text-on-surface-variant mt-0.5">
              {liveVoiceSupported
                ? 'Gemini Live real-time audio & screen-watch enabled.'
                : aiConfigured
                  ? 'Universal Hands-Free Voice Loop active ("Wake up Jarvis" & "Jarvis goodbye").'
                  : 'Run npm run setup on your computer to add any AI key.'}
            </p>
          </div>

          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-3.5 flex flex-col gap-1">
            <span className="font-mono text-[11px] text-on-surface-variant uppercase tracking-wider">
              Google Workspace
            </span>
            <div className="flex items-center justify-between gap-2">
              <span className="font-title text-[14px] font-semibold text-on-surface">
                Calendar &amp; Gmail
              </span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  workspaceConnected ? 'text-secondary' : 'text-tertiary'
                }`}
              >
                {workspaceConnected ? 'Synced' : 'Needs Sign-In'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 mt-0.5">
              <p className="font-body text-[11px] text-on-surface-variant">
                {workspaceConnected
                  ? 'Drafts never send until you click Confirm.'
                  : 'Reconnect to read Calendar & Gmail.'}
              </p>
              {!workspaceConnected && (
                <button
                  type="button"
                  onClick={onReconnectWorkspace}
                  className="px-2.5 py-1 rounded-md bg-primary text-on-primary text-[11px] font-semibold hover:bg-primary-container transition-colors cursor-pointer shrink-0"
                >
                  Connect
                </button>
              )}
            </div>
          </div>
        </div>

        {/* Desktop App Install */}
        <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-col gap-0.5">
            <span className="font-title text-[14px] font-semibold text-on-surface">
              Desktop Window Mode
            </span>
            <span className="font-body text-[12px] text-on-surface-variant">
              {isInstalled
                ? 'Running as an installed standalone desktop app.'
                : 'Install J.A.R.V.I.S. as a standalone desktop window with no browser tabs.'}
            </span>
          </div>
          {isInstalled ? (
            <span className="font-mono text-[11px] font-semibold text-secondary">
              Installed
            </span>
          ) : (
            <PWAInstallButton />
          )}
        </div>

        {onOpenDesktopHandsSetup && (
          <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-col gap-0.5 min-w-0">
              <span className="font-title text-[14px] font-semibold text-on-surface">
                Desktop Hands (Mouse &amp; Keyboard)
              </span>
              <span className="font-body text-[12px] text-on-surface-variant">
                Connect the local Python helper so the assistant can click, type, and complete tasks on your computer.
              </span>
            </div>
            <button
              type="button"
              onClick={onOpenDesktopHandsSetup}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-outline-variant font-label text-[12px] font-semibold text-primary hover:border-primary transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                pan_tool_alt
              </span>
              <span>Setup Bridge</span>
            </button>
          </div>
        )}

        {/* Local Computer Setup Guide */}
        <div className="rounded-xl bg-surface-container-lowest border border-outline-variant p-4 flex flex-col gap-3">
          <div>
            <h3 className="font-title text-[14px] font-semibold text-on-surface">
              Run on Your Computer with Any AI Key
            </h3>
            <p className="font-body text-[12px] text-on-surface-variant mt-0.5">
              Supports Gemini, OpenAI, Claude, OpenRouter, Groq, and local Ollama. Keys stay safely in your local .env file.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            {[
              {
                step: '1. Configure your AI key (guided wizard)',
                cmd: 'npm run setup',
              },
              {
                step: '2. Start J.A.R.V.I.S. locally',
                cmd: 'npm run dev',
              },
            ].map((item) => (
              <div
                key={item.cmd}
                className="rounded-lg bg-surface-container border border-outline-variant px-3 py-2 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="font-body text-[11px] text-on-surface-variant">
                    {item.step}
                  </div>
                  <code className="font-mono text-[12px] text-primary select-all">
                    {item.cmd}
                  </code>
                </div>
                <button
                  type="button"
                  onClick={() => void handleCopy(item.cmd)}
                  className="px-2.5 py-1 rounded-md bg-surface-container-high border border-outline-variant font-mono text-[11px] text-on-surface hover:border-primary hover:text-primary transition-colors cursor-pointer shrink-0"
                >
                  {copiedCmd === item.cmd ? 'Copied' : 'Copy'}
                </button>
              </div>
            ))}
          </div>

          <p className="font-body text-[12px] text-on-surface-variant leading-relaxed">
            One-click desktop launchers included in the project folder:{' '}
            <code className="font-mono text-on-surface">start-jarvis.bat</code> (Windows) or{' '}
            <code className="font-mono text-on-surface">start-jarvis.command</code> (Mac/Linux) — double-click to install dependencies, run the AI key wizard if needed, and launch J.A.R.V.I.S. in app-window mode.
          </p>
        </div>

        <div className="flex justify-end">
          <button
            type="button"
            onClick={onClose}
            className="px-5 py-2 rounded-full bg-surface-container-high border border-outline-variant font-label text-[13px] font-semibold text-on-surface hover:border-primary cursor-pointer"
          >
            Done
          </button>
        </div>
      </div>
    </div>
  );
}
