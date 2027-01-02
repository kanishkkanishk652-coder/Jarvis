import { useCallback, useEffect, useState } from 'react';
import {
  ArrowRight,
  Bell,
  CheckCircle2,
  Circle,
  KeyRound,
  Laptop,
  MessageSquare,
  MonitorCog,
  Play,
  Plus,
  RefreshCw,
  Smartphone,
  Globe,
} from 'lucide-react';
import { listControlPlaneDevices } from '../../lib/controlPlaneClient';
import type { RegisteredDeviceRecord } from '../../types/controlPlane';
import type {
  ChatMessage,
  NavSection,
  NotificationItem,
  TaskItem,
} from '../../types/jarvis';
import {
  EmptyState,
  MetricBlock,
  PageHeader,
  SurfaceCard,
} from '../ui/SectionPrimitives';

interface OverviewViewProps {
  userName: string;
  aiConfigured: boolean;
  aiProvider: string | null;
  webSearchReady: boolean;
  tasks: TaskItem[];
  messages: ChatMessage[];
  notifications: NotificationItem[];
  onNavigate: (section: NavSection) => void;
  onToggleTask: (id: string) => void;
  onOpenNewTask: () => void;
  onOpenApiKeys: () => void;
  onRunMorningRoutine: () => void;
  onSelectNotification: (notif: NotificationItem) => void;
}

const PROVIDER_LABELS: Record<string, string> = {
  gemini: 'Gemini',
  openai: 'OpenAI',
  anthropic: 'Claude',
  openrouter: 'OpenRouter',
  groq: 'Groq',
  ollama: 'Local AI',
};

function formatLastSeen(tsMs: number): string {
  if (!tsMs || !Number.isFinite(tsMs)) return 'Unknown';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 60) return 'Just now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
  return new Date(tsMs).toLocaleDateString();
}

function DeviceTypeIcon({ type }: { type: RegisteredDeviceRecord['deviceType'] }) {
  if (type === 'android') {
    return <Smartphone className="w-4 h-4 text-on-surface-variant shrink-0" strokeWidth={1.75} aria-hidden="true" />;
  }
  if (type === 'windows') {
    return <Laptop className="w-4 h-4 text-on-surface-variant shrink-0" strokeWidth={1.75} aria-hidden="true" />;
  }
  return <Globe className="w-4 h-4 text-on-surface-variant shrink-0" strokeWidth={1.75} aria-hidden="true" />;
}

export function OverviewView({
  userName,
  aiConfigured,
  aiProvider,
  webSearchReady,
  tasks,
  messages,
  notifications,
  onNavigate,
  onToggleTask,
  onOpenNewTask,
  onOpenApiKeys,
  onRunMorningRoutine,
  onSelectNotification,
}: OverviewViewProps) {
  const [devices, setDevices] = useState<RegisteredDeviceRecord[]>([]);
  const [devicesLoading, setDevicesLoading] = useState(true);
  const [devicesError, setDevicesError] = useState<string | null>(null);

  const loadDevices = useCallback(async () => {
    setDevicesLoading(true);
    setDevicesError(null);
    try {
      const list = await listControlPlaneDevices();
      setDevices(list);
    } catch (err) {
      setDevicesError(err instanceof Error ? err.message : 'Unable to load devices.');
    } finally {
      setDevicesLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadDevices();
  }, [loadDevices]);

  const activeDevices = devices.filter((d) => d.status === 'active');
  const onlineDevices = activeDevices.filter((d) => d.online);
  const openTasks = tasks.filter((t) => t.status === 'open');
  const completedTasks = tasks.filter((t) => t.status === 'done');
  const unreadNotifications = notifications.filter((n) => !n.read);

  const providerLabel = aiConfigured
    ? aiProvider
      ? PROVIDER_LABELS[aiProvider] ?? aiProvider
      : 'Configured'
    : 'Setup needed';

  const recentActivity: Array<{
    id: string;
    title: string;
    detail: string;
    time: string;
    source: 'notification' | 'message';
    notif?: NotificationItem;
  }> = [
    ...notifications.slice(0, 4).map((n) => ({
      id: `n-${n.id}`,
      title: n.title,
      detail: n.detail,
      time: n.time,
      source: 'notification' as const,
      notif: n,
    })),
    ...messages
      .slice(-4)
      .reverse()
      .map((m) => ({
        id: `m-${m.id}`,
        title: m.role === 'user' ? 'You' : 'Jarvis',
        detail: m.text.slice(0, 140),
        time: m.timestamp,
        source: 'message' as const,
      })),
  ].slice(0, 6);

  const firstName = userName.trim().split(/\s+/)[0] || 'there';

  return (
    <div className="flex flex-col gap-6 max-w-[1320px] w-full mx-auto">
      <PageHeader
        title={`Welcome back, ${firstName}`}
        description="System status, connected devices, open tasks, and recent activity across your Jarvis workspace."
        actions={
          <>
            <button
              type="button"
              onClick={onOpenNewTask}
              className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
              New task
            </button>
            <button
              type="button"
              onClick={onRunMorningRoutine}
              className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-primary text-on-primary hover:bg-primary/90 font-label text-[13px] font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" strokeWidth={2.2} aria-hidden="true" />
              Morning routine
            </button>
          </>
        }
      />

      {/* Executive KPI strip */}
      <SurfaceCard className="grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-outline-variant [&>*:nth-child(even)]:border-l [&>*:nth-child(even)]:border-outline-variant lg:[&>*:nth-child(even)]:border-l-0">
        <MetricBlock
          label="AI engine"
          value={providerLabel}
          meta={webSearchReady ? 'Web search ready' : 'Web search offline'}
          tone={aiConfigured ? 'primary' : 'error'}
        />
        <MetricBlock
          label="Connected devices"
          value={devicesLoading ? '—' : `${onlineDevices.length}/${activeDevices.length}`}
          meta={devicesError ? 'Status unavailable' : `${activeDevices.length} registered`}
          tone={onlineDevices.length > 0 ? 'secondary' : 'default'}
        />
        <MetricBlock
          label="Open tasks"
          value={openTasks.length}
          meta={`${completedTasks.length} completed`}
        />
        <MetricBlock
          label="Unread alerts"
          value={unreadNotifications.length}
          meta={`${notifications.length} total recent`}
          tone={unreadNotifications.length > 0 ? 'primary' : 'default'}
        />
      </SurfaceCard>

      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left column: Pending tasks & Connected devices */}
        <div className="lg:col-span-7 flex flex-col gap-6 min-w-0">
          <SurfaceCard className="overflow-hidden">
            <div className="px-5 py-4 border-b border-outline-variant flex items-center justify-between gap-3">
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Pending tasks
                </h3>
                <p className="font-body text-[12px] text-on-surface-variant">
                  {openTasks.length} remaining in your workspace queue
                </p>
              </div>
              <button
                type="button"
                onClick={() => onNavigate('workspace')}
                className="inline-flex items-center gap-1 font-label text-[12px] font-medium text-primary hover:text-primary/80 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Open workspace
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
            {openTasks.length === 0 ? (
              <EmptyState
                icon={CheckCircle2}
                title="All caught up"
                description="No pending tasks right now. Add a new task or start your morning routine."
                action={
                  <button
                    type="button"
                    onClick={onOpenNewTask}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[12px] font-medium hover:border-primary/60 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                    Add task
                  </button>
                }
              />
            ) : (
              <ul className="divide-y divide-outline-variant">
                {openTasks.slice(0, 6).map((task) => (
                  <li key={task.id} className="px-5 py-3 flex items-center gap-3 hover:bg-surface-container/60 transition-colors">
                    <button
                      type="button"
                      onClick={() => onToggleTask(task.id)}
                      aria-label={`Mark "${task.title}" complete`}
                      className="text-on-surface-variant hover:text-primary cursor-pointer shrink-0 p-1 -m-1"
                    >
                      <Circle className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
                    </button>
                    <span className="flex-1 min-w-0 font-body text-[14px] text-on-surface truncate">
                      {task.title}
                    </span>
                    <span className="font-mono text-[11px] text-on-surface-variant shrink-0">
                      {task.tag || 'Today'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </SurfaceCard>

          <SurfaceCard className="overflow-hidden">
            <div className="px-5 py-4 border-b border-outline-variant flex items-center justify-between gap-3">
              <div>
                <h3 className="font-title text-[15px] font-semibold text-on-surface">
                  Connected devices
                </h3>
                <p className="font-body text-[12px] text-on-surface-variant">
                  Windows, Android, and Web clients synced to your account
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void loadDevices()}
                  disabled={devicesLoading}
                  aria-label="Refresh connected devices"
                  className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-outline-variant text-on-surface-variant hover:text-on-surface hover:border-primary/60 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${devicesLoading ? 'animate-spin' : ''}`} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  onClick={() => onNavigate('devices')}
                  className="inline-flex items-center gap-1 font-label text-[12px] font-medium text-primary hover:text-primary/80 whitespace-nowrap cursor-pointer"
                >
                  Manage
                  <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              </div>
            </div>
            {devicesError ? (
              <div className="px-5 py-6 text-[13px] text-on-surface-variant flex items-center justify-between gap-3">
                <span>{devicesError}</span>
                <button
                  type="button"
                  onClick={() => void loadDevices()}
                  className="font-label text-[12px] font-medium text-primary cursor-pointer shrink-0"
                >
                  Retry
                </button>
              </div>
            ) : activeDevices.length === 0 && !devicesLoading ? (
              <EmptyState
                icon={Laptop}
                title="No devices registered yet"
                description="Pair your Windows desktop client or Android app to dispatch and monitor tasks across devices."
                action={
                  <button
                    type="button"
                    onClick={() => onNavigate('devices')}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface font-label text-[12px] font-medium hover:border-primary/60 cursor-pointer"
                  >
                    Open Devices
                  </button>
                }
              />
            ) : (
              <ul className="divide-y divide-outline-variant">
                {activeDevices.slice(0, 5).map((device) => (
                  <li key={device.deviceId} className="px-5 py-3 flex items-center gap-3">
                    <DeviceTypeIcon type={device.deviceType} />
                    <div className="flex-1 min-w-0">
                      <p className="font-body text-[14px] text-on-surface truncate">
                        {device.displayName}
                      </p>
                      <p className="font-mono text-[11px] text-on-surface-variant truncate">
                        {device.deviceType} · {device.appVersion || 'v—'} · {formatLastSeen(device.lastSeenAtMs)}
                      </p>
                    </div>
                    <span
                      className={`font-label text-[12px] font-medium shrink-0 ${
                        device.online ? 'text-secondary' : 'text-on-surface-variant'
                      }`}
                    >
                      {device.online ? 'Online' : 'Offline'}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </SurfaceCard>
        </div>

        {/* Right column: Quick actions & Recent activity */}
        <div className="lg:col-span-5 flex flex-col gap-6 min-w-0">
          <SurfaceCard className="p-5">
            <h3 className="font-title text-[15px] font-semibold text-on-surface mb-3">
              Quick actions
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 xl:grid-cols-2 gap-2">
              {[
                {
                  label: 'Open AI Assistant',
                  icon: MessageSquare,
                  onClick: () => onNavigate('assistant'),
                },
                {
                  label: 'Computer Control',
                  icon: MonitorCog,
                  onClick: () => onNavigate('computer-control'),
                },
                {
                  label: 'Manage Devices',
                  icon: Laptop,
                  onClick: () => onNavigate('devices'),
                },
                {
                  label: 'AI Providers & Keys',
                  icon: KeyRound,
                  onClick: onOpenApiKeys,
                },
              ].map((action) => {
                const Icon = action.icon;
                return (
                  <button
                    key={action.label}
                    type="button"
                    onClick={action.onClick}
                    className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 hover:bg-surface-container-high transition-colors text-left cursor-pointer"
                  >
                    <Icon className="w-4 h-4 text-primary shrink-0" strokeWidth={1.75} aria-hidden="true" />
                    <span className="font-label text-[13px] font-medium truncate">
                      {action.label}
                    </span>
                  </button>
                );
              })}
            </div>
          </SurfaceCard>

          <SurfaceCard className="overflow-hidden">
            <div className="px-5 py-4 border-b border-outline-variant flex items-center justify-between gap-3">
              <h3 className="font-title text-[15px] font-semibold text-on-surface">
                Recent activity
              </h3>
              <button
                type="button"
                onClick={() => onNavigate('notifications')}
                className="inline-flex items-center gap-1 font-label text-[12px] font-medium text-primary hover:text-primary/80 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Notifications
                <ArrowRight className="w-3.5 h-3.5" aria-hidden="true" />
              </button>
            </div>
            {recentActivity.length === 0 ? (
              <EmptyState
                icon={Bell}
                title="No recent activity"
                description="Conversations, task updates, and device alerts will appear here."
              />
            ) : (
              <ul className="divide-y divide-outline-variant">
                {recentActivity.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      onClick={() => {
                        if (item.notif) onSelectNotification(item.notif);
                        else onNavigate('assistant');
                      }}
                      className="w-full text-left px-5 py-3 hover:bg-surface-container/60 transition-colors cursor-pointer"
                    >
                      <div className="flex items-baseline justify-between gap-2">
                        <span className="font-label text-[13px] font-medium text-on-surface truncate">
                          {item.title}
                        </span>
                        <span className="font-mono text-[11px] text-on-surface-variant shrink-0 tabular-nums">
                          {item.time}
                        </span>
                      </div>
                      <p className="mt-0.5 font-body text-[12px] leading-[17px] text-on-surface-variant line-clamp-2">
                        {item.detail}
                      </p>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </SurfaceCard>
        </div>
      </div>
    </div>
  );
}
