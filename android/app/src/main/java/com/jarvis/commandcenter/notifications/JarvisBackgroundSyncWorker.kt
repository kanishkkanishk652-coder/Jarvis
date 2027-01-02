package com.jarvis.commandcenter.notifications

import android.content.Context
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import com.jarvis.commandcenter.data.ApiCallException
import com.jarvis.commandcenter.data.AuthRepository
import com.jarvis.commandcenter.data.JarvisApiClient
import com.jarvis.commandcenter.security.DeviceCredentialVault
import com.jarvis.commandcenter.security.DeviceLifecycleCoordinator

/**
 * OS-scheduled periodic background worker synchronizing task status, device state,
 * and persistent alerts using the existing Firebase Auth session and /api/jarvis/android/overview.
 *
 * Uses periodic WorkManager (~15 min min cadence when connected & battery not low);
 * does not claim real-time background delivery and stops immediately if signed out or switched.
 */
class JarvisBackgroundSyncWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val authRepo = AuthRepository(applicationContext)
        try {
            if (!authRepo.isFirebaseConfigured) {
                return Result.success()
            }
            val expectedUid = inputData.getString(BackgroundSyncPolicy.KEY_EXPECTED_OWNER_UID)
            val currentUser = authRepo.currentUser.value
            if (currentUser == null) {
                BackgroundSyncScheduler.cancelPeriodicSync(applicationContext)
                return Result.success()
            }
            if (BackgroundSyncPolicy.shouldAbortWorkerForAccount(expectedUid, currentUser.uid)) {
                return Result.success()
            }

            val vault = DeviceCredentialVault(applicationContext)
            val lifecycleCoordinator = DeviceLifecycleCoordinator(vault)
            val apiClient = JarvisApiClient(
                authRepository = authRepo,
                vault = vault,
                serverBaseUrlProvider = { vault.getServerBaseUrl() },
                lifecycleCoordinator = lifecycleCoordinator
            )
            val notificationManager = JarvisNotificationManager(applicationContext)

            val overviewResult = apiClient.fetchOverview()
            val payload = overviewResult.getOrNull()
            if (payload != null) {
                lifecycleCoordinator.reconcileOverview(currentUser.uid, payload.devices)
                notificationManager.reconcileAndDispatch(currentUser.uid, payload.notifications)
                return Result.success()
            }

            val err = overviewResult.exceptionOrNull()
            if (err is ApiCallException && err.errorCode == "DEVICE_REVOKED") {
                val revokedId = vault.currentDeviceId(currentUser.uid)
                if (!revokedId.isNullOrBlank()) {
                    lifecycleCoordinator.handleDeviceRevoked(currentUser.uid, revokedId)
                }
            }
            return when (BackgroundSyncPolicy.classifyWorkerFailure(err, runAttemptCount)) {
                WorkerFailureDecision.RETRY -> Result.retry()
                WorkerFailureDecision.FAIL -> Result.failure()
            }
        } finally {
            authRepo.release()
        }
    }
}
