import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// Optional google-services.json if provided locally by developer for com.jarvis.commandcenter
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

val localProps = Properties().apply {
    val lpFile = rootProject.file("local.properties")
    if (lpFile.exists()) {
        lpFile.inputStream().use { load(it) }
    }
}

fun propOrEnv(propKey: String, envKey: String, fallback: String = ""): String {
    val fromGradle = project.findProperty(propKey)?.toString()?.trim().orEmpty()
    if (fromGradle.isNotEmpty()) return fromGradle
    val fromLocal = localProps.getProperty(propKey)?.trim().orEmpty()
    if (fromLocal.isNotEmpty()) return fromLocal
    return System.getenv(envKey)?.trim().orEmpty().ifEmpty { fallback }
}

val apiBaseUrl = propOrEnv(
    "jarvis.apiBaseUrl",
    "JARVIS_API_BASE_URL",
    "https://ais-dev-m5lozbabhq4iwh6e2tf4pg-1033376688213.asia-southeast1.run.app"
)
val firestoreDatabaseId = propOrEnv(
    "jarvis.firestoreDatabaseId",
    "JARVIS_FIRESTORE_DATABASE_ID",
    "ai-studio-cf7d9270-04fb-4899-b614-8e31f5307504"
)
val firebaseProjectId = propOrEnv(
    "jarvis.firebaseProjectId",
    "JARVIS_FIREBASE_PROJECT_ID",
    "gen-lang-client-0680686478"
)
val googleWebClientId = propOrEnv("jarvis.googleWebClientId", "JARVIS_GOOGLE_WEB_CLIENT_ID", "")
val firebaseAppId = propOrEnv("jarvis.firebaseAppId", "JARVIS_FIREBASE_APP_ID", "")
val firebaseApiKey = propOrEnv("jarvis.firebaseApiKey", "JARVIS_FIREBASE_API_KEY", "")
val firebaseSenderId = propOrEnv("jarvis.firebaseSenderId", "JARVIS_FIREBASE_SENDER_ID", "1088416627895")
val firebaseStorageBucket = propOrEnv(
    "jarvis.firebaseStorageBucket",
    "JARVIS_FIREBASE_STORAGE_BUCKET",
    "gen-lang-client-0680686478.firebasestorage.app"
)

android {
    namespace = "com.jarvis.commandcenter"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.jarvis.commandcenter"
        minSdk = 26
        targetSdk = 35
        versionCode = 900
        versionName = "1.9.0"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        vectorDrawables.useSupportLibrary = true

        buildConfigField("String", "JARVIS_API_BASE_URL", "\"$apiBaseUrl\"")
        buildConfigField("String", "FIRESTORE_DATABASE_ID", "\"$firestoreDatabaseId\"")
        buildConfigField("String", "FIREBASE_PROJECT_ID", "\"$firebaseProjectId\"")
        buildConfigField("String", "GOOGLE_WEB_CLIENT_ID", "\"$googleWebClientId\"")
        buildConfigField("String", "FIREBASE_APP_ID", "\"$firebaseAppId\"")
        buildConfigField("String", "FIREBASE_API_KEY", "\"$firebaseApiKey\"")
        buildConfigField("String", "FIREBASE_MESSAGING_SENDER_ID", "\"$firebaseSenderId\"")
        buildConfigField("String", "FIREBASE_STORAGE_BUCKET", "\"$firebaseStorageBucket\"")
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
        debug {
            isMinifyEnabled = false
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.10.01")
    implementation(composeBom)
    androidTestImplementation(composeBom)

    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.activity:activity-compose:1.9.3")

    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    // Coroutines
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-play-services:1.9.0")

    // WorkManager for OS-scheduled periodic background sync
    implementation("androidx.work:work-runtime-ktx:2.10.0")

    // HTTP + SSE streaming
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    implementation("com.squareup.okhttp3:okhttp-sse:4.12.0")

    // Android Keystore backed EncryptedSharedPreferences
    implementation("androidx.security:security-crypto:1.1.0-alpha06")

    // Firebase Auth + Cloud Firestore + Cloud Messaging (shared Jarvis identity, DB & push)
    implementation(platform("com.google.firebase:firebase-bom:33.5.1"))
    implementation("com.google.firebase:firebase-auth-ktx")
    implementation("com.google.firebase:firebase-firestore-ktx")
    implementation("com.google.firebase:firebase-storage-ktx")
    implementation("com.google.firebase:firebase-messaging-ktx")

    // Credential Manager + Google Sign-In ID Token for Firebase Authentication
    implementation("androidx.credentials:credentials:1.3.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.3.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    testImplementation("org.json:json:20240303")
    testImplementation("androidx.work:work-testing:2.10.0")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.6.1")
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    debugImplementation("androidx.compose.ui:ui-tooling")
    debugImplementation("androidx.compose.ui:ui-test-manifest")
}
