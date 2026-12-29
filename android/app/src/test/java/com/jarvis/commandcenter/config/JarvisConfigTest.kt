package com.jarvis.commandcenter.config

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class JarvisConfigTest {

    @Test
    fun `accepts https URLs and trims trailing slash`() {
        val result = JarvisConfig.validateServerBaseUrl(
            "  https://jarvis.example.com/  ",
            isDebugBuild = false
        )
        assertTrue(result.valid)
        assertEquals("https://jarvis.example.com", result.normalizedUrl)
    }

    @Test
    fun `allows cleartext loopback only in debug builds`() {
        val debugEmulator = JarvisConfig.validateServerBaseUrl(
            "http://10.0.2.2:3000",
            isDebugBuild = true
        )
        assertTrue(debugEmulator.valid)
        assertEquals("http://10.0.2.2:3000", debugEmulator.normalizedUrl)

        val releaseEmulator = JarvisConfig.validateServerBaseUrl(
            "http://10.0.2.2:3000",
            isDebugBuild = false
        )
        assertFalse(releaseEmulator.valid)
    }

    @Test
    fun `rejects remote cleartext http even in debug builds`() {
        val remoteHttp = JarvisConfig.validateServerBaseUrl(
            "http://api.jarvis.example.com",
            isDebugBuild = true
        )
        assertFalse(remoteHttp.valid)
    }

    @Test
    fun `rejects empty urls, unsupported schemes, and embedded credentials`() {
        assertFalse(JarvisConfig.validateServerBaseUrl("   ", isDebugBuild = true).valid)
        assertFalse(JarvisConfig.validateServerBaseUrl("ftp://jarvis.example.com", isDebugBuild = true).valid)
        assertFalse(JarvisConfig.validateServerBaseUrl("https://user:pass@jarvis.example.com", isDebugBuild = true).valid)
    }
}
