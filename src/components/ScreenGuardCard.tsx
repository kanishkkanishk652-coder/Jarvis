import { memo, useEffect, useRef, useState, type ChangeEvent, type ClipboardEvent } from 'react';
import type { DocumentMistake } from '../types/jarvis';

interface ScreenGuardCardProps {
  screenSharing: boolean;
  screenStream: MediaStream | null;
  liveStatus: string;
  inspecting: boolean;
  lastScanSummary: string | null;
  scanError: string | null;
  mistakes: DocumentMistake[];
  onStartScreenWatch: () => void;
  onStopScreenWatch: () => void;
  onInspectFile: (file: File) => void;
  onAddFixTask: (mistake: DocumentMistake) => void;
  onDismissMistake: (id: string) => void;
  onClearMistakes: () => void;
}

export const ScreenGuardCard = memo(function ScreenGuardCard({
  screenSharing,
  screenStream,
  liveStatus,
  inspecting,
  lastScanSummary,
  scanError,
  mistakes,
  onStartScreenWatch,
  onStopScreenWatch,
  onInspectFile,
  onAddFixTask,
  onDismissMistake,
  onClearMistakes,
}: ScreenGuardCardProps) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [addedIds, setAddedIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    const videoEl = videoRef.current;
    if (!videoEl) return;
    if (screenStream && videoEl.srcObject !== screenStream) {
      videoEl.srcObject = screenStream;
      void videoEl.play().catch(() => {});
    } else if (!screenStream && videoEl.srcObject) {
      videoEl.srcObject = null;
    }
  }, [screenStream]);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onInspectFile(file);
    }
    e.target.value = '';
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          e.preventDefault();
          onInspectFile(blob);
          return;
        }
      }
    }
  };

  const handleAddTask = (mistake: DocumentMistake) => {
    onAddFixTask(mistake);
    setAddedIds((prev) => ({ ...prev, [mistake.id]: true }));
  };

  return (
    <div
      id="screen-guard"
      onPaste={handlePaste}
      tabIndex={0}
      className="rounded-xl bg-surface-container-low border border-outline-variant p-6 flex flex-col gap-4 focus:outline-none focus:border-primary/50"
    >
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="material-symbols-outlined text-[20px] text-primary shrink-0" aria-hidden="true">
            screen_search_desktop
          </span>
          <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface truncate">
            Document Guard
          </h2>
        </div>

        <span
          className={`font-mono text-[11px] leading-[16px] tracking-[0.25px] font-medium tabular-nums ${
            screenSharing ? 'text-secondary' : 'text-on-surface-variant'
          }`}
        >
          {screenSharing
            ? liveStatus === 'live'
              ? 'Watching 1 FPS'
              : 'Connecting...'
            : 'Screen & Docs'}
        </span>
      </div>

      <p className="font-body text-[13px] leading-[18px] text-on-surface-variant text-pretty">
        Share your screen for proactive mistake alerts, or scan a screenshot, PDF, or text file.
      </p>

      <div className="grid grid-cols-2 gap-2">
        {screenSharing ? (
          <button
            type="button"
            onClick={onStopScreenWatch}
            className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-error-container text-on-error-container border border-error/40 font-label text-[13px] font-semibold hover:opacity-90 transition-opacity cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
              stop_screen_share
            </span>
            <span>Stop Watching</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={onStartScreenWatch}
            className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
              present_to_all
            </span>
            <span>Watch Screen</span>
          </button>
        )}

        <button
          type="button"
          disabled={inspecting}
          onClick={() => fileInputRef.current?.click()}
          className="flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[13px] font-semibold hover:border-primary transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[17px] text-secondary" aria-hidden="true">
            document_scanner
          </span>
          <span>{inspecting ? 'Scanning...' : 'Scan File'}</span>
        </button>

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*,.pdf,.txt,.md,.csv,.json"
          onChange={handleFileChange}
          className="hidden"
        />
      </div>

      {screenSharing && (
        <div className="rounded-lg bg-surface-container-lowest border border-secondary/40 overflow-hidden flex flex-col">
          <div className="px-3 py-1.5 flex items-center justify-between border-b border-outline-variant">
            <span className="font-mono text-[11px] text-secondary">
              Live Screen Feed
            </span>
            <span className="font-mono text-[11px] text-on-surface-variant">
              Silent until mistake found
            </span>
          </div>
          <video
            ref={videoRef}
            muted
            autoPlay
            playsInline
            className="w-full max-h-36 object-cover bg-surface-container-lowest"
          />
        </div>
      )}

      {scanError && (
        <div
          role="alert"
          className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 font-body text-[12px] text-on-error-container"
        >
          {scanError}
        </div>
      )}

      {lastScanSummary && !scanError && (
        <div className="rounded-lg bg-surface-container border border-outline-variant px-3 py-2 font-body text-[12px] text-on-surface-variant">
          {lastScanSummary}
        </div>
      )}

      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between">
          <span className="font-label text-[12px] font-semibold text-on-surface">
            Caught Mistakes
          </span>
          <div className="flex items-center gap-3">
            <span className="font-mono text-[11px] text-primary tabular-nums">
              {mistakes.length}
            </span>
            {mistakes.length > 0 && (
              <button
                type="button"
                onClick={onClearMistakes}
                className="font-mono text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
              >
                Clear all
              </button>
            )}
          </div>
        </div>

        {mistakes.length === 0 ? (
          <div className="rounded-lg bg-surface-container border border-outline-variant p-4 text-center">
            <p className="font-body text-[12px] text-on-surface-variant">
              No mistakes caught yet. Share a screen or paste/upload a document screenshot (Ctrl+V).
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2 max-h-72 overflow-y-auto pr-1">
            {mistakes.map((m) => {
              const sevColor =
                m.severity === 'high'
                  ? 'text-error'
                  : m.severity === 'medium'
                    ? 'text-tertiary'
                    : 'text-secondary';
              const isAdded = Boolean(addedIds[m.id]);

              return (
                <div
                  key={m.id}
                  className="rounded-lg bg-surface-container border border-outline-variant p-3.5 flex flex-col gap-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-mono text-[11px] text-on-surface-variant truncate">
                      {m.documentContext}
                      {m.location ? ` · ${m.location}` : ''}
                    </span>
                    <span className={`font-mono text-[11px] font-medium uppercase shrink-0 ${sevColor}`}>
                      {m.severity}
                    </span>
                  </div>

                  <p className="font-body text-[13px] leading-[18px] text-on-surface text-pretty">
                    {m.issue}
                  </p>

                  {m.suggestedFix && (
                    <p className="font-body text-[12px] leading-[17px] text-secondary text-pretty">
                      Fix: {m.suggestedFix}
                    </p>
                  )}

                  <div className="flex items-center justify-between gap-2 pt-1 border-t border-outline-variant/60">
                    <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                      {m.timestamp}
                    </span>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={isAdded}
                        onClick={() => handleAddTask(m)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-surface-container-high border border-outline-variant font-label text-[11px] font-semibold text-primary hover:border-primary disabled:opacity-60 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[13px]" aria-hidden="true">
                          {isAdded ? 'check' : 'add_task'}
                        </span>
                        <span>{isAdded ? 'Added' : 'Add fix task'}</span>
                      </button>

                      <button
                        type="button"
                        onClick={() => onDismissMistake(m.id)}
                        aria-label="Dismiss mistake"
                        className="font-mono text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
});
