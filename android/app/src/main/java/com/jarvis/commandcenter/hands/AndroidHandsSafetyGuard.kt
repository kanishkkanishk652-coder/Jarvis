package com.jarvis.commandcenter.hands

import com.jarvis.commandcenter.perception.AndroidPerceptionSafetyGuard

object AndroidHandsSafetyGuard {

    private val PASSWORD_INPUT_CLASSES = listOf(
        "password",
        "passcode",
        "pinview",
        "otpview"
    )

    private val SENSITIVE_FIELD_KEYWORDS = listOf(
        "password",
        "passwd",
        "pwd",
        "pin",
        "otp",
        "verification code",
        "one-time",
        "cvv",
        "cvc",
        "ssn",
        "social security",
        "card number",
        "credit card",
        "debit card",
        "routing number",
        "auth_code",
        "2fa",
        "mfa",
        "passphrase",
        "recovery phrase",
        "seed phrase"
    )

    private val CONSEQUENTIAL_ACTION_KEYWORDS = listOf(
        "send",
        "submit",
        "publish",
        "post",
        "delete",
        "remove",
        "erase",
        "pay",
        "checkout",
        "purchase",
        "buy",
        "order",
        "transfer",
        "wire",
        "confirm payment",
        "place order",
        "unsubscribe",
        "factory reset"
    )

    /**
     * Strictly checks whether a UI node represents a password, PIN, OTP, payment card, or other
     * protected field. Android Hands must NEVER read or type into these fields.
     */
    fun isSensitiveNode(
        isPassword: Boolean,
        className: String? = null,
        text: String? = null,
        contentDescription: String? = null,
        viewIdResourceName: String? = null,
        inputTypeIsPassword: Boolean = false
    ): Boolean {
        if (isPassword || inputTypeIsPassword) return true
        val lowerClass = className?.lowercase().orEmpty()
        if (PASSWORD_INPUT_CLASSES.any { lowerClass.contains(it) }) return true

        val combined = listOfNotNull(text, contentDescription, viewIdResourceName)
            .joinToString(" ")
            .lowercase()
        if (combined.isBlank()) return false
        if (AndroidPerceptionSafetyGuard.isSensitiveText(combined)) return true
        return SENSITIVE_FIELD_KEYWORDS.any { combined.contains(it) }
    }

    /**
     * Returns a non-null confirmation reason when an action could send messages, publish content,
     * delete data, place orders, or transfer money.
     */
    fun consequentialReason(
        action: AndroidHandsAction,
        targetNodeText: String? = null,
        targetNodeDesc: String? = null
    ): String? {
        if (action.requiresConfirmation) {
            return action.confirmationReason ?: "This action requires explicit user confirmation."
        }
        val combined = listOfNotNull(
            action.targetLabel,
            action.text,
            targetNodeText,
            targetNodeDesc
        ).joinToString(" ").lowercase()
        if (combined.isBlank()) return null
        val matched = CONSEQUENTIAL_ACTION_KEYWORDS.firstOrNull { kw ->
            Regex("""\b${Regex.escape(kw)}\b""").containsMatchIn(combined)
        } ?: return null
        return "Action may be consequential (\"$matched\"). Please confirm before Jarvis proceeds."
    }

    fun isConsequential(
        action: AndroidHandsAction,
        targetNodeText: String? = null,
        targetNodeDesc: String? = null
    ): Boolean = consequentialReason(action, targetNodeText, targetNodeDesc) != null

    /**
     * Validates an action before execution against device separation, sensitive-field blocks,
     * and non-idempotent safety rules.
     */
    fun validateAction(
        action: AndroidHandsAction,
        targetNode: AndroidNodeSummary? = null,
        isSecureWindow: Boolean = false
    ): AndroidHandsExecutionResult {
        if (isSecureWindow) {
            return AndroidHandsExecutionResult(
                ok = false,
                message = "Blocked: active screen is protected by FLAG_SECURE.",
                blockedBySafety = true
            )
        }

        if (targetNode != null && isSensitiveNode(
                isPassword = targetNode.isPassword || targetNode.isSensitive,
                className = targetNode.className,
                text = targetNode.text,
                contentDescription = targetNode.contentDescription,
                viewIdResourceName = targetNode.viewIdResourceName
            )
        ) {
            return AndroidHandsExecutionResult(
                ok = false,
                message = "Blocked: Jarvis never reads or enters data in password, PIN, OTP, or payment fields.",
                blockedBySafety = true
            )
        }

        if (action.type == AndroidHandsActionType.TYPE_TEXT &&
            isSensitiveNode(isPassword = false, text = action.targetLabel, viewIdResourceName = action.targetResourceId)
        ) {
            return AndroidHandsExecutionResult(
                ok = false,
                message = "Blocked: text entry into sensitive fields is disabled.",
                blockedBySafety = true
            )
        }

        val reason = consequentialReason(action, targetNode?.text, targetNode?.contentDescription)
        if (reason != null) {
            return AndroidHandsExecutionResult(
                ok = false,
                message = reason,
                pausedForConfirmation = true
            )
        }

        return AndroidHandsExecutionResult(ok = true, message = "Action passed safety checks.")
    }

    /**
     * Prevents accidental auto-retry of non-idempotent actions such as sending, paying, or deleting.
     */
    fun canAutoRetry(action: AndroidHandsAction): Boolean {
        if (!action.idempotent) return false
        return consequentialReason(action) == null
    }

    /**
     * Strictly separates local Android Hands goals from Windows desktop automation commands.
     */
    fun isWindowsTargetCommand(goal: String): Boolean {
        val lower = goal.lowercase().trim()
        val windowsMarkers = listOf(
            "on windows",
            "my pc",
            "my computer",
            "on desktop",
            "desktop hands",
            "notepad",
            "file explorer",
            "powershell",
            "windows app"
        )
        return windowsMarkers.any { lower.contains(it) }
    }
}
