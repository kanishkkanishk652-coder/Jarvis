package com.jarvis.commandcenter.perception

enum class AndroidObservationSource {
    ACCESSIBILITY,
    MEDIA_PROJECTION,
    VISION_FALLBACK,
    CACHED_SNAPSHOT
}

data class AndroidNodeSnapshot(
    val id: String,
    val className: String?,
    val text: String?,
    val contentDescription: String?,
    val viewIdResourceName: String?,
    val bounds: String, // rect representation
    val isClickable: Boolean,
    val isEditable: Boolean,
    val isScrollable: Boolean,
    val isPassword: Boolean,
    val isSensitive: Boolean
)

data class AndroidPerceptionSnapshot(
    val ownerId: String,
    val packageName: String?,
    val activityName: String?,
    val windowTitle: String?,
    val observedAtMs: Long,
    val source: AndroidObservationSource,
    val isSecureScreen: Boolean,
    val hasSensitiveData: Boolean,
    val nodes: List<AndroidNodeSnapshot>,
    val summary: String,
    val confidence: Float,
    val screenshotPathOrUri: String? = null
)

data class AndroidObservationDecision(
    val source: AndroidObservationSource,
    val requiresVisualCapture: Boolean,
    val requiresAiVision: Boolean,
    val confidence: Float,
    val reason: String
)
