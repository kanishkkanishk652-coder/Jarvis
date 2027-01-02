package com.jarvis.commandcenter

import android.Manifest
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.ChatBubbleOutline
import androidx.compose.material.icons.outlined.Devices
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material.icons.outlined.Menu
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.TaskAlt
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import com.jarvis.commandcenter.data.CloudTaskType
import com.jarvis.commandcenter.data.JarvisNavTab
import com.jarvis.commandcenter.ui.screens.ChatScreen
import com.jarvis.commandcenter.ui.screens.DashboardScreen
import com.jarvis.commandcenter.ui.screens.DevicesScreen
import com.jarvis.commandcenter.ui.screens.NotificationsScreen
import com.jarvis.commandcenter.ui.screens.SettingsScreen
import com.jarvis.commandcenter.ui.screens.SignInScreen
import com.jarvis.commandcenter.ui.screens.TasksScreen
import com.jarvis.commandcenter.ui.screens.VoiceScreen
import com.jarvis.commandcenter.ui.theme.JarvisColors
import com.jarvis.commandcenter.ui.theme.JarvisSmokedBronzeTheme
import com.jarvis.commandcenter.viewmodel.JarvisViewModel

@OptIn(ExperimentalMaterial3Api::class)
class MainActivity : ComponentActivity() {

    private val viewModel: JarvisViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        viewModel.handleNotificationIntent(intent)

        setContent {
            JarvisSmokedBronzeTheme {
                val uiState by viewModel.uiState.collectAsStateWithLifecycle()
                val voiceState by viewModel.voiceState.collectAsStateWithLifecycle()
                var showMoreSheet by remember { mutableStateOf(false) }

                val micPermissionLauncher = rememberLauncherForActivityResult(
                    ActivityResultContracts.RequestPermission()
                ) {
                    viewModel.refreshVoicePermissions()
                }

                val notifPermissionLauncher = rememberLauncherForActivityResult(
                    ActivityResultContracts.RequestPermission()
                ) {
                    viewModel.refreshOverview(silent = true)
                }

                if (uiState.user == null || !uiState.pendingVerificationEmail.isNullOrBlank()) {
                    SignInScreen(
                        firebaseConfigured = uiState.firebaseConfigured,
                        busy = uiState.authBusy,
                        errorMessage = uiState.authError,
                        statusMessage = uiState.authStatusMessage,
                        pendingVerificationEmail = uiState.pendingVerificationEmail,
                        onSignInClick = { viewModel.signInWithGoogle(this) },
                        onEmailSignIn = { email, password -> viewModel.signInWithEmail(email, password) },
                        onEmailSignUp = { email, password, name -> viewModel.signUpWithEmail(email, password, name) },
                        onPasswordReset = { email -> viewModel.sendPasswordReset(email) },
                        onResendVerification = { viewModel.resendVerificationEmail() },
                        onCheckVerification = { viewModel.checkEmailVerification() },
                        onSignOutPending = { viewModel.signOut() }
                    )
                } else {
                    val unreadCount = uiState.notifications.count { it.id !in uiState.readNotificationIds }
                    val primaryTabs = listOf(
                        JarvisNavTab.Dashboard,
                        JarvisNavTab.Chat,
                        JarvisNavTab.Voice,
                        JarvisNavTab.Tasks
                    )
                    val secondaryTabs = listOf(
                        JarvisNavTab.Devices,
                        JarvisNavTab.Notifications,
                        JarvisNavTab.Settings
                    )
                    val isSecondaryActive = uiState.activeTab in secondaryTabs

                    if (showMoreSheet) {
                        ModalBottomSheet(
                            onDismissRequest = { showMoreSheet = false },
                            containerColor = JarvisColors.SurfaceCard
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 20.dp, vertical = 12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Text(
                                    text = "Command Center Menu",
                                    style = MaterialTheme.typography.titleMedium,
                                    color = JarvisColors.PrimaryGold
                                )
                                secondaryTabs.forEach { tab ->
                                    val subtitle = when (tab) {
                                        JarvisNavTab.Devices ->
                                            if (uiState.deviceRevoked) "Revoked — re-register required"
                                            else "${uiState.devices.count { it.online }} online devices"
                                        JarvisNavTab.Notifications ->
                                            if (unreadCount > 0) "$unreadCount unread alerts" else "All caught up"
                                        JarvisNavTab.Settings -> "Voice, server & Keystore vault"
                                        else -> ""
                                    }
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                viewModel.selectTab(tab)
                                                showMoreSheet = false
                                            }
                                            .padding(vertical = 12.dp, horizontal = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(14.dp)
                                    ) {
                                        if (tab == JarvisNavTab.Notifications && unreadCount > 0) {
                                            BadgedBox(badge = { Badge { Text("$unreadCount") } }) {
                                                Icon(
                                                    tabIcon(tab),
                                                    contentDescription = tab.label,
                                                    tint = if (uiState.activeTab == tab) JarvisColors.PrimaryGold else JarvisColors.TertiaryIce
                                                )
                                            }
                                        } else {
                                            Icon(
                                                tabIcon(tab),
                                                contentDescription = tab.label,
                                                tint = if (uiState.activeTab == tab) JarvisColors.PrimaryGold else JarvisColors.TertiaryIce
                                            )
                                        }
                                        Column(modifier = Modifier.weight(1f)) {
                                            Text(
                                                text = tab.label,
                                                style = MaterialTheme.typography.titleMedium,
                                                color = if (uiState.activeTab == tab) JarvisColors.PrimaryGold else JarvisColors.TextPrimary
                                            )
                                            Text(
                                                text = subtitle,
                                                style = MaterialTheme.typography.labelMedium,
                                                color = if (tab == JarvisNavTab.Devices && uiState.deviceRevoked) {
                                                    JarvisColors.ErrorRed
                                                } else {
                                                    JarvisColors.TextMuted
                                                }
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    Scaffold(
                        containerColor = JarvisColors.BgCanvas,
                        topBar = {
                            if (isSecondaryActive) {
                                TopAppBar(
                                    colors = TopAppBarDefaults.topAppBarColors(
                                        containerColor = JarvisColors.SurfaceLowest,
                                        titleContentColor = JarvisColors.TextPrimary
                                    ),
                                    title = {
                                        Text(
                                            text = uiState.activeTab.label,
                                            style = MaterialTheme.typography.titleMedium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    },
                                    actions = {
                                        IconButton(onClick = { showMoreSheet = true }) {
                                            Icon(
                                                imageVector = Icons.Outlined.Menu,
                                                contentDescription = "Open Command Center menu",
                                                tint = JarvisColors.PrimaryGold
                                            )
                                        }
                                    }
                                )
                            }
                        },
                        bottomBar = {
                            NavigationBar(containerColor = JarvisColors.SurfaceLowest) {
                                primaryTabs.forEach { tab ->
                                    val selected = uiState.activeTab == tab
                                    NavigationBarItem(
                                        selected = selected,
                                        onClick = { viewModel.selectTab(tab) },
                                        icon = {
                                            Icon(tabIcon(tab), contentDescription = tab.label)
                                        },
                                        label = {
                                            Text(
                                                tab.label,
                                                maxLines = 1,
                                                softWrap = false,
                                                overflow = TextOverflow.Ellipsis
                                            )
                                        }
                                    )
                                }
                                NavigationBarItem(
                                    selected = isSecondaryActive,
                                    onClick = { showMoreSheet = true },
                                    icon = {
                                        if (unreadCount > 0) {
                                            BadgedBox(badge = { Badge { Text("$unreadCount") } }) {
                                                Icon(Icons.Outlined.Menu, contentDescription = "More")
                                            }
                                        } else {
                                            Icon(Icons.Outlined.Menu, contentDescription = "More")
                                        }
                                    },
                                    label = {
                                        Text(
                                            "More",
                                            maxLines = 1,
                                            softWrap = false,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                )
                            }
                        }
                    ) { innerPadding ->
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(innerPadding)
                        ) {
                            when (uiState.activeTab) {
                                JarvisNavTab.Dashboard -> DashboardScreen(
                                    state = uiState,
                                    onRefresh = { viewModel.refreshOverview() },
                                    onNavigate = { viewModel.selectTab(it) },
                                    onQuickWindowsHealthCheck = { targetId ->
                                        viewModel.submitCloudTask(
                                            targetId,
                                            CloudTaskType.WINDOWS_HEALTH_CHECK,
                                            CloudTaskType.WINDOWS_HEALTH_CHECK.defaultPayloadJson
                                        )
                                        viewModel.selectTab(JarvisNavTab.Tasks)
                                    }
                                )

                                JarvisNavTab.Chat -> ChatScreen(
                                    state = uiState,
                                    onSendMessage = { viewModel.sendChatTurn(it, isVoiceTurn = false) },
                                    onCancelStream = { viewModel.cancelActiveChatStream() },
                                    onChangeLanguage = { nextLang ->
                                        viewModel.updateSettings(uiState.settings.copy(language = nextLang))
                                    }
                                )

                                JarvisNavTab.Voice -> VoiceScreen(
                                    uiState = uiState,
                                    voiceState = voiceState,
                                    onRequestMicPermission = {
                                        micPermissionLauncher.launch(Manifest.permission.RECORD_AUDIO)
                                    },
                                    onStartListening = { viewModel.startVoiceCapture() },
                                    onStopListening = { viewModel.stopVoiceCapture() },
                                    onStopSpeaking = { viewModel.stopVoicePlayback() }
                                )

                                JarvisNavTab.Tasks -> TasksScreen(
                                    state = uiState,
                                    onSubmitTask = { targetId, taskType, payload ->
                                        viewModel.submitCloudTask(targetId, taskType, payload)
                                    },
                                    onCancelCloudTask = { viewModel.cancelCloudTask(it) },
                                    onCancelSupervisorTask = { viewModel.cancelSupervisorTask(it) },
                                    onRefresh = { viewModel.refreshOverview() },
                                    onOpenAccessibilitySettings = { viewModel.openAccessibilitySettings() },
                                    onConfirmAndroidHands = { viewModel.confirmPendingAndroidHandsAction() },
                                    onCancelAndroidHands = { viewModel.cancelActiveAndroidHandsTask() },
                                    onStopScreenCapture = { viewModel.stopScreenPerceptionCapture() }
                                )

                                JarvisNavTab.Devices -> DevicesScreen(
                                    state = uiState,
                                    onRegisterThisDevice = { viewModel.registerOrRefreshThisDevice() },
                                    onRotateCredential = { viewModel.rotateCredential(it) },
                                    onRevokeDevice = { viewModel.revokeDevice(it) }
                                )

                                JarvisNavTab.Notifications -> NotificationsScreen(
                                    state = uiState,
                                    notificationPermissionGranted = viewModel.hasNotificationPermission(),
                                    onRequestNotificationPermission = {
                                        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                                            notifPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                                        }
                                    },
                                    onMarkAllRead = { viewModel.markAllNotificationsRead() },
                                    onOpenNotification = { viewModel.openNotification(it) }
                                )

                                JarvisNavTab.Settings -> SettingsScreen(
                                    state = uiState,
                                    onUpdateSettings = { viewModel.updateSettings(it) },
                                    onSaveServerUrl = { viewModel.updateServerBaseUrl(it) },
                                    onSaveProviderCredential = { slot, key, model, baseUrl ->
                                        viewModel.saveProviderCredential(slot, key, model, baseUrl)
                                    },
                                    onRevokeProviderCredential = { slot ->
                                        viewModel.revokeProviderCredential(slot)
                                    },
                                    onSelectActiveTextProvider = { pid ->
                                        viewModel.selectActiveTextProvider(pid)
                                    },
                                    onLinkGoogleAccount = { viewModel.linkGoogleAccount(this@MainActivity) },
                                    onSendPasswordReset = { viewModel.sendSettingsPasswordReset() },
                                    onDeleteAccount = { method, password, phrase ->
                                        viewModel.deleteAccount(this@MainActivity, method, password, phrase)
                                    },
                                    onClearDeleteDialogState = { viewModel.clearDeleteDialogState() },
                                    onOpenAccessibilitySettings = { viewModel.openAccessibilitySettings() },
                                    onStopScreenCapture = { viewModel.stopScreenPerceptionCapture() },
                                    onSignOut = { viewModel.signOut() }
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        viewModel.handleNotificationIntent(intent)
    }

    private fun tabIcon(tab: JarvisNavTab): ImageVector = when (tab) {
        JarvisNavTab.Dashboard -> Icons.Outlined.Home
        JarvisNavTab.Chat -> Icons.Outlined.ChatBubbleOutline
        JarvisNavTab.Voice -> Icons.Outlined.Mic
        JarvisNavTab.Tasks -> Icons.Outlined.TaskAlt
        JarvisNavTab.Devices -> Icons.Outlined.Devices
        JarvisNavTab.Notifications -> Icons.Outlined.Notifications
        JarvisNavTab.Settings -> Icons.Outlined.Settings
    }
}
