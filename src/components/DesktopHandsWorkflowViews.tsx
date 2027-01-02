import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  formatPlatformLabel,
  getBridgeRecordingStatus,
  REQUIRED_BRIDGE_VERSION,
  saveSkillFromRecording,
  SkillConflictError,
  startBridgeRecording,
  stopBridgeRecording,
} from '../lib/desktopHands';
import { getWebAuthHeaders } from '../lib/firebase';
import { cleanWorkflowStepForStorage } from '../lib/memory';
import {
  loadWorkflowCheckpoints,
  saveWorkflowCheckpoints,
} from '../lib/workflowCheckpoints';
import type {
  RecordedCheckpoint,
  RecordedRawEvent,
  SavedWorkflow,
  SkillVariableDef,
  WorkflowStep,
  WorkflowStepActionType,
} from '../types/jarvis';

export type EditableWorkflowStep = WorkflowStep & {
  checkpointId?: string;
};

export type CheckpointMap = Record<
  string,
  { imageBase64: string; mimeType: string; width?: number; height?: number }
>;

type RecordStage = 'setup' | 'recording' | 'review' | 'editor';

interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: { resultIndex: number; results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal?: boolean }> }) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
}

const ACTION_OPTIONS: Array<{ value: WorkflowStepActionType; label: string }> = [
  { value: 'click', label: 'Click' },
  { value: 'double_click', label: 'Double-click' },
  { value: 'right_click', label: 'Right-click' },
  { value: 'type_text', label: 'Type text' },
  { value: 'press_key', label: 'Press key' },
  { value: 'hotkey', label: 'Shortcut (hotkey)' },
  { value: 'scroll', label: 'Scroll' },
  { value: 'wait', label: 'Wait' },
  { value: 'move', label: 'Move cursor' },
  { value: 'drag', label: 'Drag' },
];

function formatDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

function defaultLabelForRaw(ev: RecordedRawEvent, idx: number): string {
  switch (ev.action) {
    case 'click':
      return `Click point ${idx + 1}`;
    case 'double_click':
      return `Double-click item ${idx + 1}`;
    case 'right_click':
      return `Right-click item ${idx + 1}`;
    case 'type_text':
      return ev.redacted ? 'Sensitive input' : 'Type text';
    case 'press_key':
      return `Press ${ev.key || 'key'}`;
    case 'hotkey':
      return `Shortcut ${(ev.keys || []).join('+')}`;
    case 'scroll':
      return (ev.deltaY ?? 0) > 0 ? 'Scroll up' : 'Scroll down';
    case 'wait':
      return 'Pause briefly';
    case 'move':
      return 'Move cursor';
    case 'drag':
      return 'Drag selection';
  }
}

function rawEventsToSteps(
  events: RecordedRawEvent[],
  checkpointById: Record<string, RecordedCheckpoint>
): { steps: EditableWorkflowStep[]; stepCheckpoints: CheckpointMap } {
  const steps: EditableWorkflowStep[] = [];
  const stepCheckpoints: CheckpointMap = {};
  for (let i = 0; i < Math.min(events.length, 40); i += 1) {
    const ev = events[i];
    const id = `wstep-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 6)}`;
    const cp = ev.checkpointId ? checkpointById[ev.checkpointId] : undefined;
    const isRedacted = Boolean(ev.redacted);
    const step = cleanWorkflowStepForStorage(
      {
        id,
        action: ev.action,
        targetLabel: defaultLabelForRaw(ev, i),
        x: ev.x,
        y: ev.y,
        toX: (ev as RecordedRawEvent & { toX?: number }).toX,
        toY: (ev as RecordedRawEvent & { toY?: number }).toY,
        text: ev.action === 'type_text' ? (isRedacted ? '' : ev.text ?? '') : undefined,
        pressEnter: ev.action === 'type_text' ? Boolean(ev.pressEnter) : undefined,
        key: ev.key,
        keys: ev.keys,
        deltaX: ev.deltaX,
        deltaY: ev.deltaY,
        delayMs: ev.delayMs,
        requiresConfirmation: isRedacted ? true : undefined,
        safetyReason: isRedacted
          ? 'Sensitive input was stripped during recording. Enter manually on replay.'
          : undefined,
        hasLocalCheckpoint: Boolean(cp),
      },
      i
    );
    steps.push(step);
    if (cp && cp.imageBase64) {
      stepCheckpoints[step.id] = {
        imageBase64: cp.imageBase64,
        mimeType: cp.mimeType || 'image/jpeg',
        width: cp.width,
        height: cp.height,
      };
    }
  }
  return { steps, stepCheckpoints };
}

function isPointerAction(action: WorkflowStepActionType): boolean {
  return ['click', 'double_click', 'right_click', 'move', 'drag'].includes(action);
}

interface DesktopHandsRecordViewProps {
  bridgeConnected: boolean;
  bridgeSupportsRecording: boolean;
  bridgeVersion?: string;
  bridgePlatform?: string;
  bridgeUrl: string;
  bridgeToken: string;
  aiConfigured: boolean;
  onOpenSetup: () => void;
  editingWorkflow: SavedWorkflow | null;
  onClearEditing: () => void;
  onSaveWorkflow: (payload: {
    name: string;
    description: string;
    steps: WorkflowStep[];
    checkpointCount: number;
  }) => Promise<string | null>;
  onUpdateWorkflow: (
    id: string,
    payload: {
      name: string;
      description: string;
      steps: WorkflowStep[];
      checkpointCount: number;
    }
  ) => Promise<string | null>;
  onSwitchToWorkflows: () => void;
  onSkillSaved?: () => void;
  onNotify: (title: string, detail: string, tone?: 'primary' | 'secondary' | 'tertiary') => void;
  onRecordingActiveChange?: (active: boolean) => void;
}

export function DesktopHandsRecordView({
  bridgeConnected,
  bridgeSupportsRecording,
  bridgeVersion,
  bridgePlatform,
  bridgeUrl,
  bridgeToken,
  aiConfigured,
  onOpenSetup,
  editingWorkflow,
  onClearEditing,
  onSaveWorkflow,
  onUpdateWorkflow,
  onSwitchToWorkflows,
  onSkillSaved,
  onNotify,
  onRecordingActiveChange,
}: DesktopHandsRecordViewProps) {
  const [stage, setStage] = useState<RecordStage>(() => (editingWorkflow ? 'editor' : 'setup'));
  const [name, setName] = useState(() => editingWorkflow?.name ?? '');
  const [description, setDescription] = useState(() => editingWorkflow?.description ?? '');
  const [captureCheckpoints, setCaptureCheckpoints] = useState(true);

  const [elapsedMs, setElapsedMs] = useState(0);
  const [eventCount, setEventCount] = useState(0);
  const [checkpointCount, setCheckpointCount] = useState(0);
  const [recentEvents, setRecentEvents] = useState<
    Array<{ action: string; preview: string; delayMs?: number }>
  >([]);
  const [stoppedByEsc, setStoppedByEsc] = useState(false);

  const [rawEvents, setRawEvents] = useState<RecordedRawEvent[]>([]);
  const [rawCheckpoints, setRawCheckpoints] = useState<RecordedCheckpoint[]>([]);
  const [recordedScreen, setRecordedScreen] = useState<{ w: number; h: number }>({
    w: 1920,
    h: 1080,
  });

  const [steps, setSteps] = useState<EditableWorkflowStep[]>(() => editingWorkflow?.steps ?? []);
  const [stepCheckpoints, setStepCheckpoints] = useState<CheckpointMap>({});

  const [starting, setStarting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [compiling, setCompiling] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dictating, setDictating] = useState(false);

  // Direct Save as Skill panel state (0 AI calls)
  const [skillPanelOpen, setSkillPanelOpen] = useState(false);
  const [skillName, setSkillName] = useState('');
  const [skillDesc, setSkillDesc] = useState('');
  const [skillTriggers, setSkillTriggers] = useState('');
  const [skillAliases, setSkillAliases] = useState('');
  const [skillVars, setSkillVars] = useState('');
  const [savingSkill, setSavingSkill] = useState(false);
  const [skillOverwritePrompt, setSkillOverwritePrompt] = useState<string | null>(null);
  const [skillSaveWarnings, setSkillSaveWarnings] = useState<string[]>([]);

  const recognitionRef = useRef<BrowserSpeechRecognition | null>(null);
  const stoppingRef = useRef(false);
  const isRecordingRef = useRef(false);
  const bridgeUrlRef = useRef(bridgeUrl);
  bridgeUrlRef.current = bridgeUrl;
  const bridgeTokenRef = useRef(bridgeToken);
  bridgeTokenRef.current = bridgeToken;

  const speechSupported = useMemo(() => {
    if (typeof window === 'undefined') return false;
    const w = window as unknown as Record<string, unknown>;
    return typeof w.SpeechRecognition === 'function' || typeof w.webkitSpeechRecognition === 'function';
  }, []);

  // Load existing workflow when switching into edit mode
  useEffect(() => {
    if (!editingWorkflow) return;
    setName(editingWorkflow.name);
    setDescription(editingWorkflow.description);
    setSteps(editingWorkflow.steps.map((s) => ({ ...s })));
    setRawEvents([]);
    setRawCheckpoints([]);
    setError(null);
    setStage('editor');
    let cancelled = false;
    void loadWorkflowCheckpoints(editingWorkflow.id).then((loaded) => {
      if (!cancelled) setStepCheckpoints(loaded);
    });
    return () => {
      cancelled = true;
    };
  }, [editingWorkflow]);

  useEffect(() => {
    isRecordingRef.current = stage === 'recording';
    onRecordingActiveChange?.(stage === 'recording');
  }, [stage, onRecordingActiveChange]);

  const stopDictation = useCallback(() => {
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        // ignore stop errors
      }
      recognitionRef.current = null;
    }
    setDictating(false);
  }, []);

  // Ensure dictation and active bridge recording stop on unmount
  useEffect(() => {
    return () => {
      onRecordingActiveChange?.(false);
      if (isRecordingRef.current && bridgeTokenRef.current) {
        isRecordingRef.current = false;
        void stopBridgeRecording(bridgeUrlRef.current, bridgeTokenRef.current, {
          trimLastClick: false,
        }).catch(() => {});
      }
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore
        }
        recognitionRef.current = null;
      }
    };
  }, [onRecordingActiveChange]);

  const toggleDictation = () => {
    if (dictating) {
      stopDictation();
      return;
    }
    if (!speechSupported) return;
    const w = window as unknown as Record<string, new () => BrowserSpeechRecognition>;
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) return;
    try {
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = false;
      rec.lang = 'en-US';
      rec.onresult = (event) => {
        const chunks: string[] = [];
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const item = event.results[i];
          if (item && item[0]?.transcript) {
            chunks.push(item[0].transcript.trim());
          }
        }
        const addition = chunks.join(' ').trim();
        if (addition) {
          setDescription((prev) => `${prev ? `${prev.trim()} ` : ''}${addition}`.slice(0, 600));
        }
      };
      rec.onerror = () => {
        setDictating(false);
        recognitionRef.current = null;
      };
      rec.onend = () => {
        setDictating(false);
        recognitionRef.current = null;
      };
      recognitionRef.current = rec;
      rec.start();
      setDictating(true);
    } catch {
      setDictating(false);
    }
  };

  const finalizeRecording = useCallback(
    async (trimLastClick: boolean) => {
      if (stoppingRef.current) return;
      stoppingRef.current = true;
      setStopping(true);
      stopDictation();
      try {
        const result = await stopBridgeRecording(bridgeUrlRef.current, bridgeTokenRef.current, {
          trimLastClick,
        });
        setRawEvents(result.events);
        setRawCheckpoints(result.checkpoints);
        setRecordedScreen({ w: result.screenWidth, h: result.screenHeight });
        setStoppedByEsc(result.stoppedByEsc);
        setElapsedMs(result.durationMs);
        setEventCount(result.events.length);
        setCheckpointCount(result.checkpoints.length);
        if (result.events.length === 0) {
          setError('No clicks or keystrokes were recorded. Try again or build steps manually.');
          setStage('setup');
        } else {
          setError(null);
          setStage('review');
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not stop recording.');
        setStage('setup');
      } finally {
        stoppingRef.current = false;
        setStopping(false);
      }
    },
    [stopDictation]
  );

  // Poll bridge recording status while active
  useEffect(() => {
    if (stage !== 'recording') return;
    let active = true;
    const poll = async () => {
      try {
        const st = await getBridgeRecordingStatus(bridgeUrlRef.current, bridgeTokenRef.current);
        if (!active) return;
        setElapsedMs(st.elapsedMs);
        setEventCount(st.eventCount);
        setCheckpointCount(st.checkpointCount);
        setRecentEvents(st.recentEvents);
        if (!st.recording) {
          void finalizeRecording(false);
        }
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Lost connection while recording.');
        setStage('setup');
      }
    };
    const timer = window.setInterval(() => void poll(), 700);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [stage, finalizeRecording]);

  // Browser Esc stop while recording (with trimLastClick: false)
  useEffect(() => {
    if (stage !== 'recording') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        void finalizeRecording(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [stage, finalizeRecording]);

  const handleStartRecording = async () => {
    setError(null);
    if (!name.trim()) {
      setError('Enter a name for this task first (for example, "Open Morning Workspace").');
      return;
    }
    if (!bridgeConnected || !bridgeSupportsRecording) {
      setError(`Connect jarvis_hands_bridge.py v${REQUIRED_BRIDGE_VERSION} to record live clicks and keys.`);
      return;
    }
    setStarting(true);
    try {
      await startBridgeRecording(bridgeUrl, bridgeToken, {
        captureCheckpoints,
        maxCheckpoints: 8,
      });
      setElapsedMs(0);
      setEventCount(0);
      setCheckpointCount(0);
      setRecentEvents([]);
      setStoppedByEsc(false);
      setRawEvents([]);
      setRawCheckpoints([]);
      setStage('recording');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not start recording.');
    } finally {
      setStarting(false);
    }
  };

  const handleBuildManually = () => {
    setError(null);
    const starter: EditableWorkflowStep = {
      id: `wstep-${Date.now()}-0`,
      action: 'hotkey',
      targetLabel: 'Open browser or launcher',
      keys: ['win', 'r'],
      delayMs: 300,
    };
    setSteps([starter]);
    setStepCheckpoints({});
    setStage('editor');
  };

  const checkpointById = useMemo(() => {
    const map: Record<string, RecordedCheckpoint> = {};
    for (const cp of rawCheckpoints) {
      map[cp.id] = cp;
    }
    return map;
  }, [rawCheckpoints]);

  const handleUseRawSteps = () => {
    const converted = rawEventsToSteps(rawEvents, checkpointById);
    setSteps(converted.steps);
    setStepCheckpoints(converted.stepCheckpoints);
    setError(null);
    setStage('editor');
  };

  const handleCompileWithAi = async () => {
    if (!aiConfigured) {
      setError('No AI key is configured. Add one in System Setup, or use raw steps instead.');
      return;
    }
    setCompiling(true);
    setError(null);
    try {
      const compileHeaders = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/jarvis/workflows/compile', {
        method: 'POST',
        headers: compileHeaders,
        credentials: 'include',
        body: JSON.stringify({
          name: name.trim(),
          description: description.trim(),
          events: rawEvents,
          checkpoints: rawCheckpoints.slice(0, 6).map((cp) => ({
            id: cp.id,
            eventIndex: cp.eventIndex,
            imageBase64: cp.imageBase64,
            mimeType: cp.mimeType,
          })),
          screenWidth: recordedScreen.w,
          screenHeight: recordedScreen.h,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        description?: string;
        steps?: EditableWorkflowStep[];
        error?: string;
      };
      if (!res.ok || !Array.isArray(data.steps) || data.steps.length === 0) {
        throw new Error(data.error || `Could not compile workflow (${res.status}).`);
      }
      const nextCheckpoints: CheckpointMap = {};
      const nextSteps: EditableWorkflowStep[] = data.steps.slice(0, 40).map((s, idx) => {
        const cleaned = cleanWorkflowStepForStorage(s, idx);
        const cp = s.checkpointId ? checkpointById[s.checkpointId] : undefined;
        if (cp && cp.imageBase64) {
          nextCheckpoints[cleaned.id] = {
            imageBase64: cp.imageBase64,
            mimeType: cp.mimeType || 'image/jpeg',
            width: cp.width,
            height: cp.height,
          };
          cleaned.hasLocalCheckpoint = true;
        } else {
          delete cleaned.hasLocalCheckpoint;
        }
        return cleaned;
      });
      if (typeof data.description === 'string' && data.description.trim()) {
        setDescription(data.description.trim());
      }
      setSteps(nextSteps);
      setStepCheckpoints(nextCheckpoints);
      setStage('editor');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to clean up recording with AI.');
    } finally {
      setCompiling(false);
    }
  };

  const resetToSetup = () => {
    stopDictation();
    setStage('setup');
    setRawEvents([]);
    setRawCheckpoints([]);
    setSteps([]);
    setStepCheckpoints({});
    setError(null);
    if (editingWorkflow) {
      onClearEditing();
      setName('');
      setDescription('');
    }
  };

  const updateStep = (index: number, patch: Partial<EditableWorkflowStep>) => {
    setSteps((prev) =>
      prev.map((s, i) => {
        if (i !== index) return s;
        const merged = { ...s, ...patch };
        if (patch.action && patch.action !== s.action) {
          if (isPointerAction(patch.action)) {
            merged.x = merged.x ?? 500;
            merged.y = merged.y ?? 500;
          }
          if (patch.action === 'scroll' && merged.deltaY === undefined && merged.deltaX === undefined) {
            merged.deltaY = -400;
          }
          if (patch.action === 'wait' && merged.waitMs === undefined) {
            merged.waitMs = 1000;
          }
          if (patch.action === 'hotkey' && (!merged.keys || merged.keys.length === 0)) {
            merged.keys = ['ctrl', 't'];
          }
          if (patch.action === 'press_key' && !merged.key) {
            merged.key = 'enter';
          }
          if (patch.action === 'type_text' && merged.text === undefined) {
            merged.text = '';
          }
        }
        return merged;
      })
    );
  };

  const moveStep = (index: number, dir: -1 | 1) => {
    const target = index + dir;
    setSteps((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(target, 0, item);
      return copy;
    });
  };

  const removeStep = (index: number) => {
    setSteps((prev) => {
      const removed = prev[index];
      if (removed) {
        setStepCheckpoints((cpPrev) => {
          if (!(removed.id in cpPrev)) return cpPrev;
          const next = { ...cpPrev };
          delete next[removed.id];
          return next;
        });
      }
      return prev.filter((_, i) => i !== index);
    });
  };

  const addBlankStep = () => {
    if (steps.length >= 40) return;
    setSteps((prev) => [
      ...prev,
      {
        id: `wstep-${Date.now()}-${prev.length}-${Math.random().toString(36).slice(2, 5)}`,
        action: 'click',
        targetLabel: `Step ${prev.length + 1}`,
        x: 500,
        y: 500,
        delayMs: 300,
      },
    ]);
  };

  const removeStepCheckpoint = (stepId: string) => {
    setStepCheckpoints((prev) => {
      const next = { ...prev };
      delete next[stepId];
      return next;
    });
    setSteps((prev) =>
      prev.map((s) => {
        if (s.id !== stepId) return s;
        const copy = { ...s };
        delete copy.hasLocalCheckpoint;
        return copy;
      })
    );
  };

  const handleSave = async () => {
    setError(null);
    const cleanName = name.trim().slice(0, 100);
    if (!cleanName) {
      setError('Enter a workflow name.');
      return;
    }
    if (steps.length === 0) {
      setError('Add at least one step before saving.');
      return;
    }
    setSaving(true);
    try {
      const checkpointEntries: Array<{
        stepId: string;
        imageBase64: string;
        mimeType?: string;
        width?: number;
        height?: number;
      }> = [];
      const cleanedSteps: WorkflowStep[] = steps.slice(0, 40).map((s, idx) => {
        const cleaned = cleanWorkflowStepForStorage(s, idx);
        const cp = stepCheckpoints[s.id];
        if (cp && cp.imageBase64 && checkpointEntries.length < 10) {
          cleaned.hasLocalCheckpoint = true;
          checkpointEntries.push({
            stepId: cleaned.id,
            imageBase64: cp.imageBase64,
            mimeType: cp.mimeType,
            width: cp.width,
            height: cp.height,
          });
        } else {
          delete cleaned.hasLocalCheckpoint;
        }
        return cleaned;
      });

      const payload = {
        name: cleanName,
        description: description.trim().slice(0, 600),
        steps: cleanedSteps,
        checkpointCount: checkpointEntries.length,
      };

      if (editingWorkflow) {
        const err = await onUpdateWorkflow(editingWorkflow.id, payload);
        if (err) {
          setError(err);
          return;
        }
        await saveWorkflowCheckpoints(editingWorkflow.id, checkpointEntries);
        onNotify('Workflow updated', cleanName, 'secondary');
        onClearEditing();
      } else {
        const createdId = await onSaveWorkflow(payload);
        if (!createdId) {
          setError('Could not save workflow. Please try again.');
          return;
        }
        await saveWorkflowCheckpoints(createdId, checkpointEntries);
        onNotify('Workflow saved', `${cleanName} (${cleanedSteps.length} steps)`, 'secondary');
      }

      setName('');
      setDescription('');
      setSteps([]);
      setStepCheckpoints({});
      setRawEvents([]);
      setRawCheckpoints([]);
      setStage('setup');
      onSwitchToWorkflows();
    } finally {
      setSaving(false);
    }
  };

  const openSaveAsSkillPanel = () => {
    setError(null);
    setSkillOverwritePrompt(null);
    setSkillSaveWarnings([]);
    const baseName = name.trim().slice(0, 80);
    setSkillName(baseName);
    setSkillDesc(description.trim().slice(0, 260));
    setSkillTriggers(baseName);
    setSkillAliases('');
    setSkillVars('');
    setSkillPanelOpen(true);
  };

  const handleSaveAsSkill = async () => {
    setError(null);
    const cleanName = skillName.trim().slice(0, 80);
    if (!cleanName) {
      setError('Enter a skill name.');
      return;
    }
    if (steps.length === 0) {
      setError('Add at least one reviewed step before saving as a skill.');
      return;
    }
    const triggers = skillTriggers
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    const aliases = skillAliases
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
    const variables: SkillVariableDef[] = skillVars
      .split(',')
      .map((v) => v.trim().replace(/[{}]/g, ''))
      .filter((v) => /^[a-zA-Z_][a-zA-Z0-9_]{0,31}$/.test(v))
      .map((v) => ({ name: v, required: true, type: 'text' }));

    const cleanedSteps = steps.slice(0, 40).map((s, idx) => {
      const cleaned = cleanWorkflowStepForStorage(s, idx);
      return {
        ...cleaned,
        ...(s.requiresConfirmation ? { requiresConfirmation: true } : {}),
        ...(s.safetyReason ? { safetyReason: s.safetyReason } : {}),
        ...(s.checkpointHint ? { checkpointHint: s.checkpointHint } : {}),
      };
    });

    setSavingSkill(true);
    try {
      const res = await saveSkillFromRecording({
        name: cleanName,
        description: skillDesc.trim() || description.trim() || `Recorded skill for ${cleanName}`,
        triggers: triggers.length > 0 ? triggers : [cleanName],
        aliases,
        variables,
        steps: cleanedSteps,
        screenWidth: recordedScreen.w,
        screenHeight: recordedScreen.h,
        overwrite: Boolean(skillOverwritePrompt),
      });
      setSkillPanelOpen(false);
      setSkillOverwritePrompt(null);
      setSkillSaveWarnings(res.warnings);
      onSkillSaved?.();
      onNotify(
        'Recorded skill saved',
        `${res.skill.name} (${res.skill.steps.length} step${res.skill.steps.length === 1 ? '' : 's'} · 0 AI calls)`,
        'secondary'
      );
      if (res.warnings.length > 0) {
        onNotify('Safety note', res.warnings[0], 'tertiary');
      }
      setName('');
      setDescription('');
      setSteps([]);
      setStepCheckpoints({});
      setRawEvents([]);
      setRawCheckpoints([]);
      setStage('setup');
      onSwitchToWorkflows();
    } catch (err) {
      if (err instanceof SkillConflictError) {
        setSkillOverwritePrompt(`${err.message} Click "Overwrite Skill" to replace it.`);
        return;
      }
      setError(err instanceof Error ? err.message : 'Could not save demonstration as a skill.');
    } finally {
      setSavingSkill(false);
    }
  };

  const canRecordLive = bridgeConnected && bridgeSupportsRecording;
  const isOutdatedBridge = bridgeConnected && !bridgeSupportsRecording;
  const isMacOrLinux = Boolean(bridgePlatform && !bridgePlatform.startsWith('win'));

  if (stage === 'recording') {
    return (
      <div className="p-6 flex flex-col gap-5">
        <div className="flex items-start justify-between gap-4 flex-wrap">
          <div className="flex flex-col gap-1">
            <div className="flex items-center gap-2">
              <span className="inline-block w-2.5 h-2.5 rounded-full bg-error animate-pulse" aria-hidden="true" />
              <h3 className="font-title text-[16px] font-semibold text-on-surface">
                Recording: {name.trim()}
              </h3>
            </div>
            <p className="text-[12px] text-on-surface-variant">
              Switch to your apps and perform the task normally. Press <kbd className="font-mono px-1 py-0.5 rounded bg-surface-container-high border border-outline-variant text-[11px]">Esc</kbd> anywhere or click Stop Recording when done.
            </p>
          </div>
          <button
            type="button"
            disabled={stopping}
            onClick={() => void finalizeRecording(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-error text-on-error font-label text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap shrink-0"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              stop_circle
            </span>
            {stopping ? 'Stopping…' : 'Stop Recording'}
          </button>
        </div>

        <div className="flex items-center gap-6 py-3 border-y border-outline-variant font-mono text-[13px] text-on-surface tabular-nums flex-wrap">
          <div>
            <span className="text-on-surface-variant text-[11px] block">Elapsed</span>
            <span>{formatDuration(elapsedMs)}</span>
          </div>
          <div>
            <span className="text-on-surface-variant text-[11px] block">Recorded actions</span>
            <span>{eventCount}</span>
          </div>
          <div>
            <span className="text-on-surface-variant text-[11px] block">Checkpoints</span>
            <span>{checkpointCount}</span>
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-label text-[12px] font-semibold text-on-surface">
              Recent activity
            </span>
            <span className="text-[11px] text-on-surface-variant">
              Typed characters are masked here
            </span>
          </div>
          {recentEvents.length === 0 ? (
            <p className="py-6 text-center text-[12px] text-on-surface-variant border border-dashed border-outline-variant rounded-lg">
              Waiting for your first click or keystroke…
            </p>
          ) : (
            <ul className="divide-y divide-outline-variant/60 border-y border-outline-variant/60">
              {recentEvents.map((ev, i) => (
                <li
                  key={`${ev.action}-${i}-${ev.delayMs ?? 0}`}
                  className="py-2 flex items-center justify-between gap-3 text-[12px]"
                >
                  <span className="text-on-surface truncate">{ev.preview}</span>
                  {typeof ev.delayMs === 'number' && ev.delayMs > 0 && (
                    <span className="font-mono text-[11px] text-on-surface-variant tabular-nums shrink-0">
                      +{(ev.delayMs / 1000).toFixed(1)}s
                    </span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <p className="text-[11px] text-on-surface-variant">
          Avoid typing passwords while recording — mark sensitive steps to pause during replay.
        </p>
      </div>
    );
  }

  if (stage === 'review') {
    return (
      <div className="p-6 flex flex-col gap-5">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h3 className="font-title text-[16px] font-semibold text-on-surface">
              Recording captured — {name.trim()}
            </h3>
            <p className="mt-0.5 text-[12px] text-on-surface-variant tabular-nums">
              {rawEvents.length} actions · {rawCheckpoints.length} checkpoints · {formatDuration(elapsedMs)} ·{' '}
              {recordedScreen.w}×{recordedScreen.h}
              {stoppedByEsc ? ' · Stopped with Esc' : ''}
            </p>
          </div>
          <button
            type="button"
            onClick={resetToSetup}
            className="text-[12px] text-on-surface-variant hover:text-error cursor-pointer whitespace-nowrap"
          >
            Discard
          </button>
        </div>

        {rawCheckpoints.length > 0 && (
          <div className="flex flex-col gap-2">
            <span className="font-label text-[12px] font-semibold text-on-surface">
              Captured screenshot checkpoints (kept locally in this browser)
            </span>
            <div className="flex items-center gap-2 overflow-x-auto pb-1">
              {rawCheckpoints.map((cp) => (
                <div
                  key={cp.id}
                  className="shrink-0 w-36 rounded-md overflow-hidden border border-outline-variant bg-surface-container-lowest"
                >
                  <img
                    src={`data:${cp.mimeType || 'image/jpeg'};base64,${cp.imageBase64}`}
                    alt={`Checkpoint near step ${cp.eventIndex + 1}`}
                    className="w-full h-20 object-cover block"
                  />
                  <div className="px-2 py-1 font-mono text-[10px] text-on-surface-variant tabular-nums">
                    Action {cp.eventIndex + 1}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2">
          <label htmlFor="review-workflow-desc" className="font-label text-[12px] font-semibold text-on-surface">
            Short description or narration (optional)
          </label>
          <textarea
            id="review-workflow-desc"
            rows={2}
            maxLength={600}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Describe what you just did so AI can label each button and checkpoint cleanly."
            className="w-full rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 text-[13px] text-on-surface placeholder:text-outline focus:outline-none focus:border-primary"
          />
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 text-[12px] text-on-error-container"
          >
            {error}
          </div>
        )}

        <div className="flex items-center gap-2 flex-wrap">
          <button
            type="button"
            disabled={compiling}
            onClick={() => void handleCompileWithAi()}
            className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
              auto_awesome
            </span>
            {compiling ? 'Cleaning up…' : 'Clean Up with AI'}
          </button>
          <button
            type="button"
            disabled={compiling}
            onClick={handleUseRawSteps}
            className="px-3.5 py-2 rounded-lg bg-surface-container border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary disabled:opacity-50 cursor-pointer whitespace-nowrap"
          >
            Use Raw Steps
          </button>
          <button
            type="button"
            disabled={compiling}
            onClick={() => {
              setError(null);
              setStage('setup');
            }}
            className="px-3.5 py-2 rounded-lg text-[12px] font-medium text-on-surface-variant hover:text-on-surface cursor-pointer whitespace-nowrap"
          >
            Record Again
          </button>
        </div>
      </div>
    );
  }

  if (stage === 'editor') {
    const linkedCpCount = Object.keys(stepCheckpoints).length;
    return (
      <div className="p-6 flex flex-col gap-5">
        <div className="flex items-start justify-between gap-3 flex-wrap">
          <div>
            <h3 className="font-title text-[16px] font-semibold text-on-surface">
              {editingWorkflow ? 'Edit Saved Workflow' : 'Review & Save Workflow'}
            </h3>
            <p className="mt-0.5 text-[12px] text-on-surface-variant tabular-nums">
              {steps.length} {steps.length === 1 ? 'step' : 'steps'} · {linkedCpCount} local{' '}
              {linkedCpCount === 1 ? 'checkpoint' : 'checkpoints'}
            </p>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              type="button"
              onClick={resetToSetup}
              className="px-3 py-1.5 rounded-md text-[12px] text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high cursor-pointer whitespace-nowrap"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || savingSkill || steps.length === 0 || !name.trim()}
              onClick={() => void handleSave()}
              className="px-3.5 py-1.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[12px] font-semibold hover:border-primary disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              {saving ? 'Saving…' : editingWorkflow ? 'Update Workflow' : 'Save as Workflow'}
            </button>
            <button
              type="button"
              disabled={saving || savingSkill || steps.length === 0}
              onClick={openSaveAsSkillPanel}
              className="px-4 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer whitespace-nowrap"
            >
              Save as Skill
            </button>
          </div>
        </div>

        {skillPanelOpen && (
          <div className="rounded-xl border border-primary/40 bg-surface-container/80 p-3.5 space-y-2.5">
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div>
                <h4 className="font-label text-[13px] font-semibold text-on-surface">
                  Save directly as Compiled Skill (0 AI calls)
                </h4>
                <p className="text-[11px] text-on-surface-variant mt-0.5 font-mono">
                  Reference screen: {recordedScreen.w}×{recordedScreen.h} · Normalized 0–1000 coordinates preserved
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setSkillPanelOpen(false);
                  setSkillOverwritePrompt(null);
                }}
                className="text-[11px] text-on-surface-variant hover:text-on-surface cursor-pointer"
              >
                Close
              </button>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <input
                type="text"
                maxLength={80}
                value={skillName}
                onChange={(e) => {
                  setSkillName(e.target.value);
                  setSkillOverwritePrompt(null);
                }}
                placeholder="Skill name (e.g. Open Morning Workspace)"
                className="h-8 rounded-lg bg-surface-container-lowest border border-outline-variant px-2.5 text-[12px] text-on-surface focus:outline-none focus:border-primary"
              />
              <input
                type="text"
                maxLength={220}
                value={skillDesc}
                onChange={(e) => setSkillDesc(e.target.value)}
                placeholder="Short description (optional)"
                className="h-8 rounded-lg bg-surface-container-lowest border border-outline-variant px-2.5 text-[12px] text-on-surface focus:outline-none focus:border-primary"
              />
            </div>
            <input
              type="text"
              value={skillTriggers}
              onChange={(e) => setSkillTriggers(e.target.value)}
              placeholder="Trigger phrases, comma-separated (supports {{topic}}, {{url}}, {{filename}})"
              className="w-full h-8 rounded-lg bg-surface-container-lowest border border-outline-variant px-2.5 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
            />
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              <input
                type="text"
                value={skillAliases}
                onChange={(e) => setSkillAliases(e.target.value)}
                placeholder="Aliases, comma-separated (optional)"
                className="h-8 rounded-lg bg-surface-container-lowest border border-outline-variant px-2.5 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
              />
              <input
                type="text"
                value={skillVars}
                onChange={(e) => setSkillVars(e.target.value)}
                placeholder="Variables, comma-separated (optional, e.g. topic)"
                className="h-8 rounded-lg bg-surface-container-lowest border border-outline-variant px-2.5 font-mono text-[11px] text-on-surface focus:outline-none focus:border-primary"
              />
            </div>
            <p className="text-[11px] text-on-surface-variant font-mono">
              Mode mapping: click/double_click/right_click/scroll/drag → M3 Vision (coords) · type_text/press_key/hotkey/wait → M1 System
            </p>
            {skillOverwritePrompt && (
              <div className="rounded-lg border border-tertiary/50 bg-tertiary/10 px-2.5 py-1.5 text-[11px] text-tertiary">
                {skillOverwritePrompt}
              </div>
            )}
            {skillSaveWarnings.length > 0 && (
              <div className="rounded-lg border border-outline-variant bg-surface-container-lowest px-2.5 py-1.5 text-[11px] text-on-surface-variant">
                {skillSaveWarnings.join(' ')}
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setSkillPanelOpen(false);
                  setSkillOverwritePrompt(null);
                }}
                className="px-3 py-1.5 rounded-md text-[12px] text-on-surface-variant hover:text-on-surface cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={savingSkill || !skillName.trim()}
                onClick={() => void handleSaveAsSkill()}
                className="px-4 py-1.5 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-50 cursor-pointer whitespace-nowrap"
              >
                {savingSkill
                  ? 'Saving Skill…'
                  : skillOverwritePrompt
                    ? 'Overwrite Skill'
                    : 'Save to Skill Registry'}
              </button>
            </div>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
          <label className="flex flex-col gap-1">
            <span className="font-label text-[12px] font-semibold text-on-surface">Name</span>
            <input
              type="text"
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="e.g. Open Morning Workspace"
              className="h-9 rounded-lg bg-surface-container-lowest border border-outline-variant px-3 text-[13px] text-on-surface focus:outline-none focus:border-primary"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-label text-[12px] font-semibold text-on-surface">Description</span>
            <input
              type="text"
              maxLength={600}
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="What this workflow accomplishes"
              className="h-9 rounded-lg bg-surface-container-lowest border border-outline-variant px-3 text-[13px] text-on-surface focus:outline-none focus:border-primary"
            />
          </label>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 text-[12px] text-on-error-container"
          >
            {error}
          </div>
        )}

        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-label text-[12px] font-semibold text-on-surface">Steps</span>
            <button
              type="button"
              disabled={steps.length >= 40}
              onClick={addBlankStep}
              className="inline-flex items-center gap-1 text-[12px] font-medium text-primary hover:underline disabled:opacity-40 cursor-pointer whitespace-nowrap"
            >
              <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                add
              </span>
              Add step
            </button>
          </div>

          <ol className="divide-y divide-outline-variant/60 border-y border-outline-variant/60">
            {steps.map((step, idx) => {
              const cp = stepCheckpoints[step.id];
              const pointer = isPointerAction(step.action);
              return (
                <li key={step.id} className="py-3 flex flex-col gap-2.5">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-[11px] text-on-surface-variant w-6 tabular-nums shrink-0">
                      {idx + 1}.
                    </span>
                    <select
                      aria-label={`Step ${idx + 1} action`}
                      value={step.action}
                      onChange={(e) =>
                        updateStep(idx, { action: e.target.value as WorkflowStepActionType })
                      }
                      className="h-8 px-2 rounded-md bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface focus:outline-none focus:border-primary shrink-0"
                    >
                      {ACTION_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type="text"
                      maxLength={120}
                      value={step.targetLabel}
                      onChange={(e) => updateStep(idx, { targetLabel: e.target.value })}
                      placeholder="Label (e.g. Chrome address bar)"
                      aria-label={`Step ${idx + 1} label`}
                      className="flex-1 min-w-[160px] h-8 px-2.5 rounded-md bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface focus:outline-none focus:border-primary"
                    />
                    <div className="flex items-center gap-0.5 shrink-0 ml-auto">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveStep(idx, -1)}
                        aria-label={`Move step ${idx + 1} up`}
                        className="w-7 h-7 inline-flex items-center justify-center rounded text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high disabled:opacity-30 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          arrow_upward
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={idx === steps.length - 1}
                        onClick={() => moveStep(idx, 1)}
                        aria-label={`Move step ${idx + 1} down`}
                        className="w-7 h-7 inline-flex items-center justify-center rounded text-on-surface-variant hover:text-on-surface hover:bg-surface-container-high disabled:opacity-30 cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          arrow_downward
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={() => removeStep(idx)}
                        aria-label={`Remove step ${idx + 1}`}
                        className="w-7 h-7 inline-flex items-center justify-center rounded text-on-surface-variant hover:text-error hover:bg-surface-container-high cursor-pointer"
                      >
                        <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
                          delete
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="pl-8 flex items-start gap-3 flex-wrap">
                    {cp && (
                      <div className="relative shrink-0 w-28 rounded overflow-hidden border border-outline-variant bg-surface-container-lowest">
                        <img
                          src={`data:${cp.mimeType || 'image/jpeg'};base64,${cp.imageBase64}`}
                          alt={`Checkpoint for step ${idx + 1}`}
                          className="w-full h-16 object-cover block"
                        />
                        <button
                          type="button"
                          onClick={() => removeStepCheckpoint(step.id)}
                          aria-label={`Remove checkpoint thumbnail for step ${idx + 1}`}
                          title="Remove thumbnail"
                          className="absolute top-0.5 right-0.5 w-5 h-5 rounded bg-black/70 text-white inline-flex items-center justify-center hover:bg-error cursor-pointer"
                        >
                          <span className="material-symbols-outlined text-[12px]" aria-hidden="true">
                            close
                          </span>
                        </button>
                      </div>
                    )}

                    <div className="flex-1 min-w-[220px] flex flex-col gap-2">
                      <div className="flex items-center gap-2 flex-wrap text-[12px]">
                        {pointer && (
                          <>
                            <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                              X
                              <input
                                type="number"
                                min={0}
                                max={1000}
                                value={step.x ?? 500}
                                onChange={(e) =>
                                  updateStep(idx, {
                                    x: Math.max(0, Math.min(1000, Number(e.target.value) || 0)),
                                  })
                                }
                                className="w-16 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                              />
                            </label>
                            <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                              Y
                              <input
                                type="number"
                                min={0}
                                max={1000}
                                value={step.y ?? 500}
                                onChange={(e) =>
                                  updateStep(idx, {
                                    y: Math.max(0, Math.min(1000, Number(e.target.value) || 0)),
                                  })
                                }
                                className="w-16 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                              />
                            </label>
                            {step.action === 'drag' && (
                              <>
                                <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                                  toX
                                  <input
                                    type="number"
                                    min={0}
                                    max={1000}
                                    value={step.toX ?? 600}
                                    onChange={(e) =>
                                      updateStep(idx, {
                                        toX: Math.max(0, Math.min(1000, Number(e.target.value) || 0)),
                                      })
                                    }
                                    className="w-16 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                                  />
                                </label>
                                <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                                  toY
                                  <input
                                    type="number"
                                    min={0}
                                    max={1000}
                                    value={step.toY ?? 600}
                                    onChange={(e) =>
                                      updateStep(idx, {
                                        toY: Math.max(0, Math.min(1000, Number(e.target.value) || 0)),
                                      })
                                    }
                                    className="w-16 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                                  />
                                </label>
                              </>
                            )}
                          </>
                        )}

                        {step.action === 'type_text' && (
                          <>
                            <input
                              type={step.requiresConfirmation && !step.text ? 'password' : 'text'}
                              maxLength={1000}
                              value={step.text ?? ''}
                              onChange={(e) => updateStep(idx, { text: e.target.value })}
                              placeholder={
                                step.requiresConfirmation
                                  ? 'Leave blank to enter safely during replay'
                                  : 'Text to type'
                              }
                              aria-label={`Step ${idx + 1} text`}
                              className="flex-1 min-w-[180px] h-7 px-2 rounded bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface"
                            />
                            <label className="inline-flex items-center gap-1 text-[11px] text-on-surface-variant cursor-pointer">
                              <input
                                type="checkbox"
                                checked={Boolean(step.pressEnter)}
                                onChange={(e) => updateStep(idx, { pressEnter: e.target.checked })}
                                className="accent-primary"
                              />
                              Enter
                            </label>
                          </>
                        )}

                        {step.action === 'press_key' && (
                          <input
                            type="text"
                            maxLength={24}
                            value={step.key ?? ''}
                            onChange={(e) => updateStep(idx, { key: e.target.value })}
                            placeholder="Key (e.g. enter, tab, win)"
                            aria-label={`Step ${idx + 1} key`}
                            className="w-40 h-7 px-2 rounded bg-surface-container-lowest border border-outline-variant font-mono text-[11px] text-on-surface"
                          />
                        )}

                        {step.action === 'hotkey' && (
                          <input
                            type="text"
                            maxLength={80}
                            value={(step.keys ?? []).join('+')}
                            onChange={(e) =>
                              updateStep(idx, {
                                keys: e.target.value
                                  .split(/[+,\s]+/)
                                  .map((k) => k.trim().toLowerCase())
                                  .filter(Boolean)
                                  .slice(0, 4),
                              })
                            }
                            placeholder="e.g. ctrl+t"
                            aria-label={`Step ${idx + 1} shortcut keys`}
                            className="w-44 h-7 px-2 rounded bg-surface-container-lowest border border-outline-variant font-mono text-[11px] text-on-surface"
                          />
                        )}

                        {step.action === 'scroll' && (
                          <>
                            <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                              dX
                              <input
                                type="number"
                                min={-2000}
                                max={2000}
                                step={50}
                                value={step.deltaX ?? 0}
                                onChange={(e) =>
                                  updateStep(idx, { deltaX: Number(e.target.value) || 0 })
                                }
                                className="w-16 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                              />
                            </label>
                            <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                              dY
                              <input
                                type="number"
                                min={-2000}
                                max={2000}
                                step={50}
                                value={step.deltaY ?? -400}
                                onChange={(e) =>
                                  updateStep(idx, { deltaY: Number(e.target.value) || 0 })
                                }
                                className="w-20 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                              />
                            </label>
                          </>
                        )}

                        {step.action === 'wait' && (
                          <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                            Wait ms
                            <input
                              type="number"
                              min={50}
                              max={10000}
                              step={100}
                              value={step.waitMs ?? 1000}
                              onChange={(e) =>
                                updateStep(idx, { waitMs: Number(e.target.value) || 500 })
                              }
                              className="w-20 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                            />
                          </label>
                        )}

                        <label className="inline-flex items-center gap-1 font-mono text-[11px] text-on-surface-variant">
                          Delay ms
                          <input
                            type="number"
                            min={0}
                            max={15000}
                            step={100}
                            value={step.delayMs ?? 0}
                            onChange={(e) =>
                              updateStep(idx, {
                                delayMs: Math.max(0, Math.min(15000, Number(e.target.value) || 0)),
                              })
                            }
                            className="w-20 h-7 px-1.5 rounded bg-surface-container-lowest border border-outline-variant text-on-surface tabular-nums"
                          />
                        </label>
                      </div>

                      <div className="flex items-center gap-3 flex-wrap">
                        <input
                          type="text"
                          maxLength={220}
                          value={step.checkpointHint ?? ''}
                          onChange={(e) => updateStep(idx, { checkpointHint: e.target.value })}
                          placeholder="Visual checkpoint hint (optional — helps replay adapt if a window moves)"
                          aria-label={`Step ${idx + 1} visual checkpoint hint`}
                          className="flex-1 min-w-[200px] h-7 px-2 rounded bg-surface-container-lowest border border-outline-variant text-[11px] text-on-surface placeholder:text-outline"
                        />
                        <label className="inline-flex items-center gap-1.5 text-[11px] text-on-surface-variant cursor-pointer whitespace-nowrap">
                          <input
                            type="checkbox"
                            checked={Boolean(step.requiresConfirmation)}
                            onChange={(e) =>
                              updateStep(idx, { requiresConfirmation: e.target.checked || undefined })
                            }
                            className="accent-error"
                          />
                          <span className={step.requiresConfirmation ? 'text-error font-medium' : ''}>
                            Pause to confirm
                          </span>
                        </label>
                      </div>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        </div>

        <p className="text-[11px] text-on-surface-variant">
          Leave sensitive text fields blank with &ldquo;Pause to confirm&rdquo; enabled so you can enter passwords or OTPs safely during replay.
        </p>
      </div>
    );
  }

  // Setup stage
  return (
    <div className="p-6 flex flex-col gap-5 max-w-2xl">
      <div>
        <h3 className="font-title text-[16px] font-semibold text-on-surface">
          Teach Once — Record a Task
        </h3>
        <p className="mt-1 text-[12px] leading-relaxed text-on-surface-variant">
          Show a routine once on your computer. Clicks (normalized to your screen), double-clicks, right-clicks, typing, shortcuts, and scrolls are saved as a reusable workflow you can replay by chat, voice, or one click.
        </p>
      </div>

      {!bridgeConnected && (
        <div className="rounded-lg bg-surface-container border border-outline-variant px-3.5 py-3 flex items-center justify-between gap-3 flex-wrap">
          <div className="text-[12px] text-on-surface-variant">
            Connect the local helper (<span className="font-mono text-on-surface">v{REQUIRED_BRIDGE_VERSION}</span>) to record live actions on your PC, or build a workflow manually.
          </div>
          <button
            type="button"
            onClick={onOpenSetup}
            className="px-3 py-1.5 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap shrink-0"
          >
            Connect Computer
          </button>
        </div>
      )}

      {isOutdatedBridge && (
        <div className="rounded-lg bg-surface-container border border-primary/40 px-3.5 py-3 text-[12px] text-on-surface-variant">
          {bridgeVersion !== REQUIRED_BRIDGE_VERSION ? (
            <>
              Your running bridge is <span className="font-mono text-on-surface">v{bridgeVersion || 'older'}</span>. Re-download{' '}
              <a
                href="/api/hands/download/jarvis_hands_bridge.py"
                download="jarvis_hands_bridge.py"
                className="text-primary underline font-medium"
              >
                jarvis_hands_bridge.py
              </a>{' '}
              (v{REQUIRED_BRIDGE_VERSION}) and restart it to enable live task recording.
            </>
          ) : isMacOrLinux ? (
            <>
              Live recording on {formatPlatformLabel(bridgePlatform)} requires the optional{' '}
              <span className="font-mono text-on-surface">pynput</span> package (
              <span className="font-mono text-on-surface">pip install pynput</span>), then restart the bridge.
            </>
          ) : (
            <>Live input recording is unavailable in this bridge session. Restart the bridge and reconnect.</>
          )}
        </div>
      )}

      <div className="flex flex-col gap-3">
        <label className="flex flex-col gap-1">
          <span className="font-label text-[12px] font-semibold text-on-surface">Task name</span>
          <input
            type="text"
            maxLength={100}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              if (error) setError(null);
            }}
            placeholder="e.g. Open Morning Workspace, Post Reel Draft"
            className="h-10 rounded-lg bg-surface-container-lowest border border-outline-variant px-3 text-[13px] text-on-surface placeholder:text-outline focus:outline-none focus:border-primary"
          />
        </label>

        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="record-task-desc" className="font-label text-[12px] font-semibold text-on-surface">
              Short narration or notes (optional)
            </label>
            {speechSupported && (
              <button
                type="button"
                onClick={toggleDictation}
                className={`inline-flex items-center gap-1 text-[11px] font-medium cursor-pointer whitespace-nowrap ${
                  dictating ? 'text-error' : 'text-primary hover:underline'
                }`}
              >
                <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                  {dictating ? 'mic_off' : 'mic'}
                </span>
                {dictating ? 'Stop dictating' : 'Dictate'}
              </button>
            )}
          </div>
          <textarea
            id="record-task-desc"
            rows={2}
            maxLength={600}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="Briefly explain what the steps do so AI can convert them into a crisp, reusable workflow."
            className="w-full rounded-lg bg-surface-container-lowest border border-outline-variant px-3 py-2 text-[13px] text-on-surface placeholder:text-outline focus:outline-none focus:border-primary"
          />
        </div>

        <label className="inline-flex items-center gap-2 text-[12px] text-on-surface-variant cursor-pointer select-none">
          <input
            type="checkbox"
            checked={captureCheckpoints}
            onChange={(e) => setCaptureCheckpoints(e.target.checked)}
            className="accent-primary cursor-pointer"
          />
          Capture screenshot checkpoints on clicks (stored only in this browser)
        </label>
      </div>

      {error && (
        <div
          role="alert"
          className="rounded-lg bg-error-container/60 border border-error/40 px-3 py-2 text-[12px] text-on-error-container"
        >
          {error}
        </div>
      )}

      <div className="flex items-center gap-2.5 flex-wrap">
        <button
          type="button"
          disabled={!canRecordLive || starting}
          onClick={() => void handleStartRecording()}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-45 cursor-pointer whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            radio_button_checked
          </span>
          {starting ? 'Starting…' : 'Start Recording'}
        </button>
        <button
          type="button"
          onClick={handleBuildManually}
          className="px-3.5 py-2 rounded-lg bg-surface-container border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer whitespace-nowrap"
        >
          Build Manually
        </button>
      </div>

      <p className="text-[11px] text-on-surface-variant">
        Avoid typing passwords while recording — mark sensitive steps to pause during replay.
      </p>
    </div>
  );
}

interface DesktopHandsWorkflowsViewProps {
  workflows: SavedWorkflow[];
  isBusy: boolean;
  bridgeConnected: boolean;
  onRunWorkflow: (workflow: SavedWorkflow) => void;
  onEditWorkflow: (workflow: SavedWorkflow) => void;
  onDeleteWorkflow: (id: string) => Promise<void>;
  onRecordNew: () => void;
}

export function DesktopHandsWorkflowsView({
  workflows,
  isBusy,
  bridgeConnected,
  onRunWorkflow,
  onEditWorkflow,
  onDeleteWorkflow,
  onRecordNew,
}: DesktopHandsWorkflowsViewProps) {
  const [search, setSearch] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return workflows;
    return workflows.filter(
      (w) =>
        w.name.toLowerCase().includes(q) || w.description.toLowerCase().includes(q)
    );
  }, [workflows, search]);

  const handleConfirmDelete = async (id: string) => {
    setDeletingId(id);
    try {
      await onDeleteWorkflow(id);
    } finally {
      setDeletingId(null);
      setConfirmDeleteId(null);
    }
  };

  if (workflows.length === 0) {
    return (
      <div className="p-10 text-center flex flex-col items-center gap-3">
        <span className="material-symbols-outlined text-[32px] text-outline" aria-hidden="true">
          playlist_play
        </span>
        <div className="max-w-sm">
          <h3 className="font-title text-[15px] font-semibold text-on-surface">
            No saved workflows yet
          </h3>
          <p className="mt-1 text-[12px] leading-relaxed text-on-surface-variant">
            Record a routine once — like opening your morning workspace — then replay it anytime by clicking Run or asking by voice or chat.
          </p>
        </div>
        <button
          type="button"
          onClick={onRecordNew}
          className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container cursor-pointer whitespace-nowrap"
        >
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            radio_button_checked
          </span>
          Record First Task
        </button>
      </div>
    );
  }

  return (
    <div className="p-6 flex flex-col gap-4">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div>
          <h3 className="font-title text-[15px] font-semibold text-on-surface">
            Saved Workflows
          </h3>
          <p className="text-[12px] text-on-surface-variant">
            Say &ldquo;run [workflow name]&rdquo; in chat or voice, or click Run below.
          </p>
        </div>
        <button
          type="button"
          onClick={onRecordNew}
          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-container border border-outline-variant font-label text-[12px] font-semibold text-on-surface hover:border-primary cursor-pointer whitespace-nowrap shrink-0"
        >
          <span className="material-symbols-outlined text-[15px] text-primary" aria-hidden="true">
            add
          </span>
          Record New
        </button>
      </div>

      {workflows.length >= 4 && (
        <div className="relative max-w-sm">
          <span
            className="material-symbols-outlined text-[17px] text-on-surface-variant absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none"
            aria-hidden="true"
          >
            search
          </span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter workflows"
            aria-label="Filter saved workflows"
            className="w-full h-8 pl-8 pr-3 rounded-md bg-surface-container-lowest border border-outline-variant text-[12px] text-on-surface placeholder:text-outline focus:outline-none focus:border-primary"
          />
        </div>
      )}

      {!bridgeConnected && (
        <p className="text-[12px] text-on-surface-variant">
          Connect your computer to replay saved workflows live.
        </p>
      )}

      <ul className="divide-y divide-outline-variant/60 border-y border-outline-variant/60">
        {filtered.map((wf) => {
          const confirming = confirmDeleteId === wf.id;
          return (
            <li
              key={wf.id}
              className="py-3.5 flex items-start justify-between gap-4 flex-wrap"
            >
              <div className="min-w-0 flex-1">
                <p className="font-title text-[14px] font-semibold text-on-surface truncate">
                  {wf.name}
                </p>
                {wf.description && (
                  <p className="mt-0.5 text-[12px] leading-relaxed text-on-surface-variant line-clamp-2">
                    {wf.description}
                  </p>
                )}
                <p className="mt-1 font-mono text-[11px] text-on-surface-variant tabular-nums">
                  {wf.steps.length} {wf.steps.length === 1 ? 'step' : 'steps'}
                  {wf.checkpointCount > 0
                    ? ` · ${wf.checkpointCount} ${wf.checkpointCount === 1 ? 'checkpoint' : 'checkpoints'}`
                    : ''}
                  {wf.runCount > 0 ? ` · Run ${wf.runCount}×` : ''}
                </p>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                {confirming ? (
                  <>
                    <button
                      type="button"
                      disabled={deletingId === wf.id}
                      onClick={() => void handleConfirmDelete(wf.id)}
                      className="px-2.5 py-1.5 rounded-md bg-error text-on-error text-[12px] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer whitespace-nowrap"
                    >
                      {deletingId === wf.id ? 'Deleting…' : 'Confirm?'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(null)}
                      className="px-2.5 py-1.5 rounded-md text-[12px] text-on-surface-variant hover:text-on-surface cursor-pointer whitespace-nowrap"
                    >
                      Cancel
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => onRunWorkflow(wf)}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-md bg-primary text-on-primary font-label text-[12px] font-semibold hover:bg-primary-container disabled:opacity-45 cursor-pointer whitespace-nowrap"
                    >
                      <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                        play_arrow
                      </span>
                      Run
                    </button>
                    <button
                      type="button"
                      onClick={() => onEditWorkflow(wf)}
                      aria-label={`Edit ${wf.name}`}
                      className="px-2.5 py-1.5 rounded-md bg-surface-container border border-outline-variant text-[12px] font-medium text-on-surface hover:border-primary cursor-pointer whitespace-nowrap"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmDeleteId(wf.id)}
                      aria-label={`Delete ${wf.name}`}
                      className="w-8 h-8 inline-flex items-center justify-center rounded-md text-on-surface-variant hover:text-error hover:bg-surface-container-high cursor-pointer"
                    >
                      <span className="material-symbols-outlined text-[17px]" aria-hidden="true">
                        delete
                      </span>
                    </button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {filtered.length === 0 && (
        <p className="py-4 text-center text-[12px] text-on-surface-variant">
          No workflows match &ldquo;{search}&rdquo;.
        </p>
      )}
    </div>
  );
}
