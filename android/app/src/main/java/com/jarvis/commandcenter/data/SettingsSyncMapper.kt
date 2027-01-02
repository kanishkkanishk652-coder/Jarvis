package com.jarvis.commandcenter.data

import kotlin.math.roundToInt

/**
 * Pure-Kotlin Firestore settings serializer & normalizer aligned strictly with
 * firestore.rules `isValidUserProfile` and the Web VoiceGestureCard contract.
 */
object SettingsSyncMapper {

    val ALLOWED_PERSONAS = setOf("jarvis", "ultron", "friday", "kanishk")
    val ALLOWED_VOICES = setOf("Kore", "Puck", "Charon", "Fenrir", "Zephyr")
    val ALLOWED_CAPTURE_MODES = setOf("Wake \"Jarvis\"", "Push-to-Talk", "Whisper Mode")
    val ALLOWED_LANGUAGES = setOf(
        "en-US", "en-IN", "en-GB", "hi-IN", "hinglish",
        "es-ES", "fr-FR", "de-DE", "ja-JP", "ko-KR",
        "pt-BR", "ar-SA", "zh-CN"
    )
    val ALLOWED_HUMOR_STYLES = setOf("classic", "witty", "sarcastic", "playful")

    fun defaultVoiceForPersona(persona: String): String = when (persona.trim().lowercase()) {
        "ultron" -> "Fenrir"
        "friday" -> "Kore"
        "kanishk" -> "Puck"
        else -> "Charon"
    }

    /**
     * Converts fractional legacy Android sensitivity (0.0..1.0) or percentage (10..100)
     * into the authoritative integer percentage [10..100] enforced by firestore.rules.
     */
    fun normalizeMicSensitivity(raw: Any?): Int {
        val numeric = (raw as? Number)?.toDouble() ?: return 72
        if (!numeric.isFinite()) return 72
        val scaled = if (numeric in 0.0..1.0) {
            (numeric * 100.0).roundToInt()
        } else {
            numeric.roundToInt()
        }
        return scaled.coerceIn(10, 100)
    }

    fun sanitizeSettings(input: JarvisUserSettings): JarvisUserSettings {
        val safePersona = if (input.persona in ALLOWED_PERSONAS) input.persona else "jarvis"
        return input.copy(
            persona = safePersona,
            voiceName = if (input.voiceName in ALLOWED_VOICES) input.voiceName else defaultVoiceForPersona(safePersona),
            captureMode = if (input.captureMode in ALLOWED_CAPTURE_MODES) input.captureMode else "Push-to-Talk",
            language = if (input.language in ALLOWED_LANGUAGES) input.language else "en-IN",
            humorStyle = if (input.humorStyle in ALLOWED_HUMOR_STYLES) input.humorStyle else "classic",
            micSensitivity = normalizeMicSensitivity(input.micSensitivity)
        )
    }

    fun fromFirestoreMap(data: Map<String, Any?>): JarvisUserSettings {
        val rawPersona = data["persona"] as? String
        val rawVoice = data["voiceName"] as? String
        val rawCapture = data["captureMode"] as? String
        val rawLang = data["language"] as? String
        val rawHumor = data["humorStyle"] as? String
        val safePersona = if (rawPersona != null && rawPersona in ALLOWED_PERSONAS) rawPersona else "jarvis"
        return JarvisUserSettings(
            persona = safePersona,
            voiceName = if (rawVoice != null && rawVoice in ALLOWED_VOICES) rawVoice else defaultVoiceForPersona(safePersona),
            captureMode = if (rawCapture != null && rawCapture in ALLOWED_CAPTURE_MODES) rawCapture else "Push-to-Talk",
            spokenReplies = (data["spokenReplies"] as? Boolean) ?: true,
            focusShield = (data["focusShield"] as? Boolean) ?: false,
            language = if (rawLang != null && rawLang in ALLOWED_LANGUAGES) rawLang else "en-IN",
            humorStyle = if (rawHumor != null && rawHumor in ALLOWED_HUMOR_STYLES) rawHumor else "classic",
            memoryLearningPaused = (data["memoryLearningPaused"] as? Boolean) ?: false,
            micSensitivity = normalizeMicSensitivity(data["micSensitivity"]),
            palmWaveMute = (data["palmWaveMute"] as? Boolean) ?: false,
            airPinchScroll = (data["airPinchScroll"] as? Boolean) ?: false,
            gazeToWake = (data["gazeToWake"] as? Boolean) ?: false
        )
    }

    fun toFirestorePayload(
        uid: String,
        settings: JarvisUserSettings,
        updatedAtMarker: Any
    ): HashMap<String, Any> {
        val clean = sanitizeSettings(settings)
        return hashMapOf(
            "uid" to uid,
            "focusShield" to clean.focusShield,
            "spokenReplies" to clean.spokenReplies,
            "persona" to clean.persona,
            "voiceName" to clean.voiceName,
            "captureMode" to clean.captureMode,
            "micSensitivity" to clean.micSensitivity,
            "palmWaveMute" to clean.palmWaveMute,
            "airPinchScroll" to clean.airPinchScroll,
            "gazeToWake" to clean.gazeToWake,
            "language" to clean.language,
            "humorStyle" to clean.humorStyle,
            "memoryLearningPaused" to clean.memoryLearningPaused,
            "updatedAt" to updatedAtMarker
        )
    }

    /**
     * Models SetOptions.merge() behavior for unit tests so Web-only fields
     * (`customVoiceStyle`, `customGreeting`, `defaultCity`, `defaultTimezone`) are preserved.
     */
    fun applyMergeWrite(
        existingDoc: Map<String, Any?>,
        uid: String,
        settings: JarvisUserSettings,
        updatedAtMarker: Any
    ): Map<String, Any?> {
        val merged = LinkedHashMap<String, Any?>(existingDoc)
        merged.putAll(toFirestorePayload(uid, settings, updatedAtMarker))
        return merged
    }
}
