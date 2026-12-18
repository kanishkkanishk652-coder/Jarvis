import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
} from 'react';
import { createPortal } from 'react-dom';
import {
  captureBridgeScreen,
  captureVideoFrame,
  checkBridgeHealth,
  compressImageFile,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_BRIDGE_URL,
  executeBridgeAction,
  formatActionLabel,
  formatPlatformLabel,
  hasCoordinates,
  resumeBridge,
  sanitizePlannedAction,
  stopBridge,
  validateBridgeUrl,
} from '../lib/desktopHands';
import type {
  DesktopHandsAction,
  DesktopHandsFrame,
  DesktopHandsMode,
  DesktopHandsRunPolicy,
  DesktopHandsStep,
  VoiceGestureConfig,
} from '../types/jarvis';

interface IncomingDesktopTask {
  goal: string;
  nonce: number;
}

interface DesktopHandsPanelProps {
  assistantName: string;
  voiceConfig: VoiceGestureConfig;
  aiConfigured: boolean;
  liveVoiceActive: boolean;
  sharedScreenStream: MediaStream | null;
  incomingTask: IncomingDesktopTask | null;
  openSetupNonce: number;
  expandNonce: number;
  onSpeakLine: (text: string) => void;
  onOpenAiSetup: () => void;
  onNotify: (title: string, detail: string, tone?: 'primary' | 'secondary' | 'tertiary') => void;
}

type SetupOsTab = 'windows' | 'mac' | 'terminal';

const SAMPLE_GOALS = [
  'Find the Settings button on this screen',
  'Open a new browser tab and search weather',
  'Scroll down and click the primary button',
];

function nowTimeLabel(): string {
  const d = new Date();
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds()
  ).padStart(2, '0')}`;
}

export function DesktopHandsPanel({
  assistantName,
  voiceConfig,
  aiConfigured,
  liveVoiceActive,
  sharedScreenStream,
  incomingTask,
  openSetupNonce,
  expandNonce,
  onSpeakLine,
  onOpenAiSetup,
  onNotify,
}: DesktopHandsPanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mode, setMode] = useState<DesktopHandsMode>('hands');
  const [runPolicy, setRunPolicy] = useState<DesktopHandsRunPolicy>('approve');
  const [maxSteps, setMaxSteps] = useState<number>(12);
  const [goal, setGoal] = useState('');

  // Local bridge connection (token stays strictly in React memory)
  const [bridgeUrl, setBridgeUrl] = useState(DEFAULT_BRIDGE_URL);
  const [bridgeToken, setBridgeToken] = useState('');
  const [showToken, setShowToken] = useState(false);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [bridgeConnecting, setBridgeConnecting] = useState(false);
  const [bridgePlatform, setBridgePlatform] = useState<string | undefined>(undefined);
  const [bridgeSize, setBridgeSize] = useState<{ w: number; h: number } | null>(null);
  const [bridgeHalted, setBridgeHalted] = useState(false);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const [setupTab, setSetupTab] = useState<SetupOsTab>(() => {
    if (typeof navigator !== 'undefined') {
      const ua = navigator.userAgent.toLowerCase();
      if (ua.includes('mac') || ua.includes('linux')) return 'mac';
    }
    return 'windows';
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // Browser screen share (for Screen Guide mode)
  const [localDisplayStream, setLocalDisplayStream] = useState<MediaStream | null>(null);
  const activeDisplayStream = localDisplayStream ?? sharedScreenStream;
  const [displayBlocked, setDisplayBlocked] = useState(false);

  // Active execution state
  const [frame, setFrame] = useState<DesktopHandsFrame | null>(null);
  const [steps, setSteps] = useState<DesktopHandsStep[]>([]);
  const [pendingStepId, setPendingStepId] = useState<string | null>(null);
  const [phase, setPhase] = useState<'idle' | 'capturing' | 'planning' | 'awaiting' | 'executing' | 'done'>('idle');
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [snapping, setSnapping] = useState(false);

  // Refs for cancellation safety
  const runIdRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const autoTimerRef = useRef<number | null>(null);
  const stepsRef = useRef(steps);
  stepsRef.current = steps;
  const frameRef = useRef(frame);
  frameRef.current = frame;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const runPolicyRef = useRef(runPolicy);
  runPolicyRef.current = runPolicy;
  const maxStepsRef = useRef(maxSteps);
  maxStepsRef.current = maxSteps;
  const bridgeUrlRef = useRef(bridgeUrl);
  bridgeUrlRef.current = bridgeUrl;
  const bridgeTokenRef = useRef(bridgeToken);
  bridgeTokenRef.current = bridgeToken;
  const bridgeConnectedRef = useRef(bridgeConnected);
  bridgeConnectedRef.current = bridgeConnected;
  const bridgePlatformRef = useRef(bridgePlatform);
  bridgePlatformRef.current = bridgePlatform;
  const displayStreamRef = useRef(activeDisplayStream);
  displayStreamRef.current = activeDisplayStream;
  const voiceConfigRef = useRef(voiceConfig);
  voiceConfigRef.current = voiceConfig;
  const liveVoiceRef = useRef(liveVoiceActive);
  liveVoiceRef.current = liveVoiceActive;
  const goalInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const lastIncomingNonceRef = useRef<number>(0);

  const isInIframe = typeof window !== 'undefined' && window.self !== window.top;
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const isHttpsOrigin = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const needsCustomOriginFlag =
    Boolean(currentOrigin) &&
    !DEFAULT_ALLOWED_ORIGINS.includes(currentOrigin.toLowerCase());

  const pendingStep = pendingStepId
    ? steps.find((s) => s.id === pendingStepId) ?? null
    : null;
  const isBusy = phase === 'capturing' || phase === 'planning' || phase === 'executing';
  const canStop = isBusy || phase === 'awaiting';

  const clearTimersAndAbort = useCallback(() => {
    if (autoTimerRef.current !== null) {
      window.clearTimeout(autoTimerRef.current);
      autoTimerRef.current = null;
    }
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  const handleStop = useCallback(
    (reason = 'Stopped by user.') => {
      runIdRef.current += 1;
      clearTimersAndAbort();
      setPhase('idle');
      setPendingStepId(null);
      setStatusMessage(reason);
      if (bridgeConnectedRef.current && bridgeTokenRef.current) {
        void stopBridge(bridgeUrlRef.current, bridgeTokenRef.current);
        setBridgeHalted(true);
      }
    },
    [clearTimersAndAbort]
  );

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      clearTimersAndAbort();
      if (bridgeConnectedRef.current && bridgeTokenRef.current) {
        void stopBridge(bridgeUrlRef.current, bridgeTokenRef.current);
      }
    };
  }, [clearTimersAndAbort]);

  // Escape key kill switch when active
  useEffect(() => {
    if (!canStop) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        handleStop('Stopped with Escape key.');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [canStop, handleStop]);

  // Close setup modal on Escape when not actively running a task
  useEffect(() => {
    if (!setupOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !canStop) {
        setSetupOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [setupOpen, canStop]);

  useEffect(() => {
    if (openSetupNonce > 0) {
      setCollapsed(false);
      setSetupOpen(true);
    }
  }, [openSetupNonce]);

  useEffect(() => {
    if (expandNonce > 0) {
      setCollapsed(false);
      window.setTimeout(() => goalInputRef.current?.focus(), 200);
    }
  }, [expandNonce]);

  const stopLocalDisplayShare = useCallback(() => {
    setLocalDisplayStream((prev) => {
      if (prev) {
        for (const track of prev.getTracks()) track.stop();
      }
      return null;
    });
  }, []);

  useEffect(() => {
    return () => {
      if (localDisplayStream) {
        for (const track of localDisplayStream.getTracks()) track.stop();
      }
    };
  }, [localDisplayStream]);

  const handleStartDisplayShare = useCallback(async () => {
    setErrorMessage(null);
    setDisplayBlocked(false);
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setDisplayBlocked(true);
      setErrorMessage(
        'Screen sharing is unavailable in this browser frame. Open in a new tab, or upload/paste a screenshot (Ctrl+V).'
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 2, max: 5 } },
        audio: false,
      });
      const track = stream.getVideoTracks()[0];
      if (track) {
        track.onended = () => {
          setLocalDisplayStream(null);
        };
      }
      setLocalDisplayStream(stream);
      const snapped = await captureVideoFrame(stream);
      setFrame(snapped);
      setStatusMessage('Screen shared. Enter a task and click Start Task.');
    } catch (err) {
      const name = err instanceof DOMException ? err.name : '';
      if (name === 'NotAllowedError') {
        setDisplayBlocked(isInIframe);
        setErrorMessage(
          isInIframe
            ? 'Screen sharing was cancelled or blocked inside the embedded preview. Open in a new tab, or upload/paste a screenshot (Ctrl+V).'
            : 'Screen sharing permission was cancelled.'
        );
      } else {
        setErrorMessage(err instanceof Error ? err.message : 'Unable to start screen sharing.');
      }
    }
  }, [isInIframe]);

  const handleConnectBridge = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    setBridgeError(null);
    const validUrl = validateBridgeUrl(bridgeUrl);
    if (!validUrl) {
      setBridgeError('Use http://localhost:47821 or http://127.0.0.1:47821.');
      return;
    }
    if (!bridgeToken.trim()) {
      setBridgeError('Paste the pairing token printed in the Desktop Hands terminal window.');
      return;
    }
    setBridgeConnecting(true);
    try {
      const health = await checkBridgeHealth(validUrl, bridgeToken);
      if (!health.authorized) {
        throw new Error('Bridge reached, but the pairing token did not match. Copy the latest token from the terminal.');
      }
      setBridgeUrl(validUrl);
      setBridgeConnected(true);
      setBridgePlatform(health.platform);
      setBridgeHalted(Boolean(health.halted));
      setBridgeSize(
        health.screenWidth && health.screenHeight
          ? { w: health.screenWidth, h: health.screenHeight }
          : null
      );
      setMode('hands');
      setSetupOpen(false);
      setErrorMessage(null);
      setStatusMessage(
        `Connected to ${formatPlatformLabel(health.platform)} (${health.screenWidth ?? '?'}×${health.screenHeight ?? '?'}).`
      );
      try {
        const preview = await captureBridgeScreen(validUrl, bridgeToken);
        setFrame(preview);
      } catch (capErr) {
        setErrorMessage(
          capErr instanceof Error ? capErr.message : 'Connected, but initial screenshot failed.'
        );
      }
    } catch (err) {
      setBridgeConnected(false);
      setBridgeError(err instanceof Error ? err.message : 'Could not connect to Desktop Hands bridge.');
    } finally {
      setBridgeConnecting(false);
    }
  };

  const handleDisconnectBridge = () => {
    handleStop('Disconnected from Desktop Hands bridge.');
    setBridgeConnected(false);
    setBridgeHalted(false);
    setBridgeToken('');
    setBridgePlatform(undefined);
    setBridgeSize(null);
    setBridgeError(null);
  };

  const acquireFrame = useCallback(async (allowReuseUpload: boolean): Promise<DesktopHandsFrame> => {
    if (modeRef.current === 'hands') {
      if (!bridgeConnectedRef.current || !bridgeTokenRef.current) {
        throw new Error('Connect the local Desktop Hands bridge first, or switch to Screen Guide mode.');
      }
      return captureBridgeScreen(bridgeUrlRef.current, bridgeTokenRef.current);
    }

    const stream = displayStreamRef.current;
    if (stream && stream.getVideoTracks().some((t) => t.readyState === 'live')) {
      return captureVideoFrame(stream);
    }
    if (allowReuseUpload && frameRef.current) {
      return frameRef.current;
    }
    throw new Error('Share your screen, upload a screenshot, or paste one (Ctrl+V) first.');
  }, []);

  const handleSnapPreview = async () => {
    setErrorMessage(null);
    setSnapping(true);
    try {
      const snapped = await acquireFrame(false);
      setFrame(snapped);
      setStatusMessage('Screenshot refreshed.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not capture screenshot.');
    } finally {
      setSnapping(false);
    }
  };

  const handleImageFile = async (file: File) => {
    setErrorMessage(null);
    try {
      const loaded = await compressImageFile(file);
      setFrame(loaded);
      if (!bridgeConnectedRef.current) {
        setMode('guide');
      }
      setStatusMessage('Screenshot loaded. Click Start Task or Next Step.');
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : 'Could not load screenshot.');
    }
  };

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) void handleImageFile(file);
    e.target.value = '';
  };

  const handlePaste = (e: ClipboardEvent<HTMLElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const item of Array.from(items)) {
      if (item.type.startsWith('image/')) {
        const blob = item.getAsFile();
        if (blob) {
          e.preventDefault();
          void handleImageFile(blob);
          return;
        }
      }
    }
  };

  const planNextStepRef = useRef<
    (runId: number, activeGoal: string, opts?: { forceApproval?: boolean; allowReuseUpload?: boolean }) => Promise<void>
  >(async () => {});

  const executeStepAction = useCallback(
    async (
      runId: number,
      stepId: string,
      action: DesktopHandsAction,
      activeGoal: string,
      continueAuto: boolean
    ) => {
      if (runId !== runIdRef.current) return;
      setPhase('executing');
      setPendingStepId(stepId);
      setErrorMessage(null);
      setStatusMessage(`${formatActionLabel(action)}...`);
      setSteps((prev) =>
        prev.map((s) => (s.id === stepId ? { ...s, status: 'running' } : s))
      );

      try {
        if (bridgeHalted) {
          await resumeBridge(bridgeUrlRef.current, bridgeTokenRef.current);
          setBridgeHalted(false);
        }
        const result = await executeBridgeAction(
          bridgeUrlRef.current,
          bridgeTokenRef.current,
          action
        );
        if (runId !== runIdRef.current) return;

        if (!result.ok) {
          if (result.halted || result.failsafe) {
            setBridgeHalted(true);
            setPhase('idle');
            setPendingStepId(null);
          } else {
            setPhase('awaiting');
          }
          const errText = result.error || 'Action could not be completed.';
          setErrorMessage(errText);
          setSteps((prev) =>
            prev.map((s) =>
              s.id === stepId ? { ...s, status: 'error', resultNote: errText } : s
            )
          );
          if (result.failsafe) {
            onNotify('Desktop Hands stopped', 'Failsafe triggered at top-left screen corner.', 'tertiary');
          }
          return;
        }

        const note = result.summary || 'Completed';
        setSteps((prev) =>
          prev.map((s) => (s.id === stepId ? { ...s, status: 'done', resultNote: note } : s))
        );
        setPendingStepId(null);
        setStatusMessage(note);

        if (stepsRef.current.length >= maxStepsRef.current) {
          setPhase('done');
          setStatusMessage(`Reached the ${maxStepsRef.current}-step safety limit. Click Start Task to continue.`);
          return;
        }

        const delayMs = action.action === 'wait' ? 400 : continueAuto ? 1150 : 700;
        autoTimerRef.current = window.setTimeout(() => {
          autoTimerRef.current = null;
          void planNextStepRef.current(runId, activeGoal, {
            forceApproval: false,
            allowReuseUpload: false,
          });
        }, delayMs);
      } catch (err) {
        if (runId !== runIdRef.current) return;
        const msg = err instanceof Error ? err.message : 'Failed to run action on bridge.';
        setErrorMessage(msg);
        setPhase('idle');
        setPendingStepId(null);
        setSteps((prev) =>
          prev.map((s) => (s.id === stepId ? { ...s, status: 'error', resultNote: msg } : s))
        );
      }
    },
    [bridgeHalted, onNotify]
  );

  const planNextStep = useCallback(
    async (
      runId: number,
      activeGoal: string,
      opts?: { forceApproval?: boolean; allowReuseUpload?: boolean }
    ) => {
      if (runId !== runIdRef.current) return;
      if (!aiConfigured) {
        setErrorMessage('Add a vision-capable AI API key in System Setup first.');
        setPhase('idle');
        return;
      }

      if (stepsRef.current.length >= maxStepsRef.current) {
        setPhase('done');
        setStatusMessage(`Reached the ${maxStepsRef.current}-step limit.`);
        return;
      }

      setErrorMessage(null);
      setPhase('capturing');
      setStatusMessage('Looking at screen...');

      let captured: DesktopHandsFrame;
      try {
        captured = await acquireFrame(Boolean(opts?.allowReuseUpload));
      } catch (err) {
        if (runId !== runIdRef.current) return;
        setErrorMessage(err instanceof Error ? err.message : 'Could not capture screen.');
        setPhase('idle');
        return;
      }

      if (runId !== runIdRef.current) return;
      setFrame(captured);
      setPhase('planning');
      setStatusMessage(`${assistantName} is choosing the next step...`);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        const res = await fetch('/api/jarvis/hands/plan', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: controller.signal,
          body: JSON.stringify({
            goal: activeGoal,
            imageBase64: captured.base64,
            mimeType: captured.mimeType,
            screenWidth: captured.screenWidth,
            screenHeight: captured.screenHeight,
            platform: bridgePlatformRef.current || navigator.platform || 'desktop',
            mode: modeRef.current,
            history: stepsRef.current.slice(-12).map((s) => ({
              action: s.action.action,
              targetLabel: s.action.targetLabel,
              status: s.status,
              resultNote: s.resultNote || '',
            })),
            voicePrefs: {
              persona: voiceConfigRef.current.persona,
              language: voiceConfigRef.current.language,
              humorStyle: voiceConfigRef.current.humorStyle,
              customVoiceStyle: voiceConfigRef.current.customVoiceStyle,
            },
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (runId !== runIdRef.current) return;
        abortRef.current = null;

        if (!res.ok) {
          throw new Error(data.error || `Planning request failed (${res.status}).`);
        }

        const plan = sanitizePlannedAction(data.plan);
        const stepId = `step-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const nextIndex = stepsRef.current.length + 1;

        if (plan.spokenLine && voiceConfigRef.current.spokenReplies && !liveVoiceRef.current) {
          onSpeakLine(plan.spokenLine);
        }

        if (plan.action === 'done') {
          const doneStep: DesktopHandsStep = {
            id: stepId,
            index: nextIndex,
            action: plan,
            status: 'done',
            resultNote: plan.reason || 'Complete',
            timestamp: nowTimeLabel(),
          };
          setSteps((prev) => [...prev, doneStep]);
          setPendingStepId(null);
          setPhase('done');
          setStatusMessage(plan.reason || 'Task finished.');
          onNotify('Desktop task finished', plan.reason || activeGoal, 'secondary');
          return;
        }

        const isGuide = modeRef.current === 'guide';
        const newStep: DesktopHandsStep = {
          id: stepId,
          index: nextIndex,
          action: plan,
          status: isGuide ? 'guided' : 'pending',
          timestamp: nowTimeLabel(),
        };
        setSteps((prev) => [...prev, newStep]);
        setPendingStepId(stepId);

        if (isGuide) {
          setPhase('awaiting');
          setStatusMessage('Follow the crosshair, then click Next Step.');
          return;
        }

        const mustPause =
          runPolicyRef.current === 'approve' ||
          plan.requiresConfirmation ||
          Boolean(opts?.forceApproval);

        if (mustPause) {
          setPhase('awaiting');
          setStatusMessage(
            plan.requiresConfirmation
              ? 'Paused for safety check. Review before running.'
              : 'Waiting for your approval.'
          );
          return;
        }

        await executeStepAction(runId, stepId, plan, activeGoal, true);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (runId !== runIdRef.current) return;
        abortRef.current = null;
        setErrorMessage(err instanceof Error ? err.message : 'Unable to plan next step.');
        setPhase('idle');
      }
    },
    [acquireFrame, aiConfigured, assistantName, executeStepAction, onNotify, onSpeakLine]
  );

  planNextStepRef.current = planNextStep;

  const startTask = useCallback(
    async (taskGoal: string, opts?: { forceApproval?: boolean }) => {
      const clean = taskGoal.trim();
      if (!clean) {
        setErrorMessage('Type what you want the assistant to do on your computer.');
        return;
      }
      if (!aiConfigured) {
        setErrorMessage('No AI API key is configured. Open System Setup to add a vision-capable key.');
        return;
      }

      clearTimersAndAbort();
      const nextRunId = runIdRef.current + 1;
      runIdRef.current = nextRunId;

      if (modeRef.current === 'hands' && bridgeConnectedRef.current && bridgeHalted) {
        try {
          await resumeBridge(bridgeUrlRef.current, bridgeTokenRef.current);
          setBridgeHalted(false);
        } catch {
          // executeStepAction will report if still halted
        }
      }

      setErrorMessage(null);
      setSteps([]);
      setPendingStepId(null);

      await planNextStep(nextRunId, clean, {
        forceApproval: opts?.forceApproval,
        allowReuseUpload: modeRef.current === 'guide',
      });
    },
    [aiConfigured, bridgeHalted, clearTimersAndAbort, planNextStep]
  );

  // Handle voice/chat-triggered run_desktop_task
  useEffect(() => {
    if (!incomingTask || incomingTask.nonce === lastIncomingNonceRef.current) return;
    lastIncomingNonceRef.current = incomingTask.nonce;
    setCollapsed(false);
    setGoal(incomingTask.goal);
    setErrorMessage(null);

    const hasBridge = bridgeConnectedRef.current && Boolean(bridgeTokenRef.current);
    const hasDisplay = Boolean(
      displayStreamRef.current?.getVideoTracks().some((t) => t.readyState === 'live')
    );

    if (aiConfigured && (hasBridge || (modeRef.current === 'guide' && hasDisplay))) {
      void startTask(incomingTask.goal, { forceApproval: true });
    } else if (!aiConfigured) {
      setStatusMessage('Goal ready. Add an AI API key in System Setup to run it.');
    } else {
      setStatusMessage(
        'Goal ready. Click Connect Computer for live clicking/typing, or Share Screen for step-by-step guidance.'
      );
    }
  }, [incomingTask, aiConfigured, startTask]);

  const handleSubmitGoal = (e: FormEvent) => {
    e.preventDefault();
    void startTask(goal);
  };

  const handleApprovePending = () => {
    if (!pendingStep) return;
    void executeStepAction(
      runIdRef.current,
      pendingStep.id,
      pendingStep.action,
      goal.trim(),
      runPolicy === 'auto'
    );
  };

  const handleSkipOrNext = () => {
    if (pendingStep) {
      setSteps((prev) =>
        prev.map((s) =>
          s.id === pendingStep.id
            ? {
                ...s,
                status: mode === 'guide' ? 'done' : 'skipped',
                resultNote: mode === 'guide' ? 'Completed manually' : 'Skipped by user',
              }
            : s
        )
      );
      setPendingStepId(null);
    }
    const runId = runIdRef.current;
    void planNextStep(runId, goal.trim(), {
      forceApproval: false,
      allowReuseUpload: mode === 'guide' && !activeDisplayStream,
    });
  };

  const handleCopy = async (key: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const handleClearRun = () => {
    if (canStop) handleStop('Cleared.');
    setSteps([]);
    setPendingStepId(null);
    setPhase('idle');
    setErrorMessage(null);
    setStatusMessage(null);
  };

  const terminalRunCmd = needsCustomOriginFlag
    ? `python3 jarvis_hands_bridge.py --allow-origin "${currentOrigin}"`
    : 'python3 jarvis_hands_bridge.py';

  const activeAction = pendingStep?.action ?? (steps.length > 0 ? steps[steps.length - 1].action : null);
  const showReticle = Boolean(frame && activeAction && hasCoordinates(activeAction) && activeAction.action !== 'done');
  const reticleColor = activeAction?.requiresConfirmation
    ? '#FFB4AB'
    : phase === 'executing'
      ? '#4FDBC8'
      : '#FFD165';

  const connectionSummary =
    mode === 'hands'
      ? bridgeConnected
        ? `Connected · ${formatPlatformLabel(bridgePlatform)}${bridgeSize ? ` · ${bridgeSize.w}×${bridgeSize.h}` : ''}${bridgeHalted ? ' · Halted' : ''}`
        : 'Bridge not connected'
      : activeDisplayStream
        ? 'Screen shared · Guide only'
        : frame?.source === 'upload'
          ? 'Screenshot loaded · Guide only'
          : 'No screen selected';

  const setupModal =
    setupOpen && typeof document !== 'undefined'
      ? createPortal(
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Connect Desktop Hands Bridge"
            className="fixed inset-0 z-50 bg-black/75 backdrop-blur-xs flex items-center justify-center p-4"
          >
            <div className="w-full max-w-2xl max-h-[90vh] overflow-y-auto rounded-2xl bg-surface-container border border-outline-variant p-6 flex flex-col gap-5 shadow-2xl">
              <div className="flex items-start justify-between gap-3 border-b border-outline-variant pb-4">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-10 h-10 rounded-xl bg-primary/15 border border-primary/30 flex items-center justify-center text-primary shrink-0">
                    <span className="material-symbols-outlined text-[22px]" aria-hidden="true">
                      pan_tool_alt
                    </span>
                  </div>
                  <div className="min-w-0">
                    <h2 className="font-headline text-[18px] leading-[24px] font-semibold text-on-surface">
                      Connect Desktop Hands
                    </h2>
                    <p className="font-body text-[12px] text-on-surface-variant">
                      Browsers cannot move your mouse directly. Run this tiny local helper so {assistantName} can click and type on your computer.
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setSetupOpen(false)}
                  aria-label="Close bridge setup"
                  className="w-9 h-9 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant hover:text-on-surface flex items-center justify-center cursor-pointer shrink-0"
                >
                  <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                    close
                  </span>
                </button>
              </div>

              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-title text-[14px] font-semibold text-on-surface">
                    1. Download and launch on your computer
                  </span>
                  <div role="tablist" aria-label="Operating system" className="inline-flex items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant">
                    {(
                      [
                        { id: 'windows', label: 'Windows' },
                        { id: 'mac', label: 'Mac / Linux' },
                        { id: 'terminal', label: 'Terminal' },
                      ] as Array<{ id: SetupOsTab; label: string }>
                    ).map((tab) => (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={setupTab === tab.id}
                        onClick={() => setSetupTab(tab.id)}
                        className={`px-3 py-1 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                          setupTab === tab.id
                            ? 'bg-surface-container-high text-primary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        {tab.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex flex-wrap gap-2">
                  <a
                    href="/api/hands/download/jarvis_hands_bridge.py"
                    download="jarvis_hands_bridge.py"
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors whitespace-nowrap shrink-0"
                  >
                    <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                      download
                    </span>
                    <span>Download Bridge Script</span>
                  </a>
                  {setupTab !== 'mac' && (
                    <a
                      href="/api/hands/download/start-hands.bat"
                      download="start-hands.bat"
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary transition-colors whitespace-nowrap shrink-0"
                    >
                      <span className="material-symbols-outlined text-[16px] text-secondary" aria-hidden="true">
                        download
                      </span>
                      <span>Windows Launcher (.bat)</span>
                    </a>
                  )}
                  {setupTab !== 'windows' && (
                    <a
                      href="/api/hands/download/start-hands.command"
                      download="start-hands.command"
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary transition-colors whitespace-nowrap shrink-0"
                    >
                      <span className="material-symbols-outlined text-[16px] text-secondary" aria-hidden="true">
                        download
                      </span>
                      <span>Mac / Linux Launcher</span>
                    </a>
                  )}
                </div>

                {setupTab === 'windows' && (
                  <p className="font-body text-[12px] leading-relaxed text-on-surface-variant">
                    Put both downloaded files in the same folder (requires Python 3 from python.org) and double-click{' '}
                    <code className="font-mono text-on-surface">start-hands.bat</code>. It creates an isolated environment, installs{' '}
                    <code className="font-mono text-on-surface">pyautogui</code>, <code className="font-mono text-on-surface">pillow</code>, and{' '}
                    <code className="font-mono text-on-surface">mss</code>, then prints your one-time pairing token. (Already included in the project root if you run locally.)
                  </p>
                )}

                {setupTab === 'mac' && (
                  <p className="font-body text-[12px] leading-relaxed text-on-surface-variant">
                    Put both downloaded files in the same folder, run{' '}
                    <code className="font-mono text-on-surface">chmod +x start-hands.command &amp;&amp; ./start-hands.command</code>{' '}
                    once in Terminal, and copy the pairing token it prints. On macOS, grant{' '}
                    <strong className="text-on-surface">Screen Recording</strong> and{' '}
                    <strong className="text-on-surface">Accessibility</strong> permissions to Terminal in System Settings → Privacy &amp; Security.
                  </p>
                )}

                {(setupTab === 'terminal' || needsCustomOriginFlag) && (
                  <div className="flex flex-col gap-2">
                    {[
                      { key: 'pip', label: 'Install once', cmd: 'pip install pyautogui pillow mss' },
                      { key: 'run', label: needsCustomOriginFlag ? 'Run (allows this page origin)' : 'Start bridge', cmd: terminalRunCmd },
                    ].map((row) => (
                      <div
                        key={row.key}
                        className="rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <div className="font-body text-[11px] text-on-surface-variant">{row.label}</div>
                          <code className="font-mono text-[12px] text-primary break-all select-all">
                            {row.cmd}
                          </code>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleCopy(row.key, row.cmd)}
                          className="px-2.5 py-1 rounded-md bg-surface-container-high border border-outline-variant font-mono text-[11px] text-on-surface hover:border-primary hover:text-primary cursor-pointer shrink-0 whitespace-nowrap"
                        >
                          {copiedKey === row.key ? 'Copied' : 'Copy'}
                        </button>
                      </div>
                    ))}
                  </div>
                )}

                {isHttpsOrigin && (
                  <p className="font-body text-[12px] text-tertiary">
                    Browser note: Chrome and Edge connect smoothly from HTTPS to{' '}
                    <code className="font-mono">http://localhost:47821</code> (allow the local-network prompt if shown). In Safari, open the app locally via{' '}
                    <code className="font-mono">http://localhost:3000</code>.
                  </p>
                )}
              </div>

              <form onSubmit={(e) => void handleConnectBridge(e)} className="border-t border-outline-variant pt-4 flex flex-col gap-3">
                <span className="font-title text-[14px] font-semibold text-on-surface">
                  2. Pair this session
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-[12px] font-semibold text-on-surface-variant">
                      Bridge URL
                    </span>
                    <input
                      type="text"
                      value={bridgeUrl}
                      onChange={(e) => setBridgeUrl(e.target.value)}
                      placeholder="http://localhost:47821"
                      className="h-10 rounded-lg bg-surface-container-lowest border border-outline-variant px-3 font-mono text-[12px] text-on-surface focus:outline-none focus:border-primary"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="font-label text-[12px] font-semibold text-on-surface-variant">
                      Pairing Token
                    </span>
                    <div className="relative flex items-center">
                      <input
                        type={showToken ? 'text' : 'password'}
                        value={bridgeToken}
                        onChange={(e) => setBridgeToken(e.target.value)}
                        placeholder="Paste token from terminal"
                        autoComplete="off"
                        className="h-10 w-full rounded-lg bg-surface-container-lowest border border-outline-variant pl-3 pr-10 font-mono text-[12px] text-on-surface focus:outline-none focus:border-primary"
                      />
                      <button
                        type="button"
                        onClick={() => setShowToken((prev) => !prev)}
                        aria-label={showToken ? 'Hide token' : 'Show token'}
                        className="absolute right-2 text-on-surface-variant hover:text-on-surface cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
                          {showToken ? 'visibility_off' : 'visibility'}
                        </span>
                      </button>
                    </div>
                  </label>
                </div>
                <p className="font-body text-[11px] text-on-surface-variant">
                  Your pairing token stays only in browser memory and clears when you refresh. The helper accepts connections from your own computer only, never runs shell commands, and stops instantly if you move your mouse to the top-left corner.
                </p>

                {bridgeError && (
                  <div
                    role="alert"
                    className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 font-body text-[12px] text-on-error-container"
                  >
                    {bridgeError}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  {bridgeConnected && (
                    <button
                      type="button"
                      onClick={handleDisconnectBridge}
                      className="px-4 py-2 rounded-lg bg-surface-container-high border border-outline-variant font-label text-[13px] font-semibold text-error hover:border-error cursor-pointer whitespace-nowrap shrink-0"
                    >
                      Disconnect
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setSetupOpen(false)}
                    className="px-4 py-2 rounded-lg bg-surface-container-high border border-outline-variant font-label text-[13px] font-semibold text-on-surface hover:border-primary cursor-pointer whitespace-nowrap shrink-0"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={bridgeConnecting}
                    className="px-5 py-2 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary-container disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    {bridgeConnecting ? 'Connecting...' : 'Connect'}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )
      : null;

  return (
    <section
      id="desktop-hands"
      aria-label="Desktop Hands"
      onPaste={handlePaste}
      className="xl:col-span-12 rounded-xl bg-surface-container-low border border-outline-variant flex flex-col"
    >
      {/* Header bar */}
      <div className="px-6 py-4 flex flex-wrap items-center justify-between gap-4 border-b border-outline-variant">
        <div className="flex items-center gap-3 min-w-0">
          <span className="material-symbols-outlined text-[22px] text-primary shrink-0" aria-hidden="true">
            pan_tool_alt
          </span>
          <div className="min-w-0">
            <h2 className="font-title text-[16px] leading-[22px] font-semibold text-on-surface">
              Desktop Hands
            </h2>
            <p className="font-body text-[12px] text-on-surface-variant flex items-center gap-1.5 flex-wrap">
              {(bridgeConnected && mode === 'hands') || isBusy ? (
                <span
                  className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${
                    isBusy ? 'bg-primary' : bridgeHalted ? 'bg-error' : 'bg-secondary'
                  }`}
                  aria-hidden="true"
                />
              ) : null}
              <span className="tabular-nums">{connectionSummary}</span>
              <span aria-hidden="true">·</span>
              <span>Active voice: {assistantName}</span>
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div
            role="tablist"
            aria-label="Desktop Hands mode"
            className="inline-flex items-center gap-1 p-1 rounded-lg bg-surface-container-lowest border border-outline-variant"
          >
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'hands'}
              onClick={() => {
                setMode('hands');
                setErrorMessage(null);
              }}
              className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                mode === 'hands'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              Control PC
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'guide'}
              onClick={() => {
                setMode('guide');
                setErrorMessage(null);
              }}
              className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                mode === 'guide'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              Screen Guide
            </button>
          </div>

          {mode === 'hands' ? (
            <button
              type="button"
              onClick={() => {
                setBridgeError(null);
                setSetupOpen(true);
              }}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg border font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                bridgeConnected
                  ? 'bg-surface-container text-secondary border-secondary/40 hover:border-secondary'
                  : 'bg-primary text-on-primary border-transparent hover:bg-primary-container'
              }`}
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                {bridgeConnected ? 'link' : 'desktop_windows'}
              </span>
              <span>{bridgeConnected ? 'Bridge Connected' : 'Connect Computer'}</span>
            </button>
          ) : activeDisplayStream ? (
            <button
              type="button"
              onClick={stopLocalDisplayShare}
              disabled={!localDisplayStream}
              title={!localDisplayStream ? 'Stop sharing from Document Guard' : 'Stop screen sharing'}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container border border-secondary/40 text-secondary font-label text-[12px] font-semibold hover:border-secondary disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                stop_screen_share
              </span>
              <span>Stop Sharing</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStartDisplayShare()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container transition-colors cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                present_to_all
              </span>
              <span>Share Screen</span>
            </button>
          )}

          {canStop && (
            <button
              type="button"
              onClick={() => handleStop('Stopped by user.')}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-error-container text-on-error-container border border-error/50 font-label text-[12px] font-semibold hover:opacity-90 cursor-pointer whitespace-nowrap shrink-0"
            >
              <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                stop_circle
              </span>
              <span>Stop</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setCollapsed((prev) => !prev)}
            aria-expanded={!collapsed}
            aria-label={collapsed ? 'Expand Desktop Hands' : 'Minimize Desktop Hands'}
            className="inline-flex items-center justify-center w-9 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface-variant hover:text-on-surface hover:border-primary cursor-pointer shrink-0"
          >
            <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
              {collapsed ? 'expand_more' : 'expand_less'}
            </span>
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="grid grid-cols-1 lg:grid-cols-12">
          {/* Left stage: live screenshot + precision crosshair */}
          <div className="lg:col-span-7 p-6 flex flex-col gap-3 border-b lg:border-b-0 lg:border-r border-outline-variant">
            <div className="relative min-h-[260px] lg:min-h-[340px] rounded-lg bg-surface-container-lowest border border-outline-variant flex items-center justify-center p-3 overflow-hidden">
              {frame ? (
                <div className="relative inline-flex max-w-full max-h-[380px]">
                  <img
                    src={frame.dataUrl}
                    alt="Current computer screen view"
                    referrerPolicy="no-referrer"
                    className="block max-w-full max-h-[380px] w-auto h-auto rounded-md select-none"
                  />
                  {showReticle && activeAction && typeof activeAction.x === 'number' && typeof activeAction.y === 'number' && (() => {
                    const fw = frame.width;
                    const fh = frame.height;
                    const unit = Math.max(fw, fh) / 1000;
                    const cx = (activeAction.x / 1000) * fw;
                    const cy = (activeAction.y / 1000) * fh;
                    const hasDrag =
                      activeAction.action === 'drag' &&
                      typeof activeAction.toX === 'number' &&
                      typeof activeAction.toY === 'number';
                    const tx = hasDrag ? ((activeAction.toX ?? 0) / 1000) * fw : cx;
                    const ty = hasDrag ? ((activeAction.toY ?? 0) / 1000) * fh : cy;
                    const strokeW = Math.max(1.5, unit * 2.4);
                    const ringR = Math.max(12, unit * 22);
                    const tick = Math.max(6, unit * 10);
                    return (
                      <svg
                        viewBox={`0 0 ${fw} ${fh}`}
                        className="pointer-events-none absolute inset-0 w-full h-full"
                        aria-hidden="true"
                      >
                        {hasDrag && (
                          <>
                            <line
                              x1={cx}
                              y1={cy}
                              x2={tx}
                              y2={ty}
                              stroke={reticleColor}
                              strokeWidth={strokeW}
                              strokeDasharray={`${unit * 8} ${unit * 6}`}
                            />
                            <circle cx={tx} cy={ty} r={ringR * 0.65} fill="none" stroke={reticleColor} strokeWidth={strokeW} />
                          </>
                        )}
                        <circle
                          cx={cx}
                          cy={cy}
                          r={ringR}
                          fill={reticleColor}
                          fillOpacity="0.16"
                          stroke={reticleColor}
                          strokeWidth={strokeW}
                        />
                        <circle cx={cx} cy={cy} r={Math.max(3, unit * 4.5)} fill={reticleColor} />
                        <line x1={cx - ringR - tick} y1={cy} x2={cx - ringR + tick * 0.3} y2={cy} stroke={reticleColor} strokeWidth={strokeW} />
                        <line x1={cx + ringR - tick * 0.3} y1={cy} x2={cx + ringR + tick} y2={cy} stroke={reticleColor} strokeWidth={strokeW} />
                        <line x1={cx} y1={cy - ringR - tick} x2={cx} y2={cy - ringR + tick * 0.3} stroke={reticleColor} strokeWidth={strokeW} />
                        <line x1={cx} y1={cy + ringR - tick * 0.3} x2={cx} y2={cy + ringR + tick} stroke={reticleColor} strokeWidth={strokeW} />
                      </svg>
                    );
                  })()}
                </div>
              ) : (
                <div className="max-w-sm text-center flex flex-col items-center gap-3 py-8">
                  <span className="material-symbols-outlined text-[34px] text-outline" aria-hidden="true">
                    {mode === 'hands' ? 'desktop_windows' : 'screenshot_monitor'}
                  </span>
                  <div className="flex flex-col gap-1">
                    <p className="font-title text-[14px] font-semibold text-on-surface">
                      {mode === 'hands'
                        ? `Give ${assistantName} live mouse & keyboard control`
                        : 'Watch & point step-by-step (zero install)'}
                    </p>
                    <p className="font-body text-[12px] leading-relaxed text-on-surface-variant text-pretty">
                      {mode === 'hands'
                        ? 'Download and run the tiny local helper script once, paste its pairing token, and watch each click or keystroke with full approval controls.'
                        : 'Share your screen or paste a screenshot (Ctrl+V). The assistant highlights where to click and tells you what to type one step at a time.'}
                    </p>
                  </div>
                  <div className="flex items-center gap-2 flex-wrap justify-center pt-1">
                    {mode === 'hands' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setSetupOpen(true)}
                          className="px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                        >
                          Connect Computer
                        </button>
                        <button
                          type="button"
                          onClick={() => setMode('guide')}
                          className="px-4 py-2 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary cursor-pointer whitespace-nowrap"
                        >
                          Try Screen Guide
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => void handleStartDisplayShare()}
                          className="px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                        >
                          Share Screen
                        </button>
                        <button
                          type="button"
                          onClick={() => fileInputRef.current?.click()}
                          className="px-4 py-2 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary cursor-pointer whitespace-nowrap"
                        >
                          Upload Screenshot
                        </button>
                      </>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 flex-wrap text-[12px] text-on-surface-variant">
              <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums">
                {frame ? (
                  <>
                    <span>{frame.screenWidth}×{frame.screenHeight}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {frame.source === 'bridge'
                        ? 'Live desktop'
                        : frame.source === 'display'
                          ? 'Shared screen'
                          : 'Uploaded image'}
                    </span>
                    {showReticle && activeAction && typeof activeAction.x === 'number' && typeof activeAction.y === 'number' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span className="text-primary">
                          Target {Math.round((activeAction.x / 1000) * frame.screenWidth)},{' '}
                          {Math.round((activeAction.y / 1000) * frame.screenHeight)}
                        </span>
                      </>
                    )}
                  </>
                ) : (
                  <span>Failsafe: move mouse to top-left corner or press Esc to stop</span>
                )}
              </div>

              <div className="flex items-center gap-2">
                {(bridgeConnected || activeDisplayStream) && (
                  <button
                    type="button"
                    disabled={snapping || isBusy}
                    onClick={() => void handleSnapPreview()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-surface-container border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary disabled:opacity-50 cursor-pointer whitespace-nowrap"
                  >
                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                      refresh
                    </span>
                    <span>{snapping ? 'Snapping...' : 'Snap Screen'}</span>
                  </button>
                )}
                {mode === 'guide' && (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-surface-container border border-outline-variant font-label text-[11px] font-semibold text-on-surface hover:border-primary cursor-pointer whitespace-nowrap"
                  >
                    <span className="material-symbols-outlined text-[14px]" aria-hidden="true">
                      upload
                    </span>
                    <span>Upload Screenshot</span>
                  </button>
                )}
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  onChange={handleFileInputChange}
                  className="hidden"
                />
              </div>
            </div>
          </div>

          {/* Right column: goal composer, safety settings, approval bar, action log */}
          <div className="lg:col-span-5 p-6 flex flex-col gap-4">
            <form onSubmit={handleSubmitGoal} className="flex flex-col gap-2.5">
              <label htmlFor="desktop-hands-goal" className="font-label text-[12px] font-semibold text-on-surface">
                What should {assistantName} do?
              </label>
              <div className="flex items-center gap-2">
                <input
                  id="desktop-hands-goal"
                  ref={goalInputRef}
                  type="text"
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  maxLength={600}
                  placeholder="e.g. Open Chrome and search for weather in Delhi"
                  className="flex-1 min-w-0 h-10 rounded-lg bg-surface-container-lowest border border-outline-variant px-3 font-body text-[13px] text-on-surface placeholder:text-outline focus:outline-none focus:border-primary"
                />
                <button
                  type="submit"
                  disabled={isBusy || !goal.trim()}
                  className="h-10 px-4 rounded-lg bg-primary text-on-primary font-label text-[13px] font-semibold hover:bg-primary-container disabled:opacity-50 transition-colors cursor-pointer whitespace-nowrap shrink-0"
                >
                  {isBusy ? 'Working...' : 'Start Task'}
                </button>
              </div>

              {!goal.trim() && steps.length === 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {SAMPLE_GOALS.map((sample) => (
                    <button
                      key={sample}
                      type="button"
                      onClick={() => setGoal(sample)}
                      className="text-left px-2.5 py-1 rounded-md bg-surface-container border border-outline-variant font-body text-[11px] text-on-surface-variant hover:text-on-surface hover:border-primary transition-colors cursor-pointer"
                    >
                      {sample}
                    </button>
                  ))}
                </div>
              )}
            </form>

            {mode === 'hands' && (
              <div className="flex items-center justify-between gap-2 flex-wrap border-t border-outline-variant pt-3">
                <div
                  role="group"
                  aria-label="Approval setting"
                  className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-surface-container-lowest border border-outline-variant"
                >
                  <button
                    type="button"
                    aria-pressed={runPolicy === 'approve'}
                    onClick={() => setRunPolicy('approve')}
                    className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                      runPolicy === 'approve'
                        ? 'bg-surface-container-high text-primary'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    Approve each step
                  </button>
                  <button
                    type="button"
                    aria-pressed={runPolicy === 'auto'}
                    onClick={() => setRunPolicy('auto')}
                    className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                      runPolicy === 'auto'
                        ? 'bg-surface-container-high text-secondary'
                        : 'text-on-surface-variant hover:text-on-surface'
                    }`}
                  >
                    Auto-run (safe)
                  </button>
                </div>

                <label className="inline-flex items-center gap-1.5 font-mono text-[11px] text-on-surface-variant">
                  <span>Max</span>
                  <select
                    aria-label="Maximum steps"
                    value={maxSteps}
                    onChange={(e) => setMaxSteps(Number(e.target.value))}
                    className="rounded-md bg-surface-container border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
                  >
                    <option value={6}>6 steps</option>
                    <option value={12}>12 steps</option>
                    <option value={25}>25 steps</option>
                  </select>
                </label>
              </div>
            )}

            {!aiConfigured && (
              <div className="rounded-lg bg-surface-container border border-outline-variant px-3 py-2.5 flex items-center justify-between gap-2">
                <span className="font-body text-[12px] text-on-surface-variant">
                  Add an AI key to inspect screenshots and plan steps.
                </span>
                <button
                  type="button"
                  onClick={onOpenAiSetup}
                  className="px-2.5 py-1 rounded-md bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap shrink-0"
                >
                  Open Setup
                </button>
              </div>
            )}

            {errorMessage && (
              <div
                role="alert"
                className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 font-body text-[12px] text-on-error-container flex items-center justify-between gap-2 flex-wrap"
              >
                <span>{errorMessage}</span>
                {displayBlocked && isInIframe && typeof window !== 'undefined' && (
                  <a
                    href={window.location.href}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="font-label text-[11px] font-semibold underline whitespace-nowrap"
                  >
                    Open in New Tab
                  </a>
                )}
              </div>
            )}

            {/* Pending action approval / guided step */}
            {pendingStep && (phase === 'awaiting' || phase === 'executing') && (
              <div
                className={`rounded-lg border p-3.5 flex flex-col gap-2.5 ${
                  pendingStep.action.requiresConfirmation
                    ? 'bg-error-container/35 border-error/50'
                    : 'bg-surface-container border-primary/40'
                }`}
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="font-mono text-[11px] text-primary tabular-nums">
                      Step {pendingStep.index} of {maxSteps} · {mode === 'guide' ? 'Your turn' : 'Next action'}
                    </div>
                    <div className="font-title text-[14px] font-semibold text-on-surface mt-0.5 break-words">
                      {formatActionLabel(pendingStep.action)}
                    </div>
                  </div>
                </div>

                {pendingStep.action.reason && (
                  <p className="font-body text-[12px] leading-relaxed text-on-surface-variant">
                    {pendingStep.action.reason}
                  </p>
                )}

                {pendingStep.action.action === 'type_text' && pendingStep.action.text && (
                  <div className="rounded-md bg-surface-container-lowest border border-outline-variant px-2.5 py-1.5 flex items-center justify-between gap-2">
                    <code className="font-mono text-[11px] text-on-surface break-all">
                      {pendingStep.action.text}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopy('pending-text', pendingStep.action.text || '')}
                      className="px-2 py-1 rounded bg-surface-container-high font-mono text-[11px] text-primary hover:bg-surface-bright cursor-pointer shrink-0 whitespace-nowrap"
                    >
                      {copiedKey === 'pending-text' ? 'Copied' : 'Copy Text'}
                    </button>
                  </div>
                )}

                {pendingStep.action.requiresConfirmation && (
                  <p className="font-body text-[12px] text-error">
                    Safety check: {pendingStep.action.safetyReason || 'Confirm this sensitive step before running.'}
                  </p>
                )}

                {phase === 'awaiting' && (
                  <div className="flex items-center gap-2 flex-wrap pt-0.5">
                    {mode === 'hands' ? (
                      <>
                        <button
                          type="button"
                          onClick={handleApprovePending}
                          className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                        >
                          Approve &amp; Run
                        </button>
                        <button
                          type="button"
                          onClick={handleSkipOrNext}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary cursor-pointer whitespace-nowrap"
                        >
                          Skip
                        </button>
                        <button
                          type="button"
                          onClick={() => handleStop('Cancelled before running step.')}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant font-label text-[12px] font-semibold hover:text-error cursor-pointer whitespace-nowrap"
                        >
                          Stop
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={handleSkipOrNext}
                          className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                        >
                          Next Step
                        </button>
                        <button
                          type="button"
                          onClick={() => handleStop('Guide stopped.')}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary cursor-pointer whitespace-nowrap"
                        >
                          Stop
                        </button>
                      </>
                    )}
                  </div>
                )}
              </div>
            )}

            {statusMessage && !errorMessage && !pendingStep && (
              <p className="font-body text-[12px] text-on-surface-variant">
                {statusMessage}
              </p>
            )}

            {/* Action timeline */}
            <div className="flex-1 flex flex-col gap-2 border-t border-outline-variant pt-3 min-h-[110px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-label text-[12px] font-semibold text-on-surface">
                  Action Log
                </span>
                <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums">
                  <span className="text-on-surface-variant">
                    {steps.length} / {maxSteps}
                  </span>
                  {steps.length > 0 && (
                    <button
                      type="button"
                      onClick={handleClearRun}
                      className="text-on-surface-variant hover:text-on-surface cursor-pointer"
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {steps.length === 0 ? (
                <p className="font-body text-[12px] text-on-surface-variant py-3">
                  No steps yet. Describe a task above or ask {assistantName} by voice—for example, &ldquo;Look at my screen and open Settings.&rdquo;
                </p>
              ) : (
                <ol className="flex flex-col divide-y divide-outline-variant/60 max-h-48 overflow-y-auto pr-1">
                  {steps.map((step) => {
                    const statusColor =
                      step.status === 'done'
                        ? 'text-secondary'
                        : step.status === 'error'
                          ? 'text-error'
                          : step.status === 'running' || step.status === 'pending' || step.status === 'guided'
                            ? 'text-primary'
                            : 'text-on-surface-variant';
                    return (
                      <li key={step.id} className="py-2 flex items-start justify-between gap-3">
                        <div className="min-w-0">
                          <div className="font-body text-[12px] font-medium text-on-surface truncate">
                            <span className="font-mono text-[11px] text-on-surface-variant tabular-nums mr-1.5">
                              {String(step.index).padStart(2, '0')}.
                            </span>
                            {formatActionLabel(step.action)}
                          </div>
                          {(step.resultNote || step.action.reason) && (
                            <p className="font-body text-[11px] text-on-surface-variant truncate mt-0.5">
                              {step.resultNote || step.action.reason}
                            </p>
                          )}
                        </div>
                        <span className={`font-mono text-[11px] shrink-0 capitalize ${statusColor}`}>
                          {step.status === 'guided' ? 'Shown' : step.status}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          </div>
        </div>
      )}

      {setupModal}
    </section>
  );
}
