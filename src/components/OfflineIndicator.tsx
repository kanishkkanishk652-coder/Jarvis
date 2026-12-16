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
    <div className="fixed bottom-4 left-4 z-50 flex items-center gap-2 rounded-lg bg-surface-container-high border border-tertiary/50 px-3 py-1.5 text-[12px] font-medium text-tertiary shadow-lg">
      <span className="h-2 w-2 rounded-full bg-tertiary animate-pulse" aria-hidden="true" />
      <span>Offline Mode — Cached interface active</span>
    </div>
  );
}
