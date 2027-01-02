import { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Globe,
  KeyRound,
  Laptop,
  Radio,
  RefreshCw,
  ShieldOff,
  Smartphone,
  XCircle,
} from 'lucide-react';
import {
  cancelCloudTask,
  createCloudTask,
  listCloudTasks,
  listControlPlaneDevices,
  revokeControlPlaneDevice,
  rotateControlPlaneDeviceCredential,
} from '../../lib/controlPlaneClient';
import type {
  CloudTaskRecord,
  CloudTaskType,
  DeviceType,
  RegisteredDeviceRecord,
} from '../../types/controlPlane';
import {
  EmptyState,
  LoadingSkeletonRows,
  PageHeader,
  SegmentedTabs,
  StatusBanner,
  SurfaceCard,
} from '../ui/SectionPrimitives';

type DeviceFilter = 'all' | DeviceType;

const FILTER_OPTIONS: readonly { id: DeviceFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'windows', label: 'Windows' },
  { id: 'android', label: 'Android' },
  { id: 'web', label: 'Web' },
];

const ACTIVE_STATES = new Set(['QUEUED', 'CLAIMED', 'RUNNING', 'WAITING_FOR_APPROVAL']);

function formatRelative(tsMs: number): string {
  if (!tsMs || !Number.isFinite(tsMs)) return 'Unknown';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(tsMs).toLocaleString();
}

function DeviceIcon({ type }: { type: DeviceType }) {
  if (type === 'android') {
    return <Smartphone className="w-4 h-4 text-primary shrink-0" strokeWidth={1.75} aria-hidden="true" />;
  }
  if (type === 'windows') {
    return <Laptop className="w-4 h-4 text-primary shrink-0" strokeWidth={1.75} aria-hidden="true" />;
  }
  return <Globe className="w-4 h-4 text-on-surface-variant shrink-0" strokeWidth={1.75} aria-hidden="true" />;
}

interface DevicesViewProps {
  onNotify: (title: string, detail: string, tone?: 'primary' | 'secondary' | 'tertiary') => void;
  currentDeviceId?: string | null;
  userEmail?: string | null;
}

export function DevicesView({
  onNotify,
  currentDeviceId = null,
  userEmail = null,
}: DevicesViewProps) {
  const [devices, setDevices] = useState<RegisteredDeviceRecord[]>([]);
  const [tasks, setTasks] = useState<CloudTaskRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<DeviceFilter>('all');
  const [busyDeviceId, setBusyDeviceId] = useState<string | null>(null);
  const [busyTaskId, setBusyTaskId] = useState<string | null>(null);
  const [confirmRevokeId, setConfirmRevokeId] = useState<string | null>(null);
  const [rotatedInfo, setRotatedInfo] = useState<{
    deviceName: string;
    credentialVersion: number;
    invalidatedLeases: number;
  } | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [devList, taskList] = await Promise.all([
        listControlPlaneDevices(),
        listCloudTasks({ limit: 30 }),
      ]);
      setDevices(devList);
      setTasks(taskList);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load control-plane state.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void loadAll();
      }
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  const handleQuickDispatch = async (
    target: RegisteredDeviceRecord,
    taskType: Extract<CloudTaskType, 'task.status_ping' | 'windows.health_check'>
  ) => {
    const senderId =
      currentDeviceId ||
      devices.find((d) => d.status === 'active' && d.deviceId !== target.deviceId)?.deviceId ||
      target.deviceId;
    setBusyDeviceId(target.deviceId);
    setError(null);
    try {
      await createCloudTask({
        createdByDeviceId: senderId,
        targetDeviceId: target.deviceId,
        taskType,
        payload:
          taskType === 'windows.health_check'
            ? { includeBridge: true, includeCapabilities: true }
            : { message: 'Ping from J.A.R.V.I.S. coordinator' },
      });
      onNotify(
        taskType === 'windows.health_check' ? 'Health check queued' : 'Device ping sent',
        `Sent ${taskType} to ${target.displayName}.`,
        'secondary'
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to send ${taskType}.`);
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleRotate = async (device: RegisteredDeviceRecord) => {
    setBusyDeviceId(device.deviceId);
    setError(null);
    setRotatedInfo(null);
    try {
      const res = await rotateControlPlaneDeviceCredential(
        device.deviceId,
        'Rotated from Web Devices page'
      );
      setRotatedInfo({
        deviceName: device.displayName,
        credentialVersion: res.device.credentialVersion,
        invalidatedLeases: res.invalidatedLeases,
      });
      onNotify(
        'Device key rotated',
        `Issued credential v${res.device.credentialVersion} for ${device.displayName}. Re-pair the client to resume.`,
        'primary'
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to rotate device credential.');
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleRevoke = async (device: RegisteredDeviceRecord) => {
    setBusyDeviceId(device.deviceId);
    setError(null);
    try {
      const res = await revokeControlPlaneDevice(device.deviceId, {
        reason: 'Revoked from Web Devices page',
      });
      setConfirmRevokeId(null);
      onNotify(
        'Device revoked',
        `${device.displayName} was revoked and ${res.releasedTasks} active task(s) released.`,
        'tertiary'
      );
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke device.');
    } finally {
      setBusyDeviceId(null);
    }
  };

  const handleCancelTask = async (taskId: string) => {
    setBusyTaskId(taskId);
    setError(null);
    try {
      await cancelCloudTask(taskId, { reason: 'Cancelled from Web Devices page' });
      onNotify('Cloud task cancelled', `Task ${taskId.slice(0, 12)} cancellation requested.`, 'tertiary');
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to cancel task.');
    } finally {
      setBusyTaskId(null);
    }
  };

  const filteredDevices =
    filter === 'all' ? devices : devices.filter((d) => d.deviceType === filter);
  const deviceNameById = new Map(devices.map((d) => [d.deviceId, d.displayName]));

  return (
    <div className="flex flex-col gap-6 max-w-[1320px] w-full mx-auto">
      <PageHeader
        title="Devices"
        description="Manage Windows desktop, Android mobile, and Web clients connected to your Jarvis control plane."
        actions={
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        }
      />

      {error && (
        <StatusBanner
          tone="error"
          message={error}
          action={
            <button
              type="button"
              onClick={() => void loadAll()}
              className="font-label text-[12px] font-semibold underline cursor-pointer"
            >
              Retry
            </button>
          }
        />
      )}

      {rotatedInfo && (
        <StatusBanner
          tone="success"
          message={`Credential rotated to v${rotatedInfo.credentialVersion} for ${rotatedInfo.deviceName} (${rotatedInfo.invalidatedLeases} active lease(s) invalidated). The new secret was not stored in the browser; re-pair the device to continue.`}
        />
      )}

      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <SegmentedTabs
          ariaLabel="Filter devices by platform"
          options={FILTER_OPTIONS.map((opt) => ({
            ...opt,
            count:
              opt.id === 'all'
                ? devices.length
                : devices.filter((d) => d.deviceType === opt.id).length,
          }))}
          activeId={filter}
          onChange={setFilter}
        />
        <p className="font-body text-[12px] text-on-surface-variant">
          {userEmail
            ? `Synced across every device signed in as ${userEmail}.`
            : 'All clients signed in with the same Google account coordinate automatically.'}
        </p>
      </div>

      {/* Registered devices */}
      <SurfaceCard className="overflow-hidden">
        <div className="px-5 py-4 border-b border-outline-variant">
          <h3 className="font-title text-[15px] font-semibold text-on-surface">
            Registered devices
          </h3>
        </div>
        {loading && devices.length === 0 ? (
          <LoadingSkeletonRows count={3} />
        ) : filteredDevices.length === 0 ? (
          <EmptyState
            icon={Laptop}
            title={filter === 'all' ? 'No registered devices' : `No ${filter} devices`}
            description="Sign in with this same Google account in the Windows Tauri client or Android app to register it automatically."
          />
        ) : (
          <ul className="divide-y divide-outline-variant">
            {filteredDevices.map((device) => {
              const isBusy = busyDeviceId === device.deviceId;
              const isRevoked = device.status === 'revoked';
              const confirmingRevoke = confirmRevokeId === device.deviceId;
              return (
                <li key={device.deviceId} className="p-5 flex flex-col lg:flex-row lg:items-center gap-4">
                  <div className="flex items-start gap-3 flex-1 min-w-0">
                    <div className="w-9 h-9 rounded-lg bg-surface-container border border-outline-variant flex items-center justify-center shrink-0 mt-0.5">
                      <DeviceIcon type={device.deviceType} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                        <h4 className="font-title text-[15px] font-semibold text-on-surface truncate">
                          {device.displayName}
                        </h4>
                        {currentDeviceId && device.deviceId === currentDeviceId && (
                          <span className="font-label text-[12px] font-medium text-primary">
                            This device
                          </span>
                        )}
                        <span
                          className={`font-label text-[12px] font-medium ${
                            isRevoked
                              ? 'text-error'
                              : device.online
                                ? 'text-secondary'
                                : 'text-on-surface-variant'
                          }`}
                        >
                          {isRevoked ? 'Revoked' : device.online ? 'Online' : 'Offline'}
                        </span>
                      </div>
                      <p className="mt-0.5 font-mono text-[11px] text-on-surface-variant break-all">
                        {device.deviceType} · {device.deviceId} · v{device.appVersion || '—'} · key v{device.credentialVersion} · seen {formatRelative(device.lastSeenAtMs)}
                      </p>
                      {device.capabilities.length > 0 && (
                        <p className="mt-2 font-mono text-[11px] text-on-surface-variant leading-[17px]">
                          Capabilities: {device.capabilities.join(', ')}
                        </p>
                      )}
                    </div>
                  </div>

                  {!isRevoked && (
                    <div className="flex items-center gap-2 shrink-0 flex-wrap lg:flex-nowrap">
                      {device.deviceId !== currentDeviceId && (
                        <>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleQuickDispatch(device, 'task.status_ping')}
                            className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-secondary/70 font-label text-[12px] font-medium cursor-pointer disabled:opacity-50 whitespace-nowrap"
                          >
                            <Radio className="w-3.5 h-3.5 text-secondary" aria-hidden="true" />
                            Ping
                          </button>
                          {device.deviceType === 'windows' && (
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => void handleQuickDispatch(device, 'windows.health_check')}
                              className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[12px] font-medium cursor-pointer disabled:opacity-50 whitespace-nowrap"
                            >
                              <Activity className="w-3.5 h-3.5 text-primary" aria-hidden="true" />
                              Health check
                            </button>
                          )}
                        </>
                      )}
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRotate(device)}
                        className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[12px] font-medium cursor-pointer disabled:opacity-50 whitespace-nowrap"
                      >
                        <KeyRound className="w-3.5 h-3.5" aria-hidden="true" />
                        Rotate key
                      </button>
                      {confirmingRevoke ? (
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => void handleRevoke(device)}
                            className="inline-flex items-center gap-1 px-3 h-8 rounded-lg bg-error text-on-error font-label text-[12px] font-semibold cursor-pointer disabled:opacity-50 whitespace-nowrap"
                          >
                            Confirm revoke
                          </button>
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() => setConfirmRevokeId(null)}
                            className="px-2.5 h-8 rounded-lg border border-outline-variant text-on-surface-variant hover:text-on-surface font-label text-[12px] cursor-pointer whitespace-nowrap"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={() => setConfirmRevokeId(device.deviceId)}
                          className="inline-flex items-center gap-1.5 px-3 h-8 rounded-lg border border-error/40 text-error hover:bg-error-container/30 font-label text-[12px] font-medium cursor-pointer disabled:opacity-50 whitespace-nowrap"
                        >
                          <ShieldOff className="w-3.5 h-3.5" aria-hidden="true" />
                          Revoke
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </SurfaceCard>

      {/* Cross-device cloud tasks */}
      <SurfaceCard className="overflow-hidden">
        <div className="px-5 py-4 border-b border-outline-variant flex items-center justify-between gap-3">
          <div>
            <h3 className="font-title text-[15px] font-semibold text-on-surface">
              Recent cross-device tasks
            </h3>
            <p className="font-body text-[12px] text-on-surface-variant">
              Tasks dispatched to registered devices. Mutating desktop actions still require local Windows approval.
            </p>
          </div>
          <span className="font-mono text-[11px] text-on-surface-variant tabular-nums shrink-0">
            {tasks.length} shown
          </span>
        </div>

        {loading && tasks.length === 0 ? (
          <LoadingSkeletonRows count={3} />
        ) : tasks.length === 0 ? (
          <EmptyState
            icon={XCircle}
            title="No cloud tasks yet"
            description="Tasks dispatched from Web or Android to your desktop client will appear here with live state and approval status."
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-outline-variant text-on-surface-variant font-label text-[12px]">
                  <th className="py-2.5 px-5 font-medium whitespace-nowrap">Task type</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Target device</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">State</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Progress</th>
                  <th className="py-2.5 px-4 font-medium whitespace-nowrap">Updated</th>
                  <th className="py-2.5 px-5 font-medium text-right whitespace-nowrap">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-outline-variant text-[13px]">
                {tasks.map((task) => {
                  const canCancel = ACTIVE_STATES.has(task.state);
                  const stateTone =
                    task.state === 'COMPLETED'
                      ? 'text-secondary'
                      : task.state === 'FAILED' || task.state === 'EXPIRED'
                        ? 'text-error'
                        : task.state === 'RUNNING' || task.state === 'WAITING_FOR_APPROVAL'
                          ? 'text-primary'
                          : 'text-on-surface-variant';
                  return (
                    <tr key={task.taskId} className="hover:bg-surface-container/40">
                      <td className="py-3 px-5 font-mono text-[12px] text-on-surface whitespace-nowrap">
                        {task.taskType}
                      </td>
                      <td className="py-3 px-4 font-body text-on-surface whitespace-nowrap">
                        {deviceNameById.get(task.targetDeviceId) || task.targetDeviceId}
                      </td>
                      <td className={`py-3 px-4 font-label text-[12px] font-medium whitespace-nowrap ${stateTone}`}>
                        {task.state}
                      </td>
                      <td className="py-3 px-4 font-mono text-[12px] tabular-nums text-on-surface-variant whitespace-nowrap">
                        {task.progressPct}%
                      </td>
                      <td className="py-3 px-4 font-mono text-[11px] text-on-surface-variant whitespace-nowrap">
                        {formatRelative(task.updatedAtMs)}
                      </td>
                      <td className="py-3 px-5 text-right whitespace-nowrap">
                        {canCancel ? (
                          <button
                            type="button"
                            disabled={busyTaskId === task.taskId}
                            onClick={() => void handleCancelTask(task.taskId)}
                            className="font-label text-[12px] font-medium text-error hover:text-error/80 cursor-pointer disabled:opacity-50"
                          >
                            Cancel
                          </button>
                        ) : (
                          <span className="font-mono text-[11px] text-on-surface-variant">
                            —
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </SurfaceCard>
    </div>
  );
}
