package com.jarvis.commandcenter.data

enum class JarvisNavTab(val label: String) {
    Dashboard("Home"),
    Chat("Chat"),
    Voice("Voice"),
    Tasks("Tasks"),
    Devices("Devices"),
    Notifications("Alerts"),
    Settings("Settings")
}

enum class CloudTaskType(
    val wireValue: String,
    val label: String,
    val defaultPayloadJson: String,
    val requiresLocalApproval: Boolean
) {
    WINDOWS_HEALTH_CHECK(
        "windows.health_check",
        "Windows Health Check",
        """{"detail":true}""",
        false
    ),
    TASK_STATUS_PING(
        "task.status_ping",
        "Status Ping",
        """{"message":"Ping from Android"}""",
        false
    ),
    PERCEPTION_SNAPSHOT(
        "perception.snapshot",
        "Perception Snapshot",
        """{"mode":"active_window"}""",
        false
    ),
    DESKTOP_CAPTURE_PREVIEW(
        "desktop.capture_preview",
        "Capture Preview",
        """{"quality":"standard"}""",
        false
    ),
    DESKTOP_SKILL_RUN(
        "desktop.skill_run",
        "Run Learned Skill",
        """{"skillId":"","params":{}}""",
        true
    ),
    BROWSER_NAVIGATE(
        "browser.navigate",
        "Open URL in Browser",
        """{"url":"https://example.com"}""",
        true
    ),
    BROWSER_ACTION(
        "browser.action",
        "Browser Action",
        """{"action":"snapshot","targetLabel":"Active tab"}""",
        true
    ),
    DESKTOP_ACTION_BATCH(
        "desktop.action_batch",
        "Desktop Action Batch",
        """{"actions":[{"type":"wait","waitMs":400,"targetLabel":"Status wait"}]}""",
        true
    )
}

data class RegisteredDeviceRecord(
    val deviceId: String,
    val ownerId: String,
    val deviceType: String,
    val displayName: String,
    val appVersion: String,
    val capabilities: List<String>,
    val status: String,
    val online: Boolean,
    val lastSeenAtMs: Long,
    val credentialVersion: Int,
    val hasCredential: Boolean
)

data class CloudTaskRecord(
    val taskId: String,
    val ownerId: String,
    val createdByDeviceId: String,
    val targetDeviceId: String,
    val claimedByDeviceId: String?,
    val taskType: String,
    val state: String,
    val requiresLocalApproval: Boolean,
    val approvalState: String,
    val approvalPrompt: String?,
    val progressPct: Int,
    val stage: String,
    val resultSummary: String?,
    val errorCode: String?,
    val errorMessage: String?,
    val createdAtMs: Long,
    val updatedAtMs: Long,
    val expiresAtMs: Long
)

data class SupervisorTaskRecord(
    val id: String,
    val name: String,
    val module: String,
    val state: String,
    val stage: String,
    val progressPct: Int,
    val paused: Boolean,
    val cancellable: Boolean,
    val error: String?,
    val startedAtMs: Long,
    val updatedAtMs: Long = 0L,
    val completedAtMs: Long? = null
)

data class JarvisNotificationItem(
    val id: String,
    val category: String,
    val severity: String,
    val title: String,
    val body: String,
    val timestampMs: Long,
    val taskId: String? = null,
    val deviceId: String? = null,
    val read: Boolean = false
)

data class IntelligenceStatusSnapshot(
    val activeProvider: String = "unconfigured",
    val activeModel: String = "none",
    val learnedSkillsCount: Int = 0,
    val totalRequests: Int = 0,
    val estimatedTokensSaved: Long = 0,
    val sessionFailures: Int = 0,
    val providerSwitches: Int = 0,
    val avgLatencyMs: Int = 0,
    val activeTasksCount: Int = 0,
    val webSearchConfigured: Boolean = false,
    val geminiLiveReady: Boolean = false
)

data class ProviderSlotStatus(
    val slot: String,
    val label: String,
    val configured: Boolean,
    val status: String,
    val source: String,
    val maskedKey: String?,
    val model: String,
    val defaultModel: String,
    val baseUrl: String? = null,
    val lastError: String? = null,
    val note: String? = null
)

data class ProvidersStatusPayload(
    val vaultMode: String = "local-encrypted",
    val activeTextProvider: String = "auto",
    val secondaryTextProvider: String = "none",
    val tertiaryTextProvider: String = "none",
    val freeOnlyMode: Boolean = false,
    val effectiveTextProvider: String? = null,
    val effectiveTextModel: String? = null,
    val aiConfigured: Boolean = false,
    val geminiLiveReady: Boolean = false,
    val geminiStatus: String = "missing",
    val webSearchConfigured: Boolean = false,
    val envFallbackAllowed: Boolean = true,
    val providers: List<ProviderSlotStatus> = emptyList()
)

data class FcmRegistrationResult(
    val pushRegistered: Boolean,
    val rotated: Boolean,
    val updatedAtMs: Long,
    val dispatchConfigured: Boolean
)

data class AndroidOverviewPayload(
    val ownerId: String,
    val devices: List<RegisteredDeviceRecord>,
    val cloudTasks: List<CloudTaskRecord>,
    val supervisorTasks: List<SupervisorTaskRecord>,
    val supervisorHistory: List<SupervisorTaskRecord>,
    val notifications: List<JarvisNotificationItem>,
    val intelligence: IntelligenceStatusSnapshot,
    val providers: ProvidersStatusPayload = ProvidersStatusPayload(),
    val pushDispatchConfigured: Boolean = false,
    val pushRegisteredDeviceIds: List<String> = emptyList()
)

data class ChatCitation(
    val title: String,
    val url: String,
    val domain: String? = null
)

data class ChatProposedAction(
    val name: String,
    val argsSummary: String,
    val rawArgsJson: String = "{}"
)

data class ChatControlIntentMetadata(
    val intent: String,
    val confidence: String? = null,
    val matchedPhrase: String? = null
)

data class ChatStreamDoneMetadata(
    val provider: String? = null,
    val model: String? = null,
    val planKind: String? = null,
    val complexity: String? = null,
    val rollingSummary: String? = null,
    val actions: List<ChatProposedAction> = emptyList(),
    val controlIntent: ChatControlIntentMetadata? = null,
    val tasks: List<SupervisorTaskRecord> = emptyList(),
    val citations: List<ChatCitation> = emptyList()
)

data class ChatMessageItem(
    val id: String,
    val role: String,
    val text: String,
    val source: String,
    val timestampLabel: String,
    val isStreaming: Boolean = false,
    val provider: String? = null,
    val model: String? = null,
    val planKind: String? = null,
    val complexity: String? = null,
    val citations: List<ChatCitation> = emptyList(),
    val actions: List<ChatProposedAction> = emptyList(),
    val controlIntent: ChatControlIntentMetadata? = null,
    val tasks: List<SupervisorTaskRecord> = emptyList(),
    val errorMessage: String? = null
)

data class JarvisUserSettings(
    val persona: String = "jarvis",
    val voiceName: String = "Charon",
    val captureMode: String = "Push-to-Talk",
    val spokenReplies: Boolean = true,
    val focusShield: Boolean = false,
    val language: String = "en-IN",
    val humorStyle: String = "classic",
    val memoryLearningPaused: Boolean = false,
    val micSensitivity: Int = 72,
    val palmWaveMute: Boolean = false,
    val airPinchScroll: Boolean = false,
    val gazeToWake: Boolean = false
)
