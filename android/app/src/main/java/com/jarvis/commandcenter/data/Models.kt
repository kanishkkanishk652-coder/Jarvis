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
        """{"skillId":"","goal":""}""",
        true
    ),
    BROWSER_NAVIGATE(
        "browser.navigate",
        "Open URL in Browser",
        """{"url":"https://"}""",
        true
    ),
    BROWSER_ACTION(
        "browser.action",
        "Browser Action",
        """{"action":"inspect"}""",
        true
    ),
    DESKTOP_ACTION_BATCH(
        "desktop.action_batch",
        "Desktop Action Batch",
        """{"goal":"","steps":[]}""",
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
    val startedAtMs: Long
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
    val webSearchConfigured: Boolean = false,
    val geminiLiveReady: Boolean = false
)

data class AndroidOverviewPayload(
    val ownerId: String,
    val devices: List<RegisteredDeviceRecord>,
    val cloudTasks: List<CloudTaskRecord>,
    val supervisorTasks: List<SupervisorTaskRecord>,
    val supervisorHistory: List<SupervisorTaskRecord>,
    val notifications: List<JarvisNotificationItem>,
    val intelligence: IntelligenceStatusSnapshot
)

data class ChatCitation(
    val title: String,
    val url: String,
    val domain: String? = null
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
    val citations: List<ChatCitation> = emptyList(),
    val errorMessage: String? = null
)

data class JarvisUserSettings(
    val persona: String = "jarvis",
    val voiceName: String = "Kore",
    val captureMode: String = "Push-to-Talk",
    val spokenReplies: Boolean = true,
    val focusShield: Boolean = false,
    val language: String = "en-US",
    val humorStyle: String = "classic",
    val memoryLearningPaused: Boolean = false,
    val micSensitivity: Int = 72,
    val palmWaveMute: Boolean = false,
    val airPinchScroll: Boolean = false,
    val gazeToWake: Boolean = false
)
