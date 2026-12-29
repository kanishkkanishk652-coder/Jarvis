import { useCallback, useState } from 'react';
import {
  cancelCloudTask,
  listCloudTasks,
  listControlPlaneDevices,
  revokeControlPlaneDevice,
  rotateControlPlaneDeviceCredential,
} from '../lib/controlPlaneClient';
import { auth } from '../lib/firebase';
import type { CloudTaskRecord, RegisteredDeviceRecord } from '../types/controlPlane';

function deviceIcon(deviceType: RegisteredDeviceRecord['deviceType']): string {
  if (deviceType === 'windows') return 'computer';
  if (deviceType === 'android') return 'smartphone';
  return 'public';
}

export function CloudDevicesBar() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [devices, setDevices] = useState<RegisteredDeviceRecord[]>([]);
  const [tasks, setTasks] = useState<CloudTaskRecord[]>([]);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadSnapshot = useCallback(async () => {
    if (!auth.currentUser) {
      setFeedback('Sign in to inspect linked Web, Windows, and Android devices.');
      return;
    }
    setLoading(true);
    setFeedback(null);
    try {
      const [devs, cloudTasks] = await Promise.all([
        listControlPlaneDevices(),
        listCloudTasks({ limit: 12 }),
      ]);
      setDevices(devs);
      setTasks(cloudTasks);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Unable to load control-plane devices.');
    } finally {
      setLoading(false);
    }
  }, []);

  const handleToggle = () => {
    const next = !open;
    setOpen(next);
    if (next) {
      void loadSnapshot();
    }
  };

  const handleRotate = async (deviceId: string) => {
    setBusyId(deviceId);
    setFeedback(null);
    try {
      await rotateControlPlaneDeviceCredential(deviceId, 'Owner rotated credential from Web UI.');
      setFeedback(`Rotated credential for ${deviceId}.`);
      await loadSnapshot();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Credential rotation failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleRevoke = async (deviceId: string) => {
    setBusyId(deviceId);
    setFeedback(null);
    try {
      await revokeControlPlaneDevice(deviceId, { reason: 'Revoked by owner from Web UI.' });
      setFeedback(`Revoked ${deviceId}.`);
      await loadSnapshot();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Device revocation failed.');
    } finally {
      setBusyId(null);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    setBusyId(taskId);
    setFeedback(null);
    try {
      await cancelCloudTask(taskId, { reason: 'Cancelled by owner from Web UI.' });
      await loadSnapshot();
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : 'Task cancellation failed.');
    } finally {
      setBusyId(null);
    }
  };

  const activeCount = devices.filter((d) => d.status === 'active' && d.online).length;

  return (
    <div className="border-b border-outline-variant bg-surface-container-lowest/70">
      <div className="px-4 sm:px-6 py-2 flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={handleToggle}
          aria-expanded={open}
          className="inline-flex items-center gap-2 text-left font-label text-[12px] font-semibold text-on-surface-variant hover:text-on-surface cursor-pointer"
        >
          <span className="material-symbols-outlined text-[16px] text-tertiary" aria-hidden="true">
            devices
          </span>
          <span>Multi-Device Control Plane (Web · Windows · Android)</span>
          {devices.length > 0 && (
            <span className="font-mono text-[11px] text-secondary tabular-nums">
              {activeCount}/{devices.length} online
            </span>
          )}
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            {open ? 'expand_less' : 'expand_more'}
          </span>
        </button>
        {open && (
          <button
            type="button"
            disabled={loading}
            onClick={() => void loadSnapshot()}
            className="text-[11px] font-mono text-tertiary hover:underline disabled:opacity-50 cursor-pointer"
          >
            {loading ? 'Syncing...' : 'Refresh'}
          </button>
        )}
      </div>

      {open && (
        <div className="px-4 sm:px-6 pb-3 flex flex-col gap-3">
          {feedback && (
            <p className="text-[12px] text-tertiary" role="status">
              {feedback}
            </p>
          )}

          {devices.length === 0 && !loading ? (
            <p className="text-[12px] text-on-surface-variant">
              No devices registered yet for this account.
            </p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2">
              {devices.map((dev) => (
                <div
                  key={dev.deviceId}
                  className="rounded-lg border border-outline-variant bg-surface-container-low p-3 flex flex-col gap-1.5"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-on-surface truncate">
                      <span className="material-symbols-outlined text-[16px] text-primary" aria-hidden="true">
                        {deviceIcon(dev.deviceType)}
                      </span>
                      <span className="truncate">{dev.displayName}</span>
                    </span>
                    <span
                      className={`font-mono text-[10px] uppercase tracking-wider ${
                        dev.status === 'revoked'
                          ? 'text-error'
                          : dev.online
                            ? 'text-secondary'
                            : 'text-on-surface-variant'
                      }`}
                    >
                      {dev.status === 'revoked' ? 'Revoked' : dev.online ? 'Online' : 'Offline'}
                    </span>
                  </div>
                  <p className="font-mono text-[10px] text-on-surface-variant truncate">
                    {dev.deviceType.toUpperCase()} · v{dev.appVersion} · {dev.capabilities.slice(0, 3).join(', ')}
                  </p>
                  {dev.status === 'active' && (
                    <div className="flex items-center gap-2 pt-1">
                      <button
                        type="button"
                        disabled={busyId === dev.deviceId}
                        onClick={() => void handleRotate(dev.deviceId)}
                        className="text-[11px] font-medium text-tertiary hover:underline disabled:opacity-50 cursor-pointer"
                      >
                        Rotate key
                      </button>
                      <button
                        type="button"
                        disabled={busyId === dev.deviceId}
                        onClick={() => void handleRevoke(dev.deviceId)}
                        className="text-[11px] font-medium text-error hover:underline disabled:opacity-50 cursor-pointer"
                      >
                        Revoke
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}

          {tasks.length > 0 && (
            <div className="flex flex-col gap-1.5">
              <span className="font-mono text-[10px] uppercase tracking-wider text-on-surface-variant">
                Recent Cross-Device Cloud Tasks
              </span>
              <div className="flex flex-col gap-1">
                {tasks.slice(0, 5).map((task) => {
                  const isActive =
                    task.state === 'QUEUED' ||
                    task.state === 'CLAIMED' ||
                    task.state === 'RUNNING' ||
                    task.state === 'WAITING_FOR_APPROVAL';
                  return (
                    <div
                      key={task.taskId}
                      className="rounded-md border border-outline-variant/60 bg-surface-container px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                    >
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="font-mono font-semibold text-primary shrink-0">{task.taskType}</span>
                        <span className="text-on-surface-variant truncate">
                          → {task.targetDeviceId} · {task.state} ({task.progressPct}%)
                        </span>
                      </div>
                      {isActive && (
                        <button
                          type="button"
                          disabled={busyId === task.taskId}
                          onClick={() => void handleCancelTask(task.taskId)}
                          className="text-error hover:underline shrink-0 cursor-pointer"
                        >
                          Cancel
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
