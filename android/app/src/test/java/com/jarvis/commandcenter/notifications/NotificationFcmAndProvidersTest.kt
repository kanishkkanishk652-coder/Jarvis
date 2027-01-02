package com.jarvis.commandcenter.notifications

import com.jarvis.commandcenter.data.JarvisJsonParser
import com.jarvis.commandcenter.data.JarvisNotificationItem
import com.jarvis.commandcenter.security.PushTokenVaultPort
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class InMemoryPushStateStorage : NotificationStateStoragePort {
    private val map = HashMap<String, String>()
    override fun readStateJson(ownerUid: String): String? = map[ownerUid]
    override fun writeStateJson(ownerUid: String, json: String) {
        map[ownerUid] = json
    }
    override fun clearState(ownerUid: String) {
        map.remove(ownerUid)
    }
}

private class InMemoryPushTokenVault : PushTokenVaultPort {
    private var fcmToken: String? = null
    private var syncedOwner: String? = null
    private var syncedDeviceId: String? = null
    private var syncedHash: String? = null

    override fun saveFcmToken(token: String) {
        fcmToken = token
    }

    override fun readFcmToken(): String? = fcmToken

    override fun markFcmTokenSynced(ownerUid: String, deviceId: String, tokenHash: String) {
        syncedOwner = ownerUid
        syncedDeviceId = deviceId
        syncedHash = tokenHash
    }

    override fun isFcmTokenSynced(ownerUid: String, deviceId: String, tokenHash: String): Boolean {
        return syncedOwner == ownerUid && syncedDeviceId == deviceId && syncedHash == tokenHash
    }

    override fun clearFcmSyncState() {
        syncedOwner = null
        syncedDeviceId = null
        syncedHash = null
    }

    override fun clearAllFcmState() {
        fcmToken = null
        clearFcmSyncState()
    }
}

class NotificationFcmAndProvidersTest {

    @Test
    fun `fcm payload parser enforces active ownerUid and valid categories`() {
        val validData = mapOf(
            "id" to "approval_ct_77",
            "ownerUid" to "uid_alpha",
            "category" to "approval_required",
            "severity" to "warning",
            "title" to "Approval Needed: desktop.action_batch",
            "body" to "Confirm locally on Windows",
            "timestampMs" to "1700000001234",
            "taskId" to "ct_77",
            "deviceId" to "win_1"
        )
        val parsed = FcmPayloadParser.parse(validData, activeOwnerUid = "uid_alpha")
        assertNotNull(parsed)
        assertEquals("approval_ct_77", parsed!!.notification.id)
        assertEquals("ct_77", parsed.notification.taskId)

        // Cross-account push must be dropped immediately
        assertNull(FcmPayloadParser.parse(validData, activeOwnerUid = "uid_beta"))
        // Signed-out drop
        assertNull(FcmPayloadParser.parse(validData, activeOwnerUid = null))
        // Unsupported category drop
        assertNull(FcmPayloadParser.parse(validData + ("category" to "unknown_cat"), activeOwnerUid = "uid_alpha"))
    }

    @Test
    fun `fcm push and periodic workmanager suppress duplicate notifications in either arrival order`() {
        val storage = InMemoryPushStateStorage()
        val coordinator = NotificationPersistenceCoordinator(storage)

        val item = JarvisNotificationItem(
            id = "done_ct_101",
            category = "task_completed",
            severity = "info",
            title = "Completed: windows.health_check",
            body = "Windows agent healthy",
            timestampMs = 1700000005000L,
            taskId = "ct_101",
            deviceId = "win_1"
        )
        val unrelated = JarvisNotificationItem(
            id = "offline_win_2",
            category = "device_offline",
            severity = "warning",
            title = "Windows Offline: Desktop 2",
            body = "Remote execution waits until Windows agent reconnects.",
            timestampMs = 1700000002000L,
            deviceId = "win_2"
        )

        // Seed unrelated notification first
        coordinator.reconcileIncoming("uid_alpha", listOf(unrelated))

        // Order A: FCM arrives first, then WorkManager polls full overview list
        val fcmRes1 = coordinator.reconcilePushItem("uid_alpha", item)
        assertTrue("First FCM arrival must post", fcmRes1.shouldPost)
        val wmPlanAfterFcm = coordinator.reconcileIncoming("uid_alpha", listOf(item, unrelated))
        assertTrue("WorkManager must not duplicate FCM item or unrelated item", wmPlanAfterFcm.toPost.isEmpty())
        assertTrue("FCM single-item merge must preserve unrelated items", wmPlanAfterFcm.toCancelIds.isEmpty())

        // Order B: WorkManager arrives first, then FCM push arrives for item2
        val item2 = item.copy(id = "done_ct_102", taskId = "ct_102", timestampMs = 1700000009000L)
        val wmPlan2 = coordinator.reconcileIncoming("uid_alpha", listOf(item, unrelated, item2))
        assertEquals(listOf(item2), wmPlan2.toPost)

        val fcmRes2 = coordinator.reconcilePushItem("uid_alpha", item2)
        assertFalse("FCM arriving after WorkManager with identical fingerprint must not duplicate", fcmRes2.shouldPost)

        // Content mutation re-alerts cleanly
        val updatedItem2 = item2.copy(body = "Completed with warnings", timestampMs = 1700000010000L)
        assertTrue(coordinator.reconcilePushItem("uid_alpha", updatedItem2).shouldPost)
    }

    @Test
    fun `fcm registration coordinator handles rotation, account switch, sign-out, and revocation`() {
        val vault = InMemoryPushTokenVault()

        // Revoked device is always blocked
        assertEquals(
            FcmSyncDecision.Blocked,
            FcmRegistrationCoordinator.evaluateSync("uid_a", "dev_1", "tok_1", isRevoked = true, hasDeviceCredential = true, vault = vault)
        )

        // Initial token requires sync
        assertEquals(
            FcmSyncDecision.SyncRequired,
            FcmRegistrationCoordinator.evaluateSync("uid_a", "dev_1", "tok_1", isRevoked = false, hasDeviceCredential = true, vault = vault)
        )
        FcmRegistrationCoordinator.recordSynced("uid_a", "dev_1", "tok_1", vault)

        // Same owner + device + token is already synced
        assertEquals(
            FcmSyncDecision.AlreadySynced,
            FcmRegistrationCoordinator.evaluateSync("uid_a", "dev_1", "tok_1", isRevoked = false, hasDeviceCredential = true, vault = vault)
        )

        // Rotated token requires sync
        assertEquals(
            FcmSyncDecision.SyncRequired,
            FcmRegistrationCoordinator.evaluateSync("uid_a", "dev_1", "tok_2", isRevoked = false, hasDeviceCredential = true, vault = vault)
        )

        // Account switch requires fresh sync even for same token
        assertEquals(
            FcmSyncDecision.SyncRequired,
            FcmRegistrationCoordinator.evaluateSync("uid_b", "dev_2", "tok_1", isRevoked = false, hasDeviceCredential = true, vault = vault)
        )

        // Sign-out clears token & sync state
        FcmRegistrationCoordinator.clearOnSignOutOrSwitch(vault, purgeRawToken = true)
        assertNull(vault.readFcmToken())
    }

    @Test
    fun `json parser handles account-encrypted providers status and masked credentials`() {
        val overviewJson = JSONObject().apply {
            put("ownerId", "fb:uid_alpha")
            put("devices", JSONArray())
            put("cloudTasks", JSONArray())
            put("supervisorTasks", JSONArray())
            put("supervisorHistory", JSONArray())
            put("notifications", JSONArray())
            put("pushStatus", JSONObject().apply {
                put("dispatchConfigured", false)
                put("registeredDeviceIds", JSONArray().put("and_phone_1"))
            })
            put("providers", JSONObject().apply {
                put("vaultMode", "account-encrypted")
                put("activeTextProvider", "groq")
                put("effectiveTextProvider", "groq")
                put("effectiveTextModel", "llama-3.3-70b-versatile")
                put("aiConfigured", true)
                put("geminiLiveReady", true)
                put("geminiStatus", "connected")
                put("webSearchConfigured", true)
                put("envFallbackAllowed", true)
                put("providers", JSONArray().put(
                    JSONObject().apply {
                        put("slot", "groq")
                        put("label", "Groq")
                        put("configured", true)
                        put("status", "connected")
                        put("source", "account")
                        put("maskedKey", "••••9876")
                        put("model", "llama-3.3-70b-versatile")
                        put("defaultModel", "llama-3.3-70b-versatile")
                    }
                ))
            })
        }

        val parsed = JarvisJsonParser.parseOverview(overviewJson)
        assertEquals("account-encrypted", parsed.providers.vaultMode)
        assertEquals("groq", parsed.providers.activeTextProvider)
        assertEquals(listOf("and_phone_1"), parsed.pushRegisteredDeviceIds)
        assertFalse(parsed.pushDispatchConfigured)
        assertEquals(1, parsed.providers.providers.size)
        assertEquals("••••9876", parsed.providers.providers[0].maskedKey)
        assertEquals("account", parsed.providers.providers[0].source)

        val saveBody = JarvisJsonParser.buildProviderKeyBody("groq", "  gsk_new_1234  ", "llama-3.3-70b-versatile", null)
        assertEquals("groq", saveBody.getString("slot"))
        assertEquals("gsk_new_1234", saveBody.getString("apiKey"))
        assertEquals("llama-3.3-70b-versatile", saveBody.getString("model"))
    }
}
