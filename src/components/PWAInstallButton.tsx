import { useState } from 'react';
import { usePWAInstall } from '../lib/usePWAInstall';

export function PWAInstallButton() {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  if (isInstalled) {
    return null;
  }

  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={() => void install()}
        className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-full bg-primary/15 text-primary border border-primary/40 font-label text-[12px] font-semibold hover:bg-primary hover:text-on-primary transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0"
      >
        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
          install_desktop
        </span>
        <span>Install App</span>
      </button>
    );
  }

  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="inline-flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[12px] font-semibold hover:border-primary hover:text-primary transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0"
        >
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            download
          </span>
          <span>Install App</span>
        </button>

        {showIOSGuide && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Install J.A.R.V.I.S. on iOS"
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
          >
            <div className="w-full max-w-sm rounded-xl bg-surface-container border border-outline-variant p-6 flex flex-col gap-3">
              <h3 className="font-title text-[16px] font-semibold text-on-surface">
                Install on iPhone / iPad
              </h3>
              <p className="font-body text-[13px] text-on-surface-variant leading-relaxed">
                1. Tap the <strong className="text-on-surface">Share</strong> button in Safari.
                <br />
                2. Scroll down and tap <strong className="text-on-surface">Add to Home Screen</strong>.
              </p>
              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-2 w-full rounded-lg bg-surface-container-high border border-outline-variant py-2 text-[13px] font-semibold text-on-surface hover:border-primary cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
}
