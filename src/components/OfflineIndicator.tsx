import { useEffect, useState } from 'react';

export function OfflineIndicator() {
  const [isOnline, setIsOnline] = useState(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);

    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);

    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  if (isOnline) return null;

  return (
    <div
      role="status"
      className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-surface-container-high border border-tertiary/50 px-3 py-1.5 text-[12px] font-medium text-tertiary shadow-lg"
    >
      <span className="material-symbols-outlined text-[15px] shrink-0" aria-hidden="true">
        cloud_off
      </span>
      <span>Live Web Search: Offline / Needs API Key · Local workspace active</span>
    </div>
  );
}
