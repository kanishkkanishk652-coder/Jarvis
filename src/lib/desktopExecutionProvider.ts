import type {
  BridgeWsEvent,
  DesktopHandsAction,
  DesktopHandsFrame,
  HybridBridgeCapabilities,
  HybridPlanStep,
} from '../types/jarvis';
import {
  cancelBridgeQueue,
  captureBridgeScreen,
  checkBridgeHealth,
  clearSavedBridgeConfig,
  executeBridgeAction,
  executeBridgeActionsBatch,
  executeHybridStepHttp,
  HybridBridgeWsClient,
  normalizePairingToken,
  resumeBridge,
  rotateBridgeToken,
  stopBridge,
  validateBridgeUrl,
  writeSavedBridgeConfig,
  type BridgeActionResult,
  type BridgeBatchResult,
  type BridgeHealthResult,
  type CaptureOptions,
} from './desktopHands';
import { createTauriNativeAdapter } from './tauriNativeAdapter';

export type ExecutionEnvironmentKind = 'web_bridge' | 'native_desktop';

export type ProviderConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'unauthorized'
  | 'unreachable'
  | 'error';

export interface ProviderCapabilities {
  batch: boolean;
  hybrid: boolean;
  websocket: boolean;
  recording: boolean;
  globalEsc: boolean;
  tokenRotation: boolean;
  screenCapture: boolean;
  modes: HybridBridgeCapabilities | null;
}

export interface BridgeStatus {
  connected: boolean;
  authorized: boolean;
  state: ProviderConnectionState;
  providerKind: ExecutionEnvironmentKind;
  environment: ExecutionEnvironmentKind;
  tokenMode?: 'persistent' | 'ephemeral';
  persistentToken?: boolean;
  version?: string;
  platform?: string;
  screenWidth?: number;
  screenHeight?: number;
  halted?: boolean;
  haltReason?: string;
  wsConnected: boolean;
  capabilities: ProviderCapabilities;
  lastError?: string;
  checkedAt: number;
}

export type DesktopCommand =
  | { type: 'action'; action: DesktopHandsAction; taskId?: string }
  | { type: 'actions_batch'; actions: DesktopHandsAction[]; taskId?: string }
  | { type: 'hybrid_step'; step: HybridPlanStep; taskId?: string; runId?: string }
  | { type: 'capture_screen'; options?: CaptureOptions; taskId?: string };

export interface ExecutionResult {
  ok: boolean;
  commandType: DesktopCommand['type'];
  actionResult?: BridgeActionResult;
  batchResult?: BridgeBatchResult;
  hybridEvent?: BridgeWsEvent;
  frame?: DesktopHandsFrame;
  summary?: string;
  error?: string;
  halted?: boolean;
  failsafe?: boolean;
  unsupported?: boolean;
  durationMs: number;
}

export interface ProviderConnectOptions {
  url?: string;
  token?: string;
  silent?: boolean;
  persist?: boolean;
}

export interface ProviderControlResult {
  ok: boolean;
  status?: number;
  error?: string;
  state?: 'cancelled' | 'cancel_failed' | 'paused' | 'pause_requested' | 'resumed' | 'unavailable';
}

export interface RotateTokenResult {
  token: string;
  persistentToken: boolean;
  tokenMode: 'persistent' | 'ephemeral';
}

/**
 * Shared Stage One execution contract consumed by the Desktop Hands UI.
 * Both Mode A (WebBridgeProvider) and Mode B (NativeDesktopProvider / future Tauri host)
 * implement this contract so the React UI never couples directly to transport details.
 */
export interface DesktopExecutionProvider {
  readonly kind: ExecutionEnvironmentKind;
  readonly displayName: string;
  connect(options?: ProviderConnectOptions): Promise<BridgeStatus>;
  disconnect(): Promise<void>;
  getStatus(): Promise<BridgeStatus>;
  execute(command: DesktopCommand): Promise<ExecutionResult>;
  cancel(taskId: string, reason?: string, runId?: string): Promise<ProviderControlResult>;
  pause(taskId: string, reason?: string): Promise<ProviderControlResult>;
  resume(taskId: string): Promise<ProviderControlResult>;
  rotateToken?(): Promise<RotateTokenResult>;
  ensureRealtimeChannel?(): Promise<boolean>;
  sendRealtime?(payload: Record<string, unknown>): boolean;
  onRealtimeEvent?(listener: (ev: BridgeWsEvent) => void): () => void;
  onStateChange?(listener: (status: BridgeStatus) => void): () => void;
  getActiveCredentials?(): { url: string; token: string };
}

/**
 * Explicitly allow-listed Tauri 2 native host IPC command identifiers (Stage Two/Three).
 * Unrestricted shell commands are intentionally absent from this contract.
 */
export const NATIVE_DESKTOP_IPC_COMMANDS = {
  health: 'jarvis_desktop_health',
  execute: 'jarvis_desktop_execute',
  cancel: 'jarvis_desktop_cancel',
  pause: 'jarvis_desktop_pause',
  resume: 'jarvis_desktop_resume',
} as const;

/**
 * Additive Stage 6 / 6.1 Tauri 2 IPC commands (strictly allow-listed, zero shell access).
 */
export const NATIVE_DESKTOP_EXTENDED_COMMANDS = {
  sessionInit: 'jarvis_desktop_session_init',
  sessionReset: 'jarvis_desktop_session_reset',
  windowInfo: 'jarvis_desktop_window_info',
  perceptionEvents: 'jarvis_desktop_perception_events',
  workerStatus: 'jarvis_desktop_worker_status',
  offlineCapabilities: 'jarvis_desktop_offline_capabilities',
  vaultStatus: 'jarvis_desktop_vault_status',
  vaultDelete: 'jarvis_desktop_vault_delete',
  controlPlaneRequest: 'jarvis_desktop_control_plane_request',
  systemDiagnostics: 'jarvis_desktop_system_diagnostics',
  workerStart: 'jarvis_desktop_worker_start',
  workerStop: 'jarvis_desktop_worker_stop',
  bridgeStatus: 'jarvis_desktop_bridge_status',
  bridgePair: 'jarvis_desktop_bridge_pair',
  bridgeUnpair: 'jarvis_desktop_bridge_unpair',
  bridgeRotate: 'jarvis_desktop_bridge_rotate',
  bridgeExecute: 'jarvis_desktop_bridge_execute',
} as const;

export type NativeControlPlaneOperation =
  | 'status'
  | 'register_device'
  | 'rotate_credential'
  | 'revoke_device'
  | 'list_devices'
  | 'update_presence'
  | 'list_tasks'
  | 'get_task'
  | 'claim_task'
  | 'renew_lease'
  | 'ack_task'
  | 'update_progress'
  | 'cancel_task';

export interface NativeVaultStatus {
  available: boolean;
  backend: string;
  hasCredential: boolean;
  deviceId: string;
  error?: string | null;
}

export interface NativeControlPlaneBrokerRequest {
  operation: NativeControlPlaneOperation;
  apiBaseUrl: string;
  firebaseIdToken: string;
  deviceId: string;
  taskId?: string;
  stateFilter?: string;
  limit?: number;
  body?: Record<string, unknown>;
}

export interface NativeControlPlaneBrokerResponse {
  ok: boolean;
  status: number;
  storedInVault: boolean;
  vaultDeleted: boolean;
  errorCode?: string | null;
  error?: string | null;
  data?: Record<string, unknown> | null;
}

export interface NativeDesktopHostAdapter {
  isAvailable(): boolean;
  health(): Promise<{
    ready: boolean;
    authorized: boolean;
    sessionRequired?: boolean;
    sessionEstablished?: boolean;
    replayWindowMs?: number;
    pipeSecurityVerified?: boolean;
    platform?: string;
    version?: string;
    screenWidth?: number;
    screenHeight?: number;
    halted?: boolean;
    haltReason?: string;
    capabilities?: Partial<ProviderCapabilities>;
    error?: string;
  }>;
  execute(command: DesktopCommand): Promise<ExecutionResult>;
  cancel(taskId: string, reason?: string, runId?: string): Promise<ProviderControlResult>;
  pause(taskId: string, reason?: string): Promise<ProviderControlResult>;
  resume(taskId: string): Promise<ProviderControlResult>;
  resetSession?(): Promise<void>;
  getWindowInfo?(): Promise<import('./nativeIpcProtocol').NativeWindowInfo | null>;
  pollPerceptionEvents?(limit?: number): Promise<import('./nativeIpcProtocol').NativePerceptionPayload[]>;
  getWorkerStatus?(): Promise<import('./nativeIpcProtocol').NativeWorkerStatus | null>;
  getOfflineCapabilities?(): Promise<import('./nativeIpcProtocol').OfflineCapabilitiesMatrix | null>;
  getVaultStatus?(deviceId: string): Promise<NativeVaultStatus>;
  deleteVaultCredential?(deviceId: string): Promise<ProviderControlResult>;
  controlPlaneRequest?(req: NativeControlPlaneBrokerRequest): Promise<NativeControlPlaneBrokerResponse>;
  getSystemDiagnostics?(deviceId?: string): Promise<import('./nativeIpcProtocol').NativeSystemDiagnostics | null>;
  startWorker?(opts?: { manualRepair?: boolean }): Promise<{
    ok: boolean;
    worker?: import('./nativeIpcProtocol').NativeWorkerStatus;
    error?: string;
  }>;
  stopWorker?(): Promise<{
    ok: boolean;
    worker?: import('./nativeIpcProtocol').NativeWorkerStatus;
    error?: string;
  }>;
  bridgeStatus?(bridgeUrl?: string): Promise<NativeBridgeBrokerStatus>;
  bridgePair?(bridgeUrl: string, token: string): Promise<NativeBridgePairResult>;
  bridgeUnpair?(): Promise<{ success: boolean; error?: string | null }>;
  bridgeRotate?(bridgeUrl: string): Promise<{ success: boolean; previousTokenValidUntil?: number | null; error?: string | null }>;
  bridgeExecute?(
    bridgeUrl: string,
    endpoint: '/action' | '/actions_batch' | '/capture_screen' | '/health' | '/window_info',
    payload?: Record<string, unknown>
  ): Promise<NativeBridgeExecuteResult>;
}

export interface NativeBridgeBrokerStatus {
  vaultAvailable: boolean;
  hasToken: boolean;
  connected: boolean;
  bridgeUrl?: string | null;
  bridgeVersion?: string | null;
  os?: string | null;
  platform?: string | null;
  error?: string | null;
}

export interface NativeBridgePairResult {
  success: boolean;
  bridgeUrl: string;
  bridgeVersion?: string | null;
  error?: string | null;
}

export interface NativeBridgeExecuteResult {
  ok: boolean;
  status: number;
  data?: Record<string, unknown> | null;
  error?: string | null;
}

function emptyCapabilities(): ProviderCapabilities {
  return {
    batch: false,
    hybrid: false,
    websocket: false,
    recording: false,
    globalEsc: false,
    tokenRotation: false,
    screenCapture: false,
    modes: null,
  };
}

function makeDisconnectedStatus(
  kind: ExecutionEnvironmentKind,
  state: ProviderConnectionState = 'disconnected',
  lastError?: string,
  extra?: Partial<BridgeStatus>
): BridgeStatus {
  return {
    connected: false,
    authorized: false,
    state,
    providerKind: kind,
    environment: kind,
    wsConnected: false,
    capabilities: emptyCapabilities(),
    lastError,
    checkedAt: Date.now(),
    ...extra,
  };
}

function hasTauriInternals(): boolean {
  if (typeof window === 'undefined') return false;
  const w = window as unknown as Record<string, unknown>;
  return Boolean(w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__ === 'object');
}

export function detectDesktopExecutionEnvironment(
  nativeAdapter?: NativeDesktopHostAdapter
): ExecutionEnvironmentKind {
  if (nativeAdapter?.isAvailable()) return 'native_desktop';
  if (hasTauriInternals()) return 'native_desktop';
  return 'web_bridge';
}

function buildStatusFromHealth(
  health: BridgeHealthResult,
  wsConnected: boolean,
  state: ProviderConnectionState,
  lastError?: string
): BridgeStatus {
  const tokenMode: 'persistent' | 'ephemeral' | undefined =
    health.tokenMode === 'persistent' || health.tokenMode === 'ephemeral'
      ? health.tokenMode
      : typeof health.persistentToken === 'boolean'
        ? health.persistentToken
          ? 'persistent'
          : 'ephemeral'
        : undefined;
  const persistentToken =
    typeof health.persistentToken === 'boolean'
      ? health.persistentToken
      : tokenMode === 'persistent';

  return {
    connected: state === 'connected' && health.authorized,
    authorized: Boolean(health.authorized),
    state,
    providerKind: 'web_bridge',
    environment: 'web_bridge',
    tokenMode,
    persistentToken,
    version: health.version,
    platform: health.platform,
    screenWidth: health.screenWidth,
    screenHeight: health.screenHeight,
    halted: Boolean(health.halted),
    haltReason: health.haltReason,
    wsConnected,
    capabilities: {
      batch: Boolean(health.supportsBatch),
      hybrid: Boolean(health.supportsHybrid),
      websocket: Boolean(health.websocket),
      recording: Boolean(health.supportsRecording),
      globalEsc: Boolean(health.globalEsc),
      tokenRotation: true,
      screenCapture: true,
      modes: health.modes ?? null,
    },
    lastError,
    checkedAt: Date.now(),
  };
}

/**
 * Mode A execution provider: wraps the existing authenticated localhost HTTP/WebSocket bridge.
 * Preserves Phase 1A pairing security (in-memory token only, never persisted to localStorage).
 */
export class WebBridgeProvider implements DesktopExecutionProvider {
  public readonly kind: ExecutionEnvironmentKind = 'web_bridge';
  public readonly displayName = 'Local Web Bridge (HTTP/WS)';

  private bridgeUrl = '';
  private pairingToken = '';
  private status: BridgeStatus = makeDisconnectedStatus('web_bridge');
  private wsClient: HybridBridgeWsClient | null = null;
  private statusListeners = new Set<(status: BridgeStatus) => void>();
  private wsEventListeners = new Set<(ev: BridgeWsEvent) => void>();
  private wsUnsub: (() => void) | null = null;

  private emitStatus(next: BridgeStatus): void {
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  private ensureWsClient(): HybridBridgeWsClient {
    if (!this.wsClient) {
      this.wsClient = new HybridBridgeWsClient((connected) => {
        this.emitStatus({
          ...this.status,
          wsConnected: connected,
          checkedAt: Date.now(),
        });
      });
      this.wsUnsub = this.wsClient.onEvent((ev) => {
        if (ev.type === 'halted') {
          this.emitStatus({
            ...this.status,
            halted: true,
            haltReason: ev.reason || this.status.haltReason,
            checkedAt: Date.now(),
          });
        } else if (ev.type === 'resumed') {
          this.emitStatus({
            ...this.status,
            halted: false,
            haltReason: undefined,
            checkedAt: Date.now(),
          });
        }
        for (const listener of this.wsEventListeners) {
          listener(ev);
        }
      });
    }
    return this.wsClient;
  }

  public getActiveCredentials(): { url: string; token: string } {
    return { url: this.bridgeUrl, token: this.pairingToken };
  }

  public onStateChange(listener: (status: BridgeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public onRealtimeEvent(listener: (ev: BridgeWsEvent) => void): () => void {
    this.wsEventListeners.add(listener);
    return () => {
      this.wsEventListeners.delete(listener);
    };
  }

  public async connect(options?: ProviderConnectOptions): Promise<BridgeStatus> {
    const rawUrl = options?.url ?? this.bridgeUrl;
    const rawToken = options?.token ?? this.pairingToken;
    const validUrl = validateBridgeUrl(rawUrl);
    const cleanToken = normalizePairingToken(rawToken);

    if (!validUrl) {
      const next = makeDisconnectedStatus(
        'web_bridge',
        'unreachable',
        'Use http://localhost:47821 or http://127.0.0.1:47821.'
      );
      this.emitStatus(next);
      return next;
    }
    if (!cleanToken) {
      const next = makeDisconnectedStatus(
        'web_bridge',
        'unauthorized',
        'Paste the pairing token copied by the installer or shown in the terminal.'
      );
      this.emitStatus(next);
      return next;
    }

    this.emitStatus({
      ...this.status,
      state: 'connecting',
      lastError: undefined,
      checkedAt: Date.now(),
    });

    try {
      const health = await checkBridgeHealth(validUrl, cleanToken);
      if (!health.authorized) {
        this.wsClient?.disconnect();
        const modeHint =
          health.tokenMode === 'ephemeral'
            ? ' The running bridge is using a one-time token that resets on every restart.'
            : health.tokenMode === 'persistent'
              ? ' The running bridge is using a saved token — an older bridge process may still be occupying port 47821, or the token was rotated.'
              : '';
        const errMsg = `Bridge reached, but the pairing token did not match.${modeHint} Copy the latest token from the currently running bridge window (or close older Desktop Hands processes and restart) and try again.`;
        const next = buildStatusFromHealth(health, false, 'unauthorized', errMsg);
        this.emitStatus(next);
        return next;
      }

      this.bridgeUrl = validUrl;
      this.pairingToken = cleanToken;

      if (health.supportsHybrid && health.websocket) {
        const ws = this.ensureWsClient();
        void ws.connect(validUrl, cleanToken);
      } else {
        this.wsClient?.disconnect();
      }

      if (options?.persist) {
        writeSavedBridgeConfig(validUrl, cleanToken);
      } else if (options?.persist === false) {
        clearSavedBridgeConfig();
      }

      const next = buildStatusFromHealth(
        health,
        Boolean(this.wsClient?.isConnected()),
        'connected'
      );
      this.emitStatus(next);
      return next;
    } catch (err) {
      this.wsClient?.disconnect();
      const message =
        err instanceof Error
          ? err.message
          : 'Could not reach the local Desktop Hands bridge.';
      const next = makeDisconnectedStatus('web_bridge', 'unreachable', message);
      this.emitStatus(next);
      return next;
    }
  }

  public async disconnect(): Promise<void> {
    clearSavedBridgeConfig();
    this.wsClient?.disconnect();
    this.bridgeUrl = '';
    this.pairingToken = '';
    this.emitStatus(makeDisconnectedStatus('web_bridge', 'disconnected'));
  }

  public dispose(): void {
    this.wsUnsub?.();
    this.wsUnsub = null;
    this.wsClient?.disconnect();
    this.wsClient = null;
    this.statusListeners.clear();
    this.wsEventListeners.clear();
  }

  public async getStatus(): Promise<BridgeStatus> {
    if (!this.bridgeUrl || !this.pairingToken) {
      return this.status;
    }
    try {
      const health = await checkBridgeHealth(this.bridgeUrl, this.pairingToken);
      const next = buildStatusFromHealth(
        health,
        Boolean(this.wsClient?.isConnected()),
        health.authorized ? 'connected' : 'unauthorized',
        health.authorized ? undefined : 'Pairing token is no longer accepted by the bridge.'
      );
      this.emitStatus(next);
      return next;
    } catch (err) {
      const next = makeDisconnectedStatus(
        'web_bridge',
        'unreachable',
        err instanceof Error ? err.message : 'Unable to reach Desktop Hands bridge.'
      );
      this.emitStatus(next);
      return next;
    }
  }

  public async ensureRealtimeChannel(): Promise<boolean> {
    if (!this.bridgeUrl || !this.pairingToken || !this.status.capabilities.websocket) {
      return false;
    }
    const ws = this.ensureWsClient();
    return ws.ensureConnected(this.bridgeUrl, this.pairingToken);
  }

  public sendRealtime(payload: Record<string, unknown>): boolean {
    return Boolean(this.wsClient?.send(payload));
  }

  public async rotateToken(): Promise<RotateTokenResult> {
    if (!this.bridgeUrl || !this.pairingToken) {
      throw new Error('Desktop Hands bridge is not connected.');
    }
    const rotated = await rotateBridgeToken(this.bridgeUrl, this.pairingToken);
    this.pairingToken = rotated.token;
    const tokenMode: 'persistent' | 'ephemeral' = rotated.persistentToken
      ? 'persistent'
      : 'ephemeral';
    if (this.status.capabilities.hybrid && this.status.capabilities.websocket && this.wsClient) {
      void this.wsClient.connect(this.bridgeUrl, rotated.token);
    }
    this.emitStatus({
      ...this.status,
      persistentToken: rotated.persistentToken,
      tokenMode,
      checkedAt: Date.now(),
    });
    return {
      token: rotated.token,
      persistentToken: rotated.persistentToken,
      tokenMode,
    };
  }

  public async execute(command: DesktopCommand): Promise<ExecutionResult> {
    const start = Date.now();
    if (!this.bridgeUrl || !this.pairingToken) {
      return {
        ok: false,
        commandType: command.type,
        error: 'Connect the local Desktop Hands bridge with your pairing token first.',
        durationMs: Date.now() - start,
      };
    }

    try {
      if (command.type === 'capture_screen') {
        const frame = await captureBridgeScreen(
          this.bridgeUrl,
          this.pairingToken,
          command.options
        );
        if (frame.halted !== undefined && frame.halted !== this.status.halted) {
          this.emitStatus({
            ...this.status,
            halted: Boolean(frame.halted),
            haltReason: frame.haltReason,
            checkedAt: Date.now(),
          });
        }
        return {
          ok: true,
          commandType: command.type,
          frame,
          halted: frame.halted,
          durationMs: Date.now() - start,
        };
      }

      if (command.type === 'action') {
        const actionResult = await executeBridgeAction(
          this.bridgeUrl,
          this.pairingToken,
          command.action
        );
        if (actionResult.halted || actionResult.failsafe) {
          this.emitStatus({ ...this.status, halted: true, checkedAt: Date.now() });
        }
        return {
          ok: actionResult.ok,
          commandType: command.type,
          actionResult,
          summary: actionResult.summary,
          error: actionResult.error,
          halted: actionResult.halted,
          failsafe: actionResult.failsafe,
          durationMs: Date.now() - start,
        };
      }

      if (command.type === 'actions_batch') {
        const batchResult = await executeBridgeActionsBatch(
          this.bridgeUrl,
          this.pairingToken,
          command.actions
        );
        if (batchResult.halted || batchResult.failsafe) {
          this.emitStatus({ ...this.status, halted: true, checkedAt: Date.now() });
        }
        return {
          ok: batchResult.ok,
          commandType: command.type,
          batchResult,
          error: batchResult.error,
          halted: batchResult.halted,
          failsafe: batchResult.failsafe,
          unsupported: batchResult.unsupported,
          durationMs: Date.now() - start,
        };
      }

      const hybridEvent = await executeHybridStepHttp(
        this.bridgeUrl,
        this.pairingToken,
        command.step
      );
      if (hybridEvent.type === 'halted') {
        this.emitStatus({
          ...this.status,
          halted: true,
          haltReason: hybridEvent.reason,
          checkedAt: Date.now(),
        });
      }
      const stepOk =
        hybridEvent.type !== 'error' &&
        hybridEvent.type !== 'halted' &&
        (hybridEvent.type !== 'step_result' || hybridEvent.ok !== false);
      return {
        ok: stepOk,
        commandType: command.type,
        hybridEvent,
        summary: hybridEvent.summary,
        error: hybridEvent.error,
        halted: hybridEvent.type === 'halted',
        durationMs: Date.now() - start,
      };
    } catch (err) {
      return {
        ok: false,
        commandType: command.type,
        error: err instanceof Error ? err.message : 'Desktop command failed.',
        durationMs: Date.now() - start,
      };
    }
  }

  public async cancel(
    _taskId: string,
    reason = 'Cancelled by user.',
    runId?: string
  ): Promise<ProviderControlResult> {
    if (this.wsClient?.isConnected()) {
      this.wsClient.send({
        type: 'cancel_run',
        reason,
        ...(runId ? { runId } : {}),
      });
    }
    if (!this.bridgeUrl || !this.pairingToken) {
      return {
        ok: false,
        state: 'unavailable',
        error: 'Desktop Hands bridge is not connected.',
      };
    }
    const [queueRes, stopRes] = await Promise.allSettled([
      cancelBridgeQueue(this.bridgeUrl, this.pairingToken, reason, runId),
      stopBridge(this.bridgeUrl, this.pairingToken),
    ]);
    const stopOk =
      (stopRes.status === 'fulfilled' && stopRes.value?.ok !== false) ||
      (queueRes.status === 'fulfilled' && queueRes.value?.ok !== false);
    if (stopOk) {
      this.emitStatus({
        ...this.status,
        halted: true,
        haltReason: reason,
        checkedAt: Date.now(),
      });
      return { ok: true, state: 'cancelled' };
    }
    const statusCode =
      (stopRes.status === 'fulfilled' ? stopRes.value?.status : undefined) ??
      (queueRes.status === 'fulfilled' ? queueRes.value?.status : undefined);
    const errMsg =
      (stopRes.status === 'fulfilled' ? stopRes.value?.error : undefined) ??
      (queueRes.status === 'fulfilled' ? queueRes.value?.error : undefined) ??
      'Local Desktop Hands bridge did not confirm cancellation.';
    return {
      ok: false,
      status: statusCode,
      state: 'cancel_failed',
      error: errMsg,
    };
  }

  public async pause(_taskId: string, _reason?: string): Promise<ProviderControlResult> {
    if (!this.status.connected) {
      return {
        ok: false,
        state: 'unavailable',
        error: 'Desktop Hands bridge is not connected.',
      };
    }
    return { ok: true, state: 'pause_requested' };
  }

  public async resume(_taskId: string): Promise<ProviderControlResult> {
    if (!this.bridgeUrl || !this.pairingToken) {
      return {
        ok: false,
        state: 'unavailable',
        error: 'Desktop Hands bridge is not connected.',
      };
    }
    try {
      await resumeBridge(this.bridgeUrl, this.pairingToken);
      this.emitStatus({
        ...this.status,
        halted: false,
        haltReason: undefined,
        checkedAt: Date.now(),
      });
      return { ok: true, state: 'resumed' };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Unable to resume Desktop Hands bridge.',
      };
    }
  }
}

/**
 * Mode B execution provider placeholder for the future Tauri 2 native Windows host.
 * Strictly fail-closed: never reports connected unless a verified native host confirms readiness.
 * Never exposes unrestricted shell execution.
 */
export class NativeDesktopProvider implements DesktopExecutionProvider {
  public readonly kind: ExecutionEnvironmentKind = 'native_desktop';
  public readonly displayName = 'Native Windows Host (Tauri 2)';

  private adapter?: NativeDesktopHostAdapter;
  private status: BridgeStatus = makeDisconnectedStatus('native_desktop');
  private statusListeners = new Set<(status: BridgeStatus) => void>();

  constructor(adapter?: NativeDesktopHostAdapter) {
    this.adapter = adapter;
  }

  private emitStatus(next: BridgeStatus): void {
    this.status = next;
    for (const listener of this.statusListeners) {
      listener(next);
    }
  }

  public isHostAvailable(): boolean {
    return Boolean(this.adapter?.isAvailable());
  }

  public onStateChange(listener: (status: BridgeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public async connect(options?: ProviderConnectOptions): Promise<BridgeStatus> {
    if (!this.adapter || !this.adapter.isAvailable()) {
      const next = makeDisconnectedStatus(
        'native_desktop',
        'unreachable',
        'Native Windows execution host is not installed in this environment.'
      );
      this.emitStatus(next);
      return next;
    }

    this.emitStatus({
      ...this.status,
      state: 'connecting',
      lastError: undefined,
      checkedAt: Date.now(),
    });

    try {
      // Stage 10.3: Check persistent DPAPI bridge pairing first so native Windows app
      // reconnects automatically without asking for or exposing the pairing token in JS.
      const preferredUrl = options?.url?.trim() || 'http://127.0.0.1:18421';
      if (this.adapter.bridgePair && options?.token?.trim()) {
        const pairRes = await this.adapter.bridgePair(preferredUrl, options.token.trim());
        if (!pairRes.success) {
          const next = makeDisconnectedStatus(
            'native_desktop',
            'unauthorized',
            pairRes.error || 'Native bridge pairing rejected.'
          );
          this.emitStatus(next);
          return next;
        }
      }

      if (this.adapter.bridgeStatus) {
        const bridge = await this.adapter.bridgeStatus(preferredUrl);
        if (bridge.hasToken && bridge.connected) {
          const next: BridgeStatus = {
            connected: true,
            authorized: true,
            state: 'connected',
            providerKind: 'native_desktop',
            environment: 'native_desktop',
            tokenMode: 'persistent',
            persistentToken: true,
            platform: bridge.platform || bridge.os || 'windows',
            version: bridge.bridgeVersion || undefined,
            halted: false,
            wsConnected: false,
            capabilities: {
              ...emptyCapabilities(),
              batch: true,
              hybrid: true,
              tokenRotation: true,
              screenCapture: true,
            },
            checkedAt: Date.now(),
          };
          this.emitStatus(next);
          return next;
        }
      }

      const health = await this.adapter.health();
      if (!health.ready || !health.authorized) {
        const next = makeDisconnectedStatus(
          'native_desktop',
          health.ready && !health.authorized ? 'unauthorized' : 'unreachable',
          health.error || 'Native execution host did not confirm readiness.'
        );
        this.emitStatus(next);
        return next;
      }

      const next: BridgeStatus = {
        connected: true,
        authorized: true,
        state: 'connected',
        providerKind: 'native_desktop',
        environment: 'native_desktop',
        platform: health.platform,
        version: health.version,
        screenWidth: health.screenWidth,
        screenHeight: health.screenHeight,
        halted: Boolean(health.halted),
        haltReason: health.haltReason,
        wsConnected: false,
        capabilities: {
          ...emptyCapabilities(),
          ...(health.capabilities ?? {}),
        },
        checkedAt: Date.now(),
      };
      this.emitStatus(next);
      return next;
    } catch (err) {
      const next = makeDisconnectedStatus(
        'native_desktop',
        'error',
        err instanceof Error ? err.message : 'Native execution host failed health verification.'
      );
      this.emitStatus(next);
      return next;
    }
  }

  public async disconnect(): Promise<void> {
    if (this.adapter?.resetSession) {
      await this.adapter.resetSession().catch(() => {});
    }
    this.emitStatus(makeDisconnectedStatus('native_desktop', 'disconnected'));
  }

  public async getStatus(): Promise<BridgeStatus> {
    if (!this.adapter || !this.adapter.isAvailable()) {
      const next = makeDisconnectedStatus(
        'native_desktop',
        'unreachable',
        'Native Windows execution host is not installed in this environment.'
      );
      this.emitStatus(next);
      return next;
    }
    if (!this.status.connected) {
      return this.status;
    }
    return this.connect();
  }

  public async execute(command: DesktopCommand): Promise<ExecutionResult> {
    const start = Date.now();
    if (!this.adapter || !this.adapter.isAvailable() || !this.status.connected) {
      return {
        ok: false,
        commandType: command.type,
        error: 'Native Windows execution host is not connected.',
        durationMs: Date.now() - start,
      };
    }
    return this.adapter.execute(command);
  }

  public async cancel(
    taskId: string,
    reason?: string,
    runId?: string
  ): Promise<ProviderControlResult> {
    if (!this.adapter || !this.adapter.isAvailable() || !this.status.connected) {
      return {
        ok: false,
        state: 'unavailable',
        error: 'Native Windows execution host is not connected.',
      };
    }
    const res = await this.adapter.cancel(taskId, reason, runId);
    if (res.ok) {
      this.emitStatus({
        ...this.status,
        halted: true,
        haltReason: reason,
        checkedAt: Date.now(),
      });
    }
    return res;
  }

  public async pause(taskId: string, reason?: string): Promise<ProviderControlResult> {
    if (!this.adapter || !this.adapter.isAvailable() || !this.status.connected) {
      return {
        ok: false,
        state: 'unavailable',
        error: 'Native Windows execution host is not connected.',
      };
    }
    return this.adapter.pause(taskId, reason);
  }

  public async resume(taskId: string): Promise<ProviderControlResult> {
    if (!this.adapter || !this.adapter.isAvailable() || !this.status.connected) {
      return {
        ok: false,
        state: 'unavailable',
        error: 'Native Windows execution host is not connected.',
      };
    }
    const res = await this.adapter.resume(taskId);
    if (res.ok) {
      this.emitStatus({
        ...this.status,
        halted: false,
        haltReason: undefined,
        checkedAt: Date.now(),
      });
    }
    return res;
  }

  public async getWindowInfo(): Promise<import('./nativeIpcProtocol').NativeWindowInfo | null> {
    if (!this.adapter?.getWindowInfo || !this.status.connected) return null;
    return this.adapter.getWindowInfo();
  }

  public async pollPerceptionEvents(
    limit = 40
  ): Promise<import('./nativeIpcProtocol').NativePerceptionPayload[]> {
    if (!this.adapter?.pollPerceptionEvents || !this.status.connected) return [];
    return this.adapter.pollPerceptionEvents(limit);
  }

  public async getWorkerStatus(): Promise<import('./nativeIpcProtocol').NativeWorkerStatus | null> {
    if (!this.adapter?.getWorkerStatus) return null;
    return this.adapter.getWorkerStatus();
  }

  public async getOfflineCapabilities(): Promise<import('./nativeIpcProtocol').OfflineCapabilitiesMatrix | null> {
    if (!this.adapter?.getOfflineCapabilities) return null;
    return this.adapter.getOfflineCapabilities();
  }
}

export interface ProviderManagerOptions {
  webProvider?: DesktopExecutionProvider;
  nativeProvider?: DesktopExecutionProvider;
  nativeAdapter?: NativeDesktopHostAdapter;
  preferredKind?: ExecutionEnvironmentKind;
  allowWebBridgeFallback?: boolean;
}

/**
 * Selects, manages, and coordinates desktop execution providers across Web and Native modes.
 * Never silently falls back to an unauthenticated or insecure connection.
 */
export class DesktopExecutionProviderManager {
  public readonly webProvider: DesktopExecutionProvider;
  public readonly nativeProvider: DesktopExecutionProvider;
  private activeProvider: DesktopExecutionProvider;
  private statusListeners = new Set<(status: BridgeStatus) => void>();
  private unsubActive: (() => void) | null = null;
  private allowWebBridgeFallback: boolean;
  private lastConnectOptions?: ProviderConnectOptions;
  private switchingProvider = false;
  private inFlightExecutions = new Set<string>();

  constructor(options?: ProviderManagerOptions) {
    const resolvedAdapter = options?.nativeAdapter ?? createTauriNativeAdapter();
    this.webProvider = options?.webProvider ?? new WebBridgeProvider();
    this.nativeProvider =
      options?.nativeProvider ?? new NativeDesktopProvider(resolvedAdapter);
    this.allowWebBridgeFallback = Boolean(options?.allowWebBridgeFallback);

    const detected =
      options?.preferredKind ?? detectDesktopExecutionEnvironment(resolvedAdapter);
    this.activeProvider =
      detected === 'native_desktop' ? this.nativeProvider : this.webProvider;
    this.bindActiveListener();
  }

  private bindActiveListener(): void {
    this.unsubActive?.();
    this.unsubActive =
      this.activeProvider.onStateChange?.((status) => {
        for (const listener of this.statusListeners) {
          listener(status);
        }
      }) ?? null;
  }

  public getActiveProvider(): DesktopExecutionProvider {
    return this.activeProvider;
  }

  public getActiveKind(): ExecutionEnvironmentKind {
    return this.activeProvider.kind;
  }

  public onStatusChange(listener: (status: BridgeStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  public async selectProvider(kind: ExecutionEnvironmentKind): Promise<DesktopExecutionProvider> {
    if (this.activeProvider.kind === kind) return this.activeProvider;
    if (this.switchingProvider) {
      throw new Error('Provider switch already in progress.');
    }
    if (this.inFlightExecutions.size > 0) {
      throw new Error('Cannot switch execution provider while a command is in flight.');
    }
    this.switchingProvider = true;
    try {
      await this.activeProvider.disconnect();
      this.activeProvider = kind === 'native_desktop' ? this.nativeProvider : this.webProvider;
      this.bindActiveListener();
      const status = await this.activeProvider.getStatus();
      for (const listener of this.statusListeners) {
        listener(status);
      }
      return this.activeProvider;
    } finally {
      this.switchingProvider = false;
    }
  }

  public async connect(options?: ProviderConnectOptions): Promise<BridgeStatus> {
    this.lastConnectOptions = options;
    let status = await this.activeProvider.connect(options);

    // Controlled fallback: only from native_desktop -> web_bridge when explicitly enabled
    // AND caller provided a valid loopback URL + pairing token (never insecure/anonymous).
    if (
      !status.connected &&
      this.activeProvider.kind === 'native_desktop' &&
      this.allowWebBridgeFallback &&
      this.inFlightExecutions.size === 0 &&
      options?.url &&
      options?.token &&
      validateBridgeUrl(options.url) &&
      normalizePairingToken(options.token)
    ) {
      await this.selectProvider('web_bridge');
      status = await this.activeProvider.connect(options);
    }

    for (const listener of this.statusListeners) {
      listener(status);
    }
    return status;
  }

  public async reconnect(): Promise<BridgeStatus> {
    return this.connect(this.lastConnectOptions);
  }

  public async disconnect(): Promise<void> {
    this.lastConnectOptions = undefined;
    await this.activeProvider.disconnect();
  }

  public async getStatus(): Promise<BridgeStatus> {
    return this.activeProvider.getStatus();
  }

  public async execute(command: DesktopCommand): Promise<ExecutionResult> {
    if (this.switchingProvider) {
      return {
        ok: false,
        commandType: command.type,
        error: 'Execution provider is currently switching; command blocked to prevent duplicates.',
        durationMs: 0,
      };
    }
    const execKey = command.taskId ? `task:${command.taskId}` : `cmd:${Date.now()}-${Math.random()}`;
    if (command.taskId && this.inFlightExecutions.has(execKey)) {
      return {
        ok: false,
        commandType: command.type,
        error: `Task '${command.taskId}' is already executing on ${this.activeProvider.kind}.`,
        durationMs: 0,
      };
    }
    this.inFlightExecutions.add(execKey);
    try {
      return await this.activeProvider.execute(command);
    } finally {
      this.inFlightExecutions.delete(execKey);
    }
  }

  public async cancel(
    taskId: string,
    reason?: string,
    runId?: string
  ): Promise<ProviderControlResult> {
    return this.activeProvider.cancel(taskId, reason, runId);
  }

  public async pause(taskId: string, reason?: string): Promise<ProviderControlResult> {
    return this.activeProvider.pause(taskId, reason);
  }

  public async resume(taskId: string): Promise<ProviderControlResult> {
    return this.activeProvider.resume(taskId);
  }

  public async rotateToken(): Promise<RotateTokenResult> {
    if (!this.activeProvider.rotateToken) {
      throw new Error(`${this.activeProvider.displayName} does not support pairing token rotation.`);
    }
    return this.activeProvider.rotateToken();
  }

  public async ensureRealtimeChannel(): Promise<boolean> {
    return Boolean(await this.activeProvider.ensureRealtimeChannel?.());
  }

  public sendRealtime(payload: Record<string, unknown>): boolean {
    return Boolean(this.activeProvider.sendRealtime?.(payload));
  }

  public onRealtimeEvent(listener: (ev: BridgeWsEvent) => void): () => void {
    return this.activeProvider.onRealtimeEvent?.(listener) ?? (() => {});
  }

  public dispose(): void {
    this.unsubActive?.();
    this.unsubActive = null;
    this.statusListeners.clear();
    if (this.webProvider instanceof WebBridgeProvider) {
      this.webProvider.dispose();
    }
  }
}
