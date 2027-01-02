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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import com.jarvis.commandcenter.data.AccountLifecycleRules
import com.jarvis.commandcenter.ui.theme.JarvisColors

private enum class AndroidAuthMode(val label: String) {
    SignIn("Sign In"),
    SignUp("Create Account"),
    Reset("Reset")
}

@Composable
fun SignInScreen(
    firebaseConfigured: Boolean,
    busy: Boolean,
    errorMessage: String?,
    statusMessage: String? = null,
    pendingVerificationEmail: String? = null,
    onSignInClick: () -> Unit,
    onEmailSignIn: (email: String, password: String) -> Unit = { _, _ -> },
    onEmailSignUp: (email: String, password: String, displayName: String) -> Unit = { _, _, _ -> },
    onPasswordReset: (email: String) -> Unit = {},
    onResendVerification: () -> Unit = {},
    onCheckVerification: () -> Unit = {},
    onSignOutPending: () -> Unit = {}
) {
    var mode by remember { mutableStateOf(AndroidAuthMode.SignIn) }
    var displayName by remember { mutableStateOf("") }
    var email by remember { mutableStateOf("") }
    var password by remember { mutableStateOf("") }
    var confirmPassword by remember { mutableStateOf("") }
    var localError by remember { mutableStateOf<String?>(null) }

    Surface(
        modifier = Modifier.fillMaxSize(),
        color = JarvisColors.BgCanvas
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .verticalScroll(rememberScrollState())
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
                Column(
                    modifier = Modifier.padding(24.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Text(
                        text = "J.A.R.V.I.S.",
                        style = MaterialTheme.typography.headlineSmall,
                        color = JarvisColors.PrimaryGold
                    )

                    if (!pendingVerificationEmail.isNullOrBlank()) {
                        Text(
                            text = "Verify your email to continue",
                            style = MaterialTheme.typography.titleMedium
                        )
                        Text(
                            text = "We sent a verification link to $pendingVerificationEmail. Open the link in your inbox, then tap below to unlock your Jarvis workspace.",
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.TextMuted
                        )
                        if (!statusMessage.isNullOrBlank()) {
                            Text(
                                text = statusMessage,
                                style = MaterialTheme.typography.bodyMedium,
                                color = JarvisColors.SecondaryTeal
                            )
                        }
                        if (!errorMessage.isNullOrBlank()) {
                            Text(
                                text = errorMessage,
                                style = MaterialTheme.typography.bodyMedium,
                                color = JarvisColors.ErrorRed
                            )
                        }
                        Spacer(modifier = Modifier.height(6.dp))
                        Button(
                            onClick = onCheckVerification,
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth().height(48.dp),
                            shape = RoundedCornerShape(10.dp),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = JarvisColors.PrimaryGold,
                                contentColor = JarvisColors.OnPrimaryGold
                            )
                        ) {
                            Text(if (busy) "Checking..." else "I've verified — continue")
                        }
                        OutlinedButton(
                            onClick = onResendVerification,
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text("Resend verification email")
                        }
                        OutlinedButton(
                            onClick = onSignOutPending,
                            enabled = !busy,
                            modifier = Modifier.fillMaxWidth().height(46.dp),
                            shape = RoundedCornerShape(10.dp)
                        ) {
                            Text("Sign Out", color = JarvisColors.ErrorRed)
                        }
                        return@Column
                    }

                    Text(
                        text = "Unified Mobile Command Client",
                        style = MaterialTheme.typography.titleMedium
                    )
                    Text(
                        text = "Sign in with your own account to sync conversations, memory, tasks, and device control across Web, Windows, and Android.",
                        style = MaterialTheme.typography.bodyMedium,
                        color = JarvisColors.TextMuted
                    )

                    if (!firebaseConfigured) {
                        Text(
                            text = "Setup note: Add android/app/google-services.json (from your shared Firebase project) and GOOGLE_WEB_CLIENT_ID before signing in on device.",
                            style = MaterialTheme.typography.labelMedium,
                            color = JarvisColors.TertiaryIce
                        )
                    }

                    if (!statusMessage.isNullOrBlank()) {
                        Text(
                            text = statusMessage,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.SecondaryTeal
                        )
                    }

                    val activeError = localError ?: errorMessage
                    if (!activeError.isNullOrBlank()) {
                        Text(
                            text = activeError,
                            style = MaterialTheme.typography.bodyMedium,
                            color = JarvisColors.ErrorRed
                        )
                    }

                    Spacer(modifier = Modifier.height(4.dp))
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

                    Spacer(modifier = Modifier.height(4.dp))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        AndroidAuthMode.entries.forEach { tab ->
                            FilterChip(
                                selected = mode == tab,
                                enabled = !busy,
                                onClick = {
                                    mode = tab
                                    localError = null
                                },
                                label = { Text(tab.label) }
                            )
                        }
                    }

                    if (mode == AndroidAuthMode.SignUp) {
                        OutlinedTextField(
                            value = displayName,
                            onValueChange = { displayName = it },
                            label = { Text("Display Name (optional)") },
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    OutlinedTextField(
                        value = email,
                        onValueChange = { email = it },
                        label = { Text("Email Address") },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth()
                    )

                    if (mode != AndroidAuthMode.Reset) {
                        OutlinedTextField(
                            value = password,
                            onValueChange = { password = it },
                            label = { Text("Password") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    if (mode == AndroidAuthMode.SignUp) {
                        OutlinedTextField(
                            value = confirmPassword,
                            onValueChange = { confirmPassword = it },
                            label = { Text("Confirm Password") },
                            visualTransformation = PasswordVisualTransformation(),
                            singleLine = true,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }

                    OutlinedButton(
                        enabled = !busy,
                        onClick = {
                            localError = null
                            when (mode) {
                                AndroidAuthMode.Reset -> {
                                    val err = AccountLifecycleRules.validateEmail(email)
                                    if (err != null) {
                                        localError = err
                                    } else {
                                        onPasswordReset(email.trim())
                                    }
                                }
                                AndroidAuthMode.SignIn -> {
                                    val err = AccountLifecycleRules.validateSignIn(email, password)
                                    if (err != null) {
                                        localError = err
                                    } else {
                                        onEmailSignIn(email.trim(), password)
                                    }
                                }
                                AndroidAuthMode.SignUp -> {
                                    val err = AccountLifecycleRules.validateSignUp(email, password, confirmPassword)
                                    if (err != null) {
                                        localError = err
                                    } else {
                                        onEmailSignUp(email.trim(), password, displayName.trim())
                                    }
                                }
                            }
                        },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(48.dp),
                        shape = RoundedCornerShape(10.dp)
                    ) {
                        Text(
                            when (mode) {
                                AndroidAuthMode.SignIn -> "Sign In with Email"
                                AndroidAuthMode.SignUp -> "Create Account"
                                AndroidAuthMode.Reset -> "Send Password Reset"
                            }
                        )
                    }
                }
            }
        }
    }
}
