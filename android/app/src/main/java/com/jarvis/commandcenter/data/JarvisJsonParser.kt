package com.jarvis.commandcenter.data

import org.json.JSONArray
import org.json.JSONObject

/**
 * Pure-Kotlin JSON DTO serializers/parsers and selection helpers shared by
 * JarvisApiClient, TasksScreen, and JVM unit tests.
 */
object JarvisJsonParser {

    fun resolveSelectedWindowsDeviceId(
        currentSelection: String,
        windowsDevices: List<RegisteredDeviceRecord>
    ): String {
        if (currentSelection.isNotBlank() && windowsDevices.any { it.deviceId == currentSelection }) {
            return currentSelection
        }
        return windowsDevices.firstOrNull { it.online }?.deviceId
            ?: windowsDevices.firstOrNull()?.deviceId.orEmpty()
    }

    fun shouldRetryAuthAfter401(
        httpStatus: Int,
        alreadyRetried: Boolean,
        errorCode: String?,
        refreshedToken: String?
    ): Boolean {
        if (httpStatus != 401 || alreadyRetried) return false
        if (errorCode == "DEVICE_REVOKED") return false
        return !refreshedToken.isNullOrBlank()
    }

    fun buildChatBody(
        message: String,
        history: List<ChatMessageItem>,
        settings: JarvisUserSettings,
        source: String
    ): JSONObject {
        val histArray = JSONArray()
        history.takeLast(14).forEach { msg ->
            histArray.put(
                JSONObject().apply {
                    put("role", if (msg.role == "assistant") "assistant" else "user")
                    put("text", msg.text.take(1200))
                }
            )
        }
        val voicePrefs = JSONObject().apply {
            put("persona", settings.persona)
            put("voiceName", settings.voiceName)
            put("language", settings.language)
            put("humorStyle", settings.humorStyle)
            put("spokenReplies", settings.spokenReplies)
        }
        val workspaceCtx = JSONObject().apply {
            put("focusShield", settings.focusShield)
            put("memoryLearningPaused", settings.memoryLearningPaused)
        }
        return JSONObject().apply {
            put("message", message)
            put("source", source)
            put("history", histArray)
            put("voicePrefs", voicePrefs)
            put("workspaceContext", workspaceCtx)
        }
    }

    fun parseOverview(obj: JSONObject): AndroidOverviewPayload {
        val devicesArr = obj.optJSONArray("devices") ?: JSONArray()
        val devices = buildList {
            for (i in 0 until devicesArr.length()) {
                add(parseDevice(devicesArr.getJSONObject(i)))
            }
        }
        val tasksArr = obj.optJSONArray("cloudTasks") ?: JSONArray()
        val cloudTasks = buildList {
            for (i in 0 until tasksArr.length()) {
                add(parseCloudTask(tasksArr.getJSONObject(i)))
            }
        }
        val supArr = obj.optJSONArray("supervisorTasks") ?: JSONArray()
        val supervisorTasks = buildList {
            for (i in 0 until supArr.length()) {
                add(parseSupervisorTask(supArr.getJSONObject(i)))
            }
        }
        val supHistArr = obj.optJSONArray("supervisorHistory") ?: JSONArray()
        val supervisorHistory = buildList {
            for (i in 0 until supHistArr.length()) {
                add(parseSupervisorTask(supHistArr.getJSONObject(i)))
            }
        }
        val notifArr = obj.optJSONArray("notifications") ?: JSONArray()
        val notifications = buildList {
            for (i in 0 until notifArr.length()) {
                val n = notifArr.getJSONObject(i)
                add(
                    JarvisNotificationItem(
                        id = n.optString("id"),
                        category = n.optString("category"),
                        severity = n.optString("severity", "info"),
                        title = n.optString("title"),
                        body = n.optString("body"),
                        timestampMs = n.optLong("timestampMs", 0L),
                        taskId = n.optString("taskId").takeIf { it.isNotBlank() },
                        deviceId = n.optString("deviceId").takeIf { it.isNotBlank() }
                    )
                )
            }
        }
        val intelObj = obj.optJSONObject("intelligence")
        val provObj = obj.optJSONObject("providers")
        val intelligence = IntelligenceStatusSnapshot(
            activeProvider = intelObj?.optString("activeProvider", "unconfigured") ?: "unconfigured",
            activeModel = intelObj?.optString("activeModel", "none") ?: "none",
            learnedSkillsCount = intelObj?.optInt("learnedSkillsCount", 0) ?: 0,
            totalRequests = intelObj?.optInt("totalRequests", 0) ?: 0,
            estimatedTokensSaved = intelObj?.optLong("estimatedTokensSaved", 0L) ?: 0L,
            webSearchConfigured = provObj?.optBoolean("webSearchConfigured", false) ?: false,
            geminiLiveReady = provObj?.optBoolean("geminiLiveReady", false) ?: false
        )
        return AndroidOverviewPayload(
            ownerId = obj.optString("ownerId"),
            devices = devices,
            cloudTasks = cloudTasks,
            supervisorTasks = supervisorTasks,
            supervisorHistory = supervisorHistory,
            notifications = notifications,
            intelligence = intelligence
        )
    }

    fun parseDevice(d: JSONObject): RegisteredDeviceRecord {
        val capsArr = d.optJSONArray("capabilities") ?: JSONArray()
        val caps = buildList {
            for (i in 0 until capsArr.length()) add(capsArr.optString(i))
        }
        return RegisteredDeviceRecord(
            deviceId = d.optString("deviceId"),
            ownerId = d.optString("ownerId"),
            deviceType = d.optString("deviceType"),
            displayName = d.optString("displayName"),
            appVersion = d.optString("appVersion"),
            capabilities = caps,
            status = d.optString("status", "active"),
            online = d.optBoolean("online", false),
            lastSeenAtMs = d.optLong("lastSeenAtMs", 0L),
            credentialVersion = d.optInt("credentialVersion", 1),
            hasCredential = d.optBoolean("hasCredential", false)
        )
    }

    fun parseCloudTask(t: JSONObject): CloudTaskRecord {
        return CloudTaskRecord(
            taskId = t.optString("taskId"),
            ownerId = t.optString("ownerId"),
            createdByDeviceId = t.optString("createdByDeviceId"),
            targetDeviceId = t.optString("targetDeviceId"),
            claimedByDeviceId = t.optString("claimedByDeviceId").takeIf { it.isNotBlank() },
            taskType = t.optString("taskType"),
            state = t.optString("state"),
            requiresLocalApproval = t.optBoolean("requiresLocalApproval", false),
            approvalState = t.optString("approvalState", "not_required"),
            approvalPrompt = t.optString("approvalPrompt").takeIf { it.isNotBlank() },
            progressPct = t.optInt("progressPct", 0),
            stage = t.optString("stage"),
            resultSummary = t.optString("resultSummary").takeIf { it.isNotBlank() },
            errorCode = t.optString("errorCode").takeIf { it.isNotBlank() },
            errorMessage = t.optString("errorMessage").takeIf { it.isNotBlank() },
            createdAtMs = t.optLong("createdAtMs", 0L),
            updatedAtMs = t.optLong("updatedAtMs", 0L),
            expiresAtMs = t.optLong("expiresAtMs", 0L)
        )
    }

    fun parseSupervisorTask(t: JSONObject): SupervisorTaskRecord {
        return SupervisorTaskRecord(
            id = t.optString("id"),
            name = t.optString("name"),
            module = t.optString("module"),
            state = t.optString("state"),
            stage = t.optString("stage"),
            progressPct = t.optInt("progressPct", 0),
            paused = t.optBoolean("paused", false),
            cancellable = t.optBoolean("cancellable", false),
            error = t.optString("error").takeIf { it.isNotBlank() },
            startedAtMs = t.optLong("startedAtMs", 0L)
        )
    }
}
