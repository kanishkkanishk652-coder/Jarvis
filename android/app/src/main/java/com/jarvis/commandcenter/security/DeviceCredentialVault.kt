package com.jarvis.commandcenter.security

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.jarvis.commandcenter.config.JarvisConfig
import java.util.UUID

data class VaultDiagnostics(
    val available: Boolean,
    val backedByKeystore: Boolean,
    val hasDeviceCredential: Boolean,
    val deviceId: String?,
    val boundOwnerUid: String?,
    val revoked: Boolean = false,
    val error: String? = null
)

/**
 * Stage 9 Native Android Device Credential Vault.
 *
 * Stores per-device registration identity and raw deviceCredential strictly inside
 * Android Keystore-backed EncryptedSharedPreferences (AES256_GCM / AES256_SIV).
 * Fails closed if hardware/OS keystore initialization fails; never falls back to
 * plaintext SharedPreferences, WebView storage, Firestore, or logs.
 */
class DeviceCredentialVault(context: Context) : CredentialVaultPort {

    private val appContext = context.applicationContext
    private val lock = Any()

    private val encryptedPrefs: SharedPreferences?
    private val initError: String?

    init {
        var prefs: SharedPreferences? = null
        var err: String? = null
        try {
            val masterKey = MasterKey.Builder(appContext)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            prefs = EncryptedSharedPreferences.create(
                appContext,
                PREFS_FILE_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
            )
        } catch (t: Throwable) {
            err = "Android Keystore encrypted storage unavailable: ${t.javaClass.simpleName}"
        }
        encryptedPrefs = prefs
        initError = err
    }

    override fun isAvailable(): Boolean = encryptedPrefs != null

    override fun currentDeviceId(ownerUid: String): String? {
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return null
            val storedOwner = prefs.getString(KEY_OWNER_UID, null)
            if (storedOwner != ownerUid) return null
            return prefs.getString(KEY_DEVICE_ID, null)?.takeIf { it.isNotBlank() }
        }
    }

    override fun isDeviceRevoked(ownerUid: String): Boolean {
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return false
            return prefs.getString(KEY_REVOKED_FOR_OWNER, null) == ownerUid
        }
    }

    override fun markDeviceRevokedAndClear(ownerUid: String, revokedDeviceId: String?) {
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return
            prefs.edit()
                .remove(KEY_DEVICE_CREDENTIAL)
                .remove(KEY_DEVICE_ID)
                .putString(KEY_OWNER_UID, ownerUid)
                .putString(KEY_REVOKED_FOR_OWNER, ownerUid)
                .putString(KEY_REVOKED_DEVICE_ID, revokedDeviceId.orEmpty())
                .apply()
        }
    }

    override fun mintFreshDeviceIdAfterRevocation(ownerUid: String): String {
        synchronized(lock) {
            val newId = newAndroidDeviceId()
            val prefs = encryptedPrefs ?: return newId
            prefs.edit()
                .remove(KEY_DEVICE_CREDENTIAL)
                .remove(KEY_REVOKED_FOR_OWNER)
                .remove(KEY_REVOKED_DEVICE_ID)
                .putString(KEY_OWNER_UID, ownerUid)
                .putString(KEY_DEVICE_ID, newId)
                .apply()
            return newId
        }
    }

    override fun getOrCreateDeviceId(ownerUid: String): String {
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return "android-ephemeral-${UUID.randomUUID().toString().take(8)}"
            val existingOwner = prefs.getString(KEY_OWNER_UID, null)
            val existingId = prefs.getString(KEY_DEVICE_ID, null)
            if (!existingId.isNullOrBlank() && (existingOwner == null || existingOwner == ownerUid)) {
                if (existingOwner == null) {
                    prefs.edit().putString(KEY_OWNER_UID, ownerUid).apply()
                }
                return existingId
            }
            val newId = newAndroidDeviceId()
            val editor = prefs.edit()
                .remove(KEY_DEVICE_CREDENTIAL)
                .putString(KEY_OWNER_UID, ownerUid)
                .putString(KEY_DEVICE_ID, newId)
            if (existingOwner != null && existingOwner != ownerUid) {
                editor.remove(KEY_REVOKED_FOR_OWNER).remove(KEY_REVOKED_DEVICE_ID)
            }
            editor.apply()
            return newId
        }
    }

    override fun storeDeviceCredential(ownerUid: String, deviceId: String, credential: String): Boolean {
        if (credential.isBlank() || deviceId.isBlank() || ownerUid.isBlank()) return false
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return false
            prefs.edit()
                .putString(KEY_OWNER_UID, ownerUid)
                .putString(KEY_DEVICE_ID, deviceId)
                .putString(KEY_DEVICE_CREDENTIAL, credential)
                .remove(KEY_REVOKED_FOR_OWNER)
                .remove(KEY_REVOKED_DEVICE_ID)
                .apply()
            return true
        }
    }

    override fun readCredentialForTransport(ownerUid: String, deviceId: String): String? {
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return null
            if (prefs.getString(KEY_REVOKED_FOR_OWNER, null) == ownerUid) {
                return null
            }
            val storedOwner = prefs.getString(KEY_OWNER_UID, null)
            val storedId = prefs.getString(KEY_DEVICE_ID, null)
            if (storedOwner != ownerUid || storedId != deviceId) {
                return null
            }
            return prefs.getString(KEY_DEVICE_CREDENTIAL, null)?.takeIf { it.isNotBlank() }
        }
    }

    override fun clearDeviceCredential() {
        synchronized(lock) {
            encryptedPrefs?.edit()?.remove(KEY_DEVICE_CREDENTIAL)?.apply()
        }
    }

    fun wipeAll() {
        synchronized(lock) {
            encryptedPrefs?.edit()?.clear()?.apply()
        }
    }

    fun saveServerBaseUrl(url: String): Boolean {
        val check = JarvisConfig.validateServerBaseUrl(url)
        if (!check.valid) return false
        synchronized(lock) {
            val prefs = encryptedPrefs ?: return false
            prefs.edit().putString(KEY_SERVER_BASE_URL, check.normalizedUrl).apply()
            return true
        }
    }

    fun getServerBaseUrl(): String {
        synchronized(lock) {
            val stored = encryptedPrefs?.getString(KEY_SERVER_BASE_URL, null)
            if (!stored.isNullOrBlank()) {
                val check = JarvisConfig.validateServerBaseUrl(stored)
                if (check.valid) return check.normalizedUrl
            }
            return JarvisConfig.DEFAULT_API_BASE_URL
        }
    }

    fun getDiagnostics(currentOwnerUid: String?): VaultDiagnostics {
        synchronized(lock) {
            val prefs = encryptedPrefs
            if (prefs == null) {
                return VaultDiagnostics(
                    available = false,
                    backedByKeystore = false,
                    hasDeviceCredential = false,
                    deviceId = null,
                    boundOwnerUid = null,
                    revoked = false,
                    error = initError ?: "Encrypted vault unavailable"
                )
            }
            val storedOwner = prefs.getString(KEY_OWNER_UID, null)
            val matchesOwner = currentOwnerUid == null || storedOwner == currentOwnerUid
            val revoked = currentOwnerUid != null && prefs.getString(KEY_REVOKED_FOR_OWNER, null) == currentOwnerUid
            val storedId = if (matchesOwner && !revoked) prefs.getString(KEY_DEVICE_ID, null) else null
            val hasCred = matchesOwner && !revoked && !prefs.getString(KEY_DEVICE_CREDENTIAL, null).isNullOrBlank()
            return VaultDiagnostics(
                available = true,
                backedByKeystore = true,
                hasDeviceCredential = hasCred,
                deviceId = storedId,
                boundOwnerUid = storedOwner,
                revoked = revoked
            )
        }
    }

    companion object {
        private const val PREFS_FILE_NAME = "jarvis_android_device_vault_enc"
        private const val KEY_OWNER_UID = "owner_uid"
        private const val KEY_DEVICE_ID = "device_id"
        private const val KEY_DEVICE_CREDENTIAL = "device_credential"
        private const val KEY_SERVER_BASE_URL = "server_base_url"
        private const val KEY_REVOKED_FOR_OWNER = "revoked_for_owner_uid"
        private const val KEY_REVOKED_DEVICE_ID = "revoked_device_id"

        fun newAndroidDeviceId(): String =
            "android_${UUID.randomUUID().toString().replace("-", "").take(16)}"
    }
}
