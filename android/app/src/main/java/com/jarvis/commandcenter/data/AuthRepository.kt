package com.jarvis.commandcenter.data

import android.app.Activity
import android.content.Context
import androidx.credentials.ClearCredentialStateRequest
import androidx.credentials.CredentialManager
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import com.google.android.libraries.identity.googleid.GetGoogleIdOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.FirebaseUser
import com.google.firebase.auth.GoogleAuthProvider
import com.jarvis.commandcenter.BuildConfig
import com.jarvis.commandcenter.config.JarvisConfig
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.tasks.await

data class AuthUserProfile(
    val uid: String,
    val displayName: String,
    val email: String
)

interface AuthTokenProvider {
    suspend fun getIdToken(forceRefresh: Boolean = false): String?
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

    suspend fun signInWithGoogle(activity: Activity): Result<AuthUserProfile> {
        val firebaseAuth = auth
            ?: return Result.failure(IllegalStateException("Firebase is not configured in this Android build. Add android/app/google-services.json first."))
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
                val firebaseCred = GoogleAuthProvider.getCredential(googleCred.idToken, null)
                val result = firebaseAuth.signInWithCredential(firebaseCred).await()
                val profile = result.user?.toProfile()
                    ?: return Result.failure(IllegalStateException("Firebase sign-in returned no user."))
                _currentUser.value = profile
                Result.success(profile)
            } else {
                Result.failure(IllegalStateException("Unexpected credential type returned."))
            }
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
        return AuthUserProfile(
            uid = uid,
            displayName = displayName?.takeIf { it.isNotBlank() } ?: (email ?: "Jarvis Operator"),
            email = email.orEmpty()
        )
    }
}
