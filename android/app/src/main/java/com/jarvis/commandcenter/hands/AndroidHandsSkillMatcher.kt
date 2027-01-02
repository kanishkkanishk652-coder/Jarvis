package com.jarvis.commandcenter.hands

import java.util.UUID

sealed class AndroidLocalPlanResult {
    data class MatchedActions(
        val actions: List<AndroidHandsAction>,
        val description: String,
        val aiCallsUsed: Int = 0
    ) : AndroidLocalPlanResult()

    data class ScreenPerceptionQuery(
        val queryType: String,
        val targetLabel: String? = null,
        val originalQuery: String
    ) : AndroidLocalPlanResult()

    data class Unmatched(val reason: String) : AndroidLocalPlanResult()
}

/**
 * Deterministic local skill matcher for Android Hands (0 AI calls).
 * Handles navigation, scroll, direct tap/long-press, ordinary text entry, and screen-perception queries.
 */
object AndroidHandsSkillMatcher {

    fun match(rawGoal: String): AndroidLocalPlanResult {
        val goal = rawGoal.trim()
        if (goal.isEmpty()) return AndroidLocalPlanResult.Unmatched("Empty goal.")
        val lower = goal.lowercase()
            .replace(Regex("""^(hey\s+)?jarvis[,:\s]+"""), "")
            .trim()
            .trimEnd('.', '!', '?')

        // Keep Windows desktop commands completely separate
        if (AndroidHandsSafetyGuard.isWindowsTargetCommand(lower)) {
            return AndroidLocalPlanResult.Unmatched("Command targets Windows Desktop Hands, not this Android device.")
        }

        // Screen perception queries (read-only — NEVER authorize an action)
        if (lower.contains("what is on my screen") || lower.contains("what's on my screen") || lower == "describe screen") {
            return AndroidLocalPlanResult.ScreenPerceptionQuery("describe", null, goal)
        }
        if (lower.contains("explain this screen") || lower.contains("explain my screen")) {
            return AndroidLocalPlanResult.ScreenPerceptionQuery("explain", null, goal)
        }
        if (lower.contains("help me navigate")) {
            return AndroidLocalPlanResult.ScreenPerceptionQuery("navigate_help", null, goal)
        }
        Regex("""^find\s+(?:the\s+)?(.+?)(?:\s+button|\s+icon|\s+link)?$""").matchEntire(lower)?.let { m ->
            val target = m.groupValues[1].trim()
            if (target.isNotBlank()) {
                return AndroidLocalPlanResult.ScreenPerceptionQuery("find", target, goal)
            }
        }

        // Deterministic global navigation (0 AI calls)
        when (lower) {
            "go back", "back", "navigate back" ->
                return single(AndroidHandsActionType.PRESS_KEY, keyName = "BACK", description = "Navigate Back")
            "go home", "home", "home screen" ->
                return single(AndroidHandsActionType.PRESS_KEY, keyName = "HOME", description = "Go Home")
            "recents", "recent apps", "open recents" ->
                return single(AndroidHandsActionType.PRESS_KEY, keyName = "RECENTS", description = "Open Recent Apps")
            "notifications", "open notifications", "show notifications" ->
                return single(AndroidHandsActionType.PRESS_KEY, keyName = "NOTIFICATIONS", description = "Open Notifications")
        }

        // Deterministic scrolling (0 AI calls)
        when {
            lower in setOf("scroll down", "swipe down", "page down") ->
                return scroll(AndroidScrollDirection.DOWN, "Scroll Down")
            lower in setOf("scroll up", "swipe up", "page up") ->
                return scroll(AndroidScrollDirection.UP, "Scroll Up")
            lower in setOf("scroll left", "swipe left") ->
                return scroll(AndroidScrollDirection.LEFT, "Scroll Left")
            lower in setOf("scroll right", "swipe right") ->
                return scroll(AndroidScrollDirection.RIGHT, "Scroll Right")
        }

        // Direct text entry: "type <text> into <target>"
        Regex("""^type\s+(.+?)\s+(?:into|in)\s+(.+)$""").matchEntire(lower)?.let { m ->
            val textVal = goal.substring(
                goal.lowercase().indexOf(m.groupValues[1]),
                goal.lowercase().indexOf(m.groupValues[1]) + m.groupValues[1].length
            ).trim()
            val targetLabel = m.groupValues[2].trim()
            val action = AndroidHandsAction(
                id = newId(),
                type = AndroidHandsActionType.TYPE_TEXT,
                targetLabel = targetLabel,
                text = textVal,
                idempotent = false
            )
            return AndroidLocalPlanResult.MatchedActions(
                actions = listOf(action),
                description = "Type text into \"$targetLabel\"",
                aiCallsUsed = 0
            )
        }

        // Direct long press: "long press <target>"
        Regex("""^(?:long press|press and hold)\s+(?:the\s+)?(.+)$""").matchEntire(lower)?.let { m ->
            val target = m.groupValues[1].trim()
            val action = AndroidHandsAction(
                id = newId(),
                type = AndroidHandsActionType.LONG_PRESS,
                targetLabel = target,
                idempotent = false
            )
            return AndroidLocalPlanResult.MatchedActions(
                actions = listOf(action),
                description = "Long press \"$target\"",
                aiCallsUsed = 0
            )
        }

        // Direct tap: "tap <target>" / "click <target>" / "press <target>"
        Regex("""^(?:tap|click|press)\s+(?:the\s+|on\s+)?(.+)$""").matchEntire(lower)?.let { m ->
            val target = m.groupValues[1].trim()
            if (target.isNotBlank()) {
                val action = AndroidHandsAction(
                    id = newId(),
                    type = AndroidHandsActionType.TAP_NODE,
                    targetLabel = target,
                    idempotent = !AndroidHandsSafetyGuard.isConsequential(
                        AndroidHandsAction(id = "tmp", type = AndroidHandsActionType.TAP_NODE, targetLabel = target)
                    )
                )
                return AndroidLocalPlanResult.MatchedActions(
                    actions = listOf(action),
                    description = "Tap \"$target\"",
                    aiCallsUsed = 0
                )
            }
        }

        return AndroidLocalPlanResult.Unmatched("Requires AI planning or unfamiliar screen workflow.")
    }

    private fun single(
        type: AndroidHandsActionType,
        keyName: String? = null,
        description: String
    ): AndroidLocalPlanResult.MatchedActions =
        AndroidLocalPlanResult.MatchedActions(
            actions = listOf(AndroidHandsAction(id = newId(), type = type, keyName = keyName, idempotent = true)),
            description = description,
            aiCallsUsed = 0
        )

    private fun scroll(
        direction: AndroidScrollDirection,
        description: String
    ): AndroidLocalPlanResult.MatchedActions =
        AndroidLocalPlanResult.MatchedActions(
            actions = listOf(
                AndroidHandsAction(
                    id = newId(),
                    type = AndroidHandsActionType.SCROLL,
                    scrollDirection = direction,
                    idempotent = true
                )
            ),
            description = description,
            aiCallsUsed = 0
        )

    private fun newId(): String = "ah_${UUID.randomUUID().toString().take(8)}"
}
