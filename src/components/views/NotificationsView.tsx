import { useState } from 'react';
import { Bell, CheckCheck } from 'lucide-react';
import type { NotificationItem } from '../../types/jarvis';
import {
  EmptyState,
  PageHeader,
  SegmentedTabs,
  SurfaceCard,
} from '../ui/SectionPrimitives';

type NotifFilter = 'all' | 'unread';

interface NotificationsViewProps {
  notifications: NotificationItem[];
  onMarkAllRead: () => void;
  onSelectNotification: (notif: NotificationItem) => void;
}

export function NotificationsView({
  notifications,
  onMarkAllRead,
  onSelectNotification,
}: NotificationsViewProps) {
  const [filter, setFilter] = useState<NotifFilter>('all');

  const unreadCount = notifications.filter((n) => !n.read).length;
  const visible =
    filter === 'unread' ? notifications.filter((n) => !n.read) : notifications;

  return (
    <div className="flex flex-col gap-6 max-w-[960px] w-full mx-auto">
      <PageHeader
        title="Notifications"
        description="Task progress, desktop control events, and workspace alerts from this session."
        actions={
          <button
            type="button"
            disabled={unreadCount === 0}
            onClick={onMarkAllRead}
            className="inline-flex items-center gap-1.5 px-3.5 h-9 rounded-lg bg-surface-container border border-outline-variant text-on-surface hover:border-primary/60 font-label text-[13px] font-medium cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed whitespace-nowrap"
          >
            <CheckCheck className="w-4 h-4" strokeWidth={1.75} aria-hidden="true" />
            Mark all read
          </button>
        }
      />

      <SegmentedTabs
        ariaLabel="Filter notifications"
        options={[
          { id: 'all', label: 'All', count: notifications.length },
          { id: 'unread', label: 'Unread', count: unreadCount },
        ]}
        activeId={filter}
        onChange={setFilter}
      />

      <SurfaceCard className="overflow-hidden">
        {visible.length === 0 ? (
          <EmptyState
            icon={Bell}
            title={filter === 'unread' ? 'No unread notifications' : 'No notifications yet'}
            description={
              filter === 'unread'
                ? 'Everything in your inbox has been reviewed.'
                : 'Alerts from tasks, connected devices, and assistant actions will show up here.'
            }
          />
        ) : (
          <ul className="divide-y divide-outline-variant">
            {visible.map((notif) => (
              <li key={notif.id}>
                <button
                  type="button"
                  onClick={() => onSelectNotification(notif)}
                  className={`w-full text-left px-5 py-4 flex items-start justify-between gap-4 hover:bg-surface-container/60 transition-colors cursor-pointer ${
                    !notif.read ? 'bg-primary-container/10' : ''
                  }`}
                >
                  <div className="flex items-start gap-3 min-w-0 flex-1">
                    <span
                      className={`mt-2 w-1.5 h-1.5 rounded-full shrink-0 ${
                        notif.read ? 'bg-transparent' : 'bg-primary'
                      }`}
                      aria-hidden="true"
                    />
                    <div className="min-w-0 flex-1">
                      <p className="font-title text-[14px] font-semibold text-on-surface">
                        {notif.title}
                      </p>
                      <p className="mt-0.5 font-body text-[13px] leading-[19px] text-on-surface-variant">
                        {notif.detail}
                      </p>
                    </div>
                  </div>
                  <span className="font-mono text-[11px] text-on-surface-variant tabular-nums shrink-0 mt-0.5">
                    {notif.time}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </SurfaceCard>
    </div>
  );
}
