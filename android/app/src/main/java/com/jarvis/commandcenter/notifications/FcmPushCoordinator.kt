package com.jarvis.commandcenter.notifications

import com.jarvis.commandcenter.data.JarvisNotificationItem
import com.jarvis.commandcenter.security.DeviceCredentialVault
import com.jarvis.commandcenter.security.PushTokenVaultPort

data class ParsedFcmPush(
    val ownerUid: String,
    val notification: JarvisNotificationItem
)

/**
 * Pure-Kotlin parser for canonical data-only FCM HTTP v1 notification payloads.
 * Strictly drops payloads missing required fields or belonging to a different Firebase UID.
 */
object FcmPayloadParser {
    private val ALLOWED_CATEGORIES = setOf(
        "task_completed",
        "task_failed",
        "approval_required",
        "device_offline",
        "device_revoked",
        "system_alert"
    )

    fun parse(data: Map<String, String>, activeOwnerUid: String?): ParsedFcmPush? {
        val activeUid = activeOwnerUid?.trim().orEmpty()
        if (activeUid.isEmpty()) return null

        val payloadUid = data["ownerUid"]?.trim().orEmpty()
        if (payloadUid != activeUid) return null

        val id = data["id"]?.trim().orEmpty()
        val category = data["category"]?.trim().orEmpty()
        val title = data["title"]?.trim().orEmpty()
        val body = data["body"]?.trim().orEmpty()
        if (id.isEmpty() || title.isEmpty() || category !in ALLOWED_CATEGORIES) return null

        val severity = when (data["severity"]?.trim()?.lowercase()) {
            "error" -> "error"
            "warning" -> "warning"
            else -> "info"
        }
        val timestampMs = data["timestampMs"]?.trim()?.toLongOrNull() ?: 0L
        val taskId = data["taskId"]?.trim()?.takeIf { it.isNotEmpty() }
        val deviceId = data["deviceId"]?.trim()?.takeIf { it.isNotEmpty() }

        return ParsedFcmPush(
            ownerUid = payloadUid,
            notification = JarvisNotificationItem(
                id = id,
                category = category,
                severity = severity,
                title = title,
                body = body,
                timestampMs = timestampMs,
                taskId = taskId,
                deviceId = deviceId
            )
        )
    }
}

sealed interface FcmSyncDecision {
    data object SyncRequired : FcmSyncDecision
    data object AlreadySynced : FcmSyncDecision
    data object Blocked : FcmSyncDecision
}

/**
 * Pure-Kotlin decision helper governing FCM registration synchronization,
 * token rotation, account switching, sign-out, and device revocation.
 */
object FcmRegistrationCoordinator {
    fun evaluateSync(
        ownerUid: String?,
        deviceId: String?,
        fcmToken: String?,
        isRevoked: Boolean,
        hasDeviceCredential: Boolean,
        vault: PushTokenVaultPort
    ): FcmSyncDecision {
        val uid = ownerUid?.trim().orEmpty()
        val devId = deviceId?.trim().orEmpty()
        val token = fcmToken?.trim().orEmpty()
        if (uid.isEmpty() || devId.isEmpty() || token.isEmpty() || isRevoked || !hasDeviceCredential) {
            return FcmSyncDecision.Blocked
        }
        val tokenHash = DeviceCredentialVault.sha256Hex(token)
        return if (vault.isFcmTokenSynced(uid, devId, tokenHash)) {
            FcmSyncDecision.AlreadySynced
        } else {
            FcmSyncDecision.SyncRequired
        }
    }

    fun recordSynced(ownerUid: String, deviceId: String, fcmToken: String, vault: PushTokenVaultPort) {
        val tokenHash = DeviceCredentialVault.sha256Hex(fcmToken.trim())
        vault.saveFcmToken(fcmToken.trim())
        vault.markFcmTokenSynced(ownerUid, deviceId, tokenHash)
    }

    fun clearOnSignOutOrSwitch(vault: PushTokenVaultPort, purgeRawToken: Boolean) {
        if (purgeRawToken) {
            vault.clearAllFcmState()
        } else {
            vault.clearFcmSyncState()
        }
    }
}
