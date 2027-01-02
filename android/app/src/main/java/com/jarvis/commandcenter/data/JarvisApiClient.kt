package com.jarvis.commandcenter.data

import android.os.Build
import com.jarvis.commandcenter.config.JarvisConfig
import com.jarvis.commandcenter.notifications.FcmRegistrationCoordinator
import com.jarvis.commandcenter.security.CredentialVaultPort
import com.jarvis.commandcenter.security.DeviceLifecycleCoordinator
import com.jarvis.commandcenter.security.PushTokenVaultPort
import com.jarvis.commandcenter.security.RegistrationPrepResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

data class ApiCallException(
    val httpStatus: Int,
    val errorCode: String,
    override val message: String,
    val retryable: Boolean = false
) : IOException(message)

interface ChatStreamListener {
    fun onDelta(text: String)
    fun onDone(metadata: ChatStreamDoneMetadata)
    fun onError(error: ApiCallException)
}

data class AccountLifecyclePayload(
    val ownerId: String = "",
    val isPlatformOwner: Boolean = false,
    val emailVerified: Boolean = false,
    val providerIds: List<String> = emptyList(),
    val auditRetentionDays: Int = 90,
    val reauthMaxAgeSec: Int = 300
)

data class AccountCleanupStep(
    val step: String,
    val status: String,
    val detail: String = ""
)

data class AccountDeleteReport(
    val ok: Boolean,
    val partial: Boolean = false,
    val failedSteps: List<String> = emptyList(),
    val steps: List<AccountCleanupStep> = emptyList(),
    val error: String? = null,
    val auditRetentionDays: Int = 90
)

class JarvisApiClient(
    private val authRepository: AuthTokenProvider,
    private val vault: CredentialVaultPort,
    private val serverBaseUrlProvider: () -> String,
    private val lifecycleCoordinator: DeviceLifecycleCoordinator = DeviceLifecycleCoordinator(vault)
) {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()
    private val retryScope = CoroutineScope(Dispatchers.IO)

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(45, TimeUnit.SECONDS)
        .writeTimeout(20, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private val sseClient: OkHttpClient = client.newBuilder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    private fun baseUrl(): String = serverBaseUrlProvider()

    private suspend fun buildAuthHeaders(forceRefresh: Boolean, deviceCred: String? = null): Map<String, String> {
        val token = authRepository.getIdToken(forceRefresh)
            ?: throw ApiCallException(401, "UNAUTHORIZED", "Sign in with Google to authenticate.", false)
        val headers = LinkedHashMap<String, String>()
        headers["Authorization"] = "Bearer $token"
        if (!deviceCred.isNullOrBlank()) {
            headers["X-Jarvis-Device-Credential"] = deviceCred
        }
        return headers
    }

    /**
     * Executes an authenticated JSON request with a single controlled forced Firebase ID-token
     * refresh retry upon HTTP 401 (skipping retry for non-auth 403/DEVICE_REVOKED errors).
     */
    private suspend fun executeAuthenticatedJson(
        deviceCred: String? = null,
        requestFactory: (headers: Map<String, String>) -> Request
    ): JSONObject {
        val initialHeaders = buildAuthHeaders(forceRefresh = false, deviceCred = deviceCred)
        return try {
            executeJson(requestFactory(initialHeaders))
        } catch (firstErr: ApiCallException) {
            if (firstErr.httpStatus != 401 || firstErr.errorCode == "DEVICE_REVOKED") {
                throw firstErr
            }
            val refreshedToken = authRepository.getIdToken(forceRefresh = true)
            if (!JarvisJsonParser.shouldRetryAuthAfter401(
                    httpStatus = firstErr.httpStatus,
                    alreadyRetried = false,
                    errorCode = firstErr.errorCode,
                    refreshedToken = refreshedToken
                )
            ) {
                throw firstErr
            }
            val retryHeaders = LinkedHashMap<String, String>()
            retryHeaders["Authorization"] = "Bearer $refreshedToken"
            if (!deviceCred.isNullOrBlank()) {
                retryHeaders["X-Jarvis-Device-Credential"] = deviceCred
            }
            executeJson(requestFactory(retryHeaders))
        }
    }

    suspend fun fetchOverview(): Result<AndroidOverviewPayload> = withContext(Dispatchers.IO) {
        runCatching {
            val obj = executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/jarvis/android/overview")
                    .get()
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
            JarvisJsonParser.parseOverview(obj)
        }
    }

    suspend fun registerThisAndroidDevice(
        ownerUid: String,
        displayNameOverride: String? = null,
        deliberateUserReRegistration: Boolean = false
    ): Result<RegisteredDeviceRecord> = withContext(Dispatchers.IO) {
        runCatching {
            val prep = lifecycleCoordinator.prepareRegistration(ownerUid, deliberateUserReRegistration)
            val (deviceId, existingCred) = when (prep) {
                is RegistrationPrepResult.Proceed -> prep.deviceId to prep.existingCredential
                RegistrationPrepResult.BlockedVaultUnavailable -> throw ApiCallException(
                    500,
                    "NATIVE_VAULT_UNAVAILABLE",
                    "Android Keystore encrypted storage is unavailable.",
                    false
                )
                RegistrationPrepResult.BlockedRevokedRequiresDeliberateAction -> throw ApiCallException(
                    403,
                    "DEVICE_REVOKED",
                    "This Android device was revoked. Tap Register New Android Device to create a fresh device identity.",
                    false
                )
            }

            val displayName = (displayNameOverride?.takeIf { it.isNotBlank() }
                ?: "${Build.MANUFACTURER} ${Build.MODEL}".trim().ifEmpty { "Android Device" })
                .take(80)

            val payload = JSONObject().apply {
                put("deviceId", deviceId)
                put("deviceType", "android")
                put("displayName", displayName)
                put("appVersion", JarvisConfig.APP_VERSION)
                put("capabilities", JSONArray(JarvisConfig.ANDROID_CAPABILITIES))
            }

            try {
                val obj = executeAuthenticatedJson(deviceCred = existingCred) { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/control-plane/devices/register")
                        .post(payload.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                val issued = obj.optString("deviceCredential", "").trim()
                if (issued.isNotEmpty()) {
                    val saved = vault.storeDeviceCredential(ownerUid, deviceId, issued)
                    if (!saved) {
                        throw ApiCallException(
                            500,
                            "NATIVE_VAULT_UNAVAILABLE",
                            "Failed to save device credential in Android Keystore.",
                            false
                        )
                    }
                }
                JarvisJsonParser.parseDevice(obj.getJSONObject("device"))
            } catch (e: ApiCallException) {
                when (e.errorCode) {
                    "DEVICE_REVOKED" -> {
                        lifecycleCoordinator.handleDeviceRevoked(ownerUid, deviceId)
                        throw e
                    }
                    "DEVICE_CREDENTIAL_REQUIRED",
                    "DEVICE_CREDENTIAL_INVALID",
                    "CREDENTIAL_MIGRATION_REQUIRED" -> {
                        rotateDeviceCredential(ownerUid, deviceId, "Android Keystore re-pair").getOrThrow()
                    }
                    else -> throw e
                }
            }
        }
    }

    suspend fun sendPresenceHeartbeat(ownerUid: String, online: Boolean = true): Result<RegisteredDeviceRecord> =
        withContext(Dispatchers.IO) {
            runCatching {
                if (lifecycleCoordinator.isDeviceRevoked(ownerUid)) {
                    throw ApiCallException(
                        403,
                        "DEVICE_REVOKED",
                        "This Android device has been revoked; presence heartbeat halted.",
                        false
                    )
                }
                val currentId = vault.currentDeviceId(ownerUid)
                val existingCred = if (currentId != null) {
                    vault.readCredentialForTransport(ownerUid, currentId)
                } else {
                    null
                }
                if (currentId == null || existingCred.isNullOrBlank()) {
                    return@runCatching registerThisAndroidDevice(
                        ownerUid = ownerUid,
                        deliberateUserReRegistration = false
                    ).getOrThrow()
                }

                val payload = JSONObject().apply {
                    put("online", online)
                    put("appVersion", JarvisConfig.APP_VERSION)
                    put("capabilities", JSONArray(JarvisConfig.ANDROID_CAPABILITIES))
                }
                try {
                    val obj = executeAuthenticatedJson(deviceCred = existingCred) { headers ->
                        Request.Builder()
                            .url("${baseUrl()}/api/jarvis/control-plane/devices/$currentId/presence")
                            .post(payload.toString().toRequestBody(jsonMediaType))
                            .apply { headers.forEach { (k, v) -> header(k, v) } }
                            .build()
                    }
                    JarvisJsonParser.parseDevice(obj.getJSONObject("device"))
                } catch (e: ApiCallException) {
                    if (e.errorCode == "DEVICE_REVOKED") {
                        lifecycleCoordinator.handleDeviceRevoked(ownerUid, currentId)
                    }
                    throw e
                }
            }
        }

    suspend fun rotateDeviceCredential(
        ownerUid: String,
        deviceId: String,
        reason: String = "User requested rotation"
    ): Result<RegisteredDeviceRecord> = withContext(Dispatchers.IO) {
        runCatching {
            val payload = JSONObject().apply { put("reason", reason) }
            val obj = try {
                executeAuthenticatedJson { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/control-plane/devices/$deviceId/rotate-credential")
                        .post(payload.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
            } catch (e: ApiCallException) {
                if (e.errorCode == "DEVICE_REVOKED" && vault.currentDeviceId(ownerUid) == deviceId) {
                    lifecycleCoordinator.handleDeviceRevoked(ownerUid, deviceId)
                }
                throw e
            }
            val newCred = obj.optString("deviceCredential", "").trim()
            val localDeviceId = vault.currentDeviceId(ownerUid)
            if (deviceId == localDeviceId && newCred.isNotEmpty()) {
                val saved = vault.storeDeviceCredential(ownerUid, deviceId, newCred)
                if (!saved) {
                    throw ApiCallException(
                        500,
                        "NATIVE_VAULT_UNAVAILABLE",
                        "Unable to write rotated credential into Android Keystore.",
                        false
                    )
                }
            }
            JarvisJsonParser.parseDevice(obj.getJSONObject("device"))
        }
    }

    suspend fun revokeDevice(
        ownerUid: String,
        deviceId: String,
        reason: String = "Revoked from Android client"
    ): Result<RegisteredDeviceRecord> =
        withContext(Dispatchers.IO) {
            runCatching {
                val payload = JSONObject().apply { put("reason", reason) }
                val obj = executeAuthenticatedJson { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/control-plane/devices/$deviceId/revoke")
                        .post(payload.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                val localDeviceId = vault.currentDeviceId(ownerUid)
                if (localDeviceId == deviceId) {
                    lifecycleCoordinator.handleDeviceRevoked(ownerUid, deviceId)
                }
                JarvisJsonParser.parseDevice(obj.getJSONObject("device"))
            }
        }

    suspend fun registerFcmPushToken(
        ownerUid: String,
        deviceId: String,
        fcmToken: String
    ): Result<FcmRegistrationResult> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanToken = fcmToken.trim()
            if (cleanToken.isEmpty()) {
                throw ApiCallException(400, "BAD_REQUEST", "Missing FCM token.", false)
            }
            if (lifecycleCoordinator.isDeviceRevoked(ownerUid)) {
                throw ApiCallException(403, "DEVICE_REVOKED", "Revoked device cannot register FCM token.", false)
            }
            val cred = vault.readCredentialForTransport(ownerUid, deviceId)
                ?: throw ApiCallException(401, "DEVICE_CREDENTIAL_REQUIRED", "Device credential required before FCM sync.", false)
            val body = JSONObject().apply { put("token", cleanToken) }
            try {
                val obj = executeAuthenticatedJson(deviceCred = cred) { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/control-plane/devices/$deviceId/push-token")
                        .post(body.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                if (vault is PushTokenVaultPort) {
                    FcmRegistrationCoordinator.recordSynced(ownerUid, deviceId, cleanToken, vault)
                }
                FcmRegistrationResult(
                    pushRegistered = obj.optBoolean("pushRegistered", true),
                    rotated = obj.optBoolean("rotated", false),
                    updatedAtMs = obj.optLong("updatedAtMs", System.currentTimeMillis()),
                    dispatchConfigured = obj.optBoolean("dispatchConfigured", false)
                )
            } catch (e: ApiCallException) {
                if (e.errorCode == "DEVICE_REVOKED") {
                    lifecycleCoordinator.handleDeviceRevoked(ownerUid, deviceId)
                }
                throw e
            }
        }
    }

    suspend fun unregisterFcmPushToken(ownerUid: String, deviceId: String): Result<Unit> =
        withContext(Dispatchers.IO) {
            runCatching {
                val cred = vault.readCredentialForTransport(ownerUid, deviceId)
                executeAuthenticatedJson(deviceCred = cred) { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/control-plane/devices/$deviceId/push-token")
                        .delete()
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                if (vault is PushTokenVaultPort) {
                    vault.clearFcmSyncState()
                }
                Unit
            }
        }

    suspend fun fetchProvidersStatus(): Result<ProvidersStatusPayload> = withContext(Dispatchers.IO) {
        runCatching {
            val obj = executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/providers/status")
                    .get()
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
            JarvisJsonParser.parseProvidersStatus(obj)
        }
    }

    suspend fun saveProviderCredential(
        slot: String,
        apiKey: String? = null,
        model: String? = null,
        baseUrl: String? = null
    ): Result<ProvidersStatusPayload> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JarvisJsonParser.buildProviderKeyBody(slot, apiKey, model, baseUrl)
            val obj = executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/providers/key")
                    .post(body.toString().toRequestBody(jsonMediaType))
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
            JarvisJsonParser.parseProvidersStatus(obj.optJSONObject("status") ?: obj)
        }
    }

    suspend fun revokeProviderCredential(
        slot: String,
        disableEnvFallback: Boolean = false
    ): Result<ProvidersStatusPayload> = withContext(Dispatchers.IO) {
        runCatching {
            val suffix = if (disableEnvFallback) "?disableEnvFallback=true" else ""
            val obj = executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/providers/key/${slot.trim()}$suffix")
                    .delete()
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
            JarvisJsonParser.parseProvidersStatus(obj.optJSONObject("status") ?: obj)
        }
    }

    suspend fun selectActiveTextProvider(activeTextProvider: String): Result<ProvidersStatusPayload> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = JarvisJsonParser.buildProviderSelectBody(activeTextProvider)
                val obj = executeAuthenticatedJson { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/providers/select")
                        .post(body.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                JarvisJsonParser.parseProvidersStatus(obj.optJSONObject("status") ?: obj)
            }
        }

    suspend fun submitCloudTaskToWindows(
        ownerUid: String,
        targetDeviceId: String,
        taskType: CloudTaskType,
        payloadJson: String
    ): Result<CloudTaskRecord> = withContext(Dispatchers.IO) {
        runCatching {
            val createdByDeviceId = vault.currentDeviceId(ownerUid) ?: vault.getOrCreateDeviceId(ownerUid)
            val parsedPayload = try {
                if (payloadJson.isBlank()) JSONObject() else JSONObject(payloadJson)
            } catch (_: Exception) {
                throw ApiCallException(400, "INVALID_PAYLOAD", "Task payload must be valid JSON.", false)
            }
            val body = JSONObject().apply {
                put("createdByDeviceId", createdByDeviceId)
                put("targetDeviceId", targetDeviceId)
                put("taskType", taskType.wireValue)
                put("payload", parsedPayload)
                put("idempotencyKey", "and_${UUID.randomUUID().toString().replace("-", "").take(18)}")
                put("requiresLocalApproval", taskType.requiresLocalApproval)
            }
            val obj = executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/jarvis/control-plane/tasks")
                    .post(body.toString().toRequestBody(jsonMediaType))
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
            JarvisJsonParser.parseCloudTask(obj.getJSONObject("task"))
        }
    }

    suspend fun cancelCloudTask(ownerUid: String, taskId: String, reason: String = "Cancelled from Android"): Result<CloudTaskRecord> =
        withContext(Dispatchers.IO) {
            runCatching {
                val createdByDeviceId = vault.currentDeviceId(ownerUid) ?: vault.getOrCreateDeviceId(ownerUid)
                val body = JSONObject().apply {
                    put("deviceId", createdByDeviceId)
                    put("reason", reason)
                }
                val obj = executeAuthenticatedJson { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/control-plane/tasks/$taskId/cancel")
                        .post(body.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                JarvisJsonParser.parseCloudTask(obj.getJSONObject("task"))
            }
        }

    suspend fun cancelSupervisorTask(taskId: String, reason: String = "Cancelled from Android"): Result<Unit> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = JSONObject().apply { put("reason", reason) }
                executeAuthenticatedJson { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/tasks/$taskId/cancel")
                        .post(body.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                Unit
            }
        }

    suspend fun sendUnifiedChat(
        message: String,
        history: List<ChatMessageItem>,
        settings: JarvisUserSettings,
        source: String = "android",
        conversationSummary: String = ""
    ): Result<JSONObject> = withContext(Dispatchers.IO) {
        runCatching {
            val body = JarvisJsonParser.buildChatBody(
                message = message,
                history = history,
                settings = settings,
                source = source,
                conversationSummary = conversationSummary
            )
            executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/jarvis/chat")
                    .post(body.toString().toRequestBody(jsonMediaType))
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
        }
    }

    suspend fun streamUnifiedChat(
        message: String,
        history: List<ChatMessageItem>,
        settings: JarvisUserSettings,
        source: String = "android",
        conversationSummary: String = "",
        handle: ChatStreamHandle = ChatStreamHandle(),
        listener: ChatStreamListener
    ): ChatStreamHandle {
        if (handle.isCancelled()) {
            return handle
        }
        val headers = try {
            buildAuthHeaders(forceRefresh = false)
        } catch (e: ApiCallException) {
            if (StreamLifecycleRules.shouldDispatchError(handle)) {
                listener.onError(e)
            }
            return handle
        }
        if (handle.isCancelled()) {
            return handle
        }

        val bodyJson = JarvisJsonParser.buildChatBody(
            message = message,
            history = history,
            settings = settings,
            source = source,
            conversationSummary = conversationSummary
        ).toString()
        val deltasSeen = AtomicBoolean(false)
        val authRetried = AtomicBoolean(false)

        fun openEventSource(activeHeaders: Map<String, String>) {
            if (handle.isCancelled()) return
            val req = Request.Builder()
                .url("${baseUrl()}/api/jarvis/chat/stream")
                .post(bodyJson.toRequestBody(jsonMediaType))
                .header("Accept", "text/event-stream")
                .apply { activeHeaders.forEach { (k, v) -> header(k, v) } }
                .build()

            val es = EventSources.createFactory(sseClient).newEventSource(
                req,
                object : EventSourceListener() {
                    override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                        if (!StreamLifecycleRules.shouldDispatchEvent(handle)) return
                        when (type) {
                            "delta" -> {
                                val text = runCatching { JSONObject(data).optString("text", "") }.getOrDefault("")
                                if (text.isNotEmpty()) {
                                    deltasSeen.set(true)
                                    listener.onDelta(text)
                                }
                            }
                            "done" -> {
                                handle.markCompleted()
                                val obj = runCatching { JSONObject(data) }.getOrNull()
                                val metadata = JarvisJsonParser.parseChatStreamDoneMetadata(obj)
                                listener.onDone(metadata)
                            }
                            "error" -> {
                                handle.markCompleted()
                                val obj = runCatching { JSONObject(data) }.getOrNull()
                                listener.onError(
                                    ApiCallException(
                                        httpStatus = 502,
                                        errorCode = obj?.optString("errorCode", "STREAM_ERROR") ?: "STREAM_ERROR",
                                        message = obj?.optString("error", "Streaming interrupted.") ?: "Streaming interrupted.",
                                        retryable = obj?.optBoolean("retryable", true) ?: true
                                    )
                                )
                            }
                        }
                    }

                    override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                        if (!StreamLifecycleRules.shouldDispatchError(handle)) {
                            return
                        }
                        val status = response?.code ?: 0
                        val rawBody = runCatching { response?.body?.string().orEmpty() }.getOrDefault("")
                        val obj = runCatching { JSONObject(rawBody) }.getOrNull()
                        val errCode = obj?.optString("errorCode", "NETWORK_ERROR") ?: "NETWORK_ERROR"

                        // Single controlled forced-refresh retry on pre-delta 401
                        if (status == 401 && !deltasSeen.get() && authRetried.compareAndSet(false, true)) {
                            retryScope.launch {
                                val fresh = authRepository.getIdToken(true)
                                if (handle.isCancelled()) return@launch
                                if (JarvisJsonParser.shouldRetryAuthAfter401(status, false, errCode, fresh)) {
                                    openEventSource(mapOf("Authorization" to "Bearer $fresh"))
                                } else if (StreamLifecycleRules.shouldDispatchError(handle)) {
                                    handle.markCompleted()
                                    listener.onError(
                                        ApiCallException(
                                            httpStatus = status,
                                            errorCode = errCode,
                                            message = obj?.optString("error")?.takeIf { it.isNotBlank() }
                                                ?: "Session expired. Please sign in again.",
                                            retryable = false
                                        )
                                    )
                                }
                            }
                            return
                        }

                        handle.markCompleted()
                        listener.onError(
                            ApiCallException(
                                httpStatus = status,
                                errorCode = errCode,
                                message = obj?.optString("error")?.takeIf { it.isNotBlank() }
                                    ?: t?.message
                                    ?: "Connection interrupted.",
                                retryable = obj?.optBoolean("retryable", status >= 500 || status == 429) ?: true
                            )
                        )
                    }
                }
            )
            handle.attach(es)
        }

        openEventSource(headers)
        return handle
    }

    suspend fun synthesizeSpeech(text: String, settings: JarvisUserSettings): Result<Pair<String, String>> =
        withContext(Dispatchers.IO) {
            runCatching {
                val body = JarvisJsonParser.buildTtsBody(text, settings)
                val obj = executeAuthenticatedJson { headers ->
                    Request.Builder()
                        .url("${baseUrl()}/api/jarvis/tts")
                        .post(body.toString().toRequestBody(jsonMediaType))
                        .apply { headers.forEach { (k, v) -> header(k, v) } }
                        .build()
                }
                val b64 = obj.optString("audioBase64", "")
                val mime = obj.optString("mimeType", "audio/wav")
                if (b64.isEmpty()) {
                    throw ApiCallException(502, "TTS_EMPTY", "No speech audio returned.", true)
                }
                b64 to mime
            }
        }

    suspend fun logout(): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val token = authRepository.getIdToken(false)
            val req = Request.Builder()
                .url("${baseUrl()}/api/auth/logout")
                .post("{}".toRequestBody(jsonMediaType))
                .apply {
                    if (!token.isNullOrBlank()) {
                        header("Authorization", "Bearer $token")
                    }
                }
                .build()
            client.newCall(req).execute().use { _ -> }
            Unit
        }
    }

    suspend fun fetchAccountLifecycle(): Result<AccountLifecyclePayload> = withContext(Dispatchers.IO) {
        runCatching {
            val obj = executeAuthenticatedJson { headers ->
                Request.Builder()
                    .url("${baseUrl()}/api/account/lifecycle")
                    .get()
                    .apply { headers.forEach { (k, v) -> header(k, v) } }
                    .build()
            }
            val providersJson = obj.optJSONArray("providerIds")
            val providers = buildList {
                if (providersJson != null) {
                    for (i in 0 until providersJson.length()) {
                        val p = providersJson.optString(i, "").trim()
                        if (p.isNotEmpty()) add(p)
                    }
                }
            }
            AccountLifecyclePayload(
                ownerId = obj.optString("ownerId", ""),
                isPlatformOwner = obj.optBoolean("isPlatformOwner", false),
                emailVerified = obj.optBoolean("emailVerified", false),
                providerIds = providers,
                auditRetentionDays = obj.optInt("auditRetentionDays", 90),
                reauthMaxAgeSec = obj.optInt("reauthMaxAgeSec", 300)
            )
        }
    }

    suspend fun deleteAccount(
        freshIdToken: String,
        confirmPhrase: String = "DELETE"
    ): AccountDeleteReport = withContext(Dispatchers.IO) {
        val body = JSONObject().apply {
            put("confirmPhrase", confirmPhrase.trim())
        }
        val req = Request.Builder()
            .url("${baseUrl()}/api/account/delete")
            .post(body.toString().toRequestBody(jsonMediaType))
            .header("Authorization", "Bearer $freshIdToken")
            .build()
        try {
            client.newCall(req).execute().use { resp ->
                val raw = resp.body?.string().orEmpty()
                val json = runCatching { JSONObject(raw) }.getOrNull()
                val stepsJson = json?.optJSONArray("steps")
                val steps = buildList {
                    if (stepsJson != null) {
                        for (i in 0 until stepsJson.length()) {
                            val item = stepsJson.optJSONObject(i) ?: continue
                            add(
                                AccountCleanupStep(
                                    step = item.optString("step", "step_$i"),
                                    status = item.optString("status", "failed"),
                                    detail = item.optString("detail", "")
                                )
                            )
                        }
                    }
                }
                val failedJson = json?.optJSONArray("failedSteps")
                val failedSteps = buildList {
                    if (failedJson != null) {
                        for (i in 0 until failedJson.length()) {
                            val s = failedJson.optString(i, "").trim()
                            if (s.isNotEmpty()) add(s)
                        }
                    }
                }
                AccountDeleteReport(
                    ok = resp.isSuccessful && (json?.optBoolean("ok", false) == true),
                    partial = json?.optBoolean("partial", false) == true,
                    failedSteps = failedSteps,
                    steps = steps,
                    error = json?.optString("error")?.takeIf { it.isNotBlank() }
                        ?: if (!resp.isSuccessful) "Account deletion failed (${resp.code})." else null,
                    auditRetentionDays = json?.optInt("auditRetentionDays", 90) ?: 90
                )
            }
        } catch (t: Throwable) {
            AccountDeleteReport(
                ok = false,
                error = t.message ?: "Network error while requesting account deletion."
            )
        }
    }

    private fun executeJson(request: Request): JSONObject {
        client.newCall(request).execute().use { resp ->
            val raw = resp.body?.string().orEmpty()
            val json = runCatching { JSONObject(raw) }.getOrNull()
            if (!resp.isSuccessful) {
                throw ApiCallException(
                    httpStatus = resp.code,
                    errorCode = json?.optString("errorCode", "HTTP_${resp.code}") ?: "HTTP_${resp.code}",
                    message = json?.optString("error")?.takeIf { it.isNotBlank() }
                        ?: "Request failed (${resp.code})",
                    retryable = json?.optBoolean("retryable", resp.code >= 500 || resp.code == 429) ?: false
                )
            }
            return json ?: JSONObject()
        }
    }
}
