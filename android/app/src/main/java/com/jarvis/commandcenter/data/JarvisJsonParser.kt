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

    fun sanitizeChatHistoryForRequest(
        history: List<ChatMessageItem>,
        currentMessage: String = "",
        maxTurns: Int = 14
    ): List<ChatMessageItem> {
        val cleanCurrent = currentMessage.trim()
        val deduped = ArrayList<ChatMessageItem>(history.size)
        for (msg in history) {
            if (msg.isStreaming) continue
            val cleanText = msg.text.trim()
            if (cleanText.isEmpty()) continue
            val normalizedRole = if (msg.role == "assistant") "assistant" else "user"
            val prev = deduped.lastOrNull()
            if (prev != null && prev.role == normalizedRole && prev.text == cleanText) {
                continue
            }
            deduped.add(msg.copy(role = normalizedRole, text = cleanText))
        }
        // Prevent duplicating the current user prompt if optimistic/Firestore state already contains it.
        while (deduped.isNotEmpty() &&
            deduped.last().role == "user" &&
            cleanCurrent.isNotEmpty() &&
            deduped.last().text == cleanCurrent
        ) {
            deduped.removeAt(deduped.lastIndex)
        }
        return deduped.takeLast(maxTurns)
    }

    fun buildChatBody(
        message: String,
        history: List<ChatMessageItem>,
        settings: JarvisUserSettings,
        source: String,
        conversationSummary: String = ""
    ): JSONObject {
        val histArray = JSONArray()
        sanitizeChatHistoryForRequest(history, currentMessage = message, maxTurns = 14).forEach { msg ->
            histArray.put(
                JSONObject().apply {
                    put("role", if (msg.role == "assistant") "assistant" else "user")
                    put("text", msg.text.take(1200))
                }
            )
        }
        val cleanSettings = SettingsSyncMapper.sanitizeSettings(settings)
        val voicePrefs = JSONObject().apply {
            put("persona", cleanSettings.persona)
            put("voiceName", cleanSettings.voiceName)
            put("language", cleanSettings.language)
            put("humorStyle", cleanSettings.humorStyle)
            put("spokenReplies", cleanSettings.spokenReplies)
        }
        val workspaceCtx = JSONObject().apply {
            put("focusShield", cleanSettings.focusShield)
            put("memoryLearningPaused", cleanSettings.memoryLearningPaused)
        }
        return JSONObject().apply {
            put("message", message)
            put("source", source)
            put("history", histArray)
            put("conversationSummary", conversationSummary.trim().take(1600))
            put("voicePrefs", voicePrefs)
            put("workspaceContext", workspaceCtx)
        }
    }

    fun shouldAttemptServerTts(text: String, @Suppress("UNUSED_PARAMETER") settings: JarvisUserSettings): Boolean {
        // Server /api/jarvis/tts handles Jarvis/Ultron/Friday personas across all languages including English.
        return text.trim().isNotEmpty()
    }

    fun buildTtsBody(text: String, settings: JarvisUserSettings): JSONObject {
        val cleanSettings = SettingsSyncMapper.sanitizeSettings(settings)
        return JSONObject().apply {
            put("text", text.trim().take(1200))
            put("voice", cleanSettings.voiceName)
            put("persona", cleanSettings.persona)
            put("language", cleanSettings.language)
            put("humorStyle", cleanSettings.humorStyle)
        }
    }

    fun buildProviderKeyBody(
        slot: String,
        apiKey: String?,
        model: String?,
        baseUrl: String?
    ): JSONObject = JSONObject().apply {
        put("slot", slot.trim())
        apiKey?.trim()?.takeIf { it.isNotEmpty() }?.let { put("apiKey", it) }
        model?.trim()?.takeIf { it.isNotEmpty() }?.let { put("model", it) }
        baseUrl?.trim()?.takeIf { it.isNotEmpty() }?.let { put("baseUrl", it) }
    }

    fun buildProviderSelectBody(activeTextProvider: String): JSONObject = JSONObject().apply {
        put("activeTextProvider", activeTextProvider.trim())
    }

    fun parseChatStreamDoneMetadata(obj: JSONObject?): ChatStreamDoneMetadata {
        if (obj == null) return ChatStreamDoneMetadata()

        val rollingSummary = if (obj.has("rollingSummary") && !obj.isNull("rollingSummary")) {
            obj.optString("rollingSummary").trim()
        } else {
            null
        }

        val actionsArr = obj.optJSONArray("actions")
        val actions = buildList {
            if (actionsArr != null) {
                for (i in 0 until actionsArr.length()) {
                    val item = actionsArr.optJSONObject(i) ?: continue
                    val name = item.optString("name").ifBlank { item.optString("type") }.trim()
                    if (name.isEmpty()) continue
                    val argsObj = item.optJSONObject("args") ?: item.optJSONObject("payload")
                    val summary = formatActionArgsSummary(argsObj)
                    add(
                        ChatProposedAction(
                            name = name,
                            argsSummary = summary,
                            rawArgsJson = argsObj?.toString() ?: "{}"
                        )
                    )
                }
            }
        }

        val controlIntent = parseControlIntent(obj)

        val tasksArr = obj.optJSONArray("tasks")
        val tasks = buildList {
            if (tasksArr != null) {
                for (i in 0 until tasksArr.length()) {
                    val item = tasksArr.optJSONObject(i) ?: continue
                    val parsed = parseSupervisorTask(item)
                    if (parsed.id.isNotBlank() || parsed.name.isNotBlank()) {
                        add(parsed)
                    }
                }
            }
        }

        val sourcesArr = obj.optJSONArray("sources") ?: obj.optJSONArray("citations")
        val citations = buildList {
            if (sourcesArr != null) {
                for (i in 0 until sourcesArr.length()) {
                    val entry = sourcesArr.opt(i) ?: continue
                    when (entry) {
                        is JSONObject -> {
                            val url = entry.optString("url").trim()
                            if (url.isNotEmpty()) {
                                val domain = entry.optString("domain").trim().takeIf { it.isNotEmpty() }
                                val title = entry.optString("title").trim().ifEmpty { domain ?: url }
                                add(ChatCitation(title = title, url = url, domain = domain))
                            }
                        }
                        is String -> {
                            val url = entry.trim()
                            if (url.isNotEmpty()) {
                                add(ChatCitation(title = url, url = url, domain = null))
                            }
                        }
                    }
                }
            }
        }

        return ChatStreamDoneMetadata(
            provider = obj.optString("provider").takeIf { it.isNotBlank() },
            model = obj.optString("model").takeIf { it.isNotBlank() },
            planKind = obj.optString("planKind").takeIf { it.isNotBlank() },
            complexity = obj.optString("complexity").takeIf { it.isNotBlank() },
            rollingSummary = rollingSummary,
            actions = actions,
            controlIntent = controlIntent,
            tasks = tasks,
            citations = citations
        )
    }

    private fun parseControlIntent(obj: JSONObject): ChatControlIntentMetadata? {
        val intentObj = obj.optJSONObject("controlIntent")
        if (intentObj != null) {
            val intentName = intentObj.optString("intent").trim()
            if (intentName.isEmpty()) return null
            return ChatControlIntentMetadata(
                intent = intentName,
                confidence = intentObj.optString("confidence").takeIf { it.isNotBlank() },
                matchedPhrase = intentObj.optString("matchedPhrase").takeIf { it.isNotBlank() }
            )
        }
        val raw = if (obj.has("controlIntent") && !obj.isNull("controlIntent")) {
            obj.optString("controlIntent").trim()
        } else {
            ""
        }
        return raw.takeIf { it.isNotEmpty() }?.let { ChatControlIntentMetadata(intent = it) }
    }

    private fun formatActionArgsSummary(argsObj: JSONObject?): String {
        if (argsObj == null || argsObj.length() == 0) return "No arguments"
        val keys = argsObj.keys()
        val parts = ArrayList<String>()
        while (keys.hasNext() && parts.size < 4) {
            val k = keys.next()
            val v = argsObj.opt(k)?.toString().orEmpty().replace('\n', ' ').trim()
            if (v.isNotEmpty()) {
                parts.add("$k=${v.take(60)}")
            }
        }
        return if (parts.isEmpty()) "No arguments" else parts.joinToString(", ")
    }

    fun parseIntelligenceSnapshot(
        intelObj: JSONObject?,
        provObj: JSONObject?,
        fallbackActiveTasksCount: Int = 0
    ): IntelligenceStatusSnapshot {
        val routingObj = intelObj?.optJSONObject("routing")
        val capStatsObj = intelObj?.optJSONObject("capabilityStats")
        val activeProvider = routingObj?.optString("activeProvider")?.takeIf { it.isNotBlank() }
            ?: intelObj?.optString("activeProvider")?.takeIf { it.isNotBlank() }
            ?: "unconfigured"
        val activeModel = routingObj?.optString("activeModel")?.takeIf { it.isNotBlank() }
            ?: intelObj?.optString("activeModel")?.takeIf { it.isNotBlank() }
            ?: "none"
        val totalRequests = when {
            routingObj != null -> routingObj.optInt("sessionRequests", 0)
            intelObj != null -> intelObj.optInt("totalRequests", 0)
            else -> 0
        }
        val estimatedTokensSaved = when {
            routingObj != null -> routingObj.optLong("estimatedTokensSaved", 0L)
            intelObj != null -> intelObj.optLong("estimatedTokensSaved", 0L)
            else -> 0L
        }
        val learnedSkillsCount = when {
            intelObj != null && intelObj.has("learnedSkillsCount") -> intelObj.optInt("learnedSkillsCount", 0)
            capStatsObj != null -> capStatsObj.optInt("total", 0)
            else -> 0
        }
        return IntelligenceStatusSnapshot(
            activeProvider = activeProvider,
            activeModel = activeModel,
            learnedSkillsCount = learnedSkillsCount,
            totalRequests = totalRequests,
            estimatedTokensSaved = estimatedTokensSaved,
            sessionFailures = routingObj?.optInt("sessionFailures", 0) ?: 0,
            providerSwitches = routingObj?.optInt("providerSwitches", 0) ?: 0,
            avgLatencyMs = routingObj?.optInt("avgLatencyMs", 0) ?: 0,
            activeTasksCount = intelObj?.optInt("activeTasksCount", fallbackActiveTasksCount) ?: fallbackActiveTasksCount,
            webSearchConfigured = provObj?.optBoolean("webSearchConfigured", false) ?: false,
            geminiLiveReady = provObj?.optBoolean("geminiLiveReady", false) ?: false
        )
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
        val pushStatusObj = obj.optJSONObject("pushStatus")
        val regIdsArr = pushStatusObj?.optJSONArray("registeredDeviceIds")
        val pushRegisteredIds = buildList {
            if (regIdsArr != null) {
                for (i in 0 until regIdsArr.length()) {
                    val id = regIdsArr.optString(i).trim()
                    if (id.isNotEmpty()) add(id)
                }
            }
        }
        val intelligence = parseIntelligenceSnapshot(
            intelObj = intelObj,
            provObj = provObj,
            fallbackActiveTasksCount = supervisorTasks.size
        )
        return AndroidOverviewPayload(
            ownerId = obj.optString("ownerId"),
            devices = devices,
            cloudTasks = cloudTasks,
            supervisorTasks = supervisorTasks,
            supervisorHistory = supervisorHistory,
            notifications = notifications,
            intelligence = intelligence,
            providers = parseProvidersStatus(provObj),
            pushDispatchConfigured = pushStatusObj?.optBoolean("dispatchConfigured", false) ?: false,
            pushRegisteredDeviceIds = pushRegisteredIds
        )
    }

    fun parseProvidersStatus(obj: JSONObject?): ProvidersStatusPayload {
        if (obj == null) return ProvidersStatusPayload()
        val arr = obj.optJSONArray("providers") ?: JSONArray()
        val slots = buildList {
            for (i in 0 until arr.length()) {
                val p = arr.optJSONObject(i) ?: continue
                add(
                    ProviderSlotStatus(
                        slot = p.optString("slot"),
                        label = p.optString("label", p.optString("slot")),
                        configured = p.optBoolean("configured", false),
                        status = p.optString("status", "missing"),
                        source = p.optString("source", "none"),
                        maskedKey = if (p.has("maskedKey") && !p.isNull("maskedKey")) {
                            p.optString("maskedKey").takeIf { it.isNotBlank() }
                        } else null,
                        model = p.optString("model"),
                        defaultModel = p.optString("defaultModel"),
                        baseUrl = p.optString("baseUrl").takeIf { it.isNotBlank() },
                        lastError = p.optString("lastError").takeIf { it.isNotBlank() },
                        note = p.optString("note").takeIf { it.isNotBlank() }
                    )
                )
            }
        }
        return ProvidersStatusPayload(
            vaultMode = obj.optString("vaultMode", "local-encrypted"),
            activeTextProvider = obj.optString("activeTextProvider", "auto"),
            secondaryTextProvider = obj.optString("secondaryTextProvider", "none"),
            tertiaryTextProvider = obj.optString("tertiaryTextProvider", "none"),
            freeOnlyMode = obj.optBoolean("freeOnlyMode", false),
            effectiveTextProvider = if (obj.has("effectiveTextProvider") && !obj.isNull("effectiveTextProvider")) {
                obj.optString("effectiveTextProvider").takeIf { it.isNotBlank() }
            } else null,
            effectiveTextModel = if (obj.has("effectiveTextModel") && !obj.isNull("effectiveTextModel")) {
                obj.optString("effectiveTextModel").takeIf { it.isNotBlank() }
            } else null,
            aiConfigured = obj.optBoolean("aiConfigured", false),
            geminiLiveReady = obj.optBoolean("geminiLiveReady", false),
            geminiStatus = obj.optString("geminiStatus", "missing"),
            webSearchConfigured = obj.optBoolean("webSearchConfigured", false),
            envFallbackAllowed = obj.optBoolean("envFallbackAllowed", true),
            providers = slots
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
        val completed = t.optLong("completedAtMs", 0L).takeIf { it > 0L }
        return SupervisorTaskRecord(
            id = t.optString("id"),
            name = t.optString("name"),
            module = t.optString("module"),
            state = t.optString("state"),
            stage = t.optString("stage"),
            progressPct = t.optInt("progressPct", 0),
            paused = t.optBoolean("paused", false),
            cancellable = t.optBoolean("cancellable", false),
            error = t.optString("error").takeIf { it.isNotBlank() }
                ?: t.optString("errorMessage").takeIf { it.isNotBlank() },
            startedAtMs = t.optLong("startedAtMs", 0L),
            updatedAtMs = t.optLong("updatedAtMs", 0L),
            completedAtMs = completed
        )
    }
}
