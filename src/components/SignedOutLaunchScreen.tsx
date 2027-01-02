import { useState, type FormEvent } from 'react';
import { MailCheck, RefreshCw, LogOut } from 'lucide-react';
import { NeuralSphereCanvas } from './NeuralSphereCanvas';
import { PWAInstallButton } from './PWAInstallButton';
import type { AppPlatform } from '../lib/appPlatform';

type AuthMode = 'signin' | 'signup' | 'reset';

interface SignedOutLaunchScreenProps {
  onSignIn: () => void;
  onSignInRedirect?: () => void;
  onEmailSignIn?: (email: string, password: string) => Promise<void>;
  onEmailSignUp?: (email: string, password: string, displayName: string) => Promise<void>;
  onPasswordReset?: (email: string) => Promise<string>;
  onContinueLocalDev?: () => void;
  pendingVerificationEmail?: string | null;
  verificationNotice?: string | null;
  verificationBusy?: boolean;
  onResendVerification?: () => Promise<void>;
  onCheckVerification?: () => Promise<void>;
  onSignOutPending?: () => Promise<void>;
  isSigningIn: boolean;
  notice: string | null;
  popupBlocked?: boolean;
  platform?: AppPlatform;
}

export function SignedOutLaunchScreen({
  onSignIn,
  onSignInRedirect,
  onEmailSignIn,
  onEmailSignUp,
  onPasswordReset,
  onContinueLocalDev,
  pendingVerificationEmail = null,
  verificationNotice = null,
  verificationBusy = false,
  onResendVerification,
  onCheckVerification,
  onSignOutPending,
  isSigningIn,
  notice,
  popupBlocked = false,
  platform = 'web',
}: SignedOutLaunchScreenProps) {
  const isWindows = platform === 'windows';
  const isAndroid = platform === 'android';
  const [mode, setMode] = useState<AuthMode>('signin');
  const [displayName, setDisplayName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);
  const [resetMessage, setResetMessage] = useState<string | null>(null);

  const handleModeChange = (nextMode: AuthMode) => {
    setMode(nextMode);
    setLocalError(null);
    setResetMessage(null);
  };

  const handleEmailSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    setResetMessage(null);

    const trimmedEmail = email.trim();
    if (!trimmedEmail || !trimmedEmail.includes('@')) {
      setLocalError('Enter a valid email address.');
      return;
    }

    if (mode === 'reset') {
      if (!onPasswordReset) return;
      const msg = await onPasswordReset(trimmedEmail);
      setResetMessage(msg);
      return;
    }

    if (!password || password.length < 6) {
      setLocalError('Password must be at least 6 characters.');
      return;
    }

    if (mode === 'signup') {
      if (password !== confirmPassword) {
        setLocalError('Passwords do not match.');
        return;
      }
      if (!onEmailSignUp) return;
      await onEmailSignUp(trimmedEmail, password, displayName.trim());
      return;
    }

    if (!onEmailSignIn) return;
    await onEmailSignIn(trimmedEmail, password);
  };

  if (pendingVerificationEmail) {
    return (
      <div className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-6">
        <div className="w-full max-w-lg rounded-xl bg-surface-container-lowest border border-outline-variant p-8 flex flex-col items-center text-center gap-5">
          <div className="w-12 h-12 rounded-full bg-primary/15 border border-primary/40 flex items-center justify-center text-primary">
            <MailCheck className="w-6 h-6" strokeWidth={1.75} aria-hidden="true" />
          </div>
          <div className="flex flex-col gap-2">
            <h1 className="font-headline text-[24px] leading-[30px] font-semibold text-on-surface">
              Verify your email to continue
            </h1>
            <p className="font-body text-[14px] leading-[21px] text-on-surface-variant">
              We sent a verification link to{' '}
              <span className="font-mono text-on-surface">{pendingVerificationEmail}</span>.
              Open the link in your inbox, then return here to unlock your Jarvis workspace.
            </p>
          </div>

          {(verificationNotice || notice) && (
            <div
              role="status"
              className="w-full rounded-lg bg-surface-container-low border border-outline-variant px-4 py-2.5 text-on-surface font-body text-[13px]"
            >
              {verificationNotice || notice}
            </div>
          )}

          <div className="w-full flex flex-col gap-2.5">
            {onCheckVerification && (
              <button
                type="button"
                disabled={verificationBusy}
                onClick={() => void onCheckVerification()}
                className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-lg bg-primary text-on-primary font-label text-[14px] font-semibold hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-60"
              >
                <RefreshCw className={`w-4 h-4 ${verificationBusy ? 'animate-spin' : ''}`} aria-hidden="true" />
                {verificationBusy ? 'Checking status...' : "I've verified — continue"}
              </button>
            )}
            {onResendVerification && (
              <button
                type="button"
                disabled={verificationBusy}
                onClick={() => void onResendVerification()}
                className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[13px] font-semibold hover:border-primary/60 transition-colors cursor-pointer disabled:opacity-60"
              >
                Resend verification email
              </button>
            )}
            {onSignOutPending && (
              <button
                type="button"
                disabled={verificationBusy}
                onClick={() => void onSignOutPending()}
                className="w-full h-10 inline-flex items-center justify-center gap-2 rounded-lg border border-error/40 text-error font-label text-[13px] font-medium hover:bg-error-container/30 transition-colors cursor-pointer disabled:opacity-60"
              >
                <LogOut className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                Sign out
              </button>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className={`min-h-screen bg-surface text-on-surface flex items-center justify-center ${
        isAndroid ? 'p-4' : isWindows ? 'p-8' : 'p-6'
      }`}
    >
      <div
        className={`w-full bg-surface-container-lowest border border-outline-variant ${
          isWindows
            ? 'max-w-4xl rounded-lg grid grid-cols-1 md:grid-cols-[1.05fr_1fr] overflow-hidden'
            : isAndroid
              ? 'max-w-md rounded-3xl p-6 flex flex-col items-center text-center gap-4'
              : 'max-w-xl rounded-xl p-8 flex flex-col items-center text-center gap-5'
        }`}
      >
        {isWindows && (
          <div className="bg-surface-container-low border-b md:border-b-0 md:border-r border-outline-variant p-8 flex flex-col justify-between gap-6 text-left">
            <div className="flex flex-col gap-6">
              <div className="flex items-center gap-2.5">
                <div className="w-8 h-8 rounded-md bg-surface-container-high border border-primary/40 flex items-center justify-center shrink-0">
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <rect x="4" y="4" width="16" height="16" rx="3" stroke="currentColor" strokeWidth="1.6" className="text-primary" />
                    <circle cx="12" cy="12" r="3" fill="currentColor" className="text-primary" />
                  </svg>
                </div>
                <div>
                  <span className="font-title text-[15px] font-semibold text-on-surface block leading-tight">
                    J.A.R.V.I.S.
                  </span>
                  <span className="font-body text-[12px] text-on-surface-variant">
                    Windows Desktop
                  </span>
                </div>
              </div>

              <div className="flex flex-col gap-2">
                <h1 className="font-headline text-[24px] leading-[30px] font-semibold text-on-surface text-balance">
                  Native workstation control &amp; cloud sync
                </h1>
                <p className="font-body text-[13px] leading-[20px] text-on-surface-variant">
                  Sign in with your own account to link this PC with your web and Android workspace, protect device keys with Windows DPAPI, and run local desktop actions.
                </p>
              </div>
            </div>

            <div className="flex flex-col gap-3 pt-4 border-t border-outline-variant text-[13px]">
              <div>
                <span className="font-label font-medium text-on-surface block">DPAPI-protected device vault</span>
                <span className="font-body text-[12px] text-on-surface-variant">Credentials stay inside the Windows host boundary.</span>
              </div>
              <div>
                <span className="font-label font-medium text-on-surface block">Bring your own API keys</span>
                <span className="font-body text-[12px] text-on-surface-variant">Configure Gemini, OpenRouter, Groq, OpenAI, or Ollama after sign-in.</span>
              </div>
              <div>
                <span className="font-label font-medium text-on-surface block">Desktop &amp; mobile sync</span>
                <span className="font-body text-[12px] text-on-surface-variant">Shared conversations, memory, and approved tasks.</span>
              </div>
            </div>
          </div>
        )}

        <div
          className={
            isWindows
              ? 'p-8 flex flex-col justify-center gap-4 text-left'
              : 'w-full flex flex-col items-center text-center gap-4'
          }
        >
        {!isWindows && (
          <div className="flex items-center gap-2.5">
            <div
              className={`w-9 h-9 bg-surface-container-high border border-primary/40 flex items-center justify-center shrink-0 ${
                isAndroid ? 'rounded-2xl' : 'rounded-full'
              }`}
            >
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
              <span className="font-body text-[11px] text-on-surface-variant">
                {isAndroid ? 'Android Mobile' : 'Web Workspace'}
              </span>
            </div>
          </div>
        )}

        {platform === 'web' && (
          <NeuralSphereCanvas
            listening={true}
            thinking={isSigningIn}
            dictating={false}
            onToggleListening={() => {}}
          />
        )}

        <div className={`flex flex-col gap-1.5 ${isWindows ? 'max-w-sm' : 'max-w-md'}`}>
          <h1
            className={`font-headline font-semibold text-on-surface text-balance ${
              isWindows ? 'text-[20px] leading-[26px]' : isAndroid ? 'text-[22px] leading-[28px]' : 'text-[26px] leading-[32px]'
            }`}
          >
            {isWindows
              ? 'Sign in to your workspace'
              : isAndroid
                ? 'Your pocket command center'
                : 'Open your Neural Core workspace'}
          </h1>
          <p className="font-body text-[13px] sm:text-[14px] leading-[20px] text-on-surface-variant text-pretty">
            {isWindows
              ? 'Use Google or email to connect this desktop app.'
              : isAndroid
                ? 'Quick voice, tasks, and chat synced across all your devices.'
                : 'Sign in with your own account for an isolated workspace, cloud sync, voice responses, and optional Google Calendar & Gmail integration.'}
          </p>
        </div>

        {platform === 'web' && (
          <div className="w-full grid grid-cols-1 sm:grid-cols-3 gap-2 text-left">
            <div className="rounded-lg bg-surface-container-low border border-outline-variant p-3">
              <span className="font-label text-[13px] font-semibold text-primary block">
                Private Workspace
              </span>
              <span className="font-body text-[12px] text-on-surface-variant">
                Isolated memory, tasks &amp; keys
              </span>
            </div>
            <div className="rounded-lg bg-surface-container-low border border-outline-variant p-3">
              <span className="font-label text-[13px] font-semibold text-secondary block">
                Google Workspace
              </span>
              <span className="font-body text-[12px] text-on-surface-variant">
                Optional Calendar &amp; Gmail sync
              </span>
            </div>
            <div className="rounded-lg bg-surface-container-low border border-outline-variant p-3">
              <span className="font-label text-[13px] font-semibold text-tertiary block">
                Cloud Sync
              </span>
              <span className="font-body text-[12px] text-on-surface-variant">
                Web, Desktop &amp; Android parity
              </span>
            </div>
          </div>
        )}

        {(localError || notice) && (
          <div
            role="alert"
            className="w-full rounded-lg bg-error-container/60 border border-error/40 px-4 py-2.5 text-on-error-container font-body text-[13px] flex flex-col items-center gap-2"
          >
            <span>{localError || notice}</span>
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

        {resetMessage && (
          <div
            role="status"
            className="w-full rounded-lg bg-secondary/15 border border-secondary/40 px-4 py-2.5 text-on-surface font-body text-[13px]"
          >
            {resetMessage}
          </div>
        )}

        <button
          type="button"
          disabled={isSigningIn}
          onClick={onSignIn}
          className={`w-full inline-flex items-center justify-center gap-3 px-6 bg-white text-[#1f1f1f] font-label text-[14px] font-semibold shadow-sm hover:bg-[#f5f5f5] active:bg-[#ebebeb] transition-colors duration-100 cursor-pointer disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary ${
            isAndroid ? 'min-h-[48px] py-3 rounded-2xl' : isWindows ? 'h-10 rounded-md' : 'py-2.5 rounded-full'
          }`}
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
          <span>{isSigningIn ? 'Connecting...' : 'Sign in with Google'}</span>
        </button>

        {(onEmailSignIn || onEmailSignUp || onPasswordReset) && (
          <div className="w-full flex flex-col gap-3 pt-1">
            <div className="flex items-center gap-3 text-on-surface-variant">
              <div className="h-px flex-1 bg-outline-variant" />
              <span className="font-mono text-[11px] uppercase tracking-wider">or email</span>
              <div className="h-px flex-1 bg-outline-variant" />
            </div>

            <div className="grid grid-cols-3 gap-1 p-1 rounded-lg bg-surface-container-low border border-outline-variant">
              {([
                { id: 'signin', label: 'Sign in' },
                { id: 'signup', label: 'Create account' },
                { id: 'reset', label: 'Reset password' },
              ] as const).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  disabled={isSigningIn}
                  onClick={() => handleModeChange(tab.id)}
                  className={`h-8 rounded-md font-label text-[12px] font-medium transition-colors cursor-pointer disabled:opacity-60 ${
                    mode === tab.id
                      ? 'bg-surface-container-high text-on-surface border border-outline-variant'
                      : 'text-on-surface-variant hover:text-on-surface border border-transparent'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <form onSubmit={(e) => void handleEmailSubmit(e)} className="w-full flex flex-col gap-2.5 text-left">
              {mode === 'signup' && (
                <label className="flex flex-col gap-1">
                  <span className="font-label text-[12px] text-on-surface-variant">Display name (optional)</span>
                  <input
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    autoComplete="name"
                    maxLength={80}
                    placeholder="Alex Mercer"
                    className="h-9 px-3 rounded-lg bg-surface-container-low border border-outline-variant text-on-surface font-body text-[13px] focus:outline-none focus:border-primary"
                  />
                </label>
              )}

              <label className="flex flex-col gap-1">
                <span className="font-label text-[12px] text-on-surface-variant">Email address</span>
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  autoComplete="email"
                  placeholder="you@example.com"
                  className="h-9 px-3 rounded-lg bg-surface-container-low border border-outline-variant text-on-surface font-body text-[13px] focus:outline-none focus:border-primary"
                />
              </label>

              {mode !== 'reset' && (
                <label className="flex flex-col gap-1">
                  <span className="font-label text-[12px] text-on-surface-variant">Password</span>
                  <input
                    type="password"
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
                    placeholder="At least 6 characters"
                    className="h-9 px-3 rounded-lg bg-surface-container-low border border-outline-variant text-on-surface font-body text-[13px] focus:outline-none focus:border-primary"
                  />
                </label>
              )}

              {mode === 'signup' && (
                <label className="flex flex-col gap-1">
                  <span className="font-label text-[12px] text-on-surface-variant">Confirm password</span>
                  <input
                    type="password"
                    required
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    autoComplete="new-password"
                    placeholder="Re-enter password"
                    className="h-9 px-3 rounded-lg bg-surface-container-low border border-outline-variant text-on-surface font-body text-[13px] focus:outline-none focus:border-primary"
                  />
                </label>
              )}

              <button
                type="submit"
                disabled={isSigningIn}
                className="mt-1 h-10 w-full rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary/90 transition-colors cursor-pointer disabled:opacity-60"
              >
                {isSigningIn
                  ? 'Please wait...'
                  : mode === 'signin'
                    ? 'Sign in with Email'
                    : mode === 'signup'
                      ? 'Create Account'
                      : 'Send Password Reset Email'}
              </button>
            </form>
          </div>
        )}

        {onContinueLocalDev && (
          <button
            type="button"
            disabled={isSigningIn}
            onClick={onContinueLocalDev}
            className="inline-flex items-center justify-center gap-2 px-5 py-2 rounded-full bg-surface-container-high text-on-surface border border-outline-variant font-label text-[13px] font-semibold hover:border-primary hover:text-primary transition-colors duration-100 cursor-pointer disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
          >
            Continue in Offline Local Mode
          </button>
        )}

        {platform === 'web' && (
          <PWAInstallButton variant="prominent" label="Download Desktop App" />
        )}
        </div>
      </div>
    </div>
  );
}
