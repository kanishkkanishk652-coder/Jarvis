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
  captureVideoFrame,
  clearSavedBridgeConfig,
  compressImageFile,
  computeFrameFingerprint,
  DEFAULT_ALLOWED_ORIGINS,
  DEFAULT_BRIDGE_URL,
  executeBrowserBatch,
  formatActionLabel,
  formatModeLabel,
  formatPlatformLabel,
  getBrowserCdpStatus,
  getPerceptionStatus,
  hasCoordinates,
  hybridStepToAction,
  isExecutableLocalVisionStep,
  normalizePairingToken,
  readSavedBridgeConfig,
  recordSkillRun,
  requestHybridPlan,
  REQUIRED_BRIDGE_VERSION,
  sanitizePlannedActions,
  saveCompiledSkill,
  SkillConflictError,
  SkillParameterError,
  suggestSkillParams,
  validateBridgeUrl,
  writeSavedBridgeConfig,
  type BridgeActionResult,
  type SuggestedSkillParameter,
} from '../lib/desktopHands';
import {
  DesktopExecutionProviderManager,
  type BridgeStatus,
} from '../lib/desktopExecutionProvider';
import {
  computeDesktopAdvertisedCapabilities,
  executeDesktopCloudTask,
} from '../lib/desktopCloudTasks';
import { auth, getWebAuthHeaders } from '../lib/firebase';
import {
  CloudTaskReceiver,
  ControlPlaneApiError,
  createNativeControlPlaneTransport,
  registerControlPlaneDevice,
  rotateControlPlaneDeviceCredential,
  type CloudTaskTransport,
} from '../lib/controlPlaneClient';
import { createTauriNativeAdapter } from '../lib/tauriNativeAdapter';
import type { CloudTaskRecord } from '../types/controlPlane';
import { loadWorkflowCheckpoints } from '../lib/workflowCheckpoints';
import type {
  AmbiguousSkillCandidate,
  BridgeWsEvent,
  BrowserCdpStatus,
  DesktopControlSignal,
  DesktopHandsAction,
  DesktopHandsFrame,
  DesktopHandsMode,
  DesktopHandsRunPolicy,
  DesktopHandsSpeed,
  DesktopHandsStep,
  DesktopTaskLifecycleEvent,
  ExecutionModePhase,
  ExecutionTelemetry,
  HybridBridgeCapabilities,
  HybridPlanStep,
  IncomingWorkflowRun,
  SavedWorkflow,
  VoiceGestureConfig,
  WorkflowStep,
} from '../types/jarvis';
import {
  DesktopHandsRecordView,
  DesktopHandsWorkflowsView,
  type CheckpointMap,
} from './DesktopHandsWorkflowViews';
import { DesktopHandsSkillsLibrary } from './DesktopHandsSkillsLibrary';
import { BrowserCdpSection } from './BrowserCdpSection';
import { PerceptionStatusStrip } from './PerceptionStatusStrip';
import { CloudDevicesBar } from './CloudDevicesBar';

interface IncomingDesktopTask {
  goal: string;
  nonce: number;
}

interface WorkflowSavePayload {
  name: string;
  description: string;
  steps: WorkflowStep[];
  checkpointCount: number;
}

interface DesktopHandsPanelProps {
  assistantName: string;
  voiceConfig: VoiceGestureConfig;
  aiConfigured: boolean;
  liveVoiceActive: boolean;
  sharedScreenStream: MediaStream | null;
  incomingTask: IncomingDesktopTask | null;
  workflows: SavedWorkflow[];
  incomingWorkflow: IncomingWorkflowRun | null;
  openSetupNonce: number;
  expandNonce: number;
  onSpeakLine: (text: string) => void;
  onOpenAiSetup: () => void;
  onNotify: (title: string, detail: string, tone?: 'primary' | 'secondary' | 'tertiary') => void;
  onSaveWorkflow: (payload: WorkflowSavePayload) => Promise<string | null>;
  onUpdateWorkflow: (id: string, payload: WorkflowSavePayload) => Promise<string | null>;
  onDeleteWorkflow: (id: string) => Promise<void>;
  onIncrementWorkflowRun: (id: string) => Promise<void>;
  onTaskCompleted?: (summary: {
    goal: string;
    outcome: string;
    stepsSummary: string[];
  }) => void;
  controlSignal?: DesktopControlSignal | null;
  onBridgeConnectionChange?: (connected: boolean) => void;
  onTaskLifecycleEvent?: (event: DesktopTaskLifecycleEvent) => void;
  hideEmbeddedDevicesBar?: boolean;
}

type SetupOsTab = 'windows' | 'mac' | 'terminal';

const SAMPLE_GOALS = [
  'Find the Settings button on this screen',
  'Open a new browser tab and search weather',
  'Scroll down and click the primary button',
];

const RUN_POLICY_STORAGE_KEY = 'jarvis_hands_run_policy_v1';
const SPEED_MODE_STORAGE_KEY = 'jarvis_hands_speed_v1';

function readStoredPolicy(): DesktopHandsRunPolicy {
  try {
    const val = window.localStorage.getItem(RUN_POLICY_STORAGE_KEY);
    if (val === 'approve' || val === 'auto') return val;
  } catch {
    // ignore storage errors
  }
  return 'auto';
}

function readStoredSpeed(): DesktopHandsSpeed {
  try {
    const val = window.localStorage.getItem(SPEED_MODE_STORAGE_KEY);
    if (val === 'turbo' || val === 'fast' || val === 'precise') return val;
  } catch {
    // ignore storage errors
  }
  return 'turbo';
}

function getCaptureOptions(speed: DesktopHandsSpeed, active?: boolean) {
  if (speed === 'turbo') {
    return active !== undefined
      ? { maxWidth: 1024, quality: 58, active }
      : { maxWidth: 1024, quality: 58 };
  }
  if (speed === 'fast') {
    return active !== undefined
      ? { maxWidth: 1280, quality: 65, active }
      : { maxWidth: 1280, quality: 65 };
  }
  return active !== undefined
    ? { maxWidth: 1920, quality: 78, active }
    : { maxWidth: 1920, quality: 78 };
}

function getSettleDelayMs(
  lastAction: DesktopHandsAction,
  speed: DesktopHandsSpeed
): number {
  if (speed === 'turbo') {
    switch (lastAction.action) {
      case 'wait':
        return 30;
      case 'scroll':
      case 'move':
        return 55;
      case 'type_text':
        return lastAction.pressEnter ? 220 : 45;
      case 'press_key': {
        const k = (lastAction.key || '').toLowerCase();
        if (k === 'enter' || k === 'return' || k === 'win' || k === 'command' || k === 'cmd') {
          return 190;
        }
        return 45;
      }
      case 'click':
      case 'right_click':
        return 75;
      case 'double_click':
      case 'hotkey':
      case 'drag':
        return 160;
      case 'done':
        return 0;
    }
  }
  const fast = speed === 'fast';
  switch (lastAction.action) {
    case 'wait':
      return fast ? 40 : 50;
    case 'scroll':
    case 'move':
      return fast ? 90 : 240;
    case 'type_text':
      return lastAction.pressEnter ? (fast ? 360 : 800) : (fast ? 70 : 180);
    case 'press_key': {
      const k = (lastAction.key || '').toLowerCase();
      if (k === 'enter' || k === 'return' || k === 'win' || k === 'command' || k === 'cmd') {
        return fast ? 300 : 680;
      }
      return fast ? 75 : 190;
    }
    case 'click':
    case 'right_click':
      return fast ? 130 : 340;
    case 'double_click':
    case 'hotkey':
    case 'drag':
      return fast ? 260 : 620;
    case 'done':
      return 0;
  }
}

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
  workflows,
  incomingWorkflow,
  openSetupNonce,
  expandNonce,
  onSpeakLine,
  onOpenAiSetup,
  onNotify,
  onSaveWorkflow,
  onUpdateWorkflow,
  onDeleteWorkflow,
  onIncrementWorkflowRun,
  onTaskCompleted,
  controlSignal,
  onBridgeConnectionChange,
  onTaskLifecycleEvent,
  hideEmbeddedDevicesBar = false,
}: DesktopHandsPanelProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [mode, setMode] = useState<DesktopHandsMode>('hands');
  const [runPolicy, setRunPolicy] = useState<DesktopHandsRunPolicy>(readStoredPolicy);
  const [speedMode, setSpeedMode] = useState<DesktopHandsSpeed>(readStoredSpeed);
  const [maxSteps, setMaxSteps] = useState<number>(6);
  const [goal, setGoal] = useState('');

  // Local bridge connection (URL can be remembered; pairing token stays strictly in memory)
  const [bridgeUrl, setBridgeUrl] = useState(() => readSavedBridgeConfig()?.url ?? DEFAULT_BRIDGE_URL);
  const [bridgeToken, setBridgeToken] = useState('');
  const [rememberDevice, setRememberDevice] = useState(() => Boolean(readSavedBridgeConfig()?.url));
  const [showToken, setShowToken] = useState(false);
  const [bridgeConnected, setBridgeConnected] = useState(false);
  const [bridgeConnecting, setBridgeConnecting] = useState(false);
  const [autoConnecting, setAutoConnecting] = useState(false);
  const [bridgePersistent, setBridgePersistent] = useState(false);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [bridgePlatform, setBridgePlatform] = useState<string | undefined>(undefined);
  const [bridgeSize, setBridgeSize] = useState<{ w: number; h: number } | null>(null);
  const [bridgeHalted, setBridgeHalted] = useState(false);
  const [bridgeSupportsBatch, setBridgeSupportsBatch] = useState(false);
  const [bridgeSupportsRecording, setBridgeSupportsRecording] = useState(false);
  const [bridgeVersion, setBridgeVersion] = useState<string | undefined>(undefined);
  const [bridgeGlobalEsc, setBridgeGlobalEsc] = useState(false);
  const [bridgeError, setBridgeError] = useState<string | null>(null);

  // Teach Once recording & workflow replay state
  const [editingWorkflow, setEditingWorkflow] = useState<SavedWorkflow | null>(null);
  const [isRecordingWorkflow, setIsRecordingWorkflow] = useState(false);
  const [verifyWithVision, setVerifyWithVision] = useState(true);
  const [activeWorkflow, setActiveWorkflow] = useState<SavedWorkflow | null>(null);
  const [workflowStepIdx, setWorkflowStepIdx] = useState(0);
  const [sensitiveInputDraft, setSensitiveInputDraft] = useState('');
  const [workflowPauseReason, setWorkflowPauseReason] = useState<
    'approve' | 'sensitive' | 'verify_error' | 'abort' | null
  >(null);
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
  const speedModeRef = useRef(speedMode);
  speedModeRef.current = speedMode;
  const maxStepsRef = useRef(maxSteps);
  maxStepsRef.current = maxSteps;
  const bridgeUrlRef = useRef(bridgeUrl);
  bridgeUrlRef.current = bridgeUrl;
  const bridgeTokenRef = useRef(bridgeToken);
  bridgeTokenRef.current = bridgeToken;
  const bridgeConnectedRef = useRef(bridgeConnected);
  bridgeConnectedRef.current = bridgeConnected;
  const bridgeHaltedRef = useRef(bridgeHalted);
  bridgeHaltedRef.current = bridgeHalted;
  const [bridgeSupportsHybrid, setBridgeSupportsHybrid] = useState(false);
  const [bridgeModes, setBridgeModes] = useState<HybridBridgeCapabilities | null>(null);
  const [wsConnected, setWsConnected] = useState(false);
  const [saveSkillCandidate, setSaveSkillCandidate] = useState<{
    goal: string;
    name: string;
    description: string;
    triggersText: string;
    aliasesText: string;
    variablesText: string;
    strategy: 'direct' | 'ui' | 'hybrid' | 'vision';
    steps: HybridPlanStep[];
    configOpen: boolean;
    saved: boolean;
    saving: boolean;
    suggesting?: boolean;
    suggestedParams?: SuggestedSkillParameter[];
    overwritePrompt?: string | null;
  } | null>(null);
  const [ambiguousSkills, setAmbiguousSkills] = useState<AmbiguousSkillCandidate[]>([]);
  const [activeSkillName, setActiveSkillName] = useState<string | null>(null);
  const [skillParamPrompt, setSkillParamPrompt] = useState<{
    goal: string;
    skillId?: string;
    skillName: string;
    code: string;
    error: string;
    missingParameters: string[];
    invalidParameters: Array<{ name: string; reason: string }>;
    values: Record<string, string>;
  } | null>(null);
  const [skillsRefreshKey, setSkillsRefreshKey] = useState(0);
  const [browserCdpStatus, setBrowserCdpStatus] = useState<BrowserCdpStatus | null>(null);
  const browserCdpStatusRef = useRef<BrowserCdpStatus | null>(null);
  browserCdpStatusRef.current = browserCdpStatus;
  const [browserTaskState, setBrowserTaskState] = useState<{
    taskId?: string | null;
    label?: string | null;
    progressPct?: number;
  } | null>(null);
  const [lastPlanBadge, setLastPlanBadge] = useState<string | null>(null);
  const [engineMode, setEngineMode] = useState<ExecutionModePhase>('idle');
  const [activeWindowTitle, setActiveWindowTitle] = useState<string>('');
  const [runTelemetry, setRunTelemetry] = useState<ExecutionTelemetry | null>(null);
  const bridgeSupportsBatchRef = useRef(bridgeSupportsBatch);
  bridgeSupportsBatchRef.current = bridgeSupportsBatch;
  const bridgeSupportsHybridRef = useRef(bridgeSupportsHybrid);
  bridgeSupportsHybridRef.current = bridgeSupportsHybrid;
  const bridgeModesRef = useRef<HybridBridgeCapabilities | null>(bridgeModes);
  bridgeModesRef.current = bridgeModes;
  const providerManagerRef = useRef<DesktopExecutionProviderManager | null>(null);
  if (!providerManagerRef.current) {
    providerManagerRef.current = new DesktopExecutionProviderManager();
  }
  const cloudReceiverRef = useRef<CloudTaskReceiver | null>(null);
  const cloudDeviceCredRef = useRef<string | null>(null);
  const cloudDeviceIdRef = useRef<string>('win-desktop-bridge');
  const lastBridgeStatusRef = useRef<BridgeStatus | null>(null);
  const nativeAvailableRef = useRef<boolean>(false);
  const perceptionAvailableRef = useRef<boolean>(false);
  const pendingCloudApprovalRef = useRef<((approved: boolean) => void) | null>(null);
  const [pendingCloudApproval, setPendingCloudApproval] = useState<CloudTaskRecord | null>(null);
  const hybridQueueRef = useRef<{
    runId: number;
    wsRunId: string;
    goal: string;
    remaining: HybridPlanStep[];
  } | null>(null);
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
  const lastControlNonceRef = useRef<number>(0);
  const lastFrameHashRef = useRef<string>('');
  const activeTaskIdRef = useRef<string | undefined>(undefined);
  const pauseRequestedRef = useRef<boolean>(false);
  const onTaskLifecycleEventRef = useRef(onTaskLifecycleEvent);
  onTaskLifecycleEventRef.current = onTaskLifecycleEvent;
  const onBridgeConnectionChangeRef = useRef(onBridgeConnectionChange);
  onBridgeConnectionChangeRef.current = onBridgeConnectionChange;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const setPhaseSynced = useCallback(
    (next: 'idle' | 'capturing' | 'planning' | 'awaiting' | 'executing' | 'done') => {
      const prev = phaseRef.current;
      phaseRef.current = next;
      setPhase(next);
      const emit = onTaskLifecycleEventRef.current;
      if (!emit || prev === next) return;
      const taskName = activeGoalRef.current || activeWorkflowRef.current?.name || 'Desktop Hands task';
      const activeRunId = hybridQueueRef.current?.wsRunId;
      if (next === 'capturing' && (prev === 'idle' || prev === 'done')) {
        pauseRequestedRef.current = false;
        emit({
          type: 'started',
          name: taskName,
          stage: 'Capturing screen',
          progressPct: 12,
          externalRefId: activeRunId,
        });
      } else if (next === 'planning') {
        emit({
          type: 'progress',
          taskId: activeTaskIdRef.current,
          name: taskName,
          stage: 'Planning next action',
          progressPct: 35,
          externalRefId: activeRunId,
        });
      } else if (next === 'awaiting') {
        emit({
          type: 'waiting_for_approval',
          taskId: activeTaskIdRef.current,
          name: taskName,
          stage: 'Waiting for user approval',
          progressPct: 55,
          externalRefId: activeRunId,
          approvalPrompt: 'Review and approve the next desktop action.',
        });
      } else if (next === 'executing') {
        emit({
          type: 'progress',
          taskId: activeTaskIdRef.current,
          name: taskName,
          stage: 'Executing on desktop',
          progressPct: 75,
          externalRefId: activeRunId,
        });
      } else if (next === 'done') {
        emit({
          type: 'completed',
          taskId: activeTaskIdRef.current,
          name: taskName,
          stage: 'Completed',
          progressPct: 100,
          externalRefId: activeRunId,
          message: 'Desktop Hands task finished.',
        });
        activeTaskIdRef.current = undefined;
      }
    },
    []
  );
  const autoConnectingRef = useRef(autoConnecting);
  autoConnectingRef.current = autoConnecting;
  const autoConnectCancelRef = useRef<(() => void) | null>(null);
  const queuedVoiceGoalRef = useRef<string | null>(null);
  const activeGoalRef = useRef<string>('');
  const activeRunStartedRef = useRef<{ key: string; ts: number }>({ key: '', ts: 0 });
  const mountedRef = useRef(true);
  const aiConfiguredRef = useRef(aiConfigured);
  aiConfiguredRef.current = aiConfigured;
  const startTaskRef = useRef<
    (taskGoal: string, opts?: { forceApproval?: boolean }) => Promise<void>
  >(async () => {});
  const workflowsRef = useRef(workflows);
  workflowsRef.current = workflows;
  const isRecordingWorkflowRef = useRef(isRecordingWorkflow);
  isRecordingWorkflowRef.current = isRecordingWorkflow;
  const verifyWithVisionRef = useRef(verifyWithVision);
  verifyWithVisionRef.current = verifyWithVision;
  const activeWorkflowRef = useRef<SavedWorkflow | null>(activeWorkflow);
  activeWorkflowRef.current = activeWorkflow;
  const workflowStepIdxRef = useRef(workflowStepIdx);
  workflowStepIdxRef.current = workflowStepIdx;
  const workflowCheckpointsRef = useRef<CheckpointMap>({});
  const queuedWorkflowRef = useRef<SavedWorkflow | null>(null);
  const lastIncomingWorkflowNonceRef = useRef<number>(0);
  const startWorkflowReplayRef = useRef<(workflow: SavedWorkflow) => Promise<void>>(async () => {});
  const runWorkflowStepRef = useRef<
    (
      runId: number,
      workflow: SavedWorkflow,
      idx: number,
      opts?: { skipVision?: boolean; skipDelay?: boolean; overrideAction?: DesktopHandsAction; retryCount?: number }
    ) => Promise<void>
  >(async () => {});
  const onTaskCompletedRef = useRef(onTaskCompleted);
  onTaskCompletedRef.current = onTaskCompleted;
  const onIncrementWorkflowRunRef = useRef(onIncrementWorkflowRun);
  onIncrementWorkflowRunRef.current = onIncrementWorkflowRun;

  const isInIframe = typeof window !== 'undefined' && window.self !== window.top;
  const currentOrigin = typeof window !== 'undefined' ? window.location.origin : '';
  const isHttpsOrigin = typeof window !== 'undefined' && window.location.protocol === 'https:';
  const needsCustomOriginFlag =
    Boolean(currentOrigin) &&
    !DEFAULT_ALLOWED_ORIGINS.includes(currentOrigin.toLowerCase());

  const updateRunPolicy = useCallback((next: DesktopHandsRunPolicy) => {
    runPolicyRef.current = next;
    setRunPolicy(next);
    try {
      window.localStorage.setItem(RUN_POLICY_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

  const updateSpeedMode = useCallback((next: DesktopHandsSpeed) => {
    speedModeRef.current = next;
    setSpeedMode(next);
    try {
      window.localStorage.setItem(SPEED_MODE_STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }, []);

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

  useEffect(() => {
    onBridgeConnectionChangeRef.current?.(bridgeConnected);
  }, [bridgeConnected]);

  const handleStop = useCallback(
    (reason = 'Stopped by user.', explicitTaskId?: string) => {
      const targetTaskId = explicitTaskId || activeTaskIdRef.current;
      const taskName = activeGoalRef.current || activeWorkflowRef.current?.name || 'Desktop Hands task';
      runIdRef.current += 1;
      pauseRequestedRef.current = false;
      queuedVoiceGoalRef.current = null;
      queuedWorkflowRef.current = null;
      activeGoalRef.current = '';
      activeWorkflowRef.current = null;
      const activeWsRunId = hybridQueueRef.current?.wsRunId;
      hybridQueueRef.current = null;
      setActiveWorkflow(null);
      setWorkflowPauseReason(null);
      setSensitiveInputDraft('');
      clearTimersAndAbort();
      setPhaseSynced('idle');
      setEngineMode('stopped');
      setPendingStepId(null);
      setStatusMessage(reason);
      const emit = onTaskLifecycleEventRef.current;
      const manager = providerManagerRef.current;
      if (manager && bridgeConnectedRef.current && bridgeTokenRef.current) {
        void manager.cancel(targetTaskId || 'desktop-task', reason, activeWsRunId).then((res) => {
          if (res.ok) {
            bridgeHaltedRef.current = true;
            setBridgeHalted(true);
            emit?.({
              type: 'cancelled',
              taskId: targetTaskId,
              name: taskName,
              stage: 'Cancelled',
              externalRefId: activeWsRunId,
              message: reason,
            });
            activeTaskIdRef.current = undefined;
          } else {
            emit?.({
              type: 'cancel_failed',
              taskId: targetTaskId,
              name: taskName,
              stage: 'Cancel could not be confirmed by bridge',
              externalRefId: activeWsRunId,
              message: res.error || 'Local Desktop Hands bridge did not confirm cancellation.',
            });
          }
        });
      } else {
        emit?.({
          type: 'cancelled',
          taskId: targetTaskId,
          name: taskName,
          stage: 'Cancelled locally (bridge not connected)',
          externalRefId: activeWsRunId,
          message: reason,
        });
        activeTaskIdRef.current = undefined;
      }
    },
    [clearTimersAndAbort, setPhaseSynced]
  );

  // React to remote Stop / Pause / Resume signals from chat, voice, or UnifiedTaskStatusBar
  useEffect(() => {
    if (!controlSignal || controlSignal.nonce === lastControlNonceRef.current) return;
    lastControlNonceRef.current = controlSignal.nonce;
    if (controlSignal.type === 'stop') {
      handleStop(controlSignal.reason || 'Stopped by control command.', controlSignal.taskId);
    } else if (controlSignal.type === 'pause') {
      pauseRequestedRef.current = true;
      void providerManagerRef.current?.pause(
        controlSignal.taskId || activeTaskIdRef.current || 'desktop-task',
        controlSignal.reason
      );
      setStatusMessage(
        controlSignal.reason ||
          'Pause requested — Desktop Hands will hold at the next safe checkpoint.'
      );
      onTaskLifecycleEventRef.current?.({
        type: 'paused',
        taskId: controlSignal.taskId || activeTaskIdRef.current,
        name: activeGoalRef.current || activeWorkflowRef.current?.name || 'Desktop Hands task',
        stage: 'Paused at safe checkpoint',
        message: 'Pause requested locally.',
      });
    } else if (controlSignal.type === 'resume') {
      pauseRequestedRef.current = false;
      if (bridgeConnectedRef.current && bridgeHaltedRef.current) {
        void providerManagerRef.current?.resume(
          controlSignal.taskId || activeTaskIdRef.current || 'desktop-task'
        );
      }
      setStatusMessage('Resumed Desktop Hands.');
      onTaskLifecycleEventRef.current?.({
        type: 'resumed',
        taskId: controlSignal.taskId || activeTaskIdRef.current,
        name: activeGoalRef.current || activeWorkflowRef.current?.name || 'Desktop Hands task',
        stage: 'Resumed',
        message: 'Resumed.',
      });
    }
  }, [controlSignal, handleStop]);

  // Subscribe to execution provider status updates & cleanup on unmount
  useEffect(() => {
    mountedRef.current = true;
    const manager = providerManagerRef.current;
    const unsubStatus = manager?.onStatusChange((status) => {
      if (!mountedRef.current) return;
      setWsConnected(status.wsConnected);
      if (typeof status.halted === 'boolean') {
        bridgeHaltedRef.current = status.halted;
        setBridgeHalted(status.halted);
      }
    });
    return () => {
      mountedRef.current = false;
      unsubStatus?.();
      autoConnectCancelRef.current?.();
      cloudReceiverRef.current?.stop();
      cloudReceiverRef.current = null;
      if (pendingCloudApprovalRef.current) {
        pendingCloudApprovalRef.current(false);
        pendingCloudApprovalRef.current = null;
      }
      runIdRef.current += 1;
      hybridQueueRef.current = null;
      clearTimersAndAbort();
      if (manager && bridgeConnectedRef.current && bridgeTokenRef.current) {
        void manager.cancel(activeTaskIdRef.current || 'desktop-task', 'Panel unmounted.');
      }
      manager?.dispose();
    };
  }, [clearTimersAndAbort]);

  // Keep advertised control-plane capabilities aligned with live Browser CDP connection state.
  useEffect(() => {
    const receiver = cloudReceiverRef.current;
    const bridgeStatus = lastBridgeStatusRef.current;
    if (!receiver || !bridgeStatus || !bridgeConnectedRef.current) return;
    const caps = computeDesktopAdvertisedCapabilities({
      bridgeStatus,
      nativeAvailable: nativeAvailableRef.current,
      browserCdpConnected: Boolean(browserCdpStatus?.connected),
      browserCdpAuthorized: Boolean(browserCdpStatus?.authorized),
      perceptionAvailable: perceptionAvailableRef.current,
    });
    receiver.setCapabilities(caps);
  }, [browserCdpStatus]);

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

  const connectToBridge = useCallback(
    async (
      rawUrl: string,
      rawToken: string,
      opts: { silent?: boolean; persist?: boolean } = {}
    ): Promise<'connected' | 'unauthorized' | 'unreachable'> => {
      const validUrl = validateBridgeUrl(rawUrl);
      const cleanToken = normalizePairingToken(rawToken);
      if (!validUrl) {
        if (!opts.silent) {
          setBridgeError('Use http://localhost:47821 or http://127.0.0.1:47821.');
        }
        return 'unreachable';
      }
      if (!cleanToken) {
        if (!opts.silent) {
          setBridgeError('Paste the pairing token copied by the installer or shown in the terminal.');
        }
        return 'unauthorized';
      }
      const manager = providerManagerRef.current;
      if (!manager) return 'unreachable';
      try {
        const status = await manager.connect({
          url: validUrl,
          token: cleanToken,
          silent: opts.silent,
          persist: opts.persist,
        });
        if (!mountedRef.current) return 'unreachable';
        if (status.state === 'unauthorized') {
          setWsConnected(false);
          setBridgeConnected(false);
          bridgeConnectedRef.current = false;
          if (!opts.silent) {
            setBridgeError(
              status.lastError ||
                'Bridge reached, but the pairing token did not match. Copy the latest token and try again.'
            );
          }
          return 'unauthorized';
        }
        if (!status.connected || !status.authorized) {
          setBridgeConnected(false);
          bridgeConnectedRef.current = false;
          setWsConnected(false);
          if (!opts.silent) {
            setBridgeError(status.lastError || 'Could not reach the local Desktop Hands bridge.');
          }
          return 'unreachable';
        }
        setBridgeUrl(validUrl);
        bridgeUrlRef.current = validUrl;
        setBridgeToken(cleanToken);
        bridgeTokenRef.current = cleanToken;
        setBridgeConnected(true);
        bridgeConnectedRef.current = true;
        setBridgePlatform(status.platform);
        bridgePlatformRef.current = status.platform;
        setBridgeHalted(Boolean(status.halted));
        bridgeHaltedRef.current = Boolean(status.halted);
        setBridgeSupportsBatch(status.capabilities.batch);
        bridgeSupportsBatchRef.current = status.capabilities.batch;
        const supportsHybrid = status.capabilities.hybrid;
        setBridgeSupportsHybrid(supportsHybrid);
        bridgeSupportsHybridRef.current = supportsHybrid;
        setBridgeModes(status.capabilities.modes);
        bridgeModesRef.current = status.capabilities.modes;
        lastBridgeStatusRef.current = status;
        setBridgeSupportsRecording(status.capabilities.recording);
        setBridgeVersion(status.version);
        setBridgeGlobalEsc(status.capabilities.globalEsc);
        setBridgePersistent(Boolean(status.persistentToken));
        setWsConnected(status.wsConnected);
        setBridgeSize(
          status.screenWidth && status.screenHeight
            ? { w: status.screenWidth, h: status.screenHeight }
            : null
        );
        if (
          modeRef.current === 'guide' ||
          queuedVoiceGoalRef.current ||
          queuedWorkflowRef.current
        ) {
          setMode('hands');
          modeRef.current = 'hands';
        }
        if (!opts.silent) {
          setSetupOpen(false);
        }
        setBridgeError(null);
        setErrorMessage(null);
        setStatusMessage(
          `Connected to ${formatPlatformLabel(status.platform)} (${status.screenWidth ?? '?'}×${status.screenHeight ?? '?'}).`
        );
        if (!queuedVoiceGoalRef.current && !queuedWorkflowRef.current) {
          try {
            const capOpts = getCaptureOptions(speedModeRef.current);
            const previewRes = await manager.execute({
              type: 'capture_screen',
              options: capOpts,
            });
            if (previewRes.ok && previewRes.frame && mountedRef.current) {
              setFrame(previewRes.frame);
            } else if (!previewRes.ok && mountedRef.current && !opts.silent) {
              setErrorMessage(previewRes.error || 'Connected, but initial screenshot failed.');
            }
          } catch (capErr) {
            if (mountedRef.current && !opts.silent) {
              setErrorMessage(
                capErr instanceof Error ? capErr.message : 'Connected, but initial screenshot failed.'
              );
            }
          }
        }
        // Start reconnect-safe cloud task receiver when authenticated with Firebase.
        // Uses existing DesktopExecutionProviderManager; never auto-approves mutations.
        // On native Tauri Windows hosts, routes ALL credentialed calls through the Rust
        // DPAPI + WinHTTP broker so the device credential NEVER enters JavaScript.
        if (auth.currentUser && !cloudReceiverRef.current && mountedRef.current) {
          void (async () => {
            try {
              const deviceId = cloudDeviceIdRef.current;
              const isWindows = (status.platform || '').toLowerCase().includes('win');
              const nativeAdapter = createTauriNativeAdapter();
              const nativeAvailable = nativeAdapter.isAvailable();
              nativeAvailableRef.current = nativeAvailable;

              const [liveBrowserStatus, livePerceptionStatus] = await Promise.all([
                getBrowserCdpStatus().catch(() => null),
                getPerceptionStatus().catch(() => null),
              ]);
              if (liveBrowserStatus && mountedRef.current) {
                setBrowserCdpStatus(liveBrowserStatus);
                browserCdpStatusRef.current = liveBrowserStatus;
              }
              const effectiveBrowser = liveBrowserStatus ?? browserCdpStatusRef.current;
              const perceptionAvailable = Boolean(livePerceptionStatus);
              perceptionAvailableRef.current = perceptionAvailable;

              const caps = computeDesktopAdvertisedCapabilities({
                bridgeStatus: status,
                nativeAvailable,
                browserCdpConnected: Boolean(effectiveBrowser?.connected),
                browserCdpAuthorized: Boolean(effectiveBrowser?.authorized),
                perceptionAvailable,
              });
              let transport: CloudTaskTransport | undefined;
              let credential = '';

              if (nativeAvailable) {
                // Fail closed if native DPAPI secure storage is unavailable (never fall back to JS memory).
                const vaultStatus = await nativeAdapter.getVaultStatus?.(deviceId);
                if (!vaultStatus?.available) {
                  if (mountedRef.current && !opts.silent) {
                    setBridgeError(
                      vaultStatus?.error ||
                        'Native Windows DPAPI secure credential storage is unavailable. Cloud receiver stopped (fail-closed).'
                    );
                  }
                  return;
                }
                const nativeTransport = createNativeControlPlaneTransport({
                  adapter: nativeAdapter,
                  apiBaseUrl: window.location.origin,
                  deviceId,
                  getFirebaseIdToken: async () => (await auth.currentUser?.getIdToken()) || '',
                });
                try {
                  const reg = await nativeTransport.registerOrPair({
                    deviceId,
                    deviceType: isWindows ? 'windows' : 'web',
                    displayName: `${formatPlatformLabel(status.platform)} Hands Bridge`.slice(0, 80),
                    appVersion: status.version || '1.7.2',
                    capabilities: caps,
                  });
                  if (!reg.storedInVault && !vaultStatus.hasCredential) {
                    throw new ControlPlaneApiError(
                      'Native vault did not confirm credential storage.',
                      500,
                      'NATIVE_VAULT_UNAVAILABLE'
                    );
                  }
                } catch (regErr) {
                  if (
                    regErr instanceof ControlPlaneApiError &&
                    (regErr.errorCode === 'DEVICE_CREDENTIAL_REQUIRED' ||
                      regErr.errorCode === 'CREDENTIAL_MIGRATION_REQUIRED' ||
                      regErr.errorCode === 'DEVICE_CREDENTIAL_INVALID')
                  ) {
                    const rotated = await nativeTransport.rotateAndStore(
                      'Native DPAPI secure re-pair'
                    );
                    if (!rotated.storedInVault) {
                      throw new ControlPlaneApiError(
                        'Rotated credential was not stored in native DPAPI vault.',
                        500,
                        'NATIVE_VAULT_UNAVAILABLE'
                      );
                    }
                  } else {
                    throw regErr;
                  }
                }
                cloudDeviceCredRef.current = null;
                transport = nativeTransport;
              } else {
                // Web runtime: keep existing Stage 7.1 memory-only behavior (never localStorage/Firestore).
                let webCred = cloudDeviceCredRef.current;
                if (!webCred) {
                  try {
                    const reg = await registerControlPlaneDevice({
                      deviceId,
                      deviceType: isWindows ? 'windows' : 'web',
                      displayName: `${formatPlatformLabel(status.platform)} Hands Bridge`.slice(0, 80),
                      appVersion: status.version || '1.7.2',
                      capabilities: caps,
                    });
                    webCred = reg.deviceCredential ?? null;
                  } catch (regErr) {
                    if (
                      regErr instanceof ControlPlaneApiError &&
                      (regErr.errorCode === 'DEVICE_CREDENTIAL_REQUIRED' ||
                        regErr.errorCode === 'CREDENTIAL_MIGRATION_REQUIRED' ||
                        regErr.errorCode === 'DEVICE_CREDENTIAL_INVALID')
                    ) {
                      const rotated = await rotateControlPlaneDeviceCredential(
                        deviceId,
                        'Desktop bridge session re-pair'
                      );
                      webCred = rotated.deviceCredential;
                    } else {
                      throw regErr;
                    }
                  }
                  cloudDeviceCredRef.current = webCred;
                }
                if (!webCred) return;
                credential = webCred;
              }

              if (!mountedRef.current || !bridgeConnectedRef.current) return;
              const receiver = new CloudTaskReceiver({
                deviceId,
                deviceCredential: credential,
                capabilities: caps,
                transport,
                pollIntervalMs: 1_500,
                maxBackoffMs: 15_000,
                requestLocalApproval: (task) =>
                  new Promise<boolean>((resolve) => {
                    if (!mountedRef.current) {
                      resolve(false);
                      return;
                    }
                    pendingCloudApprovalRef.current = resolve;
                    setPendingCloudApproval(task);
                  }),
                runLocalTask: async (task, signal, reportProgress) => {
                  const outcome = await executeDesktopCloudTask({
                    task,
                    signal,
                    bridgeConnected: bridgeConnectedRef.current,
                    bridgePlatform: bridgePlatformRef.current || status.platform,
                    bridgeVersion: status.version,
                    bridgeModes: bridgeModesRef.current,
                    providerManager: providerManagerRef.current,
                    nativeAdapter,
                    reportProgress,
                  });
                  if (outcome.updatedBrowserStatus && mountedRef.current) {
                    setBrowserCdpStatus(outcome.updatedBrowserStatus);
                    browserCdpStatusRef.current = outcome.updatedBrowserStatus;
                  }
                  return {
                    ok: outcome.ok,
                    summary: outcome.summary,
                    error: outcome.error,
                  };
                },
              });
              cloudReceiverRef.current = receiver;
              receiver.start();
            } catch {
              // Receiver stays stopped if control-plane pairing is unavailable offline.
            }
          })();
        }
        return 'connected';
      } catch (err) {
        if (!mountedRef.current) return 'unreachable';
        setBridgeConnected(false);
        bridgeConnectedRef.current = false;
        if (!opts.silent) {
          setBridgeError(
            err instanceof Error ? err.message : 'Could not connect to Desktop Hands bridge.'
          );
        }
        return 'unreachable';
      }
    },
    []
  );

  // Purge any legacy plaintext token on mount; pairing token stays strictly in memory.
  useEffect(() => {
    const saved = readSavedBridgeConfig();
    if (!saved || !saved.token) {
      autoConnectingRef.current = false;
      setAutoConnecting(false);
      return;
    }

    let cancelled = false;
    let retryTimer: number | null = null;
    const delays = [0, 1800, 3500];

    const finish = () => {
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      autoConnectingRef.current = false;
      if (mountedRef.current) {
        setAutoConnecting(false);
      }
    };

    autoConnectCancelRef.current = () => {
      cancelled = true;
      finish();
    };

    setBridgeUrl(saved.url);
    bridgeUrlRef.current = saved.url;
    setBridgeToken(saved.token);
    bridgeTokenRef.current = saved.token;
    setRememberDevice(true);
    autoConnectingRef.current = true;
    setAutoConnecting(true);

    const attempt = async (idx: number) => {
      if (cancelled || !mountedRef.current) return;
      const outcome = await connectToBridge(saved.url, saved.token, {
        silent: true,
        persist: true,
      });
      if (cancelled || !mountedRef.current) return;
      if (outcome === 'connected') {
        finish();
        const queuedWf = queuedWorkflowRef.current;
        queuedWorkflowRef.current = null;
        const queued = queuedVoiceGoalRef.current;
        queuedVoiceGoalRef.current = null;
        if (queuedWf) {
          void startWorkflowReplayRef.current(queuedWf);
        } else if (queued && aiConfiguredRef.current) {
          void startTaskRef.current(queued);
        }
        return;
      }
      if (outcome === 'unauthorized') {
        queuedVoiceGoalRef.current = null;
        queuedWorkflowRef.current = null;
        finish();
        setStatusMessage(
          'Saved pairing token did not match. Open Connect Computer to pair again.'
        );
        return;
      }
      if (idx + 1 < delays.length) {
        retryTimer = window.setTimeout(() => {
          void attempt(idx + 1);
        }, delays[idx + 1]);
      } else {
        const hadQueued = Boolean(queuedVoiceGoalRef.current || queuedWorkflowRef.current);
        queuedVoiceGoalRef.current = null;
        queuedWorkflowRef.current = null;
        finish();
        if (hadQueued) {
          setStatusMessage(
            'Could not reach your PC automatically. Open Connect Computer to start or pair the helper.'
          );
        }
      }
    };

    void attempt(0);

    return () => {
      cancelled = true;
      if (retryTimer !== null) {
        window.clearTimeout(retryTimer);
        retryTimer = null;
      }
      autoConnectCancelRef.current = null;
    };
  }, [connectToBridge]);

  const handleConnectBridge = async (e?: FormEvent) => {
    if (e) e.preventDefault();
    autoConnectCancelRef.current?.();
    setBridgeError(null);
    const validUrl = validateBridgeUrl(bridgeUrl);
    if (!validUrl) {
      setBridgeError('Use http://localhost:47821 or http://127.0.0.1:47821.');
      return;
    }
    const normalizedInputToken = normalizePairingToken(bridgeToken);
    if (!normalizedInputToken) {
      setBridgeError('Paste the pairing token copied by the installer or shown in the terminal.');
      return;
    }
    setBridgeConnecting(true);
    try {
      if (!rememberDevice) {
        clearSavedBridgeConfig();
      }
      const outcome = await connectToBridge(validUrl, normalizedInputToken, {
        silent: false,
        persist: rememberDevice,
      });
      if (outcome === 'connected') {
        const queuedWf = queuedWorkflowRef.current;
        queuedWorkflowRef.current = null;
        const queued = queuedVoiceGoalRef.current;
        queuedVoiceGoalRef.current = null;
        if (queuedWf) {
          void startWorkflowReplayRef.current(queuedWf);
        } else if (queued && aiConfiguredRef.current) {
          void startTaskRef.current(queued);
        }
      }
    } finally {
      if (mountedRef.current) {
        setBridgeConnecting(false);
      }
    }
  };

  const handleDisconnectBridge = () => {
    autoConnectCancelRef.current?.();
    handleStop('Disconnected from Desktop Hands bridge.');
    clearSavedBridgeConfig();
    setRememberDevice(false);
    setBridgeConnected(false);
    bridgeConnectedRef.current = false;
    setBridgePersistent(false);
    setBridgeHalted(false);
    bridgeHaltedRef.current = false;
    setBridgeSupportsBatch(false);
    bridgeSupportsBatchRef.current = false;
    setBridgeSupportsHybrid(false);
    bridgeSupportsHybridRef.current = false;
    setBridgeModes(null);
    bridgeModesRef.current = null;
    lastBridgeStatusRef.current = null;
    perceptionAvailableRef.current = false;
    cloudReceiverRef.current?.stop();
    cloudReceiverRef.current = null;
    if (pendingCloudApprovalRef.current) {
      pendingCloudApprovalRef.current(false);
      pendingCloudApprovalRef.current = null;
    }
    setPendingCloudApproval(null);
    void providerManagerRef.current?.disconnect();
    hybridQueueRef.current = null;
    setWsConnected(false);
    setBridgeSupportsRecording(false);
    setBridgeVersion(undefined);
    setBridgeGlobalEsc(false);
    setBridgeToken('');
    bridgeTokenRef.current = '';
    setBridgePlatform(undefined);
    setBridgeSize(null);
    setBridgeError(null);
  };

  const handleRotateToken = async () => {
    if (!bridgeConnectedRef.current || !bridgeTokenRef.current.trim() || rotatingToken) return;
    const manager = providerManagerRef.current;
    if (!manager) return;
    setBridgeError(null);
    setRotatingToken(true);
    try {
      const rotated = await manager.rotateToken();
      if (!mountedRef.current) return;
      setBridgeToken(rotated.token);
      bridgeTokenRef.current = rotated.token;
      setBridgePersistent(rotated.persistentToken);
      if (rememberDevice) {
        writeSavedBridgeConfig(bridgeUrlRef.current, rotated.token);
      } else {
        clearSavedBridgeConfig();
      }
      setStatusMessage('Pairing token rotated.');
      onNotify(
        'Pairing token rotated',
        'Updated in browser memory for this session. Re-enter if you refresh the page.',
        'secondary'
      );
    } catch (err) {
      if (mountedRef.current) {
        setBridgeError(
          err instanceof Error ? err.message : 'Could not rotate pairing token.'
        );
      }
    } finally {
      if (mountedRef.current) {
        setRotatingToken(false);
      }
    }
  };

  const acquireFrame = useCallback(
    async (allowReuseUpload: boolean, isActiveRun = false): Promise<DesktopHandsFrame> => {
      const capOpts = getCaptureOptions(speedModeRef.current, isActiveRun);

      if (modeRef.current === 'hands') {
        if (!bridgeConnectedRef.current || !bridgeTokenRef.current || !providerManagerRef.current) {
          throw new Error('Connect the local Desktop Hands bridge first, or switch to Screen Guide mode.');
        }
        const capRes = await providerManagerRef.current.execute({
          type: 'capture_screen',
          options: capOpts,
          taskId: activeTaskIdRef.current,
        });
        if (!capRes.ok || !capRes.frame) {
          throw new Error(capRes.error || 'Screen capture failed.');
        }
        return capRes.frame;
      }

    const stream = displayStreamRef.current;
    if (stream && stream.getVideoTracks().some((t) => t.readyState === 'live')) {
      return captureVideoFrame(stream, capOpts);
    }
    if (allowReuseUpload && frameRef.current) {
      return frameRef.current;
    }
    throw new Error('Share your screen, upload a screenshot, or paste one (Ctrl+V) first.');
    },
    []
  );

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

  const setStepsSynced = useCallback(
    (updater: DesktopHandsStep[] | ((prev: DesktopHandsStep[]) => DesktopHandsStep[])) => {
      const next = typeof updater === 'function' ? updater(stepsRef.current) : updater;
      stepsRef.current = next;
      setSteps(next);
    },
    []
  );

  const planNextStepRef = useRef<
    (runId: number, activeGoal: string, opts?: { forceApproval?: boolean; allowReuseUpload?: boolean }) => Promise<void>
  >(async () => {});

  const executeStepsBatch = useCallback(
    async (
      runId: number,
      batchSteps: DesktopHandsStep[],
      activeGoal: string,
      followUp?: { type: 'confirm' | 'done'; step: DesktopHandsStep } | null
    ) => {
      if (runId !== runIdRef.current || batchSteps.length === 0) return;
      const first = batchSteps[0];
      const batchIds = new Set(batchSteps.map((s) => s.id));
      setPhase('executing');
      setPendingStepId(first.id);
      setErrorMessage(null);
      setStatusMessage(
        batchSteps.length > 1
          ? `Running ${batchSteps.length} steps: ${formatActionLabel(first.action)}...`
          : `${formatActionLabel(first.action)}...`
      );
      setStepsSynced((prev) =>
        prev.map((s) => (batchIds.has(s.id) ? { ...s, status: 'running' } : s))
      );

      try {
        const manager = providerManagerRef.current;
        if (!manager) {
          throw new Error('Desktop execution provider is not initialized.');
        }
        if (bridgeHaltedRef.current) {
          await manager.resume(activeTaskIdRef.current || 'desktop-task');
          bridgeHaltedRef.current = false;
          setBridgeHalted(false);
        }

        let results: BridgeActionResult[] | null = null;
        let halted = false;
        let failsafe = false;
        let topError: string | undefined;

        if (batchSteps.length > 1 && bridgeSupportsBatchRef.current) {
          const execRes = await manager.execute({
            type: 'actions_batch',
            actions: batchSteps.map((s) => s.action),
            taskId: activeTaskIdRef.current,
          });
          if (runId !== runIdRef.current) return;
          if (execRes.unsupported) {
            bridgeSupportsBatchRef.current = false;
            setBridgeSupportsBatch(false);
          } else {
            results = execRes.batchResult?.results ?? [];
            halted = Boolean(execRes.halted);
            failsafe = Boolean(execRes.failsafe);
            topError = execRes.error;
          }
        }

        if (results === null) {
          results = [];
          for (let i = 0; i < batchSteps.length; i += 1) {
            if (runId !== runIdRef.current) return;
            const current = batchSteps[i];
            setPendingStepId(current.id);
            setStatusMessage(`${formatActionLabel(current.action)}...`);
            const execRes = await manager.execute({
              type: 'action',
              action: current.action,
              taskId: activeTaskIdRef.current,
            });
            const res: BridgeActionResult = execRes.actionResult ?? {
              ok: execRes.ok,
              summary: execRes.summary,
              error: execRes.error,
              halted: execRes.halted,
              failsafe: execRes.failsafe,
            };
            if (runId !== runIdRef.current) return;
            results.push(res);
            if (!res.ok) {
              halted = Boolean(res.halted);
              failsafe = Boolean(res.failsafe);
              topError = res.error;
              break;
            }
          }
        }

        let failedIndex = -1;
        for (let i = 0; i < batchSteps.length; i += 1) {
          const r = results[i];
          if (!r || !r.ok) {
            failedIndex = i;
            break;
          }
        }

        setStepsSynced((prev) =>
          prev.map((s) => {
            const idx = batchSteps.findIndex((b) => b.id === s.id);
            if (idx === -1) return s;
            if (failedIndex === -1 || idx < failedIndex) {
              return { ...s, status: 'done', resultNote: results?.[idx]?.summary || 'Completed' };
            }
            if (idx === failedIndex) {
              return {
                ...s,
                status: 'error',
                resultNote: results?.[idx]?.error || topError || 'Action could not be completed.',
              };
            }
            return { ...s, status: 'skipped', resultNote: 'Stopped after earlier step failed' };
          })
        );

        if (failedIndex !== -1) {
          const failedStep = batchSteps[failedIndex];
          const errText = results[failedIndex]?.error || topError || 'Action could not be completed.';
          if (halted || failsafe) {
            bridgeHaltedRef.current = true;
            setBridgeHalted(true);
            setPhase('idle');
            setPendingStepId(null);
          } else {
            setPhase('awaiting');
            setPendingStepId(failedStep.id);
          }
          setErrorMessage(errText);
          if (failsafe) {
            onNotify('Desktop Hands stopped', 'Failsafe triggered at top-left screen corner.', 'tertiary');
          } else if (halted) {
            onNotify('Desktop Hands stopped', errText, 'tertiary');
          }
          return;
        }

        if (followUp?.type === 'done') {
          setStepsSynced((prev) => [...prev, followUp.step]);
          setPendingStepId(null);
          setPhase('done');
          const outcomeText = followUp.step.action.reason || 'Task finished.';
          setStatusMessage(outcomeText);
          if (
            followUp.step.action.spokenLine &&
            voiceConfigRef.current.spokenReplies &&
            !liveVoiceRef.current
          ) {
            onSpeakLine(followUp.step.action.spokenLine);
          }
          onNotify('Desktop task finished', followUp.step.action.reason || activeGoal, 'secondary');
          onTaskCompletedRef.current?.({
            goal: activeGoal,
            outcome: outcomeText,
            stepsSummary: stepsRef.current
              .filter((s) => s.status === 'done')
              .slice(-8)
              .map((s) => formatActionLabel(s.action)),
          });
          return;
        }

        if (followUp?.type === 'confirm') {
          setStepsSynced((prev) => [...prev, followUp.step]);
          setPendingStepId(followUp.step.id);
          setPhase('awaiting');
          setStatusMessage('Paused for safety check. Review before running.');
          if (
            followUp.step.action.spokenLine &&
            voiceConfigRef.current.spokenReplies &&
            !liveVoiceRef.current
          ) {
            onSpeakLine(followUp.step.action.spokenLine);
          }
          return;
        }

        const lastStep = batchSteps[batchSteps.length - 1];
        const lastNote = results[results.length - 1]?.summary || 'Completed';
        setPendingStepId(null);
        setStatusMessage(lastNote);

        if (stepsRef.current.length >= maxStepsRef.current) {
          setPhase('done');
          setStatusMessage(`Reached the ${maxStepsRef.current}-step safety limit. Click Start Task to continue.`);
          return;
        }

        const delayMs = getSettleDelayMs(lastStep.action, speedModeRef.current);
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
        setStepsSynced((prev) =>
          prev.map((s) => (batchIds.has(s.id) && s.status === 'running' ? { ...s, status: 'error', resultNote: msg } : s))
        );
      }
    },
    [onNotify, onSpeakLine, setStepsSynced]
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
        captured = await acquireFrame(Boolean(opts?.allowReuseUpload), true);
      } catch (err) {
        if (runId !== runIdRef.current) return;
        setErrorMessage(err instanceof Error ? err.message : 'Could not capture screen.');
        setPhase('idle');
        return;
      }

      if (runId !== runIdRef.current) return;
      if (modeRef.current === 'hands' && captured.halted) {
        runIdRef.current += 1;
        clearTimersAndAbort();
        bridgeHaltedRef.current = true;
        setBridgeHalted(true);
        setPhase('idle');
        setPendingStepId(null);
        const haltMsg = captured.haltReason || 'Stopped by global failsafe.';
        setStatusMessage(haltMsg);
        onNotify('Desktop Hands stopped', haltMsg, 'tertiary');
        return;
      }

      const frameHash = computeFrameFingerprint(captured.base64);
      const screenChanged = !lastFrameHashRef.current || frameHash !== lastFrameHashRef.current;
      lastFrameHashRef.current = frameHash;
      const executedCount = stepsRef.current.filter(
        (s) => s.status === 'done' && !['wait', 'move', 'done'].includes(s.action.action)
      ).length;

      setFrame(captured);
      setPhase('planning');
      setStatusMessage(`${assistantName} is choosing the next step...`);

      const controller = new AbortController();
      abortRef.current = controller;
      const isGuide = modeRef.current === 'guide';
      const allowBatch = !isGuide && runPolicyRef.current === 'auto' && !opts?.forceApproval;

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
            imageWidth: captured.width,
            imageHeight: captured.height,
            platform: bridgePlatformRef.current || navigator.platform || 'desktop',
            mode: modeRef.current,
            speed: speedModeRef.current,
            allowBatch,
            screenChanged,
            executedCount,
            history: stepsRef.current.slice(-10).map((s) => ({
              action: s.action.action,
              targetLabel: s.action.targetLabel,
              x: s.action.x,
              y: s.action.y,
              key: s.action.key,
              keys: s.action.keys,
              status: s.status,
              resultNote: s.resultNote,
            })),
            voicePrefs: {
              persona: voiceConfigRef.current.persona,
              language: voiceConfigRef.current.language,
              humorStyle: voiceConfigRef.current.humorStyle,
              customVoiceStyle: voiceConfigRef.current.customVoiceStyle,
            },
          }),
        });

        const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
        if (runId !== runIdRef.current) return;
        abortRef.current = null;

        if (!res.ok) {
          throw new Error(
            typeof data.error === 'string' ? data.error : `Planning request failed (${res.status}).`
          );
        }

        const plannedActions = sanitizePlannedActions(data);
        const firstAction = plannedActions[0];
        const baseIndex = stepsRef.current.length + 1;
        const stamp = nowTimeLabel();
        const makeStep = (
          action: DesktopHandsAction,
          offset: number,
          status: DesktopHandsStep['status'],
          resultNote?: string
        ): DesktopHandsStep => ({
          id: `step-${Date.now()}-${offset}-${Math.random().toString(36).slice(2, 6)}`,
          index: baseIndex + offset,
          action,
          status,
          ...(resultNote ? { resultNote } : {}),
          timestamp: stamp,
        });

        if (
          firstAction.action === 'done' &&
          modeRef.current === 'hands' &&
          executedCount === 0 &&
          data.allowStepOneDone !== true
        ) {
          setPhaseSynced('idle');
          setPendingStepId(null);
          setErrorMessage(
            'Blocked premature completion before any real action ran. Bring the target window forward and retry.'
          );
          return;
        }

        if (firstAction.action === 'done') {
          const verifiedNote = firstAction.verifiedOnScreen || firstAction.reason || 'Verified complete on screen.';
          const doneStep = makeStep(firstAction, 0, 'done', verifiedNote);
          setStepsSynced((prev) => [...prev, doneStep]);
          setPendingStepId(null);
          setPhaseSynced('done');
          setStatusMessage(verifiedNote);
          if (firstAction.spokenLine && voiceConfigRef.current.spokenReplies && !liveVoiceRef.current) {
            onSpeakLine(firstAction.spokenLine);
          }
          onNotify('Desktop task finished', verifiedNote, 'secondary');
          onTaskCompletedRef.current?.({
            goal: activeGoal,
            outcome: verifiedNote,
            stepsSummary: stepsRef.current
              .filter((s) => s.status === 'done')
              .slice(-8)
              .map((s) => formatActionLabel(s.action)),
          });
          return;
        }

        if (isGuide) {
          const guidedStep = makeStep(firstAction, 0, 'guided');
          setStepsSynced((prev) => [...prev, guidedStep]);
          setPendingStepId(guidedStep.id);
          setPhase('awaiting');
          setStatusMessage('Follow the crosshair, then click Next Step.');
          if (firstAction.spokenLine && voiceConfigRef.current.spokenReplies && !liveVoiceRef.current) {
            onSpeakLine(firstAction.spokenLine);
          }
          return;
        }

        const mustPauseFirst =
          runPolicyRef.current === 'approve' ||
          firstAction.requiresConfirmation ||
          Boolean(opts?.forceApproval);

        if (mustPauseFirst) {
          const pending = makeStep(firstAction, 0, 'pending');
          setStepsSynced((prev) => [...prev, pending]);
          setPendingStepId(pending.id);
          setPhase('awaiting');
          setStatusMessage(
            firstAction.requiresConfirmation
              ? 'Paused for safety check. Review before running.'
              : 'Waiting for your approval.'
          );
          if (
            firstAction.requiresConfirmation &&
            firstAction.spokenLine &&
            voiceConfigRef.current.spokenReplies &&
            !liveVoiceRef.current
          ) {
            onSpeakLine(firstAction.spokenLine);
          }
          return;
        }

        // Split planned actions into immediate safe batch + optional trailing confirm step.
        // Never mark "done" inside a batch—always capture a fresh screenshot and verify next turn.
        const remainingBudget = Math.max(1, maxStepsRef.current - stepsRef.current.length);
        const runnable: DesktopHandsStep[] = [];
        let followUp: { type: 'confirm' | 'done'; step: DesktopHandsStep } | null = null;

        for (let i = 0; i < plannedActions.length; i += 1) {
          const act = plannedActions[i];
          if (act.action === 'done') {
            break;
          }
          if (act.requiresConfirmation) {
            followUp = { type: 'confirm', step: makeStep(act, runnable.length, 'pending') };
            break;
          }
          if (runnable.length >= remainingBudget) break;
          runnable.push(makeStep(act, runnable.length, 'pending'));
        }

        setStepsSynced((prev) => [...prev, ...runnable]);
        await executeStepsBatch(runId, runnable, activeGoal, followUp);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (runId !== runIdRef.current) return;
        abortRef.current = null;
        setErrorMessage(err instanceof Error ? err.message : 'Unable to plan next step.');
        setPhase('idle');
      }
    },
    [
      acquireFrame,
      aiConfigured,
      assistantName,
      clearTimersAndAbort,
      executeStepsBatch,
      onNotify,
      onSpeakLine,
      setPhaseSynced,
      setStepsSynced,
    ]
  );

  planNextStepRef.current = planNextStep;

  const startTask = useCallback(
    async (
      taskGoal: string,
      opts?: {
        forceApproval?: boolean;
        variables?: Record<string, string>;
        skillId?: string;
        skipSkillMatch?: boolean;
      }
    ) => {
      const clean = taskGoal.trim();
      if (!clean) {
        setErrorMessage('Type what you want the assistant to do on your computer.');
        return;
      }
      const canTryZeroAiRouter =
        modeRef.current === 'hands' &&
        ((bridgeConnectedRef.current && bridgeSupportsHybridRef.current) ||
          Boolean(browserCdpStatusRef.current?.connected));
      if (!aiConfigured && !canTryZeroAiRouter) {
        setErrorMessage('No AI API key is configured. Open API Keys & Providers to add a key, or connect Desktop Hands for fast local commands.');
        return;
      }

      if (isRecordingWorkflowRef.current) {
        setErrorMessage('Stop recording the current task before running another desktop task.');
        return;
      }
      if (modeRef.current === 'record' || modeRef.current === 'workflows') {
        modeRef.current = 'hands';
        setMode('hands');
      }

      const normKey = clean.toLowerCase().replace(/\s+/g, ' ');
      activeGoalRef.current = clean;
      activeRunStartedRef.current = { key: normKey, ts: Date.now() };
      queuedVoiceGoalRef.current = null;
      queuedWorkflowRef.current = null;
      activeWorkflowRef.current = null;
      setActiveWorkflow(null);
      setWorkflowPauseReason(null);
      setSensitiveInputDraft('');
      setPhaseSynced('capturing');

      clearTimersAndAbort();
      const nextRunId = runIdRef.current + 1;
      runIdRef.current = nextRunId;

      if (modeRef.current === 'hands' && bridgeConnectedRef.current && bridgeHaltedRef.current) {
        try {
          await providerManagerRef.current?.resume(activeTaskIdRef.current || 'desktop-task');
          bridgeHaltedRef.current = false;
          setBridgeHalted(false);
        } catch {
          // executeStepsBatch will report if still halted
        }
      }

      setErrorMessage(null);
      setStepsSynced([]);
      setPendingStepId(null);
      setSaveSkillCandidate(null);
      setAmbiguousSkills([]);
      setSkillParamPrompt(null);
      setActiveSkillName(null);
      setLastPlanBadge(null);
      lastFrameHashRef.current = '';
      hybridQueueRef.current = null;

      // Mode 1 & Mode 2 Hybrid Fast Path (when v2.0+ bridge or Browser CDP is connected)
      if (
        modeRef.current === 'hands' &&
        ((bridgeConnectedRef.current && bridgeSupportsHybridRef.current) ||
          Boolean(browserCdpStatusRef.current?.connected)) &&
        !opts?.forceApproval
      ) {
        setPhaseSynced('planning');
        setEngineMode('planning');
        setStatusMessage('Routing intent & planning minimal execution steps...');
        const controller = new AbortController();
        abortRef.current = controller;
        try {
          const plan = await requestHybridPlan({
            goal: clean,
            platform: bridgePlatformRef.current || 'win32',
            bridgeCapabilities: bridgeModesRef.current ?? {
              system: true,
              browser: false,
              uia: false,
              vision: true,
            },
            maxSteps: maxStepsRef.current,
            variables: opts?.variables,
            skillId: opts?.skillId,
            skipSkillMatch: opts?.skipSkillMatch,
            speed: speedModeRef.current,
            voicePrefs: {
              assistantName,
              language: voiceConfigRef.current.language,
            },
            signal: controller.signal,
          });
          if (nextRunId !== runIdRef.current) return;

          if (plan.telemetry) {
            setRunTelemetry({
              ...plan.telemetry,
              aiCalls: plan.aiCalls ?? 0,
              recoveryAttempts: 0,
            });
          } else {
            setRunTelemetry({
              intentMs: 0,
              skillLookupMs: 0,
              aiPlanMs: 0,
              compileMs: 0,
              aiCalls: plan.aiCalls ?? 0,
              recoveryAttempts: 0,
            });
          }

          if (plan.needsClarification && plan.ambiguousSkills && plan.ambiguousSkills.length >= 2) {
            setAmbiguousSkills(plan.ambiguousSkills);
            setPhaseSynced('idle');
            setEngineMode('idle');
            setLastPlanBadge('Clarification needed (0 AI calls)');
            setStatusMessage(plan.summary || 'Multiple saved skills match. Choose one below.');
            return;
          }

          const directSteps = plan.steps.filter((s) => isExecutableLocalVisionStep(s));
          const hasVisionTail = plan.steps.some((s) => !isExecutableLocalVisionStep(s));
          const savedNote =
            typeof plan.originalStepCount === 'number' &&
            typeof plan.compressedStepCount === 'number' &&
            plan.originalStepCount > plan.compressedStepCount
              ? ` · ${plan.originalStepCount}→${plan.compressedStepCount} steps`
              : '';
          if (plan.planSource === 'skill') {
            setActiveSkillName(plan.matchedSkillName || 'Saved skill');
            setLastPlanBadge(`Skill: ${plan.matchedSkillName || 'Saved'} (0 AI calls${savedNote})`);
          } else if (plan.planSource === 'fast_path') {
            setActiveSkillName(null);
            setLastPlanBadge(`Fast-Path (0 AI calls${savedNote})`);
          } else if (plan.planSource === 'compiled_ai') {
            setActiveSkillName(null);
            setLastPlanBadge(
              plan.fallbackUsed
                ? `Compiled once (1 AI call · fallback ${plan.model || 'lite'}${savedNote})`
                : `Compiled once (1 AI call${savedNote})`
            );
          }

          const allBrowserCdpSteps =
            Boolean(browserCdpStatusRef.current?.connected) &&
            directSteps.length > 0 &&
            !hasVisionTail &&
            directSteps.every(
              (s) =>
                s.mode === 'browser' ||
                s.action.startsWith('browser_') ||
                s.action === 'open_url_or_search'
            );

          if (allBrowserCdpSteps) {
            setPhaseSynced('executing');
            setEngineMode('executing');
            setBrowserTaskState({ label: `Running ${directSteps.length} Browser CDP step(s)...`, progressPct: 20 });
            setStatusMessage(`Executing ${directSteps.length} step(s) via Browser CDP...`);
            const cdpRes = await executeBrowserBatch({
              steps: directSteps as unknown as Array<Record<string, unknown>>,
              taskName: plan.matchedSkillName || clean.slice(0, 60),
            });
            if (cdpRes.status) setBrowserCdpStatus(cdpRes.status);
            if (cdpRes.ok) {
              setBrowserTaskState({
                taskId: cdpRes.taskId,
                label: `Completed ${cdpRes.stepsCompleted}/${cdpRes.stepsTotal} CDP step(s) (0 AI calls)`,
                progressPct: 100,
              });
              setPhaseSynced('done');
              setEngineMode('completed');
              setStatusMessage(`Completed ${cdpRes.stepsCompleted} step(s) via Browser CDP.`);
              onNotify('Browser task completed', clean, 'secondary');
            } else if (cdpRes.paused && cdpRes.requiresConfirmation) {
              setBrowserTaskState({
                taskId: cdpRes.taskId,
                label: `Paused for approval: ${cdpRes.safetyReason || 'Confirm sensitive step'}`,
                progressPct: Math.round((cdpRes.stepsCompleted / Math.max(1, cdpRes.stepsTotal)) * 100),
              });
              setPhaseSynced('awaiting');
              setStatusMessage(
                `${plan.matchedSkillName ? `Skill "${plan.matchedSkillName}" — ` : ''}Paused for safety: ${cdpRes.safetyReason || 'Confirm sensitive browser action.'}`
              );
            } else {
              setBrowserTaskState({
                taskId: cdpRes.taskId,
                label: `Failed at step ${(cdpRes.failedStepIndex ?? 0) + 1}: ${cdpRes.failedAction || ''}`,
                progressPct: Math.round((cdpRes.stepsCompleted / Math.max(1, cdpRes.stepsTotal)) * 100),
              });
              setPhaseSynced('idle');
              setEngineMode('failed');
              setErrorMessage(cdpRes.error || 'Browser CDP workflow failed.');
            }
            return;
          }

          if (directSteps.length > 0) {
            const wsRunId = `hybrid-${nextRunId}-${Date.now().toString(36)}`;
            const makeTime = () =>
              new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            const initialRows: DesktopHandsStep[] = directSteps.map((hs, idx) => ({
              id: hs.id,
              index: idx + 1,
              action: hybridStepToAction(hs),
              status: 'pending',
              timestamp: makeTime(),
              mode: hs.mode,
              hybridStep: hs,
            }));
            setStepsSynced(initialRows);

            const executeQueue = async (stepsToRun: HybridPlanStep[]) => {
              if (nextRunId !== runIdRef.current) return;
              if (stepsToRun.length === 0) {
                if (hasVisionTail) {
                  setStatusMessage('Switching to Mode 3 Visual Fallback for remaining UI...');
                  await planNextStep(nextRunId, clean, { allowReuseUpload: false });
                } else {
                  setPhaseSynced('done');
                  setEngineMode('completed');
                  setStatusMessage(plan.summary || 'Completed hybrid task.');
                  if (plan.matchedSkillId) {
                    void recordSkillRun(plan.matchedSkillId, {
                      goal: clean,
                      planSource: plan.planSource || 'skill',
                      status: 'completed',
                      aiCalls: plan.aiCalls ?? 0,
                      intentMs: plan.telemetry?.intentMs ?? 0,
                      skillLookupMs: plan.telemetry?.skillLookupMs ?? 0,
                      aiPlanMs: plan.telemetry?.aiPlanMs ?? 0,
                      compileMs: plan.telemetry?.compileMs ?? 0,
                      stepsCompleted: directSteps.length,
                      stepsTotal: directSteps.length,
                      variables: plan.extractedVariables,
                    });
                  }
                  if (plan.planSource === 'compiled_ai' && directSteps.length > 0) {
                    setSaveSkillCandidate({
                      goal: clean,
                      name: clean.slice(0, 60),
                      description: `AI-compiled skill for: ${clean}`,
                      triggersText: clean,
                      aliasesText: '',
                      variablesText: '',
                      strategy: plan.strategy,
                      steps: directSteps,
                      configOpen: false,
                      saved: false,
                      saving: false,
                      overwritePrompt: null,
                    });
                  }
                  onNotify('Task completed', clean, 'secondary');
                }
                return;
              }

              // Pause immediately if user selected "Approve each" or next step is sensitive & unapproved
              const first = stepsToRun[0];
              if (
                !first.approved &&
                !first.approvalToken &&
                (runPolicyRef.current === 'approve' || first.requiresConfirmation)
              ) {
                hybridQueueRef.current = {
                  runId: nextRunId,
                  wsRunId,
                  goal: clean,
                  remaining: stepsToRun,
                };
                setPendingStepId(first.id);
                setPhaseSynced('awaiting');
                const skillPrefix =
                  plan.planSource === 'skill' && plan.matchedSkillName
                    ? `Skill "${plan.matchedSkillName}" — `
                    : '';
                setStatusMessage(
                  first.requiresConfirmation
                    ? `${skillPrefix}Paused for safety: ${first.safetyReason || 'Confirm this step.'}`
                    : `${skillPrefix}Approve step: ${first.targetLabel}`
                );
                return;
              }

              // Collect contiguous auto-approved steps before any sensitive unapproved step
              const chunk: HybridPlanStep[] = [];
              let rest: HybridPlanStep[] = [];
              for (let i = 0; i < stepsToRun.length; i++) {
                const candidate = stepsToRun[i];
                if (
                  i > 0 &&
                  !candidate.approved &&
                  !candidate.approvalToken &&
                  (runPolicyRef.current === 'approve' || candidate.requiresConfirmation)
                ) {
                  rest = stepsToRun.slice(i);
                  break;
                }
                chunk.push(candidate);
              }

              hybridQueueRef.current = {
                runId: nextRunId,
                wsRunId,
                goal: clean,
                remaining: rest,
              };
              setPhaseSynced('executing');
              setStatusMessage(`Running ${chunk.length} direct step${chunk.length === 1 ? '' : 's'}...`);

              const manager = providerManagerRef.current;
              const useWs = Boolean(manager && (await manager.ensureRealtimeChannel()));

              if (useWs && manager) {
                setEngineMode('executing');
                const unsubHolder: { fn: (() => void) | null } = { fn: null };
                let fallbackTriggered = false;
                let pausedTriggered = false;
                let batchFailedCount = 0;
                let batchCompletedCount = 0;
                let batchRecoveryCount = 0;
                let batchDispatchMs = 0;
                let batchHalted = false;
                let lastErrorText = '';

                await new Promise<void>((resolve) => {
                  const handleEv = (ev: BridgeWsEvent) => {
                    if (ev.type === 'halted') {
                      batchHalted = true;
                      bridgeHaltedRef.current = true;
                      setBridgeHalted(true);
                      hybridQueueRef.current = null;
                      setPhaseSynced('idle');
                      setEngineMode('stopped');
                      setStatusMessage(ev.reason || 'Stopped by kill switch.');
                      resolve();
                      return;
                    }
                    if (ev.runId !== wsRunId) return;
                    if (ev.type === 'step_started' && ev.stepId) {
                      if (ev.activeWindow) setActiveWindowTitle(ev.activeWindow);
                      setEngineMode('executing');
                      setStepsSynced((prev) =>
                        prev.map((row) => (row.id === ev.stepId ? { ...row, status: 'running' } : row))
                      );
                      setStatusMessage(`Running ${formatModeLabel(ev.mode)}: ${ev.label || ev.action}`);
                    } else if (ev.type === 'step_progress' && ev.stepId) {
                      setEngineMode('recovering');
                      setStatusMessage(ev.message || 'Recovering locally...');
                    } else if (ev.type === 'step_result' && ev.stepId) {
                      if (typeof ev.recoveryAttempts === 'number') {
                        batchRecoveryCount += ev.recoveryAttempts;
                      }
                      if (ev.ok && ev.verified) {
                        setEngineMode('verifying');
                      }
                      const verNote =
                        ev.verification && typeof ev.verification.title === 'string' && ev.verification.title
                          ? `Verified: "${ev.verification.title}"`
                          : ev.verified && ev.verificationMethod && ev.verificationMethod !== 'result_ok'
                            ? `Verified (${ev.verificationMethod})`
                            : '';
                      const note = ev.ok
                        ? [ev.summary, verNote].filter(Boolean).join(' · ') || 'Completed'
                        : ev.error || 'Step failed';
                      if (!ev.ok && ev.error) lastErrorText = ev.error;
                      setStepsSynced((prev) =>
                        prev.map((row) =>
                          row.id === ev.stepId
                            ? {
                                ...row,
                                status: ev.ok ? 'done' : 'error',
                                resultNote: note,
                                elapsedMs: ev.elapsedMs,
                                verification: ev.verification,
                                mode: ev.mode ?? row.mode,
                              }
                            : row
                        )
                      );
                      if (!ev.ok && ev.fallbackRecommended) {
                        fallbackTriggered = true;
                      }
                    } else if (ev.type === 'batch_paused' && ev.stepId) {
                      pausedTriggered = true;
                      const pausedIdx = chunk.findIndex((c) => c.id === ev.stepId);
                      const annotateApproval = (s: HybridPlanStep): HybridPlanStep =>
                        s.id === ev.stepId
                          ? {
                              ...s,
                              approvalToken: ev.approvalToken,
                              approvalExpiresAt: ev.approvalExpiresAt,
                              sensitiveWindow: ev.sensitiveWindow,
                              safetyReason: ev.safetyReason || s.safetyReason,
                            }
                          : s;
                      const pausedTail =
                        pausedIdx >= 0
                          ? [...chunk.slice(pausedIdx).map(annotateApproval), ...rest]
                          : [...rest];
                      hybridQueueRef.current = {
                        runId: nextRunId,
                        wsRunId,
                        goal: clean,
                        remaining: pausedTail,
                      };
                      setPendingStepId(ev.stepId);
                      setPhaseSynced('awaiting');
                      setStatusMessage(
                        `Paused for safety: ${ev.safetyReason || ev.reason || 'Confirm this step.'}`
                      );
                      resolve();
                    } else if (ev.type === 'batch_done') {
                      batchCompletedCount = typeof ev.completed === 'number' ? ev.completed : batchCompletedCount;
                      batchFailedCount = typeof ev.failed === 'number' ? ev.failed : 0;
                      batchRecoveryCount = typeof ev.recoveryAttempts === 'number' ? ev.recoveryAttempts : batchRecoveryCount;
                      batchDispatchMs = typeof ev.totalMs === 'number' ? ev.totalMs : 0;
                      batchHalted = Boolean(ev.halted);
                      resolve();
                    }
                  };
                  unsubHolder.fn = manager.onRealtimeEvent(handleEv);
                  const sent = manager.sendRealtime({
                    type: 'run_batch',
                    runId: wsRunId,
                    steps: chunk,
                    defaultTimeoutMs: 8000,
                  });
                  if (!sent) {
                    resolve();
                  }
                });
                unsubHolder.fn?.();

                setRunTelemetry((prev) =>
                  prev
                    ? {
                        ...prev,
                        dispatchMs: batchDispatchMs,
                        totalMs: (prev.totalPlanMs ?? 0) + batchDispatchMs,
                        recoveryAttempts: batchRecoveryCount,
                      }
                    : null
                );

                if (plan.matchedSkillId) {
                  void recordSkillRun(plan.matchedSkillId, {
                    goal: clean,
                    planSource: plan.planSource || 'skill',
                    status: batchHalted
                      ? 'stopped'
                      : pausedTriggered
                        ? 'paused'
                        : batchFailedCount > 0
                          ? 'failed'
                          : 'completed',
                    aiCalls: plan.aiCalls ?? 0,
                    intentMs: plan.telemetry?.intentMs ?? 0,
                    skillLookupMs: plan.telemetry?.skillLookupMs ?? 0,
                    aiPlanMs: plan.telemetry?.aiPlanMs ?? 0,
                    compileMs: plan.telemetry?.compileMs ?? 0,
                    dispatchMs: batchDispatchMs,
                    totalMs: (plan.telemetry?.totalPlanMs ?? 0) + batchDispatchMs,
                    recoveryAttempts: batchRecoveryCount,
                    stepsCompleted: batchCompletedCount,
                    stepsTotal: directSteps.length,
                    variables: plan.extractedVariables,
                    errorMessage: lastErrorText || undefined,
                  });
                }

                if (nextRunId !== runIdRef.current || pausedTriggered) return;
                if (fallbackTriggered) {
                  hybridQueueRef.current = null;
                  setEngineMode('recovering');
                  setStatusMessage('Direct selector failed — switching to Mode 3 Visual Fallback...');
                  await planNextStep(nextRunId, clean, { allowReuseUpload: false });
                  return;
                }
                if (rest.length > 0) {
                  await executeQueue(rest);
                  return;
                }
                if (hasVisionTail) {
                  setStatusMessage('Direct steps complete — continuing with Mode 3 Visual Fallback...');
                  await planNextStep(nextRunId, clean, { allowReuseUpload: false });
                  return;
                }
                if (batchFailedCount > 0) {
                  setPhaseSynced('idle');
                  setEngineMode('failed');
                  setErrorMessage(lastErrorText || 'A step failed during execution.');
                  return;
                }
                setPhaseSynced('done');
                setEngineMode('completed');
                setStatusMessage(plan.summary || 'Completed hybrid task.');
                if (plan.planSource === 'compiled_ai' && directSteps.length > 0) {
                  setSaveSkillCandidate({
                    goal: clean,
                    name: clean.slice(0, 60),
                    description: `AI-compiled skill for: ${clean}`,
                    triggersText: clean,
                    aliasesText: '',
                    variablesText: '',
                    strategy: plan.strategy,
                    steps: directSteps,
                    configOpen: false,
                    saved: false,
                    saving: false,
                    overwritePrompt: null,
                  });
                }
                onNotify('Task completed', clean, 'secondary');
                return;
              }

              // HTTP fallback when WebSocket is unavailable
              for (const hs of chunk) {
                if (nextRunId !== runIdRef.current) return;
                setStepsSynced((prev) =>
                  prev.map((row) => (row.id === hs.id ? { ...row, status: 'running' } : row))
                );
                const execRes = await manager!.execute({
                  type: 'hybrid_step',
                  step: hs,
                  taskId: activeTaskIdRef.current,
                  runId: wsRunId,
                });
                const ev: BridgeWsEvent = execRes.hybridEvent ?? {
                  type: execRes.ok ? 'step_result' : 'error',
                  ok: execRes.ok,
                  error: execRes.error,
                };
                if (ev.type === 'batch_paused') {
                  const idx = chunk.findIndex((c) => c.id === hs.id);
                  const annotated = chunk.slice(idx).map((s) =>
                    s.id === hs.id
                      ? {
                          ...s,
                          approvalToken: ev.approvalToken,
                          approvalExpiresAt: ev.approvalExpiresAt,
                          sensitiveWindow: ev.sensitiveWindow,
                          safetyReason: ev.safetyReason || s.safetyReason,
                        }
                      : s
                  );
                  hybridQueueRef.current = {
                    runId: nextRunId,
                    wsRunId,
                    goal: clean,
                    remaining: [...annotated, ...rest],
                  };
                  setPendingStepId(hs.id);
                  setPhaseSynced('awaiting');
                  setStatusMessage(`Paused for safety: ${ev.safetyReason || 'Confirm this step.'}`);
                  return;
                }
                setStepsSynced((prev) =>
                  prev.map((row) =>
                    row.id === hs.id
                      ? {
                          ...row,
                          status: ev.ok ? 'done' : 'error',
                          resultNote: ev.ok ? ev.summary || 'Completed' : ev.error || 'Failed',
                          elapsedMs: ev.elapsedMs,
                          verification: ev.verification,
                        }
                      : row
                  )
                );
                if (!ev.ok) {
                  if (ev.halted) {
                    bridgeHaltedRef.current = true;
                    setBridgeHalted(true);
                    setPhaseSynced('idle');
                    return;
                  }
                  if (ev.fallbackRecommended) {
                    hybridQueueRef.current = null;
                    setStatusMessage('Direct step failed — switching to Mode 3 Visual Fallback...');
                    await planNextStep(nextRunId, clean, { allowReuseUpload: false });
                    return;
                  }
                  setPhaseSynced('idle');
                  setErrorMessage(ev.error || 'Hybrid step failed.');
                  return;
                }
              }
              await executeQueue(rest);
            };

            // Attach runner helper on queue ref for Approve/Skip handlers
            executeQueueRef.current = executeQueue;
            await executeQueue(directSteps);
            return;
          }
        } catch (hybridErr) {
          if (nextRunId !== runIdRef.current) return;
          if (hybridErr instanceof SkillParameterError) {
            const initialVals: Record<string, string> = {};
            for (const name of hybridErr.missingParameters) {
              initialVals[name] = opts?.variables?.[name] ?? '';
            }
            for (const inv of hybridErr.invalidParameters) {
              initialVals[inv.name] = opts?.variables?.[inv.name] ?? '';
            }
            setSkillParamPrompt({
              goal: clean,
              skillId: hybridErr.matchedSkillId,
              skillName: hybridErr.matchedSkillName || 'Saved skill',
              code: hybridErr.code,
              error: hybridErr.message,
              missingParameters: hybridErr.missingParameters,
              invalidParameters: hybridErr.invalidParameters,
              values: initialVals,
            });
            setActiveSkillName(hybridErr.matchedSkillName || null);
            setLastPlanBadge(
              hybridErr.code === 'PROVIDER_INCOMPATIBLE'
                ? 'Provider incompatible (0 AI calls)'
                : 'Parameters needed (0 AI calls)'
            );
            setStatusMessage(hybridErr.message);
            setEngineMode('idle');
            setPhaseSynced('idle');
            return;
          }
          if (!aiConfigured) {
            setPhaseSynced('idle');
            setErrorMessage(
              hybridErr instanceof Error
                ? hybridErr.message
                : 'No AI API key configured for new tasks. Try "open notepad" or add a key.'
            );
            return;
          }
          // Silently fall through to Mode 3 screenshot visual loop when AI is configured
        } finally {
          if (abortRef.current === controller) {
            abortRef.current = null;
          }
        }
      }

      if (!aiConfigured) {
        setPhaseSynced('idle');
        setErrorMessage('No AI API key is configured. Add one in API Keys & Providers for visual tasks.');
        return;
      }

      await planNextStep(nextRunId, clean, {
        forceApproval: opts?.forceApproval,
        allowReuseUpload: modeRef.current === 'guide',
      });
    },
    [aiConfigured, assistantName, clearTimersAndAbort, onNotify, planNextStep, setPhaseSynced, setStepsSynced]
  );

  const executeQueueRef = useRef<((stepsToRun: HybridPlanStep[]) => Promise<void>) | null>(null);

  const workflowStepToAction = (step: WorkflowStep): DesktopHandsAction => ({
    action: step.action,
    x: step.x,
    y: step.y,
    toX: step.toX,
    toY: step.toY,
    targetLabel: step.targetLabel || '',
    text: step.text,
    pressEnter: step.pressEnter,
    key: step.key,
    keys: step.keys,
    deltaX: step.deltaX,
    deltaY: step.deltaY,
    waitMs: step.waitMs,
    reason: step.reason || step.checkpointHint || '',
    spokenLine: '',
    requiresConfirmation: Boolean(step.requiresConfirmation),
    safetyReason: step.safetyReason,
  });

  const sleepCancellable = useCallback((ms: number, runId: number): Promise<boolean> => {
    if (ms <= 0) return Promise.resolve(runId === runIdRef.current);
    return new Promise((resolve) => {
      autoTimerRef.current = window.setTimeout(() => {
        autoTimerRef.current = null;
        resolve(runId === runIdRef.current);
      }, ms);
    });
  }, []);

  const executeWorkflowStepAndContinue = useCallback(
    async (
      runId: number,
      workflow: SavedWorkflow,
      idx: number,
      stepEntryId: string,
      actionToRun: DesktopHandsAction,
      secretTextOverride?: string
    ) => {
      if (runId !== runIdRef.current) return;
      setPhaseSynced('executing');
      setWorkflowPauseReason(null);
      setErrorMessage(null);
      setStatusMessage(
        `Step ${idx + 1} of ${workflow.steps.length}: ${formatActionLabel(actionToRun)}`
      );
      setStepsSynced((prev) =>
        prev.map((s) => (s.id === stepEntryId ? { ...s, status: 'running' } : s))
      );

      // Keep secret input out of React logs; send only directly to the local bridge
      const payloadAction: DesktopHandsAction =
        secretTextOverride !== undefined
          ? { ...actionToRun, text: secretTextOverride }
          : actionToRun;

      try {
        const execRes = await providerManagerRef.current!.execute({
          type: 'action',
          action: payloadAction,
          taskId: activeTaskIdRef.current,
        });
        const res: BridgeActionResult = execRes.actionResult ?? {
          ok: execRes.ok,
          summary: execRes.summary,
          error: execRes.error,
          halted: execRes.halted,
          failsafe: execRes.failsafe,
        };
        if (runId !== runIdRef.current) return;
        if (!res.ok) {
          const errText = res.error || 'Workflow step failed.';
          setStepsSynced((prev) =>
            prev.map((s) =>
              s.id === stepEntryId ? { ...s, status: 'error', resultNote: errText } : s
            )
          );
          if (res.halted || res.failsafe) {
            bridgeHaltedRef.current = true;
            setBridgeHalted(true);
            activeWorkflowRef.current = null;
            setActiveWorkflow(null);
            setPendingStepId(null);
            setPhaseSynced('idle');
            setErrorMessage(errText);
            onNotify(
              'Workflow stopped',
              res.failsafe ? 'Failsafe triggered at top-left screen corner.' : errText,
              'tertiary'
            );
            return;
          }
          setErrorMessage(errText);
          setPendingStepId(stepEntryId);
          setWorkflowPauseReason('approve');
          setPhaseSynced('awaiting');
          return;
        }

        const note =
          secretTextOverride !== undefined
            ? 'Entered manually'
            : res.summary || 'Completed';
        setStepsSynced((prev) =>
          prev.map((s) =>
            s.id === stepEntryId
              ? {
                  ...s,
                  status: 'done',
                  resultNote: s.resultNote ? `${s.resultNote} · ${note}` : note,
                }
              : s
          )
        );
        setPendingStepId(null);

        if (idx + 1 < workflow.steps.length) {
          const settle = getSettleDelayMs(actionToRun, speedModeRef.current);
          const ok = await sleepCancellable(settle, runId);
          if (!ok) return;
          void runWorkflowStepRef.current(runId, workflow, idx + 1);
        } else {
          activeWorkflowRef.current = null;
          setActiveWorkflow(null);
          setWorkflowPauseReason(null);
          setPhaseSynced('done');
          const doneMsg = `Finished workflow "${workflow.name}" (${workflow.steps.length} steps).`;
          setStatusMessage(doneMsg);
          onNotify('Workflow finished', workflow.name, 'secondary');
          void onIncrementWorkflowRunRef.current(workflow.id);
          onTaskCompletedRef.current?.({
            goal: `Run workflow: ${workflow.name}`,
            outcome: doneMsg,
            stepsSummary: workflow.steps
              .slice(0, 8)
              .map((s) => s.targetLabel || s.action),
          });
        }
      } catch (err) {
        if (runId !== runIdRef.current) return;
        const msg = err instanceof Error ? err.message : 'Could not run step on bridge.';
        setStepsSynced((prev) =>
          prev.map((s) =>
            s.id === stepEntryId ? { ...s, status: 'error', resultNote: msg } : s
          )
        );
        setErrorMessage(msg);
        setPendingStepId(stepEntryId);
        setWorkflowPauseReason('approve');
        setPhaseSynced('awaiting');
      }
    },
    [onNotify, setPhaseSynced, setStepsSynced, sleepCancellable]
  );

  const runWorkflowStep = useCallback(
    async (
      runId: number,
      workflow: SavedWorkflow,
      idx: number,
      opts?: {
        skipVision?: boolean;
        skipDelay?: boolean;
        overrideAction?: DesktopHandsAction;
        retryCount?: number;
      }
    ) => {
      if (runId !== runIdRef.current) return;
      const wfStep = workflow.steps[idx];
      if (!wfStep) return;

      workflowStepIdxRef.current = idx;
      setWorkflowStepIdx(idx);
      setWorkflowPauseReason(null);
      setSensitiveInputDraft('');

      if (!opts?.skipDelay && typeof wfStep.delayMs === 'number' && wfStep.delayMs > 0) {
        const cap =
          speedModeRef.current === 'turbo'
            ? 1500
            : speedModeRef.current === 'fast'
              ? 3000
              : 5000;
        const wait = Math.min(cap, Math.max(0, wfStep.delayMs));
        if (wait > 0) {
          setStatusMessage(
            `Step ${idx + 1} of ${workflow.steps.length}: waiting ${(wait / 1000).toFixed(1)}s…`
          );
          const ok = await sleepCancellable(wait, runId);
          if (!ok) return;
        }
      }

      const action: DesktopHandsAction = opts?.overrideAction
        ? { ...opts.overrideAction }
        : workflowStepToAction(wfStep);
      const cp = workflowCheckpointsRef.current[wfStep.id];
      const shouldVerify =
        verifyWithVisionRef.current &&
        aiConfiguredRef.current &&
        !opts?.skipVision &&
        !opts?.overrideAction &&
        (['click', 'double_click', 'right_click', 'drag'].includes(wfStep.action) ||
          Boolean(wfStep.checkpointHint) ||
          Boolean(cp));

      const stepEntryId = `wf-${runId}-${idx}-${Date.now()}`;
      let resultNote: string | undefined;

      const upsertStep = (status: DesktopHandsStep['status'], note?: string) => {
        setStepsSynced((prev) => {
          const exists = prev.some((s) => s.id === stepEntryId);
          const record: DesktopHandsStep = {
            id: stepEntryId,
            index: idx + 1,
            action,
            status,
            ...(note ? { resultNote: note } : {}),
            timestamp: nowTimeLabel(),
          };
          return exists ? prev.map((s) => (s.id === stepEntryId ? record : s)) : [...prev, record];
        });
      };

      if (shouldVerify) {
        setPhaseSynced('capturing');
        setErrorMessage(null);
        setStatusMessage(
          `Step ${idx + 1} of ${workflow.steps.length}: verifying "${wfStep.targetLabel || wfStep.action}"…`
        );
        let captured: DesktopHandsFrame;
        try {
          captured = await acquireFrame(false, true);
        } catch (err) {
          if (runId !== runIdRef.current) return;
          const msg = err instanceof Error ? err.message : 'Could not capture screen.';
          upsertStep('pending', msg);
          setPendingStepId(stepEntryId);
          setErrorMessage(msg);
          setWorkflowPauseReason('verify_error');
          setPhaseSynced('awaiting');
          return;
        }
        if (runId !== runIdRef.current) return;
        if (captured.halted) {
          bridgeHaltedRef.current = true;
          setBridgeHalted(true);
          activeWorkflowRef.current = null;
          setActiveWorkflow(null);
          setPendingStepId(null);
          setPhaseSynced('idle');
          const haltMsg = captured.haltReason || 'Stopped by global failsafe.';
          setStatusMessage(haltMsg);
          onNotify('Workflow stopped', haltMsg, 'tertiary');
          return;
        }

        setFrame(captured);
        setPhaseSynced('planning');
        const controller = new AbortController();
        abortRef.current = controller;

        try {
          const verifyHeaders = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
          const res = await fetch('/api/jarvis/workflows/verify-step', {
            method: 'POST',
            headers: verifyHeaders,
            credentials: 'include',
            signal: controller.signal,
            body: JSON.stringify({
              workflowName: workflow.name,
              workflowDescription: workflow.description,
              stepIndex: idx,
              totalSteps: workflow.steps.length,
              plannedStep: {
                action: wfStep.action,
                targetLabel: wfStep.targetLabel,
                x: wfStep.x,
                y: wfStep.y,
                toX: wfStep.toX,
                toY: wfStep.toY,
                key: wfStep.key,
                keys: wfStep.keys,
                deltaX: wfStep.deltaX,
                deltaY: wfStep.deltaY,
                checkpointHint: wfStep.checkpointHint,
                reason: wfStep.reason,
                requiresConfirmation: wfStep.requiresConfirmation,
                safetyReason: wfStep.safetyReason,
              },
              imageBase64: captured.base64,
              mimeType: captured.mimeType,
              screenWidth: captured.screenWidth,
              screenHeight: captured.screenHeight,
              imageWidth: captured.width,
              imageHeight: captured.height,
              ...(cp
                ? {
                    checkpointImageBase64: cp.imageBase64,
                    checkpointMimeType: cp.mimeType,
                  }
                : {}),
            }),
          });
          const data = (await res.json().catch(() => ({}))) as {
            verification?: {
              decision?: string;
              x?: number;
              y?: number;
              waitMs?: number;
              reason?: string;
              matchedOnScreen?: boolean;
              requiresConfirmation?: boolean;
              safetyReason?: string;
            };
            error?: string;
          };
          if (runId !== runIdRef.current) return;
          abortRef.current = null;

          if (!res.ok || !data.verification) {
            throw new Error(data.error || `Verification failed (${res.status}).`);
          }
          const v = data.verification;
          if (v.requiresConfirmation) {
            action.requiresConfirmation = true;
            if (v.safetyReason) action.safetyReason = v.safetyReason;
          }
          if (v.decision === 'adjust' && typeof v.x === 'number' && typeof v.y === 'number') {
            action.x = v.x;
            action.y = v.y;
            resultNote = v.reason ? `Adapted position: ${v.reason}` : 'Adapted position';
          } else if (v.decision === 'wait') {
            const retries = opts?.retryCount ?? 0;
            if (retries < 2) {
              const pauseMs = typeof v.waitMs === 'number' ? v.waitMs : 900;
              setStatusMessage(
                `Step ${idx + 1}: ${v.reason || 'waiting for screen to settle'}…`
              );
              const ok = await sleepCancellable(pauseMs, runId);
              if (!ok) return;
              void runWorkflowStepRef.current(runId, workflow, idx, {
                skipDelay: true,
                retryCount: retries + 1,
              });
              return;
            }
            const msg = v.reason || 'Target did not finish loading in time.';
            upsertStep('pending', msg);
            setPendingStepId(stepEntryId);
            setErrorMessage(msg);
            setWorkflowPauseReason('verify_error');
            setPhaseSynced('awaiting');
            return;
          } else if (v.decision === 'skip') {
            upsertStep('skipped', v.reason || 'Already complete on screen');
            if (idx + 1 < workflow.steps.length) {
              void runWorkflowStepRef.current(runId, workflow, idx + 1);
            } else {
              activeWorkflowRef.current = null;
              setActiveWorkflow(null);
              setPhaseSynced('done');
              setStatusMessage(`Finished workflow "${workflow.name}".`);
              onNotify('Workflow finished', workflow.name, 'secondary');
              void onIncrementWorkflowRunRef.current(workflow.id);
            }
            return;
          } else if (v.decision === 'abort') {
            const msg = v.reason || 'Could not safely locate this target on the current screen.';
            upsertStep('pending', msg);
            setPendingStepId(stepEntryId);
            setErrorMessage(msg);
            setWorkflowPauseReason('abort');
            setPhaseSynced('awaiting');
            return;
          } else if (v.decision === 'pause_sensitive') {
            action.requiresConfirmation = true;
            action.safetyReason =
              v.safetyReason || v.reason || 'Sensitive step requires your confirmation.';
          } else if (v.reason) {
            resultNote = v.reason;
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') return;
          if (runId !== runIdRef.current) return;
          abortRef.current = null;
          const msg = err instanceof Error ? err.message : 'Vision verification failed.';
          upsertStep('pending', msg);
          setPendingStepId(stepEntryId);
          setErrorMessage(msg);
          setWorkflowPauseReason('verify_error');
          setPhaseSynced('awaiting');
          return;
        }
      }

      const needsSecretEntry = action.action === 'type_text' && !action.text;
      const mustPause =
        runPolicyRef.current === 'approve' ||
        action.requiresConfirmation ||
        needsSecretEntry;

      if (mustPause) {
        if (needsSecretEntry) {
          action.requiresConfirmation = true;
          action.safetyReason =
            action.safetyReason ||
            'Enter the sensitive text below (it will not be saved) or type it directly on your PC.';
        }
        upsertStep('pending', resultNote);
        setPendingStepId(stepEntryId);
        setWorkflowPauseReason(action.requiresConfirmation ? 'sensitive' : 'approve');
        setPhaseSynced('awaiting');
        setStatusMessage(
          action.requiresConfirmation
            ? 'Paused for sensitive step. Review before continuing.'
            : `Step ${idx + 1} of ${workflow.steps.length}: waiting for approval.`
        );
        return;
      }

      upsertStep('pending', resultNote);
      await executeWorkflowStepAndContinue(runId, workflow, idx, stepEntryId, action);
    },
    [
      acquireFrame,
      executeWorkflowStepAndContinue,
      onNotify,
      setPhaseSynced,
      setStepsSynced,
      sleepCancellable,
    ]
  );

  runWorkflowStepRef.current = runWorkflowStep;

  const startWorkflowReplay = useCallback(
    async (workflow: SavedWorkflow) => {
      if (isRecordingWorkflowRef.current) {
        setErrorMessage('Stop recording before replaying a saved workflow.');
        return;
      }
      if (!workflow.steps || workflow.steps.length === 0) {
        setErrorMessage('This workflow has no steps to run.');
        return;
      }
      setCollapsed(false);
      modeRef.current = 'hands';
      setMode('hands');
      setErrorMessage(null);
      setGoal(workflow.name);

      if (!bridgeConnectedRef.current || !bridgeTokenRef.current) {
        if (autoConnectingRef.current) {
          queuedWorkflowRef.current = workflow;
          setStatusMessage(`Connecting to your PC to run "${workflow.name}"…`);
        } else {
          setErrorMessage('Connect the local Desktop Hands bridge first to replay saved workflows.');
        }
        return;
      }

      clearTimersAndAbort();
      const nextRunId = runIdRef.current + 1;
      runIdRef.current = nextRunId;
      queuedVoiceGoalRef.current = null;
      queuedWorkflowRef.current = null;
      activeGoalRef.current = `workflow:${workflow.id}`;
      activeWorkflowRef.current = workflow;
      setActiveWorkflow(workflow);
      workflowStepIdxRef.current = 0;
      setWorkflowStepIdx(0);
      setWorkflowPauseReason(null);
      setSensitiveInputDraft('');
      setStepsSynced([]);
      setPendingStepId(null);
      setPhaseSynced('capturing');
      setStatusMessage(`Starting workflow "${workflow.name}"…`);

      if (bridgeHaltedRef.current) {
        try {
          await providerManagerRef.current?.resume(activeTaskIdRef.current || 'desktop-task');
          bridgeHaltedRef.current = false;
          setBridgeHalted(false);
        } catch {
          // bridge action/capture will report if still halted
        }
      }

      const loadedCheckpoints = await loadWorkflowCheckpoints(workflow.id);
      if (nextRunId !== runIdRef.current) return;
      workflowCheckpointsRef.current = loadedCheckpoints;

      await runWorkflowStep(nextRunId, workflow, 0);
    },
    [clearTimersAndAbort, runWorkflowStep, setPhaseSynced, setStepsSynced]
  );

  startWorkflowReplayRef.current = startWorkflowReplay;

  startTaskRef.current = startTask;

  // Handle voice/chat-triggered run_desktop_task
  useEffect(() => {
    if (!incomingTask || incomingTask.nonce === lastIncomingNonceRef.current) return;
    lastIncomingNonceRef.current = incomingTask.nonce;

    const normKey = incomingTask.goal.trim().toLowerCase().replace(/\s+/g, ' ');
    const activeKey = activeGoalRef.current.trim().toLowerCase().replace(/\s+/g, ' ');
    const currentlyBusy =
      phaseRef.current === 'capturing' ||
      phaseRef.current === 'planning' ||
      phaseRef.current === 'executing';
    if (
      currentlyBusy &&
      normKey &&
      (normKey === activeKey ||
        (activeRunStartedRef.current.key === normKey &&
          Date.now() - activeRunStartedRef.current.ts < 4000))
    ) {
      return;
    }

    if (isRecordingWorkflowRef.current) {
      setErrorMessage('Stop recording before running a new voice/chat desktop task.');
      return;
    }

    setCollapsed(false);
    if (modeRef.current === 'record' || modeRef.current === 'workflows') {
      modeRef.current = 'hands';
      setMode('hands');
    }
    setGoal(incomingTask.goal);
    setErrorMessage(null);

    const hasBridge = bridgeConnectedRef.current && Boolean(bridgeTokenRef.current);
    const hasDisplay = Boolean(
      displayStreamRef.current?.getVideoTracks().some((t) => t.readyState === 'live')
    );

    if (aiConfigured && (hasBridge || (modeRef.current === 'guide' && hasDisplay))) {
      void startTask(incomingTask.goal);
    } else if (aiConfigured && modeRef.current === 'hands' && autoConnectingRef.current) {
      queuedVoiceGoalRef.current = incomingTask.goal;
      setStatusMessage('Connecting to your PC...');
    } else if (!aiConfigured) {
      setStatusMessage('Goal ready. Add an AI API key in System Setup to run it.');
    } else {
      setStatusMessage(
        'Goal ready. Click Connect Computer for live clicking/typing, or Share Screen for step-by-step guidance.'
      );
    }
  }, [incomingTask, aiConfigured, startTask]);

  // Handle voice/chat-triggered run_saved_workflow
  useEffect(() => {
    if (!incomingWorkflow || incomingWorkflow.nonce === lastIncomingWorkflowNonceRef.current) return;
    lastIncomingWorkflowNonceRef.current = incomingWorkflow.nonce;
    const match = workflowsRef.current.find((w) => w.id === incomingWorkflow.workflowId);
    if (!match) return;
    const currentlyBusy =
      phaseRef.current === 'capturing' ||
      phaseRef.current === 'planning' ||
      phaseRef.current === 'executing';
    if (currentlyBusy && activeWorkflowRef.current?.id === match.id) return;
    void startWorkflowReplay(match);
  }, [incomingWorkflow, startWorkflowReplay]);

  const handleSubmitGoal = (e: FormEvent) => {
    e.preventDefault();
    void startTask(goal);
  };

  const handleApprovePending = (switchToAuto = false) => {
    if (!pendingStep) return;
    if (switchToAuto) {
      updateRunPolicy('auto');
    }
    const wf = activeWorkflowRef.current;
    if (wf) {
      const idx = workflowStepIdxRef.current;
      const isSecretEntry = pendingStep.action.action === 'type_text' && !pendingStep.action.text;
      if (isSecretEntry) {
        const draft = sensitiveInputDraft;
        if (!draft) return;
        setSensitiveInputDraft('');
        void executeWorkflowStepAndContinue(runIdRef.current, wf, idx, pendingStep.id, pendingStep.action, draft);
        return;
      }
      void executeWorkflowStepAndContinue(runIdRef.current, wf, idx, pendingStep.id, pendingStep.action);
      return;
    }
    if (pendingStep.hybridStep && hybridQueueRef.current && executeQueueRef.current) {
      const q = hybridQueueRef.current;
      const updated: HybridPlanStep[] = q.remaining.map((s) => {
        if (s.id !== pendingStep.id) return s;
        const tok = s.approvalToken ?? pendingStep.hybridStep?.approvalToken;
        return {
          ...s,
          // Bridge NEVER trusts `approved: true`; it only accepts a valid bridge-issued `approvalToken`.
          // Local `approved` is purely a UI pass-through gate for non-sensitive "Approve each" steps.
          approved: tok ? undefined : true,
          approvalToken: tok,
          approvalExpiresAt: s.approvalExpiresAt ?? pendingStep.hybridStep?.approvalExpiresAt,
        };
      });
      setPendingStepId(null);
      void executeQueueRef.current(updated);
      return;
    }
    void executeStepsBatch(runIdRef.current, [pendingStep], activeGoalRef.current || goal.trim(), null);
  };

  const handleRetryWorkflowVision = () => {
    const wf = activeWorkflowRef.current;
    if (!wf) return;
    const idx = workflowStepIdxRef.current;
    if (pendingStep) {
      setStepsSynced((prev) => prev.filter((s) => s.id !== pendingStep.id));
      setPendingStepId(null);
    }
    setErrorMessage(null);
    void runWorkflowStep(runIdRef.current, wf, idx, { skipDelay: true });
  };

  const handleRunWorkflowAtRecordedSpot = () => {
    const wf = activeWorkflowRef.current;
    if (!wf || !pendingStep) return;
    const idx = workflowStepIdxRef.current;
    const wfStep = wf.steps[idx];
    if (!wfStep) return;
    const recordedAction = workflowStepToAction(wfStep);
    setErrorMessage(null);
    if (recordedAction.action === 'type_text' && !recordedAction.text) {
      setWorkflowPauseReason('sensitive');
      return;
    }
    void executeWorkflowStepAndContinue(runIdRef.current, wf, idx, pendingStep.id, recordedAction);
  };

  const handleSkipOrNext = () => {
    const wf = activeWorkflowRef.current;
    if (pendingStep) {
      setStepsSynced((prev) =>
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
    if (wf) {
      const nextIdx = workflowStepIdxRef.current + 1;
      setErrorMessage(null);
      setWorkflowPauseReason(null);
      setSensitiveInputDraft('');
      if (nextIdx < wf.steps.length) {
        void runWorkflowStep(runIdRef.current, wf, nextIdx);
      } else {
        activeWorkflowRef.current = null;
        setActiveWorkflow(null);
        setPhaseSynced('done');
        setStatusMessage(`Finished workflow "${wf.name}".`);
        onNotify('Workflow finished', wf.name, 'secondary');
        void onIncrementWorkflowRunRef.current(wf.id);
      }
      return;
    }
    if (pendingStep?.hybridStep && hybridQueueRef.current && executeQueueRef.current) {
      const q = hybridQueueRef.current;
      const rest = q.remaining.filter((s) => s.id !== pendingStep.id);
      void executeQueueRef.current(rest);
      return;
    }
    const runId = runIdRef.current;
    void planNextStep(runId, activeGoalRef.current || goal.trim(), {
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
    activeWorkflowRef.current = null;
    setActiveWorkflow(null);
    setWorkflowPauseReason(null);
    setSensitiveInputDraft('');
    setStepsSynced([]);
    setPendingStepId(null);
    setPhase('idle');
    setErrorMessage(null);
    setStatusMessage(null);
    lastFrameHashRef.current = '';
  };

  const terminalRunCmd = needsCustomOriginFlag
    ? `python3 jarvis_hands_bridge.py --persist-token --allow-origin "${currentOrigin}"`
    : 'python3 jarvis_hands_bridge.py --persist-token';

  const activeAction = pendingStep?.action ?? (steps.length > 0 ? steps[steps.length - 1].action : null);
  const showReticle = Boolean(frame && activeAction && hasCoordinates(activeAction) && activeAction.action !== 'done');
  const reticleColor = activeAction?.requiresConfirmation
    ? '#FFB4AB'
    : phase === 'executing'
      ? '#4FDBC8'
      : '#FFD165';

  const connectionSummary =
    mode !== 'guide'
      ? bridgeConnected
        ? `Connected · ${formatPlatformLabel(bridgePlatform)}${bridgeSize ? ` · ${bridgeSize.w}×${bridgeSize.h}` : ''}${bridgeHalted ? ' · Halted' : ''}`
        : autoConnecting
          ? 'Reconnecting to saved PC...'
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
                    <span>Download Bridge Script (v{REQUIRED_BRIDGE_VERSION})</span>
                  </a>
                  {setupTab === 'windows' && (
                    <>
                      <a
                        href="/api/hands/download/install-hands-startup.bat"
                        download="install-hands-startup.bat"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-secondary/50 text-secondary font-label text-[12px] font-semibold hover:border-secondary transition-colors whitespace-nowrap shrink-0"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          bolt
                        </span>
                        <span>Enable Auto-Start (.bat)</span>
                      </a>
                      <a
                        href="/api/hands/download/start-hands.bat"
                        download="start-hands.bat"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary transition-colors whitespace-nowrap shrink-0"
                      >
                        <span className="material-symbols-outlined text-[16px] text-on-surface-variant" aria-hidden="true">
                          download
                        </span>
                        <span>Manual Launcher (.bat)</span>
                      </a>
                      <a
                        href="/api/hands/download/uninstall-hands-startup.bat"
                        download="uninstall-hands-startup.bat"
                        className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-surface-container-lowest border border-outline-variant text-on-surface-variant font-label text-[12px] font-medium hover:text-error hover:border-error/50 transition-colors whitespace-nowrap shrink-0"
                      >
                        <span>Remove Auto-Start (.bat)</span>
                      </a>
                    </>
                  )}
                  {setupTab === 'mac' && (
                    <>
                      <a
                        href="/api/hands/download/install-hands-startup.command"
                        download="install-hands-startup.command"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-secondary/50 text-secondary font-label text-[12px] font-semibold hover:border-secondary transition-colors whitespace-nowrap shrink-0"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          bolt
                        </span>
                        <span>Enable Auto-Start</span>
                      </a>
                      <a
                        href="/api/hands/download/start-hands.command"
                        download="start-hands.command"
                        className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary transition-colors whitespace-nowrap shrink-0"
                      >
                        <span className="material-symbols-outlined text-[16px] text-on-surface-variant" aria-hidden="true">
                          download
                        </span>
                        <span>Manual Launcher</span>
                      </a>
                    </>
                  )}
                </div>

                {setupTab === 'windows' && (
                  <p className="font-body text-[12px] leading-relaxed text-on-surface-variant">
                    Delete any older <code className="font-mono text-on-surface">jarvis_hands_bridge.py</code> first so your browser does not save a <code className="font-mono text-on-surface">(1)</code> copy. Put both files in the same folder (requires Python 3 from python.org) and double-click{' '}
                    <code className="font-mono text-on-surface">install-hands-startup.bat</code> once. It installs{' '}
                    <code className="font-mono text-on-surface">pyautogui</code>, <code className="font-mono text-on-surface">pillow</code>, and{' '}
                    <code className="font-mono text-on-surface">mss</code>, adds a silent Windows Startup shortcut, starts the helper, and copies your pairing token automatically. Paste it below, check{' '}
                    <strong className="text-on-surface">Remember this PC &amp; auto-connect</strong>, and click Connect.
                  </p>
                )}

                {setupTab === 'mac' && (
                  <p className="font-body text-[12px] leading-relaxed text-on-surface-variant">
                    Delete any older <code className="font-mono text-on-surface">jarvis_hands_bridge.py</code> first, put both files in one folder, and run{' '}
                    <code className="font-mono text-on-surface">chmod +x install-hands-startup.command &amp;&amp; ./install-hands-startup.command</code>{' '}
                    once in Terminal (pass <code className="font-mono text-on-surface">--uninstall</code> to remove later, or use{' '}
                    <code className="font-mono text-on-surface">start-hands.command</code> manually). On macOS, grant{' '}
                    <strong className="text-on-surface">Screen Recording</strong> and{' '}
                    <strong className="text-on-surface">Accessibility</strong> permissions to Terminal / Python in System Settings → Privacy &amp; Security.
                  </p>
                )}

                {(setupTab === 'terminal' || needsCustomOriginFlag) && (
                  <div className="flex flex-col gap-2">
                    {[
                      { key: 'pip', label: 'Install core (required)', cmd: 'pip install pyautogui pillow mss' },
                      { key: 'pip-opt', label: 'Optional Mode 2 (browser + Windows UI)', cmd: 'pip install playwright pywinauto && python -m playwright install chromium' },
                      { key: 'run', label: needsCustomOriginFlag ? 'Run (allows this page origin)' : 'Start Hybrid Engine v2.0', cmd: terminalRunCmd },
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
                  2. Pair your computer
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
                        placeholder="Paste auto-copied token (Ctrl+V)"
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

                <label className="inline-flex items-center gap-2 cursor-pointer select-none w-fit">
                  <input
                    type="checkbox"
                    checked={rememberDevice}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setRememberDevice(checked);
                      if (!checked) {
                        clearSavedBridgeConfig();
                      } else if (bridgeConnectedRef.current && bridgeTokenRef.current.trim()) {
                        writeSavedBridgeConfig(bridgeUrlRef.current, bridgeTokenRef.current);
                      }
                    }}
                    className="w-4 h-4 rounded border-outline-variant accent-primary cursor-pointer"
                  />
                  <span className="font-label text-[12px] font-semibold text-on-surface">
                    Remember bridge URL on this browser
                  </span>
                </label>

                <p className="font-body text-[11px] text-on-surface-variant">
                  {rememberDevice
                    ? 'Only your local bridge URL (localhost/127.0.0.1) is remembered here. For security, your pairing token is kept strictly in browser memory and clears when you refresh.'
                    : 'Your pairing token stays strictly in browser memory and clears when you refresh. The helper listens only on your own computer, never runs shell commands, and stops instantly on Esc or the top-left corner.'}
                </p>

                {bridgeConnected && rememberDevice && !bridgePersistent && (
                  <p className="font-body text-[11px] text-tertiary">
                    Tip: your bridge is using a one-time token that resets on restart. Run Enable Auto-Start (or start with{' '}
                    <code className="font-mono">--persist-token</code>) so auto-reconnect keeps working after a reboot.
                  </p>
                )}

                {bridgeError && (
                  <div
                    role="alert"
                    className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 font-body text-[12px] text-on-error-container"
                  >
                    {bridgeError}
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 flex-wrap pt-1">
                  {bridgeConnected && (
                    <>
                      <button
                        type="button"
                        disabled={rotatingToken || bridgeConnecting}
                        onClick={() => void handleRotateToken()}
                        className="px-3.5 py-2 rounded-lg bg-surface-container-high border border-outline-variant font-label text-[13px] font-semibold text-on-surface hover:border-primary disabled:opacity-60 cursor-pointer whitespace-nowrap shrink-0"
                      >
                        {rotatingToken ? 'Rotating...' : 'Rotate Token'}
                      </button>
                      <button
                        type="button"
                        onClick={handleDisconnectBridge}
                        className="px-4 py-2 rounded-lg bg-surface-container-high border border-outline-variant font-label text-[13px] font-semibold text-error hover:border-error cursor-pointer whitespace-nowrap shrink-0"
                      >
                        {rememberDevice ? 'Forget & Disconnect' : 'Disconnect'}
                      </button>
                    </>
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
      {pendingCloudApproval && (
        <div
          role="alertdialog"
          aria-label="Remote task local approval"
          className="px-6 py-3 bg-primary-container/20 border-b border-primary/40 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <p className="font-title text-[13px] font-semibold text-on-surface">
              Local approval required: {pendingCloudApproval.taskType}
            </p>
            <p className="font-body text-[12px] text-on-surface-variant truncate">
              {pendingCloudApproval.approvalPrompt || 'A remote request wants to run on this connected device.'}
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => {
                const fn = pendingCloudApprovalRef.current;
                pendingCloudApprovalRef.current = null;
                setPendingCloudApproval(null);
                fn?.(false);
              }}
              className="px-3 py-1.5 rounded-lg border border-outline-variant text-[12px] font-medium text-on-surface hover:bg-surface-container-high"
            >
              Deny
            </button>
            <button
              type="button"
              onClick={() => {
                const fn = pendingCloudApprovalRef.current;
                pendingCloudApprovalRef.current = null;
                setPendingCloudApproval(null);
                fn?.(true);
              }}
              className="px-3 py-1.5 rounded-lg bg-primary text-on-primary text-[12px] font-medium hover:opacity-90"
            >
              Approve locally
            </button>
          </div>
        </div>
      )}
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
              disabled={isRecordingWorkflow}
              title={isRecordingWorkflow ? 'Stop recording first' : undefined}
              onClick={() => {
                setMode('hands');
                setErrorMessage(null);
              }}
              className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap shrink-0 ${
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
              disabled={isRecordingWorkflow}
              title={isRecordingWorkflow ? 'Stop recording first' : undefined}
              onClick={() => {
                setMode('guide');
                setErrorMessage(null);
              }}
              className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap shrink-0 ${
                mode === 'guide'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              Screen Guide
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'record'}
              onClick={() => {
                setMode('record');
                setErrorMessage(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer whitespace-nowrap shrink-0 ${
                mode === 'record'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {isRecordingWorkflow && (
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-error animate-pulse" aria-hidden="true" />
              )}
              Record
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'workflows'}
              disabled={isRecordingWorkflow}
              title={isRecordingWorkflow ? 'Stop recording first' : undefined}
              onClick={() => {
                setMode('workflows');
                setErrorMessage(null);
              }}
              className={`px-3 py-1.5 rounded-md font-label text-[12px] font-semibold transition-colors cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap shrink-0 tabular-nums ${
                mode === 'workflows'
                  ? 'bg-surface-container-high text-primary'
                  : 'text-on-surface-variant hover:text-on-surface'
              }`}
            >
              {workflows.length > 0 ? `Workflows (${workflows.length})` : 'Workflows'}
            </button>
          </div>

          {mode !== 'guide' ? (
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
              <span>
                {bridgeConnected ? 'Bridge Connected' : autoConnecting ? 'Reconnecting...' : 'Connect Computer'}
              </span>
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

      {!hideEmbeddedDevicesBar && <CloudDevicesBar />}

      {!collapsed && mode === 'record' && (
        <DesktopHandsRecordView
          bridgeConnected={bridgeConnected}
          bridgeSupportsRecording={bridgeSupportsRecording}
          bridgeVersion={bridgeVersion}
          bridgePlatform={bridgePlatform}
          bridgeUrl={bridgeUrl}
          bridgeToken={bridgeToken}
          aiConfigured={aiConfigured}
          onOpenSetup={() => {
            setBridgeError(null);
            setSetupOpen(true);
          }}
          editingWorkflow={editingWorkflow}
          onClearEditing={() => setEditingWorkflow(null)}
          onSaveWorkflow={onSaveWorkflow}
          onUpdateWorkflow={onUpdateWorkflow}
          onSwitchToWorkflows={() => setMode('workflows')}
          onSkillSaved={() => setSkillsRefreshKey((k) => k + 1)}
          onNotify={onNotify}
          onRecordingActiveChange={setIsRecordingWorkflow}
        />
      )}

      {!collapsed && mode === 'workflows' && (
        <div className="p-4 space-y-4">
          <DesktopHandsSkillsLibrary
            legacyWorkflows={workflows}
            refreshKey={skillsRefreshKey}
            onRunSkillGoal={(skillGoal, variables, skillId) => {
              setGoal(skillGoal);
              setMode('hands');
              void startTask(skillGoal, { variables, skillId });
            }}
            onNotify={onNotify}
          />
          <DesktopHandsWorkflowsView
            workflows={workflows}
            isBusy={isBusy}
            bridgeConnected={bridgeConnected}
            onRunWorkflow={(wf) => void startWorkflowReplay(wf)}
            onEditWorkflow={(wf) => {
              setEditingWorkflow(wf);
              setMode('record');
            }}
            onDeleteWorkflow={onDeleteWorkflow}
            onRecordNew={() => {
              setEditingWorkflow(null);
              setMode('record');
            }}
          />
        </div>
      )}

      {!collapsed && (mode === 'hands' || mode === 'guide') && (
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
                        ? 'Install the tiny local helper once, paste its pairing token, and enable Remember this PC so it reconnects automatically—pausing only for sensitive actions.'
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
              <div className="flex items-center gap-2 flex-wrap font-mono text-[11px] tabular-nums">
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
                          Target {Math.round((activeAction.x / 1000) * Math.max(1, frame.screenWidth - 1))},{' '}
                          {Math.round((activeAction.y / 1000) * Math.max(1, frame.screenHeight - 1))}
                        </span>
                      </>
                    )}
                    {mode === 'hands' && (
                      <>
                        <span aria-hidden="true">·</span>
                        <span>{bridgeGlobalEsc ? 'Esc anywhere or (0,0) stops' : 'Esc or (0,0) stops'}</span>
                      </>
                    )}
                  </>
                ) : (
                  <span>Failsafe: press Esc anywhere or slam mouse to top-left corner to stop</span>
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
              <div className="flex flex-col gap-2 border-t border-outline-variant pt-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div
                      role="group"
                      aria-label="Approval setting"
                      className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-surface-container-lowest border border-outline-variant"
                    >
                      <button
                        type="button"
                        aria-pressed={runPolicy === 'auto'}
                        onClick={() => updateRunPolicy('auto')}
                        className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                          runPolicy === 'auto'
                            ? 'bg-surface-container-high text-secondary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        Auto-run
                      </button>
                      <button
                        type="button"
                        aria-pressed={runPolicy === 'approve'}
                        onClick={() => updateRunPolicy('approve')}
                        className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                          runPolicy === 'approve'
                            ? 'bg-surface-container-high text-primary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        Approve each
                      </button>
                    </div>

                    <div
                      role="group"
                      aria-label="Planning speed"
                      className="inline-flex items-center gap-1 p-0.5 rounded-lg bg-surface-container-lowest border border-outline-variant"
                    >
                      <button
                        type="button"
                        aria-pressed={speedMode === 'turbo'}
                        onClick={() => updateSpeedMode('turbo')}
                        className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                          speedMode === 'turbo'
                            ? 'bg-surface-container-high text-primary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        Turbo
                      </button>
                      <button
                        type="button"
                        aria-pressed={speedMode === 'fast'}
                        onClick={() => updateSpeedMode('fast')}
                        className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                          speedMode === 'fast'
                            ? 'bg-surface-container-high text-primary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        Fast
                      </button>
                      <button
                        type="button"
                        aria-pressed={speedMode === 'precise'}
                        onClick={() => updateSpeedMode('precise')}
                        className={`px-2.5 py-1 rounded-md font-label text-[11px] font-semibold cursor-pointer whitespace-nowrap ${
                          speedMode === 'precise'
                            ? 'bg-surface-container-high text-primary'
                            : 'text-on-surface-variant hover:text-on-surface'
                        }`}
                      >
                        Precise
                      </button>
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-1.5 font-mono text-[11px] text-on-surface-variant">
                    <span>Max</span>
                    <select
                      aria-label="Maximum steps"
                      value={maxSteps}
                      onChange={(e) => setMaxSteps(Number(e.target.value))}
                      className="rounded-md bg-surface-container border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
                    >
                      <option value={3}>3 steps</option>
                      <option value={6}>6 steps</option>
                      <option value={12}>12 steps</option>
                      <option value={25}>25 steps</option>
                    </select>
                  </label>
                </div>

                {(activeWorkflow || workflows.length > 0) && (
                  <label className="inline-flex items-center gap-1.5 text-[11px] text-on-surface-variant cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={verifyWithVision}
                      onChange={(e) => setVerifyWithVision(e.target.checked)}
                      className="accent-primary cursor-pointer"
                    />
                    Verify workflow steps with vision (adapts if windows move)
                  </label>
                )}

                {bridgeConnected && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] font-mono text-on-surface-variant pt-0.5">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container border border-outline-variant text-secondary">
                      <span className="material-symbols-outlined text-[13px]" aria-hidden="true">terminal</span>
                      M1 System
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container border border-outline-variant ${
                        bridgeModes?.browser ? 'text-secondary' : 'text-on-surface-variant'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[13px]" aria-hidden="true">language</span>
                      M2 Browser {bridgeModes?.browser ? 'On' : 'Optional'}
                    </span>
                    <span
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container border border-outline-variant ${
                        bridgeModes?.uia ? 'text-secondary' : 'text-on-surface-variant'
                      }`}
                    >
                      <span className="material-symbols-outlined text-[13px]" aria-hidden="true">web_asset</span>
                      M2 UI {bridgeModes?.uia ? 'On' : 'Optional'}
                    </span>
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container border border-outline-variant text-primary">
                      <span className="material-symbols-outlined text-[13px]" aria-hidden="true">visibility</span>
                      M3 Vision
                    </span>
                    {wsConnected && (
                      <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-surface-container border border-secondary/40 text-secondary">
                        <span className="material-symbols-outlined text-[13px]" aria-hidden="true">bolt</span>
                        WS Live
                      </span>
                    )}
                  </div>
                )}

                {bridgeConnected && bridgeVersion !== REQUIRED_BRIDGE_VERSION && (
                  <p className="font-body text-[11px] text-on-surface-variant">
                    Update tip: re-download{' '}
                    <a
                      href="/api/hands/download/jarvis_hands_bridge.py"
                      download="jarvis_hands_bridge.py"
                      className="text-primary underline"
                    >
                      jarvis_hands_bridge.py
                    </a>{' '}
                    (v{REQUIRED_BRIDGE_VERSION}) and restart it for the 3-mode Hybrid Engine (Direct OS + Playwright/pywinauto + Vision fallback), live WebSocket Action Log, Teach Once recording, DPI scaling, and global Esc stop.
                  </p>
                )}
              </div>
            )}

            {activeWorkflow && (
              <div className="rounded-lg bg-surface-container border border-secondary/40 px-3 py-2 flex items-center justify-between gap-2 text-[12px]">
                <span className="font-medium text-on-surface truncate">
                  Replaying: {activeWorkflow.name}
                </span>
                <span className="font-mono text-[11px] text-secondary tabular-nums shrink-0">
                  Step {Math.min(workflowStepIdx + 1, activeWorkflow.steps.length)} of {activeWorkflow.steps.length}
                </span>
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
                      Step {pendingStep.index} of {activeWorkflow ? activeWorkflow.steps.length : maxSteps} ·{' '}
                      {mode === 'guide'
                        ? 'Your turn'
                        : activeWorkflow
                          ? 'Workflow step'
                          : activeSkillName
                            ? `Learned skill: ${activeSkillName}`
                            : 'Next action'}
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

                {activeWorkflow &&
                  pendingStep.action.action === 'type_text' &&
                  !pendingStep.action.text &&
                  workflowPauseReason !== 'verify_error' &&
                  workflowPauseReason !== 'abort' && (
                    <div className="flex flex-col gap-1.5">
                      <input
                        type="password"
                        autoComplete="off"
                        value={sensitiveInputDraft}
                        onChange={(e) => setSensitiveInputDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && sensitiveInputDraft) {
                            e.preventDefault();
                            handleApprovePending(false);
                          }
                        }}
                        placeholder="Enter directly on your PC, or type here once (never saved)"
                        aria-label="Sensitive text for this step"
                        className="w-full h-9 rounded-md bg-surface-container-lowest border border-outline-variant px-2.5 text-[12px] text-on-surface focus:outline-none focus:border-primary"
                      />
                    </div>
                  )}

                {pendingStep.action.requiresConfirmation && (
                  <p className="font-body text-[12px] text-error">
                    Safety check: {pendingStep.action.safetyReason || 'Confirm this sensitive step before running.'}
                  </p>
                )}

                {phase === 'awaiting' && (
                  <div className="flex items-center gap-2 flex-wrap pt-0.5">
                    {mode === 'hands' &&
                    activeWorkflow &&
                    (workflowPauseReason === 'verify_error' || workflowPauseReason === 'abort') ? (
                      <>
                        <button
                          type="button"
                          onClick={handleRetryWorkflowVision}
                          className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                        >
                          Retry Vision
                        </button>
                        <button
                          type="button"
                          onClick={handleRunWorkflowAtRecordedSpot}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary cursor-pointer whitespace-nowrap"
                        >
                          Run at Recorded Spot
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
                          onClick={() => handleStop('Workflow stopped by user.')}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant font-label text-[12px] font-semibold hover:text-error cursor-pointer whitespace-nowrap"
                        >
                          Stop
                        </button>
                      </>
                    ) : mode === 'hands' &&
                      activeWorkflow &&
                      pendingStep.action.action === 'type_text' &&
                      !pendingStep.action.text ? (
                      <>
                        <button
                          type="button"
                          disabled={!sensitiveInputDraft}
                          onClick={() => handleApprovePending(false)}
                          className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-45 cursor-pointer whitespace-nowrap"
                        >
                          Type &amp; Continue
                        </button>
                        <button
                          type="button"
                          onClick={handleSkipOrNext}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary cursor-pointer whitespace-nowrap"
                        >
                          I Typed It — Next
                        </button>
                        <button
                          type="button"
                          onClick={() => handleStop('Workflow stopped by user.')}
                          className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-outline-variant text-on-surface-variant font-label text-[12px] font-semibold hover:text-error cursor-pointer whitespace-nowrap"
                        >
                          Stop
                        </button>
                      </>
                    ) : mode === 'hands' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => handleApprovePending(false)}
                          className="px-3.5 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                        >
                          Approve &amp; Run
                        </button>
                        {runPolicy === 'approve' && !pendingStep.action.requiresConfirmation && (
                          <button
                            type="button"
                            onClick={() => handleApprovePending(true)}
                            className="px-3 py-1.5 rounded-lg bg-surface-container-high border border-secondary/50 text-secondary font-label text-[12px] font-semibold hover:border-secondary cursor-pointer whitespace-nowrap"
                          >
                            Run &amp; Auto
                          </button>
                        )}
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

            {(statusMessage || lastPlanBadge || saveSkillCandidate || ambiguousSkills.length > 0 || skillParamPrompt) && !errorMessage && !pendingStep && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  {statusMessage && (
                    <p className="font-body text-[12px] text-on-surface-variant">
                      {statusMessage}
                    </p>
                  )}
                  {lastPlanBadge && (
                    <span className="font-mono text-[10px] px-2 py-0.5 rounded bg-surface-container border border-outline-variant text-secondary shrink-0">
                      {lastPlanBadge}
                    </span>
                  )}
                </div>

                {skillParamPrompt && (
                  <div className="rounded-lg bg-surface-container border border-primary/40 px-3 py-2.5 space-y-2.5">
                    <div className="flex items-start justify-between gap-2 flex-wrap">
                      <div className="space-y-0.5">
                        <span className="font-label text-[11px] font-semibold text-on-surface block">
                          Matched skill: {skillParamPrompt.skillName}
                        </span>
                        <p className="font-body text-[11px] text-on-surface-variant">
                          {skillParamPrompt.error}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSkillParamPrompt(null)}
                        className="px-2 py-0.5 text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>

                    {skillParamPrompt.invalidParameters.length > 0 && (
                      <div className="rounded border border-error/40 bg-error-container/30 px-2.5 py-1.5 space-y-0.5">
                        {skillParamPrompt.invalidParameters.map((inv) => (
                          <p key={inv.name} className="font-mono text-[10px] text-error">
                            {inv.name}: {inv.reason}
                          </p>
                        ))}
                      </div>
                    )}

                    {skillParamPrompt.code !== 'PROVIDER_INCOMPATIBLE' &&
                      skillParamPrompt.code !== 'INVALID_STEP' &&
                      skillParamPrompt.code !== 'INVALID_PRECONDITION' && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          {Array.from(
                            new Set([
                              ...skillParamPrompt.missingParameters,
                              ...skillParamPrompt.invalidParameters.map((i) => i.name),
                            ])
                          ).map((paramName) => (
                            <label key={paramName} className="flex flex-col gap-1">
                              <span className="font-mono text-[10px] text-on-surface-variant">
                                {paramName}
                              </span>
                              <input
                                type="text"
                                autoComplete="off"
                                value={skillParamPrompt.values[paramName] ?? ''}
                                onChange={(e) => {
                                  const nextVal = e.target.value;
                                  setSkillParamPrompt((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          values: { ...prev.values, [paramName]: nextVal },
                                        }
                                      : null
                                  );
                                }}
                                placeholder={`Enter value for ${paramName}`}
                                className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
                              />
                            </label>
                          ))}
                        </div>
                      )}

                    <div className="flex items-center justify-end gap-2 flex-wrap">
                      {aiConfigured && (
                        <button
                          type="button"
                          onClick={() => {
                            const fallbackGoal = skillParamPrompt.goal;
                            setSkillParamPrompt(null);
                            void startTask(fallbackGoal, { skipSkillMatch: true });
                          }}
                          className="px-2.5 py-1 rounded-md border border-outline-variant bg-surface-container-lowest hover:border-primary font-label text-[11px] text-on-surface cursor-pointer whitespace-nowrap"
                        >
                          Plan with AI instead
                        </button>
                      )}
                      {skillParamPrompt.code !== 'PROVIDER_INCOMPATIBLE' &&
                        skillParamPrompt.code !== 'INVALID_STEP' &&
                        skillParamPrompt.code !== 'INVALID_PRECONDITION' && (
                          <button
                            type="button"
                            onClick={() => {
                              const current = skillParamPrompt;
                              setSkillParamPrompt(null);
                              void startTask(current.goal, {
                                skillId: current.skillId,
                                variables: current.values,
                              });
                            }}
                            className="px-3 py-1 rounded-md bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                          >
                            Run Skill (0 AI calls)
                          </button>
                        )}
                    </div>
                  </div>
                )}

                {ambiguousSkills.length >= 2 && (
                  <div className="rounded-lg bg-surface-container border border-tertiary/40 px-3 py-2 space-y-2">
                    <span className="font-label text-[11px] font-semibold text-tertiary block">
                      Multiple saved skills match — pick one to run locally (0 AI calls):
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {ambiguousSkills.map((cand) => (
                        <button
                          key={cand.id}
                          type="button"
                          onClick={() => {
                            const runGoal = goal.trim() || cand.triggers[0] || cand.name;
                            setAmbiguousSkills([]);
                            void startTask(runGoal, { skillId: cand.id });
                          }}
                          className="px-2.5 py-1 rounded-md border border-outline-variant bg-surface-container-lowest hover:border-primary font-label text-[11px] text-on-surface cursor-pointer"
                        >
                          {cand.name}{' '}
                          <span className="font-mono text-[10px] text-on-surface-variant">
                            ({Math.round(cand.confidence * 100)}%)
                          </span>
                        </button>
                      ))}
                      {aiConfigured && (
                        <button
                          type="button"
                          onClick={() => {
                            const runGoal = goal.trim();
                            setAmbiguousSkills([]);
                            if (runGoal) void startTask(runGoal, { skipSkillMatch: true });
                          }}
                          className="px-2.5 py-1 rounded-md border border-outline-variant bg-surface-container-lowest hover:border-primary font-label text-[11px] text-on-surface cursor-pointer"
                        >
                          Plan with AI instead
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setAmbiguousSkills([])}
                        className="px-2 py-1 text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                  </div>
                )}

                {saveSkillCandidate && (
                  <div className="rounded-lg bg-surface-container border border-primary/30 px-3 py-2.5 space-y-2.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="font-body text-[11px] text-on-surface-variant">
                        {saveSkillCandidate.saved
                          ? 'Saved as an AI-compiled skill — future matching runs use 0 AI calls.'
                          : 'Task verified complete. Save as a reusable zero-AI skill?'}
                      </span>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {!saveSkillCandidate.saved && !saveSkillCandidate.configOpen && (
                          <button
                            type="button"
                            onClick={() =>
                              setSaveSkillCandidate((prev) =>
                                prev ? { ...prev, configOpen: true, overwritePrompt: null } : null
                              )
                            }
                            className="px-2.5 py-1 rounded-md bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
                          >
                            Save as Skill
                          </button>
                        )}
                        {saveSkillCandidate.saved && (
                          <span className="px-2 py-0.5 rounded bg-secondary/15 border border-secondary/40 font-mono text-[10px] text-secondary">
                            Saved
                          </span>
                        )}
                      </div>
                    </div>

                    {saveSkillCandidate.configOpen && !saveSkillCandidate.saved && (
                      <div className="space-y-2 border-t border-outline-variant/60 pt-2">
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            maxLength={80}
                            value={saveSkillCandidate.name}
                            onChange={(e) =>
                              setSaveSkillCandidate((prev) =>
                                prev ? { ...prev, name: e.target.value, overwritePrompt: null } : null
                              )
                            }
                            placeholder="Skill name (e.g. YouTube Search)"
                            className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 text-[11px] text-on-surface focus:outline-none focus:border-primary"
                          />
                          <input
                            type="text"
                            maxLength={220}
                            value={saveSkillCandidate.description}
                            onChange={(e) =>
                              setSaveSkillCandidate((prev) =>
                                prev ? { ...prev, description: e.target.value } : null
                              )
                            }
                            placeholder="Description (optional)"
                            className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 text-[11px] text-on-surface focus:outline-none focus:border-primary"
                          />
                        </div>
                        <input
                          type="text"
                          value={saveSkillCandidate.triggersText}
                          onChange={(e) =>
                            setSaveSkillCandidate((prev) =>
                              prev ? { ...prev, triggersText: e.target.value } : null
                            )
                          }
                          placeholder='Trigger phrases, comma-separated (supports {{topic}}, {{url}}, {{filename}})'
                          className="w-full rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
                        />
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            type="text"
                            value={saveSkillCandidate.aliasesText}
                            onChange={(e) =>
                              setSaveSkillCandidate((prev) =>
                                prev ? { ...prev, aliasesText: e.target.value } : null
                              )
                            }
                            placeholder="Aliases, comma-separated (optional)"
                            className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
                          />
                          <input
                            type="text"
                            value={saveSkillCandidate.variablesText}
                            onChange={(e) =>
                              setSaveSkillCandidate((prev) =>
                                prev ? { ...prev, variablesText: e.target.value } : null
                              )
                            }
                            placeholder="Variables, comma-separated (e.g. topic, url)"
                            className="rounded bg-surface-container-lowest border border-outline-variant px-2 py-1 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
                          />
                        </div>
                        {saveSkillCandidate.suggestedParams && saveSkillCandidate.suggestedParams.length > 0 && (
                          <div className="rounded border border-outline-variant bg-surface-container-lowest px-2.5 py-1.5 space-y-1">
                            <span className="font-mono text-[10px] text-on-surface-variant block">
                              Suggested parameters (replace fixed values with &#123;&#123;name&#125;&#125; in triggers/steps):
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {saveSkillCandidate.suggestedParams.map((sp) => (
                                <span
                                  key={`${sp.stepIndex}-${sp.field}-${sp.name}`}
                                  className="px-2 py-0.5 rounded bg-surface-container border border-outline-variant font-mono text-[10px] text-on-surface"
                                >
                                  &#123;&#123;{sp.name}&#125;&#125; ({sp.field}: {sp.currentValue.slice(0, 28)})
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                        {saveSkillCandidate.overwritePrompt && (
                          <div className="rounded border border-tertiary/50 bg-tertiary/10 px-2.5 py-1.5 text-[11px] text-tertiary">
                            {saveSkillCandidate.overwritePrompt}
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-1.5 flex-wrap">
                          <button
                            type="button"
                            disabled={Boolean(saveSkillCandidate.suggesting)}
                            onClick={() => {
                              const cand = saveSkillCandidate;
                              if (!cand || cand.suggesting) return;
                              setSaveSkillCandidate({ ...cand, suggesting: true });
                              void suggestSkillParams(cand.steps)
                                .then((suggestions) => {
                                  const existingVars = cand.variablesText
                                    .split(',')
                                    .map((v) => v.trim())
                                    .filter(Boolean);
                                  const merged = Array.from(
                                    new Set([...existingVars, ...suggestions.map((s) => s.name)])
                                  );
                                  setSaveSkillCandidate((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          suggesting: false,
                                          suggestedParams: suggestions,
                                          variablesText: merged.join(', '),
                                        }
                                      : null
                                  );
                                })
                                .catch(() => {
                                  setSaveSkillCandidate((prev) =>
                                    prev ? { ...prev, suggesting: false } : null
                                  );
                                });
                            }}
                            className="px-2 py-1 rounded border border-outline-variant bg-surface-container-lowest hover:border-primary font-label text-[11px] text-on-surface disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            {saveSkillCandidate.suggesting ? 'Detecting...' : 'Suggest Params'}
                          </button>
                          <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              setSaveSkillCandidate((prev) =>
                                prev ? { ...prev, configOpen: false, overwritePrompt: null } : null
                              )
                            }
                            className="px-2 py-1 rounded text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
                          >
                            Cancel
                          </button>
                          <button
                            type="button"
                            disabled={saveSkillCandidate.saving || !saveSkillCandidate.name.trim()}
                            onClick={() => {
                              const cand = saveSkillCandidate;
                              if (!cand || cand.saved || cand.saving) return;
                              const shouldOverwrite = Boolean(cand.overwritePrompt);
                              const triggers = cand.triggersText
                                .split(',')
                                .map((t) => t.trim())
                                .filter(Boolean);
                              const aliases = cand.aliasesText
                                .split(',')
                                .map((a) => a.trim())
                                .filter(Boolean);
                              const variables = cand.variablesText
                                .split(',')
                                .map((v) => v.trim().replace(/[{}]/g, ''))
                                .filter((v) => /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(v))
                                .map((v) => ({ name: v, required: true, type: 'text' as const }));
                              setSaveSkillCandidate({ ...cand, saving: true });
                              void saveCompiledSkill({
                                name: cand.name.trim().slice(0, 80),
                                triggers: triggers.length > 0 ? triggers : [cand.name.trim()],
                                aliases,
                                description: cand.description.trim() || `Compiled skill for: ${cand.goal}`,
                                variables,
                                strategy: cand.strategy,
                                steps: cand.steps,
                                source: 'ai_compiled',
                                overwrite: shouldOverwrite,
                                verifiedExecution: true,
                                userApproved: true,
                              })
                                .then((saved) => {
                                  setSaveSkillCandidate({
                                    ...cand,
                                    saved: true,
                                    saving: false,
                                    configOpen: false,
                                    overwritePrompt: null,
                                  });
                                  setSkillsRefreshKey((k) => k + 1);
                                  setLastPlanBadge(`Skill saved: ${saved.name} (0 AI calls)`);
                                  onNotify('Skill saved', `Future runs of "${saved.name}" use zero AI calls.`, 'secondary');
                                })
                                .catch((err) => {
                                  if (err instanceof SkillConflictError) {
                                    setSaveSkillCandidate({
                                      ...cand,
                                      saving: false,
                                      overwritePrompt: `${err.message} Click "Overwrite Skill" to replace it.`,
                                    });
                                    return;
                                  }
                                  setSaveSkillCandidate({ ...cand, saving: false });
                                  setErrorMessage(err instanceof Error ? err.message : 'Could not save skill.');
                                });
                            }}
                            className="px-3 py-1 rounded-md bg-primary text-on-primary font-label text-[11px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer whitespace-nowrap"
                          >
                            {saveSkillCandidate.saving
                              ? 'Saving...'
                              : saveSkillCandidate.overwritePrompt
                                ? 'Overwrite Skill'
                                : 'Confirm Save'}
                          </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <BrowserCdpSection
              activeTaskId={browserTaskState?.taskId}
              activeTaskLabel={browserTaskState?.label}
              activeProgressPct={browserTaskState?.progressPct}
              onStatusChange={setBrowserCdpStatus}
            />

            <PerceptionStatusStrip
              activeWindowFallback={activeWindowTitle}
              activeTabFallback={browserCdpStatus?.activeTabTitle || browserCdpStatus?.activeTabUrl}
            />

            {/* Execution Mode & Measured Telemetry Dashboard */}
            {(engineMode !== 'idle' || runTelemetry || activeWindowTitle) && (
              <div className="rounded-lg border border-outline-variant bg-surface-container/60 px-2.5 py-2 flex flex-wrap items-center justify-between gap-2 font-mono text-[10px]">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`uppercase font-semibold px-1.5 py-0.5 rounded border ${
                      isRecordingWorkflow || engineMode === 'learning'
                        ? 'border-tertiary/50 text-tertiary bg-tertiary/10'
                        : engineMode === 'completed'
                          ? 'border-secondary/50 text-secondary bg-secondary/10'
                          : engineMode === 'failed' || engineMode === 'stopped'
                            ? 'border-error/50 text-error bg-error/10'
                            : 'border-primary/40 text-primary bg-primary/10'
                    }`}
                  >
                    {isRecordingWorkflow ? 'learning' : engineMode}
                  </span>
                  {activeWindowTitle && (
                    <span className="text-on-surface-variant truncate max-w-[160px]" title={activeWindowTitle}>
                      Win: {activeWindowTitle}
                    </span>
                  )}
                </div>
                {runTelemetry && (
                  <div className="flex flex-wrap items-center gap-2.5 text-on-surface-variant tabular-nums">
                    <span>AI: {runTelemetry.aiCalls ?? 0}</span>
                    {(runTelemetry.recoveryAttempts ?? 0) > 0 && (
                      <span className="text-tertiary">Retry: {runTelemetry.recoveryAttempts}</span>
                    )}
                    <span>Intent {Math.round(runTelemetry.intentMs)}ms</span>
                    <span>Lookup {Math.round(runTelemetry.skillLookupMs)}ms</span>
                    {runTelemetry.aiPlanMs > 0 && <span>Plan {Math.round(runTelemetry.aiPlanMs)}ms</span>}
                    <span>Compile {Math.round(runTelemetry.compileMs)}ms</span>
                    {typeof runTelemetry.dispatchMs === 'number' && runTelemetry.dispatchMs > 0 && (
                      <span>Exec {Math.round(runTelemetry.dispatchMs)}ms</span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Action timeline */}
            <div className="flex-1 flex flex-col gap-2 border-t border-outline-variant pt-3 min-h-[110px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-label text-[12px] font-semibold text-on-surface">
                  Action Log
                </span>
                <div className="flex items-center gap-3 font-mono text-[11px] tabular-nums">
                  <span className="text-on-surface-variant">
                    {steps.length} / {activeWorkflow ? activeWorkflow.steps.length : maxSteps}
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
                          <div className="font-body text-[12px] font-medium text-on-surface flex items-center gap-1.5 flex-wrap">
                            <span className="font-mono text-[11px] text-on-surface-variant tabular-nums">
                              {String(step.index).padStart(2, '0')}.
                            </span>
                            {step.mode && (
                              <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-surface-container border border-outline-variant text-primary shrink-0">
                                {formatModeLabel(step.mode)}
                              </span>
                            )}
                            <span className="truncate">{formatActionLabel(step.action)}</span>
                            {typeof step.elapsedMs === 'number' && (
                              <span className="font-mono text-[10px] text-on-surface-variant tabular-nums shrink-0">
                                {step.elapsedMs}ms
                              </span>
                            )}
                          </div>
                          {(() => {
                            const note = (step.resultNote || '').trim();
                            const reason = (step.action.reason || '').trim();
                            const detail =
                              note && reason && note.toLowerCase() !== reason.toLowerCase() && note !== 'Completed'
                                ? `${note} · ${reason}`
                                : note && note !== 'Completed'
                                  ? note
                                  : reason || note;
                            return detail ? (
                              <p className="font-body text-[11px] text-on-surface-variant line-clamp-2 mt-0.5">
                                {detail}
                              </p>
                            ) : null;
                          })()}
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
