package com.jarvis.commandcenter.notifications

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import com.jarvis.commandcenter.data.ApiCallException
import java.io.IOException
import java.util.concurrent.TimeUnit

enum class SyncScheduleAction {
    CANCEL,
    SCHEDULE,
    RESCHEDULE_ACCOUNT_CHANGED
}

enum class WorkerFailureDecision {
    RETRY,
    FAIL
}

data class PeriodicSyncSpec(
    val uniqueWorkName: String,
    val repeatIntervalMinutes: Long,
    val flexIntervalMinutes: Long,
    val backoffSeconds: Long,
    val requiresConnectedNetwork: Boolean,
    val requiresBatteryNotLow: Boolean,
    val expectedOwnerUid: String
)

/**
 * Pure-Kotlin WorkManager scheduling, account-isolation, and retry classification rules.
 * Note: Android WorkManager periodic work runs opportunistically under OS battery/Doze limits
 * (15-minute minimum period) and never guarantees real-time push delivery.
 */
object BackgroundSyncPolicy {
    const val UNIQUE_WORK_NAME = "jarvis_periodic_overview_sync"
    const val KEY_EXPECTED_OWNER_UID = "expected_owner_uid"
    const val REPEAT_INTERVAL_MINUTES = 15L
    const val FLEX_INTERVAL_MINUTES = 5L
    const val BACKOFF_SECONDS = 30L
    const val MAX_RETRY_ATTEMPTS = 3

    fun buildPeriodicSyncSpec(ownerUid: String): PeriodicSyncSpec {
        return PeriodicSyncSpec(
            uniqueWorkName = UNIQUE_WORK_NAME,
            repeatIntervalMinutes = REPEAT_INTERVAL_MINUTES,
            flexIntervalMinutes = FLEX_INTERVAL_MINUTES,
            backoffSeconds = BACKOFF_SECONDS,
            requiresConnectedNetwork = true,
            requiresBatteryNotLow = true,
            expectedOwnerUid = ownerUid.trim()
        )
    }

    fun resolveScheduleAction(previousUid: String?, nextUid: String?): SyncScheduleAction {
        val next = nextUid?.trim()?.takeIf { it.isNotEmpty() } ?: return SyncScheduleAction.CANCEL
        val prev = previousUid?.trim()?.takeIf { it.isNotEmpty() }
        return if (prev != null && prev != next) {
            SyncScheduleAction.RESCHEDULE_ACCOUNT_CHANGED
        } else {
            SyncScheduleAction.SCHEDULE
        }
    }

    fun shouldAbortWorkerForAccount(expectedUid: String?, currentUid: String?): Boolean {
        val current = currentUid?.trim()?.takeIf { it.isNotEmpty() } ?: return true
        val expected = expectedUid?.trim()?.takeIf { it.isNotEmpty() } ?: return true
        return current != expected
    }

    fun classifyWorkerFailure(
        error: Throwable?,
        runAttemptCount: Int,
        maxRetryAttempts: Int = MAX_RETRY_ATTEMPTS
    ): WorkerFailureDecision {
        if (runAttemptCount >= maxRetryAttempts) {
            return WorkerFailureDecision.FAIL
        }
        return when (error) {
            is ApiCallException -> {
                if (error.httpStatus == 401 || error.httpStatus == 403 || error.errorCode == "DEVICE_REVOKED") {
                    WorkerFailureDecision.FAIL
                } else if (error.retryable || error.httpStatus == 0 || error.httpStatus == 429 || error.httpStatus >= 500) {
                    WorkerFailureDecision.RETRY
                } else {
                    WorkerFailureDecision.FAIL
                }
            }
            is IOException -> WorkerFailureDecision.RETRY
            else -> WorkerFailureDecision.FAIL
        }
    }
}

/**
 * Schedules and cancels WorkManager periodic overview synchronization under Android
 * network & battery constraints without ever storing auth tokens in WorkManager Data.
 */
object BackgroundSyncScheduler {

    fun schedulePeriodicSync(
        context: Context,
        ownerUid: String,
        replaceExisting: Boolean = false
    ) {
        val cleanUid = ownerUid.trim()
        if (cleanUid.isEmpty()) {
            cancelPeriodicSync(context)
            return
        }
        val spec = BackgroundSyncPolicy.buildPeriodicSyncSpec(cleanUid)
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(if (spec.requiresConnectedNetwork) NetworkType.CONNECTED else NetworkType.NOT_REQUIRED)
            .setRequiresBatteryNotLow(spec.requiresBatteryNotLow)
            .build()

        val input = Data.Builder()
            .putString(BackgroundSyncPolicy.KEY_EXPECTED_OWNER_UID, spec.expectedOwnerUid)
            .build()

        val request = PeriodicWorkRequestBuilder<JarvisBackgroundSyncWorker>(
            spec.repeatIntervalMinutes,
            TimeUnit.MINUTES,
            spec.flexIntervalMinutes,
            TimeUnit.MINUTES
        )
            .setConstraints(constraints)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, spec.backoffSeconds, TimeUnit.SECONDS)
            .setInputData(input)
            .addTag("owner:$cleanUid")
            .build()

        val policy = if (replaceExisting) {
            ExistingPeriodicWorkPolicy.CANCEL_AND_REENQUEUE
        } else {
            ExistingPeriodicWorkPolicy.UPDATE
        }

        WorkManager.getInstance(context.applicationContext)
            .enqueueUniquePeriodicWork(spec.uniqueWorkName, policy, request)
    }

    fun cancelPeriodicSync(context: Context) {
        WorkManager.getInstance(context.applicationContext)
            .cancelUniqueWork(BackgroundSyncPolicy.UNIQUE_WORK_NAME)
    }
}
