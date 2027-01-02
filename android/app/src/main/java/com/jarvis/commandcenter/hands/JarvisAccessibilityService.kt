package com.jarvis.commandcenter.hands

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.GestureDescription
import android.graphics.Path
import android.graphics.Rect
import android.os.Bundle
import android.text.InputType
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import com.jarvis.commandcenter.perception.AndroidNodeSnapshot
import com.jarvis.commandcenter.perception.AndroidObservationSource
import com.jarvis.commandcenter.perception.AndroidPerceptionController
import com.jarvis.commandcenter.perception.AndroidPerceptionSafetyGuard
import com.jarvis.commandcenter.perception.AndroidPerceptionSnapshot
import java.util.concurrent.atomic.AtomicReference

/**
 * Native Android AccessibilityService for Stage 10.3 Android Hands & Screen Perception.
 *
 * Security & privacy invariants:
 * - Disabled by default until the user manually enables it in Android Accessibility Settings.
 * - Event-driven incremental updates (NO repeated screenshot polling).
 * - Never reads or types into password/PIN/OTP/payment fields.
 * - Respects FLAG_SECURE / protected window indicators.
 * - Stops and clears cached observations on interrupt, destroy, or account switch.
 */
class JarvisAccessibilityService : AccessibilityService() {

    private val currentPackageRef = AtomicReference<String?>(null)
    private val currentWindowTitleRef = AtomicReference<String?>(null)
    private val lastEventTimestampRef = AtomicReference<Long>(0L)
    private var lastSnapshot: AndroidUiSnapshot? = null

    @Volatile
    private var activeOwnerId: String = "unassigned"

    override fun onServiceConnected() {
        super.onServiceConnected()
        instance = this
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null) return
        val pkg = event.packageName?.toString()
        if (!pkg.isNullOrBlank()) {
            currentPackageRef.set(pkg)
        }
        val title = event.text?.firstOrNull()?.toString()
        if (event.eventType == AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED && !title.isNullOrBlank()) {
            currentWindowTitleRef.set(title.take(120))
            // Window changed: invalidate cached snapshot so stale coordinates are never clicked
            lastSnapshot = null
        }
        lastEventTimestampRef.set(System.currentTimeMillis())
    }

    override fun onInterrupt() {
        lastSnapshot = null
    }

    override fun onDestroy() {
        lastSnapshot = null
        if (instance === this) {
            instance = null
        }
        super.onDestroy()
    }

    fun setActiveOwner(ownerId: String) {
        if (ownerId != activeOwnerId) {
            lastSnapshot = null
            activeOwnerId = ownerId
        }
    }

    fun clearCachedObservations() {
        lastSnapshot = null
        currentPackageRef.set(null)
        currentWindowTitleRef.set(null)
    }

    fun getCachedSnapshotIfFresh(maxAgeMs: Long = 2_000L): AndroidUiSnapshot? {
        val snap = lastSnapshot ?: return null
        return if (!snap.isStale(System.currentTimeMillis(), maxAgeMs) && snap.ownerId == activeOwnerId) {
            snap
        } else {
            null
        }
    }

    fun captureSemanticTree(maxNodes: Int = 180): AndroidUiSnapshot {
        val root = rootInActiveWindow
        val collected = mutableListOf<AndroidNodeSummary>()
        var isSecure = false

        if (root != null) {
            try {
                // Best-effort check for secure/empty windows
                if (root.childCount == 0 && root.text.isNullOrBlank() && root.contentDescription.isNullOrBlank()) {
                    isSecure = true
                }
                val rect = Rect()
                collectNodesRecursive(root, collected, rect, 0, maxNodes)
            } finally {
                root.recycle()
            }
        }

        val snap = AndroidUiSnapshot(
            ownerId = activeOwnerId,
            packageName = currentPackageRef.get(),
            windowTitle = currentWindowTitleRef.get(),
            capturedAtMs = System.currentTimeMillis(),
            isSecureWindow = isSecure,
            nodes = collected
        )
        lastSnapshot = snap
        return snap
    }

    fun toUnifiedPerceptionSnapshot(
        perceptionController: AndroidPerceptionController,
        forceRefresh: Boolean = false
    ): AndroidPerceptionSnapshot {
        val ui = if (!forceRefresh) getCachedSnapshotIfFresh() ?: captureSemanticTree() else captureSemanticTree()
        perceptionController.setSecureScreen(ui.isSecureWindow)
        val rawNodes = ui.nodes.map { n ->
            AndroidNodeSnapshot(
                id = n.nodeId,
                className = n.className,
                text = n.text,
                contentDescription = n.contentDescription,
                viewIdResourceName = n.viewIdResourceName,
                bounds = n.bounds,
                isClickable = n.isClickable,
                isEditable = n.isEditable,
                isScrollable = n.isScrollable,
                isPassword = n.isPassword,
                isSensitive = n.isSensitive
            )
        }
        return perceptionController.buildUnifiedSnapshot(
            packageName = ui.packageName,
            activityName = null,
            windowTitle = ui.windowTitle,
            rawNodes = rawNodes,
            source = AndroidObservationSource.ACCESSIBILITY
        )
    }

    private fun collectNodesRecursive(
        node: AccessibilityNodeInfo?,
        out: MutableList<AndroidNodeSummary>,
        rect: Rect,
        depth: Int,
        maxNodes: Int
    ) {
        if (node == null || out.size >= maxNodes || depth > 24) return
        val inputType = node.inputType
        val isPasswordInput = (inputType and InputType.TYPE_TEXT_VARIATION_PASSWORD) != 0 ||
            (inputType and InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD) != 0 ||
            (inputType and InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD) != 0 ||
            (inputType and InputType.TYPE_NUMBER_VARIATION_PASSWORD) != 0

        val rawText = node.text?.toString()
        val rawDesc = node.contentDescription?.toString()
        val resId = node.viewIdResourceName
        val isSensitive = AndroidHandsSafetyGuard.isSensitiveNode(
            isPassword = node.isPassword,
            className = node.className?.toString(),
            text = rawText,
            contentDescription = rawDesc,
            viewIdResourceName = resId,
            inputTypeIsPassword = isPasswordInput
        )

        node.getBoundsInScreen(rect)
        val safeText = if (isSensitive) "[REDACTED_SENSITIVE]" else AndroidPerceptionSafetyGuard.redactSensitiveValue(rawText, false)
        val safeDesc = if (isSensitive) "[REDACTED_SENSITIVE]" else AndroidPerceptionSafetyGuard.redactSensitiveValue(rawDesc, false)

        if (!safeText.isNullOrBlank() || !safeDesc.isNullOrBlank() || node.isClickable || node.isEditable || node.isScrollable) {
            out.add(
                AndroidNodeSummary(
                    nodeId = "n_${out.size}",
                    className = node.className?.toString(),
                    text = safeText?.take(160),
                    contentDescription = safeDesc?.take(160),
                    viewIdResourceName = resId?.take(120),
                    bounds = "[${rect.left},${rect.top}][${rect.right},${rect.bottom}]",
                    isClickable = node.isClickable,
                    isLongClickable = node.isLongClickable,
                    isEditable = node.isEditable,
                    isScrollable = node.isScrollable,
                    isPassword = node.isPassword || isPasswordInput,
                    isSensitive = isSensitive
                )
            )
        }

        for (i in 0 until node.childCount) {
            if (out.size >= maxNodes) break
            val child = node.getChild(i)
            try {
                collectNodesRecursive(child, out, rect, depth + 1, maxNodes)
            } finally {
                child?.recycle()
            }
        }
    }

    fun performGlobalNavigation(keyName: String): Boolean {
        val action = when (keyName.uppercase()) {
            "BACK" -> GLOBAL_ACTION_BACK
            "HOME" -> GLOBAL_ACTION_HOME
            "RECENTS" -> GLOBAL_ACTION_RECENTS
            "NOTIFICATIONS" -> GLOBAL_ACTION_NOTIFICATIONS
            else -> return false
        }
        lastSnapshot = null
        return performGlobalAction(action)
    }

    fun performTapByLabel(label: String, longPress: Boolean = false): AndroidHandsExecutionResult {
        val root = rootInActiveWindow ?: return AndroidHandsExecutionResult(false, "No active window available.")
        try {
            val target = findNodeByLabel(root, label.lowercase().trim())
                ?: return AndroidHandsExecutionResult(false, "Could not find element matching \"$label\".")
            try {
                val summary = nodeToSummary(target)
                val check = AndroidHandsSafetyGuard.validateAction(
                    AndroidHandsAction(
                        id = "tap_check",
                        type = if (longPress) AndroidHandsActionType.LONG_PRESS else AndroidHandsActionType.TAP_NODE,
                        targetLabel = label
                    ),
                    summary
                )
                if (!check.ok) return check

                val ok = if (longPress) {
                    if (target.isLongClickable) target.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)
                    else dispatchNodeGesture(target, durationMs = 650L)
                } else {
                    if (target.isClickable) target.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    else dispatchNodeGesture(target, durationMs = 60L)
                }
                if (ok) lastSnapshot = null
                return AndroidHandsExecutionResult(ok, if (ok) "Executed action on \"$label\"." else "System rejected action on \"$label\".")
            } finally {
                target.recycle()
            }
        } finally {
            root.recycle()
        }
    }

    fun performSetTextByLabel(label: String, value: String): AndroidHandsExecutionResult {
        val root = rootInActiveWindow ?: return AndroidHandsExecutionResult(false, "No active window available.")
        try {
            val target = findNodeByLabel(root, label.lowercase().trim(), requireEditable = true)
                ?: return AndroidHandsExecutionResult(false, "Could not find editable field matching \"$label\".")
            try {
                val summary = nodeToSummary(target)
                val check = AndroidHandsSafetyGuard.validateAction(
                    AndroidHandsAction(
                        id = "type_check",
                        type = AndroidHandsActionType.TYPE_TEXT,
                        targetLabel = label,
                        text = value
                    ),
                    summary
                )
                if (!check.ok) return check
                val args = Bundle().apply {
                    putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, value)
                }
                val ok = target.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
                return AndroidHandsExecutionResult(ok, if (ok) "Entered text into \"$label\"." else "Unable to enter text into \"$label\".")
            } finally {
                target.recycle()
            }
        } finally {
            root.recycle()
        }
    }

    fun performScroll(direction: AndroidScrollDirection): Boolean {
        val root = rootInActiveWindow ?: return false
        try {
            val scrollable = findScrollableNode(root)
            if (scrollable != null) {
                try {
                    val action = when (direction) {
                        AndroidScrollDirection.DOWN, AndroidScrollDirection.RIGHT -> AccessibilityNodeInfo.ACTION_SCROLL_FORWARD
                        AndroidScrollDirection.UP, AndroidScrollDirection.LEFT -> AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD
                    }
                    val ok = scrollable.performAction(action)
                    if (ok) {
                        lastSnapshot = null
                        return true
                    }
                } finally {
                    scrollable.recycle()
                }
            }
            return dispatchScrollGesture(direction)
        } finally {
            root.recycle()
        }
    }

    private fun dispatchNodeGesture(node: AccessibilityNodeInfo, durationMs: Long): Boolean {
        val r = Rect()
        node.getBoundsInScreen(r)
        if (r.isEmpty) return false
        val path = Path().apply { moveTo(r.exactCenterX(), r.exactCenterY()) }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, durationMs))
            .build()
        return dispatchGesture(gesture, null, null)
    }

    private fun dispatchScrollGesture(direction: AndroidScrollDirection): Boolean {
        val dm = resources.displayMetrics
        val cx = dm.widthPixels * 0.5f
        val cy = dm.heightPixels * 0.5f
        val path = Path()
        when (direction) {
            AndroidScrollDirection.DOWN -> {
                path.moveTo(cx, dm.heightPixels * 0.75f)
                path.lineTo(cx, dm.heightPixels * 0.25f)
            }
            AndroidScrollDirection.UP -> {
                path.moveTo(cx, dm.heightPixels * 0.25f)
                path.lineTo(cx, dm.heightPixels * 0.75f)
            }
            AndroidScrollDirection.LEFT -> {
                path.moveTo(dm.widthPixels * 0.8f, cy)
                path.lineTo(dm.widthPixels * 0.2f, cy)
            }
            AndroidScrollDirection.RIGHT -> {
                path.moveTo(dm.widthPixels * 0.2f, cy)
                path.lineTo(dm.widthPixels * 0.8f, cy)
            }
        }
        val gesture = GestureDescription.Builder()
            .addStroke(GestureDescription.StrokeDescription(path, 0L, 260L))
            .build()
        lastSnapshot = null
        return dispatchGesture(gesture, null, null)
    }

    private fun findNodeByLabel(
        root: AccessibilityNodeInfo,
        query: String,
        requireEditable: Boolean = false
    ): AccessibilityNodeInfo? {
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        stack.add(root)
        while (stack.isNotEmpty()) {
            val node = stack.removeFirst()
            val text = node.text?.toString()?.lowercase().orEmpty()
            val desc = node.contentDescription?.toString()?.lowercase().orEmpty()
            val matches = text.contains(query) || desc.contains(query)
            if (matches && (!requireEditable || node.isEditable)) {
                return node
            }
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { stack.add(it) }
            }
        }
        return null
    }

    private fun findScrollableNode(root: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        val stack = ArrayDeque<AccessibilityNodeInfo>()
        stack.add(root)
        while (stack.isNotEmpty()) {
            val node = stack.removeFirst()
            if (node.isScrollable) return node
            for (i in 0 until node.childCount) {
                node.getChild(i)?.let { stack.add(it) }
            }
        }
        return null
    }

    private fun nodeToSummary(node: AccessibilityNodeInfo): AndroidNodeSummary {
        val r = Rect()
        node.getBoundsInScreen(r)
        val inputType = node.inputType
        val isPwdInput = (inputType and InputType.TYPE_TEXT_VARIATION_PASSWORD) != 0 ||
            (inputType and InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD) != 0 ||
            (inputType and InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD) != 0 ||
            (inputType and InputType.TYPE_NUMBER_VARIATION_PASSWORD) != 0
        val sensitive = AndroidHandsSafetyGuard.isSensitiveNode(
            isPassword = node.isPassword,
            className = node.className?.toString(),
            text = node.text?.toString(),
            contentDescription = node.contentDescription?.toString(),
            viewIdResourceName = node.viewIdResourceName,
            inputTypeIsPassword = isPwdInput
        )
        return AndroidNodeSummary(
            nodeId = "target",
            className = node.className?.toString(),
            text = if (sensitive) "[REDACTED_SENSITIVE]" else node.text?.toString(),
            contentDescription = if (sensitive) "[REDACTED_SENSITIVE]" else node.contentDescription?.toString(),
            viewIdResourceName = node.viewIdResourceName,
            bounds = "[${r.left},${r.top}][${r.right},${r.bottom}]",
            isClickable = node.isClickable,
            isLongClickable = node.isLongClickable,
            isEditable = node.isEditable,
            isScrollable = node.isScrollable,
            isPassword = node.isPassword || isPwdInput,
            isSensitive = sensitive
        )
    }

    companion object {
        @Volatile
        var instance: JarvisAccessibilityService? = null
            private set

        fun isConnected(): Boolean = instance != null
    }
}
