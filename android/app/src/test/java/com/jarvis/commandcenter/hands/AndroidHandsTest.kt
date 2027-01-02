package com.jarvis.commandcenter.hands

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidHandsTest {

    @Test
    fun `sensitive fields including passwords, pins, otps and cards are strictly blocked`() {
        assertTrue(AndroidHandsSafetyGuard.isSensitiveNode(isPassword = true))
        assertTrue(AndroidHandsSafetyGuard.isSensitiveNode(isPassword = false, text = "Enter your OTP code"))
        assertTrue(AndroidHandsSafetyGuard.isSensitiveNode(isPassword = false, viewIdResourceName = "pin_input_field"))
        assertTrue(AndroidHandsSafetyGuard.isSensitiveNode(isPassword = false, contentDescription = "Credit card CVV"))
        assertFalse(AndroidHandsSafetyGuard.isSensitiveNode(isPassword = false, text = "Settings", contentDescription = "Open settings"))
    }

    @Test
    fun `consequential actions pause for explicit user confirmation`() {
        val executed = mutableListOf<String>()
        val controller = AndroidHandsController(
            executor = { act ->
                executed.add(act.id)
                AndroidHandsExecutionResult(true, "done")
            },
            onProgress = {}
        )
        val sendAction = AndroidHandsAction(
            id = "send_1",
            type = AndroidHandsActionType.TAP_NODE,
            targetLabel = "Send Message",
            idempotent = false
        )
        val state1 = controller.executeBatch("Send message", listOf(sendAction))
        assertEquals(AndroidHandsTaskState.WAITING_CONFIRMATION, state1.taskState)
        assertTrue(executed.isEmpty())

        val state2 = controller.confirmPendingAction()
        assertEquals(AndroidHandsTaskState.COMPLETED, state2.taskState)
        assertEquals(listOf("send_1"), executed)
    }

    @Test
    fun `skill matcher resolves navigation, scroll, tap, type and screen perception with 0 AI calls`() {
        val back = AndroidHandsSkillMatcher.match("Jarvis, go back") as AndroidLocalPlanResult.MatchedActions
        assertEquals(0, back.aiCallsUsed)
        assertEquals("BACK", back.actions[0].keyName)

        val scroll = AndroidHandsSkillMatcher.match("scroll down") as AndroidLocalPlanResult.MatchedActions
        assertEquals(AndroidScrollDirection.DOWN, scroll.actions[0].scrollDirection)

        val tap = AndroidHandsSkillMatcher.match("tap Settings") as AndroidLocalPlanResult.MatchedActions
        assertEquals(AndroidHandsActionType.TAP_NODE, tap.actions[0].type)

        val query = AndroidHandsSkillMatcher.match("Jarvis, what is on my screen?") as AndroidLocalPlanResult.ScreenPerceptionQuery
        assertEquals("describe", query.queryType)

        val find = AndroidHandsSkillMatcher.match("Find the settings button") as AndroidLocalPlanResult.ScreenPerceptionQuery
        assertEquals("find", find.queryType)
        assertEquals("settings", find.targetLabel)
    }

    @Test
    fun `windows commands are strictly rejected from local Android Hands matcher`() {
        val res = AndroidHandsSkillMatcher.match("Open Notepad on Windows")
        assertTrue(res is AndroidLocalPlanResult.Unmatched)
        assertTrue(AndroidHandsSafetyGuard.isWindowsTargetCommand("open file explorer on my pc"))
    }

    @Test
    fun `non-idempotent actions are never auto-retried`() {
        val pay = AndroidHandsAction("p1", AndroidHandsActionType.TAP_NODE, targetLabel = "Pay now", idempotent = false)
        assertFalse(AndroidHandsSafetyGuard.canAutoRetry(pay))
    }

    @Test
    fun `cancellation and account switch clear pending actions immediately`() {
        val controller = AndroidHandsController(
            executor = { AndroidHandsExecutionResult(true, "ok") },
            onProgress = {}
        )
        val pay = AndroidHandsAction("p1", AndroidHandsActionType.TAP_NODE, targetLabel = "Checkout", idempotent = false)
        controller.executeBatch("Checkout", listOf(pay))
        val cancelled = controller.cancel("User stopped")
        assertEquals(AndroidHandsTaskState.CANCELLED, cancelled.taskState)

        val reset = controller.resetForAccountSwitch()
        assertEquals(AndroidHandsTaskState.IDLE, reset.taskState)
        assertEquals(0, reset.totalSteps)
    }
}
