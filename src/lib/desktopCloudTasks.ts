/**
 * Stage 9.2A — Desktop Cloud Task Handlers & Honest Capability Advertisement
 *
 * Bridges allow-listed Stage 7 control-plane tasks claimed by the desktop/Windows
 * receiver directly to the existing execution engines (DesktopExecutionProviderManager,
 * Browser CDP manager endpoints, Hybrid skill planner, Perception status engine).
 *
 * Rules:
 * - Zero duplicate task engines or approval bypasses.
 * - Never advertise unavailable capabilities (e.g. browser.cdp when disconnected).
 * - Preserve AbortSignal cancellation and fail closed on missing dependencies.
 */

import type {
  BridgeStatus,
  DesktopExecutionProviderManager,
  NativeDesktopHostAdapter,
} from './desktopExecutionProvider';
import {
  executeBrowserAction,
  executeBrowserBatch,
  getBrowserCdpStatus,
  getPerceptionStatus,
  isExecutableLocalVisionStep,
  listCompiledSkills,
  openBrowserTab,
  recordSkillRun,
  requestHybridPlan,
  sanitizePlannedAction,
  switchBrowserTab,
} from './desktopHands';
import type { CloudTaskRecord, DeviceCapability } from '../types/controlPlane';
import type {
  BrowserCdpStatus,
  CompiledSkill,
  DesktopHandsAction,
  HybridBridgeCapabilities,
  HybridPlanStep,
  PerceptionStatusSnapshot,
} from '../types/jarvis';

export interface DesktopCapabilityInputs {
  bridgeStatus: Pick<BridgeStatus, 'connected' | 'authorized' | 'capabilities'> | null;
  nativeAvailable?: boolean;
  browserCdpConnected?: boolean;
  browserCdpAuthorized?: boolean;
  perceptionAvailable?: boolean;
}

/**
 * Computes strictly truthful device capabilities for desktop/Windows registration
 * and presence updates. Unavailable capabilities are omitted.
 */
export function computeDesktopAdvertisedCapabilities(
  input: DesktopCapabilityInputs
): DeviceCapability[] {
  const status = input.bridgeStatus;
  if (!status || !status.connected || !status.authorized) {
    return [];
  }

  const caps: DeviceCapability[] = ['ui.control', 'task.approval_local'];

  if (input.nativeAvailable) {
    caps.push('desktop.native_ipc');
  }
  if (status.capabilities.modes?.system !== false) {
    caps.push('desktop.input');
  }
  if (status.capabilities.modes?.uia === true) {
    caps.push('desktop.uia');
  }
  if (status.capabilities.screenCapture !== false) {
    caps.push('desktop.screen_preview');
  }
  if (status.capabilities.hybrid === true) {
    caps.push('desktop.skill_fast_path');
  }
  if (input.nativeAvailable || input.perceptionAvailable === true) {
    caps.push('perception.stream');
  }
  if (input.browserCdpConnected === true && input.browserCdpAuthorized === true) {
    caps.push('browser.cdp');
  }

  return Array.from(new Set(caps));
}

export type NormalizedCloudDesktopStep =
  | { kind: 'input'; action: DesktopHandsAction }
  | { kind: 'focus_window'; step: HybridPlanStep };

const ALLOWED_CONTROL_BATCH_ACTIONS = new Set([
  'click',
  'double_click',
  'type',
  'press',
  'hotkey',
  'scroll',
  'wait',
  'focus_window',
]);

/**
 * Translates Stage 7 / Android `desktop.action_batch` actions (`{ type, ... }`)
 * into local DesktopHandsAction objects or system `focus_window` HybridPlanSteps.
 */
export function normalizeCloudDesktopActions(
  rawActions: unknown
): { ok: true; steps: NormalizedCloudDesktopStep[] } | { ok: false; error: string } {
  if (!Array.isArray(rawActions) || rawActions.length === 0) {
    return { ok: false, error: 'desktop.action_batch requires at least one action.' };
  }
  if (rawActions.length > 20) {
    return { ok: false, error: 'desktop.action_batch exceeds the 20-action limit.' };
  }

  const steps: NormalizedCloudDesktopStep[] = [];
  for (let i = 0; i < rawActions.length; i += 1) {
    const raw = rawActions[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `Action #${i + 1} must be an object.` };
    }
    const obj = raw as Record<string, unknown>;
    const rawType = String(obj.type ?? obj.action ?? '').trim().toLowerCase();
    if (!ALLOWED_CONTROL_BATCH_ACTIONS.has(rawType)) {
      return { ok: false, error: `Action "${rawType || 'unknown'}" is not allow-listed.` };
    }
    if (rawType === 'focus_window') {
      const targetTitle =
        typeof obj.windowTitle === 'string'
          ? obj.windowTitle.trim()
          : typeof obj.targetLabel === 'string'
            ? obj.targetLabel.trim()
            : typeof obj.title === 'string'
              ? obj.title.trim()
              : '';
      const appName = typeof obj.app === 'string' ? obj.app.trim() : undefined;
      steps.push({
        kind: 'focus_window',
        step: {
          id: `cloud_focus_${i + 1}`,
          mode: 'system',
          action: 'focus_window',
          targetLabel: targetTitle || appName || 'Target window',
          windowTitle: targetTitle || undefined,
          app: appName || undefined,
          waitMs:
            typeof obj.waitMs === 'number' && Number.isFinite(obj.waitMs)
              ? Math.max(50, Math.min(3000, Math.round(obj.waitMs)))
              : undefined,
        },
      });
      continue;
    }

    steps.push({
      kind: 'input',
      action: sanitizePlannedAction({
        ...obj,
        action: rawType,
      }),
    });
  }

  return { ok: true, steps };
}

export interface DesktopCloudTaskDeps {
  getPerceptionStatus: () => Promise<PerceptionStatusSnapshot | null>;
  getBrowserCdpStatus: () => Promise<BrowserCdpStatus | null>;
  openBrowserTab: typeof openBrowserTab;
  executeBrowserAction: typeof executeBrowserAction;
  switchBrowserTab: typeof switchBrowserTab;
  executeBrowserBatch: typeof executeBrowserBatch;
  listCompiledSkills: (query?: string) => Promise<{ skills: CompiledSkill[]; storageMode?: string }>;
  requestHybridPlan: typeof requestHybridPlan;
  recordSkillRun: typeof recordSkillRun;
}

const DEFAULT_DEPS: DesktopCloudTaskDeps = {
  getPerceptionStatus,
  getBrowserCdpStatus,
  openBrowserTab,
  executeBrowserAction,
  switchBrowserTab,
  executeBrowserBatch,
  listCompiledSkills,
  requestHybridPlan,
  recordSkillRun,
};

export interface DesktopCloudTaskOutcome {
  ok: boolean;
  summary: string;
  error?: string;
  updatedBrowserStatus?: BrowserCdpStatus;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve(false);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function stringParamMap(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string') out[k] = v;
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = String(v);
  }
  return out;
}

export async function executeDesktopCloudTask(opts: {
  task: CloudTaskRecord;
  signal: AbortSignal;
  bridgeConnected: boolean;
  bridgePlatform?: string;
  bridgeVersion?: string;
  bridgeModes?: HybridBridgeCapabilities | null;
  providerManager: Pick<DesktopExecutionProviderManager, 'execute'> | null;
  nativeAdapter?: Pick<
    NativeDesktopHostAdapter,
    'isAvailable' | 'getWindowInfo' | 'pollPerceptionEvents'
  > | null;
  reportProgress?: (pct: number, stage: string) => Promise<void>;
  deps?: Partial<DesktopCloudTaskDeps>;
}): Promise<DesktopCloudTaskOutcome> {
  const { task, signal, providerManager, nativeAdapter, reportProgress } = opts;
  const deps: DesktopCloudTaskDeps = { ...DEFAULT_DEPS, ...opts.deps };

  if (!providerManager || !opts.bridgeConnected) {
    return { ok: false, summary: 'Local bridge disconnected.', error: 'Bridge unavailable.' };
  }
  if (signal.aborted) {
    return { ok: false, summary: 'Cancelled before execution.', error: 'Aborted.' };
  }

  const payload =
    task.payload && typeof task.payload === 'object' && !Array.isArray(task.payload)
      ? (task.payload as Record<string, unknown>)
      : {};

  // 1. Connectivity & health pings
  if (task.taskType === 'task.status_ping' || task.taskType === 'windows.health_check') {
    return {
      ok: true,
      summary: `Connected (${opts.bridgePlatform || 'desktop'}, v${opts.bridgeVersion || '?'}).`,
    };
  }

  // 2. Desktop screen preview
  if (task.taskType === 'desktop.capture_preview') {
    const quality = payload.quality === 'fast' ? 68 : 78;
    const maxWidth = payload.quality === 'fast' ? 1280 : 1920;
    const cap = await providerManager.execute({
      type: 'capture_screen',
      options: { maxWidth, quality },
      taskId: task.taskId,
    });
    return {
      ok: cap.ok,
      summary: cap.ok ? 'Captured desktop preview.' : cap.error || 'Preview failed.',
      error: cap.error,
    };
  }

  // 3. Desktop action batch (normalized from control-plane schema)
  if (task.taskType === 'desktop.action_batch') {
    const norm = normalizeCloudDesktopActions(payload.actions);
    if (norm.ok === false) {
      return { ok: false, summary: norm.error, error: norm.error };
    }
    let executed = 0;
    let i = 0;
    while (i < norm.steps.length) {
      if (signal.aborted) {
        return { ok: false, summary: 'Cancelled during desktop action batch.', error: 'Aborted.' };
      }
      const item = norm.steps[i];
      if (item.kind === 'focus_window') {
        const res = await providerManager.execute({
          type: 'hybrid_step',
          step: item.step,
          taskId: task.taskId,
        });
        if (!res.ok) {
          return {
            ok: false,
            summary: res.error || `Failed to focus window "${item.step.targetLabel}".`,
            error: res.error || 'Window focus failed.',
          };
        }
        executed += 1;
        i += 1;
        continue;
      }

      // Group consecutive pointer/keyboard actions cleanly
      const batch: DesktopHandsAction[] = [];
      while (i < norm.steps.length && norm.steps[i].kind === 'input') {
        const inputStep = norm.steps[i] as Extract<NormalizedCloudDesktopStep, { kind: 'input' }>;
        batch.push(inputStep.action);
        i += 1;
      }
      const execRes = await providerManager.execute({
        type: 'actions_batch',
        actions: batch,
        taskId: task.taskId,
      });
      if (!execRes.ok) {
        return {
          ok: false,
          summary: execRes.error || 'Desktop action batch failed.',
          error: execRes.error || 'Batch failed.',
        };
      }
      executed += batch.length;
    }

    return {
      ok: true,
      summary: `Executed ${executed} approved action(s).`,
    };
  }

  // 4. Perception snapshot (reuses existing native IPC & server perception status)
  if (task.taskType === 'perception.snapshot') {
    const parts: string[] = [];
    let hasPerceptionSource = false;

    if (nativeAdapter?.isAvailable()) {
      const [winInfo, nativeEvents] = await Promise.all([
        nativeAdapter.getWindowInfo?.().catch(() => null) ?? Promise.resolve(null),
        nativeAdapter.pollPerceptionEvents?.(10).catch(() => []) ?? Promise.resolve([]),
      ]);
      if (signal.aborted) {
        return { ok: false, summary: 'Cancelled during perception snapshot.', error: 'Aborted.' };
      }
      if (winInfo) {
        hasPerceptionSource = true;
        const backend = winInfo.backend ? ` (${winInfo.backend})` : '';
        parts.push(`Active window: ${winInfo.title || 'Unknown'}${backend}`);
      }
      if (nativeEvents.length > 0) {
        hasPerceptionSource = true;
        parts.push(`Native events buffered: ${nativeEvents.length}`);
      }
    }

    const perc = await deps.getPerceptionStatus().catch(() => null);
    if (signal.aborted) {
      return { ok: false, summary: 'Cancelled during perception snapshot.', error: 'Aborted.' };
    }
    if (perc) {
      hasPerceptionSource = true;
      parts.push(
        `Stream: ${perc.streamState}${perc.activeWindow ? ` · Window: ${perc.activeWindow}` : ''} · Observed events: ${perc.metrics.eventsReceived}`
      );
    }

    const browserStatus = await deps.getBrowserCdpStatus().catch(() => null);
    if (browserStatus?.connected) {
      const activeTab = browserStatus.tabs.find((t) => t.id === browserStatus.activeTabId);
      if (activeTab) {
        parts.push(`Browser tab: ${activeTab.title || activeTab.url}`);
      } else {
        parts.push(`Browser CDP connected (${browserStatus.tabs.length} tab(s))`);
      }
    }

    if (!hasPerceptionSource) {
      return {
        ok: false,
        summary: 'Perception stream is unavailable on the connected desktop host.',
        error: 'Perception unavailable.',
      };
    }

    return {
      ok: true,
      summary: parts.join(' | '),
      updatedBrowserStatus: browserStatus ?? undefined,
    };
  }

  // 5. Learned SQLite skill execution (reuses existing skills registry + hybrid planner)
  if (task.taskType === 'desktop.skill_run') {
    const skillId = typeof payload.skillId === 'string' ? payload.skillId.trim() : '';
    if (!skillId) {
      return {
        ok: false,
        summary: 'desktop.skill_run requires a valid skillId.',
        error: 'Missing skillId.',
      };
    }

    const { skills } = await deps.listCompiledSkills();
    if (signal.aborted) {
      return { ok: false, summary: 'Cancelled before skill execution.', error: 'Aborted.' };
    }
    const matchedSkill = skills.find((s) => s.id === skillId);
    if (!matchedSkill) {
      return {
        ok: false,
        summary: `Saved skill "${skillId}" was not found on this desktop host.`,
        error: 'Skill not found.',
      };
    }

    await reportProgress?.(25, `Planning saved skill "${matchedSkill.name}"`);
    const variables = stringParamMap(payload.params ?? payload.variables);
    const browserStatus = await deps.getBrowserCdpStatus().catch(() => null);
    const plan = await deps.requestHybridPlan({
      goal: matchedSkill.triggers[0] || matchedSkill.name,
      platform: opts.bridgePlatform || 'win32',
      bridgeCapabilities: {
        system: opts.bridgeModes?.system !== false,
        browser: Boolean(opts.bridgeModes?.browser) || Boolean(browserStatus?.connected),
        uia: Boolean(opts.bridgeModes?.uia),
        vision: opts.bridgeModes?.vision !== false,
      },
      variables,
      skillId: matchedSkill.id,
      signal,
    });
    if (signal.aborted) {
      return { ok: false, summary: 'Cancelled during skill planning.', error: 'Aborted.' };
    }
    if (plan.matchedSkillId && plan.matchedSkillId !== matchedSkill.id) {
      return {
        ok: false,
        summary: `Skill plan mismatch for "${matchedSkill.id}".`,
        error: 'Skill mismatch.',
      };
    }

    const directSteps = plan.steps.filter((s) => isExecutableLocalVisionStep(s));
    const hasVisionTail = plan.steps.some((s) => !isExecutableLocalVisionStep(s));
    if (directSteps.length === 0 || hasVisionTail) {
      return {
        ok: false,
        summary: `Skill "${matchedSkill.name}" requires interactive vision mode and cannot run unattended.`,
        error: 'Skill contains non-direct vision steps.',
      };
    }

    const allBrowserSteps = directSteps.every(
      (s) =>
        s.mode === 'browser' || s.action.startsWith('browser_') || s.action === 'open_url_or_search'
    );
    const startedMs = Date.now();

    if (allBrowserSteps) {
      if (!browserStatus?.connected) {
        return {
          ok: false,
          summary: `Skill "${matchedSkill.name}" requires Browser CDP, which is disconnected.`,
          error: 'Browser CDP not connected.',
        };
      }
      await reportProgress?.(55, `Executing browser skill "${matchedSkill.name}"`);
      const cdpRes = await deps.executeBrowserBatch({
        steps: directSteps as unknown as Array<Record<string, unknown>>,
        taskName: matchedSkill.name,
      });
      if (!cdpRes.ok) {
        await deps
          .recordSkillRun(matchedSkill.id, {
            goal: matchedSkill.name,
            planSource: 'skill',
            status: cdpRes.paused ? 'paused' : 'failed',
            aiCalls: plan.aiCalls ?? 0,
            totalMs: Date.now() - startedMs,
            stepsCompleted: cdpRes.stepsCompleted,
            stepsTotal: cdpRes.stepsTotal,
            errorMessage: cdpRes.error || cdpRes.safetyReason || 'Browser skill execution failed.',
          })
          .catch(() => undefined);
        return {
          ok: false,
          summary:
            cdpRes.paused && cdpRes.requiresConfirmation
              ? cdpRes.safetyReason || `Skill "${matchedSkill.name}" paused pending safety confirmation.`
              : cdpRes.error || `Browser skill "${matchedSkill.name}" failed.`,
          error: cdpRes.error || cdpRes.safetyReason || 'Browser skill failed.',
          updatedBrowserStatus: cdpRes.status,
        };
      }

      await deps
        .recordSkillRun(matchedSkill.id, {
          goal: matchedSkill.name,
          planSource: 'skill',
          status: 'completed',
          aiCalls: plan.aiCalls ?? 0,
          totalMs: Date.now() - startedMs,
          stepsCompleted: cdpRes.stepsCompleted,
          stepsTotal: cdpRes.stepsTotal,
        })
        .catch(() => undefined);
      return {
        ok: true,
        summary: `Executed skill "${matchedSkill.name}" (${cdpRes.stepsCompleted}/${cdpRes.stepsTotal} browser step(s)).`,
        updatedBrowserStatus: cdpRes.status,
      };
    }

    // Direct/hybrid/UIA desktop skill steps
    let executed = 0;
    for (let idx = 0; idx < directSteps.length; idx += 1) {
      if (signal.aborted) {
        await deps
          .recordSkillRun(matchedSkill.id, {
            goal: matchedSkill.name,
            planSource: 'skill',
            status: 'stopped',
            aiCalls: plan.aiCalls ?? 0,
            totalMs: Date.now() - startedMs,
            stepsCompleted: executed,
            stepsTotal: directSteps.length,
            errorMessage: 'Cancelled before completion.',
          })
          .catch(() => undefined);
        return { ok: false, summary: 'Skill cancelled during execution.', error: 'Aborted.' };
      }
      const step = directSteps[idx];
      const pct = Math.min(90, 35 + Math.round(((idx + 1) / directSteps.length) * 55));
      await reportProgress?.(pct, `Running step ${idx + 1}/${directSteps.length}: ${step.targetLabel || step.action}`);
      const res = await providerManager.execute({
        type: 'hybrid_step',
        step,
        taskId: task.taskId,
      });
      if (!res.ok) {
        await deps
          .recordSkillRun(matchedSkill.id, {
            goal: matchedSkill.name,
            planSource: 'skill',
            status: 'failed',
            aiCalls: plan.aiCalls ?? 0,
            totalMs: Date.now() - startedMs,
            stepsCompleted: executed,
            stepsTotal: directSteps.length,
            errorMessage: res.error || `Step ${idx + 1} failed.`,
          })
          .catch(() => undefined);
        return {
          ok: false,
          summary: res.error || `Skill "${matchedSkill.name}" failed at step ${idx + 1}.`,
          error: res.error || 'Skill step failed.',
        };
      }
      executed += 1;
    }

    await deps
      .recordSkillRun(matchedSkill.id, {
        goal: matchedSkill.name,
        planSource: 'skill',
        status: 'completed',
        aiCalls: plan.aiCalls ?? 0,
        totalMs: Date.now() - startedMs,
        stepsCompleted: executed,
        stepsTotal: directSteps.length,
      })
      .catch(() => undefined);

    return {
      ok: true,
      summary: `Executed skill "${matchedSkill.name}" (${executed} step(s)).`,
    };
  }

  // 6. Browser CDP navigation
  if (task.taskType === 'browser.navigate') {
    const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '';
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      return { ok: false, summary: 'Invalid browser navigation URL.', error: 'Invalid URL.' };
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      return {
        ok: false,
        summary: 'Only http:// and https:// URLs are permitted.',
        error: 'Disallowed URL scheme.',
      };
    }

    const browserStatus = await deps.getBrowserCdpStatus().catch(() => null);
    if (!browserStatus?.connected || !browserStatus.authorized) {
      return {
        ok: false,
        summary: 'Browser CDP is not connected on this desktop host.',
        error: 'Browser CDP not connected.',
        updatedBrowserStatus: browserStatus ?? undefined,
      };
    }
    if (signal.aborted) {
      return { ok: false, summary: 'Cancelled before browser navigation.', error: 'Aborted.' };
    }

    const res =
      payload.newTab === false && browserStatus.activeTabId
        ? await deps.executeBrowserAction({
            action: 'browser_open_url',
            url: parsedUrl.toString(),
            tabId: browserStatus.activeTabId,
            userAuthorized: true,
          })
        : await deps.openBrowserTab(parsedUrl.toString(), true);

    return {
      ok: res.ok,
      summary: res.ok
        ? res.summary || `Opened ${parsedUrl.toString()}`
        : res.error || 'Browser navigation failed.',
      error: res.ok ? undefined : res.error || 'Browser navigation failed.',
      updatedBrowserStatus: res.status,
    };
  }

  // 7. Browser CDP allow-listed action
  if (task.taskType === 'browser.action') {
    const op = typeof payload.action === 'string' ? payload.action.trim().toLowerCase() : '';
    const browserStatus = await deps.getBrowserCdpStatus().catch(() => null);
    if (!browserStatus?.connected || !browserStatus.authorized) {
      return {
        ok: false,
        summary: 'Browser CDP is not connected on this desktop host.',
        error: 'Browser CDP not connected.',
        updatedBrowserStatus: browserStatus ?? undefined,
      };
    }
    if (signal.aborted) {
      return { ok: false, summary: 'Cancelled before browser action.', error: 'Aborted.' };
    }

    const tabId = typeof payload.tabId === 'string' ? payload.tabId.trim() : undefined;
    const targetLabel =
      typeof payload.targetLabel === 'string'
        ? payload.targetLabel
        : typeof payload.controlName === 'string'
          ? payload.controlName
          : undefined;
    const selector = typeof payload.selector === 'string' ? payload.selector : undefined;
    const role = typeof payload.role === 'string' ? payload.role : undefined;
    const label = typeof payload.label === 'string' ? payload.label : undefined;
    const placeholder = typeof payload.placeholder === 'string' ? payload.placeholder : undefined;

    if (op === 'focus_tab') {
      const switchId = tabId || browserStatus.activeTabId;
      if (!switchId) {
        return {
          ok: false,
          summary: 'No browser tab ID available to focus.',
          error: 'Missing tabId.',
          updatedBrowserStatus: browserStatus,
        };
      }
      const res = await deps.switchBrowserTab(switchId);
      return {
        ok: res.ok,
        summary: res.ok ? `Focused browser tab ${switchId}.` : res.error || 'Failed to switch tab.',
        error: res.ok ? undefined : res.error || 'Failed to switch tab.',
        updatedBrowserStatus: res.status,
      };
    }

    let step: Record<string, unknown> | null = null;
    if (op === 'click') {
      step = {
        action: 'browser_click',
        tabId,
        targetLabel,
        controlName: typeof payload.controlName === 'string' ? payload.controlName : targetLabel,
        selector,
        role,
        label,
        userAuthorized: true,
      };
    } else if (op === 'type') {
      if (typeof payload.text !== 'string') {
        return {
          ok: false,
          summary: 'browser.action type requires a text string.',
          error: 'Missing text parameter.',
          updatedBrowserStatus: browserStatus,
        };
      }
      step = {
        action: 'browser_fill',
        tabId,
        text: payload.text,
        pressEnter: Boolean(payload.pressEnter),
        targetLabel,
        controlName: typeof payload.controlName === 'string' ? payload.controlName : targetLabel,
        selector,
        role,
        label,
        placeholder,
        userAuthorized: true,
      };
    } else if (op === 'scroll') {
      const hasDelta = typeof payload.deltaY === 'number' && Number.isFinite(payload.deltaY);
      const hasLocator = Boolean(targetLabel || selector || label || role);
      step =
        !hasDelta && hasLocator
          ? {
              action: 'browser_scroll_to_element',
              tabId,
              targetLabel,
              controlName: typeof payload.controlName === 'string' ? payload.controlName : targetLabel,
              selector,
              role,
              label,
            }
          : {
              action: 'browser_scroll',
              tabId,
              deltaY: hasDelta ? Math.round(Number(payload.deltaY)) : 400,
            };
    } else if (op === 'wait') {
      const hasLocator = Boolean(targetLabel || selector || label || role || placeholder);
      if (hasLocator) {
        step = {
          action: 'browser_wait_for_element',
          tabId,
          targetLabel,
          controlName: typeof payload.controlName === 'string' ? payload.controlName : targetLabel,
          selector,
          role,
          label,
          placeholder,
          waitMs: typeof payload.waitMs === 'number' ? payload.waitMs : undefined,
        };
      } else if (payload.waitForNavigation === true) {
        step = {
          action: 'browser_wait_for_navigation',
          tabId,
          waitMs: typeof payload.waitMs === 'number' ? payload.waitMs : undefined,
        };
      } else {
        const waitMs =
          typeof payload.waitMs === 'number' && Number.isFinite(payload.waitMs)
            ? Math.max(50, Math.min(10_000, Math.round(payload.waitMs)))
            : 400;
        const completed = await sleepAbortable(waitMs, signal);
        if (!completed) {
          return {
            ok: false,
            summary: 'Cancelled during browser wait.',
            error: 'Aborted.',
            updatedBrowserStatus: browserStatus,
          };
        }
        return {
          ok: true,
          summary: `Waited ${waitMs}ms on connected Browser CDP session.`,
          updatedBrowserStatus: browserStatus,
        };
      }
    } else if (op === 'snapshot') {
      step = {
        action: payload.screenshot === true ? 'browser_capture_screenshot' : 'browser_inspect_ax_tree',
        tabId,
      };
    } else {
      return {
        ok: false,
        summary: `Browser action "${op || 'unknown'}" is not supported.`,
        error: 'Unsupported browser action.',
        updatedBrowserStatus: browserStatus,
      };
    }

    const res = await deps.executeBrowserAction(step);
    return {
      ok: res.ok,
      summary: res.ok
        ? res.summary || `Executed browser action "${op}".`
        : res.error || res.safetyReason || `Browser action "${op}" failed.`,
      error: res.ok ? undefined : res.error || res.safetyReason || 'Browser action failed.',
      updatedBrowserStatus: res.status,
    };
  }

  return {
    ok: false,
    summary: `Unsupported task type "${task.taskType}".`,
    error: 'Unsupported cloud task type.',
  };
}
