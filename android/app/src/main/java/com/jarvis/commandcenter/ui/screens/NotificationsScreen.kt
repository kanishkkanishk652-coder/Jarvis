package com.jarvis.commandcenter.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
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
import com.jarvis.commandcenter.data.JarvisNotificationItem
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun NotificationsScreen(
    state: JarvisUiState,
    notificationPermissionGranted: Boolean,
    onRequestNotificationPermission: () -> Unit,
    onMarkAllRead: () -> Unit,
    onOpenNotification: (JarvisNotificationItem) -> Unit = {}
) {
    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp)
    ) {
        item {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(text = "Notifications", style = MaterialTheme.typography.headlineSmall)
                    Text(
                        text = "Task completions, approvals & device alerts (periodic background sync ~15m+)",
                        style = MaterialTheme.typography.labelMedium
                    )
                }
                if (state.notifications.isNotEmpty()) {
                    OutlinedButton(onClick = onMarkAllRead, modifier = Modifier.height(44.dp)) {
                        Text("Mark Read", color = JarvisColors.TertiaryIce)
                    }
                }
            }
        }

        if (!notificationPermissionGranted) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.PrimaryGold.copy(alpha = 0.5f))
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Text(
                            text = "Allow system notifications to receive task approval and device alerts during periodic background sync.",
                            style = MaterialTheme.typography.bodyMedium
                        )
                        Spacer(modifier = Modifier.height(10.dp))
                        Button(
                            onClick = onRequestNotificationPermission,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = JarvisColors.PrimaryGold,
                                contentColor = JarvisColors.OnPrimaryGold
                            )
                        ) {
                            Text("Enable System Alerts")
                        }
                    }
                }
            }
        }

        if (state.notifications.isEmpty()) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text(
                        text = "All clear. No task errors, approval waits, or device alerts.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.TextMuted,
                        modifier = Modifier.padding(16.dp)
                    )
                }
            }
        } else {
            items(state.notifications, key = { it.id }) { notif ->
                val isRead = notif.id in state.readNotificationIds
                val borderColor = when {
                    isRead -> JarvisColors.OutlineHairline
                    notif.severity == "error" -> JarvisColors.ErrorRed
                    notif.severity == "warning" -> JarvisColors.PrimaryGold
                    else -> JarvisColors.SecondaryTeal
                }
                val targetHint = when {
                    !notif.taskId.isNullOrBlank() -> "Tap to open task"
                    !notif.deviceId.isNullOrBlank() -> "Tap to inspect device"
                    !isRead -> "Tap to mark read"
                    else -> "Read"
                }
                Card(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { onOpenNotification(notif) },
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, borderColor)
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween
                        ) {
                            Text(
                                text = notif.title,
                                style = MaterialTheme.typography.titleMedium,
                                color = if (isRead) JarvisColors.TextMuted else JarvisColors.TextPrimary,
                                modifier = Modifier.weight(1f)
                            )
                            Text(
                                text = if (isRead) "READ" else "UNREAD",
                                style = MaterialTheme.typography.labelMedium,
                                color = if (isRead) JarvisColors.TextMuted else JarvisColors.PrimaryGold
                            )
                        }
                        Spacer(modifier = Modifier.height(4.dp))
                        Text(
                            text = notif.body,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.TextMuted
                        )
                        Spacer(modifier = Modifier.height(4.dp))
                        Text(
                            text = targetHint,
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.TertiaryIce
                        )
                    }
                }
            }
        }
    }
}
