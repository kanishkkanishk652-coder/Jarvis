import { NeuralSphereCanvas } from './NeuralSphereCanvas';
import { PWAInstallButton } from './PWAInstallButton';

interface SignedOutLaunchScreenProps {
  onSignIn: () => void;
  onSignInRedirect?: () => void;
  onContinueLocalDev?: () => void;
  isSigningIn: boolean;
  notice: string | null;
  popupBlocked?: boolean;
}

export function SignedOutLaunchScreen({
  onSignIn,
  onSignInRedirect,
  onContinueLocalDev,
  isSigningIn,
  notice,
  popupBlocked = false,
}: SignedOutLaunchScreenProps) {
  return (
    <div className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-6">
      <div className="w-full max-w-xl rounded-xl bg-surface-container-lowest border border-outline-variant p-8 flex flex-col items-center text-center gap-6">
        <div className="flex items-center gap-2.5">
          <div className="w-9 h-9 rounded-full bg-surface-container-high border border-primary/40 flex items-center justify-center shrink-0">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle
                cx="12"
                cy="12"
                r="9"
                stroke="currentColor"
                strokeWidth="1.5"
                className="text-primary"
                strokeDasharray="42 14"
              />
              <circle
                cx="12"
                cy="12"
                r="4.5"
                stroke="currentColor"
                strokeWidth="1.5"
                className="text-secondary"
              />
              <circle cx="12" cy="12" r="1.5" fill="currentColor" className="text-primary" />
            </svg>
          </div>
          <div className="text-left">
            <span className="font-title text-[16px] font-semibold text-on-surface block leading-tight">
              J.A.R.V.I.S.
            </span>
            <span className="font-mono text-[11px] text-secondary">
              Command Center
            </span>
          </div>
        </div>

        <NeuralSphereCanvas
          listening={true}
          thinking={isSigningIn}
          dictating={false}
          onToggleListening={() => {}}
        />

        <div className="flex flex-col gap-2 max-w-md">
          <h1 className="font-headline text-[28px] leading-[34px] font-semibold text-on-surface text-balance">
            Open your Neural Core workspace
          </h1>
          <p className="font-body text-[15px] leading-[22px] text-on-surface-variant text-pretty">
            Sign in with Google to connect your live Google Calendar schedule, unread Gmail inbox and replies, spoken Jarvis voice responses, and cross-device cloud sync.
          </p>
        </div>

        <div className="w-full grid grid-cols-1 sm:grid-cols-3 gap-2 text-left">
          <div className="rounded-lg bg-surface-container-low border border-outline-variant p-3">
            <span className="font-label text-[13px] font-semibold text-primary block">
              Google Calendar
            </span>
            <span className="font-body text-[12px] text-on-surface-variant">
              Live daily events &amp; meeting briefs
            </span>
          </div>
          <div className="rounded-lg bg-surface-container-low border border-outline-variant p-3">
            <span className="font-label text-[13px] font-semibold text-secondary block">
              Gmail &amp; Voice
            </span>
            <span className="font-body text-[12px] text-on-surface-variant">
              Inbox triage, replies &amp; spoken audio
            </span>
          </div>
          <div className="rounded-lg bg-surface-container-low border border-outline-variant p-3">
            <span className="font-label text-[13px] font-semibold text-tertiary block">
              Cloud Sync
            </span>
            <span className="font-body text-[12px] text-on-surface-variant">
              Tasks, settings &amp; chat history
            </span>
          </div>
        </div>

        {notice && (
          <div
            role="alert"
            className="w-full rounded-lg bg-error-container/60 border border-error/40 px-4 py-2.5 text-on-error-container font-body text-[13px] flex flex-col items-center gap-2"
          >
            <span>{notice}</span>
            {popupBlocked && onSignInRedirect && (
              <button
                type="button"
                disabled={isSigningIn}
                onClick={onSignInRedirect}
                className="font-label text-[12px] font-semibold underline text-primary hover:opacity-80 cursor-pointer disabled:opacity-60"
              >
                Use full-page Google redirect instead
              </button>
            )}
          </div>
        )}

        <button
          type="button"
          disabled={isSigningIn}
          onClick={onSignIn}
          className="inline-flex items-center justify-center gap-3 px-6 py-3 rounded-full bg-white text-[#1f1f1f] font-label text-[14px] font-semibold shadow-sm hover:bg-[#f5f5f5] active:bg-[#ebebeb] transition-colors duration-100 cursor-pointer disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 48 48"
            aria-hidden="true"
            className="shrink-0"
          >
            <path
              fill="#EA4335"
              d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
            />
            <path
              fill="#4285F4"
              d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
            />
            <path
              fill="#FBBC05"
              d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
            />
            <path
              fill="#34A853"
              d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
            />
          </svg>
          <span>{isSigningIn ? 'Connecting Google Workspace...' : 'Sign in with Google'}</span>
        </button>

        {onContinueLocalDev && (
          <button
            type="button"
            disabled={isSigningIn}
            onClick={onContinueLocalDev}
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[13px] font-semibold hover:border-primary hover:text-primary transition-colors duration-100 cursor-pointer disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            Continue in Offline Local Mode
          </button>
        )}

        <PWAInstallButton variant="prominent" label="Download Desktop App" />
      </div>
    </div>
  );
}
