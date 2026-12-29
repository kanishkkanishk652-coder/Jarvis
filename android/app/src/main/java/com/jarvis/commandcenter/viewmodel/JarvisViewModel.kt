package com.jarvis.commandcenter.viewmodel

import android.app.Activity
import android.app.Application
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.jarvis.commandcenter.config.JarvisConfig
import com.jarvis.commandcenter.data.ApiCallException
import com.jarvis.commandcenter.data.AuthRepository
import com.jarvis.commandcenter.data.AuthUserProfile
import com.jarvis.commandcenter.data.ChatMessageItem
import com.jarvis.commandcenter.data.ChatStreamHandle
import com.jarvis.commandcenter.data.ChatStreamListener
import com.jarvis.commandcenter.data.CloudTaskRecord
import com.jarvis.commandcenter.data.CloudTaskType
import com.jarvis.commandcenter.data.FirestoreSyncRepository
import com.jarvis.commandcenter.data.IntelligenceStatusSnapshot
import com.jarvis.commandcenter.data.JarvisApiClient
import com.jarvis.commandcenter.data.JarvisNavTab
import com.jarvis.commandcenter.data.JarvisNotificationItem
import com.jarvis.commandcenter.data.JarvisUserSettings
import com.jarvis.commandcenter.data.RegisteredDeviceRecord
import com.jarvis.commandcenter.data.SettingsSyncMapper
import com.jarvis.commandcenter.data.StreamLifecycleRules
import com.jarvis.commandcenter.data.SupervisorTaskRecord
import com.jarvis.commandcenter.notifications.JarvisNotificationManager
import com.jarvis.commandcenter.security.DeviceCredentialVault
import com.jarvis.commandcenter.security.DeviceLifecycleCoordinator
import com.jarvis.commandcenter.security.VaultDiagnostics
import com.jarvis.commandcenter.voice.AndroidVoiceController
import com.jarvis.commandcenter.voice.VoiceUiState
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID

data class JarvisUiState(
    val activeTab: JarvisNavTab = JarvisNavTab.Dashboard,
    val firebaseConfigured: Boolean = false,
    val user: AuthUserProfile? = null,
    val authBusy: Boolean = false,
    val authError: String? = null,
    val refreshingOverview: Boolean = false,
    val overviewError: String? = null,
    val firestoreError: String? = null,
    val serverBaseUrl: String = JarvisConfig.DEFAULT_API_BASE_URL,
    val vaultDiagnostics: VaultDiagnostics? = null,
    val thisDeviceId: String? = null,
    val deviceRevoked: Boolean = false,
    val devices: List<RegisteredDeviceRecord> = emptyList(),
    val cloudTasks: List<CloudTaskRecord> = emptyList(),
    val supervisorTasks: List<SupervisorTaskRecord> = emptyList(),
    val notifications: List<JarvisNotificationItem> = emptyList(),
    val readNotificationIds: Set<String> = emptySet(),
    val intelligence: IntelligenceStatusSnapshot = IntelligenceStatusSnapshot(),
    val messages: List<ChatMessageItem> = emptyList(),
    val streamingReplyId: String? = null,
    val chatBusy: Boolean = false,
    val chatError: String? = null,
    val settings: JarvisUserSettings = JarvisUserSettings(),
    val taskSubmitBusy: Boolean = false,
    val taskActionMessage: String? = null,
    val deviceActionMessage: String? = null
)

class JarvisViewModel(application: Application) : AndroidViewModel(application) {

    private val mainHandler = Handler(Looper.getMainLooper())
    private val vault = DeviceCredentialVault(application)
    private val lifecycleCoordinator = DeviceLifecycleCoordinator(vault)
    private val authRepo = AuthRepository(application)
    private val firestoreRepo = FirestoreSyncRepository()
    private val apiClient = JarvisApiClient(
        authRepository = authRepo,
        vault = vault,
        serverBaseUrlProvider = { vault.getServerBaseUrl() },
        lifecycleCoordinator = lifecycleCoordinator
    )
    private val notificationManager = JarvisNotificationManager(application).apply { ensureChannels() }

    private val voiceController = AndroidVoiceController(application) { transcript ->
        sendChatTurn(transcript, isVoiceTurn = true)
    }

    private val _uiState = MutableStateFlow(
        JarvisUiState(
            firebaseConfigured = authRepo.isFirebaseConfigured,
            serverBaseUrl = vault.getServerBaseUrl(),
            vaultDiagnostics = vault.getDiagnostics(null)
        )
    )
    val uiState: StateFlow<JarvisUiState> = _uiState.asStateFlow()
    val voiceState: StateFlow<VoiceUiState> = voiceController.state

    private var activeStreamHandle: ChatStreamHandle? = null
    private var syncJobs: List<Job> = emptyList()
    private var pollJob: Job? = null

    init {
        viewModelScope.launch {
            authRepo.currentUser.collect { user ->
                onAuthChanged(user)
            }
        }
    }

    private fun onAuthChanged(user: AuthUserProfile?) {
        syncJobs.forEach { it.cancel() }
        syncJobs = emptyList()
        pollJob?.cancel()
        pollJob = null
        cancelActiveChatStream()

        if (user == null) {
            _uiState.value = _uiState.value.copy(
                user = null,
                thisDeviceId = null,
                deviceRevoked = false,
                devices = emptyList(),
                cloudTasks = emptyList(),
                supervisorTasks = emptyList(),
                notifications = emptyList(),
                messages = emptyList(),
                firestoreError = null,
                overviewError = null,
                deviceActionMessage = null,
                vaultDiagnostics = vault.getDiagnostics(null)
            )
            return
        }

        val revoked = lifecycleCoordinator.isDeviceRevoked(user.uid)
        val deviceId = if (revoked) {
            null
        } else {
            vault.currentDeviceId(user.uid) ?: vault.getOrCreateDeviceId(user.uid)
        }
        _uiState.value = _uiState.value.copy(
            user = user,
            thisDeviceId = deviceId,
            deviceRevoked = revoked,
            vaultDiagnostics = vault.getDiagnostics(user.uid),
            authError = null,
            firestoreError = null,
            deviceActionMessage = if (revoked) {
                "This Android device was revoked. Tap Register New Android Device to reconnect."
            } else {
                null
            }
        )

        val msgJob = viewModelScope.launch {
            firestoreRepo.observeConversation(user.uid).collect { syncResult ->
                if (syncResult.error != null) {
                    _uiState.value = _uiState.value.copy(firestoreError = syncResult.error)
                    return@collect
                }
                val remoteMsgs = syncResult.data ?: return@collect
                val streamingId = _uiState.value.streamingReplyId
                val current = _uiState.value.messages
                val streamingMsg = current.firstOrNull { it.id == streamingId }
                val merged = if (streamingMsg != null && remoteMsgs.none { it.id == streamingMsg.id }) {
                    remoteMsgs + streamingMsg
                } else {
                    remoteMsgs
                }
                _uiState.value = _uiState.value.copy(
                    messages = merged,
                    firestoreError = null
                )
            }
        }

        val settingsJob = viewModelScope.launch {
            firestoreRepo.observeUserSettings(user.uid).collect { syncResult ->
                if (syncResult.error != null) {
                    _uiState.value = _uiState.value.copy(firestoreError = syncResult.error)
                    return@collect
                }
                val remoteSettings = syncResult.data ?: return@collect
                _uiState.value = _uiState.value.copy(
                    settings = remoteSettings,
                    firestoreError = null
                )
            }
        }

        syncJobs = listOf(msgJob, settingsJob)

        viewModelScope.launch {
            if (!revoked) {
                registerOrRefreshThisDevice(silent = true)
            }
            refreshOverview()
        }

        pollJob = viewModelScope.launch {
            while (isActive) {
                delay(10_000)
                refreshOverview(silent = true)
                if (lifecycleCoordinator.shouldRunHeartbeat(user.uid)) {
                    apiClient.sendPresenceHeartbeat(user.uid, online = true)
                        .onFailure { err ->
                            if (err is ApiCallException && err.errorCode == "DEVICE_REVOKED") {
                                applyLocalRevocationState(
                                    uid = user.uid,
                                    message = "This Android device was revoked. Background heartbeats stopped and local Keystore secret cleared."
                                )
                            }
                        }
                }
            }
        }
    }

    private fun applyLocalRevocationState(uid: String, message: String) {
        _uiState.value = _uiState.value.copy(
            deviceRevoked = true,
            thisDeviceId = null,
            vaultDiagnostics = vault.getDiagnostics(uid),
            deviceActionMessage = message
        )
    }

    fun selectTab(tab: JarvisNavTab) {
        _uiState.value = _uiState.value.copy(activeTab = tab)
    }

    fun signInWithGoogle(activity: Activity) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null)
            val result = authRepo.signInWithGoogle(activity)
            _uiState.value = _uiState.value.copy(
                authBusy = false,
                authError = result.exceptionOrNull()?.message
            )
        }
    }

    fun signOut() {
        viewModelScope.launch {
            cancelActiveChatStream()
            voiceController.stopListening()
            voiceController.stopSpeaking()
            val uid = _uiState.value.user?.uid
            if (uid != null && lifecycleCoordinator.shouldRunHeartbeat(uid)) {
                runCatching { apiClient.sendPresenceHeartbeat(uid, online = false) }
            }
            authRepo.signOut()
        }
    }

    fun refreshOverview(silent: Boolean = false) {
        val uid = _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            if (!silent) _uiState.value = _uiState.value.copy(refreshingOverview = true, overviewError = null)
            val res = apiClient.fetchOverview()
            res.onSuccess { payload ->
                notificationManager.dispatchNewAlerts(payload.notifications)
                val nowRevoked = lifecycleCoordinator.reconcileOverview(uid, payload.devices)
                _uiState.value = _uiState.value.copy(
                    refreshingOverview = false,
                    overviewError = null,
                    deviceRevoked = nowRevoked,
                    thisDeviceId = if (nowRevoked) null else (vault.currentDeviceId(uid) ?: _uiState.value.thisDeviceId),
                    vaultDiagnostics = vault.getDiagnostics(uid),
                    devices = payload.devices,
                    cloudTasks = payload.cloudTasks,
                    supervisorTasks = payload.supervisorTasks,
                    notifications = payload.notifications,
                    intelligence = payload.intelligence,
                    deviceActionMessage = if (nowRevoked) {
                        "This Android device was revoked from your account. Register a new device identity to reconnect."
                    } else {
                        _uiState.value.deviceActionMessage
                    }
                )
            }.onFailure { err ->
                if (err is ApiCallException && err.errorCode == "DEVICE_REVOKED") {
                    applyLocalRevocationState(
                        uid = uid,
                        message = err.message
                    )
                }
                _uiState.value = _uiState.value.copy(
                    refreshingOverview = false,
                    overviewError = err.message ?: "Failed to sync with Jarvis server."
                )
            }
        }
    }

    fun registerOrRefreshThisDevice(customName: String? = null, silent: Boolean = false) {
        val uid = _uiState.value.user?.uid ?: return
        if (silent && lifecycleCoordinator.isDeviceRevoked(uid)) {
            return
        }
        viewModelScope.launch {
            val res = apiClient.registerThisAndroidDevice(
                ownerUid = uid,
                displayNameOverride = customName,
                deliberateUserReRegistration = !silent
            )
            res.onSuccess { dev ->
                _uiState.value = _uiState.value.copy(
                    thisDeviceId = dev.deviceId,
                    deviceRevoked = false,
                    vaultDiagnostics = vault.getDiagnostics(uid),
                    deviceActionMessage = if (silent) null else "Registered ${dev.displayName} securely in Android Keystore."
                )
                refreshOverview(silent = true)
            }.onFailure { err ->
                if (err is ApiCallException && err.errorCode == "DEVICE_REVOKED") {
                    applyLocalRevocationState(uid, err.message)
                } else {
                    _uiState.value = _uiState.value.copy(
                        vaultDiagnostics = vault.getDiagnostics(uid),
                        deviceActionMessage = err.message ?: "Device registration failed."
                    )
                }
            }
        }
    }

    fun rotateCredential(deviceId: String) {
        val uid = _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            val res = apiClient.rotateDeviceCredential(uid, deviceId)
            res.onSuccess {
                _uiState.value = _uiState.value.copy(
                    vaultDiagnostics = vault.getDiagnostics(uid),
                    deviceActionMessage = "Rotated credential for $deviceId."
                )
                refreshOverview(silent = true)
            }.onFailure { err ->
                if (err is ApiCallException && err.errorCode == "DEVICE_REVOKED") {
                    applyLocalRevocationState(uid, err.message)
                } else {
                    _uiState.value = _uiState.value.copy(deviceActionMessage = err.message)
                }
            }
        }
    }

    fun revokeDevice(deviceId: String) {
        val uid = _uiState.value.user?.uid ?: return
        val wasSelf = deviceId == _uiState.value.thisDeviceId || deviceId == vault.currentDeviceId(uid)
        viewModelScope.launch {
            val res = apiClient.revokeDevice(uid, deviceId)
            res.onSuccess {
                _uiState.value = _uiState.value.copy(
                    deviceRevoked = wasSelf || lifecycleCoordinator.isDeviceRevoked(uid),
                    thisDeviceId = if (wasSelf) null else _uiState.value.thisDeviceId,
                    vaultDiagnostics = vault.getDiagnostics(uid),
                    deviceActionMessage = if (wasSelf) {
                        "Revoked this device and cleared its Keystore credential. Heartbeats stopped."
                    } else {
                        "Revoked device $deviceId."
                    }
                )
                refreshOverview(silent = true)
            }.onFailure { err ->
                _uiState.value = _uiState.value.copy(deviceActionMessage = err.message)
            }
        }
    }

    fun submitCloudTask(targetDeviceId: String, taskType: CloudTaskType, payloadJson: String) {
        val uid = _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(taskSubmitBusy = true, taskActionMessage = null)
            val res = apiClient.submitCloudTaskToWindows(uid, targetDeviceId, taskType, payloadJson)
            res.onSuccess { created ->
                val approvalNote = if (created.requiresLocalApproval) {
                    " Requires local confirmation on Windows before execution."
                } else ""
                _uiState.value = _uiState.value.copy(
                    taskSubmitBusy = false,
                    taskActionMessage = "Queued ${created.taskType} (${created.taskId}).$approvalNote"
                )
                refreshOverview(silent = true)
            }.onFailure { err ->
                _uiState.value = _uiState.value.copy(
                    taskSubmitBusy = false,
                    taskActionMessage = err.message ?: "Failed to queue task."
                )
            }
        }
    }

    fun cancelCloudTask(taskId: String) {
        val uid = _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            apiClient.cancelCloudTask(uid, taskId)
                .onSuccess {
                    _uiState.value = _uiState.value.copy(taskActionMessage = "Cancelled task $taskId.")
                    refreshOverview(silent = true)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(taskActionMessage = err.message)
                }
        }
    }

    fun cancelSupervisorTask(taskId: String) {
        viewModelScope.launch {
            apiClient.cancelSupervisorTask(taskId)
                .onSuccess {
                    _uiState.value = _uiState.value.copy(taskActionMessage = "Cancelled supervisor task.")
                    refreshOverview(silent = true)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(taskActionMessage = err.message)
                }
        }
    }

    fun sendChatTurn(rawMessage: String, isVoiceTurn: Boolean = false) {
        val clean = rawMessage.trim()
        val uid = _uiState.value.user?.uid ?: return
        if (clean.isEmpty() || _uiState.value.chatBusy) return

        cancelActiveChatStream()
        val label = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date())
        val userMsg = ChatMessageItem(
            id = "u_${UUID.randomUUID()}",
            role = "user",
            text = clean,
            source = if (isVoiceTurn) "voice" else "android",
            timestampLabel = label
        )
        val assistantMsgId = "a_${UUID.randomUUID()}"
        val placeholderAssistant = ChatMessageItem(
            id = assistantMsgId,
            role = "assistant",
            text = "",
            source = if (isVoiceTurn) "voice" else "android",
            timestampLabel = label,
            isStreaming = true
        )

        val historyBefore = _uiState.value.messages
        val handle = ChatStreamHandle()
        activeStreamHandle = handle

        _uiState.value = _uiState.value.copy(
            messages = historyBefore + userMsg + placeholderAssistant,
            streamingReplyId = assistantMsgId,
            chatBusy = true,
            chatError = null
        )

        viewModelScope.launch {
            firestoreRepo.appendMessage(uid, "user", clean, isVoiceSource = isVoiceTurn)
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        firestoreError = err.message ?: "Failed to sync chat message to Firestore."
                    )
                }

            if (handle.isCancelled() || activeStreamHandle !== handle) {
                return@launch
            }

            val source = if (isVoiceTurn) "voice" else "android"
            val buffer = StringBuilder()

            apiClient.streamUnifiedChat(
                message = clean,
                history = historyBefore,
                settings = _uiState.value.settings,
                source = source,
                handle = handle,
                listener = object : ChatStreamListener {
                    override fun onDelta(text: String) {
                        if (handle.isCancelled()) return
                        buffer.append(text)
                        val partial = buffer.toString()
                        mainHandler.post {
                            if (handle.isCancelled() || activeStreamHandle !== handle) return@post
                            updateStreamingMessage(assistantMsgId, partial, isStreaming = true)
                        }
                    }

                    override fun onDone(provider: String?, model: String?, planKind: String?) {
                        if (handle.isCancelled()) return
                        val finalText = buffer.toString().ifBlank { "Done." }
                        mainHandler.post {
                            if (handle.isCancelled() || activeStreamHandle !== handle) return@post
                            activeStreamHandle = null
                            updateStreamingMessage(
                                id = assistantMsgId,
                                text = finalText,
                                isStreaming = false,
                                provider = provider,
                                model = model
                            )
                            _uiState.value = _uiState.value.copy(
                                streamingReplyId = null,
                                chatBusy = false
                            )
                        }
                        viewModelScope.launch {
                            firestoreRepo.appendMessage(uid, "assistant", finalText, isVoiceSource = isVoiceTurn)
                                .onFailure { err ->
                                    _uiState.value = _uiState.value.copy(
                                        firestoreError = err.message ?: "Failed to sync assistant reply to Firestore."
                                    )
                                }
                            if (isVoiceTurn || _uiState.value.settings.spokenReplies) {
                                speakAssistantReply(finalText)
                            }
                            refreshOverview(silent = true)
                        }
                    }

                    override fun onError(error: ApiCallException) {
                        if (!StreamLifecycleRules.shouldDispatchError(handle)) return
                        mainHandler.post {
                            if (handle.isCancelled() || activeStreamHandle !== handle) return@post
                            activeStreamHandle = null
                            if (buffer.isNotEmpty()) {
                                updateStreamingMessage(assistantMsgId, buffer.toString(), isStreaming = false)
                            } else {
                                removeMessageById(assistantMsgId)
                            }
                            _uiState.value = _uiState.value.copy(
                                streamingReplyId = null,
                                chatBusy = false,
                                chatError = error.message
                            )
                        }
                    }
                }
            )
        }
    }

    fun cancelActiveChatStream() {
        val handle = activeStreamHandle
        activeStreamHandle = null
        handle?.cancel()

        val streamingId = _uiState.value.streamingReplyId
        val nextMessages = StreamLifecycleRules.resolveCancelledMessages(
            messages = _uiState.value.messages,
            streamingReplyId = streamingId
        )
        _uiState.value = _uiState.value.copy(
            messages = nextMessages,
            streamingReplyId = null,
            chatBusy = false,
            chatError = null
        )
    }

    private fun updateStreamingMessage(
        id: String,
        text: String,
        isStreaming: Boolean,
        provider: String? = null,
        model: String? = null
    ) {
        val updated = _uiState.value.messages.map { item ->
            if (item.id == id) {
                item.copy(
                    text = text,
                    isStreaming = isStreaming,
                    provider = provider ?: item.provider,
                    model = model ?: item.model
                )
            } else item
        }
        _uiState.value = _uiState.value.copy(messages = updated)
    }

    private fun removeMessageById(id: String) {
        _uiState.value = _uiState.value.copy(
            messages = _uiState.value.messages.filterNot { it.id == id }
        )
    }

    fun speakAssistantReply(text: String) {
        val settings = _uiState.value.settings
        if (settings.language.startsWith("en")) {
            voiceController.speakLocal(text, settings.language)
            return
        }
        viewModelScope.launch {
            apiClient.synthesizeSpeech(text, settings)
                .onSuccess { (b64, mime) -> voiceController.playBase64Audio(b64, mime) }
                .onFailure { voiceController.speakLocal(text, settings.language) }
        }
    }

    fun startVoiceCapture() {
        voiceController.startListening(_uiState.value.settings.language)
    }

    fun stopVoiceCapture() {
        voiceController.stopListening()
    }

    fun stopVoicePlayback() {
        voiceController.stopSpeaking()
    }

    fun refreshVoicePermissions() {
        voiceController.refreshPermissionState()
    }

    fun markAllNotificationsRead() {
        val ids = _uiState.value.notifications.map { it.id }.toSet()
        _uiState.value = _uiState.value.copy(readNotificationIds = ids)
    }

    fun updateSettings(next: JarvisUserSettings) {
        val uid = _uiState.value.user?.uid ?: return
        val sanitized = SettingsSyncMapper.sanitizeSettings(next)
        _uiState.value = _uiState.value.copy(settings = sanitized)
        viewModelScope.launch {
            firestoreRepo.saveUserSettings(uid, sanitized)
                .onSuccess {
                    _uiState.value = _uiState.value.copy(firestoreError = null)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        firestoreError = err.message ?: "Failed to save settings to Firestore."
                    )
                }
        }
    }

    fun updateServerBaseUrl(rawUrl: String): String? {
        val check = JarvisConfig.validateServerBaseUrl(rawUrl)
        if (!check.valid) return check.error
        if (!vault.saveServerBaseUrl(check.normalizedUrl)) {
            return "Unable to store server URL in Keystore vault."
        }
        _uiState.value = _uiState.value.copy(serverBaseUrl = check.normalizedUrl)
        refreshOverview()
        return null
    }

    fun hasNotificationPermission(): Boolean = notificationManager.hasNotificationPermission()

    override fun onCleared() {
        cancelActiveChatStream()
        voiceController.release()
        authRepo.release()
        super.onCleared()
    }
}
