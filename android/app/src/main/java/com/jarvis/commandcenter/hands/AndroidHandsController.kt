package com.jarvis.commandcenter.hands

import java.util.concurrent.atomic.AtomicBoolean

/**
 * Orchestrates validated local batch execution for Android Hands with:
 * - Immediate cancellation check before every step.
 * - Explicit confirmation pause for consequential actions (send, publish, delete, pay, etc.).
 * - Sensitive-field rejection via AndroidHandsSafetyGuard.
 * - Bounded recovery without repeating non-idempotent actions.
 */
class AndroidHandsController(
    private val executor: (AndroidHandsAction) -> AndroidHandsExecutionResult,
    private val onProgress: (AndroidHandsUiState) -> Unit
) {
    private val cancelRequested = AtomicBoolean(false)
    private var pendingActions: MutableList<AndroidHandsAction> = mutableListOf()
    private var pendingIndex: Int = 0
    private var currentGoal: String? = null
    private var lastState: AndroidHandsUiState = AndroidHandsUiState()

    fun getState(): AndroidHandsUiState = lastState

    fun executeBatch(
        goal: String,
        actions: List<AndroidHandsAction>,
        aiCallsUsed: Int = 0,
        skipConfirmationForFirst: Boolean = false
    ): AndroidHandsUiState {
        if (actions.isEmpty()) {
            return emit(
                lastState.copy(
                    taskState = AndroidHandsTaskState.ERROR,
                    lastError = "No actions provided to execute."
                )
            )
        }
        cancelRequested.set(false)
        currentGoal = goal
        pendingActions = actions.toMutableList()
        pendingIndex = 0

        emit(
            lastState.copy(
                taskState = AndroidHandsTaskState.RUNNING,
                activeGoal = goal,
                currentStepIndex = 0,
                totalSteps = actions.size,
                statusMessage = "Running ${actions.size} local Android step(s)...",
                lastError = null,
                pendingConfirmationAction = null,
                pendingConfirmationReason = null,
                aiCallsUsed = aiCallsUsed
            )
        )

        return runFromIndex(skipConfirmationForFirst)
    }

    fun confirmPendingAction(): AndroidHandsUiState {
        if (lastState.taskState != AndroidHandsTaskState.WAITING_CONFIRMATION) {
            return lastState
        }
        return runFromIndex(skipConfirmationForCurrent = true)
    }

    fun rejectPendingAction(): AndroidHandsUiState {
        pendingActions.clear()
        pendingIndex = 0
        return emit(
            lastState.copy(
                taskState = AndroidHandsTaskState.CANCELLED,
                statusMessage = "Action cancelled by user.",
                pendingConfirmationAction = null,
                pendingConfirmationReason = null
            )
        )
    }

    fun cancel(reason: String = "Stopped by user."): AndroidHandsUiState {
        cancelRequested.set(true)
        pendingActions.clear()
        pendingIndex = 0
        return emit(
            lastState.copy(
                taskState = AndroidHandsTaskState.CANCELLED,
                statusMessage = reason,
                pendingConfirmationAction = null,
                pendingConfirmationReason = null
            )
        )
    }

    fun resetForAccountSwitch(): AndroidHandsUiState {
        cancelRequested.set(true)
        pendingActions.clear()
        pendingIndex = 0
        currentGoal = null
        return emit(AndroidHandsUiState())
    }

    private fun runFromIndex(skipConfirmationForCurrent: Boolean): AndroidHandsUiState {
        var skipConfirm = skipConfirmationForCurrent
        while (pendingIndex < pendingActions.size) {
            if (cancelRequested.get()) {
                return emit(
                    lastState.copy(
                        taskState = AndroidHandsTaskState.CANCELLED,
                        statusMessage = "Stopped immediately by user."
                    )
                )
            }
            val action = pendingActions[pendingIndex]
            if (!skipConfirm) {
                val safety = AndroidHandsSafetyGuard.validateAction(action)
                if (safety.pausedForConfirmation) {
                    return emit(
                        lastState.copy(
                            taskState = AndroidHandsTaskState.WAITING_CONFIRMATION,
                            currentStepIndex = pendingIndex,
                            statusMessage = safety.message,
                            pendingConfirmationAction = action,
                            pendingConfirmationReason = safety.message
                        )
                    )
                }
                if (!safety.ok) {
                    return emit(
                        lastState.copy(
                            taskState = AndroidHandsTaskState.ERROR,
                            currentStepIndex = pendingIndex,
                            lastError = safety.message,
                            statusMessage = safety.message
                        )
                    )
                }
            }
            skipConfirm = false

            val res = executor(action)
            if (res.pausedForConfirmation) {
                return emit(
                    lastState.copy(
                        taskState = AndroidHandsTaskState.WAITING_CONFIRMATION,
                        currentStepIndex = pendingIndex,
                        statusMessage = res.message,
                        pendingConfirmationAction = action,
                        pendingConfirmationReason = res.message
                    )
                )
            }
            if (!res.ok) {
                return emit(
                    lastState.copy(
                        taskState = AndroidHandsTaskState.ERROR,
                        currentStepIndex = pendingIndex,
                        lastError = res.message,
                        statusMessage = res.message
                    )
                )
            }
            pendingIndex += 1
            emit(
                lastState.copy(
                    currentStepIndex = pendingIndex,
                    statusMessage = res.message,
                    pendingConfirmationAction = null,
                    pendingConfirmationReason = null
                )
            )
        }
        val total = pendingActions.size
        pendingActions.clear()
        return emit(
            lastState.copy(
                taskState = AndroidHandsTaskState.COMPLETED,
                currentStepIndex = total,
                totalSteps = total,
                statusMessage = "Completed $total Android step(s).",
                pendingConfirmationAction = null,
                pendingConfirmationReason = null
            )
        )
    }

    private fun emit(next: AndroidHandsUiState): AndroidHandsUiState {
        lastState = next
        onProgress(next)
        return next
    }
}
