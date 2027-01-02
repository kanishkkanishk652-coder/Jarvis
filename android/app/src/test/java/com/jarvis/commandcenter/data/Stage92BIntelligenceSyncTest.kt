package com.jarvis.commandcenter.data

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Stage92BIntelligenceSyncTest {

    @Test
    fun `parseIntelligenceSnapshot prefers nested routing fields from live server schema`() {
        val intel = JSONObject(
            """
            {
              "ok": true,
              "activeTasksCount": 3,
              "capabilityStats": { "total": 19 },
              "routing": {
                "activeProvider": "groq",
                "activeModel": "llama-3.3-70b-versatile",
                "sessionRequests": 27,
                "sessionFailures": 2,
                "providerSwitches": 1,
                "estimatedTokensSaved": 9420,
                "avgLatencyMs": 195
              }
            }
            """.trimIndent()
        )
        val providers = JSONObject(
            """{ "webSearchConfigured": true, "geminiLiveReady": false }"""
        )

        val snap = JarvisJsonParser.parseIntelligenceSnapshot(intel, providers)
        assertEquals("groq", snap.activeProvider)
        assertEquals("llama-3.3-70b-versatile", snap.activeModel)
        assertEquals(27, snap.totalRequests)
        assertEquals(9420L, snap.estimatedTokensSaved)
        assertEquals(19, snap.learnedSkillsCount)
        assertEquals(3, snap.activeTasksCount)
        assertEquals(2, snap.sessionFailures)
        assertEquals(1, snap.providerSwitches)
        assertEquals(195, snap.avgLatencyMs)
        assertTrue(snap.webSearchConfigured)
        assertFalse(snap.geminiLiveReady)
    }

    @Test
    fun `sanitizeChatHistoryForRequest drops streaming placeholders, consecutive duplicates, and trailing prompt echo`() {
        val dirtyHistory = listOf(
            ChatMessageItem("u1", "user", "Hello Jarvis", "android", "10:00"),
            ChatMessageItem("u1_dup", "user", "Hello Jarvis", "android", "10:00"),
            ChatMessageItem("a1", "assistant", "Good morning.", "android", "10:00"),
            ChatMessageItem("a1_blank", "assistant", "   ", "android", "10:00"),
            ChatMessageItem("a_stream", "assistant", "Partial...", "android", "10:01", isStreaming = true),
            ChatMessageItem("u2_echo", "user", "What is next?", "android", "10:02")
        )

        val clean = JarvisJsonParser.sanitizeChatHistoryForRequest(
            history = dirtyHistory,
            currentMessage = "What is next?",
            maxTurns = 14
        )
        assertEquals(2, clean.size)
        assertEquals("Hello Jarvis", clean[0].text)
        assertEquals("Good morning.", clean[1].text)
    }

    @Test
    fun `parseChatStreamDoneMetadata parses SSE shortCircuit actions, controlIntent, tasks, and sources without auto-executing`() {
        val shortCircuitDone = JSONObject(
            """
            {
              "provider": "local",
              "model": "local-control-router",
              "planKind": "direct_response",
              "complexity": "trivial",
              "actions": [
                {
                  "name": "stop_all_tasks",
                  "args": { "reason": "User asked to inspect status", "count": 1 }
                }
              ],
              "controlIntent": {
                "intent": "list_active_tasks",
                "confidence": "high",
                "matchedPhrase": "show active tasks"
              },
              "tasks": [
                {
                  "id": "tsk_99",
                  "name": "Desktop Skill Run",
                  "module": "desktop",
                  "state": "running",
                  "stage": "Executing step 2",
                  "progressPct": 50,
                  "paused": false,
                  "cancellable": true,
                  "startedAtMs": 1700000000000
                }
              ],
              "sources": [
                { "title": "Jarvis Docs", "url": "https://jarvis.example/docs", "domain": "jarvis.example" }
              ]
            }
            """.trimIndent()
        )

        val metadata = JarvisJsonParser.parseChatStreamDoneMetadata(shortCircuitDone)
        assertEquals("local", metadata.provider)
        assertEquals("local-control-router", metadata.model)
        assertEquals("direct_response", metadata.planKind)
        assertNull(metadata.rollingSummary)
        assertEquals(1, metadata.actions.size)
        assertEquals("stop_all_tasks", metadata.actions[0].name)
        assertNotNull(metadata.controlIntent)
        assertEquals("list_active_tasks", metadata.controlIntent?.intent)
        assertEquals("high", metadata.controlIntent?.confidence)
        assertEquals(1, metadata.tasks.size)
        assertEquals("tsk_99", metadata.tasks[0].id)
        assertEquals(1, metadata.citations.size)
        assertEquals("Jarvis Docs", metadata.citations[0].title)

        // Apply onto assistant turn: summary unchanged (since short-circuit omitted rollingSummary) and metadata attached read-only
        val existingMessages = listOf(
            ChatMessageItem("u1", "user", "Show active tasks", "android", "10:05"),
            ChatMessageItem("a1", "assistant", "", "android", "10:05", isStreaming = true)
        )
        val (updatedMsgs, nextSummary) = StreamLifecycleRules.applyDoneMetadata(
            messages = existingMessages,
            assistantMsgId = "a1",
            finalText = "Active tasks (1): Desktop Skill Run",
            metadata = metadata,
            currentSummary = "Prior summary remains intact"
        )
        assertEquals("Prior summary remains intact", nextSummary)
        val assistantMsg = updatedMsgs.last()
        assertFalse(assistantMsg.isStreaming)
        assertEquals(1, assistantMsg.actions.size)
        assertEquals("list_active_tasks", assistantMsg.controlIntent?.intent)
        assertEquals(1, assistantMsg.tasks.size)
        assertEquals(1, assistantMsg.citations.size)
    }

    @Test
    fun `applyDoneMetadata updates rollingSummary when LLM SSE done provides rollingSummary`() {
        val llmDone = JSONObject(
            """
            {
              "provider": "gemini",
              "model": "gemini-3.1-flash-lite-preview",
              "planKind": "ai_assisted_task",
              "complexity": "low",
              "rollingSummary": "Discussed Android Task Centre and Windows confirmation.",
              "citations": [
                { "title": "Security Overview", "url": "https://example.org/sec" }
              ]
            }
            """.trimIndent()
        )
        val metadata = JarvisJsonParser.parseChatStreamDoneMetadata(llmDone)
        assertEquals("Discussed Android Task Centre and Windows confirmation.", metadata.rollingSummary)
        assertEquals(1, metadata.citations.size)

        val (_, nextSummary) = StreamLifecycleRules.applyDoneMetadata(
            messages = listOf(ChatMessageItem("a2", "assistant", "", "android", "10:06", isStreaming = true)),
            assistantMsgId = "a2",
            finalText = "All desktop actions require confirmation.",
            metadata = metadata,
            currentSummary = "Old summary"
        )
        assertEquals("Discussed Android Task Centre and Windows confirmation.", nextSummary)
    }

    @Test
    fun `server TTS is selected for configured personas in English and Hindi with local fallback on errors`() {
        val jarvisEn = JarvisUserSettings(persona = "jarvis", voiceName = "Charon", language = "en-US")
        val ultronEn = JarvisUserSettings(persona = "ultron", voiceName = "Fenrir", language = "en-IN")
        val fridayHi = JarvisUserSettings(persona = "friday", voiceName = "Kore", language = "hi-IN")

        assertTrue(JarvisJsonParser.shouldAttemptServerTts("Systems online, sir.", jarvisEn))
        assertTrue(JarvisJsonParser.shouldAttemptServerTts("Insignificant effort noted.", ultronEn))
        assertTrue(JarvisJsonParser.shouldAttemptServerTts("सभी सिस्टम सक्रिय हैं।", fridayHi))
        assertFalse(JarvisJsonParser.shouldAttemptServerTts("   ", jarvisEn))

        val jarvisBody = JarvisJsonParser.buildTtsBody("Systems online.", jarvisEn)
        assertEquals("jarvis", jarvisBody.getString("persona"))
        assertEquals("Charon", jarvisBody.getString("voice"))
        assertEquals("en-US", jarvisBody.getString("language"))

        val ultronBody = JarvisJsonParser.buildTtsBody("Execute.", ultronEn)
        assertEquals("ultron", ultronBody.getString("persona"))
        assertEquals("Fenrir", ultronBody.getString("voice"))
        assertEquals("en-IN", ultronBody.getString("language"))

        // Local TextToSpeech fallback triggers when either server TTS fails or MediaPlayer playback fails
        assertFalse(StreamLifecycleRules.shouldFallbackToLocalTts(serverSynthesisSucceeded = true, mediaPlaybackSucceeded = true))
        assertTrue(StreamLifecycleRules.shouldFallbackToLocalTts(serverSynthesisSucceeded = false, mediaPlaybackSucceeded = false))
        assertTrue(StreamLifecycleRules.shouldFallbackToLocalTts(serverSynthesisSucceeded = true, mediaPlaybackSucceeded = false))
    }
}
