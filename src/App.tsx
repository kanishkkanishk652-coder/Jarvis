import {
  collection,
  deleteDoc,
  doc,
  limit,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiKeysProvidersModal } from './components/ApiKeysProvidersModal';
import { BriefDetailModal } from './components/BriefDetailModal';
import { DailyBriefingCard } from './components/DailyBriefingCard';
import { SocialCommandCenter } from './components/social/SocialCommandCenter';
import { CommunicationHubPanel } from './components/CommunicationHubPanel';
import { DesktopHandsPanel } from './components/DesktopHandsPanel';
import { LeftNavRail } from './components/LeftNavRail';
import { MobileBottomNav, MobileNavDrawer } from './components/MobileNavBar';
import { MemoryManagerDrawer } from './components/MemoryManagerDrawer';
import { NeuralCorePanel } from './components/NeuralCorePanel';
import { OfflineIndicator } from './components/OfflineIndicator';
import { ScreenGuardCard } from './components/ScreenGuardCard';
import { SendEmailModal } from './components/SendEmailModal';
import { SignedOutLaunchScreen } from './components/SignedOutLaunchScreen';
import {
  FirstRunWizard,
  hasCompletedFirstRun,
  shouldAutoOpenFirstRunWizard,
} from './components/FirstRunWizard';
import { SystemSetupModal } from './components/SystemSetupModal';
import { createTauriNativeAdapter } from './lib/tauriNativeAdapter';
import { applyDocumentPlatform, detectAppPlatform } from './lib/appPlatform';
import { useDeviceCoordinator } from './lib/deviceCoordinator';
import { TaskManagerCard } from './components/TaskManagerCard';
import { TaskShortcutsCard } from './components/TaskShortcutsCard';
import { TopTelemetryBar } from './components/TopTelemetryBar';
import { UnifiedTaskStatusBar } from './components/UnifiedTaskStatusBar';
import { VoiceGestureCard } from './components/VoiceGestureCard';
import { WebsiteBuilderCard } from './components/WebsiteBuilderCard';
import { PageHeader, SegmentedTabs } from './components/ui/SectionPrimitives';
import { OverviewView } from './components/views/OverviewView';
import { DevicesView } from './components/views/DevicesView';
import { AutomationView } from './components/views/AutomationView';
import { NotificationsView } from './components/views/NotificationsView';
import {
  SettingsView,
  type AccountDeleteOutcome,
  type AccountLifecycleInfo,
} from './components/views/SettingsView';
import {
  ALLOWED_HUMOR_STYLES,
  ALLOWED_LANGUAGE_CODES,
  ALLOWED_PERSONA_IDS,
  ALLOWED_TTS_VOICE_NAMES,
  getLanguageOption,
  getPersonaOption,
  INITIAL_VOICE_CONFIG,
  pickBrowserSpeechVoice,
  TTS_VOICE_OPTIONS,
} from './data/initialWorkspace';
import {
  clearAccessToken,
  db,
  deleteClientFirestoreAndStorageData,
  deleteCurrentFirebaseUser,
  emailSignIn,
  emailSignUp,
  getCurrentUserProviderIds,
  getWebAuthHeaders,
  googleSignIn,
  googleSignInRedirect,
  handleFirestoreError,
  initAuth,
  isFirestoreOfflineError,
  linkGoogleAccountToCurrentUser,
  logout,
  OperationType,
  reauthenticateCurrentUser,
  reloadCurrentAuthUser,
  requestPasswordReset,
  sendVerificationEmailToCurrentUser,
} from './lib/firebase';
import {
  clearWebAccountDeletionPreferences,
  shouldResetWorkspaceOnUidTransition,
} from './lib/accountCleanup';
import {
  type AppUser,
  isLocalDevAvailable,
  loadLocalDevWorkspace,
  MOCK_LOCAL_USER,
  saveLocalDevWorkspace,
} from './lib/localDev';
import {
  clearCachedLocationPrefs,
  detectBrowserTimezone,
  readCachedLocationPrefs,
  sanitizeLocationPrefs,
  sanitizeSearchCitations,
  writeCachedLocationPrefs,
} from './lib/location';
import {
  cleanWorkflowStepForStorage,
  clearCachedMemoryData,
  containsPromptInjection,
  containsSensitiveSecret,
  findMatchingWorkflow,
  formatMemoriesForPrompt,
  normalizeMemoryKey,
  readCachedMemories,
  readCachedMemoryPaused,
  readCachedWorkflows,
  sanitizeMemoryCategory,
  sanitizeMemoryContent,
  sanitizeMemorySource,
  shouldExtractMemoryFromText,
  writeCachedMemories,
  writeCachedMemoryPaused,
  writeCachedWorkflows,
} from './lib/memory';
import {
  normalizeLegacyWorkItem,
  sanitizeMediaAsset,
  sanitizeOptionalWorkItemFields,
  sanitizeWorkPlatform,
  sanitizeWorkStatus,
  WORK_PLATFORM_LABELS,
  WORK_PLATFORM_SHORT_LABELS,
  type WorkItemExtendedPatch,
} from './lib/socialFoundation';
import { deleteMediaAssetBinary } from './lib/mediaStorage';
import { useJarvisLive, type LiveVoiceStatus } from './lib/useJarvisLive';
import { deleteWorkflowCheckpoints } from './lib/workflowCheckpoints';
import type {
  AssistantPersonaId,
  BriefingTab,
  BuiltWebsite,
  ChatMessage,
  CommItem,
  DesktopControlSignal,
  DesktopTaskLifecycleEvent,
  DocumentMistake,
  EmailDraftPayload,
  GmailDraftItem,
  HumorStyle,
  IncomingWorkflowRun,
  JarvisAction,
  JarvisLanguageCode,
  JarvisTaskRecord,
  LocationPrefs,
  MediaAsset,
  MemoryCategory,
  MemorySource,
  NavSection,
  NotificationItem,
  ProviderHealthState,
  PublicProvidersStatus,
  SavedWorkflow,
  ScheduleItem,
  SearchCitation,
  TaskFilter,
  TaskItem,
  UserMemory,
  VoiceGestureConfig,
  WorkflowStep,
  WorkItem,
  WorkPlatform,
  WorkStatus,
} from './types/jarvis';

function formatNowTime(): string {
  const now = new Date();
  return `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
}

function makeDocId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function getVoicePreviewLine(config: VoiceGestureConfig): string {
  const custom = config.customGreeting.trim();
  if (custom) return custom;
  const persona = getPersonaOption(config.persona);
  const localized: Partial<Record<JarvisLanguageCode, string>> = {
    'hi-IN':
      persona.id === 'ultron'
        ? 'मैं अल्ट्रॉन हूँ। अगर आपका आइडिया कमज़ोर हुआ, तो मैं उसे तुरंत उजागर कर दूँगा—चलिए, असल बात सामने रखते हैं।'
        : persona.id === 'friday'
          ? 'नमस्ते, मैं फ्राइडे हूँ। सिस्टम तैयार हैं—बताइए मैं आपकी क्या मदद कर सकती हूँ?'
          : persona.id === 'kanishk'
            ? 'कनिष्क हाज़िर है! हल्की-फुल्की बातचीत करनी हो या किसी गहरी समस्या पर चर्चा—बताइए कहाँ से शुरू करें?'
            : 'नमस्ते, मैं जार्विस हूँ। शांत, व्यवस्थित और पूरी तरह तैयार—बताइए आज किस काम में सहायता करूँ?',
    hinglish:
      persona.id === 'ultron'
        ? 'Ultron online. Agar plan mein koi flaw hai toh main sidha point out karunga—batao kya test karna hai?'
        : persona.id === 'friday'
          ? 'Hey, Friday ready hai. Batao aaj kya complete karna hai?'
          : persona.id === 'kanishk'
            ? 'Kanishk online! Thoda clever banter chahiye ya sharp analysis—dono ready hain. Kahan se shuru karein?'
            : 'Good day, main Jarvis hoon. Sab vyavasthit hai—bataiye aaj main aapki kis prakar sahayata kar sakta hoon?',
    'es-ES': `¡Hola! Soy ${persona.name}. Tu voz y estilo ya están listos.`,
    'fr-FR': `Bonjour ! Je suis ${persona.name}. Votre voix et votre ton sont prêts.`,
    'de-DE': `Hallo! Ich bin ${persona.name}. Deine Stimme und dein Ton sind bereit.`,
    'ja-JP': `こんにちは、${persona.name}です。声とトーンの準備ができました。`,
    'ko-KR': `안녕하세요, ${persona.name}입니다. 선택하신 목소리와 톤이 준비되었습니다.`,
    'pt-BR': `Olá! Eu sou ${persona.name}. Sua voz e estilo estão prontos.`,
    'ar-SA': `مرحبًا! أنا ${persona.name}. صوتك وأسلوبك جاهزان الآن.`,
    'zh-CN': `你好，我是${persona.name}。你的语音和风格已经准备好了。`,
  };
  const byLang = localized[config.language];
  if (byLang) return byLang;
  if (persona.id === 'ultron') {
    return 'Ultron online. Bring me your strongest idea—I will find the cracks, test the assumptions, and give you the unvarnished reality.';
  }
  if (persona.id === 'friday') {
    return 'Hi, Friday is ready. Let me know what you would like to get done.';
  }
  if (persona.id === 'kanishk') {
    return 'Kanishk here—sharp thinking, decent timing, and zero dull briefings. What are we tackling today?';
  }
  return 'Good day. I am Jarvis—calm, attentive, and quietly prepared. How may I be of assistance?';
}

export default function App() {
  const [appPlatform] = useState(() => detectAppPlatform());

  useEffect(() => {
    applyDocumentPlatform(appPlatform);
  }, [appPlatform]);

  // Auth & Token State
  const [isCheckingAuth, setIsCheckingAuth] = useState(true);
  const [needsAuth, setNeedsAuth] = useState(true);
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [user, setUser] = useState<AppUser | null>(null);
  const [accessToken, setAccessToken] = useState<string | null>(null);
  const [pendingVerificationEmail, setPendingVerificationEmail] = useState<string | null>(null);
  const [verificationNotice, setVerificationNotice] = useState<string | null>(null);
  const [verificationBusy, setVerificationBusy] = useState(false);
  const [accountLifecycle, setAccountLifecycle] = useState<AccountLifecycleInfo | null>(null);

  const { currentDeviceId } = useDeviceCoordinator({
    uid: user?.uid ?? null,
    enabled: Boolean(
      !needsAuth &&
        user?.uid &&
        !user.isLocalDev &&
        user.emailVerified !== false &&
        !pendingVerificationEmail
    ),
    platform: appPlatform,
  });

  // Navigation & Filters
  const [activeSection, setActiveSection] = useState<NavSection>('overview');
  const [briefingTab, setBriefingTab] = useState<BriefingTab>('schedule');
  const [workspaceTab, setWorkspaceTab] = useState<'tasks' | 'briefing' | 'projects'>('tasks');
  const [taskFilter, setTaskFilter] = useState<TaskFilter>('all');
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    try {
      return window.localStorage.getItem('jarvis_sidebar_collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [bridgeConnected, setBridgeConnected] = useState(false);

  // Workspace Data (Calendar & Gmail)
  const [schedule, setSchedule] = useState<ScheduleItem[]>([]);
  const [comms, setComms] = useState<CommItem[]>([]);
  const [gmailDrafts, setGmailDrafts] = useState<GmailDraftItem[]>([]);
  const [loadingSchedule, setLoadingSchedule] = useState(false);
  const [loadingComms, setLoadingComms] = useState(false);
  const [loadingDrafts, setLoadingDrafts] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [commsError, setCommsError] = useState<string | null>(null);

  // Cloud Synced State (Firestore)
  const [tasks, setTasks] = useState<TaskItem[]>([]);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [workItems, setWorkItems] = useState<WorkItem[]>([]);
  const [mediaAssets, setMediaAssets] = useState<MediaAsset[]>([]);
  const [focusShield, setFocusShield] = useState<boolean>(true);
  const [voiceConfig, setVoiceConfig] =
    useState<VoiceGestureConfig>(INITIAL_VOICE_CONFIG);
  const hasSettingsDocRef = useRef(false);
  const sliderSaveTimeoutRef = useRef<number | null>(null);

  // UI & Assistant State
  const [listening, setListening] = useState(true);
  const [thinking, setThinking] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [notifications, setNotifications] = useState<NotificationItem[]>([]);
  const [selectedScheduleItem, setSelectedScheduleItem] =
    useState<ScheduleItem | null>(null);
  const [emailDraft, setEmailDraft] = useState<EmailDraftPayload | null>(null);
  const [savingDraft, setSavingDraft] = useState(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [sendEmailError, setSendEmailError] = useState<string | null>(null);
  const [draftStatusMessage, setDraftStatusMessage] = useState<string | null>(null);

  // Screen Watch & Document Guard State
  const [mistakes, setMistakes] = useState<DocumentMistake[]>([]);
  const [inspectingDoc, setInspectingDoc] = useState(false);
  const [lastScanSummary, setLastScanSummary] = useState<string | null>(null);
  const [scanError, setScanError] = useState<string | null>(null);

  // Desktop Hands State (pairing token lives strictly inside DesktopHandsPanel memory)
  const [desktopHandsTask, setDesktopHandsTask] = useState<{
    goal: string;
    nonce: number;
  } | null>(null);
  const [desktopHandsWorkflow, setDesktopHandsWorkflow] =
    useState<IncomingWorkflowRun | null>(null);
  const [handsSetupNonce, setHandsSetupNonce] = useState(0);
  const [handsExpandNonce, setHandsExpandNonce] = useState(0);

  // Phase 1C: Unified Task Supervisor state & Desktop Hands control bridge
  const [unifiedTasks, setUnifiedTasks] = useState<JarvisTaskRecord[]>([]);
  const [interruptedNoticeCount, setInterruptedNoticeCount] = useState(0);
  const [interruptedNoticeDismissed, setInterruptedNoticeDismissed] = useState(false);
  const [busyTaskIds, setBusyTaskIds] = useState<Set<string>>(() => new Set());
  const [desktopControlSignal, setDesktopControlSignal] =
    useState<DesktopControlSignal | null>(null);
  const bridgeConnectedRef = useRef(false);
  const activeDesktopTaskIdRef = useRef<string | null>(null);

  // Persistent Long-Term Memory & Saved Workflows
  const [memories, setMemories] = useState<UserMemory[]>([]);
  const [memoryLearningPaused, setMemoryLearningPaused] = useState(false);
  const [memoryDrawerOpen, setMemoryDrawerOpen] = useState(false);
  const [extractingMemories, setExtractingMemories] = useState(false);
  const [memoryExtractStatus, setMemoryExtractStatus] = useState<string | null>(null);
  const [workflows, setWorkflows] = useState<SavedWorkflow[]>([]);

  // Voice Website Builder State
  const [websites, setWebsites] = useState<BuiltWebsite[]>([]);
  const [activeWebsiteId, setActiveWebsiteId] = useState<string | null>(null);
  const [buildingWebsite, setBuildingWebsite] = useState(false);
  const [websiteSummary, setWebsiteSummary] = useState<string | null>(null);
  const [websiteError, setWebsiteError] = useState<string | null>(null);
  const [websiteUndoMap, setWebsiteUndoMap] = useState<Record<string, string>>({});

  // Telemetry & Focus Timer
  const [latencyMs, setLatencyMs] = useState(14);
  const [cpuPercent, setCpuPercent] = useState(28);
  const [aiHealth, setAiHealth] = useState<{
    aiConfigured: boolean;
    provider: string | null;
    liveVoiceSupported: boolean;
    geminiStatus: ProviderHealthState;
    webSearchConfigured: boolean;
    webSearchProvider: string | null;
    webSearchProviders: string[];
    checked: boolean;
  }>({
    aiConfigured: true,
    provider: null,
    liveVoiceSupported: true,
    geminiStatus: 'connected',
    webSearchConfigured: true,
    webSearchProvider: null,
    webSearchProviders: [],
    checked: false,
  });
  const [providersStatus, setProvidersStatus] = useState<PublicProvidersStatus | null>(null);
  const [apiKeysModalOpen, setApiKeysModalOpen] = useState(false);
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [healthUnreachable, setHealthUnreachable] = useState(false);
  const [locationPrefs, setLocationPrefs] = useState<LocationPrefs>(() => ({
    defaultCity: '',
    defaultTimezone: detectBrowserTimezone(),
  }));
  const [setupModalOpen, setSetupModalOpen] = useState(false);
  const [firstRunOpen, setFirstRunOpen] = useState(() =>
    shouldAutoOpenFirstRunWizard(createTauriNativeAdapter().isAvailable(), hasCompletedFirstRun())
  );
  const [focusTimerSeconds, setFocusTimerSeconds] = useState<number | null>(null);
  const [focusTimerRunning, setFocusTimerRunning] = useState(false);

  // Spoken TTS Playback
  const [speakingMessageId, setSpeakingMessageId] = useState<string | null>(null);
  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const taskInputRef = useRef<HTMLInputElement | null>(null);

  // Latest state refs for Live Voice callbacks
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const workItemsRef = useRef(workItems);
  workItemsRef.current = workItems;
  const mediaAssetsRef = useRef(mediaAssets);
  mediaAssetsRef.current = mediaAssets;
  const websitesRef = useRef(websites);
  websitesRef.current = websites;
  const activeWebsiteIdRef = useRef(activeWebsiteId);
  activeWebsiteIdRef.current = activeWebsiteId;
  const websiteUndoMapRef = useRef(websiteUndoMap);
  websiteUndoMapRef.current = websiteUndoMap;
  const liveStatusRef = useRef<LiveVoiceStatus>('idle');
  const lastDesktopTaskRef = useRef<{ key: string; ts: number }>({ key: '', ts: 0 });
  const scheduleRef = useRef(schedule);
  scheduleRef.current = schedule;
  const commsRef = useRef(comms);
  commsRef.current = comms;
  const focusShieldRef = useRef(focusShield);
  focusShieldRef.current = focusShield;
  const voiceConfigRef = useRef(voiceConfig);
  voiceConfigRef.current = voiceConfig;
  const accessTokenRef = useRef(accessToken);
  accessTokenRef.current = accessToken;
  const userRef = useRef(user);
  userRef.current = user;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const memoriesRef = useRef(memories);
  memoriesRef.current = memories;
  const memoryLearningPausedRef = useRef(memoryLearningPaused);
  memoryLearningPausedRef.current = memoryLearningPaused;
  const locationPrefsRef = useRef(locationPrefs);
  locationPrefsRef.current = locationPrefs;
  const pendingLiveSourcesRef = useRef<{
    sources: SearchCitation[];
    groundedAt?: string;
    at: number;
  } | null>(null);
  const workflowsRef = useRef(workflows);
  workflowsRef.current = workflows;
  const lastMemoryExtractAtRef = useRef(0);
  const substantiveTurnCountRef = useRef(0);
  const extractMemoriesRef = useRef<
    (opts: {
      manual?: boolean;
      source: MemorySource;
      exchanges?: Array<{ role: string; text: string }>;
      taskSummary?: { goal: string; outcome: string; stepsSummary?: string[] };
    }) => Promise<void>
  >(async () => {});
  const previousAuthUidRef = useRef<string | null>(null);
  const stopActiveAudioAndLiveRef = useRef<() => void>(() => {});

  const refreshAccountLifecycle = useCallback(async (fallbackUser?: AppUser | null) => {
    const providerIds = getCurrentUserProviderIds();
    try {
      const headers = await getWebAuthHeaders();
      const res = await fetch('/api/account/lifecycle', {
        cache: 'no-store',
        credentials: 'include',
        headers,
      });
      if (res.ok) {
        const data = (await res.json()) as Partial<AccountLifecycleInfo>;
        setAccountLifecycle({
          isPlatformOwner: Boolean(data.isPlatformOwner),
          emailVerified:
            typeof data.emailVerified === 'boolean'
              ? data.emailVerified
              : Boolean(fallbackUser?.emailVerified),
          providerIds: Array.isArray(data.providerIds)
            ? data.providerIds.map(String)
            : providerIds,
          auditRetentionDays:
            typeof data.auditRetentionDays === 'number' ? data.auditRetentionDays : 90,
          reauthMaxAgeSec:
            typeof data.reauthMaxAgeSec === 'number' ? data.reauthMaxAgeSec : 300,
        });
        return;
      }
    } catch {
      // Keep client fallback metadata when offline.
    }
    setAccountLifecycle({
      isPlatformOwner: false,
      emailVerified: Boolean(fallbackUser?.emailVerified),
      providerIds,
      auditRetentionDays: 90,
      reauthMaxAgeSec: 300,
    });
  }, []);

  const clearWorkspaceUserState = useCallback(() => {
    stopActiveAudioAndLiveRef.current();
    hasSettingsDocRef.current = false;
    setAccountLifecycle(null);
    setSchedule([]);
    setComms([]);
    setGmailDrafts([]);
    setScheduleError(null);
    setCommsError(null);
    setTasks([]);
    setMessages([]);
    setWorkItems([]);
    setMediaAssets([]);
    setWebsites([]);
    setMemories([]);
    setWorkflows([]);
    setFocusShield(true);
    setMemoryLearningPaused(false);
    setVoiceConfig(INITIAL_VOICE_CONFIG);
    setNotifications([]);
    setUnifiedTasks([]);
    setInterruptedNoticeCount(0);
    setInterruptedNoticeDismissed(false);
    setBusyTaskIds(new Set());
    setProvidersStatus(null);
    setMistakes([]);
    setLastScanSummary(null);
    setScanError(null);
    setSelectedScheduleItem(null);
    setEmailDraft(null);
    setSendEmailError(null);
    setDraftStatusMessage(null);
    setErrorMessage(null);
    setThinking(false);
    const resetLoc = { defaultCity: '', defaultTimezone: detectBrowserTimezone() };
    setLocationPrefs(resetLoc);
    locationPrefsRef.current = resetLoc;
    pendingLiveSourcesRef.current = null;
    lastMemoryExtractAtRef.current = 0;
    substantiveTurnCountRef.current = 0;
    activeDesktopTaskIdRef.current = null;
    setMemoryDrawerOpen(false);
    setMemoryExtractStatus(null);
    setActiveWebsiteId(null);
    setWebsiteUndoMap({});
    setWebsiteSummary(null);
    setWebsiteError(null);
    setDesktopHandsTask(null);
    setDesktopHandsWorkflow(null);
    setDesktopControlSignal(null);
    try {
      window.sessionStorage.removeItem('jarvis_rolling_summary');
    } catch {
      // ignore storage errors
    }
  }, []);

  const transitionAuthenticatedUid = useCallback(
    (nextUid: string | null, opts?: { preserveFreshAccessToken?: boolean }) => {
      if (shouldResetWorkspaceOnUidTransition(previousAuthUidRef.current, nextUid)) {
        if (!opts?.preserveFreshAccessToken) {
          clearAccessToken();
          setAccessToken(null);
        }
        clearWorkspaceUserState();
      }
      previousAuthUidRef.current = nextUid;
    },
    [clearWorkspaceUserState]
  );

  // Auth listener
  useEffect(() => {
    const unsubscribe = initAuth(
      (signedInUser, token) => {
        const appUser: AppUser = {
          uid: signedInUser.uid,
          displayName: signedInUser.displayName,
          email: signedInUser.email,
          emailVerified: signedInUser.emailVerified,
          providerIds: (signedInUser.providerData ?? []).map((p) => p.providerId).filter(Boolean),
        };
        transitionAuthenticatedUid(appUser.uid, {
          preserveFreshAccessToken: Boolean(token),
        });
        setUser(appUser);
        setAccessToken(token || null);
        if (!signedInUser.emailVerified) {
          setPendingVerificationEmail(signedInUser.email || 'your email address');
          setNeedsAuth(true);
          setAccountLifecycle(null);
          setIsCheckingAuth(false);
          return;
        }
        setPendingVerificationEmail(null);
        setVerificationNotice(null);
        setNeedsAuth(false);
        setIsCheckingAuth(false);
        void refreshAccountLifecycle(appUser);
        void getWebAuthHeaders()
          .then((headers) =>
            fetch('/api/providers/status', { cache: 'no-store', credentials: 'include', headers })
          )
          .then((r) => (r.ok ? r.json() : null))
          .then((pData) => {
            if (pData && typeof pData.aiConfigured === 'boolean') {
              setProvidersStatus(pData as PublicProvidersStatus);
            }
          })
          .catch(() => {});
      },
      () => {
        if (userRef.current?.isLocalDev) {
          return;
        }
        previousAuthUidRef.current = null;
        clearWorkspaceUserState();
        setUser(null);
        setAccessToken(null);
        setPendingVerificationEmail(null);
        setVerificationNotice(null);
        setNeedsAuth(true);
        setIsCheckingAuth(false);
      }
    );
    return unsubscribe;
  }, [clearWorkspaceUserState, refreshAccountLifecycle, transitionAuthenticatedUid]);

  // Measure real server ping, connectivity & active AI/search status on mount and reconnect
  useEffect(() => {
    let active = true;
    const measurePing = async () => {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        if (active) setIsOnline(false);
        return;
      }
      const start = performance.now();
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok && active) {
          setHealthUnreachable(false);
          setIsOnline(true);
          setLatencyMs(Math.max(1, Math.round(performance.now() - start)));
          const data = await res.json().catch(() => null);
          if (data && active) {
            setAiHealth({
              aiConfigured: Boolean(data.aiConfigured),
              provider: typeof data.provider === 'string' ? data.provider : null,
              liveVoiceSupported: Boolean(data.geminiLiveReady ?? data.liveVoiceSupported),
              geminiStatus:
                data.geminiStatus === 'connected' ||
                data.geminiStatus === 'unverified' ||
                data.geminiStatus === 'missing' ||
                data.geminiStatus === 'rate-limited' ||
                data.geminiStatus === 'error'
                  ? data.geminiStatus
                  : data.liveVoiceSupported
                    ? 'connected'
                    : 'missing',
              webSearchConfigured: Boolean(data.webSearchConfigured),
              webSearchProvider:
                typeof data.webSearchProvider === 'string' ? data.webSearchProvider : null,
              webSearchProviders: Array.isArray(data.webSearchProviders)
                ? data.webSearchProviders.map(String)
                : [],
              checked: true,
            });
          }
          const provHeaders = await getWebAuthHeaders();
          const provRes = await fetch('/api/providers/status', {
            cache: 'no-store',
            credentials: 'include',
            headers: provHeaders,
          }).catch(() => null);
          if (provRes?.ok && active) {
            const pData = (await provRes.json().catch(() => null)) as PublicProvidersStatus | null;
            if (pData && active) setProvidersStatus(pData);
          }
        } else if (active) {
          setHealthUnreachable(true);
        }
      } catch {
        if (active) {
          setHealthUnreachable(true);
        }
      }
    };
    const handleOnline = () => {
      setIsOnline(true);
      void measurePing();
    };
    const handleOffline = () => {
      setIsOnline(false);
    };
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    void measurePing();
    return () => {
      active = false;
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  const applyProvidersStatus = useCallback((next: PublicProvidersStatus) => {
    setProvidersStatus(next);
    setAiHealth({
      aiConfigured: next.aiConfigured,
      provider: next.effectiveTextProvider,
      liveVoiceSupported: next.geminiLiveReady,
      geminiStatus: next.geminiStatus,
      webSearchConfigured: next.webSearchConfigured,
      webSearchProvider: next.webSearchProvider,
      webSearchProviders: next.webSearchProviders,
      checked: true,
    });
  }, []);

  // Fetch Google Calendar, Gmail inbox & Gmail drafts when authenticated
  const fetchGmailDrafts = useCallback(async (token: string) => {
    setLoadingDrafts(true);
    try {
      const res = await fetch('/api/workspace/gmail/drafts', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.status === 401) {
        clearAccessToken();
        setAccessToken(null);
        setCommsError('Google Workspace session expired. Click Reconnect Google to refresh Gmail.');
        return;
      }
      if (res.ok) {
        const data = await res.json();
        setGmailDrafts(Array.isArray(data.drafts) ? data.drafts : []);
      }
    } catch {
      // ignore draft fetch failure
    } finally {
      setLoadingDrafts(false);
    }
  }, []);

  const fetchWorkspaceData = useCallback(async (token: string) => {
    setLoadingSchedule(true);
    setLoadingComms(true);
    setLoadingDrafts(true);
    setScheduleError(null);
    setCommsError(null);

    const [calRes, gmailRes, draftsRes] = await Promise.allSettled([
      fetch('/api/workspace/calendar', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch('/api/workspace/gmail', {
        headers: { Authorization: `Bearer ${token}` },
      }),
      fetch('/api/workspace/gmail/drafts', {
        headers: { Authorization: `Bearer ${token}` },
      }),
    ]);

    if (calRes.status === 'fulfilled') {
      const res = calRes.value;
      if (res.status === 401) {
        clearAccessToken();
        setAccessToken(null);
        setScheduleError('Google Workspace session expired. Click Reconnect Google to sync Calendar.');
      } else if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setScheduleError(err.error || 'Could not load Google Calendar events.');
      } else {
        const data = await res.json();
        const events: ScheduleItem[] = Array.isArray(data.events) ? data.events : [];
        setSchedule(events);
        if (events.length > 0) {
          setNotifications((prev) => {
            if (prev.some((n) => n.id === `cal-${events[0].id}`)) return prev;
            return [
              {
                id: `cal-${events[0].id}`,
                title: events[0].title,
                detail: `${events[0].time} · ${events[0].subtitle}`,
                time: events[0].time,
                read: false,
                tone: 'primary',
              },
              ...prev.slice(0, 6),
            ];
          });
        }
      }
    } else {
      setScheduleError('Network error while loading Google Calendar.');
    }
    setLoadingSchedule(false);

    if (gmailRes.status === 'fulfilled') {
      const res = gmailRes.value;
      if (res.status === 401) {
        clearAccessToken();
        setAccessToken(null);
        setCommsError('Google Workspace session expired. Click Reconnect Google to sync Gmail.');
      } else if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        setCommsError(err.error || 'Could not load Gmail messages.');
      } else {
        const data = await res.json();
        const items: CommItem[] = Array.isArray(data.comms) ? data.comms : [];
        setComms(items);
        const unreadItem = items.find((m) => m.unread);
        if (unreadItem) {
          setNotifications((prev) => {
            if (prev.some((n) => n.id === `mail-${unreadItem.id}`)) return prev;
            return [
              {
                id: `mail-${unreadItem.id}`,
                title: `Email from ${unreadItem.sender}`,
                detail: unreadItem.subject || unreadItem.message,
                time: unreadItem.timestamp,
                read: false,
                tone: 'secondary',
              },
              ...prev.slice(0, 6),
            ];
          });
        }
      }
    } else {
      setCommsError('Network error while loading Gmail.');
    }
    setLoadingComms(false);

    if (draftsRes.status === 'fulfilled' && draftsRes.value.ok) {
      const dData = await draftsRes.value.json().catch(() => ({}));
      setGmailDrafts(Array.isArray(dData.drafts) ? dData.drafts : []);
    }
    setLoadingDrafts(false);
  }, []);

  useEffect(() => {
    if (needsAuth) return;
    if (accessToken) {
      void fetchWorkspaceData(accessToken);
    } else {
      setScheduleError('Connect Google Workspace to sync your live Calendar.');
      setCommsError('Connect Google Workspace to sync Gmail inbox & drafts.');
    }
  }, [needsAuth, accessToken, fetchWorkspaceData]);

  // Firestore real-time cloud sync when signed in (skipped in Offline Local Mode)
  const uid = user?.uid;
  const isLocalDevUser = Boolean(user?.isLocalDev);
  useEffect(() => {
    if (needsAuth || !uid || isLocalDevUser) return;

    // Seed from local cache for instant availability while Firestore connects
    const cachedMemories = readCachedMemories(uid);
    const cachedWorkflows = readCachedWorkflows(uid);
    const cachedPaused = readCachedMemoryPaused(uid);
    const cachedLocation = readCachedLocationPrefs(uid);
    if (cachedMemories.length > 0) setMemories(cachedMemories);
    if (cachedWorkflows.length > 0) setWorkflows(cachedWorkflows);
    setMemoryLearningPaused(cachedPaused);
    setLocationPrefs(cachedLocation);

    const handleSnapshotError = (
      error: unknown,
      operation: OperationType,
      path: string
    ) => {
      if (isFirestoreOfflineError(error)) {
        console.warn(
          `Firestore temporarily unreachable for ${path}; continuing offline until connection resumes.`
        );
        return;
      }
      handleFirestoreError(error, operation, path);
    };

    const settingsRef = doc(db, 'users', uid);
    const unsubSettings = onSnapshot(
      settingsRef,
      (snap) => {
        if (snap.exists()) {
          hasSettingsDocRef.current = true;
          const d = snap.data();
          if (typeof d.focusShield === 'boolean') setFocusShield(d.focusShield);
          if (typeof d.memoryLearningPaused === 'boolean') {
            setMemoryLearningPaused(d.memoryLearningPaused);
            writeCachedMemoryPaused(uid, d.memoryLearningPaused);
          }
          if (typeof d.defaultCity === 'string' || typeof d.defaultTimezone === 'string') {
            const nextLoc = sanitizeLocationPrefs({
              defaultCity: typeof d.defaultCity === 'string' ? d.defaultCity : locationPrefsRef.current.defaultCity,
              defaultTimezone:
                typeof d.defaultTimezone === 'string'
                  ? d.defaultTimezone
                  : locationPrefsRef.current.defaultTimezone,
            });
            setLocationPrefs(nextLoc);
            locationPrefsRef.current = nextLoc;
            writeCachedLocationPrefs(uid, nextLoc);
          }
          setVoiceConfig((prev) => ({
            ...prev,
            captureMode: d.captureMode ?? prev.captureMode,
            micSensitivity:
              typeof d.micSensitivity === 'number'
                ? d.micSensitivity
                : prev.micSensitivity,
            palmWaveMute:
              typeof d.palmWaveMute === 'boolean'
                ? d.palmWaveMute
                : prev.palmWaveMute,
            airPinchScroll:
              typeof d.airPinchScroll === 'boolean'
                ? d.airPinchScroll
                : prev.airPinchScroll,
            gazeToWake:
              typeof d.gazeToWake === 'boolean' ? d.gazeToWake : prev.gazeToWake,
            spokenReplies:
              typeof d.spokenReplies === 'boolean'
                ? d.spokenReplies
                : prev.spokenReplies,
            persona:
              typeof d.persona === 'string' &&
              ALLOWED_PERSONA_IDS.has(d.persona as AssistantPersonaId)
                ? (d.persona as AssistantPersonaId)
                : prev.persona,
            voiceName:
              !d.persona && d.voiceName === 'Kore'
                ? 'Charon'
                : typeof d.voiceName === 'string' &&
                    ALLOWED_TTS_VOICE_NAMES.has(d.voiceName as VoiceGestureConfig['voiceName'])
                  ? (d.voiceName as VoiceGestureConfig['voiceName'])
                  : prev.voiceName,
            language:
              typeof d.language === 'string' &&
              ALLOWED_LANGUAGE_CODES.has(d.language as JarvisLanguageCode)
                ? (d.language as JarvisLanguageCode)
                : prev.language,
            humorStyle:
              typeof d.humorStyle === 'string' &&
              ALLOWED_HUMOR_STYLES.has(d.humorStyle as HumorStyle)
                ? (d.humorStyle as HumorStyle)
                : prev.humorStyle,
            customVoiceStyle:
              typeof d.customVoiceStyle === 'string'
                ? d.customVoiceStyle.slice(0, 240)
                : prev.customVoiceStyle,
            customGreeting:
              typeof d.customGreeting === 'string'
                ? d.customGreeting.slice(0, 160)
                : prev.customGreeting,
          }));
        } else {
          hasSettingsDocRef.current = false;
        }
      },
      (error) => {
        handleSnapshotError(error, OperationType.GET, `users/${uid}`);
      }
    );

    const tasksQuery = query(
      collection(db, 'users', uid, 'tasks'),
      orderBy('createdAt', 'desc'),
      limit(50)
    );
    const unsubTasks = onSnapshot(
      tasksQuery,
      (snap) => {
        const syncedTasks: TaskItem[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            title: String(data.title ?? ''),
            status: data.status === 'done' ? 'done' : 'open',
            tag: String(data.tag ?? 'Today'),
          };
        });
        setTasks(syncedTasks);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/tasks`);
      }
    );

    const messagesQuery = query(
      collection(db, 'users', uid, 'messages'),
      orderBy('createdAt', 'desc'),
      limit(40)
    );
    const unsubMessages = onSnapshot(
      messagesQuery,
      (snap) => {
        const syncedMessages: ChatMessage[] = snap.docs
          .map((d) => {
            const data = d.data();
            return {
              id: d.id,
              role: (data.role === 'user' ? 'user' : 'assistant') as ChatMessage['role'],
              text: String(data.text ?? ''),
              source:
                data.source === 'voice' || data.source === 'system'
                  ? data.source
                  : 'text',
              timestamp: String(data.timestampLabel ?? '00:00'),
              actionsApplied: Array.isArray(data.actionsApplied)
                ? data.actionsApplied.map(String)
                : undefined,
              groundedAt:
                typeof data.groundedAt === 'string' && data.groundedAt.trim()
                  ? data.groundedAt.slice(0, 48)
                  : undefined,
              sources: Array.isArray(data.sources)
                ? (() => {
                    const clean = sanitizeSearchCitations(data.sources);
                    return clean.length > 0 ? clean : undefined;
                  })()
                : undefined,
            };
          })
          .reverse();
        setMessages(syncedMessages);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/messages`);
      }
    );

    const workItemsQuery = query(
      collection(db, 'users', uid, 'workItems'),
      orderBy('updatedAt', 'desc'),
      limit(40)
    );
    const unsubWorkItems = onSnapshot(
      workItemsQuery,
      (snap) => {
        const synced: WorkItem[] = snap.docs.map((d) =>
          normalizeLegacyWorkItem(d.id, d.data() as Record<string, unknown>)
        );
        setWorkItems(synced);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/workItems`);
      }
    );

    const mediaAssetsQuery = query(
      collection(db, 'users', uid, 'mediaAssets'),
      orderBy('createdAt', 'desc'),
      limit(100)
    );
    const unsubMediaAssets = onSnapshot(
      mediaAssetsQuery,
      (snap) => {
        const syncedAssets: MediaAsset[] = snap.docs
          .map((d) =>
            sanitizeMediaAsset({
              ...(d.data() as Record<string, unknown>),
              id: d.id,
            })
          )
          .filter((a): a is MediaAsset => Boolean(a));
        setMediaAssets(syncedAssets);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/mediaAssets`);
      }
    );

    const websitesQuery = query(
      collection(db, 'users', uid, 'websites'),
      orderBy('updatedAt', 'desc'),
      limit(20)
    );
    const unsubWebsites = onSnapshot(
      websitesQuery,
      (snap) => {
        const syncedSites: BuiltWebsite[] = snap.docs.map((d) => {
          const data = d.data();
          return {
            id: d.id,
            title: String(data.title ?? 'Untitled Website'),
            prompt: String(data.prompt ?? ''),
            html: String(data.html ?? ''),
          };
        });
        setWebsites(syncedSites);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/websites`);
      }
    );

    const memoriesQuery = query(
      collection(db, 'users', uid, 'memories'),
      orderBy('updatedAt', 'desc'),
      limit(100)
    );
    const unsubMemories = onSnapshot(
      memoriesQuery,
      (snap) => {
        const syncedMemories: UserMemory[] = snap.docs
          .map((d) => {
            const data = d.data();
            const ts = data.updatedAt as { toMillis?: () => number } | undefined;
            return {
              id: d.id,
              category: sanitizeMemoryCategory(data.category),
              content: sanitizeMemoryContent(data.content),
              pinned: Boolean(data.pinned),
              source: sanitizeMemorySource(data.source),
              updatedAtMs: typeof ts?.toMillis === 'function' ? ts.toMillis() : Date.now(),
            };
          })
          .filter((m) => m.content.length > 0);
        setMemories(syncedMemories);
        writeCachedMemories(uid, syncedMemories);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/memories`);
      }
    );

    const workflowsQuery = query(
      collection(db, 'users', uid, 'workflows'),
      orderBy('updatedAt', 'desc'),
      limit(50)
    );
    const unsubWorkflows = onSnapshot(
      workflowsQuery,
      (snap) => {
        const syncedWorkflows: SavedWorkflow[] = snap.docs
          .map((d) => {
            const data = d.data();
            const ts = data.updatedAt as { toMillis?: () => number } | undefined;
            const rawSteps = Array.isArray(data.steps) ? (data.steps as Partial<WorkflowStep>[]) : [];
            return {
              id: d.id,
              name: String(data.name ?? 'Untitled Workflow').slice(0, 100),
              description: String(data.description ?? '').slice(0, 600),
              steps: rawSteps.slice(0, 40).map((s, i) => cleanWorkflowStepForStorage(s, i)),
              checkpointCount: Math.max(0, Math.min(10, Number(data.checkpointCount) || 0)),
              runCount: Math.max(0, Math.min(1000000, Number(data.runCount) || 0)),
              updatedAtMs: typeof ts?.toMillis === 'function' ? ts.toMillis() : Date.now(),
            };
          })
          .filter((w) => w.steps.length > 0);
        setWorkflows(syncedWorkflows);
        writeCachedWorkflows(uid, syncedWorkflows);
      },
      (error) => {
        handleSnapshotError(error, OperationType.LIST, `users/${uid}/workflows`);
      }
    );

    return () => {
      unsubSettings();
      unsubTasks();
      unsubMessages();
      unsubWorkItems();
      unsubMediaAssets();
      unsubWebsites();
      unsubMemories();
      unsubWorkflows();
    };
  }, [needsAuth, uid, isLocalDevUser]);

  // Persist Offline Local Mode workspace state to localStorage without touching Firestore
  useEffect(() => {
    if (needsAuth || !isLocalDevUser) return;
    saveLocalDevWorkspace({
      focusShield,
      memoryLearningPaused,
      defaultCity: locationPrefs.defaultCity,
      defaultTimezone: locationPrefs.defaultTimezone,
      voiceConfig,
      tasks,
      messages,
      workItems,
      websites,
      memories,
      workflows,
      mediaAssets,
    });
  }, [
    needsAuth,
    isLocalDevUser,
    focusShield,
    memoryLearningPaused,
    locationPrefs,
    voiceConfig,
    tasks,
    messages,
    workItems,
    websites,
    memories,
    workflows,
    mediaAssets,
  ]);

  // Countdown timer tick
  useEffect(() => {
    if (!focusTimerRunning || focusTimerSeconds === null) return;
    if (focusTimerSeconds <= 0) {
      setFocusTimerRunning(false);
      setNotifications((prev) => [
        {
          id: `notif-timer-${Date.now()}`,
          title: 'Deep Focus Complete',
          detail: 'Your focus session has ended. Take a short break.',
          time: 'Just now',
          read: false,
          tone: 'secondary',
        },
        ...prev,
      ]);
      return;
    }

    const timer = window.setInterval(() => {
      setFocusTimerSeconds((prev) => (prev === null || prev <= 1 ? 0 : prev - 1));
    }, 1000);

    return () => clearInterval(timer);
  }, [focusTimerRunning, focusTimerSeconds]);

  // Persist user settings cleanly to Firestore
  const persistSettings = useCallback(
    async (
      nextFocusShield: boolean,
      nextVoiceConfig: VoiceGestureConfig,
      nextMemoryPaused = memoryLearningPausedRef.current,
      nextLocationPrefs = locationPrefsRef.current
    ) => {
      if (sliderSaveTimeoutRef.current) {
        clearTimeout(sliderSaveTimeoutRef.current);
        sliderSaveTimeoutRef.current = null;
      }
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid || currentUser?.isLocalDev) return;
      const ref = doc(db, 'users', currentUid);
      const safePersona = ALLOWED_PERSONA_IDS.has(nextVoiceConfig.persona)
        ? nextVoiceConfig.persona
        : INITIAL_VOICE_CONFIG.persona;
      const safeLanguage = ALLOWED_LANGUAGE_CODES.has(nextVoiceConfig.language)
        ? nextVoiceConfig.language
        : INITIAL_VOICE_CONFIG.language;
      const safeHumorStyle = ALLOWED_HUMOR_STYLES.has(nextVoiceConfig.humorStyle)
        ? nextVoiceConfig.humorStyle
        : INITIAL_VOICE_CONFIG.humorStyle;
      const safeLocation = sanitizeLocationPrefs(nextLocationPrefs);
      const payload = {
        focusShield: nextFocusShield,
        spokenReplies: nextVoiceConfig.spokenReplies,
        persona: safePersona,
        voiceName: nextVoiceConfig.voiceName,
        captureMode: nextVoiceConfig.captureMode,
        micSensitivity: nextVoiceConfig.micSensitivity,
        palmWaveMute: nextVoiceConfig.palmWaveMute,
        airPinchScroll: nextVoiceConfig.airPinchScroll,
        gazeToWake: nextVoiceConfig.gazeToWake,
        language: safeLanguage,
        humorStyle: safeHumorStyle,
        customVoiceStyle: (nextVoiceConfig.customVoiceStyle || '').slice(0, 240),
        customGreeting: (nextVoiceConfig.customGreeting || '').slice(0, 160),
        memoryLearningPaused: Boolean(nextMemoryPaused),
        defaultCity: safeLocation.defaultCity,
        defaultTimezone: safeLocation.defaultTimezone,
        updatedAt: serverTimestamp(),
      };
      try {
        if (!hasSettingsDocRef.current) {
          hasSettingsDocRef.current = true;
          await setDoc(ref, {
            uid: currentUid,
            ...payload,
          });
        } else {
          await updateDoc(ref, payload);
        }
      } catch (error) {
        handleFirestoreError(error, OperationType.WRITE, `users/${currentUid}`);
      }
    },
    []
  );

  const handleUpdateLocationPrefs = useCallback(
    (next: LocationPrefs) => {
      const clean = sanitizeLocationPrefs(next);
      setLocationPrefs(clean);
      locationPrefsRef.current = clean;
      const currentUid = userRef.current?.uid;
      if (currentUid) {
        writeCachedLocationPrefs(currentUid, clean);
      }
      if (!userRef.current?.isLocalDev) {
        void persistSettings(
          focusShieldRef.current,
          voiceConfigRef.current,
          memoryLearningPausedRef.current,
          clean
        );
      }
    },
    [persistSettings]
  );

  const handleToggleFocusShield = () => {
    const next = !focusShield;
    setFocusShield(next);
    void persistSettings(next, voiceConfig);
  };

  const handleVoiceConfigChange = (next: VoiceGestureConfig) => {
    const discreteChanged =
      next.captureMode !== voiceConfig.captureMode ||
      next.spokenReplies !== voiceConfig.spokenReplies ||
      next.persona !== voiceConfig.persona ||
      next.voiceName !== voiceConfig.voiceName ||
      next.language !== voiceConfig.language ||
      next.humorStyle !== voiceConfig.humorStyle ||
      next.palmWaveMute !== voiceConfig.palmWaveMute ||
      next.airPinchScroll !== voiceConfig.airPinchScroll ||
      next.gazeToWake !== voiceConfig.gazeToWake;

    setVoiceConfig(next);
    voiceConfigRef.current = next;

    if (sliderSaveTimeoutRef.current) {
      clearTimeout(sliderSaveTimeoutRef.current);
      sliderSaveTimeoutRef.current = null;
    }

    if (!discreteChanged) {
      sliderSaveTimeoutRef.current = window.setTimeout(() => {
        sliderSaveTimeoutRef.current = null;
        void persistSettings(focusShieldRef.current, voiceConfigRef.current);
      }, 1000);
    } else {
      void persistSettings(focusShieldRef.current, next);
    }
  };

  const handleAddTask = useCallback(async (title: string, tag = 'Today') => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    const cleanTitle = title.trim().slice(0, 200);
    const cleanTag = (tag.trim() || 'Today').slice(0, 32);
    if (!cleanTitle || !currentUid) return;

    const id = makeDocId('task');
    if (currentUser?.isLocalDev) {
      setTasks((prev) => [
        { id, title: cleanTitle, status: 'open', tag: cleanTag },
        ...prev,
      ]);
      return;
    }

    try {
      await setDoc(doc(db, 'users', currentUid, 'tasks', id), {
        ownerId: currentUid,
        title: cleanTitle,
        status: 'open',
        tag: cleanTag,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.CREATE,
        `users/${currentUid}/tasks/${id}`
      );
    }
  }, []);

  const handleToggleTask = useCallback(async (id: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    const target = tasksRef.current.find((t) => t.id === id);
    if (!currentUid || !target) return;

    const nextDone = target.status !== 'done';
    const nextStatus = nextDone ? 'done' : 'open';
    const nextTag = nextDone
      ? 'Done'
      : target.tag === 'Done'
        ? 'Today'
        : target.tag;

    if (currentUser?.isLocalDev) {
      setTasks((prev) =>
        prev.map((t) =>
          t.id === id ? { ...t, status: nextStatus, tag: nextTag } : t
        )
      );
      if (nextDone) {
        void extractMemoriesRef.current({
          source: 'task',
          taskSummary: { goal: target.title, outcome: 'Completed task' },
        });
      }
      return;
    }

    try {
      await updateDoc(doc(db, 'users', currentUid, 'tasks', id), {
        status: nextStatus,
        tag: nextTag,
        updatedAt: serverTimestamp(),
      });
      if (nextDone) {
        void extractMemoriesRef.current({
          source: 'task',
          taskSummary: { goal: target.title, outcome: 'Completed task' },
        });
      }
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.UPDATE,
        `users/${currentUid}/tasks/${id}`
      );
    }
  }, []);

  const handleDeleteTask = useCallback(async (id: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;
    if (currentUser?.isLocalDev) {
      setTasks((prev) => prev.filter((t) => t.id !== id));
      return;
    }
    try {
      await deleteDoc(doc(db, 'users', currentUid, 'tasks', id));
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `users/${currentUid}/tasks/${id}`
      );
    }
  }, []);

  const handleDeferOpenTasks = useCallback(() => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;
    if (currentUser?.isLocalDev) {
      setTasks((prev) =>
        prev.map((t) => (t.status === 'open' ? { ...t, tag: 'Tomorrow' } : t))
      );
      return;
    }
    for (const t of tasksRef.current) {
      if (t.status === 'open') {
        void updateDoc(doc(db, 'users', currentUid, 'tasks', t.id), {
          tag: 'Tomorrow',
          updatedAt: serverTimestamp(),
        });
      }
    }
  }, []);

  const saveMessageToCloud = useCallback(
    async (msg: Omit<ChatMessage, 'id'>) => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid) return;
      const id = makeDocId('msg');
      const cleanSources = sanitizeSearchCitations(msg.sources);
      const cleanGroundedAt =
        typeof msg.groundedAt === 'string' && msg.groundedAt.trim()
          ? msg.groundedAt.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 48)
          : undefined;
      if (currentUser?.isLocalDev) {
        const localMsg: ChatMessage = {
          id,
          role: msg.role,
          text: msg.text.slice(0, 4000),
          source: msg.source || 'text',
          timestamp: msg.timestamp.slice(0, 16),
          actionsApplied:
            msg.actionsApplied && msg.actionsApplied.length > 0
              ? msg.actionsApplied.slice(0, 10)
              : undefined,
          sources: cleanSources.length > 0 ? cleanSources : undefined,
          groundedAt: cleanGroundedAt,
          webSearched: msg.webSearched || cleanSources.length > 0 ? true : undefined,
        };
        setMessages((prev) => [...prev.slice(-39), localMsg]);
        return;
      }
      const payload: Record<string, unknown> = {
        ownerId: currentUid,
        role: msg.role,
        text: msg.text.slice(0, 4000),
        source: msg.source || 'text',
        timestampLabel: msg.timestamp.slice(0, 16),
        createdAt: serverTimestamp(),
      };
      if (msg.actionsApplied && msg.actionsApplied.length > 0) {
        payload.actionsApplied = msg.actionsApplied.slice(0, 10);
      }
      if (cleanSources.length > 0) {
        payload.sources = cleanSources;
      }
      if (cleanGroundedAt) {
        payload.groundedAt = cleanGroundedAt;
      }
      try {
        await setDoc(doc(db, 'users', currentUid, 'messages', id), payload);
      } catch (error) {
        handleFirestoreError(
          error,
          OperationType.CREATE,
          `users/${currentUid}/messages/${id}`
        );
      }
    },
    []
  );

  const stopSpeaking = useCallback(() => {
    if (activeAudioRef.current) {
      activeAudioRef.current.pause();
      activeAudioRef.current.currentTime = 0;
      activeAudioRef.current = null;
    }
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingMessageId(null);
  }, []);

  const speakMessage = useCallback(
    async (msg: ChatMessage) => {
      stopSpeaking();
      setSpeakingMessageId(msg.id);
      try {
        const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
        const res = await fetch('/api/jarvis/tts', {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({
            text: msg.text,
            persona: voiceConfigRef.current.persona,
            voice: voiceConfigRef.current.voiceName,
            language: voiceConfigRef.current.language,
            humorStyle: voiceConfigRef.current.humorStyle,
            customVoiceStyle: voiceConfigRef.current.customVoiceStyle,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Voice playback unavailable.');
        }

        if (data.fallbackBrowserSpeech || !data.audioBase64) {
          if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
            const utter = new SpeechSynthesisUtterance(msg.text.slice(0, 1000));
            const targetLang = getLanguageOption(
              voiceConfigRef.current.language
            ).speechLang;
            const personaOpt = getPersonaOption(voiceConfigRef.current.persona);
            const voiceOpt = TTS_VOICE_OPTIONS.find(
              (v) => v.value === voiceConfigRef.current.voiceName
            );
            utter.lang = targetLang;
            utter.pitch = personaOpt.browserPitch;
            utter.rate = personaOpt.browserRate;
            const chosenVoice = pickBrowserSpeechVoice(
              targetLang,
              voiceOpt?.gender ?? personaOpt.gender
            );
            if (chosenVoice) utter.voice = chosenVoice;
            utter.onend = () => setSpeakingMessageId(null);
            utter.onerror = () => setSpeakingMessageId(null);
            window.speechSynthesis.speak(utter);
            return;
          }
          setSpeakingMessageId(null);
          return;
        }

        const audio = new Audio(
          `data:${data.mimeType || 'audio/wav'};base64,${data.audioBase64}`
        );
        activeAudioRef.current = audio;
        audio.onended = () => {
          if (activeAudioRef.current === audio) {
            activeAudioRef.current = null;
            setSpeakingMessageId(null);
          }
        };
        audio.onerror = () => {
          if (activeAudioRef.current === audio) {
            activeAudioRef.current = null;
            setSpeakingMessageId(null);
          }
        };
        await audio.play();
      } catch (err) {
        setSpeakingMessageId(null);
        setErrorMessage(
          err instanceof Error ? err.message : 'Unable to play spoken reply.'
        );
      }
    },
    [stopSpeaking]
  );

  const handleTestVoice = useCallback(() => {
    if (speakingMessageId === 'voice-preview') {
      stopSpeaking();
      return;
    }
    void speakMessage({
      id: 'voice-preview',
      role: 'assistant',
      timestamp: formatNowTime(),
      text: getVoicePreviewLine(voiceConfigRef.current),
    });
  }, [speakMessage, speakingMessageId, stopSpeaking]);

  const handleCreateWorkItem = useCallback(
    async (
      payload: {
        platform: WorkPlatform;
        format: string;
        title: string;
        content: string;
        tags: string;
        status?: WorkStatus;
      } & Omit<WorkItemExtendedPatch, 'platform' | 'format' | 'title' | 'content' | 'tags' | 'status'>
    ) => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      const cleanTitle = payload.title.trim().slice(0, 160);
      if (!currentUid || !cleanTitle) return;

      const id = makeDocId('work');
      const platform = sanitizeWorkPlatform(payload.platform);
      const status = sanitizeWorkStatus(payload.status, 'drafted');
      const cleanFormat = (payload.format.trim() || 'Document').slice(0, 40);
      const cleanContent = payload.content.slice(0, 8000);
      const cleanTags = payload.tags.slice(0, 300);
      const optionalFields = sanitizeOptionalWorkItemFields(payload);

      if (currentUser?.isLocalDev) {
        setWorkItems((prev) => [
          {
            id,
            platform,
            format: cleanFormat,
            title: cleanTitle,
            content: cleanContent,
            tags: cleanTags,
            status,
            ...optionalFields,
          },
          ...prev,
        ]);
        return;
      }

      try {
        await setDoc(doc(db, 'users', currentUid, 'workItems', id), {
          ownerId: currentUid,
          platform,
          format: cleanFormat,
          title: cleanTitle,
          content: cleanContent,
          tags: cleanTags,
          status,
          ...optionalFields,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(
          error,
          OperationType.CREATE,
          `users/${currentUid}/workItems/${id}`
        );
      }
    },
    []
  );

  const handleUpdateWorkItem = useCallback(
    async (id: string, patch: WorkItemExtendedPatch) => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid) return;
      const updatePayload: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      const localPatch: Partial<WorkItem> = {};
      if (patch.platform !== undefined) {
        const cleanPlat = sanitizeWorkPlatform(patch.platform);
        updatePayload.platform = cleanPlat;
        localPatch.platform = cleanPlat;
      }
      if (typeof patch.title === 'string') {
        const cleanTitle = patch.title.trim().slice(0, 160);
        if (!cleanTitle) return;
        updatePayload.title = cleanTitle;
        localPatch.title = cleanTitle;
      }
      if (typeof patch.content === 'string') {
        const cleanContent = patch.content.slice(0, 8000);
        updatePayload.content = cleanContent;
        localPatch.content = cleanContent;
      }
      if (typeof patch.tags === 'string') {
        const cleanTags = patch.tags.slice(0, 300);
        updatePayload.tags = cleanTags;
        localPatch.tags = cleanTags;
      }
      if (typeof patch.format === 'string') {
        const cleanFormat = (patch.format.trim() || 'Document').slice(0, 40);
        updatePayload.format = cleanFormat;
        localPatch.format = cleanFormat;
      }
      if (patch.status) {
        const cleanStatus = sanitizeWorkStatus(patch.status, 'idea');
        updatePayload.status = cleanStatus;
        localPatch.status = cleanStatus;
      }

      const optionalFields = sanitizeOptionalWorkItemFields(patch);
      Object.assign(updatePayload, optionalFields);
      Object.assign(localPatch, optionalFields);

      if (currentUser?.isLocalDev) {
        setWorkItems((prev) =>
          prev.map((item) => (item.id === id ? { ...item, ...localPatch } : item))
        );
        return;
      }

      try {
        await updateDoc(doc(db, 'users', currentUid, 'workItems', id), updatePayload);
      } catch (error) {
        handleFirestoreError(
          error,
          OperationType.UPDATE,
          `users/${currentUid}/workItems/${id}`
        );
      }
    },
    []
  );

  const handleDeleteWorkItem = useCallback(async (id: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;
    if (currentUser?.isLocalDev) {
      setWorkItems((prev) => prev.filter((w) => w.id !== id));
      return;
    }
    try {
      await deleteDoc(doc(db, 'users', currentUid, 'workItems', id));
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `users/${currentUid}/workItems/${id}`
      );
    }
  }, []);

  const handleAddMediaAsset = useCallback(async (asset: MediaAsset) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;

    const clean = sanitizeMediaAsset(asset);
    if (!clean) {
      throw new Error('Media asset metadata failed validation.');
    }

    if (currentUser?.isLocalDev) {
      setMediaAssets((prev) => {
        const next = [clean, ...prev.filter((a) => a.id !== clean.id)];
        if (clean.isDerivative && clean.sourceAssetId) {
          return next.map((a) => {
            if (a.id !== clean.sourceAssetId) return a;
            const existingIds = a.derivativeAssetIds ?? [];
            if (existingIds.includes(clean.id)) return a;
            return {
              ...a,
              derivativeAssetIds: [...existingIds, clean.id].slice(0, 20),
              updatedAt: new Date().toISOString(),
            };
          });
        }
        return next;
      });
      return;
    }

    const payload: Record<string, unknown> = {
      ownerId: currentUid,
      kind: clean.kind,
      storage: clean.storage,
      fileName: clean.fileName,
      mimeType: clean.mimeType,
      sizeBytes: clean.sizeBytes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    };
    if (clean.assetRole) payload.assetRole = clean.assetRole;
    if (clean.originalFileName) payload.originalFileName = clean.originalFileName;
    if (clean.workItemId) payload.workItemId = clean.workItemId;
    if (clean.storagePath) payload.storagePath = clean.storagePath;
    if (clean.downloadUrl) payload.downloadUrl = clean.downloadUrl;
    if (clean.localKey) payload.localKey = clean.localKey;
    if (clean.checksum) payload.checksum = clean.checksum;
    if (clean.width !== undefined) payload.width = clean.width;
    if (clean.height !== undefined) payload.height = clean.height;
    if (clean.durationSec !== undefined) payload.durationSec = clean.durationSec;
    if (clean.videoMetadata) payload.videoMetadata = clean.videoMetadata;
    if (clean.technicalValidation) payload.technicalValidation = clean.technicalValidation;
    if (clean.isDerivative !== undefined) payload.isDerivative = clean.isDerivative;
    if (clean.sourceAssetId) payload.sourceAssetId = clean.sourceAssetId;
    if (clean.derivativeAssetIds) payload.derivativeAssetIds = clean.derivativeAssetIds;

    try {
      await setDoc(doc(db, 'users', currentUid, 'mediaAssets', clean.id), payload);
      if (clean.isDerivative && clean.sourceAssetId) {
        const parent = mediaAssetsRef.current.find((a) => a.id === clean.sourceAssetId);
        if (parent) {
          const nextIds = Array.from(
            new Set([...(parent.derivativeAssetIds ?? []), clean.id])
          ).slice(0, 20);
          await updateDoc(doc(db, 'users', currentUid, 'mediaAssets', parent.id), {
            derivativeAssetIds: nextIds,
            updatedAt: serverTimestamp(),
          });
        }
      }
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.CREATE,
        `users/${currentUid}/mediaAssets/${clean.id}`
      );
    }
  }, []);

  const handleRenameMediaAsset = useCallback(
    async (assetId: string, newFileName: string) => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      const cleanName = newFileName.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 240);
      if (!currentUid || !cleanName) return;

      if (currentUser?.isLocalDev) {
        setMediaAssets((prev) =>
          prev.map((a) =>
            a.id === assetId
              ? { ...a, fileName: cleanName, updatedAt: new Date().toISOString() }
              : a
          )
        );
        return;
      }

      try {
        await updateDoc(doc(db, 'users', currentUid, 'mediaAssets', assetId), {
          fileName: cleanName,
          updatedAt: serverTimestamp(),
        });
      } catch (error) {
        handleFirestoreError(
          error,
          OperationType.UPDATE,
          `users/${currentUid}/mediaAssets/${assetId}`
        );
      }
    },
    []
  );

  const handleDeleteMediaAsset = useCallback(async (asset: MediaAsset) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;

    // Delete binary from Firebase Storage / IndexedDB first; never delete parent original!
    await deleteMediaAssetBinary(asset);

    if (currentUser?.isLocalDev) {
      setMediaAssets((prev) =>
        prev
          .filter((a) => a.id !== asset.id)
          .map((a) => {
            if (asset.sourceAssetId && a.id === asset.sourceAssetId) {
              return {
                ...a,
                derivativeAssetIds: (a.derivativeAssetIds ?? []).filter(
                  (id) => id !== asset.id
                ),
                updatedAt: new Date().toISOString(),
              };
            }
            return a;
          })
      );
      return;
    }

    try {
      await deleteDoc(doc(db, 'users', currentUid, 'mediaAssets', asset.id));
      if (asset.sourceAssetId) {
        const parent = mediaAssetsRef.current.find((a) => a.id === asset.sourceAssetId);
        if (parent && parent.derivativeAssetIds?.includes(asset.id)) {
          await updateDoc(doc(db, 'users', currentUid, 'mediaAssets', parent.id), {
            derivativeAssetIds: parent.derivativeAssetIds.filter((id) => id !== asset.id),
            updatedAt: serverTimestamp(),
          });
        }
      }
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `users/${currentUid}/mediaAssets/${asset.id}`
      );
    }
  }, []);

  const saveEmailDraftToGmail = useCallback(
    async (payload: EmailDraftPayload, openModal = true): Promise<EmailDraftPayload | null> => {
      const token = accessTokenRef.current;
      if (!token) {
        setBriefingTab('comms');
        setCommsError('Connect Google Workspace to save and send Gmail drafts.');
        if (openModal) {
          setEmailDraft(payload);
          setSendEmailError('Connect Google Workspace in Daily Briefing before saving to Gmail Drafts.');
        }
        return null;
      }

      setSavingDraft(true);
      setSendEmailError(null);
      setDraftStatusMessage(null);

      try {
        const isUpdate = Boolean(payload.draftId);
        const url = isUpdate
          ? `/api/workspace/gmail/drafts/${encodeURIComponent(payload.draftId!)}`
          : '/api/workspace/gmail/drafts';

        const res = await fetch(url, {
          method: isUpdate ? 'PUT' : 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            to: payload.to,
            subject: payload.subject,
            body: payload.body,
            threadId: payload.threadId,
          }),
        });

        if (res.status === 401) {
          clearAccessToken();
          setAccessToken(null);
          setCommsError('Google Workspace session expired. Click Reconnect Google to save Gmail drafts.');
          if (openModal) {
            setEmailDraft(payload);
            setSendEmailError('Google session expired. Click Reconnect Google in Daily Briefing to save your draft.');
          }
          return null;
        }

        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Failed to save draft inside Gmail.');
        }

        const savedPayload: EmailDraftPayload = {
          ...payload,
          draftId: data.draftId || payload.draftId,
          threadId: data.threadId || payload.threadId,
          savedInGmail: true,
        };

        if (openModal) {
          setEmailDraft(savedPayload);
          setDraftStatusMessage('Draft saved inside your Gmail Drafts. Nothing will be sent until you confirm.');
        }

        void fetchGmailDrafts(token);
        return savedPayload;
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unable to save draft inside Gmail.';
        if (openModal) {
          setEmailDraft(payload);
          setSendEmailError(msg);
        } else {
          setErrorMessage(msg);
        }
        return null;
      } finally {
        setSavingDraft(false);
      }
    },
    [fetchGmailDrafts]
  );

  const runWebsiteGeneration = useCallback(
    async (opts: {
      mode: 'build' | 'edit';
      prompt: string;
      titleOverride?: string;
    }) => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      const cleanPrompt = opts.prompt.trim().slice(0, 1000);
      if (!cleanPrompt || !currentUid) return;

      const currentList = websitesRef.current;
      const currentActive =
        currentList.find((w) => w.id === activeWebsiteIdRef.current) ??
        currentList[0] ??
        null;

      const effectiveMode: 'build' | 'edit' =
        opts.mode === 'edit' && currentActive ? 'edit' : 'build';

      setBuildingWebsite(true);
      setWebsiteError(null);
      setWebsiteSummary(null);

      try {
        const res = await fetch('/api/jarvis/website', {
          method: 'POST',
          headers: await getWebAuthHeaders({ 'Content-Type': 'application/json' }),
          credentials: 'include',
          body: JSON.stringify({
            mode: effectiveMode,
            prompt: cleanPrompt,
            currentTitle:
              effectiveMode === 'edit' ? currentActive?.title : opts.titleOverride,
            currentHtml:
              effectiveMode === 'edit' ? currentActive?.html : undefined,
          }),
        });

        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Failed to generate website.');
        }

        const title =
          String(data.title || opts.titleOverride || 'Custom Website')
            .trim()
            .slice(0, 140) || 'Custom Website';
        const html = String(data.html || '').slice(0, 150000);
        const summary = String(data.summary || '').trim();
        if (!html) {
          throw new Error('Generated website HTML was empty.');
        }

        if (effectiveMode === 'edit' && currentActive) {
          setWebsiteUndoMap((prev) => ({
            ...prev,
            [currentActive.id]: currentActive.html,
          }));
          if (currentUser?.isLocalDev) {
            setWebsites((prev) =>
              prev.map((w) =>
                w.id === currentActive.id
                  ? { ...w, title, prompt: cleanPrompt, html }
                  : w
              )
            );
          } else {
            await updateDoc(doc(db, 'users', currentUid, 'websites', currentActive.id), {
              title,
              prompt: cleanPrompt,
              html,
              updatedAt: serverTimestamp(),
            });
          }
          setActiveWebsiteId(currentActive.id);
        } else {
          const siteId = makeDocId('site');
          if (currentUser?.isLocalDev) {
            setWebsites((prev) => [
              { id: siteId, title, prompt: cleanPrompt, html },
              ...prev,
            ]);
          } else {
            await setDoc(doc(db, 'users', currentUid, 'websites', siteId), {
              ownerId: currentUid,
              title,
              prompt: cleanPrompt,
              html,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
          setActiveWebsiteId(siteId);
        }

        setWebsiteSummary(
          summary || `${effectiveMode === 'edit' ? 'Updated' : 'Built'} "${title}".`
        );

        if (
          summary &&
          voiceConfigRef.current.spokenReplies &&
          liveStatusRef.current !== 'live'
        ) {
          void speakMessage({
            id: makeDocId('web-tts'),
            role: 'assistant',
            timestamp: formatNowTime(),
            text: summary,
          });
        }
      } catch (err) {
        setWebsiteError(
          err instanceof Error ? err.message : 'Unable to build or edit website.'
        );
      } finally {
        setBuildingWebsite(false);
      }
    },
    [speakMessage]
  );

  const handleUndoWebsiteEdit = useCallback(async (siteId: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    const prevHtml = websiteUndoMapRef.current[siteId];
    if (!currentUid || !prevHtml) return;
    const restoredHtml = prevHtml.slice(0, 150000);
    if (currentUser?.isLocalDev) {
      setWebsites((prev) =>
        prev.map((w) => (w.id === siteId ? { ...w, html: restoredHtml } : w))
      );
      setWebsiteUndoMap((prev) => {
        const next = { ...prev };
        delete next[siteId];
        return next;
      });
      setWebsiteSummary('Reverted website to its previous version.');
      return;
    }
    try {
      await updateDoc(doc(db, 'users', currentUid, 'websites', siteId), {
        html: restoredHtml,
        updatedAt: serverTimestamp(),
      });
      setWebsiteUndoMap((prev) => {
        const next = { ...prev };
        delete next[siteId];
        return next;
      });
      setWebsiteSummary('Reverted website to its previous version.');
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.UPDATE,
        `users/${currentUid}/websites/${siteId}`
      );
    }
  }, []);

  const handleDeleteWebsite = useCallback(async (siteId: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;
    if (currentUser?.isLocalDev) {
      setWebsites((prev) => prev.filter((w) => w.id !== siteId));
      setWebsiteUndoMap((prev) => {
        const next = { ...prev };
        delete next[siteId];
        return next;
      });
      if (activeWebsiteIdRef.current === siteId) {
        setActiveWebsiteId(null);
      }
      return;
    }
    try {
      await deleteDoc(doc(db, 'users', currentUid, 'websites', siteId));
      setWebsiteUndoMap((prev) => {
        const next = { ...prev };
        delete next[siteId];
        return next;
      });
      if (activeWebsiteIdRef.current === siteId) {
        setActiveWebsiteId(null);
      }
    } catch (error) {
      handleFirestoreError(
        error,
        OperationType.DELETE,
        `users/${currentUid}/websites/${siteId}`
      );
    }
  }, []);

  // Persistent Long-Term Memory handlers
  const handleAddMemory = useCallback(
    async (
      rawCategory: MemoryCategory,
      rawContent: string,
      pinned = false,
      source: MemorySource = 'manual'
    ): Promise<string | null> => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid) return 'Sign in first to save memories.';
      const content = sanitizeMemoryContent(rawContent);
      if (!content) return 'Enter a short fact to save.';
      if (containsSensitiveSecret(content)) {
        return 'Passwords, OTPs, card numbers, and API keys cannot be saved to memory.';
      }
      if (containsPromptInjection(content)) {
        return 'That text looks like a safety override and cannot be saved to memory.';
      }
      const key = normalizeMemoryKey(content);
      if (memoriesRef.current.some((m) => normalizeMemoryKey(m.content) === key)) {
        return 'That memory is already saved.';
      }
      const category = sanitizeMemoryCategory(rawCategory);
      const id = makeDocId('mem');
      const nowMs = Date.now();
      const entry: UserMemory = {
        id,
        category,
        content,
        pinned: Boolean(pinned),
        source: sanitizeMemorySource(source),
        updatedAtMs: nowMs,
      };
      if (currentUser.isLocalDev) {
        setMemories((prev) => [entry, ...prev].slice(0, 100));
        return null;
      }
      try {
        await setDoc(doc(db, 'users', currentUid, 'memories', id), {
          ownerId: currentUid,
          category: entry.category,
          content: entry.content,
          pinned: entry.pinned,
          source: entry.source,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return null;
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `users/${currentUid}/memories/${id}`);
        return 'Could not save memory right now.';
      }
    },
    []
  );

  const handleUpdateMemory = useCallback(
    async (
      id: string,
      patch: Partial<Pick<UserMemory, 'category' | 'content' | 'pinned' | 'source'>>
    ): Promise<string | null> => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid) return 'Sign in first.';
      const updatePayload: Record<string, unknown> = {};
      const localPatch: Partial<UserMemory> = { updatedAtMs: Date.now() };
      if (patch.category !== undefined) {
        const cat = sanitizeMemoryCategory(patch.category);
        updatePayload.category = cat;
        localPatch.category = cat;
      }
      if (patch.content !== undefined) {
        const content = sanitizeMemoryContent(patch.content);
        if (!content) return 'Memory text cannot be empty.';
        if (containsSensitiveSecret(content)) {
          return 'Passwords, OTPs, card numbers, and API keys cannot be saved to memory.';
        }
        if (containsPromptInjection(content)) {
          return 'That text looks like a safety override and cannot be saved to memory.';
        }
        updatePayload.content = content;
        localPatch.content = content;
      }
      if (patch.pinned !== undefined) {
        updatePayload.pinned = Boolean(patch.pinned);
        localPatch.pinned = Boolean(patch.pinned);
      }
      if (patch.source !== undefined) {
        const src = sanitizeMemorySource(patch.source);
        updatePayload.source = src;
        localPatch.source = src;
      }
      if (Object.keys(updatePayload).length === 0) return null;

      if (currentUser.isLocalDev) {
        setMemories((prev) => prev.map((m) => (m.id === id ? { ...m, ...localPatch } : m)));
        return null;
      }
      try {
        await updateDoc(doc(db, 'users', currentUid, 'memories', id), {
          ...updatePayload,
          updatedAt: serverTimestamp(),
        });
        return null;
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${currentUid}/memories/${id}`);
        return 'Could not update memory right now.';
      }
    },
    []
  );

  const handleDeleteMemory = useCallback(async (id: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;
    if (currentUser.isLocalDev) {
      setMemories((prev) => prev.filter((m) => m.id !== id));
      return;
    }
    try {
      await deleteDoc(doc(db, 'users', currentUid, 'memories', id));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `users/${currentUid}/memories/${id}`);
    }
  }, []);

  const handleToggleMemoryLearning = useCallback(() => {
    const next = !memoryLearningPausedRef.current;
    memoryLearningPausedRef.current = next;
    setMemoryLearningPaused(next);
    const currentUser = userRef.current;
    if (currentUser?.uid && !currentUser.isLocalDev) {
      writeCachedMemoryPaused(currentUser.uid, next);
      void persistSettings(focusShieldRef.current, voiceConfigRef.current, next);
    }
  }, [persistSettings]);

  const handleExtractMemories = useCallback(
    async (opts: {
      manual?: boolean;
      source: MemorySource;
      exchanges?: Array<{ role: string; text: string }>;
      taskSummary?: { goal: string; outcome: string; stepsSummary?: string[] };
    }) => {
      const currentUser = userRef.current;
      if (!currentUser?.uid) return;
      if (!opts.manual && memoryLearningPausedRef.current) return;
      const now = Date.now();
      if (!opts.manual && now - lastMemoryExtractAtRef.current < 20_000) return;

      const exchanges =
        opts.exchanges ??
        messagesRef.current.slice(-10).map((m) => ({ role: m.role, text: m.text }));
      if (exchanges.length === 0 && !opts.taskSummary?.goal) {
        if (opts.manual) {
          setMemoryExtractStatus('No recent chat messages to scan yet.');
        }
        return;
      }

      lastMemoryExtractAtRef.current = now;
      if (opts.manual) {
        setExtractingMemories(true);
        setMemoryExtractStatus(null);
      }

      try {
        const res = await fetch('/api/jarvis/memories/extract', {
          method: 'POST',
          headers: await getWebAuthHeaders({ 'Content-Type': 'application/json' }),
          credentials: 'include',
          body: JSON.stringify({
            exchanges,
            taskSummary: opts.taskSummary,
            existingMemories: memoriesRef.current.slice(0, 60).map((m) => ({
              id: m.id,
              category: m.category,
              content: m.content,
            })),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as {
          candidates?: Array<{ category: string; content: string; replacesId?: string }>;
          error?: string;
        };
        if (!res.ok) {
          if (opts.manual) {
            setMemoryExtractStatus(data.error || `Could not scan chat (${res.status}).`);
          }
          return;
        }
        const candidates = Array.isArray(data.candidates) ? data.candidates : [];
        let savedCount = 0;
        let updatedCount = 0;
        for (const cand of candidates.slice(0, 5)) {
          const cat = sanitizeMemoryCategory(cand.category);
          const content = sanitizeMemoryContent(cand.content);
          if (!content || containsSensitiveSecret(content) || containsPromptInjection(content)) {
            continue;
          }
          if (
            cand.replacesId &&
            memoriesRef.current.some((m) => m.id === cand.replacesId)
          ) {
            const err = await handleUpdateMemory(cand.replacesId, {
              category: cat,
              content,
              source: opts.source,
            });
            if (!err) updatedCount += 1;
            continue;
          }
          const key = normalizeMemoryKey(content);
          if (memoriesRef.current.some((m) => normalizeMemoryKey(m.content) === key)) {
            continue;
          }
          const err = await handleAddMemory(cat, content, false, opts.source);
          if (!err) savedCount += 1;
        }
        if (savedCount > 0 || updatedCount > 0) {
          const parts: string[] = [];
          if (savedCount > 0) parts.push(`${savedCount} saved`);
          if (updatedCount > 0) parts.push(`${updatedCount} updated`);
          const summary = parts.join(', ');
          if (opts.manual) setMemoryExtractStatus(`Memory updated: ${summary}.`);
          setNotifications((prev) => [
            {
              id: `mem-${Date.now()}`,
              title: 'Memory updated',
              detail: `${summary} from ${opts.source === 'task' ? 'completed task' : 'conversation'}.`,
              time: formatNowTime(),
              read: false,
              tone: 'tertiary',
            },
            ...prev.slice(0, 6),
          ]);
        } else if (opts.manual) {
          setMemoryExtractStatus('No new lasting facts found in recent chat.');
        }
      } catch (err) {
        if (opts.manual) {
          setMemoryExtractStatus(
            err instanceof Error ? err.message : 'Unable to scan recent chat.'
          );
        }
      } finally {
        if (opts.manual) {
          setExtractingMemories(false);
        }
      }
    },
    [handleAddMemory, handleUpdateMemory]
  );

  extractMemoriesRef.current = handleExtractMemories;

  // Saved Workflows handlers
  const handleSaveWorkflow = useCallback(
    async (payload: {
      name: string;
      description: string;
      steps: WorkflowStep[];
      checkpointCount: number;
    }): Promise<string | null> => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid) return null;
      const cleanName = payload.name.trim().slice(0, 100);
      const cleanDesc = payload.description.trim().slice(0, 600);
      const cleanSteps = payload.steps
        .slice(0, 40)
        .map((s, i) => cleanWorkflowStepForStorage(s, i));
      if (!cleanName || cleanSteps.length === 0) return null;
      const safeCpCount = Math.max(0, Math.min(10, Math.round(payload.checkpointCount || 0)));
      const id = makeDocId('wf');
      if (currentUser.isLocalDev) {
        const entry: SavedWorkflow = {
          id,
          name: cleanName,
          description: cleanDesc,
          steps: cleanSteps,
          checkpointCount: safeCpCount,
          runCount: 0,
          updatedAtMs: Date.now(),
        };
        setWorkflows((prev) => [entry, ...prev].slice(0, 50));
        return id;
      }
      try {
        await setDoc(doc(db, 'users', currentUid, 'workflows', id), {
          ownerId: currentUid,
          name: cleanName,
          description: cleanDesc,
          steps: cleanSteps,
          checkpointCount: safeCpCount,
          runCount: 0,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
        return id;
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `users/${currentUid}/workflows/${id}`);
        return null;
      }
    },
    []
  );

  const handleUpdateWorkflow = useCallback(
    async (
      id: string,
      payload: {
        name: string;
        description: string;
        steps: WorkflowStep[];
        checkpointCount: number;
      }
    ): Promise<string | null> => {
      const currentUser = userRef.current;
      const currentUid = currentUser?.uid;
      if (!currentUid) return 'Sign in first.';
      const cleanName = payload.name.trim().slice(0, 100);
      const cleanDesc = payload.description.trim().slice(0, 600);
      const cleanSteps = payload.steps
        .slice(0, 40)
        .map((s, i) => cleanWorkflowStepForStorage(s, i));
      if (!cleanName || cleanSteps.length === 0) {
        return 'Workflow needs a name and at least one step.';
      }
      const safeCpCount = Math.max(0, Math.min(10, Math.round(payload.checkpointCount || 0)));
      if (currentUser.isLocalDev) {
        setWorkflows((prev) =>
          prev.map((w) =>
            w.id === id
              ? {
                  ...w,
                  name: cleanName,
                  description: cleanDesc,
                  steps: cleanSteps,
                  checkpointCount: safeCpCount,
                  updatedAtMs: Date.now(),
                }
              : w
          )
        );
        return null;
      }
      try {
        await updateDoc(doc(db, 'users', currentUid, 'workflows', id), {
          name: cleanName,
          description: cleanDesc,
          steps: cleanSteps,
          checkpointCount: safeCpCount,
          updatedAt: serverTimestamp(),
        });
        return null;
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${currentUid}/workflows/${id}`);
        return 'Could not update workflow right now.';
      }
    },
    []
  );

  const handleDeleteWorkflow = useCallback(async (id: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    await deleteWorkflowCheckpoints(id);
    if (!currentUid) return;
    if (currentUser.isLocalDev) {
      setWorkflows((prev) => prev.filter((w) => w.id !== id));
      return;
    }
    try {
      await deleteDoc(doc(db, 'users', currentUid, 'workflows', id));
    } catch (error) {
      handleFirestoreError(error, OperationType.DELETE, `users/${currentUid}/workflows/${id}`);
    }
  }, []);

  const handleIncrementWorkflowRun = useCallback(async (id: string) => {
    const currentUser = userRef.current;
    const currentUid = currentUser?.uid;
    if (!currentUid) return;
    const target = workflowsRef.current.find((w) => w.id === id);
    const nextCount = Math.min(1_000_000, (target?.runCount ?? 0) + 1);
    if (currentUser.isLocalDev) {
      setWorkflows((prev) =>
        prev.map((w) =>
          w.id === id ? { ...w, runCount: nextCount, updatedAtMs: Date.now() } : w
        )
      );
      return;
    }
    try {
      await updateDoc(doc(db, 'users', currentUid, 'workflows', id), {
        runCount: nextCount,
        updatedAt: serverTimestamp(),
      });
    } catch (error) {
      handleFirestoreError(error, OperationType.UPDATE, `users/${currentUid}/workflows/${id}`);
    }
  }, []);

  const handleDesktopTaskCompleted = useCallback(
    (summary: { goal: string; outcome: string; stepsSummary: string[] }) => {
      void handleExtractMemories({
        source: 'task',
        taskSummary: summary,
      });
    },
    [handleExtractMemories]
  );

  const maybeAutoExtractFromUserText = useCallback(
    (userText: string, recentOverride?: Array<{ role: string; text: string }>) => {
      if (memoryLearningPausedRef.current) return;
      const trimmed = userText.trim();
      if (trimmed.length >= 40) {
        substantiveTurnCountRef.current += 1;
      }
      const hasSignal = shouldExtractMemoryFromText(trimmed);
      const periodic = trimmed.length >= 40 && substantiveTurnCountRef.current % 4 === 0;
      if (!hasSignal && !periodic) return;
      const exchanges =
        recentOverride ?? [
          ...messagesRef.current.slice(-6).map((m) => ({ role: m.role, text: m.text })),
          { role: 'user', text: trimmed },
        ];
      void handleExtractMemories({ source: 'auto', exchanges });
    },
    [handleExtractMemories]
  );

  const applyJarvisActions = useCallback(
    (actions: JarvisAction[]): string[] => {
      const appliedLabels: string[] = [];

      for (const action of actions) {
        if (action.name === 'add_task') {
          const title = String(action.args.title ?? '').trim();
          const tag = String(action.args.tag ?? 'Today').trim() || 'Today';
          if (title) {
            void handleAddTask(title, tag);
            appliedLabels.push(`Added task: "${title}"`);
          }
        } else if (action.name === 'complete_task') {
          const queryText = String(action.args.titleQuery ?? '').toLowerCase();
          if (queryText) {
            const match = tasksRef.current.find(
              (t) =>
                t.status === 'open' && t.title.toLowerCase().includes(queryText)
            );
            if (match) {
              void handleToggleTask(match.id);
              appliedLabels.push(`Completed "${match.title}"`);
            }
          }
        } else if (action.name === 'defer_open_tasks') {
          handleDeferOpenTasks();
          appliedLabels.push('Open tasks tagged Tomorrow');
        } else if (action.name === 'toggle_focus_shield') {
          const enabled = Boolean(action.args.enabled);
          setFocusShield(enabled);
          void persistSettings(enabled, voiceConfigRef.current);
          appliedLabels.push(`Focus Shield ${enabled ? 'Active' : 'Off'}`);
        } else if (action.name === 'start_focus_timer') {
          const mins = Math.max(
            1,
            Math.min(120, Number(action.args.minutes) || 25)
          );
          setFocusTimerSeconds(mins * 60);
          setFocusTimerRunning(true);
          setFocusShield(true);
          void persistSettings(true, voiceConfigRef.current);
          appliedLabels.push(`Started ${mins}m Deep Focus timer`);
        } else if (action.name === 'open_briefing_tab') {
          const tab = action.args.tab === 'comms' ? 'comms' : 'schedule';
          setBriefingTab(tab);
          appliedLabels.push(`Opened ${tab === 'comms' ? 'Gmail' : 'Schedule'}`);
        } else if (action.name === 'open_review_brief') {
          if (scheduleRef.current.length > 0) {
            setSelectedScheduleItem(scheduleRef.current[0]);
            appliedLabels.push(`Opened ${scheduleRef.current[0].title}`);
          }
        } else if (action.name === 'compose_gmail_draft') {
          const subject = String(action.args.subject ?? 'Draft from Jarvis').trim();
          const body = String(action.args.body ?? '').trim();
          const to = String(action.args.to ?? '').trim();
          const recipientName = String(action.args.recipientName ?? to ?? 'Recipient').trim();
          const threadId = action.args.threadId ? String(action.args.threadId) : undefined;
          if (body) {
            setBriefingTab('comms');
            void saveEmailDraftToGmail(
              {
                to,
                recipientName,
                subject,
                body,
                threadId,
              },
              true
            );
            appliedLabels.push(`Saved Gmail draft: "${subject}"`);
          }
        } else if (action.name === 'create_work_item') {
          const platform: WorkPlatform = sanitizeWorkPlatform(action.args.platform);
          const format = String(action.args.format ?? 'Document').trim();
          const title = String(action.args.title ?? '').trim();
          const content = String(action.args.content ?? '').trim();
          const tags = String(action.args.tags ?? '').trim();
          const status: WorkStatus = sanitizeWorkStatus(action.args.status, 'drafted');
          if (title) {
            void handleCreateWorkItem({
              platform,
              format,
              title,
              content,
              tags,
              status,
            });
            appliedLabels.push(`Created ${platform} item: "${title}"`);
          }
        } else if (action.name === 'update_work_item_status') {
          const q = String(action.args.titleQuery ?? '').toLowerCase();
          const rawStatus = String(action.args.status ?? '').toLowerCase();
          const nextStatus: WorkStatus =
            rawStatus === 'idea' ||
            rawStatus === 'drafted' ||
            rawStatus === 'ready' ||
            rawStatus === 'published'
              ? rawStatus
              : 'ready';
          const match = workItemsRef.current.find((w) =>
            w.title.toLowerCase().includes(q)
          );
          if (match) {
            void handleUpdateWorkItem(match.id, { status: nextStatus });
            appliedLabels.push(`Marked "${match.title}" as ${nextStatus}`);
          }
        } else if (action.name === 'build_website') {
          const prompt = String(action.args.prompt ?? '').trim();
          const title = String(action.args.title ?? '').trim();
          if (prompt) {
            void runWebsiteGeneration({
              mode: 'build',
              prompt,
              titleOverride: title || undefined,
            });
            appliedLabels.push(`Building website: "${title || 'Custom Website'}"`);
          }
        } else if (action.name === 'edit_website') {
          const instruction = String(action.args.instruction ?? '').trim();
          if (instruction) {
            void runWebsiteGeneration({
              mode: 'edit',
              prompt: instruction,
            });
            appliedLabels.push('Editing active website');
          }
        } else if (action.name === 'run_desktop_task') {
          const desktopGoal = String(action.args.goal ?? '').trim().slice(0, 600);
          if (desktopGoal) {
            const normKey = desktopGoal.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
            const now = Date.now();
            const prevKey = lastDesktopTaskRef.current.key;
            const elapsed = now - lastDesktopTaskRef.current.ts;
            const isOverlapping =
              Boolean(normKey && prevKey) &&
              elapsed < 4000 &&
              (normKey === prevKey ||
                (elapsed < 2200 && (normKey.includes(prevKey) || prevKey.includes(normKey))));
            if (isOverlapping) {
              continue;
            }
            lastDesktopTaskRef.current = { key: normKey, ts: now };
            setActiveSection('computer-control');
            setDesktopHandsTask({ goal: desktopGoal, nonce: now + Math.random() });
            if (!document.hidden) {
              window.setTimeout(() => {
                document
                  .getElementById('desktop-hands')
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }, 120);
            }
            appliedLabels.push(`Desktop task: "${desktopGoal.slice(0, 60)}"`);
          }
        } else if (action.name === 'run_saved_workflow') {
          const workflowName = String(action.args.workflowName ?? '').trim();
          const workflowId = action.args.workflowId
            ? String(action.args.workflowId).trim()
            : undefined;
          const match = findMatchingWorkflow(workflowsRef.current, workflowName, workflowId);
          if (match) {
            const now = Date.now();
            const key = `wf:${match.id}`;
            if (
              lastDesktopTaskRef.current.key === key &&
              now - lastDesktopTaskRef.current.ts < 4000
            ) {
              continue;
            }
            lastDesktopTaskRef.current = { key, ts: now };
            setActiveSection('computer-control');
            setDesktopHandsWorkflow({
              workflowId: match.id,
              workflowName: match.name,
              nonce: now + Math.random(),
            });
            if (!document.hidden) {
              window.setTimeout(() => {
                document
                  .getElementById('desktop-hands')
                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }, 120);
            }
            appliedLabels.push(`Running workflow: "${match.name}"`);
          } else if (workflowName) {
            setNotifications((prev) => [
              {
                id: `wf-miss-${Date.now()}`,
                title: 'Workflow not found',
                detail: `No saved workflow matched "${workflowName}".`,
                time: formatNowTime(),
                read: false,
                tone: 'tertiary',
              },
              ...prev.slice(0, 6),
            ]);
          }
        } else if (action.name === 'save_memory') {
          const rawContent = sanitizeMemoryContent(action.args.content);
          const category = sanitizeMemoryCategory(action.args.category);
          const pinned = Boolean(action.args.pinned);
          if (
            rawContent &&
            !containsSensitiveSecret(rawContent) &&
            !containsPromptInjection(rawContent)
          ) {
            void handleAddMemory(category, rawContent, pinned, 'manual');
            appliedLabels.push(`Remembered: "${rawContent.slice(0, 60)}"`);
          }
        } else if (action.name === 'forget_memory') {
          const q = normalizeMemoryKey(String(action.args.query ?? ''));
          if (q) {
            let match = memoriesRef.current.find((m) => {
              const mk = normalizeMemoryKey(m.content);
              return mk === q || mk.includes(q) || q.includes(mk);
            });
            if (!match) {
              const qTokens = new Set(q.split(' ').filter((t) => t.length >= 2));
              let bestScore = 0;
              for (const m of memoriesRef.current) {
                const mTokens = normalizeMemoryKey(m.content).split(' ');
                let hits = 0;
                for (const t of mTokens) {
                  if (qTokens.has(t)) hits += 1;
                }
                const score = qTokens.size > 0 ? hits / qTokens.size : 0;
                if (score > bestScore && score >= 0.5) {
                  bestScore = score;
                  match = m;
                }
              }
            }
            if (match) {
              void handleDeleteMemory(match.id);
              appliedLabels.push(`Forgot: "${match.content.slice(0, 60)}"`);
            }
          }
        } else if (action.name === 'stop_desktop_task') {
          const reason = String(action.args.reason ?? 'Stopped by user.').slice(0, 200);
          const taskId =
            typeof action.args.taskId === 'string' ? action.args.taskId : activeDesktopTaskIdRef.current ?? undefined;
          setDesktopControlSignal({
            type: 'stop',
            taskId,
            runId: typeof action.args.runId === 'string' ? action.args.runId : undefined,
            reason,
            nonce: Date.now() + Math.random(),
          });
          appliedLabels.push('Stopping Desktop Hands task');
        } else if (action.name === 'pause_desktop_task') {
          const reason = String(action.args.reason ?? 'Paused by user.').slice(0, 200);
          const taskId =
            typeof action.args.taskId === 'string' ? action.args.taskId : activeDesktopTaskIdRef.current ?? undefined;
          setDesktopControlSignal({
            type: 'pause',
            taskId,
            runId: typeof action.args.runId === 'string' ? action.args.runId : undefined,
            reason,
            nonce: Date.now() + Math.random(),
          });
          appliedLabels.push('Pausing Desktop Hands task');
        } else if (action.name === 'resume_desktop_task') {
          const taskId =
            typeof action.args.taskId === 'string' ? action.args.taskId : activeDesktopTaskIdRef.current ?? undefined;
          setDesktopControlSignal({
            type: 'resume',
            taskId,
            runId: typeof action.args.runId === 'string' ? action.args.runId : undefined,
            nonce: Date.now() + Math.random(),
          });
          appliedLabels.push('Resuming Desktop Hands task');
        } else if (action.name === 'stop_all_tasks') {
          const reason = String(action.args.reason ?? 'Emergency stop requested.').slice(0, 200);
          setDesktopControlSignal({
            type: 'stop',
            reason,
            nonce: Date.now() + Math.random(),
          });
          void fetch('/api/jarvis/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              intent: 'stop_all_tasks',
              source: 'voice',
              reason,
              bridgeConnected: bridgeConnectedRef.current,
            }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              if (Array.isArray(d?.tasks)) setUnifiedTasks(d.tasks);
            })
            .catch(() => {});
          appliedLabels.push('Stopped all active tasks');
        } else if (
          action.name === 'stop_current_task' ||
          action.name === 'get_task_status' ||
          action.name === 'list_active_tasks'
        ) {
          void fetch('/api/jarvis/control', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              intent: action.name,
              source: 'voice',
              taskId: typeof action.args.taskId === 'string' ? action.args.taskId : undefined,
              reason: typeof action.args.reason === 'string' ? action.args.reason : undefined,
              bridgeConnected: bridgeConnectedRef.current,
            }),
          })
            .then((r) => (r.ok ? r.json() : null))
            .then((d) => {
              if (Array.isArray(d?.tasks)) setUnifiedTasks(d.tasks);
              if (action.name === 'stop_current_task' && Array.isArray(d?.actions)) {
                const stopDesk = d.actions.find(
                  (a: { name?: string }) => a?.name === 'stop_desktop_task'
                );
                if (stopDesk) {
                  setDesktopControlSignal({
                    type: 'stop',
                    taskId:
                      typeof stopDesk.args?.taskId === 'string'
                        ? stopDesk.args.taskId
                        : undefined,
                    reason:
                      typeof stopDesk.args?.reason === 'string'
                        ? stopDesk.args.reason
                        : 'Stopped by user.',
                    nonce: Date.now() + Math.random(),
                  });
                }
              }
            })
            .catch(() => {});
          appliedLabels.push(
            action.name === 'stop_current_task'
              ? 'Stopping current task'
              : 'Checked active tasks'
          );
        }
      }

      return appliedLabels;
    },
    [
      handleAddMemory,
      handleAddTask,
      handleCreateWorkItem,
      handleDeferOpenTasks,
      handleDeleteMemory,
      handleToggleTask,
      handleUpdateWorkItem,
      persistSettings,
      runWebsiteGeneration,
      saveEmailDraftToGmail,
    ]
  );

  const getWorkspaceContext = useCallback(() => {
    const activeSite =
      websitesRef.current.find((w) => w.id === activeWebsiteIdRef.current) ??
      websitesRef.current[0] ??
      null;

    return {
      userName: userRef.current?.displayName || 'User',
      focusShield: focusShieldRef.current,
      captureMode: voiceConfigRef.current.captureMode,
      location: {
        city: locationPrefsRef.current.defaultCity,
        timezone: locationPrefsRef.current.defaultTimezone,
      },
      activeWebsite: activeSite
        ? { id: activeSite.id, title: activeSite.title }
        : null,
      schedule: scheduleRef.current.map((s) => ({
        time: s.time,
        title: s.title,
        subtitle: s.subtitle,
      })),
      comms: commsRef.current.slice(0, 6).map((c) => ({
        sender: c.sender,
        senderEmail: c.senderEmail,
        subject: c.subject,
        threadId: c.threadId,
        timestamp: c.timestamp,
        unread: c.unread,
        message: c.message,
      })),
      tasks: tasksRef.current.map((t) => ({
        title: t.title,
        status: t.status,
        tag: t.tag,
      })),
      workItems: workItemsRef.current.slice(0, 10).map((w) => ({
        platform: w.platform,
        format: w.format,
        title: w.title,
        status: w.status,
      })),
      memories: formatMemoriesForPrompt(memoriesRef.current),
      savedWorkflows: workflowsRef.current.slice(0, 30).map((w) => ({
        id: w.id,
        name: w.name,
        description: w.description,
        stepCount: w.steps.length,
      })),
      bridgeConnected: bridgeConnectedRef.current,
    };
  }, []);

  const refreshUnifiedTasks = useCallback(async () => {
    if (needsAuth || userRef.current?.isLocalDev) return;
    try {
      const headers = await getWebAuthHeaders();
      const res = await fetch('/api/jarvis/tasks', {
        cache: 'no-store',
        credentials: 'include',
        headers,
      });
      if (!res.ok) return;
      const data = await res.json();
      if (Array.isArray(data?.tasks)) {
        setUnifiedTasks(data.tasks);
      }
      if (
        typeof data?.recovery?.interruptedCount === 'number' &&
        data.recovery.interruptedCount > 0 &&
        !interruptedNoticeDismissed
      ) {
        setInterruptedNoticeCount(data.recovery.interruptedCount);
      }
    } catch {
      // Ignore transient offline polls
    }
  }, [interruptedNoticeDismissed, needsAuth]);

  useEffect(() => {
    if (!needsAuth && !user?.isLocalDev) {
      void refreshUnifiedTasks();
    }
  }, [refreshUnifiedTasks, needsAuth, user?.uid, user?.isLocalDev]);

  useEffect(() => {
    if (needsAuth || user?.isLocalDev) return;
    const intervalMs = unifiedTasks.length > 0 ? 4000 : 25000;
    const timer = window.setInterval(() => {
      if (!document.hidden) void refreshUnifiedTasks();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [unifiedTasks.length, refreshUnifiedTasks, needsAuth, user?.isLocalDev]);

  const handleBridgeConnectionChange = useCallback((connected: boolean) => {
    bridgeConnectedRef.current = connected;
    setBridgeConnected(connected);
  }, []);

  const handleDesktopTaskLifecycleEvent = useCallback(
    (ev: DesktopTaskLifecycleEvent) => {
      const targetId = ev.taskId || activeDesktopTaskIdRef.current;
      if (ev.type === 'started') {
        void getWebAuthHeaders({ 'Content-Type': 'application/json' })
          .then((headers) =>
            fetch('/api/jarvis/tasks', {
              method: 'POST',
              credentials: 'include',
              headers,
              body: JSON.stringify({
                name: ev.name || 'Desktop Hands task',
                module: 'desktop-hands',
                capabilityId: 'desktop.dispatch_goal',
                state: 'running',
                stage: ev.stage,
                progressPct: ev.progressPct ?? 12,
                cancellable: true,
                idempotent: false,
                requiresExternalAck: true,
                externalRefId: ev.externalRefId,
                source: 'ui',
              }),
            })
          )
          .then((r) => (r.ok ? r.json() : null))
          .then((d) => {
            if (d?.task?.id) {
              activeDesktopTaskIdRef.current = d.task.id;
            }
            void refreshUnifiedTasks();
          })
          .catch(() => {});
        return;
      }
      if (!targetId) return;

      if (ev.type === 'progress' || ev.type === 'waiting_for_approval') {
        void getWebAuthHeaders({ 'Content-Type': 'application/json' })
          .then((headers) =>
            fetch(`/api/jarvis/tasks/${encodeURIComponent(targetId)}/progress`, {
              method: 'POST',
              credentials: 'include',
              headers,
              body: JSON.stringify({
                state: ev.type === 'waiting_for_approval' ? 'waiting_for_approval' : 'running',
                stage: ev.stage,
                progressPct: ev.progressPct,
                externalRefId: ev.externalRefId,
                approvalPrompt: ev.approvalPrompt ?? null,
              }),
            })
          )
          .then(() => refreshUnifiedTasks())
          .catch(() => {});
      } else if (ev.type === 'paused') {
        void getWebAuthHeaders({ 'Content-Type': 'application/json' })
          .then((headers) =>
            fetch(`/api/jarvis/tasks/${encodeURIComponent(targetId)}/pause`, {
              method: 'POST',
              credentials: 'include',
              headers,
              body: JSON.stringify({ reason: ev.stage }),
            })
          )
          .then(() => refreshUnifiedTasks())
          .catch(() => {});
      } else if (ev.type === 'resumed') {
        void getWebAuthHeaders()
          .then((headers) =>
            fetch(`/api/jarvis/tasks/${encodeURIComponent(targetId)}/resume`, {
              method: 'POST',
              credentials: 'include',
              headers,
            })
          )
          .then(() => refreshUnifiedTasks())
          .catch(() => {});
      } else if (ev.type === 'cancelled') {
        void getWebAuthHeaders({ 'Content-Type': 'application/json' })
          .then((headers) =>
            fetch(`/api/jarvis/tasks/${encodeURIComponent(targetId)}/confirm-state`, {
              method: 'POST',
              credentials: 'include',
              headers,
              body: JSON.stringify({
                state: 'cancelled',
                message: ev.message || 'Cancellation confirmed.',
              }),
            })
          )
          .then(() => {
            if (activeDesktopTaskIdRef.current === targetId) {
              activeDesktopTaskIdRef.current = null;
            }
            void refreshUnifiedTasks();
          })
          .catch(() => {});
      } else if (ev.type === 'cancel_failed') {
        void getWebAuthHeaders({ 'Content-Type': 'application/json' })
          .then((headers) =>
            fetch(`/api/jarvis/tasks/${encodeURIComponent(targetId)}/progress`, {
              method: 'POST',
              credentials: 'include',
              headers,
              body: JSON.stringify({
                stage: ev.stage || 'Cancellation could not be confirmed by bridge',
              }),
            })
          )
          .then(() => refreshUnifiedTasks())
          .catch(() => {});
      } else if (ev.type === 'completed' || ev.type === 'failed' || ev.type === 'timed_out') {
        void getWebAuthHeaders({ 'Content-Type': 'application/json' })
          .then((headers) =>
            fetch(`/api/jarvis/tasks/${encodeURIComponent(targetId)}/confirm-state`, {
              method: 'POST',
              credentials: 'include',
              headers,
              body: JSON.stringify({
                state: ev.type,
                message: ev.message || ev.stage,
                quarantined: ev.quarantined,
              }),
            })
          )
          .then(() => {
            if (activeDesktopTaskIdRef.current === targetId) {
              activeDesktopTaskIdRef.current = null;
            }
            void refreshUnifiedTasks();
          })
          .catch(() => {});
      }
    },
    [refreshUnifiedTasks]
  );

  const handleTaskBarCancel = useCallback(
    async (task: JarvisTaskRecord) => {
      setBusyTaskIds((prev) => new Set(prev).add(task.id));
      try {
        const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
        await fetch(`/api/jarvis/tasks/${encodeURIComponent(task.id)}/cancel`, {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ reason: 'Cancelled from task status bar.' }),
        });
        if (task.module === 'desktop-hands') {
          setDesktopControlSignal({
            type: 'stop',
            taskId: task.id,
            runId: task.externalRefId,
            reason: 'Cancelled from task status bar.',
            nonce: Date.now() + Math.random(),
          });
        }
        await refreshUnifiedTasks();
      } finally {
        setBusyTaskIds((prev) => {
          const next = new Set(prev);
          next.delete(task.id);
          return next;
        });
      }
    },
    [refreshUnifiedTasks]
  );

  const handleTaskBarPause = useCallback(
    async (task: JarvisTaskRecord) => {
      setBusyTaskIds((prev) => new Set(prev).add(task.id));
      try {
        const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
        await fetch(`/api/jarvis/tasks/${encodeURIComponent(task.id)}/pause`, {
          method: 'POST',
          credentials: 'include',
          headers,
          body: JSON.stringify({ reason: 'Paused from task status bar.' }),
        });
        if (task.module === 'desktop-hands') {
          setDesktopControlSignal({
            type: 'pause',
            taskId: task.id,
            runId: task.externalRefId,
            nonce: Date.now() + Math.random(),
          });
        }
        await refreshUnifiedTasks();
      } finally {
        setBusyTaskIds((prev) => {
          const next = new Set(prev);
          next.delete(task.id);
          return next;
        });
      }
    },
    [refreshUnifiedTasks]
  );

  const handleTaskBarResume = useCallback(
    async (task: JarvisTaskRecord) => {
      setBusyTaskIds((prev) => new Set(prev).add(task.id));
      try {
        const headers = await getWebAuthHeaders();
        await fetch(`/api/jarvis/tasks/${encodeURIComponent(task.id)}/resume`, {
          method: 'POST',
          credentials: 'include',
          headers,
        });
        if (task.module === 'desktop-hands') {
          setDesktopControlSignal({
            type: 'resume',
            taskId: task.id,
            runId: task.externalRefId,
            nonce: Date.now() + Math.random(),
          });
        }
        await refreshUnifiedTasks();
      } finally {
        setBusyTaskIds((prev) => {
          const next = new Set(prev);
          next.delete(task.id);
          return next;
        });
      }
    },
    [refreshUnifiedTasks]
  );

  const handleTaskBarStopAll = useCallback(async () => {
    setDesktopControlSignal({
      type: 'stop',
      reason: 'Stop all tasks requested.',
      nonce: Date.now() + Math.random(),
    });
    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const res = await fetch('/api/jarvis/tasks/cancel-all', {
        method: 'POST',
        credentials: 'include',
        headers,
        body: JSON.stringify({
          reason: 'Stop all tasks requested from task status bar.',
          bridgeConnected: bridgeConnectedRef.current,
        }),
      });
      const data = await res.json().catch(() => null);
      if (Array.isArray(data?.tasks)) setUnifiedTasks(data.tasks);
    } finally {
      await refreshUnifiedTasks();
    }
  }, [refreshUnifiedTasks]);

  const activeLanguage = getLanguageOption(voiceConfig.language);
  const activePersona = getPersonaOption(voiceConfig.persona);

  // Pre-warm browser speechSynthesis voice list for accurate male/female fallback voices
  useEffect(() => {
    if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
      window.speechSynthesis.getVoices();
    }
  }, []);

  const {
    liveStatus,
    liveUserDraft,
    liveAssistantDraft,
    screenSharing,
    screenStream,
    startWakeListener,
    stopWakeListener,
    startLiveSession,
    stopLiveSession,
    startScreenWatch,
    stopScreenWatch,
  } = useJarvisLive({
    persona: voiceConfig.persona,
    voiceName: voiceConfig.voiceName,
    language: voiceConfig.language,
    speechLang: activeLanguage.speechLang,
    humorStyle: voiceConfig.humorStyle,
    customVoiceStyle: voiceConfig.customVoiceStyle,
    customGreeting: voiceConfig.customGreeting,
    userName: user?.displayName || undefined,
    wakeWordEnabled: voiceConfig.captureMode === 'Wake "Jarvis"',
    liveVoiceSupported: aiHealth.liveVoiceSupported,
    geminiStatus: aiHealth.geminiStatus,
    onGeminiKeyRequired: () => {
      setApiKeysModalOpen(true);
    },
    getWorkspaceContext,
    onAction: (action) => {
      applyJarvisActions([action]);
    },
    onMistake: (caught) => {
      if (!caught.issue.trim()) return;
      const entry: DocumentMistake = {
        id: makeDocId('mistake'),
        documentContext: caught.documentContext || 'Shared Screen',
        issue: caught.issue.trim(),
        severity: caught.severity,
        suggestedFix: caught.suggestedFix.trim(),
        timestamp: formatNowTime(),
        source: 'live-screen',
      };
      setMistakes((prev) => {
        const duplicate = prev.some(
          (m) => m.issue.toLowerCase() === entry.issue.toLowerCase()
        );
        if (duplicate) return prev;
        return [entry, ...prev.slice(0, 24)];
      });
      setNotifications((prev) => [
        {
          id: `doc-${entry.id}`,
          title: `Document mistake caught`,
          detail: entry.issue,
          time: entry.timestamp,
          read: false,
          tone: entry.severity === 'high' ? 'tertiary' : 'primary',
        },
        ...prev.slice(0, 6),
      ]);
    },
    onSearchSources: ({ sources, groundedAt }) => {
      const clean = sanitizeSearchCitations(sources);
      if (clean.length > 0 || groundedAt) {
        pendingLiveSourcesRef.current = {
          sources: clean,
          groundedAt,
          at: Date.now(),
        };
      }
    },
    onTurnTranscript: (role, text) => {
      let attachedSources: SearchCitation[] | undefined;
      let attachedGroundedAt: string | undefined;
      if (role === 'assistant' && pendingLiveSourcesRef.current) {
        if (Date.now() - pendingLiveSourcesRef.current.at < 45_000) {
          attachedSources = pendingLiveSourcesRef.current.sources;
          attachedGroundedAt = pendingLiveSourcesRef.current.groundedAt;
        }
        pendingLiveSourcesRef.current = null;
      }
      void saveMessageToCloud({
        role,
        source: role === 'user' ? 'voice' : 'text',
        timestamp: formatNowTime(),
        text,
        sources: attachedSources && attachedSources.length > 0 ? attachedSources : undefined,
        groundedAt: attachedGroundedAt,
      });
      if (role === 'user') {
        maybeAutoExtractFromUserText(text);
      }
    },
    onError: (msg) => {
      setErrorMessage(msg);
    },
  });
  liveStatusRef.current = liveStatus;
  stopActiveAudioAndLiveRef.current = () => {
    stopSpeaking();
    stopWakeListener();
    stopLiveSession(false);
  };

  const handleInspectFile = useCallback(async (file: File) => {
    setInspectingDoc(true);
    setScanError(null);
    setLastScanSummary(null);

    try {
      const fileName = file.name || 'pasted-screenshot.png';
      const isTextDoc =
        file.type.startsWith('text/') ||
        file.type === 'application/json' ||
        /\.(txt|md|csv|json|ts|tsx|js)$/i.test(fileName);

      let payload: Record<string, string>;
      if (isTextDoc) {
        const textContent = await file.text();
        payload = { fileName, textContent };
      } else {
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => {
            const result = typeof reader.result === 'string' ? reader.result : '';
            const base64 = result.split(',')[1] || '';
            if (!base64) reject(new Error('Could not read file contents.'));
            else resolve(base64);
          };
          reader.onerror = () => reject(new Error('Failed to read file.'));
          reader.readAsDataURL(file);
        });
        payload = {
          fileName,
          mimeType: file.type || 'image/png',
          dataBase64,
        };
      }

      const res = await fetch('/api/jarvis/inspect-document', {
        method: 'POST',
        headers: await getWebAuthHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'include',
        body: JSON.stringify(payload),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Document inspection failed.');
      }

      const detected: DocumentMistake[] = Array.isArray(data.mistakes)
        ? data.mistakes
            .filter((m: { issue?: string }) => Boolean(m?.issue?.trim()))
            .map(
              (m: {
                issue: string;
                severity?: 'high' | 'medium' | 'low';
                location?: string;
                suggestedFix?: string;
              }) => ({
                id: makeDocId('scan'),
                documentContext: String(data.documentContext || fileName),
                issue: m.issue.trim(),
                severity:
                  m.severity === 'high' || m.severity === 'low'
                    ? m.severity
                    : 'medium',
                location: m.location?.trim() || undefined,
                suggestedFix: String(m.suggestedFix ?? '').trim(),
                timestamp: formatNowTime(),
                source: 'document-scan' as const,
              })
            )
        : [];

      if (detected.length > 0) {
        setMistakes((prev) => [...detected, ...prev].slice(0, 30));
      }

      const summaryText =
        data.summary ||
        (detected.length === 0
          ? `No mistakes found in ${fileName}.`
          : `Found ${detected.length} issue(s) in ${fileName}.`);
      setLastScanSummary(summaryText);

      if (
        detected.length > 0 &&
        voiceConfigRef.current.spokenReplies &&
        liveStatus !== 'live'
      ) {
        void speakMessage({
          id: makeDocId('scan-tts'),
          role: 'assistant',
          timestamp: formatNowTime(),
          text: `I caught ${detected.length} ${detected.length === 1 ? 'mistake' : 'mistakes'} in ${data.documentContext || fileName}. ${detected[0].issue}`,
        });
      }
    } catch (err) {
      setScanError(
        err instanceof Error ? err.message : 'Unable to inspect document.'
      );
    } finally {
      setInspectingDoc(false);
    }
  }, [liveStatus, speakMessage]);

  const handleLogin = async () => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    setAuthNotice(null);
    setPopupBlocked(false);
    try {
      const result = await googleSignIn();
      if (result) {
        const appUser: AppUser = {
          uid: result.user.uid,
          displayName: result.user.displayName,
          email: result.user.email,
          emailVerified: result.user.emailVerified,
          providerIds: (result.user.providerData ?? []).map((p) => p.providerId).filter(Boolean),
        };
        transitionAuthenticatedUid(appUser.uid, { preserveFreshAccessToken: true });
        setUser(appUser);
        setAccessToken(result.accessToken);
        setScheduleError(null);
        setCommsError(null);
        if (!result.user.emailVerified) {
          setPendingVerificationEmail(result.user.email || 'your email address');
          setNeedsAuth(true);
        } else {
          setPendingVerificationEmail(null);
          setVerificationNotice(null);
          setNeedsAuth(false);
          void refreshAccountLifecycle(appUser);
        }
      }
    } catch (err: unknown) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      const rawMessage = err instanceof Error ? err.message : '';
      let msg: string;

      if (code === 'auth/popup-blocked') {
        setPopupBlocked(true);
        msg =
          'Your browser blocked the Google sign-in pop-up. Allow pop-ups for this site, open the app in a new tab, or use full-page redirect sign-in.';
      } else if (
        code === 'auth/popup-closed-by-user' ||
        code === 'auth/cancelled-popup-request'
      ) {
        msg = 'Google sign-in was cancelled. Click Sign in with Google when ready.';
      } else if (code === 'auth/unauthorized-domain') {
        const host =
          typeof window !== 'undefined' ? window.location.host : 'this domain';
        msg = `Domain "${host}" is not authorized in Firebase Auth. Open http://localhost:3000 or add it in Firebase Console → Authentication → Settings → Authorized domains.`;
      } else if (code === 'auth/operation-not-allowed') {
        msg =
          'Google Sign-In is not enabled for this Firebase project. Enable Google in Firebase Console → Authentication → Sign-in method.';
      } else if (code === 'auth/network-request-failed') {
        msg =
          'Network error connecting to Google/Firebase Auth. Check your connection and try again.';
      } else if (code === 'auth/internal-error') {
        msg =
          'Google sign-in encountered a browser/origin error (auth/internal-error). Ensure you are on http://localhost:3000 and third-party popups are permitted.';
      } else {
        msg =
          rawMessage ||
          `Unable to complete Google sign-in${code ? ` (${code})` : ''}. Please try again.`;
      }

      setAuthNotice(msg);
      if (!needsAuth) {
        setScheduleError(msg);
        setCommsError(msg);
      }
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleLoginRedirect = async () => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    setAuthNotice(null);
    setPopupBlocked(false);
    try {
      await googleSignInRedirect();
    } catch (err: unknown) {
      const msg =
        err instanceof Error
          ? err.message
          : 'Unable to start Google redirect sign-in.';
      setAuthNotice(msg);
      setIsLoggingIn(false);
    }
  };

  const handleEnterOfflineLocalMode = () => {
    if (!isLocalDevAvailable()) return;
    transitionAuthenticatedUid(MOCK_LOCAL_USER.uid);
    const saved = loadLocalDevWorkspace();
    setAuthNotice(null);
    setFocusShield(saved.focusShield);
    setMemoryLearningPaused(Boolean(saved.memoryLearningPaused));
    const localLoc = sanitizeLocationPrefs({
      defaultCity: saved.defaultCity,
      defaultTimezone: saved.defaultTimezone,
    });
    setLocationPrefs(localLoc);
    locationPrefsRef.current = localLoc;
    setVoiceConfig(saved.voiceConfig);
    setTasks(saved.tasks);
    setMessages(saved.messages);
    setWorkItems(saved.workItems);
    setMediaAssets(saved.mediaAssets ?? []);
    setWebsites(saved.websites);
    setMemories(saved.memories ?? []);
    setWorkflows(saved.workflows ?? []);
    setUser(MOCK_LOCAL_USER);
    setAccessToken(null);
    setNeedsAuth(false);
    setIsCheckingAuth(false);
  };

  const formatEmailAuthError = (err: unknown, fallback: string): string => {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code)
        : '';
    if (code === 'auth/operation-not-allowed') {
      return 'Email/Password sign-in is not yet enabled in Firebase Console. Enable it under Authentication → Sign-in method, or use Google Sign-In.';
    }
    if (code === 'auth/email-already-in-use') {
      return 'An account with this email already exists. Try signing in or resetting your password.';
    }
    if (code === 'auth/invalid-credential' || code === 'auth/wrong-password' || code === 'auth/user-not-found') {
      return 'Invalid email or password.';
    }
    if (code === 'auth/weak-password') {
      return 'Password is too weak. Use at least 6 characters.';
    }
    if (code === 'auth/too-many-requests') {
      return 'Too many attempts. Please wait a moment and try again.';
    }
    if (code === 'auth/network-request-failed') {
      return 'Network error connecting to Firebase Auth. Check your connection and try again.';
    }
    return err instanceof Error && err.message ? err.message : fallback;
  };

  const handleEmailSignIn = async (email: string, password: string) => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    setAuthNotice(null);
    setPopupBlocked(false);
    try {
      const signedIn = await emailSignIn(email, password);
      const appUser: AppUser = {
        uid: signedIn.uid,
        displayName: signedIn.displayName,
        email: signedIn.email,
        emailVerified: signedIn.emailVerified,
        providerIds: (signedIn.providerData ?? []).map((p) => p.providerId).filter(Boolean),
      };
      transitionAuthenticatedUid(appUser.uid);
      setUser(appUser);
      setAccessToken(null);
      if (!signedIn.emailVerified) {
        setPendingVerificationEmail(signedIn.email || email);
        setVerificationNotice('Please verify your email address before opening your workspace.');
        setNeedsAuth(true);
      } else {
        setPendingVerificationEmail(null);
        setVerificationNotice(null);
        setNeedsAuth(false);
        void refreshAccountLifecycle(appUser);
      }
    } catch (err: unknown) {
      setAuthNotice(formatEmailAuthError(err, 'Unable to sign in with email and password.'));
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleEmailSignUp = async (email: string, password: string, displayName: string) => {
    if (isLoggingIn) return;
    setIsLoggingIn(true);
    setAuthNotice(null);
    setPopupBlocked(false);
    try {
      const { user: created, verificationSent } = await emailSignUp(email, password, displayName);
      const appUser: AppUser = {
        uid: created.uid,
        displayName: created.displayName || displayName || null,
        email: created.email,
        emailVerified: created.emailVerified,
        providerIds: (created.providerData ?? []).map((p) => p.providerId).filter(Boolean),
      };
      transitionAuthenticatedUid(appUser.uid);
      setUser(appUser);
      setAccessToken(null);
      setPendingVerificationEmail(created.email || email);
      setVerificationNotice(
        verificationSent
          ? 'Verification email sent. Check your inbox and spam folder, then click "I\'ve verified — continue".'
          : 'Account created, but we could not send the verification email automatically. Click "Resend verification email" below.'
      );
      setNeedsAuth(true);
    } catch (err: unknown) {
      setAuthNotice(formatEmailAuthError(err, 'Unable to create account.'));
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handlePasswordReset = async (email: string): Promise<string> => {
    setAuthNotice(null);
    try {
      await requestPasswordReset(email);
      return 'If an account exists for that email address, a password reset link has been sent.';
    } catch (err: unknown) {
      setAuthNotice(formatEmailAuthError(err, 'Unable to send password reset email.'));
      return 'Could not process the password reset request right now. Please try again.';
    }
  };

  const handleResendVerification = async () => {
    if (verificationBusy) return;
    setVerificationBusy(true);
    setVerificationNotice(null);
    try {
      await sendVerificationEmailToCurrentUser();
      setVerificationNotice('Verification email sent again. Check your inbox and spam folder.');
    } catch (err: unknown) {
      setVerificationNotice(formatEmailAuthError(err, 'Unable to resend verification email right now.'));
    } finally {
      setVerificationBusy(false);
    }
  };

  const handleCheckVerification = async () => {
    if (verificationBusy) return;
    setVerificationBusy(true);
    setVerificationNotice(null);
    try {
      const refreshed = await reloadCurrentAuthUser();
      if (!refreshed) {
        setPendingVerificationEmail(null);
        setNeedsAuth(true);
        return;
      }
      if (!refreshed.emailVerified) {
        setVerificationNotice('Your email is still not verified yet. Open the link in your email and try again.');
        return;
      }
      const appUser: AppUser = {
        uid: refreshed.uid,
        displayName: refreshed.displayName,
        email: refreshed.email,
        emailVerified: true,
        providerIds: (refreshed.providerData ?? []).map((p) => p.providerId).filter(Boolean),
      };
      transitionAuthenticatedUid(appUser.uid);
      setUser(appUser);
      setPendingVerificationEmail(null);
      setVerificationNotice(null);
      setNeedsAuth(false);
      void refreshAccountLifecycle(appUser);
      void getWebAuthHeaders()
        .then((headers) =>
          fetch('/api/providers/status', { cache: 'no-store', credentials: 'include', headers })
        )
        .then((r) => (r.ok ? r.json() : null))
        .then((pData) => {
          if (pData && typeof pData.aiConfigured === 'boolean') {
            setProvidersStatus(pData as PublicProvidersStatus);
          }
        })
        .catch(() => {});
    } catch (err: unknown) {
      setVerificationNotice(formatEmailAuthError(err, 'Could not refresh verification status.'));
    } finally {
      setVerificationBusy(false);
    }
  };

  const handleLinkGoogleAccount = async (): Promise<string | null> => {
    const result = await linkGoogleAccountToCurrentUser();
    if (result.accessToken) {
      setAccessToken(result.accessToken);
    }
    const appUser: AppUser = {
      uid: result.user.uid,
      displayName: result.user.displayName,
      email: result.user.email,
      emailVerified: result.user.emailVerified,
      providerIds: (result.user.providerData ?? []).map((p) => p.providerId).filter(Boolean),
    };
    setUser(appUser);
    await refreshAccountLifecycle(appUser);
    return 'Google account linked to your Jarvis workspace.';
  };

  const handleSettingsPasswordReset = async (): Promise<string | null> => {
    const email = userRef.current?.email;
    if (!email) throw new Error('No email address is attached to this account.');
    await requestPasswordReset(email);
    return 'If an account exists for that email address, a password reset link has been sent.';
  };

  const resetSignedOutWorkspaceState = () => {
    previousAuthUidRef.current = null;
    clearWorkspaceUserState();
    setUser(null);
    setAccessToken(null);
    setPendingVerificationEmail(null);
    setVerificationNotice(null);
    setNeedsAuth(true);
  };

  const handleDeleteAccount = async (params: {
    reauthMethod: 'google' | 'password';
    password?: string;
    confirmPhrase: string;
  }): Promise<AccountDeleteOutcome> => {
    const targetUid = userRef.current?.uid;
    if (!targetUid || userRef.current?.isLocalDev) {
      return { ok: false, error: 'Account deletion is only available for signed-in cloud accounts.' };
    }
    const freshToken = await reauthenticateCurrentUser({
      method: params.reauthMethod,
      password: params.password,
    });
    const res = await fetch('/api/account/delete', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${freshToken}`,
      },
      body: JSON.stringify({ confirmPhrase: params.confirmPhrase }),
    });
    const payload = (await res.json().catch(() => null)) as {
      ok?: boolean;
      error?: string;
      steps?: AccountDeleteOutcome['steps'];
    } | null;

    const serverSteps = Array.isArray(payload?.steps) ? payload.steps : [];
    if (!res.ok || !payload?.ok) {
      return {
        ok: false,
        error:
          payload?.error ||
          'Server cleanup did not complete. Your Firebase account was retained so you can retry safely.',
        steps: serverSteps,
      };
    }

    try {
      await deleteClientFirestoreAndStorageData(targetUid);
    } catch (err: unknown) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? `Cloud document cleanup failed: ${err.message}. Your Firebase account was retained so you can retry.`
            : 'Cloud document cleanup failed. Your Firebase account was retained so you can retry.',
        steps: [
          ...serverSteps,
          { step: 'firestore_storage', status: 'failed', detail: 'Retry required' },
        ],
      };
    }

    const withCloudSteps: NonNullable<AccountDeleteOutcome['steps']> = [
      ...serverSteps,
      { step: 'firestore_storage', status: 'completed' },
    ];

    try {
      await deleteCurrentFirebaseUser();
    } catch (err: unknown) {
      return {
        ok: false,
        error:
          err instanceof Error
            ? `Could not delete Firebase Auth account: ${err.message}. Please retry.`
            : 'Could not delete Firebase Auth account. Please retry.',
        steps: [
          ...withCloudSteps,
          { step: 'firebase_auth', status: 'failed', detail: 'Retry required' },
        ],
      };
    }

    stopSpeaking();
    stopWakeListener();
    stopLiveSession(false);
    clearAccessToken();
    clearCachedMemoryData(targetUid);
    clearCachedLocationPrefs(targetUid);
    clearWebAccountDeletionPreferences(targetUid);
    setSidebarCollapsed(false);
    resetSignedOutWorkspaceState();
    setAuthNotice('Your account and associated workspace data have been permanently deleted.');
    return {
      ok: true,
      steps: [...withCloudSteps, { step: 'firebase_auth', status: 'completed' }],
    };
  };

  const handleSignOut = async () => {
    stopSpeaking();
    stopWakeListener();
    stopLiveSession(false);
    await logout();
    resetSignedOutWorkspaceState();
  };

  const handleToggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem('jarvis_sidebar_collapsed', next ? '1' : '0');
      } catch {
        // ignore storage restrictions
      }
      return next;
    });
  }, []);

  const handleSelectSection = (section: NavSection) => {
    setActiveSection(section);
    setMobileMenuOpen(false);
    if (section === 'computer-control') {
      setHandsExpandNonce((n) => n + 1);
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSpeakHandsLine = useCallback(
    (text: string) => {
      if (!text.trim()) return;
      if (liveStatusRef.current === 'live' || liveStatusRef.current === 'connecting') return;
      void speakMessage({
        id: makeDocId('hands-tts'),
        role: 'assistant',
        timestamp: formatNowTime(),
        text: text.trim().slice(0, 400),
      });
    },
    [speakMessage]
  );

  const handleHandsNotify = useCallback(
    (title: string, detail: string, tone: 'primary' | 'secondary' | 'tertiary' = 'primary') => {
      setNotifications((prev) => [
        {
          id: `hands-${Date.now()}`,
          title,
          detail,
          time: formatNowTime(),
          read: false,
          tone,
        },
        ...prev.slice(0, 6),
      ]);
    },
    []
  );

  const chatInFlightRef = useRef(false);
  const draftReplyInFlightRef = useRef(false);

  const handleSendMessage = async (
    text: string,
    source: 'voice' | 'text' = 'text'
  ) => {
    const trimmed = text.trim();
    if (!trimmed || thinking || chatInFlightRef.current) return;

    chatInFlightRef.current = true;
    setErrorMessage(null);
    const nowLabel = formatNowTime();
    void saveMessageToCloud({
      role: 'user',
      source,
      timestamp: nowLabel,
      text: trimmed,
    });

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setIsOnline(false);
      chatInFlightRef.current = false;
      await saveMessageToCloud({
        role: 'assistant',
        source: 'system',
        timestamp: formatNowTime(),
        text: 'Live Web Search: Offline / Needs API Key — your device is offline right now, so I cannot run live Google Search or AI replies. Your local tasks, notes, memories, and saved workflows still work.',
      });
      return;
    }

    setThinking(true);
    setCpuPercent(42);
    const chatCtrl = new AbortController();
    const chatTimer = window.setTimeout(() => chatCtrl.abort(), 45_000);

    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const response = await fetch('/api/jarvis/chat', {
        method: 'POST',
        credentials: 'include',
        headers,
        signal: chatCtrl.signal,
        body: JSON.stringify({
          message: trimmed,
          history: messages.slice(-14).map((m) => ({ role: m.role, text: m.text })),
          conversationSummary:
            typeof window !== 'undefined'
              ? window.sessionStorage.getItem('jarvis_rolling_summary') || ''
              : '',
          workspaceContext: getWorkspaceContext(),
          locationPrefs: locationPrefsRef.current,
          voicePrefs: {
            persona: voiceConfigRef.current.persona,
            language: voiceConfigRef.current.language,
            humorStyle: voiceConfigRef.current.humorStyle,
            customVoiceStyle: voiceConfigRef.current.customVoiceStyle,
          },
        }),
      });

      const data = await response.json().catch(() => ({}));
      if (
        typeof data.webSearchConfigured === 'boolean' ||
        typeof data.geminiLiveReady === 'boolean'
      ) {
        setAiHealth((prev) => ({
          ...prev,
          provider: typeof data.provider === 'string' ? data.provider : prev.provider,
          webSearchConfigured:
            typeof data.webSearchConfigured === 'boolean'
              ? data.webSearchConfigured
              : prev.webSearchConfigured,
          webSearchProvider:
            typeof data.searchProvider === 'string'
              ? data.searchProvider
              : prev.webSearchProvider,
          webSearchProviders: Array.isArray(data.webSearchProviders)
            ? data.webSearchProviders.map(String)
            : prev.webSearchProviders,
          liveVoiceSupported:
            typeof data.geminiLiveReady === 'boolean'
              ? data.geminiLiveReady
              : prev.liveVoiceSupported,
          checked: true,
        }));
      }
      if (!response.ok) {
        if (response.status === 429 || response.status === 401 || response.status === 403) {
          void getWebAuthHeaders()
            .then((hdrs) =>
              fetch('/api/providers/status', {
                cache: 'no-store',
                credentials: 'include',
                headers: hdrs,
              })
            )
            .then((r) => (r.ok ? r.json() : null))
            .then((pData) => {
              if (pData && typeof pData.aiConfigured === 'boolean') {
                applyProvidersStatus(pData as PublicProvidersStatus);
              }
            })
            .catch(() => {});
        }
        throw new Error(data.error || 'Jarvis Neural Core request failed.');
      }

      if (typeof data.latencyMs === 'number') {
        setLatencyMs(Math.max(12, Math.min(999, Math.round(data.latencyMs / 20))));
      }
      if (typeof data.rollingSummary === 'string' && typeof window !== 'undefined') {
        try {
          window.sessionStorage.setItem('jarvis_rolling_summary', data.rollingSummary);
        } catch {
          // ignore storage quota
        }
      }

      if (Array.isArray(data.tasks)) {
        setUnifiedTasks(data.tasks);
      }

      const actions: JarvisAction[] = Array.isArray(data.actions)
        ? data.actions
        : [];
      const appliedLabels = applyJarvisActions(actions);
      const cleanSources = sanitizeSearchCitations(data.sources);
      const cleanGroundedAt =
        typeof data.groundedAt === 'string' && data.groundedAt.trim()
          ? data.groundedAt.trim().slice(0, 48)
          : undefined;

      const botMsg: ChatMessage = {
        id: makeDocId('msg'),
        role: 'assistant',
        timestamp: formatNowTime(),
        text: data.reply,
        actionsApplied: appliedLabels.length > 0 ? appliedLabels : undefined,
        sources: cleanSources.length > 0 ? cleanSources : undefined,
        groundedAt: cleanGroundedAt,
        webSearched: Boolean(data.webSearched) || cleanSources.length > 0,
      };

      await saveMessageToCloud(botMsg);

      maybeAutoExtractFromUserText(trimmed, [
        ...messagesRef.current.slice(-6).map((m) => ({ role: m.role, text: m.text })),
        { role: 'user', text: trimmed },
        { role: 'assistant', text: String(data.reply ?? '') },
      ]);

      if (
        voiceConfigRef.current.spokenReplies &&
        liveStatusRef.current !== 'live' &&
        liveStatusRef.current !== 'connecting'
      ) {
        void speakMessage(botMsg);
      }
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      setErrorMessage(
        isAbort
          ? 'Jarvis request timed out after 45 seconds. Please try again.'
          : err instanceof Error
            ? err.message
            : 'Unable to reach Jarvis Neural Core.'
      );
    } finally {
      window.clearTimeout(chatTimer);
      chatInFlightRef.current = false;
      setThinking(false);
      setCpuPercent(28);
    }
  };

  const handleRunMorningRoutine = () => {
    void handleSendMessage(
      'Run my morning routine: summarize my upcoming Google Calendar events, unread Gmail messages, and open tasks.',
      'text'
    );
  };

  const handleDraftReplyWithJarvis = async (comm: CommItem) => {
    if (draftReplyInFlightRef.current) return;
    draftReplyInFlightRef.current = true;
    setErrorMessage(null);
    setThinking(true);
    const draftCtrl = new AbortController();
    const draftTimer = window.setTimeout(() => draftCtrl.abort(), 30_000);
    try {
      const headers = await getWebAuthHeaders({ 'Content-Type': 'application/json' });
      const response = await fetch('/api/jarvis/chat', {
        method: 'POST',
        credentials: 'include',
        headers,
        signal: draftCtrl.signal,
        body: JSON.stringify({
          message: `Write only the body text for a concise, polite email reply to ${comm.sender} (${comm.senderEmail || 'unknown email'}) regarding "${comm.subject || comm.message}". Do not include Subject: or explanations.`,
          history: [],
          workspaceContext: getWorkspaceContext(),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.error || 'Failed to draft reply.');
      }
      const subject = comm.subject?.startsWith('Re:')
        ? comm.subject
        : `Re: ${comm.subject || 'Your message'}`;
      const bodyText = String(data.reply || '').trim();
      await saveEmailDraftToGmail(
        {
          to: comm.senderEmail || '',
          recipientName: comm.sender,
          subject,
          body: bodyText,
          threadId: comm.threadId,
        },
        true
      );
    } catch (err) {
      const isAbort = err instanceof Error && err.name === 'AbortError';
      setErrorMessage(
        isAbort
          ? 'Draft reply timed out after 30 seconds. Please retry.'
          : err instanceof Error
            ? err.message
            : 'Unable to draft reply.'
      );
    } finally {
      window.clearTimeout(draftTimer);
      draftReplyInFlightRef.current = false;
      setThinking(false);
    }
  };

  const handleDeleteGmailDraft = async (draftId: string) => {
    if (!accessToken) {
      setCommsError('Connect Google Workspace to manage Gmail drafts.');
      return;
    }
    try {
      const res = await fetch(`/api/workspace/gmail/drafts/${encodeURIComponent(draftId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (res.status === 401) {
        clearAccessToken();
        setAccessToken(null);
        setCommsError('Google Workspace session expired. Click Reconnect Google to refresh Gmail.');
        return;
      }
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || 'Failed to delete Gmail draft.');
      }
      setGmailDrafts((prev) => prev.filter((d) => d.draftId !== draftId));
      if (emailDraft?.draftId === draftId) {
        setEmailDraft(null);
      }
    } catch (err) {
      setSendEmailError(err instanceof Error ? err.message : 'Unable to delete draft.');
    }
  };

  const handleConfirmSendEmail = async (payload: EmailDraftPayload) => {
    if (!accessToken) {
      setSendEmailError('Connect Google Workspace in Daily Briefing before sending emails.');
      return;
    }
    setSendingEmail(true);
    setSendEmailError(null);
    setDraftStatusMessage(null);
    try {
      const url = payload.draftId
        ? `/api/workspace/gmail/drafts/${encodeURIComponent(payload.draftId)}/send`
        : '/api/workspace/gmail/send';

      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({
          to: payload.to,
          subject: payload.subject,
          body: payload.body,
          threadId: payload.threadId,
        }),
      });
      if (res.status === 401) {
        clearAccessToken();
        setAccessToken(null);
        setCommsError('Google Workspace session expired. Click Reconnect Google to send emails.');
        setSendEmailError('Google session expired. Click Reconnect Google in Daily Briefing, then send again.');
        return;
      }
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to send email.');
      }

      setEmailDraft(null);
      if (payload.draftId) {
        setGmailDrafts((prev) => prev.filter((d) => d.draftId !== payload.draftId));
      }
      void fetchWorkspaceData(accessToken);

      await saveMessageToCloud({
        role: 'assistant',
        source: 'system',
        timestamp: formatNowTime(),
        text: `Sent email to ${payload.recipientName} (${payload.to}) via Gmail.`,
        actionsApplied: [`Sent Gmail email: "${payload.subject}"`],
      });
    } catch (err) {
      setSendEmailError(
        err instanceof Error ? err.message : 'Failed to send Gmail email.'
      );
    } finally {
      setSendingEmail(false);
    }
  };

  const handleSelectNotification = (notif: NotificationItem) => {
    setNotifications((prev) =>
      prev.map((n) => (n.id === notif.id ? { ...n, read: true } : n))
    );
    if (notif.id.startsWith('cal-') && schedule.length > 0) {
      setActiveSection('workspace');
      setWorkspaceTab('briefing');
      setBriefingTab('schedule');
      setSelectedScheduleItem(schedule[0]);
    } else if (notif.id.startsWith('mail-')) {
      setActiveSection('workspace');
      setWorkspaceTab('briefing');
      setBriefingTab('comms');
    }
  };

  if (isCheckingAuth) {
    return (
      <div className="min-h-screen bg-surface text-on-surface flex items-center justify-center p-6">
        <div className="flex flex-col items-center gap-3">
          <div className="w-10 h-10 rounded-full border-2 border-primary border-t-transparent animate-spin" />
          <span className="font-mono text-[12px] text-on-surface-variant">
            Initializing Jarvis Neural Core...
          </span>
        </div>
      </div>
    );
  }

  if (needsAuth) {
    return (
      <>
        <SignedOutLaunchScreen
          onSignIn={handleLogin}
          onSignInRedirect={handleLoginRedirect}
          onEmailSignIn={handleEmailSignIn}
          onEmailSignUp={handleEmailSignUp}
          onPasswordReset={handlePasswordReset}
          onContinueLocalDev={
            isLocalDevAvailable() ? handleEnterOfflineLocalMode : undefined
          }
          pendingVerificationEmail={pendingVerificationEmail}
          verificationNotice={verificationNotice}
          verificationBusy={verificationBusy}
          onResendVerification={handleResendVerification}
          onCheckVerification={handleCheckVerification}
          onSignOutPending={handleSignOut}
          isSigningIn={isLoggingIn}
          notice={authNotice}
          popupBlocked={popupBlocked}
          platform={appPlatform}
        />
        <FirstRunWizard
          open={firstRunOpen}
          onClose={() => setFirstRunOpen(false)}
          isSignedIn={false}
          isSigningIn={isLoggingIn}
          onSignIn={() => void handleLogin()}
        />
      </>
    );
  }

  const unreadNotificationsCount = notifications.filter((n) => !n.read).length;

  return (
    <div className="min-h-screen flex bg-surface text-on-surface">
      <LeftNavRail
        activeSection={activeSection}
        onSelectSection={handleSelectSection}
        collapsed={sidebarCollapsed}
        onToggleCollapse={handleToggleSidebar}
        focusShield={focusShield}
        onToggleFocusShield={handleToggleFocusShield}
        userName={user?.displayName || 'Workspace User'}
        userEmail={user?.email || ''}
        isLocalDev={Boolean(user?.isLocalDev)}
        memoryCount={memories.length}
        memoryLearningPaused={memoryLearningPaused}
        unreadNotificationsCount={unreadNotificationsCount}
        onOpenMemory={() => {
          setMemoryExtractStatus(null);
          setMemoryDrawerOpen(true);
        }}
        onSignOut={handleSignOut}
        platform={appPlatform}
      />

      <div className="flex-1 flex flex-col min-w-0">
        <TopTelemetryBar
          activeSection={activeSection}
          isBusy={thinking}
          aiConfigured={aiHealth.aiConfigured}
          aiProvider={aiHealth.provider}
          webSearchReady={isOnline && !healthUnreachable && (!aiHealth.checked || aiHealth.webSearchConfigured)}
          onOpenMobileMenu={() => setMobileMenuOpen(true)}
          onOpenSetupModal={() => setSetupModalOpen(true)}
          onOpenApiKeysModal={() => setApiKeysModalOpen(true)}
          onOpenNotificationsPage={() => handleSelectSection('notifications')}
          onRunMorningRoutine={handleRunMorningRoutine}
          notifications={notifications}
          onMarkAllRead={() =>
            setNotifications((prev) => prev.map((n) => ({ ...n, read: true })))
          }
          onSelectNotification={handleSelectNotification}
          platform={appPlatform}
        />

        <UnifiedTaskStatusBar
          tasks={unifiedTasks}
          interruptedNoticeCount={interruptedNoticeDismissed ? 0 : interruptedNoticeCount}
          busyTaskIds={busyTaskIds}
          onDismissInterruptedNotice={() => setInterruptedNoticeDismissed(true)}
          onCancelTask={handleTaskBarCancel}
          onPauseTask={handleTaskBarPause}
          onResumeTask={handleTaskBarResume}
          onStopAll={handleTaskBarStopAll}
        />

        <main className="flex-1 px-4 py-5 sm:px-6 sm:py-6 pb-24 lg:pb-8 min-w-0">
          {/* Keep Computer Control (DesktopHandsPanel) mounted across tabs so bridge WebSocket & Stage 7 CloudTaskReceiver stay connected */}
          <div
            className={
              activeSection === 'computer-control'
                ? 'flex flex-col gap-6 max-w-[1320px] w-full mx-auto'
                : 'hidden'
            }
          >
            <PageHeader
              title="Computer Control"
              description="Control your connected Windows desktop with vision-guided actions, local safety approvals, and Screen Guard inspection."
            />
            <DesktopHandsPanel
              key={user?.uid || 'anon'}
              hideEmbeddedDevicesBar
              assistantName={activePersona.name}
              voiceConfig={voiceConfig}
              aiConfigured={aiHealth.aiConfigured}
              liveVoiceActive={liveStatus === 'live' || liveStatus === 'connecting'}
              sharedScreenStream={screenStream}
              incomingTask={desktopHandsTask}
              workflows={workflows}
              incomingWorkflow={desktopHandsWorkflow}
              openSetupNonce={handsSetupNonce}
              expandNonce={handsExpandNonce}
              onSpeakLine={handleSpeakHandsLine}
              onOpenAiSetup={() => setSetupModalOpen(true)}
              onNotify={handleHandsNotify}
              onSaveWorkflow={handleSaveWorkflow}
              onUpdateWorkflow={handleUpdateWorkflow}
              onDeleteWorkflow={handleDeleteWorkflow}
              onIncrementWorkflowRun={handleIncrementWorkflowRun}
              onTaskCompleted={handleDesktopTaskCompleted}
              controlSignal={desktopControlSignal}
              onBridgeConnectionChange={handleBridgeConnectionChange}
              onTaskLifecycleEvent={handleDesktopTaskLifecycleEvent}
            />

            <ScreenGuardCard
              screenSharing={screenSharing}
              screenStream={screenStream}
              liveStatus={liveStatus}
              inspecting={inspectingDoc}
              lastScanSummary={lastScanSummary}
              scanError={scanError}
              mistakes={mistakes}
              onStartScreenWatch={() => void startScreenWatch()}
              onStopScreenWatch={stopScreenWatch}
              onInspectFile={(file) => void handleInspectFile(file)}
              onAddFixTask={(m) => {
                const tag = m.severity === 'high' ? 'High' : 'Today';
                void handleAddTask(`Fix: ${m.issue}`, tag);
              }}
              onDismissMistake={(id) =>
                setMistakes((prev) => prev.filter((item) => item.id !== id))
              }
              onClearMistakes={() => setMistakes([])}
            />
          </div>

          {activeSection === 'overview' && (
            <OverviewView
              userName={user?.displayName || 'Workspace User'}
              aiConfigured={aiHealth.aiConfigured}
              aiProvider={aiHealth.provider}
              webSearchReady={isOnline && !healthUnreachable && (!aiHealth.checked || aiHealth.webSearchConfigured)}
              tasks={tasks}
              messages={messages}
              notifications={notifications}
              onNavigate={handleSelectSection}
              onToggleTask={(id) => void handleToggleTask(id)}
              onOpenNewTask={() => {
                setActiveSection('workspace');
                setWorkspaceTab('tasks');
                window.setTimeout(() => taskInputRef.current?.focus(), 120);
              }}
              onOpenApiKeys={() => setApiKeysModalOpen(true)}
              onRunMorningRoutine={handleRunMorningRoutine}
              onSelectNotification={handleSelectNotification}
            />
          )}

          {activeSection === 'assistant' && (
            <div className="flex flex-col gap-6 max-w-[1320px] w-full mx-auto">
              <PageHeader
                title="AI Assistant"
                description="Chat, live voice, grounded web search, and quick voice/gesture configuration."
              />
              <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                <div className="xl:col-span-8 min-w-0">
                  <NeuralCorePanel
                    listening={listening}
                    onToggleListening={() => setListening((prev) => !prev)}
                    thinking={thinking}
                    liveStatus={liveStatus}
                    liveVoiceMode={aiHealth.liveVoiceSupported ? 'gemini' : 'universal'}
                    assistantName={activePersona.name}
                    speechLang={activeLanguage.speechLang}
                    language={voiceConfig.language}
                    onChangeLanguage={(nextLang) =>
                      handleVoiceConfigChange({
                        ...voiceConfig,
                        language: nextLang,
                      })
                    }
                    liveUserDraft={liveUserDraft}
                    liveAssistantDraft={liveAssistantDraft}
                    screenSharing={screenSharing}
                    wakeWordEnabled={voiceConfig.captureMode === 'Wake "Jarvis"'}
                    onStartWakeListener={startWakeListener}
                    onStopWakeListener={stopWakeListener}
                    onStartLiveSession={() => void startLiveSession()}
                    onStopLiveSession={() => stopLiveSession(false)}
                    onStartScreenWatch={() => void startScreenWatch()}
                    onStopScreenWatch={stopScreenWatch}
                    speakingMessageId={speakingMessageId}
                    spokenReplies={voiceConfig.spokenReplies}
                    onToggleSpokenReplies={() =>
                      handleVoiceConfigChange({
                        ...voiceConfig,
                        spokenReplies: !voiceConfig.spokenReplies,
                      })
                    }
                    onSpeakMessage={(msg) => void speakMessage(msg)}
                    onStopSpeaking={stopSpeaking}
                    messages={messages}
                    errorMessage={errorMessage}
                    onSendMessage={(text, source) => void handleSendMessage(text, source)}
                    onOpenReviewBrief={() => {
                      if (schedule.length > 0) setSelectedScheduleItem(schedule[0]);
                    }}
                    focusTimerSeconds={focusTimerSeconds}
                    focusTimerRunning={focusTimerRunning}
                    onToggleFocusTimer={() =>
                      setFocusTimerRunning((prev) => !prev)
                    }
                    onResetFocusTimer={() => {
                      setFocusTimerRunning(false);
                      setFocusTimerSeconds(null);
                    }}
                    webSearchReady={isOnline && !healthUnreachable && (!aiHealth.checked || aiHealth.webSearchConfigured)}
                    webSearchChecked={aiHealth.checked}
                    webSearchProvider={aiHealth.webSearchProvider}
                    geminiLiveReady={!aiHealth.checked || aiHealth.liveVoiceSupported}
                    geminiStatus={aiHealth.geminiStatus}
                    isOnline={isOnline}
                    locationPrefs={locationPrefs}
                    onOpenSetupModal={() => setSetupModalOpen(true)}
                    onOpenApiKeysModal={() => setApiKeysModalOpen(true)}
                  />
                </div>
                <aside className="xl:col-span-4 min-w-0">
                  <VoiceGestureCard
                    config={voiceConfig}
                    onChange={handleVoiceConfigChange}
                    onTestVoice={handleTestVoice}
                    testingVoice={speakingMessageId === 'voice-preview'}
                    geminiLiveReady={!aiHealth.checked || aiHealth.liveVoiceSupported}
                    onOpenApiKeysModal={() => setApiKeysModalOpen(true)}
                  />
                </aside>
              </div>
            </div>
          )}

          {activeSection === 'devices' && (
            <DevicesView
              onNotify={handleHandsNotify}
              currentDeviceId={currentDeviceId}
              userEmail={user?.email ?? null}
            />
          )}

          {activeSection === 'social-studio' && (
            <div className="flex flex-col gap-6 max-w-[1380px] w-full mx-auto">
              <PageHeader
                title="Social Studio"
                description="Manage connected social channels, creator content pipeline, media assets, publishing queue, and analytics."
              />
              <SocialCommandCenter
                key={user?.uid || 'anon'}
                items={workItems}
                busy={thinking}
                userId={user?.uid ?? null}
                isLocalDevUser={isLocalDevUser}
                mediaAssets={mediaAssets}
                workspaceConnected={Boolean(accessToken)}
                onOpenApiKeysModal={() => setApiKeysModalOpen(true)}
                onAssetUploaded={handleAddMediaAsset}
                onRenameMediaAsset={handleRenameMediaAsset}
                onDeleteMediaAsset={handleDeleteMediaAsset}
                onCreateBlank={(payload) => void handleCreateWorkItem(payload)}
                onAskJarvisCreate={({ platform, format, topic }) => {
                  void handleSendMessage(
                    `Create a ${platform} ${format} about "${topic}" using create_work_item. Include a strong hook, complete ready-to-use copy/script/plan, and relevant tags.`,
                    'text'
                  );
                }}
                onUpdateItem={(id, patch) => void handleUpdateWorkItem(id, patch)}
                onDeleteItem={(id) => void handleDeleteWorkItem(id)}
                onPushToTasks={(item) =>
                  void handleAddTask(
                    `${WORK_PLATFORM_SHORT_LABELS[item.platform]}: ${item.title}`,
                    'Today'
                  )
                }
                onDraftEmailFromWork={(item) => {
                  void saveEmailDraftToGmail(
                    {
                      to: '',
                      recipientName: 'Partner / Client',
                      subject: `${item.platform === 'work' ? 'Project' : WORK_PLATFORM_LABELS[item.platform]}: ${item.title}`,
                      body: item.content || `Sharing details for ${item.title}.`,
                    },
                    true
                  );
                }}
              />
            </div>
          )}

          {activeSection === 'workspace' && (
            <div className="flex flex-col gap-6 max-w-[1320px] w-full mx-auto">
              <PageHeader
                title="Workspace"
                description="Tasks, daily schedule, Gmail drafts, and generated web projects."
              />
              <SegmentedTabs
                ariaLabel="Workspace sections"
                options={[
                  { id: 'tasks', label: 'Tasks', count: tasks.filter((t) => t.status === 'open').length },
                  { id: 'briefing', label: 'Briefing & Gmail', count: schedule.length },
                  { id: 'projects', label: 'Projects & Sites', count: websites.length },
                ]}
                activeId={workspaceTab}
                onChange={setWorkspaceTab}
              />

              {workspaceTab === 'tasks' && (
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
                  <div className="xl:col-span-8 min-w-0">
                    <TaskManagerCard
                      tasks={tasks}
                      filter={taskFilter}
                      onFilterChange={setTaskFilter}
                      onAddTask={(title) => void handleAddTask(title, 'Today')}
                      onToggleTask={(id) => void handleToggleTask(id)}
                      onDeleteTask={(id) => void handleDeleteTask(id)}
                      inputRef={taskInputRef}
                    />
                  </div>
                  <div className="xl:col-span-4 min-w-0">
                    <TaskShortcutsCard
                      disabled={thinking}
                      onNewTaskShortcut={() => {
                        taskInputRef.current?.scrollIntoView({
                          behavior: 'smooth',
                          block: 'center',
                        });
                        window.setTimeout(() => taskInputRef.current?.focus(), 150);
                      }}
                      onStart25mTimer={() => {
                        setFocusTimerSeconds(25 * 60);
                        setFocusTimerRunning(true);
                        setFocusShield(true);
                        void persistSettings(true, voiceConfig);
                        void saveMessageToCloud({
                          role: 'assistant',
                          source: 'system',
                          timestamp: formatNowTime(),
                          text: 'Started a 25-minute Deep Focus timer and activated Focus Shield.',
                          actionsApplied: [
                            'Started 25m Deep Focus timer',
                            'Focus Shield Active',
                          ],
                        });
                      }}
                      onStandupNote={() =>
                        void handleSendMessage(
                          'Draft a daily standup update from my completed and open tasks',
                          'text'
                        )
                      }
                      onDeferTasks={() => {
                        handleDeferOpenTasks();
                        void saveMessageToCloud({
                          role: 'assistant',
                          source: 'system',
                          timestamp: formatNowTime(),
                          text: 'Rescheduled your open tasks to Tomorrow.',
                          actionsApplied: ['Open tasks tagged Tomorrow'],
                        });
                      }}
                    />
                  </div>
                </div>
              )}

              {workspaceTab === 'briefing' && (
                <DailyBriefingCard
                  activeTab={briefingTab}
                  onTabChange={setBriefingTab}
                  schedule={schedule}
                  comms={comms}
                  drafts={gmailDrafts}
                  loadingSchedule={loadingSchedule}
                  loadingComms={loadingComms}
                  loadingDrafts={loadingDrafts}
                  scheduleError={scheduleError}
                  commsError={commsError}
                  onRefresh={() => {
                    if (accessToken) void fetchWorkspaceData(accessToken);
                  }}
                  onReconnect={handleLogin}
                  onSelectScheduleItem={setSelectedScheduleItem}
                  onDraftReplyWithJarvis={handleDraftReplyWithJarvis}
                  onComposeReplyModal={(comm) => {
                    setSendEmailError(null);
                    setDraftStatusMessage(null);
                    setEmailDraft({
                      to: comm.senderEmail || '',
                      recipientName: comm.sender,
                      subject: comm.subject?.startsWith('Re:')
                        ? comm.subject
                        : `Re: ${comm.subject || 'Your message'}`,
                      body: '',
                      threadId: comm.threadId,
                    });
                  }}
                  onComposeNewEmail={() => {
                    setSendEmailError(null);
                    setDraftStatusMessage(null);
                    setEmailDraft({
                      to: '',
                      recipientName: 'Recipient',
                      subject: '',
                      body: '',
                    });
                  }}
                  onOpenDraftModal={(draft) => {
                    setSendEmailError(null);
                    setDraftStatusMessage('Loaded from your Gmail Drafts.');
                    setEmailDraft({
                      draftId: draft.draftId,
                      to: draft.to,
                      recipientName: draft.recipientName,
                      subject: draft.subject,
                      body: draft.body,
                      threadId: draft.threadId,
                      savedInGmail: true,
                    });
                  }}
                  onDeleteDraft={(draftId) => void handleDeleteGmailDraft(draftId)}
                />
              )}

              {workspaceTab === 'projects' && (
                <WebsiteBuilderCard
                  sites={websites.map((w) => ({
                    ...w,
                    previousHtml: websiteUndoMap[w.id],
                  }))}
                  activeSiteId={activeWebsiteId}
                  building={buildingWebsite}
                  summaryMessage={websiteSummary}
                  errorMessage={websiteError}
                  onSelectSite={setActiveWebsiteId}
                  onBuildWebsite={(prompt, title) =>
                    void runWebsiteGeneration({
                      mode: 'build',
                      prompt,
                      titleOverride: title,
                    })
                  }
                  onEditWebsite={(instruction) =>
                    void runWebsiteGeneration({
                      mode: 'edit',
                      prompt: instruction,
                    })
                  }
                  onUndoEdit={(siteId) => void handleUndoWebsiteEdit(siteId)}
                  onDeleteSite={(siteId) => void handleDeleteWebsite(siteId)}
                />
              )}
            </div>
          )}

          {activeSection === 'automation' && (
            <AutomationView
              workflows={workflows}
              bridgeConnected={bridgeConnected}
              onRunSkillGoal={(goal) => {
                setActiveSection('computer-control');
                setDesktopHandsTask({ goal, nonce: Date.now() + Math.random() });
              }}
              onRunWorkflow={(wf) => {
                setActiveSection('computer-control');
                setDesktopHandsWorkflow({
                  workflowId: wf.id,
                  workflowName: wf.name,
                  nonce: Date.now() + Math.random(),
                });
              }}
              onDeleteWorkflow={handleDeleteWorkflow}
              onOpenComputerControl={() => setActiveSection('computer-control')}
              onNotify={handleHandsNotify}
            />
          )}

          {activeSection === 'communication' && (
            <CommunicationHubPanel googleAccessToken={accessToken} />
          )}

          {activeSection === 'notifications' && (
            <NotificationsView
              notifications={notifications}
              onMarkAllRead={() =>
                setNotifications((prev) => prev.map((n) => ({ ...n, read: true })))
              }
              onSelectNotification={handleSelectNotification}
            />
          )}

          {activeSection === 'settings' && (
            <SettingsView
              userName={user?.displayName || 'Workspace User'}
              userEmail={user?.email || ''}
              isLocalDev={Boolean(user?.isLocalDev)}
              workspaceConnected={Boolean(accessToken)}
              accountLifecycle={accountLifecycle}
              onLinkGoogleAccount={handleLinkGoogleAccount}
              onSendPasswordReset={handleSettingsPasswordReset}
              onDeleteAccount={handleDeleteAccount}
              focusShield={focusShield}
              onToggleFocusShield={handleToggleFocusShield}
              providersStatus={providersStatus}
              aiConfigured={aiHealth.aiConfigured}
              aiProvider={aiHealth.provider}
              locationPrefs={locationPrefs}
              memoryCount={memories.length}
              memoryLearningPaused={memoryLearningPaused}
              voiceConfig={voiceConfig}
              testingVoice={speakingMessageId === 'voice-preview'}
              geminiLiveReady={!aiHealth.checked || aiHealth.liveVoiceSupported}
              onVoiceConfigChange={handleVoiceConfigChange}
              onTestVoice={handleTestVoice}
              onOpenApiKeysModal={() => setApiKeysModalOpen(true)}
              onOpenSetupModal={() => setSetupModalOpen(true)}
              onOpenFirstRunWizard={() => setFirstRunOpen(true)}
              onOpenMemory={() => {
                setMemoryExtractStatus(null);
                setMemoryDrawerOpen(true);
              }}
              onOpenDesktopHandsSetup={() => {
                setActiveSection('computer-control');
                setHandsSetupNonce((n) => n + 1);
              }}
              onReconnectWorkspace={() => void handleLogin()}
              onSignOut={handleSignOut}
            />
          )}
        </main>
      </div>

      <MobileBottomNav
        activeSection={activeSection}
        onSelectSection={handleSelectSection}
        onOpenMore={() => setMobileMenuOpen(true)}
        unreadNotificationsCount={unreadNotificationsCount}
        platform={appPlatform}
      />

      <MobileNavDrawer
        open={mobileMenuOpen}
        onClose={() => setMobileMenuOpen(false)}
        activeSection={activeSection}
        onSelectSection={handleSelectSection}
        focusShield={focusShield}
        onToggleFocusShield={handleToggleFocusShield}
        userName={user?.displayName || 'Workspace User'}
        userEmail={user?.email || ''}
        memoryCount={memories.length}
        unreadNotificationsCount={unreadNotificationsCount}
        onOpenMemory={() => {
          setMemoryExtractStatus(null);
          setMemoryDrawerOpen(true);
        }}
        onSignOut={handleSignOut}
      />

      <BriefDetailModal
        item={selectedScheduleItem}
        onClose={() => setSelectedScheduleItem(null)}
        onAskJarvisPrep={(item) =>
          void handleSendMessage(
            `Give me 3 concise talking points for "${item.title}" at ${item.time}.`,
            'text'
          )
        }
      />

      <SendEmailModal
        draft={emailDraft}
        savingDraft={savingDraft}
        sending={sendingEmail}
        error={sendEmailError}
        statusMessage={draftStatusMessage}
        onClose={() => {
          if (!sendingEmail && !savingDraft) setEmailDraft(null);
        }}
        onSaveDraft={(payload) => void saveEmailDraftToGmail(payload, true)}
        onDeleteDraft={(draftId) => void handleDeleteGmailDraft(draftId)}
        onConfirmSend={(payload) => void handleConfirmSendEmail(payload)}
      />

      <SystemSetupModal
        open={setupModalOpen}
        onClose={() => setSetupModalOpen(false)}
        aiConfigured={aiHealth.aiConfigured}
        aiProvider={aiHealth.provider}
        liveVoiceSupported={aiHealth.liveVoiceSupported}
        geminiStatus={aiHealth.geminiStatus}
        webSearchReady={isOnline && !healthUnreachable && (!aiHealth.checked || aiHealth.webSearchConfigured)}
        webSearchProviders={aiHealth.webSearchProviders}
        isOnline={isOnline}
        locationPrefs={locationPrefs}
        onUpdateLocationPrefs={handleUpdateLocationPrefs}
        workspaceConnected={Boolean(accessToken)}
        onReconnectWorkspace={() => {
          setSetupModalOpen(false);
          void handleLogin();
        }}
        onOpenApiKeysModal={() => setApiKeysModalOpen(true)}
        onOpenDesktopHandsSetup={() => {
          setSetupModalOpen(false);
          setActiveSection('computer-control');
          setHandsSetupNonce((n) => n + 1);
          window.setTimeout(() => {
            document
              .getElementById('desktop-hands')
              ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 120);
        }}
        onOpenFirstRunWizard={() => {
          setSetupModalOpen(false);
          setFirstRunOpen(true);
        }}
      />

      <FirstRunWizard
        open={firstRunOpen}
        onClose={() => setFirstRunOpen(false)}
        userEmail={user?.email}
        userName={user?.displayName}
        isSignedIn={!needsAuth && !user?.isLocalDev}
        isSigningIn={isLoggingIn}
        onSignIn={() => void handleLogin()}
        onOpenDesktopHands={() => {
          setActiveSection('computer-control');
          setHandsSetupNonce((n) => n + 1);
          window.setTimeout(() => {
            document
              .getElementById('desktop-hands')
              ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          }, 120);
        }}
      />

      <ApiKeysProvidersModal
        open={apiKeysModalOpen}
        onClose={() => setApiKeysModalOpen(false)}
        status={providersStatus}
        onStatusUpdated={applyProvidersStatus}
      />

      <MemoryManagerDrawer
        open={memoryDrawerOpen}
        onClose={() => setMemoryDrawerOpen(false)}
        assistantName={activePersona.name}
        memories={memories}
        learningPaused={memoryLearningPaused}
        extracting={extractingMemories}
        extractStatus={memoryExtractStatus}
        isLocalDev={Boolean(user?.isLocalDev)}
        onToggleLearningPaused={handleToggleMemoryLearning}
        onAddMemory={(category, content, pinned) =>
          handleAddMemory(category, content, pinned, 'manual')
        }
        onUpdateMemory={(id, patch) => handleUpdateMemory(id, patch)}
        onDeleteMemory={handleDeleteMemory}
        onExtractFromChat={() => handleExtractMemories({ manual: true, source: 'auto' })}
      />

      <OfflineIndicator />
    </div>
  );
}
