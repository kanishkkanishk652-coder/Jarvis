package com.jarvis.commandcenter.perception

import java.util.concurrent.atomic.AtomicBoolean

class AndroidPerceptionController(
    private val ownerId: String
) {
    private val isMediaProjectionAuthorized = AtomicBoolean(false)
    private val isSecureScreenFlag = AtomicBoolean(false)
    private val activeSessionActive = AtomicBoolean(true)
    private var lastSnapshot: AndroidPerceptionSnapshot? = null

    fun setMediaProjectionAuthorized(authorized: Boolean) {
        if (!activeSessionActive.get()) {
            isMediaProjectionAuthorized.set(false)
            return
        }
        isMediaProjectionAuthorized.set(authorized)
    }

    fun isMediaProjectionActive(): Boolean {
        return isMediaProjectionAuthorized.get() && activeSessionActive.get()
    }

    fun setSecureScreen(secure: Boolean) {
        isSecureScreenFlag.set(secure)
    }

    fun isSecureScreen(): Boolean {
        return isSecureScreenFlag.get()
    }

    fun stopSessionAndCleanup() {
        activeSessionActive.set(false)
        isMediaProjectionAuthorized.set(false)
        isSecureScreenFlag.set(false)
        lastSnapshot = null
    }

    fun buildUnifiedSnapshot(
        packageName: String?,
        activityName: String?,
        windowTitle: String?,
        rawNodes: List<AndroidNodeSnapshot>,
        source: AndroidObservationSource
    ): AndroidPerceptionSnapshot {
        if (!activeSessionActive.get()) {
            return AndroidPerceptionSnapshot(
                ownerId = ownerId,
                packageName = null,
                activityName = null,
                windowTitle = null,
                observedAtMs = System.currentTimeMillis(),
                source = AndroidObservationSource.CACHED_SNAPSHOT,
                isSecureScreen = false,
                hasSensitiveData = false,
                nodes = emptyList(),
                summary = "Perception session is inactive or terminated.",
                confidence = 0.0f
            )
        }

        if (isSecureScreenFlag.get()) {
            return AndroidPerceptionSnapshot(
                ownerId = ownerId,
                packageName = packageName,
                activityName = activityName,
                windowTitle = windowTitle,
                observedAtMs = System.currentTimeMillis(),
                source = AndroidObservationSource.CACHED_SNAPSHOT,
                isSecureScreen = true,
                hasSensitiveData = true,
                nodes = emptyList(),
                summary = "Screen content is protected by FLAG_SECURE.",
                confidence = 0.0f
            )
        }

        val sanitizedNodes = rawNodes.map { node ->
            val redactedText = AndroidPerceptionSafetyGuard.redactSensitiveValue(node.text, node.isPassword)
            val redactedDesc = AndroidPerceptionSafetyGuard.redactSensitiveValue(node.contentDescription, node.isPassword)
            val sensitive = node.isPassword || AndroidPerceptionSafetyGuard.isSensitiveText(node.text) || AndroidPerceptionSafetyGuard.isSensitiveText(node.contentDescription)
            node.copy(
                text = redactedText,
                contentDescription = redactedDesc,
                isSensitive = sensitive
            )
        }

        val hasSensitive = sanitizedNodes.any { it.isSensitive || it.isPassword }
        val interactiveCount = sanitizedNodes.count { it.isClickable || it.isEditable }
        val summary = buildString {
            append("App: ${packageName ?: "Unknown"}")
            if (!windowTitle.isNullOrBlank()) append(" | Window: $windowTitle")
            append(" | Elements: ${sanitizedNodes.size} (${interactiveCount} interactive)")
            if (hasSensitive) append(" [Contains sensitive/protected fields]")
        }

        val snapshot = AndroidPerceptionSnapshot(
            ownerId = ownerId,
            packageName = packageName,
            activityName = activityName,
            windowTitle = windowTitle,
            observedAtMs = System.currentTimeMillis(),
            source = source,
            isSecureScreen = false,
            hasSensitiveData = hasSensitive,
            nodes = sanitizedNodes,
            summary = summary,
            confidence = 0.95f
        )
        lastSnapshot = snapshot
        return snapshot
    }

    fun getLastSnapshot(): AndroidPerceptionSnapshot? {
        if (!activeSessionActive.get()) return null
        return lastSnapshot
    }
}
