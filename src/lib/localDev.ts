import { INITIAL_VOICE_CONFIG } from '../data/initialWorkspace';
import type {
  BuiltWebsite,
  ChatMessage,
  TaskItem,
  VoiceGestureConfig,
  WorkItem,
} from '../types/jarvis';

export interface AppUser {
  uid: string;
  displayName: string | null;
  email: string | null;
  isLocalDev?: boolean;
}

export interface LocalDevWorkspaceState {
  focusShield: boolean;
  voiceConfig: VoiceGestureConfig;
  tasks: TaskItem[];
  messages: ChatMessage[];
  workItems: WorkItem[];
  websites: BuiltWebsite[];
}

const LOCAL_DEV_STORAGE_KEY = 'jarvis_offline_local_workspace_v1';

export const MOCK_LOCAL_USER: AppUser = {
  uid: 'local-dev-user',
  displayName: 'Local Dev Operator',
  email: 'dev@localhost.jarvis',
  isLocalDev: true,
};

export function isLocalDevAvailable(): boolean {
  if (typeof window === 'undefined') return false;
  const host = window.location.hostname;
  const isLocalhost =
    host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  return isLocalhost || import.meta.env.DEV;
}

export function loadLocalDevWorkspace(): LocalDevWorkspaceState {
  const fallback: LocalDevWorkspaceState = {
    focusShield: true,
    voiceConfig: INITIAL_VOICE_CONFIG,
    tasks: [],
    messages: [],
    workItems: [],
    websites: [],
  };

  if (typeof window === 'undefined') return fallback;

  try {
    const raw = window.localStorage.getItem(LOCAL_DEV_STORAGE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<LocalDevWorkspaceState>;
    return {
      focusShield:
        typeof parsed.focusShield === 'boolean' ? parsed.focusShield : true,
      voiceConfig: parsed.voiceConfig
        ? {
            ...INITIAL_VOICE_CONFIG,
            ...parsed.voiceConfig,
            voiceName:
              !parsed.voiceConfig.persona && parsed.voiceConfig.voiceName === 'Kore'
                ? 'Charon'
                : (parsed.voiceConfig.voiceName ?? INITIAL_VOICE_CONFIG.voiceName),
          }
        : INITIAL_VOICE_CONFIG,
      tasks: Array.isArray(parsed.tasks) ? parsed.tasks : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      workItems: Array.isArray(parsed.workItems) ? parsed.workItems : [],
      websites: Array.isArray(parsed.websites) ? parsed.websites : [],
    };
  } catch {
    return fallback;
  }
}

export function saveLocalDevWorkspace(state: LocalDevWorkspaceState): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(LOCAL_DEV_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // ignore storage quota or privacy-mode errors
  }
}
