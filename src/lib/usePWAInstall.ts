import { useEffect, useState } from 'react';

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export type InstallPlatform = 'windows' | 'mac' | 'linux' | 'ios' | 'android' | 'other';
export type InstallBrowser = 'edge' | 'chrome' | 'safari' | 'firefox' | 'other';

let globalDeferredPrompt: BeforeInstallPromptEvent | null = null;
let globalIsInstalled = false;
let listenersAttached = false;
const subscribers = new Set<() => void>();

function notifySubscribers() {
  subscribers.forEach((cb) => cb());
}

function checkStandalone(): boolean {
  if (typeof window === 'undefined') return false;
  return (
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true
  );
}

function detectInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function detectPlatform(): InstallPlatform {
  if (typeof window === 'undefined') return 'other';
  const ua = window.navigator.userAgent.toLowerCase();
  const navPlatform = (window.navigator.platform || '').toLowerCase();
  const maxTouchPoints = window.navigator.maxTouchPoints || 0;

  if (/iphone|ipad|ipod/.test(ua) || (navPlatform === 'macintel' && maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/android/.test(ua)) return 'android';
  if (navPlatform.includes('win') || ua.includes('windows')) return 'windows';
  if (navPlatform.includes('mac') || ua.includes('macintosh')) return 'mac';
  if (navPlatform.includes('linux') || ua.includes('linux')) return 'linux';
  return 'other';
}

function detectBrowser(): InstallBrowser {
  if (typeof window === 'undefined') return 'other';
  const ua = window.navigator.userAgent.toLowerCase();
  if (ua.includes('edg/')) return 'edge';
  if (ua.includes('firefox/') || ua.includes('fxios/')) return 'firefox';
  if (ua.includes('chrome/') || ua.includes('crios/') || ua.includes('chromium/')) {
    return 'chrome';
  }
  if (ua.includes('safari/')) return 'safari';
  return 'other';
}

function ensureGlobalListeners() {
  if (listenersAttached || typeof window === 'undefined') return;
  listenersAttached = true;
  globalIsInstalled = checkStandalone();

  window.addEventListener('beforeinstallprompt', (e: Event) => {
    e.preventDefault();
    globalDeferredPrompt = e as BeforeInstallPromptEvent;
    notifySubscribers();
  });

  window.addEventListener('appinstalled', () => {
    globalIsInstalled = true;
    globalDeferredPrompt = null;
    notifySubscribers();
  });

  const mediaQuery = window.matchMedia('(display-mode: standalone)');
  const handleDisplayModeChange = (e: MediaQueryListEvent) => {
    if (e.matches) {
      globalIsInstalled = true;
      globalDeferredPrompt = null;
      notifySubscribers();
    }
  };
  if (typeof mediaQuery.addEventListener === 'function') {
    mediaQuery.addEventListener('change', handleDisplayModeChange);
  }
}

ensureGlobalListeners();

export function usePWAInstall() {
  const [, forceUpdate] = useState(0);

  useEffect(() => {
    ensureGlobalListeners();
    const handleChange = () => forceUpdate((n) => n + 1);
    subscribers.add(handleChange);
    // Sync immediately in case the event fired before mount
    handleChange();
    return () => {
      subscribers.delete(handleChange);
    };
  }, []);

  const install = async (): Promise<'accepted' | 'dismissed' | 'unavailable'> => {
    const promptEvent = globalDeferredPrompt;
    if (!promptEvent) return 'unavailable';

    // A BeforeInstallPromptEvent can only be triggered once per browser spec
    globalDeferredPrompt = null;
    notifySubscribers();

    try {
      await promptEvent.prompt();
      const { outcome } = await promptEvent.userChoice;
      if (outcome === 'accepted') {
        globalIsInstalled = true;
        notifySubscribers();
        return 'accepted';
      }
      return 'dismissed';
    } catch {
      return 'unavailable';
    }
  };

  const platform = detectPlatform();
  const browser = detectBrowser();

  return {
    isInstallable: Boolean(globalDeferredPrompt),
    isInstalled: globalIsInstalled,
    isIOS: platform === 'ios',
    isInIframe: detectInIframe(),
    platform,
    browser,
    install,
  };
}
