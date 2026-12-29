import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  type User,
} from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length > 0 ? getApp() : initializeApp(firebaseConfig);
const databaseId = (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId;
function createFirestoreInstance() {
  const isBrowser = typeof window !== 'undefined';
  const settings = isBrowser
    ? {
        experimentalForceLongPolling: true,
        experimentalLongPollingOptions: { timeoutSeconds: 20 },
        ignoreUndefinedProperties: true,
      }
    : { ignoreUndefinedProperties: true };
  try {
    return databaseId
      ? initializeFirestore(app, settings, databaseId)
      : initializeFirestore(app, settings);
  } catch {
    return databaseId ? getFirestore(app, databaseId) : getFirestore(app);
  }
}
export const db = createFirestoreInstance();
export const auth = getAuth(app);

export async function getWebAuthHeaders(
  extra: Record<string, string> = {}
): Promise<Record<string, string>> {
  const headers: Record<string, string> = { ...extra };
  const user = auth?.currentUser;
  if (user) {
    try {
      const token = await user.getIdToken();
      if (token) headers.Authorization = `Bearer ${token}`;
    } catch {
      // Fall back to existing same-origin HttpOnly session cookie if offline.
    }
  }
  return headers;
}
const storageBucket = (firebaseConfig as { storageBucket?: string }).storageBucket;
export const configuredStorageBucket = storageBucket || null;
export const storage = storageBucket
  ? getStorage(app, `gs://${storageBucket.replace(/^gs:\/\//, '')}`)
  : getStorage(app);

export const SCOPES = [
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/gmail.readonly',
  'https://www.googleapis.com/auth/gmail.compose',
];

const provider = new GoogleAuthProvider();
for (const scope of SCOPES) {
  provider.addScope(scope);
}
provider.setCustomParameters({ prompt: 'select_account' });

const TOKEN_STORAGE_KEY = 'jarvis_google_access_token';
const TOKEN_EXPIRY_KEY = 'jarvis_google_access_exp';

let isSigningIn = false;

function readStoredAccessToken(): string | null {
  try {
    const token = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
    const exp = Number(window.sessionStorage.getItem(TOKEN_EXPIRY_KEY) || 0);
    if (token && (!exp || Date.now() < exp)) {
      return token;
    }
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    window.sessionStorage.removeItem(TOKEN_EXPIRY_KEY);
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeStoredAccessToken(token: string) {
  try {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    window.sessionStorage.setItem(
      TOKEN_EXPIRY_KEY,
      String(Date.now() + 50 * 60 * 1000)
    );
  } catch {
    // ignore storage errors
  }
}

let cachedAccessToken: string | null =
  typeof window !== 'undefined' ? readStoredAccessToken() : null;

export function isFirestoreOfflineError(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  if (code === 'unavailable' || code === 'deadline-exceeded') {
    return true;
  }
  const msg = error instanceof Error ? error.message : String(error ?? '');
  return (
    msg.includes('the client is offline') ||
    msg.includes('Could not reach Cloud Firestore backend') ||
    msg.includes("Backend didn't respond")
  );
}

let lastTestedUid: string | null = null;

async function testConnection() {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  const currentUid = auth.currentUser?.uid;
  if (!currentUid || lastTestedUid === currentUid) {
    return;
  }
  lastTestedUid = currentUid;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    const code = (error as { code?: string })?.code;
    if (code === 'permission-denied') {
      return;
    }
    if (isFirestoreOfflineError(error)) {
      console.warn(
        `Cloud Firestore database "${databaseId || '(default)'}" in project "${firebaseConfig.projectId}" is temporarily unreachable. Operating in offline mode until connectivity returns.`
      );
    }
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((p) => ({
          providerId: p.providerId,
          email: p.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function initAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
) {
  const redirectCheckPromise = getRedirectResult(auth)
    .then((result) => {
      if (!result) return;
      const credential = GoogleAuthProvider.credentialFromResult(result);
      if (credential?.accessToken) {
        cachedAccessToken = credential.accessToken;
        writeStoredAccessToken(cachedAccessToken);
      }
    })
    .catch((err) => {
      console.warn('Google redirect sign-in check failed:', err);
    });

  return onAuthStateChanged(auth, async (user: User | null) => {
    await redirectCheckPromise;
    if (user) {
      void testConnection();
      if (!cachedAccessToken) {
        cachedAccessToken = readStoredAccessToken();
      }
      if (!isSigningIn) {
        onAuthSuccess?.(user, cachedAccessToken || '');
      }
    } else {
      lastTestedUid = null;
      clearAccessToken();
      onAuthFailure?.();
    }
  });
}

export async function googleSignIn(): Promise<{
  user: User;
  accessToken: string;
} | null> {
  if (isSigningIn) return null;
  try {
    isSigningIn = true;
    const result = await signInWithPopup(auth, provider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      await auth.signOut().catch(() => {});
      throw new Error(
        'Google Sign-In did not return a Calendar/Gmail access token. Please try again and grant Workspace permissions.'
      );
    }
    cachedAccessToken = credential.accessToken;
    writeStoredAccessToken(cachedAccessToken);
    return { user: result.user, accessToken: cachedAccessToken };
  } finally {
    isSigningIn = false;
  }
}

export async function googleSignInRedirect(): Promise<void> {
  if (isSigningIn) return;
  await signInWithRedirect(auth, provider);
}

export function getAccessToken(): string | null {
  if (!cachedAccessToken && typeof window !== 'undefined') {
    cachedAccessToken = readStoredAccessToken();
  }
  return cachedAccessToken;
}

export function clearAccessToken() {
  cachedAccessToken = null;
  try {
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    window.sessionStorage.removeItem(TOKEN_EXPIRY_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function logout() {
  await auth.signOut();
  clearAccessToken();
}
