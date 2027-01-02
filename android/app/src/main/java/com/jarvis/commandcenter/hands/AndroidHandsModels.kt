package com.jarvis.commandcenter.hands

enum class AndroidHandsActionType {
    TAP_NODE,
    TAP_COORDINATES,
    LONG_PRESS,
    SCROLL,
    TYPE_TEXT,
    PRESS_KEY,
    OPEN_APP,
    WAIT
}

enum class AndroidHandsTaskState {
    IDLE,
    PLANNING,
    RUNNING,
    WAITING_CONFIRMATION,
    PAUSED,
    COMPLETED,
    CANCELLED,
    ERROR
}

enum class AndroidScrollDirection {
    UP,
    DOWN,
    LEFT,
    RIGHT
}

data class AndroidHandsAction(
    val id: String,
    val type: AndroidHandsActionType,
    val targetLabel: String? = null,
    val targetNodeId: String? = null,
    val targetResourceId: String? = null,
    val text: String? = null,
    val x: Float? = null,
    val y: Float? = null,
    val scrollDirection: AndroidScrollDirection? = null,
    val keyName: String? = null,
    val packageName: String? = null,
    val waitMs: Long = 0L,
    val idempotent: Boolean = true,
    val requiresConfirmation: Boolean = false,
    val confirmationReason: String? = null
)

data class AndroidHandsStep(
    val index: Int,
    val action: AndroidHandsAction,
    val status: String = "pending",
    val detail: String? = null
)

data class AndroidNodeSummary(
    val nodeId: String,
    val className: String?,
    val text: String?,
    val contentDescription: String?,
    val viewIdResourceName: String?,
    val bounds: String,
    val isClickable: Boolean,
    val isLongClickable: Boolean,
    val isEditable: Boolean,
    val isScrollable: Boolean,
    val isPassword: Boolean,
    val isSensitive: Boolean
)

data class AndroidUiSnapshot(
    val ownerId: String,
    val packageName: String?,
    val windowTitle: String?,
    val capturedAtMs: Long,
    val isSecureWindow: Boolean,
    val nodes: List<AndroidNodeSummary>
) {
    fun isStale(nowMs: Long = System.currentTimeMillis(), maxAgeMs: Long = 3_000L): Boolean =
        (nowMs - capturedAtMs) > maxAgeMs
}

data class AndroidHandsExecutionResult(
    val ok: Boolean,
    val message: String,
    val pausedForConfirmation: Boolean = false,
    val blockedBySafety: Boolean = false
)

data class AndroidHandsUiState(
    val serviceEnabled: Boolean = false,
    val taskState: AndroidHandsTaskState = AndroidHandsTaskState.IDLE,
    val activeGoal: String? = null,
    val currentStepIndex: Int = 0,
    val totalSteps: Int = 0,
    val statusMessage: String? = null,
    val lastError: String? = null,
    val pendingConfirmationAction: AndroidHandsAction? = null,
    val pendingConfirmationReason: String? = null,
    val lastSnapshotSummary: String? = null,
    val screenCaptureAuthorized: Boolean = false,
    val aiCallsUsed: Int = 0
)
