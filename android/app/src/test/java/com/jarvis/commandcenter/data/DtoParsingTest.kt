package com.jarvis.commandcenter.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DtoParsingTest {

    @Test
    fun `parseOverview parses devices, cloudTasks, supervisorTasks, notifications, and intelligence snapshot`() {
        val json = JSONObject(
            """
            {
              "ownerId": "fb:op_1",
              "devices": [
                {
                  "deviceId": "win_box_1",
                  "ownerId": "fb:op_1",
                  "deviceType": "windows",
                  "displayName": "Workstation Pro",
                  "appVersion": "0.7.3",
                  "capabilities": ["desktop.uia", "desktop.input"],
                  "status": "active",
                  "online": true,
                  "lastSeenAtMs": 1700000005000,
                  "credentialVersion": 3,
                  "hasCredential": true
                }
              ],
              "cloudTasks": [
                {
                  "taskId": "ct_101",
                  "ownerId": "fb:op_1",
                  "createdByDeviceId": "android_1",
                  "targetDeviceId": "win_box_1",
                  "claimedByDeviceId": "",
                  "taskType": "desktop.skill_run",
                  "state": "WAITING_FOR_APPROVAL",
                  "requiresLocalApproval": true,
                  "approvalState": "pending_local_approval",
                  "approvalPrompt": "Confirm running open_notepad?",
                  "progressPct": 15,
                  "stage": "awaiting_windows_confirmation",
                  "resultSummary": "",
                  "errorCode": "",
                  "errorMessage": "",
                  "createdAtMs": 1700000001000,
                  "updatedAtMs": 1700000004000,
                  "expiresAtMs": 1700000600000
                }
              ],
              "supervisorTasks": [
                {
                  "id": "sup_1",
                  "name": "Morning Brief",
                  "module": "intelligence",
                  "state": "running",
                  "stage": "synthesizing",
                  "progressPct": 60,
                  "paused": false,
                  "cancellable": true,
                  "error": "",
                  "startedAtMs": 1700000000000
                }
              ],
              "supervisorHistory": [
                {
                  "id": "sup_hist_0",
                  "name": "Morning Research Brief",
                  "module": "intelligence",
                  "state": "failed",
                  "stage": "Provider timeout",
                  "progressPct": 50,
                  "paused": false,
                  "cancellable": false,
                  "errorMessage": "Upstream gateway timed out",
                  "startedAtMs": 1699999000000,
                  "updatedAtMs": 1699999050000,
                  "completedAtMs": 1699999050000
                }
              ],
              "notifications": [
                {
                  "id": "notif_1",
                  "category": "approval",
                  "severity": "warn",
                  "title": "Approval needed on Windows",
                  "body": "Confirm learned skill execution",
                  "timestampMs": 1700000004500,
                  "taskId": "ct_101",
                  "deviceId": "win_box_1"
                }
              ],
              "intelligence": {
                "ok": true,
                "activeTasksCount": 1,
                "capabilityStats": {
                  "total": 14
                },
                "routing": {
                  "activeProvider": "gemini",
                  "activeModel": "gemini-3.1-flash-lite-preview",
                  "sessionRequests": 42,
                  "sessionFailures": 1,
                  "providerSwitches": 2,
                  "estimatedTokensSaved": 18500,
                  "avgLatencyMs": 410
                }
              },
              "providers": {
                "webSearchConfigured": true,
                "geminiLiveReady": true
              }
            }
            """.trimIndent()
        )

        val overview = JarvisJsonParser.parseOverview(json)
        assertEquals("fb:op_1", overview.ownerId)
        assertEquals(1, overview.devices.size)
        assertEquals("win_box_1", overview.devices[0].deviceId)
        assertTrue(overview.devices[0].online)

        assertEquals(1, overview.cloudTasks.size)
        assertNull(overview.cloudTasks[0].claimedByDeviceId)
        assertTrue(overview.cloudTasks[0].requiresLocalApproval)
        assertEquals("WAITING_FOR_APPROVAL", overview.cloudTasks[0].state)

        assertEquals(1, overview.supervisorTasks.size)
        assertTrue(overview.supervisorTasks[0].cancellable)
        assertNull(overview.supervisorTasks[0].error)

        assertEquals(1, overview.supervisorHistory.size)
        assertEquals("sup_hist_0", overview.supervisorHistory[0].id)
        assertEquals("failed", overview.supervisorHistory[0].state)
        assertEquals("Upstream gateway timed out", overview.supervisorHistory[0].error)
        assertEquals(1699999050000L, overview.supervisorHistory[0].completedAtMs)

        assertEquals(1, overview.notifications.size)
        assertEquals("ct_101", overview.notifications[0].taskId)

        assertEquals("gemini", overview.intelligence.activeProvider)
        assertEquals("gemini-3.1-flash-lite-preview", overview.intelligence.activeModel)
        assertEquals(14, overview.intelligence.learnedSkillsCount)
        assertEquals(42, overview.intelligence.totalRequests)
        assertEquals(18500L, overview.intelligence.estimatedTokensSaved)
        assertEquals(1, overview.intelligence.sessionFailures)
        assertEquals(2, overview.intelligence.providerSwitches)
        assertEquals(410, overview.intelligence.avgLatencyMs)
        assertEquals(1, overview.intelligence.activeTasksCount)
        assertTrue(overview.intelligence.webSearchConfigured)
        assertTrue(overview.intelligence.geminiLiveReady)
    }

    @Test
    fun `buildChatBody formats bounded history, conversationSummary, and settings flags`() {
        val history = (1..20).map { i ->
            ChatMessageItem(
                id = "m_$i",
                role = if (i % 2 == 0) "assistant" else "user",
                text = "Turn $i",
                source = "android",
                timestampLabel = "10:0$i"
            )
        }
        val settings = JarvisUserSettings(
            persona = "ultron",
            voiceName = "Fenrir",
            language = "en-IN",
            humorStyle = "sarcastic",
            spokenReplies = false,
            focusShield = true,
            memoryLearningPaused = true,
            micSensitivity = 65
        )
        val body = JarvisJsonParser.buildChatBody(
            message = "Status report",
            history = history,
            settings = settings,
            source = "android",
            conversationSummary = "User previously reviewed Q3 automation tasks."
        )
        assertEquals("Status report", body.getString("message"))
        assertEquals("android", body.getString("source"))
        assertEquals("User previously reviewed Q3 automation tasks.", body.getString("conversationSummary"))
        assertEquals(14, body.getJSONArray("history").length())
        assertEquals("ultron", body.getJSONObject("voicePrefs").getString("persona"))
        assertFalse(body.getJSONObject("voicePrefs").getBoolean("spokenReplies"))
        assertTrue(body.getJSONObject("workspaceContext").getBoolean("focusShield"))
    }

    @Test
    fun `cloudTaskType default payloads satisfy server validation and approval contracts`() {
        val allowedBatchOps = setOf(
            "click",
            "double_click",
            "type",
            "press",
            "hotkey",
            "scroll",
            "wait",
            "focus_window"
        )
        val allowedBrowserOps = setOf("click", "type", "scroll", "wait", "snapshot", "focus_tab")

        val batchPayload = JSONObject(CloudTaskType.DESKTOP_ACTION_BATCH.defaultPayloadJson)
        val actions = batchPayload.getJSONArray("actions")
        assertTrue(actions.length() >= 1)
        assertTrue(allowedBatchOps.contains(actions.getJSONObject(0).getString("type")))
        assertTrue(CloudTaskType.DESKTOP_ACTION_BATCH.requiresLocalApproval)

        val browserActionPayload = JSONObject(CloudTaskType.BROWSER_ACTION.defaultPayloadJson)
        assertTrue(allowedBrowserOps.contains(browserActionPayload.getString("action")))
        assertTrue(CloudTaskType.BROWSER_ACTION.requiresLocalApproval)

        val navigatePayload = JSONObject(CloudTaskType.BROWSER_NAVIGATE.defaultPayloadJson)
        assertTrue(navigatePayload.getString("url").startsWith("https://"))
        assertTrue(CloudTaskType.BROWSER_NAVIGATE.requiresLocalApproval)

        val skillPayload = JSONObject(CloudTaskType.DESKTOP_SKILL_RUN.defaultPayloadJson)
        assertTrue(skillPayload.has("skillId"))
        assertTrue(skillPayload.getJSONObject("params").length() == 0)
        assertTrue(CloudTaskType.DESKTOP_SKILL_RUN.requiresLocalApproval)
    }
}
