export type AppPlatform = 'web' | 'windows' | 'android';

export const PLATFORM_LABELS: Record<AppPlatform, string> = {
  web: 'Web Workspace',
  windows: 'Windows Desktop',
  android: 'Android Mobile',
};

/**
 * Detects whether the frontend is running inside the native Tauri Windows shell,
 * on an Android device/WebView, or in a standard desktop/iOS web browser.
 */
export function detectAppPlatform(): AppPlatform {
  if (typeof window === 'undefined') return 'web';

  const win = window as unknown as {
    __TAURI_INTERNALS__?: { invoke?: unknown };
    __TAURI__?: unknown;
  };
  if (
    (win.__TAURI_INTERNALS__ && typeof win.__TAURI_INTERNALS__.invoke === 'function') ||
    Boolean(win.__TAURI__)
  ) {
    return 'windows';
  }

  const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
  if (/Android/i.test(ua)) {
    return 'android';
  }

  return 'web';
}

export function applyDocumentPlatform(platform: AppPlatform): void {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.platform = platform;
}
