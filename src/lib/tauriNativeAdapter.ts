import {
  NATIVE_DESKTOP_EXTENDED_COMMANDS,
  NATIVE_DESKTOP_IPC_COMMANDS,
  type DesktopCommand,
  type ExecutionResult,
  type NativeControlPlaneBrokerRequest,
  type NativeControlPlaneBrokerResponse,
  type NativeDesktopHostAdapter,
  type NativeVaultStatus,
  type ProviderCapabilities,
  type ProviderControlResult,
} from './desktopExecutionProvider';
import {
  IPC_PROTOCOL_VERSION,
  hexToBytes,
  signIpcCallV2,
  type IpcCallAuth,
} from './nativeIpcProtocol';

interface TauriInternalsLike {
  invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
}

interface ActiveNativeSession {
  sessionId: string;
  keyBytes: Uint8Array;
  expiresAtMs: number;
}

function getTauriInvoke(): TauriInternalsLike['invoke'] | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: TauriInternalsLike };
  if (w.__TAURI_INTERNALS__ && typeof w.__TAURI_INTERNALS__.invoke === 'function') {
    return w.__TAURI_INTERNALS__.invoke.bind(w.__TAURI_INTERNALS__);
  }
  return null;
}

function asObject(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function makeRequestId(): string {
  const bytes = new Uint8Array(12);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
    return `ipc_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
  }
  return `ipc_${Date.now()}_${Math.random().toString(16).slice(2, 12)}`;
}

/**
 * Stage 6.1 Tauri 2 IPC adapter implementing `NativeDesktopHostAdapter`.
 * - Zero extra npm runtime dependency for the standalone web bundle.
 * - Automatically establishes an in-memory ephemeral HMAC-SHA256 session whenever the
 *   native host reports `sessionRequired: true`, signing every execute/cancel/pause/resume call.
 * - Never persists session keys to localStorage/sessionStorage and never logs secrets.
 * - Fails closed on malformed responses or failed session establishment.
 */
export function createTauriNativeAdapter(): NativeDesktopHostAdapter {
  let activeSession: ActiveNativeSession | null = null;
  let sessionRequiredByHost = false;

  const clearSession = (): void => {
    if (activeSession) {
      // Best-effort overwrite only; JS/V8 cannot guarantee erasure of immutable string copies or GC heap pages.
      activeSession.keyBytes.fill(0);
      activeSession = null;
    }
  };

  const establishSession = async (
    invoke: NonNullable<TauriInternalsLike['invoke']>
  ): Promise<boolean> => {
    clearSession();
    try {
      const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.sessionInit);
      const data = asObject(raw);
      if (
        !data ||
        data.ok !== true ||
        typeof data.sessionId !== 'string' ||
        !data.sessionId.trim() ||
        typeof data.sessionKeyHex !== 'string' ||
        typeof data.expiresAtMs !== 'number'
      ) {
        return false;
      }
      const keyBytes = hexToBytes(data.sessionKeyHex);
      if (!keyBytes || keyBytes.length !== 32) return false;
      activeSession = {
        sessionId: data.sessionId,
        keyBytes,
        expiresAtMs: data.expiresAtMs,
      };
      return true;
    } catch {
      return false;
    }
  };

  const buildCallAuth = async (
    command:
      | 'execute'
      | 'cancel'
      | 'pause'
      | 'resume'
      | 'vault_status'
      | 'vault_delete'
      | 'bridge_status'
      | 'bridge_pair'
      | 'bridge_unpair'
      | 'bridge_rotate'
      | 'bridge_execute'
      | 'control_plane_request'
      | 'system_diagnostics'
      | 'worker_start'
      | 'worker_stop',
    payloadCanonical: string,
    forceSession = false
  ): Promise<{ ok: true; auth?: IpcCallAuth } | { ok: false; error: string }> => {
    if (!forceSession && !sessionRequiredByHost && !activeSession) {
      return { ok: true };
    }
    if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
      clearSession();
      return {
        ok: false,
        error: 'Native IPC session is missing or expired. Reconnect before executing.',
      };
    }
    const requestId = makeRequestId();
    const timestampMs = Date.now();
    try {
      const authMac = await signIpcCallV2(activeSession.keyBytes, {
        version: IPC_PROTOCOL_VERSION,
        sessionId: activeSession.sessionId,
        requestId,
        command,
        timestampMs,
        payloadCanonical,
      });
      return {
        ok: true,
        auth: {
          version: IPC_PROTOCOL_VERSION,
          sessionId: activeSession.sessionId,
          requestId,
          timestampMs,
          authMac,
        },
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : 'Failed to sign native IPC request.',
      };
    }
  };

  return {
    isAvailable(): boolean {
      return getTauriInvoke() !== null;
    },

    async resetSession() {
      clearSession();
      sessionRequiredByHost = false;
      const invoke = getTauriInvoke();
      if (!invoke) return;
      try {
        await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.sessionReset);
      } catch {
        // Already cleared in memory
      }
    },

    async health() {
      const invoke = getTauriInvoke();
      if (!invoke) {
        clearSession();
        return {
          ready: false,
          authorized: false,
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_IPC_COMMANDS.health);
        const data = asObject(raw);
        if (!data) {
          clearSession();
          return {
            ready: false,
            authorized: false,
            error: 'Native host returned an invalid health response.',
          };
        }
        const rawCaps = asObject(data.capabilities);
        const capabilities: Partial<ProviderCapabilities> | undefined = rawCaps
          ? {
              batch: Boolean(rawCaps.batch),
              hybrid: Boolean(rawCaps.hybrid),
              websocket: Boolean(rawCaps.websocket),
              recording: Boolean(rawCaps.recording),
              globalEsc: Boolean(rawCaps.globalEsc),
              tokenRotation: Boolean(rawCaps.tokenRotation),
              screenCapture: Boolean(rawCaps.screenCapture),
            }
          : undefined;

        sessionRequiredByHost = data.sessionRequired === true;
        // Synchronize frontend and Rust session state: if Rust reports no active session, drop any stale local key.
        if (sessionRequiredByHost && data.sessionEstablished === false && activeSession !== null) {
          clearSession();
        }
        let ready = data.ready === true;
        let authorized = data.authorized === true;
        let errorMsg = typeof data.error === 'string' ? data.error : undefined;

        if (sessionRequiredByHost && ready && authorized) {
          const valid =
            Boolean(activeSession && Date.now() < activeSession.expiresAtMs) ||
            (await establishSession(invoke));
          if (!valid) {
            authorized = false;
            errorMsg = 'Failed to establish authenticated native IPC session.';
          }
        }

        return {
          ready,
          authorized,
          sessionRequired: sessionRequiredByHost,
          sessionEstablished: Boolean(activeSession),
          replayWindowMs:
            typeof data.replayWindowMs === 'number' ? data.replayWindowMs : undefined,
          pipeSecurityVerified:
            typeof data.pipeSecurityVerified === 'boolean'
              ? data.pipeSecurityVerified
              : undefined,
          platform: typeof data.platform === 'string' ? data.platform : undefined,
          version: typeof data.version === 'string' ? data.version : undefined,
          screenWidth: typeof data.screenWidth === 'number' ? data.screenWidth : undefined,
          screenHeight: typeof data.screenHeight === 'number' ? data.screenHeight : undefined,
          halted: Boolean(data.halted),
          haltReason: typeof data.haltReason === 'string' ? data.haltReason : undefined,
          capabilities,
          error: errorMsg,
        };
      } catch (err) {
        clearSession();
        return {
          ready: false,
          authorized: false,
          error:
            err instanceof Error
              ? err.message
              : 'Failed to reach Tauri native desktop host.',
        };
      }
    },

    async execute(command: DesktopCommand): Promise<ExecutionResult> {
      const start = Date.now();
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          commandType: command.type,
          error: 'Tauri native IPC runtime is not available.',
          durationMs: Date.now() - start,
        };
      }
      const runId = command.type === 'hybrid_step' ? command.runId : undefined;
      const digest = `${command.type}|${command.taskId ?? ''}|${runId ?? ''}`;
      const authRes = await buildCallAuth('execute', digest);
      if (!authRes.ok) {
        return {
          ok: false,
          commandType: command.type,
          error: authRes.error,
          durationMs: Date.now() - start,
        };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_IPC_COMMANDS.execute, {
          request: {
            type: command.type,
            taskId: command.taskId,
            runId,
            payload: command,
            ...(authRes.auth ? { auth: authRes.auth } : {}),
          },
        });
        const data = asObject(raw);
        if (!data) {
          return {
            ok: false,
            commandType: command.type,
            error: 'Native host returned an invalid execute response.',
            durationMs: Date.now() - start,
          };
        }
        return {
          ok: data.ok === true,
          commandType: command.type,
          summary: typeof data.summary === 'string' ? data.summary : undefined,
          error: typeof data.error === 'string' ? data.error : undefined,
          halted: Boolean(data.halted),
          durationMs:
            typeof data.durationMs === 'number' ? data.durationMs : Date.now() - start,
        };
      } catch (err) {
        return {
          ok: false,
          commandType: command.type,
          error: err instanceof Error ? err.message : 'Native execute IPC call failed.',
          durationMs: Date.now() - start,
        };
      }
    },

    async cancel(
      taskId: string,
      reason?: string,
      runId?: string
    ): Promise<ProviderControlResult> {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          state: 'unavailable',
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      const digest = `${taskId}|${runId ?? ''}`;
      const authRes = await buildCallAuth('cancel', digest);
      if (!authRes.ok) {
        return { ok: false, state: 'cancel_failed', error: authRes.error };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_IPC_COMMANDS.cancel, {
          request: {
            taskId,
            reason,
            runId,
            ...(authRes.auth ? { auth: authRes.auth } : {}),
          },
        });
        const data = asObject(raw);
        if (!data) {
          return {
            ok: false,
            state: 'cancel_failed',
            error: 'Native host returned an invalid cancel response.',
          };
        }
        return {
          ok: data.ok === true,
          state:
            data.state === 'cancelled' ||
            data.state === 'cancel_failed' ||
            data.state === 'unavailable'
              ? data.state
              : data.ok === true
                ? 'cancelled'
                : 'cancel_failed',
          error: typeof data.error === 'string' ? data.error : undefined,
        };
      } catch (err) {
        return {
          ok: false,
          state: 'cancel_failed',
          error: err instanceof Error ? err.message : 'Native cancel IPC call failed.',
        };
      }
    },

    async pause(taskId: string, reason?: string): Promise<ProviderControlResult> {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          state: 'unavailable',
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      const authRes = await buildCallAuth('pause', `${taskId}|`);
      if (!authRes.ok) {
        return { ok: false, state: 'unavailable', error: authRes.error };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_IPC_COMMANDS.pause, {
          request: {
            taskId,
            reason,
            ...(authRes.auth ? { auth: authRes.auth } : {}),
          },
        });
        const data = asObject(raw);
        return {
          ok: data?.ok === true,
          state: data?.ok === true ? 'paused' : 'unavailable',
          error: typeof data?.error === 'string' ? data.error : undefined,
        };
      } catch (err) {
        return {
          ok: false,
          state: 'unavailable',
          error: err instanceof Error ? err.message : 'Native pause IPC call failed.',
        };
      }
    },

    async resume(taskId: string): Promise<ProviderControlResult> {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          state: 'unavailable',
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      const authRes = await buildCallAuth('resume', `${taskId}|`);
      if (!authRes.ok) {
        return { ok: false, state: 'unavailable', error: authRes.error };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_IPC_COMMANDS.resume, {
          request: {
            taskId,
            ...(authRes.auth ? { auth: authRes.auth } : {}),
          },
        });
        const data = asObject(raw);
        return {
          ok: data?.ok === true,
          state: data?.ok === true ? 'resumed' : 'unavailable',
          error: typeof data?.error === 'string' ? data.error : undefined,
        };
      } catch (err) {
        return {
          ok: false,
          state: 'unavailable',
          error: err instanceof Error ? err.message : 'Native resume IPC call failed.',
        };
      }
    },

    async getWindowInfo() {
      const invoke = getTauriInvoke();
      if (!invoke) return null;
      try {
        const data = asObject(await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.windowInfo));
        if (!data || typeof data.title !== 'string') return null;
        return {
          title: data.title,
          processId: Number(data.processId) || 0,
          hwnd: Number(data.hwnd) || 0,
          sensitiveWindow: Boolean(data.sensitiveWindow),
          platform: typeof data.platform === 'string' ? data.platform : 'unknown',
          backend: typeof data.backend === 'string' ? data.backend : 'unknown',
        };
      } catch {
        return null;
      }
    },

    async pollPerceptionEvents(limit = 40) {
      const invoke = getTauriInvoke();
      if (!invoke) return [];
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.perceptionEvents, { limit });
        if (!Array.isArray(raw)) return [];
        return raw.filter((item): item is import('./nativeIpcProtocol').NativePerceptionPayload => {
          const obj = asObject(item);
          return Boolean(obj && typeof obj.type === 'string' && typeof obj.source === 'string');
        });
      } catch {
        return [];
      }
    },

    async getWorkerStatus() {
      const invoke = getTauriInvoke();
      if (!invoke) return null;
      try {
        const data = asObject(await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.workerStatus));
        if (!data || typeof data.state !== 'string' || typeof data.pipeName !== 'string') {
          return null;
        }
        return {
          state: data.state,
          pid: typeof data.pid === 'number' ? data.pid : null,
          pipeName: data.pipeName,
          restarts: Number(data.restarts) || 0,
          maxRestarts: Number(data.maxRestarts) || 3,
          restartAllowed: typeof data.restartAllowed === 'boolean' ? data.restartAllowed : undefined,
          nextBackoffMs: typeof data.nextBackoffMs === 'number' ? data.nextBackoffMs : undefined,
          lastHeartbeatMs: Number(data.lastHeartbeatMs) || 0,
          heartbeatAgeMs: typeof data.heartbeatAgeMs === 'number' ? data.heartbeatAgeMs : undefined,
          heartbeatStale: typeof data.heartbeatStale === 'boolean' ? data.heartbeatStale : undefined,
          sleepResumeDetected: Boolean(data.sleepResumeDetected),
          lastError: typeof data.lastError === 'string' ? data.lastError : null,
          pythonUiaFallbackReady: Boolean(data.pythonUiaFallbackReady),
          offlineCapable: Boolean(data.offlineCapable),
        };
      } catch {
        return null;
      }
    },

    async getOfflineCapabilities() {
      const invoke = getTauriInvoke();
      if (!invoke) return null;
      try {
        const data = asObject(await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.offlineCapabilities));
        if (!data || !Array.isArray(data.offlineSupported) || !Array.isArray(data.cloudRequired)) {
          return null;
        }
        return {
          offlineSupported: data.offlineSupported.filter((x): x is string => typeof x === 'string'),
          cloudRequired: data.cloudRequired.filter((x): x is string => typeof x === 'string'),
          pythonUiaFallbackRetained: Boolean(data.pythonUiaFallbackRetained),
        };
      } catch {
        return null;
      }
    },

    async getVaultStatus(deviceId: string): Promise<NativeVaultStatus> {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          available: false,
          backend: 'unavailable',
          hasCredential: false,
          deviceId,
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return {
            available: false,
            backend: 'unavailable',
            hasCredential: false,
            deviceId,
            error: 'Failed to establish authenticated native IPC session.',
          };
        }
        sessionRequiredByHost = true;
      }
      const authRes = await buildCallAuth('vault_status', `vault_status|${deviceId.trim()}`, true);
      if (!authRes.ok || !authRes.auth) {
        return {
          available: false,
          backend: 'unavailable',
          hasCredential: false,
          deviceId,
          error: authRes.ok ? 'Missing IPC session auth.' : authRes.error,
        };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.vaultStatus, {
          request: { deviceId, auth: authRes.auth },
        });
        const data = asObject(raw);
        if (!data) {
          return {
            available: false,
            backend: 'unavailable',
            hasCredential: false,
            deviceId,
            error: 'Invalid vault status response from native host.',
          };
        }
        return {
          available: data.available === true,
          backend: typeof data.backend === 'string' ? data.backend : 'unavailable',
          hasCredential: data.hasCredential === true,
          deviceId: typeof data.deviceId === 'string' ? data.deviceId : deviceId,
          error: typeof data.error === 'string' ? data.error : null,
        };
      } catch (err) {
        return {
          available: false,
          backend: 'unavailable',
          hasCredential: false,
          deviceId,
          error: err instanceof Error ? err.message : 'Native vault status check failed.',
        };
      }
    },

    async deleteVaultCredential(deviceId: string): Promise<ProviderControlResult> {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          state: 'unavailable',
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return {
            ok: false,
            state: 'unavailable',
            error: 'Failed to establish authenticated native IPC session.',
          };
        }
        sessionRequiredByHost = true;
      }
      const authRes = await buildCallAuth('vault_delete', `vault_delete|${deviceId.trim()}`, true);
      if (!authRes.ok || !authRes.auth) {
        return {
          ok: false,
          state: 'unavailable',
          error: authRes.ok ? 'Missing IPC session auth.' : authRes.error,
        };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.vaultDelete, {
          request: { deviceId, auth: authRes.auth },
        });
        const data = asObject(raw);
        return {
          ok: data?.ok === true,
          state: data?.ok === true ? 'cancelled' : 'unavailable',
          error: typeof data?.error === 'string' ? data.error : undefined,
        };
      } catch (err) {
        return {
          ok: false,
          state: 'unavailable',
          error: err instanceof Error ? err.message : 'Native vault delete failed.',
        };
      }
    },

    async controlPlaneRequest(
      req: NativeControlPlaneBrokerRequest
    ): Promise<NativeControlPlaneBrokerResponse> {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          ok: false,
          status: 503,
          storedInVault: false,
          vaultDeleted: false,
          errorCode: 'NATIVE_VAULT_UNAVAILABLE',
          error: 'Tauri native IPC runtime is not available.',
          data: null,
        };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return {
            ok: false,
            status: 401,
            storedInVault: false,
            vaultDeleted: false,
            errorCode: 'IPC_UNAUTHORIZED',
            error: 'Failed to establish authenticated native IPC session.',
            data: null,
          };
        }
        sessionRequiredByHost = true;
      }
      const digest = `${req.operation.trim()}|${req.deviceId.trim()}|${(req.taskId ?? '').trim()}`;
      const authRes = await buildCallAuth('control_plane_request', digest, true);
      if (!authRes.ok || !authRes.auth) {
        return {
          ok: false,
          status: 401,
          storedInVault: false,
          vaultDeleted: false,
          errorCode: 'IPC_UNAUTHORIZED',
          error: authRes.ok ? 'Missing IPC session auth.' : authRes.error,
          data: null,
        };
      }
      try {
        // Never pass a JS-supplied deviceCredential to the native broker.
        const safeBody = req.body ? { ...req.body } : undefined;
        if (safeBody) {
          delete safeBody.deviceCredential;
          delete safeBody.device_credential;
        }
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.controlPlaneRequest, {
          request: {
            operation: req.operation,
            apiBaseUrl: req.apiBaseUrl,
            firebaseIdToken: req.firebaseIdToken,
            deviceId: req.deviceId,
            taskId: req.taskId,
            stateFilter: req.stateFilter,
            limit: req.limit,
            body: safeBody,
            auth: authRes.auth,
          },
        });
        const data = asObject(raw);
        if (!data) {
          return {
            ok: false,
            status: 500,
            storedInVault: false,
            vaultDeleted: false,
            errorCode: 'INTERNAL_ERROR',
            error: 'Invalid response from native control-plane broker.',
            data: null,
          };
        }
        // Defense-in-depth: strip any deviceCredential field before returning to caller.
        const payload = asObject(data.data);
        if (payload) {
          delete payload.deviceCredential;
          delete payload.device_credential;
        }
        return {
          ok: data.ok === true,
          status: typeof data.status === 'number' ? data.status : 500,
          storedInVault: data.storedInVault === true,
          vaultDeleted: data.vaultDeleted === true,
          errorCode: typeof data.errorCode === 'string' ? data.errorCode : null,
          error: typeof data.error === 'string' ? data.error : null,
          data: payload,
        };
      } catch (err) {
        return {
          ok: false,
          status: 503,
          storedInVault: false,
          vaultDeleted: false,
          errorCode: 'BROKER_ERROR',
          error: err instanceof Error ? err.message : 'Native control-plane request failed.',
          data: null,
        };
      }
    },

    async getSystemDiagnostics(deviceId = '') {
      const invoke = getTauriInvoke();
      if (!invoke) return null;
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) return null;
        sessionRequiredByHost = true;
      }
      const cleanId = deviceId.trim();
      const authRes = await buildCallAuth('system_diagnostics', `system_diagnostics|${cleanId}`, true);
      if (!authRes.ok || !authRes.auth) return null;
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.systemDiagnostics, {
          request: {
            deviceId: cleanId || undefined,
            auth: authRes.auth,
          },
        });
        const data = asObject(raw);
        if (!data || !Array.isArray(data.checks)) return null;
        return raw as import('./nativeIpcProtocol').NativeSystemDiagnostics;
      } catch {
        return null;
      }
    },

    async startWorker(opts) {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return { ok: false, error: 'Tauri native IPC runtime is not available.' };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return { ok: false, error: 'Failed to establish authenticated native IPC session.' };
        }
        sessionRequiredByHost = true;
      }
      const manualRepair = Boolean(opts?.manualRepair);
      const authRes = await buildCallAuth(
        'worker_start',
        `worker_start|${manualRepair ? 'repair' : 'start'}`,
        true
      );
      if (!authRes.ok || !authRes.auth) {
        return { ok: false, error: authRes.ok ? 'Missing IPC session auth.' : authRes.error };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.workerStart, {
          request: { manualRepair, auth: authRes.auth },
        });
        const data = asObject(raw);
        if (!data || typeof data.state !== 'string') {
          return { ok: false, error: 'Invalid worker start response from native host.' };
        }
        return {
          ok: true,
          worker: raw as import('./nativeIpcProtocol').NativeWorkerStatus,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async stopWorker() {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return { ok: false, error: 'Tauri native IPC runtime is not available.' };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return { ok: false, error: 'Failed to establish authenticated native IPC session.' };
        }
        sessionRequiredByHost = true;
      }
      const authRes = await buildCallAuth('worker_stop', 'worker_stop|', true);
      if (!authRes.ok || !authRes.auth) {
        return { ok: false, error: authRes.ok ? 'Missing IPC session auth.' : authRes.error };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.workerStop, {
          request: { auth: authRes.auth },
        });
        const data = asObject(raw);
        if (!data || typeof data.state !== 'string') {
          return { ok: false, error: 'Invalid worker stop response from native host.' };
        }
        return {
          ok: true,
          worker: raw as import('./nativeIpcProtocol').NativeWorkerStatus,
        };
      } catch (err) {
        return {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async bridgeStatus(bridgeUrl = '') {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return {
          vaultAvailable: false,
          hasToken: false,
          connected: false,
          error: 'Tauri native IPC runtime is not available.',
        };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return {
            vaultAvailable: false,
            hasToken: false,
            connected: false,
            error: 'Failed to establish authenticated native IPC session.',
          };
        }
        sessionRequiredByHost = true;
      }
      const cleanUrl = bridgeUrl.trim();
      const authRes = await buildCallAuth('bridge_status', `bridge_status|${cleanUrl}`, true);
      if (!authRes.ok || !authRes.auth) {
        return {
          vaultAvailable: false,
          hasToken: false,
          connected: false,
          error: authRes.ok ? 'Missing IPC session auth.' : authRes.error,
        };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.bridgeStatus, {
          request: { bridgeUrl: cleanUrl || undefined, auth: authRes.auth },
        });
        const data = asObject(raw);
        if (!data) {
          return { vaultAvailable: false, hasToken: false, connected: false, error: 'Invalid bridge status response.' };
        }
        return {
          vaultAvailable: data.vaultAvailable === true,
          hasToken: data.hasToken === true,
          connected: data.connected === true,
          bridgeUrl: typeof data.bridgeUrl === 'string' ? data.bridgeUrl : null,
          bridgeVersion: typeof data.bridgeVersion === 'string' ? data.bridgeVersion : null,
          os: typeof data.os === 'string' ? data.os : null,
          platform: typeof data.platform === 'string' ? data.platform : null,
          error: typeof data.error === 'string' ? data.error : null,
        };
      } catch (err) {
        return {
          vaultAvailable: false,
          hasToken: false,
          connected: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async bridgePair(bridgeUrl, token) {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return { success: false, bridgeUrl, error: 'Tauri native IPC runtime is not available.' };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return { success: false, bridgeUrl, error: 'Failed to establish authenticated native IPC session.' };
        }
        sessionRequiredByHost = true;
      }
      const cleanUrl = bridgeUrl.trim();
      const authRes = await buildCallAuth('bridge_pair', `bridge_pair|${cleanUrl}`, true);
      if (!authRes.ok || !authRes.auth) {
        return { success: false, bridgeUrl: cleanUrl, error: authRes.ok ? 'Missing IPC session auth.' : authRes.error };
      }
      try {
        // Pairing token is passed strictly once into Rust DPAPI storage and never retained in JS/storage.
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.bridgePair, {
          request: { bridgeUrl: cleanUrl, token: token.trim(), auth: authRes.auth },
        });
        const data = asObject(raw);
        if (!data || data.success !== true) {
          return {
            success: false,
            bridgeUrl: cleanUrl,
            error: typeof data?.error === 'string' ? data.error : 'Native bridge pairing failed.',
          };
        }
        return {
          success: true,
          bridgeUrl: typeof data.bridgeUrl === 'string' ? data.bridgeUrl : cleanUrl,
          bridgeVersion: typeof data.bridgeVersion === 'string' ? data.bridgeVersion : null,
          error: null,
        };
      } catch (err) {
        return {
          success: false,
          bridgeUrl: cleanUrl,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },

    async bridgeUnpair() {
      const invoke = getTauriInvoke();
      if (!invoke) return { success: false, error: 'Tauri native IPC runtime is not available.' };
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) return { success: false, error: 'Failed to establish authenticated native IPC session.' };
        sessionRequiredByHost = true;
      }
      const authRes = await buildCallAuth('bridge_unpair', 'bridge_unpair|', true);
      if (!authRes.ok || !authRes.auth) {
        return { success: false, error: authRes.ok ? 'Missing IPC session auth.' : authRes.error };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.bridgeUnpair, {
          request: { auth: authRes.auth },
        });
        const data = asObject(raw);
        return {
          success: data?.success === true,
          error: typeof data?.error === 'string' ? data.error : null,
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async bridgeRotate(bridgeUrl) {
      const invoke = getTauriInvoke();
      if (!invoke) return { success: false, error: 'Tauri native IPC runtime is not available.' };
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) return { success: false, error: 'Failed to establish authenticated native IPC session.' };
        sessionRequiredByHost = true;
      }
      const cleanUrl = bridgeUrl.trim();
      const authRes = await buildCallAuth('bridge_rotate', `bridge_rotate|${cleanUrl}`, true);
      if (!authRes.ok || !authRes.auth) {
        return { success: false, error: authRes.ok ? 'Missing IPC session auth.' : authRes.error };
      }
      try {
        // Rotated token stays exclusively inside Rust DPAPI storage — never returned to JS.
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.bridgeRotate, {
          request: { bridgeUrl: cleanUrl, auth: authRes.auth },
        });
        const data = asObject(raw);
        if (!data || data.success !== true) {
          return {
            success: false,
            error: typeof data?.error === 'string' ? data.error : 'Bridge token rotation failed.',
          };
        }
        return {
          success: true,
          previousTokenValidUntil:
            typeof data.previousTokenValidUntil === 'number' ? data.previousTokenValidUntil : null,
          error: null,
        };
      } catch (err) {
        return { success: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    async bridgeExecute(bridgeUrl, endpoint, payload) {
      const invoke = getTauriInvoke();
      if (!invoke) {
        return { ok: false, status: 503, error: 'Tauri native IPC runtime is not available.' };
      }
      if (!activeSession || Date.now() >= activeSession.expiresAtMs) {
        const ok = await establishSession(invoke);
        if (!ok) {
          return { ok: false, status: 401, error: 'Failed to establish authenticated native IPC session.' };
        }
        sessionRequiredByHost = true;
      }
      const cleanUrl = bridgeUrl.trim();
      const cleanEndpoint = endpoint.trim();
      const authRes = await buildCallAuth(
        'bridge_execute',
        `bridge_execute|${cleanUrl}|${cleanEndpoint}`,
        true
      );
      if (!authRes.ok || !authRes.auth) {
        return {
          ok: false,
          status: 401,
          error: authRes.ok ? 'Missing IPC session auth.' : authRes.error,
        };
      }
      try {
        const raw = await invoke(NATIVE_DESKTOP_EXTENDED_COMMANDS.bridgeExecute, {
          request: {
            bridgeUrl: cleanUrl,
            endpoint: cleanEndpoint,
            payload: payload ?? undefined,
            auth: authRes.auth,
          },
        });
        const data = asObject(raw);
        if (!data) {
          return { ok: false, status: 500, error: 'Invalid response from native bridge broker.' };
        }
        const safeData = asObject(data.data);
        if (safeData) {
          delete safeData.token;
          delete safeData.pairingToken;
        }
        return {
          ok: data.ok === true,
          status: typeof data.status === 'number' ? data.status : 500,
          data: safeData,
          error: typeof data.error === 'string' ? data.error : null,
        };
      } catch (err) {
        return {
          ok: false,
          status: 503,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    },
  };
}
