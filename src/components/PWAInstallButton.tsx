import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { usePWAInstall } from '../lib/usePWAInstall';

type GuideTab = 'desktop' | 'mac-safari' | 'ios';

interface PWAInstallButtonProps {
  label?: string;
  compactOnMobile?: boolean;
  variant?: 'header' | 'prominent' | 'compact';
  onOpenLocalSetup?: () => void;
}

export function PWAInstallButton({
  label = 'Download App',
  compactOnMobile = false,
  variant = 'compact',
  onOpenLocalSetup,
}: PWAInstallButtonProps) {
  const { isInstallable, isInstalled, isIOS, isInIframe, platform, browser, install } =
    usePWAInstall();
  const [showGuide, setShowGuide] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState(false);
  const [activeTab, setActiveTab] = useState<GuideTab>(() => {
    if (isIOS) return 'ios';
    if (platform === 'mac' && browser === 'safari') return 'mac-safari';
    return 'desktop';
  });

  useEffect(() => {
    if (!showGuide) return;
    if (isIOS) {
      setActiveTab('ios');
    } else if (platform === 'mac' && browser === 'safari') {
      setActiveTab('mac-safari');
    } else {
      setActiveTab('desktop');
    }
  }, [showGuide, isIOS, platform, browser]);

  useEffect(() => {
    if (!showGuide) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setShowGuide(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showGuide]);

  // Suppress button when already running as an installed standalone desktop/mobile app
  if (isInstalled) {
    return null;
  }

  const handleClick = async () => {
    if (isInstallable) {
      const outcome = await install();
      if (outcome === 'unavailable') {
        setShowGuide(true);
      }
      return;
    }
    setShowGuide(true);
  };

  const currentUrl =
    typeof window !== 'undefined' ? window.location.href : '/';

  const handleCopyUrl = async () => {
    try {
      await navigator.clipboard.writeText(currentUrl);
      setCopiedUrl(true);
      window.setTimeout(() => setCopiedUrl(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const buttonClasses =
    variant === 'prominent'
      ? 'inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-full bg-primary/15 text-primary border border-primary/45 font-label text-[13px] font-semibold hover:bg-primary hover:text-on-primary transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
      : variant === 'header'
        ? 'inline-flex items-center justify-center gap-1.5 px-3.5 py-2 rounded-full bg-primary/15 text-primary border border-primary/40 font-label text-[13px] leading-[18px] tracking-[0.25px] font-semibold hover:bg-primary hover:text-on-primary transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
        : 'inline-flex items-center justify-center gap-1.5 px-3.5 py-1.5 rounded-full bg-primary/15 text-primary border border-primary/40 font-label text-[12px] font-semibold hover:bg-primary hover:text-on-primary transition-colors duration-100 cursor-pointer whitespace-nowrap shrink-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary';

  const modalContent =
    showGuide && typeof document !== 'undefined'
      ? createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Download J.A.R.V.I.S. Desktop App"
            onClick={(e) => {
              if (e.target === e.currentTarget) setShowGuide(false);
            }}
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-xs p-4"
          >
            <div className="w-full max-w-md rounded-2xl bg-surface-container border border-outline-variant p-6 flex flex-col gap-4 shadow-2xl">
              <div className="flex items-start justify-between gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-primary/15 border border-primary/35 flex items-center justify-center text-primary shrink-0">
                    <span
                      className="material-symbols-outlined text-[22px]"
                      aria-hidden="true"
                    >
                      install_desktop
                    </span>
                  </div>
                  <div>
                    <h3 className="font-headline text-[17px] leading-[22px] font-semibold text-on-surface">
                      Download J.A.R.V.I.S. App
                    </h3>
                    <p className="font-body text-[12px] text-on-surface-variant">
                      Installs as a standalone app with its own desktop icon
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  aria-label="Close download dialog"
                  className="w-8 h-8 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer shrink-0"
                >
                  <span
                    className="material-symbols-outlined text-[18px]"
                    aria-hidden="true"
                  >
                    close
                  </span>
                </button>
              </div>

              {isInIframe && (
                <div className="rounded-xl bg-primary/10 border border-primary/35 p-3.5 flex flex-col gap-2.5">
                  <p className="font-body text-[12px] text-on-surface leading-relaxed">
                    You&rsquo;re currently viewing J.A.R.V.I.S. inside an embedded preview. Open it in a full browser tab first to get the one-click desktop install button.
                  </p>
                  <a
                    href={currentUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center justify-center gap-1.5 rounded-full bg-primary text-on-primary px-4 py-2 font-label text-[12px] font-semibold hover:bg-primary-container hover:text-on-primary-container transition-colors"
                  >
                    <span
                      className="material-symbols-outlined text-[16px]"
                      aria-hidden="true"
                    >
                      open_in_new
                    </span>
                    <span>Open in New Tab to Install</span>
                  </a>
                </div>
              )}

              <div
                className="grid grid-cols-3 gap-1 rounded-full bg-surface-container-lowest p-1 border border-outline-variant"
                role="tablist"
                aria-label="Choose your device"
              >
                {[
                  { id: 'desktop' as const, label: 'Chrome / Edge' },
                  { id: 'mac-safari' as const, label: 'Mac Safari' },
                  { id: 'ios' as const, label: 'iPhone / iPad' },
                ].map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={activeTab === tab.id}
                    onClick={() => setActiveTab(tab.id)}
                    className={`px-2 py-1.5 rounded-full font-label text-[11px] font-semibold transition-colors cursor-pointer whitespace-nowrap truncate ${
                      activeTab === tab.id
                        ? 'bg-surface-container-high text-primary'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 text-[13px] font-body text-on-surface-variant leading-relaxed">
                {activeTab === 'desktop' && (
                  <ol className="flex flex-col gap-2 list-decimal list-inside">
                    {browser === 'firefox' && (
                      <li className="text-tertiary">
                        Open this link in <strong className="text-on-surface">Chrome</strong> or{' '}
                        <strong className="text-on-surface">Microsoft Edge</strong> (Firefox doesn&rsquo;t support one-click desktop app installs).
                      </li>
                    )}
                    <li>
                      Click the <strong className="text-on-surface">Install</strong> icon on the right side of the browser address bar.
                    </li>
                    <li>
                      Or open the browser menu and select{' '}
                      <strong className="text-on-surface">
                        {browser === 'edge'
                          ? 'Apps → Install this site as an app'
                          : 'Cast, save, and share → Install page as app'}
                      </strong>
                      .
                    </li>
                    <li>
                      Click <strong className="text-on-surface">Install</strong> to pin J.A.R.V.I.S. to your desktop, Start Menu, or Dock.
                    </li>
                  </ol>
                )}

                {activeTab === 'mac-safari' && (
                  <ol className="flex flex-col gap-2 list-decimal list-inside">
                    <li>
                      Open J.A.R.V.I.S. in <strong className="text-on-surface">Safari</strong> on macOS Sonoma or later.
                    </li>
                    <li>
                      In the top menu bar, click <strong className="text-on-surface">File → Add to Dock…</strong> (or click the <strong className="text-on-surface">Share</strong> button → <strong className="text-on-surface">Add to Dock</strong>).
                    </li>
                    <li>
                      Click <strong className="text-on-surface">Add</strong> to launch J.A.R.V.I.S. like a native Mac app.
                    </li>
                  </ol>
                )}

                {activeTab === 'ios' && (
                  <ol className="flex flex-col gap-2 list-decimal list-inside">
                    <li>
                      Open this page in <strong className="text-on-surface">Safari</strong>.
                    </li>
                    <li>
                      Tap the <strong className="text-on-surface">Share</strong> button in the Safari toolbar.
                    </li>
                    <li>
                      Scroll down and tap <strong className="text-on-surface">Add to Home Screen</strong>.
                    </li>
                  </ol>
                )}
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyUrl()}
                    className="inline-flex items-center gap-1.5 rounded-full bg-surface-container-high border border-outline-variant px-3.5 py-1.5 font-label text-[12px] font-semibold text-on-surface hover:border-primary hover:text-primary transition-colors cursor-pointer"
                  >
                    <span
                      className="material-symbols-outlined text-[15px]"
                      aria-hidden="true"
                    >
                      {copiedUrl ? 'check' : 'content_copy'}
                    </span>
                    <span>{copiedUrl ? 'Link Copied' : 'Copy Link'}</span>
                  </button>
                  {onOpenLocalSetup && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowGuide(false);
                        onOpenLocalSetup();
                      }}
                      className="inline-flex items-center gap-1 font-label text-[12px] font-semibold text-primary hover:underline cursor-pointer"
                    >
                      Local Setup
                    </button>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => setShowGuide(false)}
                  className="rounded-full bg-surface-container-high border border-outline-variant px-4 py-1.5 font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer"
                >
                  Done
                </button>
              </div>
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <>
      <button
        type="button"
        onClick={() => void handleClick()}
        aria-label={label}
        title={isInstallable ? 'Install J.A.R.V.I.S. as a desktop app' : 'Download J.A.R.V.I.S. desktop app'}
        className={buttonClasses}
      >
        <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
          {isInstallable ? 'install_desktop' : 'download'}
        </span>
        {compactOnMobile ? (
          <>
            <span className="sm:hidden">Install</span>
            <span className="hidden sm:inline">{label}</span>
          </>
        ) : (
          <span>{label}</span>
        )}
      </button>
      {modalContent}
    </>
  );
}
