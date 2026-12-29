package com.jarvis.commandcenter.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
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
import com.jarvis.commandcenter.config.JarvisConfig
import com.jarvis.commandcenter.data.JarvisUserSettings
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun SettingsScreen(
    state: JarvisUiState,
    onUpdateSettings: (JarvisUserSettings) -> Unit,
    onSaveServerUrl: (String) -> String?,
    onSignOut: () -> Unit
) {
    var serverDraft by remember(state.serverBaseUrl) { mutableStateOf(state.serverBaseUrl) }
    var serverMessage by remember { mutableStateOf<String?>(null) }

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

                    SettingToggleRow(
                        label = "Spoken Replies",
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
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(text = "Security & Identity", style = MaterialTheme.typography.titleMedium)
                    Text(
                        text = "Account UID: ${state.user?.uid ?: "Signed out"}",
                        style = MaterialTheme.typography.labelMedium
                    )
                    Text(
                        text = "Keystore Vault: ${if (state.vaultDiagnostics?.backedByKeystore == true) "Active (AES256_GCM)" else state.vaultDiagnostics?.error ?: "Unavailable"}",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.SecondaryTeal
                    )
                    Text(
                        text = "Firestore DB: ${JarvisConfig.FIRESTORE_DATABASE_ID}",
                        style = MaterialTheme.typography.labelMedium
                    )
                    Text(
                        text = "Version: ${JarvisConfig.APP_VERSION} (Stage 9 Companion — No Android Accessibility Control)",
                        style = MaterialTheme.typography.labelMedium
                    )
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
                }
            }
        }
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
