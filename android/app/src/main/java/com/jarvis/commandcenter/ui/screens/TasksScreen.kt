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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.data.CloudTaskRecord
import com.jarvis.commandcenter.data.CloudTaskType
import com.jarvis.commandcenter.data.JarvisJsonParser
import com.jarvis.commandcenter.data.SupervisorTaskRecord
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun TasksScreen(
    state: JarvisUiState,
    onSubmitTask: (String, CloudTaskType, String) -> Unit,
    onCancelCloudTask: (String) -> Unit,
    onCancelSupervisorTask: (String) -> Unit,
    onRefresh: () -> Unit,
    onOpenAccessibilitySettings: () -> Unit = {},
    onConfirmAndroidHands: () -> Unit = {},
    onCancelAndroidHands: () -> Unit = {},
    onStopScreenCapture: () -> Unit = {}
) {
    val windowsDevices = state.devices.filter { it.status == "active" && it.deviceType == "windows" }
    var selectedDeviceId by rememberSaveable { mutableStateOf("") }
    LaunchedEffect(windowsDevices) {
        selectedDeviceId = JarvisJsonParser.resolveSelectedWindowsDeviceId(selectedDeviceId, windowsDevices)
    }
    var selectedType by remember { mutableStateOf(CloudTaskType.WINDOWS_HEALTH_CHECK) }
    var payloadDraft by remember(selectedType) { mutableStateOf(selectedType.defaultPayloadJson) }

    LazyColumn(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)
    ) {
        item {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Column {
                    Text(text = "Task Centre", style = MaterialTheme.typography.headlineSmall)
                    Text(
                        text = "TaskSupervisor, Android Hands & Stage 7 Windows dispatch",
                        style = MaterialTheme.typography.labelMedium
                    )
                }
                OutlinedButton(onClick = onRefresh, modifier = Modifier.height(44.dp)) {
                    Text("Refresh", color = JarvisColors.TertiaryIce)
                }
            }
        }

        item {
            val ah = state.androidHandsState
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(12.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = "Android Hands & Screen Perception (This Phone)",
                        style = MaterialTheme.typography.titleMedium
                    )
                    Text(
                        text = if (ah.serviceEnabled) {
                            "Accessibility Service: Enabled · Screen Capture: ${if (ah.screenCaptureAuthorized) "Active" else "Off"}"
                        } else {
                            "Accessibility Service: Disabled. Enable manually in Android Settings only if you want local navigation, taps, and privacy-filtered screen reading. Password/OTP fields and FLAG_SECURE screens are strictly blocked."
                        },
                        style = MaterialTheme.typography.bodySmall,
                        color = if (ah.serviceEnabled) JarvisColors.SecondaryTeal else JarvisColors.TextMuted
                    )
                    if (!ah.statusMessage.isNullOrBlank()) {
                        Text(
                            text = ah.statusMessage,
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.TertiaryIce
                        )
                    }
                    if (ah.pendingConfirmationAction != null) {
                        Text(
                            text = ah.pendingConfirmationReason ?: "Confirm consequential action before proceeding.",
                            style = MaterialTheme.typography.bodySmall,
                            color = JarvisColors.PrimaryGold
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Button(onClick = onConfirmAndroidHands) { Text("Confirm") }
                            OutlinedButton(onClick = onCancelAndroidHands) { Text("Stop") }
                        }
                    } else {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedButton(onClick = onOpenAccessibilitySettings) {
                                Text("Accessibility Settings")
                            }
                            if (ah.screenCaptureAuthorized) {
                                OutlinedButton(onClick = onStopScreenCapture) { Text("Stop Capture") }
                            }
                            if (ah.taskState == com.jarvis.commandcenter.hands.AndroidHandsTaskState.RUNNING) {
                                OutlinedButton(onClick = onCancelAndroidHands) { Text("Stop Task") }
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
                    Text(text = "Submit Task to Windows", style = MaterialTheme.typography.titleMedium)

                    if (windowsDevices.isEmpty()) {
                        Text(
                            text = "No active Windows device registered yet. Open Jarvis Desktop on Windows to register it.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.TextMuted
                        )
                    } else {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            windowsDevices.forEach { dev ->
                                FilterChip(
                                    selected = dev.deviceId == selectedDeviceId,
                                    onClick = { selectedDeviceId = dev.deviceId },
                                    label = {
                                        Text("${dev.displayName}${if (dev.online) " (Online)" else " (Offline)"}")
                                    }
                                )
                            }
                        }

                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            CloudTaskType.entries.forEach { taskType ->
                                FilterChip(
                                    selected = selectedType == taskType,
                                    onClick = { selectedType = taskType },
                                    label = { Text(taskType.label) }
                                )
                            }
                        }

                        if (selectedType.requiresLocalApproval) {
                            Text(
                                text = "Local Windows confirmation required before execution.",
                                style = MaterialTheme.typography.labelMedium,
                                color = JarvisColors.PrimaryGold
                            )
                        }

                        OutlinedTextField(
                            value = payloadDraft,
                            onValueChange = { payloadDraft = it },
                            label = { Text("JSON Payload") },
                            modifier = Modifier.fillMaxWidth(),
                            maxLines = 4
                        )

                        Button(
                            onClick = {
                                if (selectedDeviceId.isNotBlank()) {
                                    onSubmitTask(selectedDeviceId, selectedType, payloadDraft)
                                }
                            },
                            enabled = selectedDeviceId.isNotBlank() && !state.taskSubmitBusy,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = JarvisColors.PrimaryGold,
                                contentColor = JarvisColors.OnPrimaryGold
                            )
                        ) {
                            Text(if (state.taskSubmitBusy) "Queueing..." else "Send Task to Windows")
                        }
                    }

                    if (!state.taskActionMessage.isNullOrBlank()) {
                        Text(
                            text = state.taskActionMessage,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.SecondaryTeal
                        )
                    }
                }
            }
        }

        if (state.supervisorTasks.isNotEmpty()) {
            item {
                Text(text = "Active Server Tasks", style = MaterialTheme.typography.titleMedium)
            }
            items(state.supervisorTasks, key = { "sup_active_${it.id}" }) { sup ->
                SupervisorTaskCard(sup, isHistory = false, onCancel = { onCancelSupervisorTask(sup.id) })
            }
        }

        item {
            Text(text = "Multi-Device Cloud Tasks", style = MaterialTheme.typography.titleMedium)
        }

        if (state.cloudTasks.isEmpty()) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text(
                        text = "No cloud tasks yet.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.TextMuted,
                        modifier = Modifier.padding(16.dp)
                    )
                }
            }
        } else {
            items(state.cloudTasks, key = { it.taskId }) { task ->
                CloudTaskCard(
                    task = task,
                    focused = task.taskId == state.focusedTaskId,
                    onCancel = { onCancelCloudTask(task.taskId) }
                )
            }
        }

        item {
            Text(text = "Server Task History", style = MaterialTheme.typography.titleMedium)
        }

        if (state.supervisorHistory.isEmpty()) {
            item {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text(
                        text = "No recent server task history yet.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.TextMuted,
                        modifier = Modifier.padding(16.dp)
                    )
                }
            }
        } else {
            items(state.supervisorHistory, key = { "sup_hist_${it.id}_${it.startedAtMs}" }) { sup ->
                SupervisorTaskCard(sup, isHistory = true, onCancel = {})
            }
        }
    }
}

@Composable
private fun SupervisorTaskCard(
    task: SupervisorTaskRecord,
    isHistory: Boolean,
    onCancel: () -> Unit
) {
    val stateColor = when (task.state.lowercase()) {
        "completed" -> JarvisColors.SecondaryTeal
        "failed", "cancelled", "timed_out" -> JarvisColors.ErrorRed
        else -> JarvisColors.PrimaryGold
    }
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
        border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(text = task.name, style = MaterialTheme.typography.titleMedium)
                Text(text = task.state.uppercase(), style = MaterialTheme.typography.labelMedium, color = stateColor)
            }
            Text(text = "${task.module} · ${task.stage}", style = MaterialTheme.typography.bodyMedium, color = JarvisColors.TextMuted)
            if (!isHistory) {
                LinearProgressIndicator(
                    progress = { (task.progressPct.coerceIn(0, 100)) / 100f },
                    modifier = Modifier.fillMaxWidth(),
                    color = JarvisColors.PrimaryGold
                )
            }
            if (!task.error.isNullOrBlank()) {
                Text(text = task.error, style = MaterialTheme.typography.bodyMedium, color = JarvisColors.ErrorRed)
            }
            if (!isHistory && task.cancellable) {
                OutlinedButton(onClick = onCancel, modifier = Modifier.height(40.dp)) {
                    Text("Cancel", color = JarvisColors.ErrorRed)
                }
            }
        }
    }
}

@Composable
private fun CloudTaskCard(
    task: CloudTaskRecord,
    focused: Boolean,
    onCancel: () -> Unit
) {
    val active = task.state in listOf("QUEUED", "CLAIMED", "RUNNING", "WAITING_FOR_APPROVAL")
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(10.dp),
        colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
        border = BorderStroke(
            if (focused) 2.dp else 1.dp,
            if (focused) JarvisColors.PrimaryGold else JarvisColors.OutlineHairline
        )
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(text = task.taskType, style = MaterialTheme.typography.titleMedium)
                Text(
                    text = task.state,
                    style = MaterialTheme.typography.labelMedium,
                    color = when (task.state) {
                        "COMPLETED" -> JarvisColors.SecondaryTeal
                        "FAILED", "CANCELLED", "EXPIRED" -> JarvisColors.ErrorRed
                        "WAITING_FOR_APPROVAL" -> JarvisColors.PrimaryGold
                        else -> JarvisColors.TertiaryIce
                    }
                )
            }
            Text(
                text = "Target: ${task.targetDeviceId} · ${task.stage}",
                style = MaterialTheme.typography.bodyMedium,
                color = JarvisColors.TextMuted
            )
            LinearProgressIndicator(
                progress = { (task.progressPct.coerceIn(0, 100)) / 100f },
                modifier = Modifier.fillMaxWidth(),
                color = if (task.state == "FAILED") JarvisColors.ErrorRed else JarvisColors.SecondaryTeal
            )
            if (!task.resultSummary.isNullOrBlank()) {
                Text(text = task.resultSummary, style = MaterialTheme.typography.bodyMedium, color = JarvisColors.SecondaryTeal)
            }
            if (!task.errorMessage.isNullOrBlank()) {
                Text(text = task.errorMessage, style = MaterialTheme.typography.bodyMedium, color = JarvisColors.ErrorRed)
            }
            if (active) {
                Spacer(modifier = Modifier.height(2.dp))
                OutlinedButton(onClick = onCancel, modifier = Modifier.height(44.dp)) {
                    Text("Cancel Task", color = JarvisColors.ErrorRed)
                }
            }
        }
    }
}
