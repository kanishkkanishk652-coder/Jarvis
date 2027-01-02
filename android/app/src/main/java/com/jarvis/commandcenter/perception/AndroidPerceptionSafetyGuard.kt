package com.jarvis.commandcenter.perception

object AndroidPerceptionSafetyGuard {

    private val SENSITIVE_KEYWORDS = listOf(
        "password",
        "passwd",
        "pwd",
        "pin",
        "otp",
        "cvv",
        "cvc",
        "ssn",
        "credit_card",
        "creditcard",
        "cardnumber",
        "auth_code",
        "secret",
        "apikey",
        "api_key"
    )

    fun isSensitiveText(text: String?): Boolean {
        if (text.isNullOrBlank()) return false
        val lower = text.lowercase().trim()
        return SENSITIVE_KEYWORDS.any { lower.contains(it) }
    }

    fun redactSensitiveValue(text: String?, isPassword: Boolean): String? {
        if (text.isNullOrEmpty()) return text
        if (isPassword || isSensitiveText(text)) {
            return "[REDACTED_SENSITIVE]"
        }
        // Mask potential card numbers or tokens if caught in text
        if (text.length >= 12 && text.any { it.isDigit() } && (text.contains("-") || text.all { it.isDigit() || it.isWhitespace() })) {
            return "[REDACTED_CARD_OR_TOKEN]"
        }
        return text
    }

    fun evaluateObservationDecision(
        goal: String?,
        accessibilityAvailable: Boolean,
        isCanvasOrUnlabeled: Boolean,
        secureScreen: Boolean
    ): AndroidObservationDecision {
        if (secureScreen) {
            return AndroidObservationDecision(
                source = AndroidObservationSource.CACHED_SNAPSHOT,
                requiresVisualCapture = false,
                requiresAiVision = false,
                confidence = 0.0f,
                reason = "Screen is protected by FLAG_SECURE or restricted content policy."
            )
        }

        val cleanGoal = goal?.lowercase() ?: ""
        val needsVisual = isCanvasOrUnlabeled ||
                cleanGoal.contains("look") ||
                cleanGoal.contains("picture") ||
                cleanGoal.contains("image") ||
                cleanGoal.contains("color") ||
                cleanGoal.contains("graph") ||
                !accessibilityAvailable

        if (needsVisual && !accessibilityAvailable) {
            return AndroidObservationDecision(
                source = AndroidObservationSource.MEDIA_PROJECTION,
                requiresVisualCapture = true,
                requiresAiVision = true,
                confidence = 0.85f,
                reason = "Accessibility semantic tree insufficient or unavailable; requesting authorized MediaProjection capture."
            )
        }

        if (needsVisual) {
            return AndroidObservationDecision(
                source = AndroidObservationSource.VISION_FALLBACK,
                requiresVisualCapture = true,
                requiresAiVision = true,
                confidence = 0.90f,
                reason = "Visual layout analysis requested for canvas or graphical UI elements."
            )
        }

        return AndroidObservationDecision(
            source = AndroidObservationSource.ACCESSIBILITY,
            requiresVisualCapture = false,
            requiresAiVision = false,
            confidence = 0.98f,
            reason = "Using high-performance accessibility node tree for screen understanding."
        )
    }

    fun validateObservationExecutionSeparation(isObserving: Boolean, actionAttempted: Boolean): Boolean {
        // Invariant 7: Observing a screen must never automatically authorize an action.
        if (isObserving && actionAttempted) {
            return false
        }
        return true
    }
}
