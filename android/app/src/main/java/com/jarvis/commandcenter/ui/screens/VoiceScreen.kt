package com.jarvis.commandcenter.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.viewmodel.JarvisUiState
import com.jarvis.commandcenter.voice.VoiceUiState

@Composable
fun VoiceScreen(
    uiState: JarvisUiState,
    voiceState: VoiceUiState,
    onRequestMicPermission: () -> Unit,
    onStartListening: () -> Unit,
    onStopListening: () -> Unit,
    onStopSpeaking: () -> Unit
) {
    val lastAssistantReply = uiState.messages.lastOrNull { it.role == "assistant" }?.text

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(20.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.SpaceBetween
    ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
            Text(
                text = "Voice Interface",
                style = MaterialTheme.typography.headlineSmall
            )
            Spacer(modifier = Modifier.height(4.dp))
            Text(
                text = "Persona: ${uiState.settings.persona} · Lang: ${uiState.settings.language}",
                style = MaterialTheme.typography.labelMedium
            )
        }

        Box(contentAlignment = Alignment.Center) {
            Surface(
                modifier = Modifier.size(164.dp),
                shape = CircleShape,
                color = JarvisColors.SurfaceCard,
                border = BorderStroke(
                    width = 2.dp,
                    color = when {
                        voiceState.listening -> JarvisColors.PrimaryGold
                        voiceState.speaking -> JarvisColors.SecondaryTeal
                        else -> JarvisColors.OutlineHairline
                    }
                )
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Text(
                        text = when {
                            voiceState.listening -> "LISTENING"
                            voiceState.speaking -> "SPEAKING"
                            uiState.chatBusy -> "THINKING"
                            else -> "READY"
                        },
                        style = MaterialTheme.typography.labelMedium,
                        color = if (voiceState.listening) JarvisColors.PrimaryGold else JarvisColors.SecondaryTeal
                    )
                }
            }
        }

        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            if (!voiceState.permissionGranted) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(12.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.PrimaryGold.copy(alpha = 0.5f))
                ) {
                    Column(modifier = Modifier.padding(14.dp)) {
                        Text(
                            text = "Microphone access is required for hands-free voice input.",
                            style = MaterialTheme.typography.bodyMedium
                        )
                        Spacer(modifier = Modifier.height(10.dp))
                        Button(
                            onClick = onRequestMicPermission,
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(48.dp),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = JarvisColors.PrimaryGold,
                                contentColor = JarvisColors.OnPrimaryGold
                            )
                        ) {
                            Text("Grant Microphone Permission")
                        }
                    }
                }
            }

            if (voiceState.partialTranscript.isNotBlank()) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceHigh)
                ) {
                    Text(
                        text = "Heard: ${voiceState.partialTranscript}",
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(12.dp)
                    )
                }
            }

            if (!lastAssistantReply.isNullOrBlank()) {
                Card(
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(10.dp),
                    colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                    border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
                ) {
                    Text(
                        text = lastAssistantReply,
                        style = MaterialTheme.typography.bodyMedium,
                        modifier = Modifier.padding(12.dp)
                    )
                }
            }

            if (!voiceState.lastError.isNullOrBlank()) {
                Text(
                    text = voiceState.lastError,
                    style = MaterialTheme.typography.bodyMedium,
                    color = JarvisColors.ErrorRed
                )
            }

            Button(
                onClick = {
                    if (voiceState.listening) onStopListening() else onStartListening()
                },
                enabled = voiceState.permissionGranted && !uiState.chatBusy,
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp),
                shape = RoundedCornerShape(10.dp),
                colors = ButtonDefaults.buttonColors(
                    containerColor = if (voiceState.listening) JarvisColors.ErrorRed else JarvisColors.PrimaryGold,
                    contentColor = JarvisColors.OnPrimaryGold
                )
            ) {
                Text(if (voiceState.listening) "Stop Listening" else "Tap to Speak")
            }

            if (voiceState.speaking) {
                OutlinedButton(
                    onClick = onStopSpeaking,
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(48.dp),
                    shape = RoundedCornerShape(10.dp)
                ) {
                    Text("Mute Current Audio", color = JarvisColors.SecondaryTeal)
                }
            }
        }
    }
}
