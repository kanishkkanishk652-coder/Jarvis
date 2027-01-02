package com.jarvis.commandcenter.notifications

import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import com.jarvis.commandcenter.data.JarvisNavTab
import com.jarvis.commandcenter.data.JarvisNotificationItem
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest

interface NotificationStateStoragePort {
    fun readStateJson(ownerUid: String): String?
    fun writeStateJson(ownerUid: String, json: String)
    fun clearState(ownerUid: String)
}

/**
 * Persists notification delivery fingerprints and read/unread flags per authenticated Firebase UID
 * using the existing Android Keystore EncryptedSharedPreferences architecture.
 * Never persists auth tokens or credentials, and never falls back to plain MODE_PRIVATE prefs.
 */
class EncryptedNotificationStateStorage(context: Context) : NotificationStateStoragePort {
    private val appContext = context.applicationContext
    private val lock = Any()
    private val encryptedPrefs: SharedPreferences? = runCatching {
        val masterKey = MasterKey.Builder(appContext)
            .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
            .build()
        EncryptedSharedPreferences.create(
            appContext,
            PREFS_FILE_NAME,
            masterKey,
            EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
            EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM
        )
    }.getOrNull()

    private fun ownerKey(ownerUid: String): String {
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(ownerUid.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
            .take(24)
        return "notif_state_$digest"
    }

    override fun readStateJson(ownerUid: String): String? {
        if (ownerUid.isBlank()) return null
        synchronized(lock) {
            return encryptedPrefs?.getString(ownerKey(ownerUid), null)
        }
    }

    override fun writeStateJson(ownerUid: String, json: String) {
        if (ownerUid.isBlank()) return
        synchronized(lock) {
            encryptedPrefs?.edit()?.putString(ownerKey(ownerUid), json)?.apply()
        }
    }

    override fun clearState(ownerUid: String) {
        if (ownerUid.isBlank()) return
        synchronized(lock) {
            encryptedPrefs?.edit()?.remove(ownerKey(ownerUid))?.apply()
        }
    }

    companion object {
        private const val PREFS_FILE_NAME = "jarvis_notification_state_enc"
    }
}

data class PersistedNotificationEntry(
    val id: String,
    val fingerprint: String,
    val read: Boolean
)

data class NotificationReconcilePlan(
    val toPost: List<JarvisNotificationItem>,
    val toCancelIds: List<String>,
    val readIds: Set<String>
)

data class NotificationPushReconcileResult(
    val shouldPost: Boolean,
    val readIds: Set<String>
)

data class NotificationDeepLink(
    val notificationId: String,
    val targetTab: JarvisNavTab,
    val taskId: String? = null,
    val deviceId: String? = null
)

/**
 * Pure-Kotlin coordinator handling persistent notification deduplication,
 * content updates, stale alert removal, and per-user read/unread state.
 */
class NotificationPersistenceCoordinator(
    private val storage: NotificationStateStoragePort
) {
    private val lock = Any()

    fun fingerprintOf(item: JarvisNotificationItem): String =
        "${item.category}|${item.severity}|${item.title}|${item.body}|${item.timestampMs}"

    fun getReadIds(ownerUid: String): Set<String> {
        if (ownerUid.isBlank()) return emptySet()
        synchronized(lock) {
            return loadEntriesLocked(ownerUid).values
                .asSequence()
                .filter { it.read }
                .map { it.id }
                .toSet()
        }
    }

    fun getKnownIds(ownerUid: String): Set<String> {
        if (ownerUid.isBlank()) return emptySet()
        synchronized(lock) {
            return loadEntriesLocked(ownerUid).keys.toSet()
        }
    }

    fun reconcileIncoming(
        ownerUid: String,
        incoming: List<JarvisNotificationItem>,
        maxAlertsToPost: Int = 5
    ): NotificationReconcilePlan {
        if (ownerUid.isBlank()) {
            return NotificationReconcilePlan(emptyList(), emptyList(), emptySet())
        }
        synchronized(lock) {
            val previous = loadEntriesLocked(ownerUid)
            val incomingOrdered = incoming
                .filter { it.id.isNotBlank() }
                .distinctBy { it.id }
                .take(MAX_PERSISTED_ENTRIES)
            val incomingIds = incomingOrdered.map { it.id }.toSet()

            val toCancelIds = previous.keys.filter { it !in incomingIds }
            val toPostCandidates = ArrayList<JarvisNotificationItem>()
            val next = LinkedHashMap<String, PersistedNotificationEntry>(incomingOrdered.size)

            for (item in incomingOrdered) {
                val fp = fingerprintOf(item)
                val prev = previous[item.id]
                when {
                    prev == null -> {
                        toPostCandidates.add(item)
                        next[item.id] = PersistedNotificationEntry(
                            id = item.id,
                            fingerprint = fp,
                            read = item.read
                        )
                    }
                    prev.fingerprint.isEmpty() -> {
                        // Notification was tapped/marked read before its server payload arrived cleanly
                        next[item.id] = PersistedNotificationEntry(
                            id = item.id,
                            fingerprint = fp,
                            read = prev.read || item.read
                        )
                    }
                    prev.fingerprint == fp -> {
                        next[item.id] = prev.copy(read = prev.read || item.read)
                    }
                    else -> {
                        // Alert content changed: update system alert in-place and mark unread
                        toPostCandidates.add(item)
                        next[item.id] = PersistedNotificationEntry(
                            id = item.id,
                            fingerprint = fp,
                            read = false
                        )
                    }
                }
            }

            saveEntriesLocked(ownerUid, next)
            val readIds = next.values.asSequence().filter { it.read }.map { it.id }.toSet()
            return NotificationReconcilePlan(
                toPost = toPostCandidates.take(maxAlertsToPost.coerceAtLeast(0)),
                toCancelIds = toCancelIds,
                readIds = readIds
            )
        }
    }

    /**
     * Reconciles a single incoming FCM push notification against persisted fingerprints
     * without removing other active notifications. Shares the identical fingerprint store
     * with periodic WorkManager `reconcileIncoming` so duplicate notifications are prevented
     * regardless of arrival order.
     */
    fun reconcilePushItem(
        ownerUid: String,
        item: JarvisNotificationItem
    ): NotificationPushReconcileResult {
        if (ownerUid.isBlank() || item.id.isBlank()) {
            return NotificationPushReconcileResult(shouldPost = false, readIds = getReadIds(ownerUid))
        }
        synchronized(lock) {
            val entries = loadEntriesLocked(ownerUid)
            val fp = fingerprintOf(item)
            val prev = entries[item.id]
            val shouldPost: Boolean = when {
                prev == null -> {
                    entries[item.id] = PersistedNotificationEntry(
                        id = item.id,
                        fingerprint = fp,
                        read = item.read
                    )
                    !item.read
                }
                prev.fingerprint == fp -> {
                    if (item.read && !prev.read) {
                        entries[item.id] = prev.copy(read = true)
                    }
                    false
                }
                prev.fingerprint.isEmpty() -> {
                    entries[item.id] = prev.copy(fingerprint = fp, read = prev.read || item.read)
                    false
                }
                else -> {
                    entries[item.id] = PersistedNotificationEntry(
                        id = item.id,
                        fingerprint = fp,
                        read = false
                    )
                    true
                }
            }
            trimAndSaveLocked(ownerUid, entries)
            val readIds = entries.values.asSequence().filter { it.read }.map { it.id }.toSet()
            return NotificationPushReconcileResult(shouldPost = shouldPost, readIds = readIds)
        }
    }

    fun markRead(ownerUid: String, notificationId: String): Set<String> {
        if (ownerUid.isBlank() || notificationId.isBlank()) return getReadIds(ownerUid)
        synchronized(lock) {
            val entries = loadEntriesLocked(ownerUid)
            val existing = entries[notificationId]
            entries[notificationId] = existing?.copy(read = true)
                ?: PersistedNotificationEntry(id = notificationId, fingerprint = "", read = true)
            trimAndSaveLocked(ownerUid, entries)
            return entries.values.asSequence().filter { it.read }.map { it.id }.toSet()
        }
    }

    fun markAllRead(ownerUid: String, currentItems: List<JarvisNotificationItem>): Set<String> {
        if (ownerUid.isBlank()) return emptySet()
        synchronized(lock) {
            val entries = loadEntriesLocked(ownerUid)
            for (item in currentItems) {
                if (item.id.isBlank()) continue
                entries[item.id] = PersistedNotificationEntry(
                    id = item.id,
                    fingerprint = fingerprintOf(item),
                    read = true
                )
            }
            for ((key, value) in entries) {
                if (!value.read) {
                    entries[key] = value.copy(read = true)
                }
            }
            trimAndSaveLocked(ownerUid, entries)
            return entries.values.asSequence().filter { it.read }.map { it.id }.toSet()
        }
    }

    private fun loadEntriesLocked(ownerUid: String): LinkedHashMap<String, PersistedNotificationEntry> {
        val raw = storage.readStateJson(ownerUid) ?: return LinkedHashMap()
        val result = LinkedHashMap<String, PersistedNotificationEntry>()
        val root = runCatching { JSONObject(raw) }.getOrNull() ?: return result
        val arr = root.optJSONArray("entries") ?: return result
        for (i in 0 until arr.length()) {
            val obj = arr.optJSONObject(i) ?: continue
            val id = obj.optString("id").trim()
            if (id.isEmpty()) continue
            result[id] = PersistedNotificationEntry(
                id = id,
                fingerprint = obj.optString("fp"),
                read = obj.optBoolean("read", false)
            )
        }
        return result
    }

    private fun trimAndSaveLocked(
        ownerUid: String,
        entries: LinkedHashMap<String, PersistedNotificationEntry>
    ) {
        if (entries.size <= MAX_PERSISTED_ENTRIES) {
            saveEntriesLocked(ownerUid, entries)
            return
        }
        val kept = entries.values.toList().takeLast(MAX_PERSISTED_ENTRIES)
        val trimmed = LinkedHashMap<String, PersistedNotificationEntry>(kept.size)
        kept.forEach { trimmed[it.id] = it }
        saveEntriesLocked(ownerUid, trimmed)
    }

    private fun saveEntriesLocked(
        ownerUid: String,
        entries: Map<String, PersistedNotificationEntry>
    ) {
        val arr = JSONArray()
        for (entry in entries.values) {
            arr.put(
                JSONObject().apply {
                    put("id", entry.id)
                    put("fp", entry.fingerprint)
                    put("read", entry.read)
                }
            )
        }
        storage.writeStateJson(
            ownerUid,
            JSONObject().apply { put("entries", arr) }.toString()
        )
    }

    companion object {
        const val MAX_PERSISTED_ENTRIES = 120
    }
}

object NotificationInteractionRouter {
    fun resolveDeepLink(
        notificationId: String?,
        category: String?,
        taskId: String?,
        deviceId: String?
    ): NotificationDeepLink {
        val cleanId = notificationId?.trim().orEmpty()
        val cleanTaskId = taskId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanDeviceId = deviceId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanCategory = category?.trim()?.lowercase().orEmpty()

        val targetTab = when {
            cleanTaskId != null -> JarvisNavTab.Tasks
            cleanCategory in setOf("task_completed", "task_failed", "approval_required") -> JarvisNavTab.Tasks
            cleanDeviceId != null -> JarvisNavTab.Devices
            cleanCategory in setOf("device_offline", "device_revoked") -> JarvisNavTab.Devices
            else -> JarvisNavTab.Notifications
        }
        return NotificationDeepLink(
            notificationId = cleanId,
            targetTab = targetTab,
            taskId = cleanTaskId,
            deviceId = cleanDeviceId
        )
    }
}
