package com.jarvis.commandcenter.ui.screens

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.ui.theme.JarvisColors

@Composable
fun SignInScreen(
    firebaseConfigured: Boolean,
    busy: Boolean,
    errorMessage: String?,
    onSignInClick: () -> Unit
) {
    Surface(
        modifier = Modifier.fillMaxSize(),
        color = JarvisColors.BgCanvas
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(24.dp),
            verticalArrangement = Arrangement.Center,
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Card(
                modifier = Modifier.fillMaxWidth(),
                shape = RoundedCornerShape(14.dp),
                colors = CardDefaults.cardColors(containerColor = JarvisColors.SurfaceCard),
                border = BorderStroke(1.dp, JarvisColors.OutlineHairline)
            ) {
                Column(modifier = Modifier.padding(24.dp)) {
                    Text(
                        text = "J.A.R.V.I.S.",
                        style = MaterialTheme.typography.headlineSmall,
                        color = JarvisColors.PrimaryGold
                    )
                    Spacer(modifier = Modifier.height(6.dp))
                    Text(
                        text = "Unified Mobile Command Client",
                        style = MaterialTheme.typography.titleMedium
                    )
                    Spacer(modifier = Modifier.height(12.dp))
                    Text(
                        text = "Sign in with the exact same Google account used on Web and Windows to share conversations, memory, tasks, and device control.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.TextMuted
                    )

                    if (!firebaseConfigured) {
                        Spacer(modifier = Modifier.height(14.dp))
                        Text(
                            text = "Setup note: Add android/app/google-services.json (from your shared Firebase project) and GOOGLE_WEB_CLIENT_ID before signing in on device.",
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.TertiaryIce
                        )
                    }

                    if (!errorMessage.isNullOrBlank()) {
                        Spacer(modifier = Modifier.height(14.dp))
                        Text(
                            text = errorMessage,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.ErrorRed
                        )
                    }

                    Spacer(modifier = Modifier.height(20.dp))
                    Button(
                        onClick = onSignInClick,
                        enabled = !busy,
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(10.dp),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = JarvisColors.PrimaryGold,
                            contentColor = JarvisColors.OnPrimaryGold
                        )
                    ) {
                        if (busy) {
                            CircularProgressIndicator(
                                color = JarvisColors.OnPrimaryGold,
                                strokeWidth = 2.dp
                            )
                        } else {
                            Text("Continue with Google")
                        }
                    }
                }
            }
        }
    }
}
