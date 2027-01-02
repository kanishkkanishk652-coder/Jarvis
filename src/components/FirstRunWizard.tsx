import { useCallback, useEffect, useMemo, useState } from 'react';
import { createNativeControlPlaneTransport } from '../lib/controlPlaneClient';
import type { NativeDesktopHostAdapter, NativeVaultStatus } from '../lib/desktopExecutionProvider';
import { auth } from '../lib/firebase';
import type { NativeSystemDiagnostics } from '../lib/nativeIpcProtocol';
import { createTauriNativeAdapter } from '../lib/tauriNativeAdapter';

export const FIRST_RUN_STORAGE_KEY = 'jarvis_first_run_completed_v1';
export const FIRST_RUN_APP_VERSION = '0.7.3';

export type FirstRunStepId =
  | 'welcome'
  | 'compatibility'
  | 'signin'
  | 'device'
  | 'engine'
  | 'capabilities'
  | 'complete';

export const WIZARD_STEPS: ReadonlyArray<{ id: FirstRunStepId; label: string }> = [
  { id: 'welcome', label: 'Welcome' },
  { id: 'compatibility', label: 'System Check' },
  { id: 'signin', label: 'Sign In' },
  { id: 'device', label: 'Secure Device' },
  { id: 'engine', label: 'Desktop Engine' },
  { id: 'capabilities', label: 'Capabilities' },
  { id: 'complete', label: 'Ready' },
] as const;

export function hasCompletedFirstRun(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage.getItem(FIRST_RUN_STORAGE_KEY) === 'true';
  } catch {
    return false;
  }
}

export function markFirstRunCompleted(): void {
  try {
    if (typeof window !== 'undefined') {
      // Stores only a non-sensitive boolean completion flag — never credentials or tokens.
      window.localStorage.setItem(FIRST_RUN_STORAGE_KEY, 'true');
    }
  } catch {
    // Ignore storage quota/privacy mode failures.
  }
}

export function shouldAutoOpenFirstRunWizard(isNativeHost: boolean, completed: boolean): boolean {
  return isNativeHost && !completed;
}

function defaultDesktopDeviceId(): string {
  return 'win-desktop-primary';
}

function sanitizeDeviceId(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, '-')
    .replace(/-+/g, '-')
    .slice(0, 64);
}

type StatusTone = 'ready' | 'warning' | 'unavailable';

function statusMeta(status: StatusTone): { icon: string; text: string; colorClass: string } {
  if (status === 'ready') {
    return { icon: 'check_circle', text: 'Ready', colorClass: 'text-secondary' };
  }
  if (status === 'warning') {
    return { icon: 'info', text: 'Optional', colorClass: 'text-primary' };
  }
  return { icon: 'error_outline', text: 'Unavailable', colorClass: 'text-on-surface-variant' };
}

export interface FirstRunWizardProps {
  open: boolean;
  onClose: () => void;
  userEmail?: string | null;
  userName?: string | null;
  isSignedIn: boolean;
  isSigningIn?: boolean;
  onSignIn: () => void;
  onOpenDesktopHands?: () => void;
  adapterOverride?: NativeDesktopHostAdapter;
}

export function FirstRunWizard({
  open,
  onClose,
  userEmail,
  userName,
  isSignedIn,
  isSigningIn = false,
  onSignIn,
  onOpenDesktopHands,
  adapterOverride,
}: FirstRunWizardProps) {
  const adapter = useMemo(
    () => adapterOverride ?? createTauriNativeAdapter(),
    [adapterOverride]
  );
  const isNativeHost = adapter.isAvailable();

  const [stepIndex, setStepIndex] = useState(0);
  const [diagnostics, setDiagnostics] = useState<NativeSystemDiagnostics | null>(null);
  const [checkingSystem, setCheckingSystem] = useState(false);
  const [checkError, setCheckError] = useState<string | null>(null);

  const [deviceIdDraft, setDeviceIdDraft] = useState(defaultDesktopDeviceId);
  const [displayNameDraft, setDisplayNameDraft] = useState('My Windows PC');
  const [vaultStatus, setVaultStatus] = useState<NativeVaultStatus | null>(null);
  const [registeringDevice, setRegisteringDevice] = useState(false);
  const [deviceResultMsg, setDeviceResultMsg] = useState<string | null>(null);
  const [deviceError, setDeviceError] = useState<string | null>(null);
  const [devicePaired, setDevicePaired] = useState(false);

  const [engineBusy, setEngineBusy] = useState(false);
  const [engineMessage, setEngineMessage] = useState<string | null>(null);
  const [engineError, setEngineError] = useState<string | null>(null);
  const [workerState, setWorkerState] = useState<string>('idle');

  const currentStep = WIZARD_STEPS[stepIndex] ?? WIZARD_STEPS[0];

  const runDiagnostics = useCallback(async () => {
    setCheckingSystem(true);
    setCheckError(null);
    try {
      if (!isNativeHost) {
        setDiagnostics(null);
        setVaultStatus(null);
        setWorkerState('web_mode');
        return;
      }
      const cleanId = sanitizeDeviceId(deviceIdDraft) || defaultDesktopDeviceId();
      const [diag, vStatus] = await Promise.all([
        adapter.getSystemDiagnostics ? adapter.getSystemDiagnostics(cleanId) : Promise.resolve(null),
        adapter.getVaultStatus ? adapter.getVaultStatus(cleanId) : Promise.resolve(null),
      ]);
      if (diag) {
        setDiagnostics(diag);
        setWorkerState(diag.worker.state);
      } else {
        setCheckError(
          'Could not read desktop diagnostics yet. Try clicking Re-check or restart Jarvis.'
        );
      }
      if (vStatus) {
        setVaultStatus(vStatus);
        if (vStatus.available && vStatus.hasCredential) {
          setDevicePaired(true);
        }
      }
    } catch (err) {
      setCheckError(err instanceof Error ? err.message : 'Unable to complete system checks.');
    } finally {
      setCheckingSystem(false);
    }
  }, [adapter, deviceIdDraft, isNativeHost]);

  useEffect(() => {
    if (!open) return;
    void runDiagnostics();
  }, [open, runDiagnostics]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  const handleRegisterDevice = async () => {
    setDeviceError(null);
    setDeviceResultMsg(null);
    const cleanId = sanitizeDeviceId(deviceIdDraft);
    const cleanName = displayNameDraft.trim();
    if (!cleanId || cleanId.length < 3) {
      setDeviceError('Enter a short device ID with at least 3 letters, numbers, or dashes.');
      return;
    }
    if (!cleanName) {
      setDeviceError('Enter a friendly name for this computer.');
      return;
    }
    if (!isSignedIn) {
      setDeviceError('Please sign in first before registering this computer.');
      return;
    }
    if (!isNativeHost) {
      setDeviceError(
        'Encrypted Windows device registration is only available inside the installed Windows app.'
      );
      return;
    }
    if (vaultStatus && !vaultStatus.available) {
      setDeviceError(
        vaultStatus.error || 'Windows encrypted storage is unavailable on this system. Pairing paused for safety.'
      );
      return;
    }

    setRegisteringDevice(true);
    try {
      const apiBaseUrl =
        typeof window !== 'undefined' && /^https?:\/\//i.test(window.location.origin)
          ? window.location.origin
          : '';
      const transport = createNativeControlPlaneTransport({
        adapter,
        apiBaseUrl,
        deviceId: cleanId,
        getFirebaseIdToken: async () => {
          const token = await auth.currentUser?.getIdToken();
          return token ?? '';
        },
      });
      const capabilities: import('../types/controlPlane').DeviceCapability[] = [
        'ui.control',
        'desktop.native_ipc',
        'task.approval_local',
      ];
      if (diagnostics?.worker.state === 'running' || diagnostics?.bridgeScriptFound) {
        capabilities.push('perception.stream');
      }
      if (diagnostics?.python.available && diagnostics?.bridgeScriptFound) {
        capabilities.push(
          'desktop.uia',
          'desktop.input',
          'desktop.screen_preview',
          'desktop.skill_fast_path'
        );
      }
      const res = await transport.registerOrPair({
        deviceId: cleanId,
        deviceType: 'windows',
        displayName: cleanName,
        appVersion: FIRST_RUN_APP_VERSION,
        capabilities,
      });
      if (!res.storedInVault) {
        setDeviceError(
          'Registration did not confirm encrypted local credential storage. Please retry.'
        );
        return;
      }
      setDevicePaired(true);
      setDeviceResultMsg(
        `Registered "${cleanName}" and saved its credential directly into Windows encrypted storage.`
      );
      void runDiagnostics();
    } catch (err) {
      setDeviceError(
        err instanceof Error
          ? err.message
          : 'Could not register this computer right now. Check your internet connection and retry.'
      );
    } finally {
      setRegisteringDevice(false);
    }
  };

  const handleStartEngine = async (manualRepair = false) => {
    setEngineError(null);
    setEngineMessage(null);
    if (!isNativeHost || !adapter.startWorker) {
      setEngineError(
        'Managed desktop engine startup is only available inside the Windows desktop app.'
      );
      return;
    }
    setEngineBusy(true);
    try {
      const res = await adapter.startWorker({ manualRepair });
      if (!res.ok) {
        setEngineError(res.error || 'Could not start the desktop helper worker.');
        await runDiagnostics();
        return;
      }
      setWorkerState(res.worker?.state ?? 'running');
      setEngineMessage(
        manualRepair
          ? 'Helper reset and restarted safely.'
          : 'Desktop automation helper started cleanly.'
      );
      await runDiagnostics();
    } catch (err) {
      setEngineError(err instanceof Error ? err.message : 'Unable to start desktop engine.');
    } finally {
      setEngineBusy(false);
    }
  };

  const handleFinish = () => {
    markFirstRunCompleted();
    onClose();
  };

  if (!open) return null;

  const isWindowsDesktop = Boolean(isNativeHost && diagnostics?.isWindows);
  const pythonReady = Boolean(diagnostics?.python.available);
  const vaultReady = Boolean(vaultStatus?.available ?? diagnostics?.nativeVaultAvailable);
  const workerRunning = workerState === 'running';

  const capabilityRows: Array<{
    id: string;
    label: string;
    status: StatusTone;
    detail: string;
  }> = [
    {
      id: 'chat_sync',
      label: 'Assistant Chat & Cloud Sync',
      status: isSignedIn ? 'ready' : 'warning',
      detail: isSignedIn
        ? 'Signed in and ready to sync tasks and preferences.'
        : 'Sign in whenever you want cloud sync and multi-device control.',
    },
    {
      id: 'offline_skills',
      label: 'Local Learned Skills',
      status: 'ready',
      detail: 'Existing local skills stay preserved across upgrades and work offline once configured.',
    },
    {
      id: 'secure_vault',
      label: 'Encrypted Device Storage',
      status: vaultReady ? 'ready' : isNativeHost ? 'unavailable' : 'warning',
      detail: vaultReady
        ? 'Windows DPAPI (Current User) keeps device credentials out of browser storage.'
        : isNativeHost
          ? 'Requires Windows 10 or 11 desktop host.'
          : 'Browser mode uses temporary memory-only sessions.',
    },
    {
      id: 'desktop_control',
      label: 'Mouse, Keyboard & Window Automation',
      status: workerRunning ? 'ready' : pythonReady ? 'warning' : 'unavailable',
      detail: workerRunning
        ? 'Desktop helper is running over a private local pipe with approval prompts enabled.'
        : pythonReady
          ? 'Python is available — start the Desktop Engine step to enable automation.'
          : 'Optional Python helper runtime is missing. You can still use chat, search, and setup.',
    },
    {
      id: 'browser_cdp',
      label: 'Browser Automation Support',
      status: isWindowsDesktop ? 'warning' : 'unavailable',
      detail: isWindowsDesktop
        ? 'Available when you connect a compatible Chromium browser from Desktop Hands.'
        : 'Connect via Desktop Hands after installing on Windows 10/11.',
    },
  ];

  const displayChecks = isNativeHost && diagnostics?.checks
    ? diagnostics.checks
    : [
        {
          id: 'mode',
          label: 'Runtime Environment',
          status: 'warning' as const,
          detail: 'Running in a standard web browser. Core chat and cloud features work here without installation.',
          remediation: 'For native desktop automation and encrypted device pairing, run the Windows 10/11 installer.',
        },
        {
          id: 'browser_storage',
          label: 'Credential Protection',
          status: 'ready' as const,
          detail: 'No device pairing credentials are stored in browser localStorage or sessionStorage.',
          remediation: null,
        },
      ];

  return (
    <div
      className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="first-run-wizard-title"
    >
      <div className="w-full max-w-2xl rounded-2xl bg-surface-container border border-outline-variant shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-6 pt-5 pb-4 border-b border-outline-variant flex items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-primary font-mono text-[11px] uppercase tracking-wider tabular-nums">
              <span>Setup</span>
              <span aria-hidden="true">·</span>
              <span>
                Step {stepIndex + 1} of {WIZARD_STEPS.length}
              </span>
              <span aria-hidden="true">·</span>
              <span>v{FIRST_RUN_APP_VERSION}</span>
            </div>
            <h2
              id="first-run-wizard-title"
              className="font-title text-[20px] font-bold text-on-surface mt-1"
            >
              {currentStep.id === 'welcome' && 'Welcome to J.A.R.V.I.S.'}
              {currentStep.id === 'compatibility' && 'System Compatibility Check'}
              {currentStep.id === 'signin' && 'Sign In to Your Account'}
              {currentStep.id === 'device' && 'Secure Device Registration'}
              {currentStep.id === 'engine' && 'Initialize Desktop Engine'}
              {currentStep.id === 'capabilities' && 'Available Capabilities'}
              {currentStep.id === 'complete' && 'Setup Complete'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close setup wizard"
            className="w-8 h-8 rounded-full flex items-center justify-center text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high transition-colors cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              close
            </span>
          </button>
        </div>

        {/* Stepper progress strip */}
        <div className="px-6 py-2.5 bg-surface-container-low border-b border-outline-variant flex items-center gap-1.5 overflow-x-auto">
          {WIZARD_STEPS.map((step, idx) => {
            const active = idx === stepIndex;
            const done = idx < stepIndex;
            return (
              <button
                key={step.id}
                type="button"
                onClick={() => setStepIndex(idx)}
                className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
                  active
                    ? 'bg-surface-container-high text-primary'
                    : done
                      ? 'text-secondary hover:text-on-surface'
                      : 'text-on-surface-variant hover:text-on-surface'
                }`}
              >
                {step.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="px-6 py-5 overflow-y-auto flex-1 flex flex-col gap-4">
          {currentStep.id === 'welcome' && (
            <div className="flex flex-col gap-4">
              <p className="font-body text-[14px] text-on-surface leading-relaxed">
                This short setup checks your computer, connects your account, protects your device
                credentials, and starts the desktop helper only if you need local automation.
              </p>
              <div className="divide-y divide-outline-variant border-y border-outline-variant">
                <div className="py-3 flex items-start gap-3">
                  <span className="material-symbols-outlined text-[18px] text-primary mt-0.5 shrink-0" aria-hidden="true">
                    verified_user
                  </span>
                  <div>
                    <div className="font-title text-[13px] font-semibold text-on-surface">
                      No developer tools required for everyday chat
                    </div>
                    <div className="font-body text-[12px] text-on-surface-variant mt-0.5">
                      You never need PowerShell, Rust, or Node.js. Missing optional components are explained clearly with safe install steps.
                    </div>
                  </div>
                </div>
                <div className="py-3 flex items-start gap-3">
                  <span className="material-symbols-outlined text-[18px] text-secondary mt-0.5 shrink-0" aria-hidden="true">
                    lock
                  </span>
                  <div>
                    <div className="font-title text-[13px] font-semibold text-on-surface">
                      Your existing data and skills stay safe
                    </div>
                    <div className="font-body text-[12px] text-on-surface-variant mt-0.5">
                      Upgrades and standard uninstalls keep your saved local skills and encrypted device settings intact.
                    </div>
                  </div>
                </div>
                <div className="py-3 flex items-start gap-3">
                  <span className="material-symbols-outlined text-[18px] text-tertiary mt-0.5 shrink-0" aria-hidden="true">
                    build
                  </span>
                  <div>
                    <div className="font-title text-[13px] font-semibold text-on-surface">
                      Re-open anytime for checks or repair
                    </div>
                    <div className="font-body text-[12px] text-on-surface-variant mt-0.5">
                      Open System Setup from the app whenever you want to re-run diagnostics or repair the desktop helper.
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {currentStep.id === 'compatibility' && (
            <div className="flex flex-col gap-3">
              <div className="flex items-center justify-between gap-3">
                <p className="font-body text-[13px] text-on-surface-variant">
                  Checking required and optional components on this device.
                </p>
                <button
                  type="button"
                  onClick={() => void runDiagnostics()}
                  disabled={checkingSystem}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-outline-variant bg-surface-container-high font-label text-[12px] font-semibold text-on-surface hover:border-primary transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                    refresh
                  </span>
                  <span>{checkingSystem ? 'Checking...' : 'Re-check'}</span>
                </button>
              </div>

              {checkError && (
                <div className="rounded-lg border border-error/40 bg-error/10 px-3 py-2 font-body text-[12px] text-error">
                  {checkError}
                </div>
              )}

              <div className="divide-y divide-outline-variant border-y border-outline-variant">
                {displayChecks.map((item) => {
                  const meta = statusMeta(item.status);
                  return (
                    <div key={item.id} className="py-3 flex flex-col gap-1">
                      <div className="flex items-center justify-between gap-3">
                        <span className="font-title text-[13px] font-semibold text-on-surface">
                          {item.label}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 font-mono text-[11px] font-semibold whitespace-nowrap shrink-0 ${meta.colorClass}`}
                        >
                          <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                            {meta.icon}
                          </span>
                          <span>{meta.text}</span>
                        </span>
                      </div>
                      <p className="font-body text-[12px] text-on-surface-variant">{item.detail}</p>
                      {item.remediation && (
                        <p className="font-body text-[12px] text-primary/90 mt-0.5">
                          {item.remediation}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {currentStep.id === 'signin' && (
            <div className="flex flex-col gap-4">
              <p className="font-body text-[13px] text-on-surface-variant leading-relaxed">
                Sign in with your Google account to sync settings across devices and authorize
                secure device pairing.
              </p>
              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-title text-[14px] font-semibold text-on-surface">
                    {isSignedIn ? userName || 'Signed in' : 'Not signed in yet'}
                  </div>
                  <div className="font-body text-[12px] text-on-surface-variant mt-0.5 truncate">
                    {isSignedIn
                      ? userEmail || 'Account connected'
                      : 'Sign in is required for cloud sync and registering this Windows PC.'}
                  </div>
                </div>
                {isSignedIn ? (
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] font-semibold text-secondary whitespace-nowrap shrink-0">
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      check_circle
                    </span>
                    <span>Connected</span>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={onSignIn}
                    disabled={isSigningIn}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      login
                    </span>
                    <span>{isSigningIn ? 'Signing in...' : 'Sign In'}</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {currentStep.id === 'device' && (
            <div className="flex flex-col gap-4">
              <p className="font-body text-[13px] text-on-surface-variant leading-relaxed">
                {isNativeHost
                  ? 'Register this Windows computer with your account. Its secret device key is saved straight into Windows encrypted storage (Current User) and never exposed to web storage.'
                  : 'You are viewing Jarvis in a browser. Browser sessions stay temporary in memory — Windows encrypted device storage is available once you install the Windows desktop app.'}
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="flex flex-col gap-1">
                  <span className="font-label text-[11px] font-semibold text-on-surface-variant">
                    Computer Name
                  </span>
                  <input
                    type="text"
                    value={displayNameDraft}
                    onChange={(e) => setDisplayNameDraft(e.target.value)}
                    placeholder="My Windows PC"
                    disabled={!isNativeHost || registeringDevice}
                    className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 font-body text-[13px] text-on-surface focus:outline-none focus:border-primary disabled:opacity-50"
                  />
                </label>
                <label className="flex flex-col gap-1">
                  <span className="font-label text-[11px] font-semibold text-on-surface-variant">
                    Device ID (non-secret identifier)
                  </span>
                  <input
                    type="text"
                    value={deviceIdDraft}
                    onChange={(e) => setDeviceIdDraft(e.target.value)}
                    placeholder="win-desktop-primary"
                    disabled={!isNativeHost || registeringDevice}
                    className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 font-mono text-[12px] text-on-surface focus:outline-none focus:border-primary disabled:opacity-50"
                  />
                </label>
              </div>

              {deviceError && (
                <div className="rounded-lg border border-error/40 bg-error/10 px-3 py-2 font-body text-[12px] text-error">
                  {deviceError}
                </div>
              )}
              {deviceResultMsg && (
                <div className="rounded-lg border border-secondary/40 bg-secondary/10 px-3 py-2 font-body text-[12px] text-secondary">
                  {deviceResultMsg}
                </div>
              )}

              <div className="flex items-center justify-between gap-3 pt-1">
                <span className="font-mono text-[11px] text-on-surface-variant">
                  {devicePaired
                    ? 'Device credential present in Windows vault.'
                    : vaultReady
                      ? 'Encrypted storage ready.'
                      : 'Vault unavailable in this environment.'}
                </span>
                <button
                  type="button"
                  onClick={() => void handleRegisterDevice()}
                  disabled={!isNativeHost || !isSignedIn || registeringDevice}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    verified_user
                  </span>
                  <span>
                    {registeringDevice
                      ? 'Registering...'
                      : devicePaired
                        ? 'Re-register Device'
                        : 'Register Securely'}
                  </span>
                </button>
              </div>
            </div>
          )}

          {currentStep.id === 'engine' && (
            <div className="flex flex-col gap-4">
              <p className="font-body text-[13px] text-on-surface-variant leading-relaxed">
                Start the local desktop helper only if you plan to automate apps, mouse, or
                keyboard. All actions remain protected by explicit approval checks.
              </p>

              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-title text-[14px] font-semibold text-on-surface">
                    Desktop Helper Status
                  </div>
                  <div className="font-body text-[12px] text-on-surface-variant mt-0.5">
                    {!isNativeHost
                      ? 'Browser mode does not launch native Windows workers.'
                      : workerRunning
                        ? 'Running safely on a private local pipe.'
                        : diagnostics?.worker.lastError ||
                          (pythonReady
                            ? 'Ready to start.'
                            : 'Python 3.10+ is not installed yet — install it or use chat without automation.')}
                  </div>
                </div>
                <span
                  className={`font-mono text-[11px] font-semibold whitespace-nowrap shrink-0 ${
                    workerRunning ? 'text-secondary' : 'text-on-surface-variant'
                  }`}
                >
                  {workerRunning ? 'Running' : isNativeHost ? workerState : 'Web Mode'}
                </span>
              </div>

              {engineError && (
                <div className="rounded-lg border border-error/40 bg-error/10 px-3 py-2 font-body text-[12px] text-error">
                  {engineError}
                </div>
              )}
              {engineMessage && (
                <div className="rounded-lg border border-secondary/40 bg-secondary/10 px-3 py-2 font-body text-[12px] text-secondary">
                  {engineMessage}
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleStartEngine(false)}
                  disabled={!isNativeHost || engineBusy}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    play_arrow
                  </span>
                  <span>{engineBusy ? 'Starting...' : 'Initialize Engine'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleStartEngine(true)}
                  disabled={!isNativeHost || engineBusy}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-outline-variant bg-surface-container-high font-label text-[12px] font-semibold text-on-surface hover:border-primary transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-50"
                >
                  <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                    build
                  </span>
                  <span>Repair &amp; Retry</span>
                </button>
                {onOpenDesktopHands && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenDesktopHands();
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border border-outline-variant font-label text-[12px] font-semibold text-on-surface-variant hover:text-on-surface transition-colors cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <span>Open Desktop Hands</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {currentStep.id === 'capabilities' && (
            <div className="flex flex-col gap-3">
              <p className="font-body text-[13px] text-on-surface-variant">
                Summary of what works right now on this computer. No unavailable feature is marked ready.
              </p>
              <div className="divide-y divide-outline-variant border-y border-outline-variant">
                {capabilityRows.map((row) => {
                  const meta = statusMeta(row.status);
                  return (
                    <div key={row.id} className="py-3 flex flex-col gap-0.5">
                      <div className="flex items-center justify-between gap-3">
                        <span className="font-title text-[13px] font-semibold text-on-surface">
                          {row.label}
                        </span>
                        <span
                          className={`inline-flex items-center gap-1 font-mono text-[11px] font-semibold whitespace-nowrap shrink-0 ${meta.colorClass}`}
                        >
                          <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                            {meta.icon}
                          </span>
                          <span>{meta.text}</span>
                        </span>
                      </div>
                      <p className="font-body text-[12px] text-on-surface-variant">{row.detail}</p>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {currentStep.id === 'complete' && (
            <div className="flex flex-col gap-4">
              <div className="flex items-start gap-3">
                <span className="material-symbols-outlined text-[24px] text-secondary shrink-0" aria-hidden="true">
                  task_alt
                </span>
                <div>
                  <div className="font-title text-[15px] font-semibold text-on-surface">
                    J.A.R.V.I.S. v{FIRST_RUN_APP_VERSION} is ready to use
                  </div>
                  <p className="font-body text-[13px] text-on-surface-variant mt-1 leading-relaxed">
                    You can start chatting right away. If you skipped optional Python automation or
                    device pairing, re-open this wizard anytime from System Setup.
                  </p>
                </div>
              </div>
              <div className="rounded-xl bg-surface-container-low border border-outline-variant p-4 font-body text-[12px] text-on-surface-variant leading-relaxed">
                Uninstalling or upgrading J.A.R.V.I.S. keeps your local skills and encrypted device
                settings safe unless you explicitly choose to remove your data.
              </div>
            </div>
          )}
        </div>

        {/* Footer navigation */}
        <div className="px-6 py-4 border-t border-outline-variant bg-surface-container-low flex items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => setStepIndex((i) => Math.max(0, i - 1))}
            disabled={stepIndex === 0}
            className="px-4 py-2 rounded-lg border border-outline-variant font-label text-[12px] font-semibold text-on-surface-variant hover:text-on-surface transition-colors cursor-pointer whitespace-nowrap shrink-0 disabled:opacity-40"
          >
            Back
          </button>
          <div className="flex items-center gap-2">
            {currentStep.id !== 'complete' ? (
              <>
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3.5 py-2 rounded-lg font-label text-[12px] font-semibold text-on-surface-variant hover:text-on-surface transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  Skip for now
                </button>
                <button
                  type="button"
                  onClick={() => setStepIndex((i) => Math.min(WIZARD_STEPS.length - 1, i + 1))}
                  className="px-5 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  Continue
                </button>
              </>
            ) : (
              <button
                type="button"
                onClick={handleFinish}
                className="px-5 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap shrink-0"
              >
                Finish Setup
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
