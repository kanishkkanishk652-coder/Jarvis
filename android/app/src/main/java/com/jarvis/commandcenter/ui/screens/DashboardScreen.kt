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
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.data.CloudTaskType
import com.jarvis.commandcenter.data.JarvisNavTab
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun DashboardScreen(
    state: JarvisUiState,
    onRefresh: () -> Unit,
    onNavigate: (JarvisNavTab) -> Unit,
    onQuickWindowsHealthCheck: (String) -> Unit
) {
    val activeDevices = state.devices.filter { it.status == "active" }
    val onlineWindows = activeDevices.firstOrNull { it.deviceType == "windows" && it.online }
    val activeCloudTasks = state.cloudTasks.count {
        it.state in listOf("QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_APPROVAL")
    }
    val unreadNotifs = state.notifications.count { it.id !in state.readNotificationIds }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp)) {
                    Text(
                        text = "Welcome back, ${state.user?.displayName ?: "Operator"}",
                        style = MaterialTheme.typography.headlineSmall
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = state.user?.email.orEmpty(),
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.TextMuted
                    )
                    Spacer(modifier = Modifier.height(10.dp))
                    Text(
                        text = "Intelligence: ${state.intelligence.activeProvider} (${state.intelligence.activeModel})",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.SecondaryTeal
                    )
                    Spacer(modifier = Modifier.height(4.dp))
                    Text(
                        text = "Session requests: ${state.intelligence.totalRequests} · Est. tokens saved: ${state.intelligence.estimatedTokensSaved}",
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.TextMuted
                    )
                    if (!state.overviewError.isNullOrBlank()) {
                        Spacer(modifier = Modifier.height(8.dp))
                        Text(
                            text = state.overviewError,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.ErrorRed
                        )
                    }
                }
            }
        }

        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                MetricTile(
                    title = "Devices Online",
                    value = "${activeDevices.count { it.online }} / ${activeDevices.size}",
                    accent = JarvisColors.SecondaryTeal,
                    modifier = Modifier.weight(1f)
                )
                MetricTile(
                    title = "Active Tasks",
                    value = "${activeCloudTasks + state.supervisorTasks.size}",
                    accent = JarvisColors.PrimaryGold,
                    modifier = Modifier.weight(1f)
                )
                MetricTile(
                    title = "Alerts",
                    value = "$unreadNotifs",
                    accent = if (unreadNotifs > 0) JarvisColors.ErrorRed else JarvisColors.TertiaryIce,
                    modifier = Modifier.weight(1f)
                )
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
                    Text(
                        text = "Quick Actions",
                        style = MaterialTheme.typography.titleMedium
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Button(
                            onClick = { onNavigate(JarvisNavTab.Voice) },
                            modifier = Modifier
                                .weight(1f)
                                .height(48.dp),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = JarvisColors.PrimaryGold,
                                contentColor = JarvisColors.OnPrimaryGold
                            )
                        ) {
                            Text("Voice Command")
                        }
                        OutlinedButton(
                            onClick = { onNavigate(JarvisNavTab.Chat) },
                            modifier = Modifier
                                .weight(1f)
                                .height(48.dp),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text("Open AI Chat", color = JarvisColors.TextPrimary)
                        }
                    }

                    if (onlineWindows != null) {
                        Button(
                            onClick = { onQuickWindowsHealthCheck(onlineWindows.deviceId) },
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = JarvisColors.SurfaceHigh,
                                contentColor = JarvisColors.SecondaryTeal
                            )
                        ) {
                            Text("Ping ${onlineWindows.displayName} (${CloudTaskType.WINDOWS_HEALTH_CHECK.label})")
                        }
                    } else {
                        Text(
                            text = "No Windows workstation currently online. Open Jarvis Desktop on Windows to receive remote tasks.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.TextMuted
                        )
                    }

                    OutlinedButton(
                        onClick = onRefresh,
                        enabled = !state.refreshingOverview,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Text(
                            text = if (state.refreshingOverview) "Syncing..." else "Sync Control Plane",
                            color = JarvisColors.TertiaryIce
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MetricTile(
    title: String,
    value: String,
    accent: androidx.compose.ui.graphics.Color,
    modifier: Modifier = Modifier
) {
    Card(
        modifier = modifier,
        shape = RoundedCornerShape(10.dp),
        colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
        border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Text(text = title, style = MaterialTheme.typography.labelMedium)
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = value,
                style = MaterialTheme.typography.headlineSmall,
                color = accent
            )
        }
    }
}
