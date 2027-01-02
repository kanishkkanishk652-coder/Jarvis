package com.jarvis.commandcenter.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class SettingsSyncMapperTest {

    @Test
    fun `converts legacy fractional micSensitivity to integer percentage 10 to 100`() {
        assertEquals(72, SettingsSyncMapper.normalizeMicSensitivity(0.72))
        assertEquals(10, SettingsSyncMapper.normalizeMicSensitivity(0.02))
        assertEquals(100, SettingsSyncMapper.normalizeMicSensitivity(1.0))
        assertEquals(85, SettingsSyncMapper.normalizeMicSensitivity(85))
        assertEquals(10, SettingsSyncMapper.normalizeMicSensitivity(-5))
        assertEquals(100, SettingsSyncMapper.normalizeMicSensitivity(140))
    }

    @Test
    fun `fromFirestoreMap handles legacy doubles and invalid enums safely`() {
        val parsed = SettingsSyncMapper.fromFirestoreMap(
            mapOf(
                "persona" to "invalid_persona",
                "voiceName" to "Zephyr",
                "captureMode" to "Whisper Mode",
                "language" to "unknown-lang",
                "humorStyle" to "witty",
                "micSensitivity" to 0.72,
                "focusShield" to true,
                "spokenReplies" to false
            )
        )
        assertEquals("jarvis", parsed.persona)
        assertEquals("Zephyr", parsed.voiceName)
        assertEquals("Whisper Mode", parsed.captureMode)
        assertEquals("en-IN", parsed.language)
        assertEquals("witty", parsed.humorStyle)
        assertEquals(72, parsed.micSensitivity)
        assertEquals(true, parsed.focusShield)
        assertEquals(false, parsed.spokenReplies)
    }

    @Test
    fun `applyMergeWrite writes valid firestore rules payload and preserves web-only fields`() {
        val existingWebDoc = mapOf<String, Any?>(
            "uid" to "fb:user_123",
            "customVoiceStyle" to "crisp-british-butler",
            "customGreeting" to "Systems online, sir.",
            "defaultCity" to "Bengaluru",
            "defaultTimezone" to "Asia/Kolkata",
            "micSensitivity" to 60
        )

        val updatedSettings = JarvisUserSettings(
            persona = "friday",
            voiceName = "Kore",
            captureMode = "Push-to-Talk",
            spokenReplies = true,
            focusShield = true,
            language = "en-IN",
            humorStyle = "playful",
            memoryLearningPaused = false,
            micSensitivity = 88
        )

        val merged = SettingsSyncMapper.applyMergeWrite(
            existingDoc = existingWebDoc,
            uid = "fb:user_123",
            settings = updatedSettings,
            updatedAtMarker = "SERVER_TS"
        )

        // Android updates strictly comply with firestore.rules integer [10..100] range
        assertEquals(88, merged["micSensitivity"])
        assertEquals("friday", merged["persona"])
        assertEquals("en-IN", merged["language"])
        assertEquals(true, merged["focusShield"])

        // Web-only fields must remain untouched by merge write
        assertEquals("crisp-british-butler", merged["customVoiceStyle"])
        assertEquals("Systems online, sir.", merged["customGreeting"])
        assertEquals("Bengaluru", merged["defaultCity"])
        assertEquals("Asia/Kolkata", merged["defaultTimezone"])
        assertTrue(merged.containsKey("updatedAt"))
    }
}
