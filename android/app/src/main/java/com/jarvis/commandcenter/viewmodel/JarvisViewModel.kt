package com.jarvis.commandcenter.viewmodel

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import com.jarvis.commandcenter.config.JarvisConfig
import com.jarvis.commandcenter.data.AccountCleanupStep
import com.jarvis.commandcenter.data.AccountLifecyclePayload
import com.jarvis.commandcenter.data.AccountLifecycleRules
import com.jarvis.commandcenter.data.ApiCallException
import com.jarvis.commandcenter.data.AuthRepository
import com.jarvis.commandcenter.data.AuthUserProfile
import com.jarvis.commandcenter.data.ChatMessageItem
import com.jarvis.commandcenter.data.ChatStreamDoneMetadata
import com.jarvis.commandcenter.data.ChatStreamHandle
import com.jarvis.commandcenter.data.ChatStreamListener
import com.jarvis.commandcenter.data.CloudTaskRecord
import com.jarvis.commandcenter.data.CloudTaskType
import com.jarvis.commandcenter.data.FirestoreSyncRepository
import com.jarvis.commandcenter.data.IntelligenceStatusSnapshot
import com.jarvis.commandcenter.data.JarvisApiClient
import com.jarvis.commandcenter.data.JarvisJsonParser
import com.jarvis.commandcenter.data.JarvisNavTab
import com.jarvis.commandcenter.data.JarvisNotificationItem
import com.jarvis.commandcenter.data.JarvisUserSettings
import com.jarvis.commandcenter.data.RegisteredDeviceRecord
import com.jarvis.commandcenter.data.SettingsSyncMapper
import com.jarvis.commandcenter.data.StreamLifecycleRules
import com.jarvis.commandcenter.data.SupervisorTaskRecord
import com.google.firebase.messaging.FirebaseMessaging
import com.jarvis.commandcenter.data.ProvidersStatusPayload
import com.jarvis.commandcenter.notifications.BackgroundSyncPolicy
import com.jarvis.commandcenter.notifications.BackgroundSyncScheduler
import com.jarvis.commandcenter.notifications.FcmRegistrationCoordinator
import com.jarvis.commandcenter.notifications.FcmSyncDecision
import com.jarvis.commandcenter.notifications.JarvisNotificationManager
import com.jarvis.commandcenter.notifications.NotificationDeepLink
import com.jarvis.commandcenter.notifications.NotificationInteractionRouter
import com.jarvis.commandcenter.notifications.SyncScheduleAction
import com.jarvis.commandcenter.security.DeviceCredentialVault
import com.jarvis.commandcenter.security.DeviceLifecycleCoordinator
import com.jarvis.commandcenter.security.VaultDiagnostics
import com.jarvis.commandcenter.hands.AndroidHandsAction
import com.jarvis.commandcenter.hands.AndroidHandsActionType
import com.jarvis.commandcenter.hands.AndroidHandsController
import com.jarvis.commandcenter.hands.AndroidHandsExecutionResult
import com.jarvis.commandcenter.hands.AndroidHandsSkillMatcher
import com.jarvis.commandcenter.hands.AndroidHandsUiState
import com.jarvis.commandcenter.hands.AndroidLocalPlanResult
import com.jarvis.commandcenter.hands.JarvisAccessibilityService
import com.jarvis.commandcenter.perception.AndroidObservationSource
import com.jarvis.commandcenter.perception.AndroidPerceptionController
import com.jarvis.commandcenter.perception.AndroidPerceptionSafetyGuard
import com.jarvis.commandcenter.perception.JarvisScreenCaptureService
import com.jarvis.commandcenter.voice.AndroidVoiceController
import com.jarvis.commandcenter.voice.VoiceUiState
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.tasks.await
import kotlinx.coroutines.withTimeoutOrNull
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
    val authStatusMessage: String? = null,
    val pendingVerificationEmail: String? = null,
    val accountLifecycle: AccountLifecyclePayload? = null,
    val accountActionBusy: Boolean = false,
    val accountActionMessage: String? = null,
    val accountDeleteBusy: Boolean = false,
    val accountDeleteError: String? = null,
    val accountDeleteSteps: List<AccountCleanupStep> = emptyList(),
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
    val supervisorHistory: List<SupervisorTaskRecord> = emptyList(),
    val notifications: List<JarvisNotificationItem> = emptyList(),
    val readNotificationIds: Set<String> = emptySet(),
    val focusedTaskId: String? = null,
    val focusedDeviceId: String? = null,
    val intelligence: IntelligenceStatusSnapshot = IntelligenceStatusSnapshot(),
    val messages: List<ChatMessageItem> = emptyList(),
    val conversationSummary: String = "",
    val lastDoneMetadata: ChatStreamDoneMetadata? = null,
    val streamingReplyId: String? = null,
    val chatBusy: Boolean = false,
    val chatError: String? = null,
    val settings: JarvisUserSettings = JarvisUserSettings(),
    val providersStatus: ProvidersStatusPayload = ProvidersStatusPayload(),
    val providerBusy: Boolean = false,
    val providerActionMessage: String? = null,
    val fcmPushRegistered: Boolean = false,
    val fcmDispatchConfigured: Boolean = false,
    val taskSubmitBusy: Boolean = false,
    val taskActionMessage: String? = null,
    val deviceActionMessage: String? = null,
    val androidHandsState: AndroidHandsUiState = AndroidHandsUiState()
)

class JarvisViewModel(application: Application) : AndroidViewModel(application) {

    private val appContext = application.applicationContext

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
    private var ttsJob: Job? = null
    private var lastActiveOwnerUid: String? = null
    private var pendingDeepLink: NotificationDeepLink? = null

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
        ttsJob?.cancel()
        ttsJob = null
        cancelActiveChatStream()

        val previousUid = lastActiveOwnerUid
        val syncAction = BackgroundSyncPolicy.resolveScheduleAction(previousUid, user?.uid)

        if (user == null) {
            pendingDeepLink = null
            notificationManager.clearActiveTrayNotifications(previousUid)
            BackgroundSyncScheduler.cancelPeriodicSync(appContext)
            FcmRegistrationCoordinator.clearOnSignOutOrSwitch(vault, purgeRawToken = false)
            lastActiveOwnerUid = null
            _uiState.value = buildResetUserScopedState(
                base = _uiState.value,
                user = null,
                pendingVerificationEmail = null,
                thisDeviceId = null,
                deviceRevoked = false,
                readNotificationIds = emptySet(),
                deviceActionMessage = null,
                vaultDiagnostics = vault.getDiagnostics(null)
            )
            return
        }

        val switchingAccounts = previousUid != null && previousUid != user.uid

        if (!AccountLifecycleRules.isWorkspaceAccessAllowed(user)) {
            if (switchingAccounts) {
                pendingDeepLink = null
                notificationManager.clearActiveTrayNotifications(previousUid)
                FcmRegistrationCoordinator.clearOnSignOutOrSwitch(vault, purgeRawToken = false)
            }
            BackgroundSyncScheduler.cancelPeriodicSync(appContext)
            lastActiveOwnerUid = null
            _uiState.value = buildResetUserScopedState(
                base = _uiState.value,
                user = user,
                pendingVerificationEmail = user.email.ifBlank { "your email address" },
                thisDeviceId = null,
                deviceRevoked = false,
                readNotificationIds = emptySet(),
                deviceActionMessage = null,
                vaultDiagnostics = vault.getDiagnostics(null)
            )
            return
        }

        if (switchingAccounts) {
            pendingDeepLink = null
        }

        when (syncAction) {
            SyncScheduleAction.RESCHEDULE_ACCOUNT_CHANGED -> {
                notificationManager.clearActiveTrayNotifications(previousUid)
                FcmRegistrationCoordinator.clearOnSignOutOrSwitch(vault, purgeRawToken = false)
                BackgroundSyncScheduler.schedulePeriodicSync(appContext, user.uid, replaceExisting = true)
            }
            SyncScheduleAction.SCHEDULE -> {
                BackgroundSyncScheduler.schedulePeriodicSync(appContext, user.uid, replaceExisting = false)
            }
            SyncScheduleAction.CANCEL -> Unit
        }
        lastActiveOwnerUid = user.uid

        val persistedReadIds = notificationManager.getReadIds(user.uid)
        val revoked = lifecycleCoordinator.isDeviceRevoked(user.uid)
        val deviceId = if (revoked) {
            null
        } else {
            vault.currentDeviceId(user.uid) ?: vault.getOrCreateDeviceId(user.uid)
        }
        val revokedMessage = if (revoked) {
            "This Android device was revoked. Tap Register New Android Device to reconnect."
        } else {
            null
        }
        _uiState.value = if (switchingAccounts) {
            buildResetUserScopedState(
                base = _uiState.value,
                user = user,
                pendingVerificationEmail = null,
                thisDeviceId = deviceId,
                deviceRevoked = revoked,
                readNotificationIds = persistedReadIds,
                deviceActionMessage = revokedMessage,
                vaultDiagnostics = vault.getDiagnostics(user.uid)
            )
        } else {
            _uiState.value.copy(
                user = user,
                pendingVerificationEmail = null,
                thisDeviceId = deviceId,
                deviceRevoked = revoked,
                readNotificationIds = persistedReadIds,
                focusedTaskId = null,
                focusedDeviceId = null,
                vaultDiagnostics = vault.getDiagnostics(user.uid),
                authError = null,
                authStatusMessage = null,
                firestoreError = null,
                deviceActionMessage = revokedMessage
            )
        }

        pendingDeepLink?.let { link ->
            pendingDeepLink = null
            applyNotificationDeepLink(user.uid, link)
        }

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
            refreshAccountLifecycle()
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

    private fun buildResetUserScopedState(
        base: JarvisUiState,
        user: AuthUserProfile?,
        pendingVerificationEmail: String?,
        thisDeviceId: String?,
        deviceRevoked: Boolean,
        readNotificationIds: Set<String>,
        deviceActionMessage: String?,
        vaultDiagnostics: VaultDiagnostics?
    ): JarvisUiState {
        return base.copy(
            user = user,
            authBusy = false,
            authError = null,
            authStatusMessage = null,
            pendingVerificationEmail = pendingVerificationEmail,
            accountLifecycle = null,
            accountActionBusy = false,
            accountActionMessage = null,
            accountDeleteBusy = false,
            accountDeleteError = null,
            accountDeleteSteps = emptyList(),
            refreshingOverview = false,
            overviewError = null,
            firestoreError = null,
            thisDeviceId = thisDeviceId,
            deviceRevoked = deviceRevoked,
            devices = emptyList(),
            cloudTasks = emptyList(),
            supervisorTasks = emptyList(),
            supervisorHistory = emptyList(),
            notifications = emptyList(),
            readNotificationIds = readNotificationIds,
            focusedTaskId = null,
            focusedDeviceId = null,
            intelligence = IntelligenceStatusSnapshot(),
            messages = emptyList(),
            conversationSummary = "",
            lastDoneMetadata = null,
            streamingReplyId = null,
            chatBusy = false,
            chatError = null,
            settings = JarvisUserSettings(),
            providersStatus = ProvidersStatusPayload(),
            providerBusy = false,
            providerActionMessage = null,
            fcmPushRegistered = false,
            fcmDispatchConfigured = false,
            taskSubmitBusy = false,
            taskActionMessage = null,
            deviceActionMessage = deviceActionMessage,
            vaultDiagnostics = vaultDiagnostics,
            androidHandsState = resetAndroidHandsAndPerception()
        )
    }

    private var androidPerceptionController: AndroidPerceptionController? = null

    private val androidHandsController = AndroidHandsController(
        executor = { action -> executeSingleAndroidHandsAction(action) },
        onProgress = { handsState ->
            _uiState.value = _uiState.value.copy(
                androidHandsState = handsState.copy(
                    serviceEnabled = JarvisAccessibilityService.isConnected(),
                    screenCaptureAuthorized = JarvisScreenCaptureService.isCaptureRunning
                )
            )
        }
    )

    private fun resetAndroidHandsAndPerception(): AndroidHandsUiState {
        androidPerceptionController?.stopSessionAndCleanup()
        androidPerceptionController = null
        JarvisAccessibilityService.instance?.clearCachedObservations()
        runCatching {
            val stopIntent = Intent(appContext, JarvisScreenCaptureService::class.java).apply {
                action = JarvisScreenCaptureService.ACTION_STOP
            }
            appContext.stopService(stopIntent)
        }
        return androidHandsController.resetForAccountSwitch().copy(
            serviceEnabled = JarvisAccessibilityService.isConnected(),
            screenCaptureAuthorized = false
        )
    }

    fun isAccessibilityServiceEnabled(): Boolean = JarvisAccessibilityService.isConnected()

    fun openAccessibilitySettings() {
        val intent = Intent(android.provider.Settings.ACTION_ACCESSIBILITY_SETTINGS).apply {
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { appContext.startActivity(intent) }
    }

    fun stopScreenPerceptionCapture() {
        androidPerceptionController?.stopSessionAndCleanup()
        runCatching {
            val stopIntent = Intent(appContext, JarvisScreenCaptureService::class.java).apply {
                action = JarvisScreenCaptureService.ACTION_STOP
            }
            appContext.stopService(stopIntent)
        }
        _uiState.value = _uiState.value.copy(
            androidHandsState = _uiState.value.androidHandsState.copy(
                screenCaptureAuthorized = false,
                statusMessage = "Screen perception capture stopped."
            )
        )
    }

    fun confirmPendingAndroidHandsAction() {
        androidHandsController.confirmPendingAction()
    }

    fun cancelActiveAndroidHandsTask() {
        androidHandsController.cancel("Stopped immediately by user.")
    }

    fun executeAndroidHandsGoal(goal: String): Boolean {
        val uid = _uiState.value.user?.uid ?: return false
        val service = JarvisAccessibilityService.instance
        service?.setActiveOwner(uid)
        val perception = androidPerceptionController ?: AndroidPerceptionController(uid).also {
            androidPerceptionController = it
        }
        perception.setMediaProjectionAuthorized(JarvisScreenCaptureService.isCaptureRunning)

        return when (val plan = AndroidHandsSkillMatcher.match(goal)) {
            is AndroidLocalPlanResult.ScreenPerceptionQuery -> {
                if (service == null) {
                    _uiState.value = _uiState.value.copy(
                        androidHandsState = _uiState.value.androidHandsState.copy(
                            serviceEnabled = false,
                            statusMessage = "Enable J.A.R.V.I.S. Android Hands in Accessibility Settings to inspect your screen."
                        )
                    )
                    return false
                }
                val snap = service.toUnifiedPerceptionSnapshot(perception, forceRefresh = false)
                val decision = AndroidPerceptionSafetyGuard.evaluateObservationDecision(
                    goal = plan.originalQuery,
                    accessibilityAvailable = snap.nodes.isNotEmpty(),
                    isCanvasOrUnlabeled = snap.nodes.isEmpty() && !snap.isSecureScreen,
                    secureScreen = snap.isSecureScreen
                )
                val answer = when {
                    snap.isSecureScreen -> "This screen is protected (FLAG_SECURE), so Jarvis cannot inspect its contents."
                    plan.queryType == "find" && !plan.targetLabel.isNullOrBlank() -> {
                        val hit = snap.nodes.firstOrNull {
                            it.text?.contains(plan.targetLabel, ignoreCase = true) == true ||
                                it.contentDescription?.contains(plan.targetLabel, ignoreCase = true) == true
                        }
                        if (hit != null) "Found \"${hit.text ?: hit.contentDescription}\" at ${hit.bounds} (${if (hit.isClickable) "clickable" else "non-clickable"})."
                        else "Could not find \"${plan.targetLabel}\" in the current accessibility tree (${decision.reason})."
                    }
                    else -> "${snap.summary}\nSource: ${decision.source.name}. Note: observing never authorizes an action."
                }
                _uiState.value = _uiState.value.copy(
                    androidHandsState = _uiState.value.androidHandsState.copy(
                        serviceEnabled = true,
                        lastSnapshotSummary = answer,
                        statusMessage = answer,
                        screenCaptureAuthorized = JarvisScreenCaptureService.isCaptureRunning
                    )
                )
                true
            }
            is AndroidLocalPlanResult.MatchedActions -> {
                if (service == null) {
                    _uiState.value = _uiState.value.copy(
                        androidHandsState = _uiState.value.androidHandsState.copy(
                            serviceEnabled = false,
                            statusMessage = "Enable J.A.R.V.I.S. Android Hands in Accessibility Settings first."
                        )
                    )
                    return false
                }
                androidHandsController.executeBatch(goal, plan.actions, aiCallsUsed = 0)
                true
            }
            is AndroidLocalPlanResult.Unmatched -> false
        }
    }

    private fun executeSingleAndroidHandsAction(action: AndroidHandsAction): AndroidHandsExecutionResult {
        val service = JarvisAccessibilityService.instance
            ?: return AndroidHandsExecutionResult(false, "Android Accessibility Service is not enabled.")
        return when (action.type) {
            AndroidHandsActionType.PRESS_KEY -> {
                val ok = service.performGlobalNavigation(action.keyName.orEmpty())
                AndroidHandsExecutionResult(ok, if (ok) "Pressed ${action.keyName}." else "Navigation failed.")
            }
            AndroidHandsActionType.SCROLL -> {
                val dir = action.scrollDirection ?: return AndroidHandsExecutionResult(false, "Missing scroll direction.")
                val ok = service.performScroll(dir)
                AndroidHandsExecutionResult(ok, if (ok) "Scrolled $dir." else "Scroll failed.")
            }
            AndroidHandsActionType.TAP_NODE ->
                service.performTapByLabel(action.targetLabel.orEmpty(), longPress = false)
            AndroidHandsActionType.LONG_PRESS ->
                service.performTapByLabel(action.targetLabel.orEmpty(), longPress = true)
            AndroidHandsActionType.TYPE_TEXT ->
                service.performSetTextByLabel(action.targetLabel.orEmpty(), action.text.orEmpty())
            else -> AndroidHandsExecutionResult(false, "Unsupported local Android action: ${action.type}")
        }
    }

    private fun applyLocalRevocationState(uid: String, message: String) {
        vault.clearAllFcmState()
        _uiState.value = _uiState.value.copy(
            deviceRevoked = true,
            thisDeviceId = null,
            fcmPushRegistered = false,
            vaultDiagnostics = vault.getDiagnostics(uid),
            deviceActionMessage = message
        )
    }

    private fun syncFcmRegistration(ownerUid: String, deviceId: String?) {
        if (ownerUid.isBlank() || deviceId.isNullOrBlank()) return
        if (lifecycleCoordinator.isDeviceRevoked(ownerUid) || !lifecycleCoordinator.shouldRunHeartbeat(ownerUid)) {
            return
        }
        viewModelScope.launch {
            val token = vault.readFcmToken() ?: fetchFirebaseMessagingTokenSafe()
            if (token.isNullOrBlank()) return@launch
            vault.saveFcmToken(token)
            val hasCred = !vault.readCredentialForTransport(ownerUid, deviceId).isNullOrBlank()
            val decision = FcmRegistrationCoordinator.evaluateSync(
                ownerUid = ownerUid,
                deviceId = deviceId,
                fcmToken = token,
                isRevoked = lifecycleCoordinator.isDeviceRevoked(ownerUid),
                hasDeviceCredential = hasCred,
                vault = vault
            )
            if (decision == FcmSyncDecision.AlreadySynced) {
                _uiState.value = _uiState.value.copy(fcmPushRegistered = true)
                return@launch
            }
            if (decision == FcmSyncDecision.SyncRequired) {
                apiClient.registerFcmPushToken(ownerUid, deviceId, token)
                    .onSuccess { reg ->
                        _uiState.value = _uiState.value.copy(
                            fcmPushRegistered = reg.pushRegistered,
                            fcmDispatchConfigured = reg.dispatchConfigured
                        )
                    }
                    .onFailure { err ->
                        if (err is ApiCallException && err.errorCode == "DEVICE_REVOKED") {
                            applyLocalRevocationState(ownerUid, err.message)
                        }
                    }
            }
        }
    }

    private suspend fun fetchFirebaseMessagingTokenSafe(): String? {
        if (!authRepo.isFirebaseConfigured) return null
        return runCatching {
            withTimeoutOrNull(4_000) {
                FirebaseMessaging.getInstance().token.await()
            }
        }.getOrNull()?.takeIf { it.isNotBlank() }
    }

    fun selectTab(tab: JarvisNavTab) {
        _uiState.value = _uiState.value.copy(activeTab = tab)
    }

    fun signInWithGoogle(activity: Activity) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null, authStatusMessage = null)
            val result = authRepo.signInWithGoogle(activity)
            _uiState.value = _uiState.value.copy(
                authBusy = false,
                authError = result.exceptionOrNull()?.message
            )
        }
    }

    fun signInWithEmail(email: String, password: String) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null, authStatusMessage = null)
            val result = authRepo.signInWithEmail(email, password)
            _uiState.value = _uiState.value.copy(
                authBusy = false,
                authError = result.exceptionOrNull()?.message
            )
        }
    }

    fun signUpWithEmail(email: String, password: String, displayName: String) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null, authStatusMessage = null)
            val result = authRepo.signUpWithEmail(email, password, displayName)
            result.onSuccess { (_, verificationSent) ->
                _uiState.value = _uiState.value.copy(
                    authBusy = false,
                    authError = null,
                    authStatusMessage = if (verificationSent) {
                        "Verification email sent. Check your inbox and tap \"I've verified — continue\"."
                    } else {
                        "Account created, but verification email could not be sent automatically. Tap Resend below."
                    }
                )
            }.onFailure { err ->
                _uiState.value = _uiState.value.copy(
                    authBusy = false,
                    authError = err.message ?: "Unable to create account."
                )
            }
        }
    }

    fun sendPasswordReset(email: String) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null, authStatusMessage = null)
            val result = authRepo.sendPasswordReset(email)
            result.onSuccess { msg ->
                _uiState.value = _uiState.value.copy(authBusy = false, authStatusMessage = msg)
            }.onFailure { err ->
                _uiState.value = _uiState.value.copy(authBusy = false, authError = err.message)
            }
        }
    }

    fun resendVerificationEmail() {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null, authStatusMessage = null)
            authRepo.sendVerificationEmail()
                .onSuccess {
                    _uiState.value = _uiState.value.copy(
                        authBusy = false,
                        authStatusMessage = "Verification email sent again. Check your inbox."
                    )
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(authBusy = false, authError = err.message)
                }
        }
    }

    fun checkEmailVerification() {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(authBusy = true, authError = null, authStatusMessage = null)
            authRepo.reloadCurrentUser()
                .onSuccess { refreshed ->
                    if (refreshed != null && !refreshed.emailVerified) {
                        _uiState.value = _uiState.value.copy(
                            authBusy = false,
                            authStatusMessage = "Your email is still unverified. Open the link in your email and try again."
                        )
                    } else {
                        _uiState.value = _uiState.value.copy(authBusy = false)
                        if (refreshed != null) {
                            onAuthChanged(refreshed)
                        }
                    }
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(authBusy = false, authError = err.message)
                }
        }
    }

    fun refreshAccountLifecycle() {
        viewModelScope.launch {
            apiClient.fetchAccountLifecycle()
                .onSuccess { payload ->
                    _uiState.value = _uiState.value.copy(accountLifecycle = payload)
                }
        }
    }

    fun linkGoogleAccount(activity: Activity) {
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(accountActionBusy = true, accountActionMessage = null)
            authRepo.linkGoogleAccount(activity)
                .onSuccess { profile ->
                    _uiState.value = _uiState.value.copy(
                        user = profile,
                        accountActionBusy = false,
                        accountActionMessage = "Google account linked to your Jarvis workspace."
                    )
                    refreshAccountLifecycle()
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        accountActionBusy = false,
                        accountActionMessage = err.message ?: "Unable to link Google account."
                    )
                }
        }
    }

    fun sendSettingsPasswordReset() {
        val email = _uiState.value.user?.email ?: return
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(accountActionBusy = true, accountActionMessage = null)
            authRepo.sendPasswordReset(email)
                .onSuccess { msg ->
                    _uiState.value = _uiState.value.copy(accountActionBusy = false, accountActionMessage = msg)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        accountActionBusy = false,
                        accountActionMessage = err.message ?: "Unable to send password reset email."
                    )
                }
        }
    }

    fun clearDeleteDialogState() {
        _uiState.value = _uiState.value.copy(
            accountDeleteError = null,
            accountDeleteSteps = emptyList()
        )
    }

    fun deleteAccount(
        activity: Activity,
        reauthMethod: String,
        password: String?,
        confirmPhrase: String
    ) {
        val uid = _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(
                accountDeleteBusy = true,
                accountDeleteError = null
            )

            val freshToken = if (reauthMethod == "password") {
                authRepo.reauthenticateWithPassword(password.orEmpty())
            } else {
                authRepo.reauthenticateWithGoogle(activity)
            }.getOrElse { err ->
                _uiState.value = _uiState.value.copy(
                    accountDeleteBusy = false,
                    accountDeleteError = err.message ?: "Reauthentication failed."
                )
                return@launch
            }

            val report = apiClient.deleteAccount(freshToken, confirmPhrase)
            if (!report.ok) {
                _uiState.value = _uiState.value.copy(
                    accountDeleteBusy = false,
                    accountDeleteSteps = report.steps,
                    accountDeleteError = report.error ?: "Server cleanup failed. Retry safely."
                )
                return@launch
            }

            val firestoreResult = firestoreRepo.deleteOwnerWorkspaceData(uid)
            if (firestoreResult.isFailure) {
                val msg = firestoreResult.exceptionOrNull()?.message ?: "Cloud document cleanup failed."
                _uiState.value = _uiState.value.copy(
                    accountDeleteBusy = false,
                    accountDeleteSteps = report.steps + AccountCleanupStep("firestore_workspace", "failed", "Retry required"),
                    accountDeleteError = "$msg Your account was preserved so you can retry."
                )
                return@launch
            }

            val cloudSteps = report.steps + AccountCleanupStep("firestore_workspace", "completed")
            if (!AccountLifecycleRules.shouldDeleteFirebaseAuthUser(serverCleanupOk = true, firestoreCleanupOk = true)) {
                _uiState.value = _uiState.value.copy(accountDeleteBusy = false, accountDeleteSteps = cloudSteps)
                return@launch
            }

            // Cleanup local device notifications, WorkManager, FCM token, and Keystore state before Auth deletion.
            pendingDeepLink = null
            cancelActiveChatStream()
            voiceController.stopListening()
            voiceController.stopSpeaking()
            BackgroundSyncScheduler.cancelPeriodicSync(appContext)
            notificationManager.clearActiveTrayNotifications(uid)
            if (authRepo.isFirebaseConfigured) {
                withTimeoutOrNull(2_000) {
                    runCatching { FirebaseMessaging.getInstance().deleteToken().await() }
                }
            }
            vault.clearAllFcmState()
            vault.clearDeviceCredential()
            FcmRegistrationCoordinator.clearOnSignOutOrSwitch(vault, purgeRawToken = true)

            val deleteUserRes = authRepo.deleteCurrentUser()
            if (deleteUserRes.isFailure) {
                _uiState.value = _uiState.value.copy(
                    accountDeleteBusy = false,
                    accountDeleteSteps = cloudSteps + AccountCleanupStep("firebase_auth", "failed", "Retry required"),
                    accountDeleteError = deleteUserRes.exceptionOrNull()?.message
                        ?: "Could not delete Firebase Auth account. Please retry."
                )
                return@launch
            }

            _uiState.value = _uiState.value.copy(
                accountDeleteBusy = false,
                accountDeleteError = null,
                accountDeleteSteps = emptyList(),
                authStatusMessage = "Your account and associated data have been permanently deleted."
            )
        }
    }

    fun signOut() {
        viewModelScope.launch {
            pendingDeepLink = null
            cancelActiveChatStream()
            voiceController.stopListening()
            voiceController.stopSpeaking()
            BackgroundSyncScheduler.cancelPeriodicSync(appContext)
            val uid = _uiState.value.user?.uid
            val deviceId = if (uid != null) vault.currentDeviceId(uid) ?: _uiState.value.thisDeviceId else null
            notificationManager.clearActiveTrayNotifications(uid)
            if (uid != null && !deviceId.isNullOrBlank()) {
                withTimeoutOrNull(2_500) {
                    runCatching { apiClient.unregisterFcmPushToken(uid, deviceId) }
                }
            }
            if (authRepo.isFirebaseConfigured) {
                withTimeoutOrNull(2_000) {
                    runCatching { FirebaseMessaging.getInstance().deleteToken().await() }
                }
            }
            FcmRegistrationCoordinator.clearOnSignOutOrSwitch(vault, purgeRawToken = true)
            if (uid != null && lifecycleCoordinator.shouldRunHeartbeat(uid)) {
                withTimeoutOrNull(2_500) {
                    runCatching { apiClient.sendPresenceHeartbeat(uid, online = false) }
                }
            }
            withTimeoutOrNull(2_000) {
                runCatching { apiClient.logout() }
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
                val persistedReadIds = notificationManager.reconcileAndDispatch(uid, payload.notifications)
                val nowRevoked = lifecycleCoordinator.reconcileOverview(uid, payload.devices)
                val activeDeviceId = if (nowRevoked) null else (vault.currentDeviceId(uid) ?: _uiState.value.thisDeviceId)
                if (nowRevoked) {
                    vault.clearAllFcmState()
                }
                val isPushOnServer = activeDeviceId != null && activeDeviceId in payload.pushRegisteredDeviceIds
                _uiState.value = _uiState.value.copy(
                    refreshingOverview = false,
                    overviewError = null,
                    deviceRevoked = nowRevoked,
                    thisDeviceId = activeDeviceId,
                    vaultDiagnostics = vault.getDiagnostics(uid),
                    devices = payload.devices,
                    cloudTasks = payload.cloudTasks,
                    supervisorTasks = payload.supervisorTasks,
                    supervisorHistory = payload.supervisorHistory,
                    notifications = payload.notifications,
                    readNotificationIds = persistedReadIds,
                    intelligence = payload.intelligence,
                    providersStatus = payload.providers,
                    fcmDispatchConfigured = payload.pushDispatchConfigured,
                    fcmPushRegistered = if (nowRevoked) false else (isPushOnServer || _uiState.value.fcmPushRegistered),
                    deviceActionMessage = if (nowRevoked) {
                        "This Android device was revoked from your account. Register a new device identity to reconnect."
                    } else {
                        _uiState.value.deviceActionMessage
                    }
                )
                if (!nowRevoked && activeDeviceId != null && !isPushOnServer) {
                    syncFcmRegistration(uid, activeDeviceId)
                }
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
                syncFcmRegistration(uid, dev.deviceId)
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
                if (wasSelf) {
                    vault.clearAllFcmState()
                }
                _uiState.value = _uiState.value.copy(
                    deviceRevoked = wasSelf || lifecycleCoordinator.isDeviceRevoked(uid),
                    thisDeviceId = if (wasSelf) null else _uiState.value.thisDeviceId,
                    fcmPushRegistered = if (wasSelf) false else _uiState.value.fcmPushRegistered,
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
        val summaryBefore = _uiState.value.conversationSummary
        val boundedHistory = JarvisJsonParser.sanitizeChatHistoryForRequest(
            history = historyBefore,
            currentMessage = clean,
            maxTurns = 14
        )
        val handle = ChatStreamHandle()
        activeStreamHandle = handle

        _uiState.value = _uiState.value.copy(
            messages = historyBefore.filterNot { it.isStreaming } + userMsg + placeholderAssistant,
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
                history = boundedHistory,
                settings = _uiState.value.settings,
                source = source,
                conversationSummary = summaryBefore,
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

                    override fun onDone(metadata: ChatStreamDoneMetadata) {
                        if (handle.isCancelled()) return
                        val finalText = buffer.toString().ifBlank { "Done." }
                        mainHandler.post {
                            if (handle.isCancelled() || activeStreamHandle !== handle) return@post
                            activeStreamHandle = null
                            // Stage 9.2B: attach completion metadata read-only; NEVER auto-execute returned actions.
                            val (nextMessages, nextSummary) = StreamLifecycleRules.applyDoneMetadata(
                                messages = _uiState.value.messages,
                                assistantMsgId = assistantMsgId,
                                finalText = finalText,
                                metadata = metadata,
                                currentSummary = _uiState.value.conversationSummary
                            )
                            _uiState.value = _uiState.value.copy(
                                messages = nextMessages,
                                conversationSummary = nextSummary,
                                lastDoneMetadata = metadata,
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
        if (!JarvisJsonParser.shouldAttemptServerTts(text, settings)) return
        ttsJob?.cancel()
        ttsJob = viewModelScope.launch {
            apiClient.synthesizeSpeech(text, settings)
                .onSuccess { (b64, mime) ->
                    voiceController.playBase64Audio(b64, mime) {
                        voiceController.speakLocal(text, settings.language)
                    }
                }
                .onFailure {
                    voiceController.speakLocal(text, settings.language)
                }
        }
    }

    fun startVoiceCapture() {
        voiceController.startListening(_uiState.value.settings.language)
    }

    fun stopVoiceCapture() {
        voiceController.stopListening()
    }

    fun stopVoicePlayback() {
        ttsJob?.cancel()
        ttsJob = null
        voiceController.stopSpeaking()
    }

    fun refreshVoicePermissions() {
        voiceController.refreshPermissionState()
    }

    fun markAllNotificationsRead() {
        val uid = _uiState.value.user?.uid ?: return
        val updated = notificationManager.markAllRead(uid, _uiState.value.notifications)
        _uiState.value = _uiState.value.copy(readNotificationIds = updated)
    }

    fun openNotification(item: JarvisNotificationItem) {
        val uid = _uiState.value.user?.uid ?: return
        val deepLink = NotificationInteractionRouter.resolveDeepLink(
            notificationId = item.id,
            category = item.category,
            taskId = item.taskId,
            deviceId = item.deviceId
        )
        applyNotificationDeepLink(uid, deepLink)
    }

    fun handleNotificationIntent(intent: Intent?) {
        if (intent == null) return
        val notifId = intent.getStringExtra(JarvisNotificationManager.EXTRA_NOTIFICATION_ID)
        val category = intent.getStringExtra(JarvisNotificationManager.EXTRA_NOTIFICATION_CATEGORY)
        val taskId = intent.getStringExtra(JarvisNotificationManager.EXTRA_TASK_ID)
        val deviceId = intent.getStringExtra(JarvisNotificationManager.EXTRA_DEVICE_ID)
        if (notifId.isNullOrBlank() && category.isNullOrBlank() && taskId.isNullOrBlank() && deviceId.isNullOrBlank()) {
            return
        }
        val deepLink = NotificationInteractionRouter.resolveDeepLink(
            notificationId = notifId,
            category = category,
            taskId = taskId,
            deviceId = deviceId
        )
        val uid = _uiState.value.user?.uid
        if (uid == null) {
            pendingDeepLink = deepLink
        } else {
            applyNotificationDeepLink(uid, deepLink)
        }
    }

    private fun applyNotificationDeepLink(uid: String, link: NotificationDeepLink) {
        val updatedRead = if (link.notificationId.isNotBlank()) {
            notificationManager.markRead(uid, link.notificationId)
        } else {
            _uiState.value.readNotificationIds
        }
        _uiState.value = _uiState.value.copy(
            activeTab = link.targetTab,
            readNotificationIds = updatedRead,
            focusedTaskId = link.taskId,
            focusedDeviceId = link.deviceId
        )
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

    fun saveProviderCredential(slot: String, apiKey: String?, model: String?, baseUrl: String?) {
        _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(providerBusy = true, providerActionMessage = null)
            apiClient.saveProviderCredential(slot, apiKey = apiKey, model = model, baseUrl = baseUrl)
                .onSuccess { updated ->
                    _uiState.value = _uiState.value.copy(
                        providersStatus = updated,
                        providerBusy = false,
                        providerActionMessage = "Saved $slot to account-encrypted server vault."
                    )
                    refreshOverview(silent = true)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        providerBusy = false,
                        providerActionMessage = err.message ?: "Could not save provider setting."
                    )
                }
        }
    }

    fun revokeProviderCredential(slot: String, disableEnvFallback: Boolean = false) {
        _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(providerBusy = true, providerActionMessage = null)
            apiClient.revokeProviderCredential(slot, disableEnvFallback = disableEnvFallback)
                .onSuccess { updated ->
                    _uiState.value = _uiState.value.copy(
                        providersStatus = updated,
                        providerBusy = false,
                        providerActionMessage = "Revoked personal $slot credential from account vault."
                    )
                    refreshOverview(silent = true)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        providerBusy = false,
                        providerActionMessage = err.message ?: "Could not revoke provider credential."
                    )
                }
        }
    }

    fun selectActiveTextProvider(activeTextProvider: String) {
        _uiState.value.user?.uid ?: return
        viewModelScope.launch {
            _uiState.value = _uiState.value.copy(providerBusy = true, providerActionMessage = null)
            apiClient.selectActiveTextProvider(activeTextProvider)
                .onSuccess { updated ->
                    _uiState.value = _uiState.value.copy(
                        providersStatus = updated,
                        providerBusy = false,
                        providerActionMessage = "Active text provider set to $activeTextProvider."
                    )
                    refreshOverview(silent = true)
                }
                .onFailure { err ->
                    _uiState.value = _uiState.value.copy(
                        providerBusy = false,
                        providerActionMessage = err.message ?: "Could not update provider selection."
                    )
                }
        }
    }

    fun hasNotificationPermission(): Boolean = notificationManager.hasNotificationPermission()

    override fun onCleared() {
        cancelActiveChatStream()
        voiceController.release()
        authRepo.release()
        super.onCleared()
    }
}
