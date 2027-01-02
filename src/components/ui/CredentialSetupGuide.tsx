import { useState } from 'react';
import { BookOpen, Check, ChevronDown, Copy, ExternalLink, Lock } from 'lucide-react';

export interface GuideStep {
  title: string;
  detail: string;
  copyText?: string;
  copyLabel?: string;
  linkUrl?: string;
  linkLabel?: string;
}

interface CredentialSetupGuideProps {
  title: string;
  summary: string;
  steps: readonly GuideStep[];
  securityNote?: string;
  defaultOpen?: boolean;
  className?: string;
}

export function CredentialSetupGuide({
  title,
  summary,
  steps,
  securityNote,
  defaultOpen = false,
  className = '',
}: CredentialSetupGuideProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);

  const handleCopy = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedIndex(idx);
      window.setTimeout(() => {
        setCopiedIndex((cur) => (cur === idx ? null : cur));
      }, 1800);
    } catch {
      // Clipboard may be unavailable in restricted contexts
    }
  };

  return (
    <section
      className={`rounded-lg border border-outline-variant bg-surface-container-low overflow-hidden ${className}`}
      aria-label={title}
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="w-full px-4 py-3 flex items-center justify-between gap-3 text-left hover:bg-surface-container transition-colors cursor-pointer"
      >
        <div className="flex items-center gap-2.5 min-w-0">
          <BookOpen className="w-4 h-4 text-primary shrink-0" strokeWidth={1.75} aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-title text-[13px] font-semibold text-on-surface truncate">{title}</p>
            <p className="font-body text-[12px] text-on-surface-variant truncate">{summary}</p>
          </div>
        </div>
        <span className="inline-flex items-center gap-1 font-label text-[12px] text-primary shrink-0">
          <span>{open ? 'Hide guide' : 'Setup guide'}</span>
          <ChevronDown
            className={`w-4 h-4 transition-transform ${open ? 'rotate-180' : ''}`}
            strokeWidth={1.75}
            aria-hidden="true"
          />
        </span>
      </button>

      {open && (
        <div className="px-4 pb-4 pt-2 border-t border-outline-variant flex flex-col gap-3">
          <ol className="flex flex-col gap-2.5">
            {steps.map((step, idx) => (
              <li key={step.title} className="flex items-start gap-2.5">
                <span className="font-mono text-[11px] font-semibold text-primary mt-0.5 w-5 shrink-0">
                  {idx + 1}.
                </span>
                <div className="min-w-0 flex-1 flex flex-col gap-1">
                  <p className="font-label text-[12px] font-semibold text-on-surface">{step.title}</p>
                  <p className="font-body text-[12px] leading-[18px] text-on-surface-variant">
                    {step.detail}
                  </p>
                  {(step.copyText || step.linkUrl) && (
                    <div className="flex flex-wrap items-center gap-3 pt-0.5">
                      {step.copyText && (
                        <button
                          type="button"
                          onClick={() => void handleCopy(step.copyText!, idx)}
                          className="inline-flex items-center gap-1.5 px-2 py-1 rounded border border-outline-variant bg-surface-container-lowest hover:border-primary/60 font-mono text-[11px] text-on-surface cursor-pointer"
                        >
                          <span className="truncate max-w-[260px]">{step.copyLabel || step.copyText}</span>
                          {copiedIndex === idx ? (
                            <Check className="w-3 h-3 text-secondary shrink-0" aria-hidden="true" />
                          ) : (
                            <Copy className="w-3 h-3 text-on-surface-variant shrink-0" aria-hidden="true" />
                          )}
                        </button>
                      )}
                      {step.linkUrl && (
                        <a
                          href={step.linkUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="inline-flex items-center gap-1 font-label text-[12px] text-primary hover:underline"
                        >
                          <span>{step.linkLabel || 'Open console'}</span>
                          <ExternalLink className="w-3 h-3" aria-hidden="true" />
                        </a>
                      )}
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ol>

          {securityNote && (
            <div className="flex items-start gap-2 pt-2 border-t border-outline-variant/60 text-[12px] text-on-surface-variant">
              <Lock className="w-3.5 h-3.5 text-secondary mt-0.5 shrink-0" strokeWidth={1.75} aria-hidden="true" />
              <p className="font-body leading-[17px]">{securityNote}</p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
