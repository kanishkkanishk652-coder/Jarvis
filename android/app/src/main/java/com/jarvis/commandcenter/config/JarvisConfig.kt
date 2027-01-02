package com.jarvis.commandcenter.config

import android.content.Context
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.jarvis.commandcenter.BuildConfig
import java.net.URI

data class UrlValidationResult(
    val valid: Boolean,
    val normalizedUrl: String = "",
    val error: String? = null
)

object JarvisConfig {
    const val APP_VERSION: String = BuildConfig.VERSION_NAME
    const val FIRESTORE_DATABASE_ID: String = BuildConfig.FIRESTORE_DATABASE_ID
    const val FIREBASE_STORAGE_BUCKET: String = BuildConfig.FIREBASE_STORAGE_BUCKET
    const val DEFAULT_API_BASE_URL: String = BuildConfig.JARVIS_API_BASE_URL

    val ANDROID_CAPABILITIES: List<String> = listOf(
        "ui.control",
        "task.requester",
        "notifications.push",
        "voice.capture"
    )

    fun validateServerBaseUrl(rawUrl: String, isDebugBuild: Boolean = BuildConfig.DEBUG): UrlValidationResult {
        val trimmed = rawUrl.trim().trimEnd('/')
        if (trimmed.isEmpty()) {
            return UrlValidationResult(false, error = "Server base URL cannot be empty.")
        }
        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return UrlValidationResult(false, error = "Invalid URL format.")
        }
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        if (host.isEmpty()) {
            return UrlValidationResult(false, error = "Server URL must include a valid host.")
        }
        if (uri.rawUserInfo != null) {
            return UrlValidationResult(false, error = "Credentials inside URL are not permitted.")
        }
        val isLoopback = host == "localhost" || host == "127.0.0.1" || host == "10.0.2.2"
        if (scheme == "https") {
            return UrlValidationResult(true, normalizedUrl = trimmed)
        }
        if (scheme == "http" && isDebugBuild && isLoopback) {
            return UrlValidationResult(true, normalizedUrl = trimmed)
        }
        return UrlValidationResult(
            valid = false,
            error = if (scheme == "http") {
                "HTTPS is required for remote Jarvis servers (cleartext HTTP is restricted to debug emulator loopback)."
            } else {
                "Unsupported URL scheme; only HTTPS is permitted."
            }
        )
    }

    /**
     * Ensures FirebaseApp is initialized either from bundled google-services.json
     * or BuildConfig project parameters without embedding private keys in code.
     */
    fun ensureFirebaseInitialized(context: Context): Boolean {
        if (FirebaseApp.getApps(context).isNotEmpty()) {
            return true
        }
        val apiKey = BuildConfig.FIREBASE_API_KEY.trim()
        val appId = BuildConfig.FIREBASE_APP_ID.trim()
        val projectId = BuildConfig.FIREBASE_PROJECT_ID.trim()
        if (apiKey.isEmpty() || appId.isEmpty() || projectId.isEmpty()) {
            return false
        }
        val senderId = BuildConfig.FIREBASE_MESSAGING_SENDER_ID.trim()
        val optionsBuilder = FirebaseOptions.Builder()
            .setProjectId(projectId)
            .setApplicationId(appId)
            .setApiKey(apiKey)
        if (senderId.isNotEmpty()) {
            optionsBuilder.setGcmSenderId(senderId)
        }
        val storageBucket = FIREBASE_STORAGE_BUCKET.trim()
        if (storageBucket.isNotEmpty()) {
            optionsBuilder.setStorageBucket(storageBucket)
        }
        FirebaseApp.initializeApp(context.applicationContext, optionsBuilder.build())
        return true
    }
}
