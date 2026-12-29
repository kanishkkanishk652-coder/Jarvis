# Jarvis Stage 9 — Unified Android Client (`android/`)

This Kotlin + Jetpack Compose module extends the existing Jarvis platform (Web + Windows + Express + Firebase Auth/Firestore + Stage 7 Control Plane + Stage 8 Intelligence Engine). It shares the exact same Google/Firebase account identity, database (`ai-studio-cf7d9270-04fb-4899-b614-8e31f5307504`), task supervisor, and control-plane endpoints.

## Included Capabilities (Stage 9)
- **Shared Firebase Auth & Google Identity**: Credential Manager `GetGoogleIdOption` → Firebase Auth (`uid` identical across Web, Windows, and Android).
- **Android Keystore Vault (`DeviceCredentialVault.kt`)**: AES-256-GCM `MasterKey` + `EncryptedSharedPreferences`; fail-closed, never stores device credentials in plain SharedPreferences, Firestore, WebView, or logs.
- **Unified AI Chat (`ChatScreen.kt`)**: Connects to `/api/jarvis/chat/stream` with SSE streaming, cancellation, error reporting, and Firestore conversation history sync.
- **Voice Interface (`VoiceScreen.kt`)**: Native Android `SpeechRecognizer` + `TextToSpeech` with explicit `RECORD_AUDIO` permission handling and server `/api/jarvis/tts` fallback.
- **Shared Tasks & Windows Dispatch (`TasksScreen.kt`)**: Displays TaskSupervisor and Stage 7 Cloud Tasks, submits allow-listed tasks to online registered Windows devices while preserving `requiresLocalApproval`, and supports task cancellation.
- **Device Management (`DevicesScreen.kt`)**: Registers Android (`deviceType: "android"`), lists Web/Windows/Android devices, rotates credentials, and revokes devices.
- **Notifications (`NotificationsScreen.kt`)**: Displays task completion/failure, Windows approval prompts, and device alerts with Android 13+ `POST_NOTIFICATIONS` permission handling.
- **Settings (`SettingsScreen.kt`)**: HTTPS endpoint config, synced persona/voice settings, and Keystore security diagnostics.

## Explicitly Excluded (Stage 10+)
- No Android Hands / `AccessibilityService` / screen automation / UI overlay injection.
- No duplicate database or separate authentication system.

## Building in Android Studio (Requires Android SDK + JDK 17)
1. Download `google-services.json` for Android package `com.jarvis.commandcenter` from Firebase Console (project `gen-lang-client-0680686478`) and place it at `android/app/google-services.json` (see `google-services.json.template`).
2. Add your Google Web Client ID in `android/local.properties`:
   ```properties
   jarvis.googleWebClientId=YOUR_WEB_OAUTH_CLIENT_ID.apps.googleusercontent.com
   jarvis.apiBaseUrl=https://your-jarvis-server.example.com
   ```
3. Open `android/` in Android Studio Ladybug+ and sync Gradle, or run `./gradlew assembleDebug` where Android SDK 35 & JDK 17 are installed.
