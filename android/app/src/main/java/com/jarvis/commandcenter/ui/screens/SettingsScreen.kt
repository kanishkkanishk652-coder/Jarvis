package com.jarvis.commandcenter.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.text.input.PasswordVisualTransformation
import com.jarvis.commandcenter.config.JarvisConfig
import com.jarvis.commandcenter.data.JarvisUserSettings
import com.jarvis.commandcenter.data.SettingsSyncMapper
import com.jarvis.commandcenter.data.AccountLifecycleRules
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun SettingsScreen(
    state: JarvisUiState,
    onUpdateSettings: (JarvisUserSettings) -> Unit,
    onSaveServerUrl: (String) -> String?,
    onSaveProviderCredential: (slot: String, apiKey: String?, model: String?, baseUrl: String?) -> Unit,
    onRevokeProviderCredential: (slot: String) -> Unit,
    onSelectActiveTextProvider: (String) -> Unit,
    onLinkGoogleAccount: () -> Unit = {},
    onSendPasswordReset: () -> Unit = {},
    onDeleteAccount: (reauthMethod: String, password: String?, confirmPhrase: String) -> Unit = { _, _, _ -> },
    onClearDeleteDialogState: () -> Unit = {},
    onOpenAccessibilitySettings: () -> Unit = {},
    onStopScreenCapture: () -> Unit = {},
    onSignOut: () -> Unit
) {
    var serverDraft by remember(state.serverBaseUrl) { mutableStateOf(state.serverBaseUrl) }
    var serverMessage by remember { mutableStateOf<String?>(null) }
    var editingSlot by remember { mutableStateOf<String?>(null) }
    var keyInputDraft by remember { mutableStateOf("") }
    var modelInputDraft by remember { mutableStateOf("") }
    var baseUrlInputDraft by remember { mutableStateOf("http://localhost:11434/v1") }
    var showDeleteDialog by remember { mutableStateOf(false) }
    var deleteConfirmPhrase by remember { mutableStateOf("") }
    var deletePassword by remember { mutableStateOf("") }
    var deleteReauthMethod by remember { mutableStateOf("google") }
    var deleteLocalError by remember { mutableStateOf<String?>(null) }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text(text = "Settings", style = MaterialTheme.typography.headlineSmall)
            Text(
                text = "Synced preferences, backend transport & Keystore security",
                style = MaterialTheme.typography.labelMedium
            )
        }

        if (!state.firestoreError.isNullOrBlank()) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.ErrorRed)
                ) {
                    Text(
                        text = state.firestoreError,
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.ErrorRed,
                        modifier = Modifier.padding(14.dp)
                    )
                }
            }
        }

        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(text = "Assistant & Voice Preferences", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Persona & Server Voice: ${state.settings.persona} (${state.settings.voiceName}) · ${state.settings.language}",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.SecondaryTeal
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        listOf(
                            "jarvis" to "Jarvis",
                            "ultron" to "Ultron",
                            "friday" to "Friday",
                            "kanishk" to "Kanishk"
                        ).forEach { (personaId, label) ->
                            FilterChip(
                                selected = state.settings.persona == personaId,
                                onClick = {
                                    onUpdateSettings(
                                        state.settings.copy(
                                            persona = personaId,
                                            voiceName = SettingsSyncMapper.defaultVoiceForPersona(personaId)
                                        )
                                    )
                                },
                                label = { Text(label) }
                            )
                        }
                    }

                    SettingToggleRow(
                        label = "Spoken Replies (Server Voice + Local Fallback)",
                        checked = state.settings.spokenReplies,
                        onCheckedChange = {
                            onUpdateSettings(state.settings.copy(spokenReplies = it))
                        }
                    )
                    SettingToggleRow(
                        label = "Focus Shield",
                        checked = state.settings.focusShield,
                        onCheckedChange = {
                            onUpdateSettings(state.settings.copy(focusShield = it))
                        }
                    )
                    SettingToggleRow(
                        label = "Pause Memory Learning",
                        checked = state.settings.memoryLearningPaused,
                        onCheckedChange = {
                            onUpdateSettings(state.settings.copy(memoryLearningPaused = it))
                        }
                    )

                    Text(
                        text = "Mic Sensitivity: ${state.settings.micSensitivity}%",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.TertiaryIce
                    )
                    Slider(
                        value = state.settings.micSensitivity.coerceIn(10, 100).toFloat(),
                        onValueChange = { nextPct ->
                            onUpdateSettings(
                                state.settings.copy(
                                    micSensitivity = nextPct.toInt().coerceIn(10, 100)
                                )
                            )
                        },
                        valueRange = 10f..100f
                    )
                }
            }
        }

        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(text = "Android Hands & Screen Perception", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Optional device control stays disabled until you turn it on in Android Accessibility Settings. Passwords, OTPs, payment fields, and FLAG_SECURE screens are strictly excluded. Visual capture requires a separate system consent prompt and stops immediately on revoke.",
                        style = MaterialTheme.typography.bodySmall,
                        color = JarvisColors.TextMuted
                    )
                    Text(
                        text = "Status: ${if (state.androidHandsState.serviceEnabled) "Enabled" else "Disabled"} · MediaProjection: ${if (state.androidHandsState.screenCaptureAuthorized) "Active" else "Off"}",
                        style = MaterialTheme.typography.labelMedium,
                        color = if (state.androidHandsState.serviceEnabled) JarvisColors.SecondaryTeal else JarvisColors.TertiaryIce
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        OutlinedButton(onClick = onOpenAccessibilitySettings) {
                            Text("Open Accessibility Settings")
                        }
                        if (state.androidHandsState.screenCaptureAuthorized) {
                            OutlinedButton(onClick = onStopScreenCapture) {
                                Text("Stop Capture")
                            }
                        }
                    }
                }
            }
        }

        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(text = "Server Connection (HTTPS)", style = MaterialTheme.typography.titleMedium)
                    OutlinedTextField(
                        value = serverDraft,
                        onValueChange = { serverDraft = it },
                        label = { Text("Jarvis API Base URL") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    if (!serverMessage.isNullOrBlank()) {
                        Text(
                            text = serverMessage!!,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.TertiaryIce
                        )
                    }
                    Button(
                        onClick = {
                            val err = onSaveServerUrl(serverDraft)
                            serverMessage = err ?: "Updated Jarvis server endpoint."
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = JarvisColors.PrimaryGold,
                            contentColor = JarvisColors.OnPrimaryGold
                        )
                    ) {
                        Text("Save Endpoint")
                    }
                }
            }
        }

        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(text = "AI Providers (Account Vault)", style = MaterialTheme.typography.titleMedium)
                    val vaultLabel = when (state.providersStatus.vaultMode) {
                        "account-encrypted" -> "Account-Synced AES-256-GCM Server Vault"
                        "local-encrypted" -> "Server Local Encrypted Vault"
                        else -> "Isolated Server Session"
                    }
                    Text(
                        text = "$vaultLabel · Active: ${state.providersStatus.effectiveTextProvider ?: "none"} (${state.providersStatus.effectiveTextModel ?: "unconfigured"})",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.SecondaryTeal
                    )
                    Text(
                        text = "Keys are encrypted on the server for your Firebase account only; raw keys are never stored in Firestore or device preferences.",
                        style = MaterialTheme.typography.bodySmall,
                        color = JarvisColors.TextMuted
                    )

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        listOf("auto", "gemini", "openrouter", "groq", "openai", "anthropic", "ollama").forEach { pid ->
                            FilterChip(
                                selected = state.providersStatus.activeTextProvider == pid,
                                enabled = !state.providerBusy,
                                onClick = { onSelectActiveTextProvider(pid) },
                                label = { Text(pid) }
                            )
                        }
                    }

                    if (!state.providerActionMessage.isNullOrBlank()) {
                        Text(
                            text = state.providerActionMessage,
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.TertiaryIce
                        )
                    }

                    state.providersStatus.providers.forEach { entry ->
                        val sourceLabel = when (entry.source) {
                            "account" -> "Account Vault"
                            "env" -> "Server .env"
                            "vault" -> "Local Vault"
                            "session" -> "Session"
                            else -> "Not set"
                        }
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = "${entry.label} (${entry.status})",
                                        style = MaterialTheme.typography.bodyMedium
                                    )
                                    Text(
                                        text = if (entry.configured) {
                                            "${entry.maskedKey ?: "Configured"} · $sourceLabel"
                                        } else {
                                            "No key saved"
                                        },
                                        style = MaterialTheme.typography.labelMedium,
                                        color = JarvisColors.TextMuted
                                    )
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    OutlinedButton(
                                        enabled = !state.providerBusy,
                                        onClick = {
                                            if (editingSlot == entry.slot) {
                                                editingSlot = null
                                                keyInputDraft = ""
                                            } else {
                                                editingSlot = entry.slot
                                                keyInputDraft = ""
                                                modelInputDraft = entry.model
                                                baseUrlInputDraft = entry.baseUrl ?: "http://localhost:11434/v1"
                                            }
                                        }
                                    ) {
                                        Text(if (entry.configured) "Replace" else "Add")
                                    }
                                    if (entry.configured && entry.source in setOf("account", "vault", "session")) {
                                        OutlinedButton(
                                            enabled = !state.providerBusy,
                                            onClick = { onRevokeProviderCredential(entry.slot) }
                                        ) {
                                            Text("Revoke", color = JarvisColors.ErrorRed)
                                        }
                                    }
                                }
                            }

                            if (editingSlot == entry.slot) {
                                if (entry.slot == "ollama") {
                                    OutlinedTextField(
                                        value = baseUrlInputDraft,
                                        onValueChange = { baseUrlInputDraft = it },
                                        label = { Text("Ollama / OpenAI Base URL") },
                                        singleLine = true,
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                } else {
                                    OutlinedTextField(
                                        value = keyInputDraft,
                                        onValueChange = { keyInputDraft = it },
                                        label = { Text("${entry.label} API Key (never stored locally)") },
                                        visualTransformation = PasswordVisualTransformation(),
                                        singleLine = true,
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                }
                                if (entry.defaultModel.isNotBlank()) {
                                    OutlinedTextField(
                                        value = modelInputDraft,
                                        onValueChange = { modelInputDraft = it },
                                        label = { Text("Model Override") },
                                        singleLine = true,
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                }
                                Button(
                                    enabled = !state.providerBusy,
                                    onClick = {
                                        val submittedKey = if (entry.slot == "ollama") null else keyInputDraft.trim().takeIf { it.isNotEmpty() }
                                        val submittedUrl = if (entry.slot == "ollama") baseUrlInputDraft.trim() else null
                                        val submittedModel = if (entry.defaultModel.isNotBlank()) modelInputDraft.trim().takeIf { it.isNotEmpty() } else null
                                        keyInputDraft = ""
                                        editingSlot = null
                                        onSaveProviderCredential(entry.slot, submittedKey, submittedModel, submittedUrl)
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = JarvisColors.PrimaryGold,
                                        contentColor = JarvisColors.OnPrimaryGold
                                    )
                                ) {
                                    Text("Save to Account Vault")
                                }
                            }
                        }
                    }
                }
            }
        }

        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    val providers = state.accountLifecycle?.providerIds
                        ?.ifEmpty { state.user?.providerIds.orEmpty() }
                        ?: state.user?.providerIds.orEmpty()
                    val hasPassword = "password" in providers
                    val hasGoogle = "google.com" in providers
                    val isPlatformOwner = state.accountLifecycle?.isPlatformOwner == true
                    val retentionDays = state.accountLifecycle?.auditRetentionDays ?: 90
                    val providerSummary = if (providers.isEmpty()) "Signed out" else providers.joinToString(", ") {
                        when (it) {
                            "google.com" -> "Google"
                            "password" -> "Email & Password"
                            else -> it
                        }
                    }

                    Text(text = "Security & Identity", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Account UID: ${state.user?.uid ?: "Signed out"}",
                        style = MaterialTheme.typography.labelMedium
                    )
                    Text(
                        text = "Email: ${if (state.user?.emailVerified == true) "Verified" else "Unverified"} · Sign-in: $providerSummary",
                        style = MaterialTheme.typography.labelMedium,
                        color = if (state.user?.emailVerified == true) JarvisColors.SecondaryTeal else JarvisColors.ErrorRed
                    )
                    Text(
                        text = "Keystore Vault: ${if (state.vaultDiagnostics?.backedByKeystore == true) "Active (AES256_GCM)" else state.vaultDiagnostics?.error ?: "Unavailable"}",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.SecondaryTeal
                    )
                    Text(
                        text = "Push Alerts (FCM): ${if (state.fcmPushRegistered) "Registered" else "Pending"} · Outbound: ${if (state.fcmDispatchConfigured) "Enabled" else "WorkManager Sync Active"}",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.TertiaryIce
                    )
                    Text(
                        text = "Firestore DB: ${JarvisConfig.FIRESTORE_DATABASE_ID}",
                        style = MaterialTheme.typography.labelMedium
                    )
                    Text(
                        text = "Version: ${JarvisConfig.APP_VERSION} (Stage 9 Companion — No Android Accessibility Control)",
                        style = MaterialTheme.typography.labelMedium
                    )

                    if (!state.accountActionMessage.isNullOrBlank()) {
                        Text(
                            text = state.accountActionMessage,
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.TertiaryIce
                        )
                    }

                    if (hasPassword && !hasGoogle) {
                        Spacer(modifier = Modifier.height(4.dp))
                        OutlinedButton(
                            onClick = onLinkGoogleAccount,
                            enabled = !state.accountActionBusy,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text("Link Google Account")
                        }
                    }

                    if (hasPassword) {
                        OutlinedButton(
                            onClick = onSendPasswordReset,
                            enabled = !state.accountActionBusy,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text("Send Password Reset Email")
                        }
                    }

                    Spacer(modifier = Modifier.height(6.dp))
                    OutlinedButton(
                        onClick = onSignOut,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Text("Sign Out", color = JarvisColors.ErrorRed)
                    }

                    Spacer(modifier = Modifier.height(8.dp))
                    Text(
                        text = "Danger Zone",
                        style = MaterialTheme.typography.titleSmall,
                        color = JarvisColors.ErrorRed
                    )
                    if (isPlatformOwner) {
                        Text(
                            text = "This account is configured as a platform owner and cannot be self-deleted through standard account deletion.",
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.TextMuted
                        )
                    } else {
                        Text(
                            text = "Deleting your account purges workspace data, personal API keys, registered devices, push tokens, and social credentials. Security audit logs are anonymized and retained for $retentionDays days.",
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.TextMuted
                        )
                        OutlinedButton(
                            onClick = {
                                deleteConfirmPhrase = ""
                                deletePassword = ""
                                deleteLocalError = null
                                deleteReauthMethod = if (hasPassword) "password" else "google"
                                onClearDeleteDialogState()
                                showDeleteDialog = true
                            },
                            enabled = !state.accountDeleteBusy,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = RoundedCornerShape(10.dp),
                            border = BorderStroke(1.dp, JarvisColors.ErrorRed)
                        ) {
                            Text("Delete Account", color = JarvisColors.ErrorRed)
                        }
                    }
                }
            }
        }
    }

    if (showDeleteDialog) {
        val providers = state.accountLifecycle?.providerIds
            ?.ifEmpty { state.user?.providerIds.orEmpty() }
            ?: state.user?.providerIds.orEmpty()
        val hasPassword = "password" in providers
        val hasGoogle = "google.com" in providers
        val isPlatformOwner = state.accountLifecycle?.isPlatformOwner == true
        val retentionDays = state.accountLifecycle?.auditRetentionDays ?: 90

        AlertDialog(
            onDismissRequest = {
                if (!state.accountDeleteBusy) showDeleteDialog = false
            },
            title = { Text("Delete Account Permanently", color = JarvisColors.ErrorRed) },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "This cannot be undone. All workspace records, tasks, memories, BYOK keys, devices, push tokens, and social credentials will be deleted. Minimal security audit records are anonymized for $retentionDays days.",
                        style = MaterialTheme.typography.bodySmall
                    )
                    if (hasPassword && hasGoogle) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            FilterChip(
                                selected = deleteReauthMethod == "password",
                                onClick = { deleteReauthMethod = "password" },
                                label = { Text("Password") }
                            )
                            FilterChip(
                                selected = deleteReauthMethod == "google",
                                onClick = { deleteReauthMethod = "google" },
                                label = { Text("Google") }
                            )
                        }
                    }
                    if (deleteReauthMethod == "password" && hasPassword) {
                        OutlinedTextField(
                            value = deletePassword,
                            onValueChange = { deletePassword = it },
                            label = { Text("Current Password") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    } else {
                        Text(
                            text = "You will be asked to confirm with Google before deletion runs.",
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.TextMuted
                        )
                    }
                    OutlinedTextField(
                        value = deleteConfirmPhrase,
                        onValueChange = { deleteConfirmPhrase = it },
                        label = { Text("Type DELETE to confirm") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )
                    val shownError = deleteLocalError ?: state.accountDeleteError
                    if (!shownError.isNullOrBlank()) {
                        Text(
                            text = shownError,
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.ErrorRed
                        )
                    }
                    state.accountDeleteSteps.forEach { st ->
                        Text(
                            text = "${st.step}: ${st.status}${if (st.detail.isNotBlank()) " (${st.detail})" else ""}",
                            style = MaterialTheme.typography.labelSmall,
                            color = when (st.status) {
                                "completed" -> JarvisColors.SecondaryTeal
                                "failed" -> JarvisColors.ErrorRed
                                else -> JarvisColors.TextMuted
                            }
                        )
                    }
                }
            },
            confirmButton = {
                Button(
                    enabled = !state.accountDeleteBusy,
                    colors = ButtonDefaults.buttonColors(containerColor = JarvisColors.ErrorRed),
                    onClick = {
                        val err = AccountLifecycleRules.canProceedWithAccountDeletion(
                            isPlatformOwner = isPlatformOwner,
                            confirmPhrase = deleteConfirmPhrase,
                            reauthMethod = deleteReauthMethod,
                            password = deletePassword
                        )
                        if (err != null) {
                            deleteLocalError = err
                        } else {
                            deleteLocalError = null
                            onDeleteAccount(
                                deleteReauthMethod,
                                if (deleteReauthMethod == "password") deletePassword else null,
                                deleteConfirmPhrase.trim()
                            )
                        }
                    }
                ) {
                    Text(
                        if (state.accountDeleteBusy) "Deleting..."
                        else if (!state.accountDeleteError.isNullOrBlank()) "Retry Deletion"
                        else "Delete Permanently"
                    )
                }
            },
            dismissButton = {
                OutlinedButton(
                    enabled = !state.accountDeleteBusy,
                    onClick = { showDeleteDialog = false }
                ) {
                    Text("Cancel")
                }
            }
        )
    }
}

@Composable
private fun SettingToggleRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit
) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween
    ) {
        Text(text = label, style = MaterialTheme.typography.bodyMedium)
        Switch(checked = checked, onCheckedChange = onCheckedChange)
    }
}
