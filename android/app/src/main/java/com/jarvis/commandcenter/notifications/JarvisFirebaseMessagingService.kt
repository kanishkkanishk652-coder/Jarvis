package com.jarvis.commandcenter.notifications

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import com.jarvis.commandcenter.data.AuthRepository
import com.jarvis.commandcenter.data.JarvisApiClient
import com.jarvis.commandcenter.security.DeviceCredentialVault
import com.jarvis.commandcenter.security.DeviceLifecycleCoordinator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch

/**
 * Firebase Cloud Messaging service receiving data-only push alerts and handling
 * secure FCM registration token rotation.
 *
 * Security invariants:
 * - Never logs raw FCM tokens or Bearer tokens.
 * - Never writes FCM tokens to Firestore or ordinary SharedPreferences.
 * - Drops push payloads whose `ownerUid` does not match the active signed-in Firebase user.
 * - Routes every alert through `JarvisNotificationManager.reconcilePushAndDispatch` so
 *   periodic WorkManager sync and FCM share identical persisted fingerprints (zero duplicates).
 */
class JarvisFirebaseMessagingService : FirebaseMessagingService() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        val cleanToken = token.trim()
        if (cleanToken.isEmpty()) return

        val vault = DeviceCredentialVault(applicationContext)
        vault.saveFcmToken(cleanToken)
        vault.clearFcmSyncState()

        serviceScope.launch {
            val authRepo = AuthRepository(applicationContext)
            try {
                val uid = authRepo.currentUser.value?.uid ?: return@launch
                val lifecycle = DeviceLifecycleCoordinator(vault)
                if (!lifecycle.shouldRunHeartbeat(uid)) return@launch
                val deviceId = vault.currentDeviceId(uid) ?: return@launch
                val apiClient = JarvisApiClient(
                    authRepository = authRepo,
                    vault = vault,
                    serverBaseUrlProvider = { vault.getServerBaseUrl() },
                    lifecycleCoordinator = lifecycle
                )
                apiClient.registerFcmPushToken(uid, deviceId, cleanToken)
            } finally {
                authRepo.release()
            }
        }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)
        if (message.data.isEmpty()) return

        val authRepo = AuthRepository(applicationContext)
        try {
            val uid = authRepo.currentUser.value?.uid ?: return
            val vault = DeviceCredentialVault(applicationContext)
            val lifecycle = DeviceLifecycleCoordinator(vault)
            val parsed = FcmPayloadParser.parse(message.data, activeOwnerUid = uid) ?: return

            if (parsed.notification.category == "device_revoked") {
                val targetDeviceId = parsed.notification.deviceId
                val localDeviceId = vault.currentDeviceId(uid)
                if (!targetDeviceId.isNullOrBlank() && targetDeviceId == localDeviceId) {
                    lifecycle.handleDeviceRevoked(uid, targetDeviceId)
                }
            }

            val notificationManager = JarvisNotificationManager(applicationContext)
            notificationManager.reconcilePushAndDispatch(uid, parsed.notification)
        } finally {
            authRepo.release()
        }
    }

    override fun onDestroy() {
        serviceScope.cancel()
        super.onDestroy()
    }
}
