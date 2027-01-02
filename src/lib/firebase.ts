import { getApp, getApps, initializeApp } from 'firebase/app';
import {
  createUserWithEmailAndPassword,
  deleteUser,
  EmailAuthProvider,
  getAuth,
  getRedirectResult,
  GoogleAuthProvider,
  linkWithPopup,
  onAuthStateChanged,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  reload,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDocFromServer,
  getDocs,
  getFirestore,
  initializeFirestore,
  limit,
  query,
  writeBatch,
} from 'firebase/firestore';
import { deleteObject, getStorage, ref as storageRef } from 'firebase/storage';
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
const TOKEN_OWNER_KEY = 'jarvis_google_access_uid';

let isSigningIn = false;

function readStoredAccessToken(expectedUid?: string | null): { token: string; ownerUid: string | null } | null {
  try {
    const token = window.sessionStorage.getItem(TOKEN_STORAGE_KEY);
    const exp = Number(window.sessionStorage.getItem(TOKEN_EXPIRY_KEY) || 0);
    const storedUid = window.sessionStorage.getItem(TOKEN_OWNER_KEY);
    if (expectedUid && storedUid && storedUid !== expectedUid) {
      window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
      window.sessionStorage.removeItem(TOKEN_EXPIRY_KEY);
      window.sessionStorage.removeItem(TOKEN_OWNER_KEY);
      return null;
    }
    if (token && (!exp || Date.now() < exp)) {
      return { token, ownerUid: storedUid || expectedUid || null };
    }
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    window.sessionStorage.removeItem(TOKEN_EXPIRY_KEY);
    window.sessionStorage.removeItem(TOKEN_OWNER_KEY);
  } catch {
    // ignore storage errors
  }
  return null;
}

function writeStoredAccessToken(token: string, ownerUid?: string | null) {
  try {
    window.sessionStorage.setItem(TOKEN_STORAGE_KEY, token);
    window.sessionStorage.setItem(
      TOKEN_EXPIRY_KEY,
      String(Date.now() + 50 * 60 * 1000)
    );
    if (ownerUid) {
      window.sessionStorage.setItem(TOKEN_OWNER_KEY, ownerUid);
    } else {
      window.sessionStorage.removeItem(TOKEN_OWNER_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

const initialStoredToken = typeof window !== 'undefined' ? readStoredAccessToken() : null;
let cachedAccessToken: string | null = initialStoredToken?.token ?? null;
let cachedAccessTokenUid: string | null = initialStoredToken?.ownerUid ?? null;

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
        cachedAccessTokenUid = result.user?.uid ?? null;
        writeStoredAccessToken(cachedAccessToken, cachedAccessTokenUid);
      }
    })
    .catch((err) => {
      console.warn('Google redirect sign-in check failed:', err);
    });

  return onAuthStateChanged(auth, async (user: User | null) => {
    await redirectCheckPromise;
    if (user) {
      void testConnection();
      if (cachedAccessTokenUid && cachedAccessTokenUid !== user.uid) {
        clearAccessToken();
      }
      if (!cachedAccessToken) {
        const stored = readStoredAccessToken(user.uid);
        cachedAccessToken = stored?.token ?? null;
        cachedAccessTokenUid = stored?.ownerUid ?? null;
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
    cachedAccessTokenUid = result.user?.uid ?? null;
    writeStoredAccessToken(cachedAccessToken, cachedAccessTokenUid);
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
  const currentUid = auth?.currentUser?.uid ?? null;
  if (cachedAccessTokenUid && currentUid && cachedAccessTokenUid !== currentUid) {
    clearAccessToken();
    return null;
  }
  if (!cachedAccessToken && typeof window !== 'undefined') {
    const stored = readStoredAccessToken(currentUid);
    cachedAccessToken = stored?.token ?? null;
    cachedAccessTokenUid = stored?.ownerUid ?? null;
  }
  return cachedAccessToken;
}

export function clearAccessToken() {
  cachedAccessToken = null;
  cachedAccessTokenUid = null;
  try {
    window.sessionStorage.removeItem(TOKEN_STORAGE_KEY);
    window.sessionStorage.removeItem(TOKEN_EXPIRY_KEY);
    window.sessionStorage.removeItem(TOKEN_OWNER_KEY);
  } catch {
    // ignore storage errors
  }
}

export async function emailSignUp(
  email: string,
  password: string,
  displayName?: string
): Promise<{ user: User; verificationSent: boolean }> {
  clearAccessToken();
  const cleanEmail = email.trim();
  const cred = await createUserWithEmailAndPassword(auth, cleanEmail, password);
  const trimmedName = displayName?.trim();
  if (trimmedName) {
    await updateProfile(cred.user, { displayName: trimmedName.slice(0, 80) }).catch(() => {});
  }
  let verificationSent = false;
  try {
    await sendEmailVerification(cred.user);
    verificationSent = true;
  } catch {
    verificationSent = false;
  }
  return { user: cred.user, verificationSent };
}

export async function emailSignIn(email: string, password: string): Promise<User> {
  clearAccessToken();
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  return cred.user;
}

export async function sendVerificationEmailToCurrentUser(): Promise<void> {
  const user = auth.currentUser;
  if (!user) throw new Error('No signed-in user to verify.');
  await sendEmailVerification(user);
}

export async function reloadCurrentAuthUser(): Promise<User | null> {
  const user = auth.currentUser;
  if (!user) return null;
  await reload(user);
  await user.getIdToken(true).catch(() => {});
  return auth.currentUser;
}

export async function requestPasswordReset(email: string): Promise<void> {
  const cleanEmail = email.trim();
  if (!cleanEmail) throw new Error('Enter your email address.');
  try {
    await sendPasswordResetEmail(auth, cleanEmail);
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code || '';
    // Prevent user enumeration for missing accounts.
    if (code === 'auth/user-not-found') return;
    throw err;
  }
}

export function getCurrentUserProviderIds(): string[] {
  const user = auth.currentUser;
  if (!user?.providerData) return [];
  return user.providerData.map((p) => p.providerId).filter(Boolean);
}

export async function linkGoogleAccountToCurrentUser(): Promise<{
  user: User;
  accessToken: string;
}> {
  const user = auth.currentUser;
  if (!user) throw new Error('Sign in before linking a Google account.');
  // Basic account linking does not require Workspace scopes to succeed.
  const linkProvider = new GoogleAuthProvider();
  linkProvider.setCustomParameters({ prompt: 'select_account' });
  const result = await linkWithPopup(user, linkProvider);
  const credential = GoogleAuthProvider.credentialFromResult(result);
  const token = credential?.accessToken || '';
  if (token) {
    cachedAccessToken = token;
    cachedAccessTokenUid = result.user?.uid ?? user.uid;
    writeStoredAccessToken(token, cachedAccessTokenUid);
  }
  await result.user.getIdToken(true).catch(() => {});
  return { user: result.user, accessToken: token };
}

export async function reauthenticateCurrentUser(options: {
  method: 'google' | 'password';
  password?: string;
}): Promise<string> {
  const user = auth.currentUser;
  if (!user) throw new Error('No signed-in user session.');
  if (options.method === 'password') {
    if (!user.email) throw new Error('Current account has no email address for password reauthentication.');
    if (!options.password) throw new Error('Enter your current password to confirm.');
    const cred = EmailAuthProvider.credential(user.email, options.password);
    await reauthenticateWithCredential(user, cred);
  } else {
    const reauthProvider = new GoogleAuthProvider();
    reauthProvider.setCustomParameters({ prompt: 'select_account' });
    await reauthenticateWithPopup(user, reauthProvider);
  }
  const freshToken = await user.getIdToken(true);
  if (!freshToken) throw new Error('Unable to refresh authentication token after reauthentication.');
  return freshToken;
}

const CLIENT_DELETABLE_SUBCOLLECTIONS = [
  'tasks',
  'messages',
  'workItems',
  'websites',
  'memories',
  'workflows',
  'socialAccounts',
  'mediaAssets',
  'publishingJobs',
  'socialCampaigns',
  'socialAnalytics',
] as const;

export async function deleteClientFirestoreAndStorageData(uid: string): Promise<void> {
  const user = auth.currentUser;
  if (!user || user.uid !== uid) {
    throw new Error('Authenticated user mismatch during account data cleanup.');
  }

  // Delete referenced Firebase Storage media objects before removing metadata docs.
  let hasMoreMedia = true;
  while (hasMoreMedia) {
    const snap = await getDocs(query(collection(db, 'users', uid, 'mediaAssets'), limit(200)));
    if (snap.empty) {
      hasMoreMedia = false;
      break;
    }
    const batch = writeBatch(db);
    for (const d of snap.docs) {
      const storagePath = String((d.data() as { storagePath?: unknown })?.storagePath || '').trim();
      if (storagePath && storagePath.startsWith(`users/${uid}/`)) {
        try {
          await deleteObject(storageRef(storage, storagePath));
        } catch (err: unknown) {
          const code = (err as { code?: string })?.code || '';
          if (code !== 'storage/object-not-found') {
            throw err;
          }
        }
      }
      batch.delete(d.ref);
    }
    await batch.commit();
    hasMoreMedia = snap.size === 200;
  }

  // Delete remaining owner-deletable subcollections in bounded batches.
  for (const sub of CLIENT_DELETABLE_SUBCOLLECTIONS) {
    if (sub === 'mediaAssets') continue;
    let hasMore = true;
    while (hasMore) {
      const snap = await getDocs(query(collection(db, 'users', uid, sub), limit(300)));
      if (snap.empty) {
        hasMore = false;
        break;
      }
      const batch = writeBatch(db);
      for (const d of snap.docs) {
        batch.delete(d.ref);
      }
      await batch.commit();
      hasMore = snap.size === 300;
    }
  }

  // Delete the root /users/{uid} settings document last.
  const rootBatch = writeBatch(db);
  rootBatch.delete(doc(db, 'users', uid));
  await rootBatch.commit();
}

export async function deleteCurrentFirebaseUser(): Promise<void> {
  const user = auth.currentUser;
  if (!user) return;
  await deleteUser(user);
}

export async function logout() {
  try {
    const headers = await getWebAuthHeaders();
    await fetch('/api/auth/logout', {
      method: 'POST',
      credentials: 'include',
      headers,
    });
  } catch {
    // Non-fatal: always complete local Firebase sign-out.
  }
  await auth.signOut();
  clearAccessToken();
  try {
    window.sessionStorage.removeItem('jarvis_rolling_summary');
  } catch {
    // ignore storage errors
  }
}
