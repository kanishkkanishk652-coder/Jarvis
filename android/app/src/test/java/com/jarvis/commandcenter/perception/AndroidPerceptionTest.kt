package com.jarvis.commandcenter.perception

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidPerceptionTest {

    @Test
    fun `sensitive keyword detection correctly flags passwords and secrets`() {
        assertTrue(AndroidPerceptionSafetyGuard.isSensitiveText("My password is secret"))
        assertTrue(AndroidPerceptionSafetyGuard.isSensitiveText("Enter your PIN"))
        assertTrue(AndroidPerceptionSafetyGuard.isSensitiveText("OTP verification code"))
        assertTrue(AndroidPerceptionSafetyGuard.isSensitiveText("credit_card_number"))
        assertFalse(AndroidPerceptionSafetyGuard.isSensitiveText("Welcome to Jarvis Dashboard"))
        assertFalse(AndroidPerceptionSafetyGuard.isSensitiveText("Settings"))
    }

    @Test
    fun `sensitive value redaction replaces secrets and passwords`() {
        val redactedPwd = AndroidPerceptionSafetyGuard.redactSensitiveValue("secret123", true)
        assertEquals("[REDACTED_SENSITIVE]", redactedPwd)

        val redactedPin = AndroidPerceptionSafetyGuard.redactSensitiveValue("Enter PIN 1234", false)
        assertEquals("[REDACTED_SENSITIVE]", redactedPin)

        val normalText = AndroidPerceptionSafetyGuard.redactSensitiveValue("Jarvis Command Center", false)
        assertEquals("Jarvis Command Center", normalText)
    }

    @Test
    fun `observation decision respects secure screen flag`() {
        val decision = AndroidPerceptionSafetyGuard.evaluateObservationDecision(
            goal = "What is on my screen?",
            accessibilityAvailable = true,
            isCanvasOrUnlabeled = false,
            secureScreen = true
        )
        assertEquals(AndroidObservationSource.CACHED_SNAPSHOT, decision.source)
        assertFalse(decision.requiresVisualCapture)
        assertEquals(0.0f, decision.confidence)
        assertTrue(decision.reason.contains("FLAG_SECURE"))
    }

    @Test
    fun `observation decision defaults to accessibility when available`() {
        val decision = AndroidPerceptionSafetyGuard.evaluateObservationDecision(
            goal = "Find the settings button",
            accessibilityAvailable = true,
            isCanvasOrUnlabeled = false,
            secureScreen = false
        )
        assertEquals(AndroidObservationSource.ACCESSIBILITY, decision.source)
        assertFalse(decision.requiresVisualCapture)
        assertTrue(decision.confidence > 0.9f)
    }

    @Test
    fun `observation decision requests media projection when accessibility is missing for visual goals`() {
        val decision = AndroidPerceptionSafetyGuard.evaluateObservationDecision(
            goal = "Look at this image",
            accessibilityAvailable = false,
            isCanvasOrUnlabeled = true,
            secureScreen = false
        )
        assertEquals(AndroidObservationSource.MEDIA_PROJECTION, decision.source)
        assertTrue(decision.requiresVisualCapture)
        assertTrue(decision.requiresAiVision)
    }

    @Test
    fun `observation and execution separation invariant prevents automatic action authorization`() {
        // Invariant: Observing a screen must never automatically authorize an action.
        assertTrue(AndroidPerceptionSafetyGuard.validateObservationExecutionSeparation(isObserving = true, actionAttempted = false))
        assertFalse(AndroidPerceptionSafetyGuard.validateObservationExecutionSeparation(isObserving = true, actionAttempted = true))
    }

    @Test
    fun `controller handles lifecycle cleanup and session termination`() {
        val controller = AndroidPerceptionController(ownerId = "user_alpha")
        controller.setMediaProjectionAuthorized(true)
        assertTrue(controller.isMediaProjectionActive())

        val node = AndroidNodeSnapshot(
            id = "n1",
            className = "android.widget.EditText",
            text = "my_password_123",
            contentDescription = "Password field",
            viewIdResourceName = "password_input",
            bounds = "[0,0][100,100]",
            isClickable = true,
            isEditable = true,
            isScrollable = false,
            isPassword = true,
            isSensitive = false
        )

        val snapshot = controller.buildUnifiedSnapshot(
            packageName = "com.example.bank",
            activityName = "LoginActivity",
            windowTitle = "Sign In",
            rawNodes = listOf(node),
            source = AndroidObservationSource.ACCESSIBILITY
        )

        assertNotNull(snapshot)
        assertTrue(snapshot.hasSensitiveData)
        assertEquals("[REDACTED_SENSITIVE]", snapshot.nodes[0].text)

        // Stop session & cleanup (Account switch / revocation test)
        controller.stopSessionAndCleanup()
        assertFalse(controller.isMediaProjectionActive())
        val staleSnapshot = controller.getLastSnapshot()
        assertFalse(staleSnapshot?.summary?.contains("Sign In") == true)
    }

    @Test
    fun `controller respects secure screen during snapshot creation`() {
        val controller = AndroidPerceptionController(ownerId = "user_alpha")
        controller.setSecureScreen(true)

        val snapshot = controller.buildUnifiedSnapshot(
            packageName = "com.bank.secure",
            activityName = "AccountActivity",
            windowTitle = "Balances",
            rawNodes = emptyList(),
            source = AndroidObservationSource.ACCESSIBILITY
        )

        assertTrue(snapshot.isSecureScreen)
        assertTrue(snapshot.nodes.isEmpty())
        assertTrue(snapshot.summary.contains("FLAG_SECURE"))
    }
}
