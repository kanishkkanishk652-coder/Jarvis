package com.jarvis.commandcenter.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamAndStateTransitionTest {

    @Test
    fun `intentional SSE cancel suppresses error reporting and resolves message list cleanly`() {
        val handle = ChatStreamHandle()
        assertTrue(StreamLifecycleRules.shouldDispatchEvent(handle))
        assertTrue(StreamLifecycleRules.shouldDispatchError(handle))

        // Simulate user tapping Stop before any delta arrived (including pre-connect race)
        handle.cancel()
        assertTrue(handle.isCancelled())
        assertFalse(StreamLifecycleRules.shouldDispatchEvent(handle))
        assertFalse(StreamLifecycleRules.shouldDispatchError(handle))

        val msgs = listOf(
            ChatMessageItem("u1", "user", "Hello", "android", "12:00"),
            ChatMessageItem("a1", "assistant", "", "android", "12:00", isStreaming = true)
        )
        val cleaned = StreamLifecycleRules.resolveCancelledMessages(msgs, "a1")
        assertEquals(1, cleaned.size)
        assertEquals("u1", cleaned[0].id)
    }

    @Test
    fun `cancelling mid-stream preserves partial text and clears streaming flag`() {
        val msgs = listOf(
            ChatMessageItem("u1", "user", "Explain Kotlin", "android", "12:01"),
            ChatMessageItem("a1", "assistant", "Kotlin is a statically", "android", "12:01", isStreaming = true)
        )
        val cleaned = StreamLifecycleRules.resolveCancelledMessages(msgs, "a1")
        assertEquals(2, cleaned.size)
        assertFalse(cleaned[1].isStreaming)
        assertEquals("Kotlin is a statically", cleaned[1].text)
    }

    @Test
    fun `resolves selected Windows device id stably across overview refreshes`() {
        val win1 = RegisteredDeviceRecord(
            deviceId = "win_alpha",
            ownerId = "u1",
            deviceType = "windows",
            displayName = "Alpha PC",
            appVersion = "0.7.3",
            capabilities = emptyList(),
            status = "active",
            online = true,
            lastSeenAtMs = 100L,
            credentialVersion = 1,
            hasCredential = true
        )
        val win2 = win1.copy(deviceId = "win_beta", displayName = "Beta PC", online = false)

        // Initial selection chooses online device
        assertEquals("win_alpha", JarvisJsonParser.resolveSelectedWindowsDeviceId("", listOf(win2, win1)))

        // User explicitly picks win_beta; 10s poll returns new list -> selection MUST stick
        assertEquals("win_beta", JarvisJsonParser.resolveSelectedWindowsDeviceId("win_beta", listOf(win1, win2)))

        // Selected device disappears/revoked -> falls back to active online device
        assertEquals("win_alpha", JarvisJsonParser.resolveSelectedWindowsDeviceId("win_beta", listOf(win1)))
    }

    @Test
    fun `single controlled 401 retry decision respects alreadyRetried and DEVICE_REVOKED`() {
        assertTrue(JarvisJsonParser.shouldRetryAuthAfter401(401, false, "UNAUTHORIZED", "fresh_jwt"))
        assertFalse(JarvisJsonParser.shouldRetryAuthAfter401(401, true, "UNAUTHORIZED", "fresh_jwt"))
        assertFalse(JarvisJsonParser.shouldRetryAuthAfter401(401, false, "DEVICE_REVOKED", "fresh_jwt"))
        assertFalse(JarvisJsonParser.shouldRetryAuthAfter401(403, false, "FORBIDDEN", "fresh_jwt"))
        assertFalse(JarvisJsonParser.shouldRetryAuthAfter401(401, false, "UNAUTHORIZED", null))
    }
}
