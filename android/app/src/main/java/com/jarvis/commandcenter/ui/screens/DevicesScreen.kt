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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.data.RegisteredDeviceRecord
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun DevicesScreen(
    state: JarvisUiState,
    onRegisterThisDevice: () -> Unit,
    onRotateCredential: (String) -> Unit,
    onRevokeDevice: (String) -> Unit
) {
    var confirmRevokeDevice by remember { mutableStateOf<RegisteredDeviceRecord?>(null) }

    if (confirmRevokeDevice != null) {
        val target = confirmRevokeDevice!!
        AlertDialog(
            onDismissRequest = { confirmRevokeDevice = null },
            title = { Text("Revoke Device?") },
            text = {
                Text("Revoking ${target.displayName} immediately invalidates its credential and cancels active leases.")
            },
            confirmButton = {
                TextButton(onClick = {
                    onRevokeDevice(target.deviceId)
                    confirmRevokeDevice = null
                }) {
                    Text("Revoke", color = JarvisColors.ErrorRed)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmRevokeDevice = null }) {
                    Text("Cancel")
                }
            }
        )
    }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Text(text = "Registered Devices", style = MaterialTheme.typography.headlineSmall)
            Text(
                text = "Web, Windows, and Android hardware under your account",
                style = MaterialTheme.typography.labelMedium
            )
        }

        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(
                    1.dp,
                    if (state.deviceRevoked) JarvisColors.ErrorRed else JarvisColors.OutlineHairline
                )
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(text = "This Android Device", style = MaterialTheme.typography.titleMedium)
                    if (state.deviceRevoked) {
                        Text(
                            text = "REVOKED — Local Keystore credential was cleared and background heartbeats have stopped.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.ErrorRed
                        )
                    } else {
                        Text(
                            text = "ID: ${state.thisDeviceId ?: "Pending"} · Vault: ${if (state.vaultDiagnostics?.backedByKeystore == true) "Android Keystore AES-256" else "Unavailable"}",
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.SecondaryTeal
                        )
                    }
                    Button(
                        onClick = onRegisterThisDevice,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = JarvisColors.PrimaryGold,
                            contentColor = JarvisColors.OnPrimaryGold
                        )
                    ) {
                        Text(
                            if (state.deviceRevoked) {
                                "Register New Android Device"
                            } else {
                                "Register / Refresh This Android Device"
                            }
                        )
                    }
                    if (!state.deviceActionMessage.isNullOrBlank()) {
                        Text(
                            text = state.deviceActionMessage,
                            style = MaterialTheme.typography.bodyMedium,
                            color = if (state.deviceRevoked) JarvisColors.ErrorRed else JarvisColors.TertiaryIce
                        )
                    }
                }
            }
        }

        items(state.devices, key = { it.deviceId }) { dev ->
            val isSelf = dev.deviceId == state.thisDeviceId
            val isFocused = dev.deviceId == state.focusedDeviceId
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(
                    if (isFocused) 2.dp else 1.dp,
                    when {
                        isFocused -> JarvisColors.PrimaryGold
                        isSelf -> JarvisColors.PrimaryGold.copy(alpha = 0.5f)
                        else -> JarvisColors.OutlineHairline
                    }
                )
            ) {
                Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                        Text(
                            text = "${dev.displayName}${if (isSelf) " (This Phone)" else ""}",
                            style = MaterialTheme.typography.titleMedium
                        )
                        Text(
                            text = when {
                                dev.status == "revoked" -> "REVOKED"
                                dev.online -> "ONLINE"
                                else -> "OFFLINE"
                            },
                            style = MaterialTheme.typography.labelMedium,
                            color = when {
                                dev.status == "revoked" -> JarvisColors.ErrorRed
                                dev.online -> JarvisColors.SecondaryTeal
                                else -> JarvisColors.TextMuted
                            }
                        )
                    }
                    Text(
                        text = "${dev.deviceType.uppercase()} · v${dev.appVersion} · cred v${dev.credentialVersion}",
                        style = MaterialTheme.typography.labelMedium
                    )
                    Text(
                        text = "Capabilities: ${dev.capabilities.joinToString(", ")}",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.TextMuted
                    )
                    if (dev.status == "active") {
                        Spacer(modifier = Modifier.height(4.dp))
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(
                                onClick = { onRotateCredential(dev.deviceId) },
                                modifier = Modifier.height(44.dp)
                            ) {
                                Text("Rotate Secret", color = JarvisColors.TertiaryIce)
                            }
                            OutlinedButton(
                                onClick = { confirmRevokeDevice = dev },
                                modifier = Modifier.height(44.dp)
                            ) {
                                Text("Revoke", color = JarvisColors.ErrorRed)
                            }
                        }
                    }
                }
            }
        }
    }
}
