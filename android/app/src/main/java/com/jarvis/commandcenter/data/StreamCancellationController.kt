package com.jarvis.commandcenter.data

import okhttp3.sse.EventSource
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference

/**
 * Thread-safe handle created *before* SSE connection establishment so cancelling a stream
 * while the coroutine is still connecting or awaiting DNS/TLS immediately marks the handle
 * cancelled and aborts the EventSource upon attachment — eliminating pre-connect races and
 * preventing false UI error banners on intentional cancellation.
 */
class ChatStreamHandle {
    private val cancelled = AtomicBoolean(false)
    private val completed = AtomicBoolean(false)
    private val sourceRef = AtomicReference<EventSource?>(null)

    fun isCancelled(): Boolean = cancelled.get()
    fun isTerminal(): Boolean = cancelled.get() || completed.get()

    fun attach(eventSource: EventSource) {
        val prev = sourceRef.getAndSet(eventSource)
        if (prev != null && prev !== eventSource) {
            runCatching { prev.cancel() }
        }
        if (cancelled.get()) {
            runCatching { eventSource.cancel() }
        }
    }

    fun markCompleted() {
        completed.set(true)
    }

    fun cancel() {
        cancelled.set(true)
        sourceRef.getAndSet(null)?.let { es ->
            runCatching { es.cancel() }
        }
    }
}

/**
 * Pure-Kotlin state helper for evaluating SSE callback visibility and intentional cancellation.
 */
object StreamLifecycleRules {
    fun shouldDispatchError(handle: ChatStreamHandle): Boolean = !handle.isTerminal()
    fun shouldDispatchEvent(handle: ChatStreamHandle): Boolean = !handle.isTerminal()

    fun resolveCancelledMessages(
        messages: List<ChatMessageItem>,
        streamingReplyId: String?
    ): List<ChatMessageItem> {
        if (streamingReplyId == null) return messages
        val current = messages.firstOrNull { it.id == streamingReplyId } ?: return messages
        return if (current.text.isBlank()) {
            messages.filterNot { it.id == streamingReplyId }
        } else {
            messages.map { item ->
                if (item.id == streamingReplyId) item.copy(isStreaming = false) else item
            }
        }
    }
}
