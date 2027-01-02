package com.jarvis.commandcenter.data

import android.app.Activity
import android.content.Context
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.auth.EmailAuthProvider
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseAuthInvalidUserException
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GoogleAuthProvider
import com.google.firebase.auth.OAuthProvider
import com.google.firebase.auth.UserProfileChangeRequest
import com.jarvis.commandcenter.BuildConfig
import com.jarvis.commandcenter.config.JarvisConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.tasks.await

data class AuthUserProfile(
    val uid: String,
    val displayName: String,
    val email: String,
    val emailVerified: Boolean = true,
    val providerIds: List<String> = emptyList()
)

interface AuthTokenProvider {
    suspend fun getIdToken(forceRefresh: Boolean = false): String?
}

/**
 * Pure JVM-testable lifecycle validation rules shared across ViewModel, UI, and unit tests.
 */
object AccountLifecycleRules {
    const val PASSWORD_RESET_NON_ENUMERATION_MESSAGE =
        "If an account exists for that email address, a password reset link has been sent."

    fun validateEmail(raw: String): String? {
        val clean = raw.trim()
        if (clean.isEmpty() || !clean.contains('@') || !clean.substringAfter('@').contains('.')) {
            return "Enter a valid email address."
        }
        return null
    }

    fun validateSignIn(email: String, password: String): String? {
        validateEmail(email)?.let { return it }
        if (password.length < 6) return "Password must be at least 6 characters."
        return null
    }

    fun validateSignUp(email: String, password: String, confirmPassword: String): String? {
        validateSignIn(email, password)?.let { return it }
        if (password != confirmPassword) return "Passwords do not match."
        return null
    }

    fun isWorkspaceAccessAllowed(user: AuthUserProfile?): Boolean {
        return user != null && user.emailVerified
    }

    fun shouldSuppressPasswordResetError(errorCodeOrClass: String?): Boolean {
        val v = errorCodeOrClass?.trim()?.uppercase().orEmpty()
        return v == "ERROR_USER_NOT_FOUND" || v == "FIREBASEAUTHINVALIDUSEREXCEPTION"
    }

    fun canProceedWithAccountDeletion(
        isPlatformOwner: Boolean,
        confirmPhrase: String,
        reauthMethod: String,
        password: String?
    ): String? {
        if (isPlatformOwner) {
            return "Platform owner accounts cannot be self-deleted through standard account deletion."
        }
        if (confirmPhrase.trim() != "DELETE") {
            return "Type DELETE in uppercase to confirm permanent account deletion."
        }
        if (reauthMethod == "password" && password.isNullOrEmpty()) {
            return "Enter your current password to reauthenticate."
        }
        return null
    }

    fun shouldDeleteFirebaseAuthUser(
        serverCleanupOk: Boolean,
        firestoreCleanupOk: Boolean
    ): Boolean {
        return serverCleanupOk && firestoreCleanupOk
    }

    fun shouldAllowDeletionRetry(
        serverCleanupOk: Boolean,
        firestoreCleanupOk: Boolean,
        authDeleteOk: Boolean
    ): Boolean {
        return !(serverCleanupOk && firestoreCleanupOk && authDeleteOk)
    }

    fun validateOwnerMediaStoragePath(uid: String, rawPath: String?): String? {
        val cleanUid = uid.trim()
        val path = rawPath?.trim().orEmpty()
        if (cleanUid.isEmpty() || path.isEmpty()) return null
        if (cleanUid.contains('/') || cleanUid.contains('\\') || cleanUid.contains("..")) return null
        if (path.startsWith("/") || path.contains('\\') || path.contains("://")) return null
        if (path.contains("..") || path.any { it.code < 0x20 }) return null
        val expectedPrefix = "users/$cleanUid/media/"
        if (!path.startsWith(expectedPrefix)) return null
        val remainder = path.removePrefix(expectedPrefix)
        if (remainder.isEmpty() || remainder.endsWith("/")) return null
        val segments = remainder.split('/')
        if (segments.any { it.isEmpty() || it == "." || it == ".." }) return null
        return path
    }
}

/**
 * Shared Firebase Authentication repository for Android.
 * Uses the exact same Firebase project and UID identity as Web and Windows.
 */
class AuthRepository(context: Context) : AuthTokenProvider {

    private val appContext = context.applicationContext
    private val firebaseReady = JarvisConfig.ensureFirebaseInitialized(appContext)
    private val auth: FirebaseAuth? = if (firebaseReady) FirebaseAuth.getInstance() else null

    private val _currentUser = MutableStateFlow(auth?.currentUser?.toProfile())
    val currentUser: StateFlow<AuthUserProfile?> = _currentUser.asStateFlow()

    val isFirebaseConfigured: Boolean
        get() = auth != null

    private val authListener = FirebaseAuth.AuthStateListener { firebaseAuth ->
        _currentUser.value = firebaseAuth.currentUser?.toProfile()
    }

    init {
        auth?.addAuthStateListener(authListener)
    }

    override suspend fun getIdToken(forceRefresh: Boolean): String? {
        val user = auth?.currentUser ?: return null
        return try {
            user.getIdToken(forceRefresh).await().token
        } catch (_: Exception) {
            null
        }
    }

    private suspend fun getGoogleIdToken(activity: Activity): Result<String> {
        val webClientId = BuildConfig.GOOGLE_WEB_CLIENT_ID.trim()
        if (webClientId.isEmpty()) {
            return Result.failure(IllegalStateException("GOOGLE_WEB_CLIENT_ID build property is missing for Google Sign-In."))
        }
        return try {
            val credentialManager = CredentialManager.create(activity)
            val googleIdOption = GetGoogleIdOption.Builder()
                .setFilterByAuthorizedAccounts(false)
                .setServerClientId(webClientId)
                .setAutoSelectEnabled(true)
                .build()

            val request = GetCredentialRequest.Builder()
                .addCredentialOption(googleIdOption)
                .build()

            val response = credentialManager.getCredential(activity, request)
            val credential = response.credential
            if (credential is CustomCredential &&
                credential.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
            ) {
                val googleCred = GoogleIdTokenCredential.createFrom(credential.data)
                Result.success(googleCred.idToken)
            } else {
                Result.failure(IllegalStateException("Unexpected credential type returned."))
            }
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    private suspend fun signInWithGoogleWebFallback(
        activity: Activity,
        firebaseAuth: FirebaseAuth
    ): Result<AuthUserProfile> {
        return try {
            val provider = OAuthProvider.newBuilder("google.com")
                .addCustomParameter("prompt", "select_account")
                .build()
            val pending = firebaseAuth.pendingAuthResult
            val result = if (pending != null) {
                pending.await()
            } else {
                firebaseAuth.startActivityForSignInWithProvider(activity, provider).await()
            }
            val profile = result.user?.toProfile()
                ?: return Result.failure(IllegalStateException("Google browser sign-in returned no user."))
            _currentUser.value = profile
            Result.success(profile)
        } catch (t: Throwable) {
            val msg = t.message.orEmpty()
            val friendly = when {
                msg.contains("cancelled", ignoreCase = true) || msg.contains("canceled", ignoreCase = true) ->
                    "Google Sign-In was cancelled."
                else ->
                    "Google Sign-In could not complete (${t.message ?: "check Firebase Auth settings & network"}). You can also sign in with Email below."
            }
            Result.failure(IllegalStateException(friendly, t))
        }
    }

    suspend fun signInWithGoogle(activity: Activity): Result<AuthUserProfile> {
        val firebaseAuth = auth
            ?: return Result.failure(IllegalStateException("Firebase is not configured in this Android build. Ensure JARVIS_FIREBASE_API_KEY and JARVIS_FIREBASE_APP_ID are set."))
        val googleIdTokenResult = getGoogleIdToken(activity)
        val googleIdToken = googleIdTokenResult.getOrNull()
        if (googleIdToken != null) {
            return try {
                val firebaseCred = GoogleAuthProvider.getCredential(googleIdToken, null)
                val result = firebaseAuth.signInWithCredential(firebaseCred).await()
                val profile = result.user?.toProfile()
                    ?: return Result.failure(IllegalStateException("Firebase sign-in returned no user."))
                _currentUser.value = profile
                Result.success(profile)
            } catch (t: Throwable) {
                Result.failure(t)
            }
        }
        val credErr = googleIdTokenResult.exceptionOrNull()
        val credMsg = credErr?.message.orEmpty()
        // If user explicitly dismissed the account picker, do not pop open a browser immediately.
        if (credMsg.contains("cancelled", ignoreCase = true) ||
            credMsg.contains("canceled", ignoreCase = true)
        ) {
            return Result.failure(IllegalStateException("Google Sign-In was cancelled."))
        }
        // On sideloaded debug APKs without SHA-1 registered in Firebase Console, Credential Manager
        // throws NoCredentialException / DEVELOPER_ERROR. Fall back to Firebase browser OAuth.
        return signInWithGoogleWebFallback(activity, firebaseAuth)
    }

    suspend fun signUpWithEmail(
        email: String,
        password: String,
        displayName: String = ""
    ): Result<Pair<AuthUserProfile, Boolean>> {
        val firebaseAuth = auth
            ?: return Result.failure(IllegalStateException("Firebase is not configured in this Android build."))
        val cleanEmail = email.trim()
        return try {
            val result = firebaseAuth.createUserWithEmailAndPassword(cleanEmail, password).await()
            val fbUser = result.user
                ?: return Result.failure(IllegalStateException("Account creation returned no user."))
            val cleanName = displayName.trim().take(80)
            if (cleanName.isNotEmpty()) {
                runCatching {
                    fbUser.updateProfile(
                        UserProfileChangeRequest.Builder().setDisplayName(cleanName).build()
                    ).await()
                }
            }
            val verificationSent = runCatching {
                fbUser.sendEmailVerification().await()
                true
            }.getOrDefault(false)
            val profile = fbUser.toProfile()
            _currentUser.value = profile
            Result.success(profile to verificationSent)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun signInWithEmail(email: String, password: String): Result<AuthUserProfile> {
        val firebaseAuth = auth
            ?: return Result.failure(IllegalStateException("Firebase is not configured in this Android build."))
        return try {
            val result = firebaseAuth.signInWithEmailAndPassword(email.trim(), password).await()
            val profile = result.user?.toProfile()
                ?: return Result.failure(IllegalStateException("Sign-in returned no user."))
            _currentUser.value = profile
            Result.success(profile)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun sendVerificationEmail(): Result<Unit> {
        val fbUser = auth?.currentUser
            ?: return Result.failure(IllegalStateException("No signed-in user to verify."))
        return try {
            fbUser.sendEmailVerification().await()
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun reloadCurrentUser(): Result<AuthUserProfile?> {
        val fbUser = auth?.currentUser ?: return Result.success(null)
        return try {
            fbUser.reload().await()
            runCatching { fbUser.getIdToken(true).await() }
            val refreshed = auth.currentUser?.toProfile()
            _currentUser.value = refreshed
            Result.success(refreshed)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun sendPasswordReset(email: String): Result<String> {
        val firebaseAuth = auth
            ?: return Result.failure(IllegalStateException("Firebase is not configured in this Android build."))
        val err = AccountLifecycleRules.validateEmail(email)
        if (err != null) return Result.failure(IllegalArgumentException(err))
        return try {
            firebaseAuth.sendPasswordResetEmail(email.trim()).await()
            Result.success(AccountLifecycleRules.PASSWORD_RESET_NON_ENUMERATION_MESSAGE)
        } catch (e: FirebaseAuthInvalidUserException) {
            // Suppress missing-user errors to prevent account enumeration.
            Result.success(AccountLifecycleRules.PASSWORD_RESET_NON_ENUMERATION_MESSAGE)
        } catch (t: Throwable) {
            if (AccountLifecycleRules.shouldSuppressPasswordResetError(t::class.simpleName)) {
                Result.success(AccountLifecycleRules.PASSWORD_RESET_NON_ENUMERATION_MESSAGE)
            } else {
                Result.failure(t)
            }
        }
    }

    suspend fun linkGoogleAccount(activity: Activity): Result<AuthUserProfile> {
        val fbUser = auth?.currentUser
            ?: return Result.failure(IllegalStateException("Sign in before linking a Google account."))
        val googleIdToken = getGoogleIdToken(activity).getOrElse { return Result.failure(it) }
        return try {
            val firebaseCred = GoogleAuthProvider.getCredential(googleIdToken, null)
            val result = fbUser.linkWithCredential(firebaseCred).await()
            runCatching { result.user?.getIdToken(true)?.await() }
            val profile = result.user?.toProfile()
                ?: return Result.failure(IllegalStateException("Google linking returned no user."))
            _currentUser.value = profile
            Result.success(profile)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun reauthenticateWithPassword(password: String): Result<String> {
        val fbUser = auth?.currentUser
            ?: return Result.failure(IllegalStateException("No signed-in user session."))
        val email = fbUser.email?.trim().orEmpty()
        if (email.isEmpty()) {
            return Result.failure(IllegalStateException("No email address attached to this account."))
        }
        return try {
            val cred = EmailAuthProvider.getCredential(email, password)
            fbUser.reauthenticate(cred).await()
            val freshToken = fbUser.getIdToken(true).await().token
                ?: return Result.failure(IllegalStateException("Unable to refresh ID token after reauthentication."))
            Result.success(freshToken)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun reauthenticateWithGoogle(activity: Activity): Result<String> {
        val fbUser = auth?.currentUser
            ?: return Result.failure(IllegalStateException("No signed-in user session."))
        val googleIdToken = getGoogleIdToken(activity).getOrElse { return Result.failure(it) }
        return try {
            val cred = GoogleAuthProvider.getCredential(googleIdToken, null)
            fbUser.reauthenticate(cred).await()
            val freshToken = fbUser.getIdToken(true).await().token
                ?: return Result.failure(IllegalStateException("Unable to refresh ID token after reauthentication."))
            Result.success(freshToken)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun deleteCurrentUser(): Result<Unit> {
        val fbUser = auth?.currentUser ?: return Result.success(Unit)
        return try {
            fbUser.delete().await()
            _currentUser.value = null
            runCatching {
                CredentialManager.create(appContext).clearCredentialState(ClearCredentialStateRequest())
            }
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    suspend fun signOut() {
        auth?.signOut()
        _currentUser.value = null
        try {
            val manager = CredentialManager.create(appContext)
            manager.clearCredentialState(ClearCredentialStateRequest())
        } catch (_: Exception) {
            // Non-fatal on older Play Services versions
        }
    }

    fun release() {
        auth?.removeAuthStateListener(authListener)
    }

    private fun FirebaseUser.toProfile(): AuthUserProfile {
        val providers = providerData
            .map { it.providerId }
            .filter { it.isNotBlank() && it != "firebase" }
            .distinct()
        return AuthUserProfile(
            uid = uid,
            displayName = displayName?.takeIf { it.isNotBlank() } ?: (email ?: "Jarvis Operator"),
            email = email.orEmpty(),
            emailVerified = isEmailVerified,
            providerIds = providers
        )
    }
}
