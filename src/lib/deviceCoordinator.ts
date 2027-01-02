import { useEffect, useState } from 'react';
import {
  ControlPlaneApiError,
  registerControlPlaneDevice,
  updateControlPlanePresence,
} from './controlPlaneClient';
import type { AppPlatform } from './appPlatform';
import type { DeviceCapability } from '../types/controlPlane';

export type DeviceSyncState = 'idle' | 'registering' | 'online' | 'offline' | 'revoked';

const HEARTBEAT_INTERVAL_MS = 45_000;
const APP_VERSION = '0.7.3';

// Strictly in-memory session registry; dc_ device credentials are never written to web storage.
const sessionCredentials = new Map<string, { deviceId: string; deviceCredential: string }>();

function makeSessionDeviceId(platform: AppPlatform): string {
  const prefix = platform === 'windows' ? 'win' : platform === 'android' ? 'and' : 'web';
  const rand =
    typeof globalThis.crypto?.getRandomValues === 'function'
      ? Array.from(globalThis.crypto.getRandomValues(new Uint8Array(6)), (b) =>
          b.toString(16).padStart(2, '0')
        ).join('')
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  return `${prefix}-${rand}`;
}

function detectBrowserLabel(): string {
  if (typeof navigator === 'undefined') return 'Browser';
  const ua = navigator.userAgent || '';
  if (/Edg\//i.test(ua)) return 'Edge';
  if (/Firefox\//i.test(ua)) return 'Firefox';
  if (/Chrome\//i.test(ua) && !/Edg\//i.test(ua)) return 'Chrome';
  if (/Safari\//i.test(ua) && !/Chrome\//i.test(ua)) return 'Safari';
  return 'Browser';
}

function buildDeviceDisplayName(platform: AppPlatform): string {
  const browser = detectBrowserLabel();
  if (platform === 'windows') return 'Windows Desktop App';
  if (platform === 'android') return `Android (${browser})`;
  return `Web (${browser})`;
}

function buildDeviceCapabilities(platform: AppPlatform): DeviceCapability[] {
  if (platform === 'windows') {
    return ['ui.control', 'task.requester', 'task.approval_local', 'desktop.native_ipc'];
  }
  return ['ui.control', 'task.requester'];
}

export function getActiveCoordinatorDeviceId(uid: string | null | undefined): string | null {
  if (!uid) return null;
  return sessionCredentials.get(uid)?.deviceId ?? null;
}

/**
 * Automatically registers the current signed-in Web, Windows, or Android session
 * under the user's shared Google/Firebase account UID and maintains live presence
 * heartbeats so all devices logged into the same account can coordinate in real time.
 *
 * Security:
 * - Holds the issued per-device credential strictly in memory (never localStorage/Firestore).
 * - Cleans up online presence best-effort on sign-out or tab close.
 */
export function useDeviceCoordinator(opts: {
  uid: string | null;
  enabled: boolean;
  platform: AppPlatform;
}): { currentDeviceId: string | null; syncState: DeviceSyncState } {
  const { uid, enabled, platform } = opts;
  const [currentDeviceId, setCurrentDeviceId] = useState<string | null>(null);
  const [syncState, setSyncState] = useState<DeviceSyncState>('idle');

  useEffect(() => {
    if (!enabled || !uid) {
      setCurrentDeviceId(null);
      setSyncState('idle');
      return;
    }

    let cancelled = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    const deviceId = sessionCredentials.get(uid)?.deviceId ?? makeSessionDeviceId(platform);
    const displayName = buildDeviceDisplayName(platform);
    const capabilities = buildDeviceCapabilities(platform);

    const stopHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const startHeartbeat = (cred: string) => {
      stopHeartbeat();
      heartbeatTimer = setInterval(() => {
        if (cancelled) return;
        void updateControlPlanePresence(deviceId, {
          deviceCredential: cred,
          online: true,
        })
          .then(() => {
            if (!cancelled) setSyncState('online');
          })
          .catch((err) => {
            if (cancelled) return;
            if (err instanceof ControlPlaneApiError && err.errorCode === 'DEVICE_REVOKED') {
              setSyncState('revoked');
              sessionCredentials.delete(uid);
              stopHeartbeat();
            } else {
              setSyncState('offline');
            }
          });
      }, HEARTBEAT_INTERVAL_MS);
    };

    const boot = async () => {
      setSyncState('registering');
      setCurrentDeviceId(deviceId);

      const existing = sessionCredentials.get(uid);
      if (existing) {
        try {
          await updateControlPlanePresence(existing.deviceId, {
            deviceCredential: existing.deviceCredential,
            online: true,
          });
          if (!cancelled) {
            setSyncState('online');
            startHeartbeat(existing.deviceCredential);
          }
          return;
        } catch {
          sessionCredentials.delete(uid);
        }
      }

      try {
        const res = await registerControlPlaneDevice({
          deviceId,
          deviceType: platform,
          displayName,
          appVersion: APP_VERSION,
          capabilities,
        });
        if (cancelled) return;
        if (res.deviceCredential) {
          sessionCredentials.set(uid, {
            deviceId: res.device.deviceId,
            deviceCredential: res.deviceCredential,
          });
          setCurrentDeviceId(res.device.deviceId);
          setSyncState('online');
          startHeartbeat(res.deviceCredential);
        } else {
          setSyncState('online');
        }
      } catch (err) {
        if (cancelled) return;
        if (err instanceof ControlPlaneApiError && err.errorCode === 'DEVICE_REVOKED') {
          setSyncState('revoked');
        } else {
          setSyncState('offline');
        }
      }
    };

    void boot();

    const handleBeforeUnload = () => {
      const entry = sessionCredentials.get(uid);
      if (!entry) return;
      void updateControlPlanePresence(entry.deviceId, {
        deviceCredential: entry.deviceCredential,
        online: false,
      }).catch(() => undefined);
    };

    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      cancelled = true;
      stopHeartbeat();
      window.removeEventListener('beforeunload', handleBeforeUnload);
      const entry = sessionCredentials.get(uid);
      if (entry) {
        void updateControlPlanePresence(entry.deviceId, {
          deviceCredential: entry.deviceCredential,
          online: false,
        }).catch(() => undefined);
      }
    };
  }, [uid, enabled, platform]);

  return { currentDeviceId, syncState };
}
