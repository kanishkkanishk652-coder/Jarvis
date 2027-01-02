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
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.data.ChatMessageItem
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState

@Composable
fun ChatScreen(
    state: JarvisUiState,
    onSendMessage: (String) -> Unit,
    onCancelStream: () -> Unit,
    onChangeLanguage: (String) -> Unit = {}
) {
    var draft by remember { mutableStateOf("") }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(16.dp)
    ) {
        Text(
            text = "Unified AI Chat",
            style = MaterialTheme.typography.headlineSmall
        )
        Text(
            text = if (state.conversationSummary.isNotBlank()) {
                "Synced history, rolling context active & Stage 8 streaming"
            } else {
                "Synced history & Stage 8 streaming intelligence"
            },
            style = MaterialTheme.typography.labelMedium,
            color = JarvisColors.TextMuted
        )

        Spacer(modifier = Modifier.height(8.dp))

        val isHindi = state.settings.language == "hi-IN"
        Row(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (!isHindi && state.settings.language.startsWith("en-")) {
                Button(
                    onClick = { onChangeLanguage("en-IN") },
                    shape = RoundedCornerShape(8.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = JarvisColors.SurfaceHigh,
                        contentColor = JarvisColors.PrimaryGold
                    ),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text("English")
                }
            } else {
                OutlinedButton(
                    onClick = { onChangeLanguage("en-IN") },
                    shape = RoundedCornerShape(8.dp),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text("English", color = JarvisColors.TextMuted)
                }
            }

            if (isHindi) {
                Button(
                    onClick = { onChangeLanguage("hi-IN") },
                    shape = RoundedCornerShape(8.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = JarvisColors.SurfaceHigh,
                        contentColor = JarvisColors.PrimaryGold
                    ),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text("हिन्दी")
                }
            } else {
                OutlinedButton(
                    onClick = { onChangeLanguage("hi-IN") },
                    shape = RoundedCornerShape(8.dp),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text("हिन्दी", color = JarvisColors.TextMuted)
                }
            }
        }

        if (!state.chatError.isNullOrBlank()) {
            Spacer(modifier = Modifier.height(8.dp))
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(10.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.ErrorRed)
            ) {
                Text(
                    text = state.chatError,
                    style = MaterialTheme.typography.bodyMedium,
                    color = JarvisColors.ErrorRed,
                    modifier = Modifier.padding(12.dp)
                )
            }
        }

        Spacer(modifier = Modifier.height(10.dp))

        LazyColumn(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (state.messages.isEmpty()) {
                item {
                    Card(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(12.dp),
                        colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                        border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                    ) {
                        Text(
                            text = "Ask Jarvis anything, run a saved skill, or coordinate tasks across your devices.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.TextMuted,
                            modifier = Modifier.padding(16.dp)
                        )
                    }
                }
            } else {
                items(state.messages, key = { it.id }) { msg ->
                    ChatBubble(msg)
                }
            }
        }

        Spacer(modifier = Modifier.height(10.dp))

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            OutlinedTextField(
                value = draft,
                onValueChange = { draft = it },
                placeholder = {
                    Text(
                        if (isHindi) "संदेश लिखें..." else "Message Jarvis..."
                    )
                },
                modifier = Modifier.weight(1f),
                singleLine = false,
                maxLines = 4
            )
            if (state.chatBusy) {
                OutlinedButton(
                    onClick = onCancelStream,
                    modifier = Modifier.height(52.dp),
                    shape = RoundedCornerShape(10.dp)
                ) {
                    Text("Stop", color = JarvisColors.ErrorRed)
                }
            } else {
                Button(
                    onClick = {
                        val trimmed = draft.trim()
                        if (trimmed.isNotEmpty()) {
                            onSendMessage(trimmed)
                            draft = ""
                        }
                    },
                    enabled = draft.isNotBlank(),
                    modifier = Modifier.height(52.dp),
                    shape = RoundedCornerShape(10.dp),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = JarvisColors.PrimaryGold,
                        contentColor = JarvisColors.OnPrimaryGold
                    )
                ) {
                    Text("Send")
                }
            }
        }
    }
}

@Composable
private fun ChatBubble(message: ChatMessageItem) {
    val isUser = message.role == "user"
    Card(
        modifier = Modifier.fillMaxWidth(),
        shape = RoundedCornerShape(12.dp),
        colors = CardDefaults.cardColors(
            containerColor = if (isUser) JarvisColors.SurfaceHigh else JarvisColors.SurfaceCard
        ),
        border = BorderStroke(
            1.dp,
            if (isUser) JarvisColors.PrimaryGold.copy(alpha = 0.45f) else JarvisColors.OutlineHairline
        )
    ) {
        Column(modifier = Modifier.padding(12.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = if (isUser) "YOU" else "J.A.R.V.I.S.",
                    style = MaterialTheme.typography.labelMedium,
                    color = if (isUser) JarvisColors.PrimaryGold else JarvisColors.SecondaryTeal
                )
                Text(
                    text = buildString {
                        append(message.timestampLabel)
                        if (message.isStreaming) {
                            append(" · streaming")
                        } else {
                            if (!message.provider.isNullOrBlank()) append(" · ${message.provider}")
                            if (!message.planKind.isNullOrBlank()) append(" · ${message.planKind}")
                        }
                    },
                    style = MaterialTheme.typography.labelMedium
                )
            }
            Spacer(modifier = Modifier.height(6.dp))
            Text(
                text = message.text.ifBlank { "..." },
                style = MaterialTheme.typography.bodyMedium
            )

            if (!isUser && !message.isStreaming) {
                message.controlIntent?.let { ci ->
                    Spacer(modifier = Modifier.height(8.dp))
                    Text(
                        text = buildString {
                            append("Control intent: ${ci.intent}")
                            if (!ci.confidence.isNullOrBlank()) append(" (${ci.confidence})")
                        },
                        style = MaterialTheme.typography.labelMedium,
                        color = JarvisColors.TertiaryIce
                    )
                }

                if (message.actions.isNotEmpty()) {
                    Spacer(modifier = Modifier.height(8.dp))
                    Card(
                        modifier = Modifier.fillMaxWidth(),
                        shape = RoundedCornerShape(8.dp),
                        colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceHigh),
                        border = BorderStroke(1.dp, JarvisColors.PrimaryGold.copy(alpha = 0.35f))
                    ) {
                        Column(
                            modifier = Modifier.padding(10.dp),
                            verticalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Text(
                                text = "Reported Actions (${message.actions.size}) · Review Only (Not Auto-Executed)",
                                style = MaterialTheme.typography.labelMedium,
                                color = JarvisColors.PrimaryGold
                            )
                            message.actions.take(5).forEach { act ->
                                Text(
                                    text = "• ${act.name}: ${act.argsSummary}",
                                    style = MaterialTheme.typography.labelMedium,
                                    color = JarvisColors.TextMuted
                                )
                            }
                        }
                    }
                }

                if (message.tasks.isNotEmpty()) {
                    Spacer(modifier = Modifier.height(8.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            text = "Referenced Tasks (${message.tasks.size})",
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.SecondaryTeal
                        )
                        message.tasks.take(4).forEach { task ->
                            Text(
                                text = "• ${task.name} [${task.state}] — ${task.stage}",
                                style = MaterialTheme.typography.labelMedium,
                                color = JarvisColors.TextMuted
                            )
                        }
                    }
                }

                if (message.citations.isNotEmpty()) {
                    Spacer(modifier = Modifier.height(8.dp))
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        Text(
                            text = "Sources (${message.citations.size})",
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.TertiaryIce
                        )
                        message.citations.take(5).forEach { cite ->
                            Text(
                                text = "• ${cite.title} (${cite.domain ?: cite.url})",
                                style = MaterialTheme.typography.labelMedium,
                                color = JarvisColors.TextMuted
                            )
                        }
                    }
                }
            }
        }
    }
}
