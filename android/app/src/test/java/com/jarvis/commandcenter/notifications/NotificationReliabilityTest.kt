package com.jarvis.commandcenter.notifications

import com.jarvis.commandcenter.data.ApiCallException
import com.jarvis.commandcenter.data.JarvisNavTab
import com.jarvis.commandcenter.data.JarvisNotificationItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

private class FakeNotificationStateStorage : NotificationStateStoragePort {
    private val map = HashMap<String, String>()
    override fun readStateJson(ownerUid: String): String? = map[ownerUid]
    override fun writeStateJson(ownerUid: String, json: String) {
        map[ownerUid] = json
    }
    override fun clearState(ownerUid: String) {
        map.remove(ownerUid)
    }
}

class NotificationReliabilityTest {

    private fun sampleItem(
        id: String,
        category: String = "approval_required",
        severity: String = "warning",
        title: String = "Approval Needed",
        body: String = "Confirm running desktop action",
        ts: Long = 1_700_000_000_000L,
        taskId: String? = "ct_1",
        deviceId: String? = "win_1"
    ) = JarvisNotificationItem(
        id = id,
        category = category,
        severity = severity,
        title = title,
        body = body,
        timestampMs = ts,
        taskId = taskId,
        deviceId = deviceId
    )

    @Test
    fun `persists notification state across restarts and suppresses duplicate alerts`() {
        val backingStore = FakeNotificationStateStorage()
        val firstRun = NotificationPersistenceCoordinator(backingStore)

        val alert1 = sampleItem(id = "approval_ct_1")
        val plan1 = firstRun.reconcileIncoming("uid_alpha", listOf(alert1))
        assertEquals(1, plan1.toPost.size)
        assertTrue(plan1.toCancelIds.isEmpty())
        assertTrue(plan1.readIds.isEmpty())

        // Simulate full process restart with fresh coordinator reading persisted state
        val restartedRun = NotificationPersistenceCoordinator(backingStore)
        val planAfterRestart = restartedRun.reconcileIncoming("uid_alpha", listOf(alert1))
        assertTrue("Unchanged alert must NOT re-post after restart", planAfterRestart.toPost.isEmpty())
        assertTrue(planAfterRestart.toCancelIds.isEmpty())
    }

    @Test
    fun `handles notification content updates and server-side removals accurately`() {
        val backingStore = FakeNotificationStateStorage()
        val coordinator = NotificationPersistenceCoordinator(backingStore)

        val initial = sampleItem(id = "offline_win_1", category = "device_offline", title = "Windows Offline", body = "Waiting...", ts = 1000L, taskId = null, deviceId = "win_1")
        val second = sampleItem(id = "done_ct_2", category = "task_completed", title = "Completed", body = "Done", ts = 2000L, taskId = "ct_2")

        coordinator.reconcileIncoming("uid_alpha", listOf(initial, second))
        coordinator.markRead("uid_alpha", "offline_win_1")
        assertTrue("offline_win_1" in coordinator.getReadIds("uid_alpha"))

        // Server removes done_ct_2 and updates offline_win_1 timestamp/body
        val updatedInitial = initial.copy(body = "Still offline after 15m", timestampMs = 3000L)
        val updatePlan = coordinator.reconcileIncoming("uid_alpha", listOf(updatedInitial))
        assertEquals(listOf("done_ct_2"), updatePlan.toCancelIds)
        assertEquals(listOf(updatedInitial), updatePlan.toPost)
        assertFalse("Updated alert becomes unread again", "offline_win_1" in updatePlan.readIds)
    }

    @Test
    fun `read and unread transitions persist per user and isolate accounts`() {
        val backingStore = FakeNotificationStateStorage()
        val coordinator = NotificationPersistenceCoordinator(backingStore)

        val a1 = sampleItem(id = "n_a1")
        val a2 = sampleItem(id = "n_a2")
        coordinator.reconcileIncoming("uid_alpha", listOf(a1, a2))

        val afterSingleRead = coordinator.markRead("uid_alpha", "n_a1")
        assertEquals(setOf("n_a1"), afterSingleRead)

        // Restart preserves single read flag without re-posting
        val restarted = NotificationPersistenceCoordinator(backingStore)
        assertEquals(setOf("n_a1"), restarted.getReadIds("uid_alpha"))
        val reconcileA = restarted.reconcileIncoming("uid_alpha", listOf(a1, a2))
        assertTrue(reconcileA.toPost.isEmpty())
        assertEquals(setOf("n_a1"), reconcileA.readIds)

        // Account B has isolated notification state
        assertTrue(restarted.getReadIds("uid_beta").isEmpty())
        val reconcileB = restarted.reconcileIncoming("uid_beta", listOf(a1))
        assertEquals(1, reconcileB.toPost.size)
        assertTrue(restarted.markAllRead("uid_alpha", listOf(a1, a2)).containsAll(setOf("n_a1", "n_a2")))
    }

    @Test
    fun `notification interaction routes to task or device cleanly`() {
        val taskLink = NotificationInteractionRouter.resolveDeepLink(
            notificationId = "approval_ct_99",
            category = "approval_required",
            taskId = "ct_99",
            deviceId = "win_1"
        )
        assertEquals(JarvisNavTab.Tasks, taskLink.targetTab)
        assertEquals("ct_99", taskLink.taskId)

        val deviceLink = NotificationInteractionRouter.resolveDeepLink(
            notificationId = "offline_win_1",
            category = "device_offline",
            taskId = null,
            deviceId = "win_1"
        )
        assertEquals(JarvisNavTab.Devices, deviceLink.targetTab)
        assertEquals("win_1", deviceLink.deviceId)
        assertNull(deviceLink.taskId)

        val systemLink = NotificationInteractionRouter.resolveDeepLink(
            notificationId = "recovery_1",
            category = "system_alert",
            taskId = null,
            deviceId = null
        )
        assertEquals(JarvisNavTab.Notifications, systemLink.targetTab)
    }

    @Test
    fun `workManager scheduling spec, account switching, and sign-out policies enforce OS constraints and auth boundaries`() {
        val spec = BackgroundSyncPolicy.buildPeriodicSyncSpec("uid_alpha")
        assertTrue(spec.repeatIntervalMinutes >= 15L)
        assertTrue(spec.requiresConnectedNetwork)
        assertTrue(spec.requiresBatteryNotLow)
        assertEquals("uid_alpha", spec.expectedOwnerUid)

        assertEquals(SyncScheduleAction.SCHEDULE, BackgroundSyncPolicy.resolveScheduleAction(null, "uid_alpha"))
        assertEquals(SyncScheduleAction.RESCHEDULE_ACCOUNT_CHANGED, BackgroundSyncPolicy.resolveScheduleAction("uid_alpha", "uid_beta"))
        assertEquals(SyncScheduleAction.CANCEL, BackgroundSyncPolicy.resolveScheduleAction("uid_alpha", null))

        assertTrue(BackgroundSyncPolicy.shouldAbortWorkerForAccount("uid_alpha", null))
        assertTrue(BackgroundSyncPolicy.shouldAbortWorkerForAccount("uid_alpha", "uid_beta"))
        assertFalse(BackgroundSyncPolicy.shouldAbortWorkerForAccount("uid_alpha", "uid_alpha"))
    }

    @Test
    fun `background worker retry policy retries offline IO errors safely and fails closed on invalid auth or max attempts`() {
        assertEquals(
            WorkerFailureDecision.RETRY,
            BackgroundSyncPolicy.classifyWorkerFailure(IOException("Unable to resolve host"), runAttemptCount = 0)
        )
        assertEquals(
            WorkerFailureDecision.RETRY,
            BackgroundSyncPolicy.classifyWorkerFailure(ApiCallException(503, "UNAVAILABLE", "Try later", retryable = true), runAttemptCount = 1)
        )
        assertEquals(
            WorkerFailureDecision.FAIL,
            BackgroundSyncPolicy.classifyWorkerFailure(ApiCallException(401, "UNAUTHORIZED", "Expired", retryable = false), runAttemptCount = 0)
        )
        assertEquals(
            WorkerFailureDecision.FAIL,
            BackgroundSyncPolicy.classifyWorkerFailure(ApiCallException(403, "DEVICE_REVOKED", "Revoked", retryable = false), runAttemptCount = 0)
        )
        assertEquals(
            WorkerFailureDecision.FAIL,
            BackgroundSyncPolicy.classifyWorkerFailure(IOException("Still offline"), runAttemptCount = BackgroundSyncPolicy.MAX_RETRY_ATTEMPTS)
        )
    }
}
