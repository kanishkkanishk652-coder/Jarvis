package com.jarvis.commandcenter.voice

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.MediaPlayer
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Base64
import androidx.core.content.ContextCompat
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import java.io.File
import java.util.Locale

data class VoiceUiState(
    val permissionGranted: Boolean = false,
    val recognizerAvailable: Boolean = false,
    val listening: Boolean = false,
    val speaking: Boolean = false,
    val partialTranscript: String = "",
    val lastError: String? = null
)

/**
 * Android-native SpeechRecognizer + TextToSpeech controller with safe lifecycle
 * teardown, explicit RECORD_AUDIO permission verification, and Base64 TTS audio playback fallback.
 */
class AndroidVoiceController(
    context: Context,
    private val onFinalTranscript: (String) -> Unit
) {
    private val appContext = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())

    private var recognizer: SpeechRecognizer? = null
    private var tts: TextToSpeech? = null
    private var ttsReady = false
    private var mediaPlayer: MediaPlayer? = null

    private val _state = MutableStateFlow(
        VoiceUiState(
            permissionGranted = hasRecordAudioPermission(),
            recognizerAvailable = SpeechRecognizer.isRecognitionAvailable(appContext)
        )
    )
    val state: StateFlow<VoiceUiState> = _state.asStateFlow()

    init {
        tts = TextToSpeech(appContext) { status ->
            ttsReady = status == TextToSpeech.SUCCESS
            if (ttsReady) {
                tts?.language = Locale.US
                tts?.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                    override fun onStart(utteranceId: String?) {
                        _state.value = _state.value.copy(speaking = true)
                    }

                    override fun onDone(utteranceId: String?) {
                        _state.value = _state.value.copy(speaking = false)
                    }

                    @Deprecated("Deprecated in Java")
                    override fun onError(utteranceId: String?) {
                        _state.value = _state.value.copy(speaking = false)
                    }
                })
            }
        }
    }

    fun hasRecordAudioPermission(): Boolean {
        return ContextCompat.checkSelfPermission(
            appContext,
            Manifest.permission.RECORD_AUDIO
        ) == PackageManager.PERMISSION_GRANTED
    }

    fun refreshPermissionState() {
        _state.value = _state.value.copy(
            permissionGranted = hasRecordAudioPermission(),
            recognizerAvailable = SpeechRecognizer.isRecognitionAvailable(appContext)
        )
    }

    fun startListening(languageTag: String = "en-US") {
        refreshPermissionState()
        if (!_state.value.permissionGranted) {
            _state.value = _state.value.copy(
                listening = false,
                lastError = "Microphone permission is required for voice commands."
            )
            return
        }
        if (!_state.value.recognizerAvailable) {
            _state.value = _state.value.copy(
                listening = false,
                lastError = "Android speech recognition service is unavailable on this device."
            )
            return
        }
        stopSpeaking()
        mainHandler.post {
            recognizer?.destroy()
            val instance = SpeechRecognizer.createSpeechRecognizer(appContext)
            recognizer = instance
            instance.setRecognitionListener(object : RecognitionListener {
                override fun onReadyForSpeech(params: Bundle?) {
                    _state.value = _state.value.copy(listening = true, partialTranscript = "", lastError = null)
                }

                override fun onBeginningOfSpeech() = Unit
                override fun onRmsChanged(rmsdB: Float) = Unit
                override fun onBufferReceived(buffer: ByteArray?) = Unit

                override fun onEndOfSpeech() {
                    _state.value = _state.value.copy(listening = false)
                }

                override fun onError(error: Int) {
                    val msg = when (error) {
                        SpeechRecognizer.ERROR_NO_MATCH -> "Didn't catch that. Tap mic and try again."
                        SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "No speech detected."
                        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "Microphone permission denied."
                        SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "Speech recognition network error."
                        else -> "Voice recognition interrupted (code $error)."
                    }
                    _state.value = _state.value.copy(listening = false, lastError = msg)
                }

                override fun onResults(results: Bundle?) {
                    val matches = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val text = matches?.firstOrNull()?.trim().orEmpty()
                    _state.value = _state.value.copy(listening = false, partialTranscript = text)
                    if (text.isNotEmpty()) {
                        onFinalTranscript(text)
                    }
                }

                override fun onPartialResults(partialResults: Bundle?) {
                    val matches = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)
                    val partial = matches?.firstOrNull()?.trim().orEmpty()
                    if (partial.isNotEmpty()) {
                        _state.value = _state.value.copy(partialTranscript = partial)
                    }
                }

                override fun onEvent(eventType: Int, params: Bundle?) = Unit
            })

            val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
                putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                putExtra(RecognizerIntent.EXTRA_LANGUAGE, languageTag)
                putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            }
            instance.startListening(intent)
        }
    }

    fun stopListening() {
        mainHandler.post {
            recognizer?.stopListening()
            _state.value = _state.value.copy(listening = false)
        }
    }

    fun speakLocal(text: String, languageTag: String = "en-US") {
        val clean = text.trim()
        if (clean.isEmpty() || !ttsReady) return
        val locale = Locale.forLanguageTag(languageTag)
        tts?.language = locale
        _state.value = _state.value.copy(speaking = true)
        tts?.speak(clean, TextToSpeech.QUEUE_FLUSH, null, "jarvis_${System.currentTimeMillis()}")
    }

    fun playBase64Audio(base64Data: String, mimeType: String) {
        stopSpeaking()
        val ext = if (mimeType.contains("mpeg") || mimeType.contains("mp3")) "mp3" else "wav"
        val tempFile = File.createTempFile("jarvis_tts_", ".$ext", appContext.cacheDir)
        try {
            val bytes = Base64.decode(base64Data, Base64.DEFAULT)
            tempFile.writeBytes(bytes)
            val player = MediaPlayer().apply {
                setDataSource(tempFile.absolutePath)
                setOnCompletionListener {
                    tempFile.delete()
                    _state.value = _state.value.copy(speaking = false)
                    release()
                }
                setOnErrorListener { mp, _, _ ->
                    tempFile.delete()
                    _state.value = _state.value.copy(speaking = false)
                    mp.release()
                    true
                }
                prepare()
                start()
            }
            mediaPlayer = player
            _state.value = _state.value.copy(speaking = true)
        } catch (_: Throwable) {
            tempFile.delete()
            _state.value = _state.value.copy(speaking = false)
        }
    }

    fun stopSpeaking() {
        tts?.stop()
        runCatching {
            mediaPlayer?.stop()
            mediaPlayer?.release()
        }
        mediaPlayer = null
        _state.value = _state.value.copy(speaking = false)
    }

    fun release() {
        stopSpeaking()
        mainHandler.post {
            recognizer?.destroy()
            recognizer = null
        }
        tts?.shutdown()
        tts = null
    }
}
