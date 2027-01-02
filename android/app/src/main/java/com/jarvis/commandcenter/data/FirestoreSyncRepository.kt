package com.jarvis.commandcenter.data

import com.google.firebase.FirebaseApp
import com.google.firebase.firestore.FieldValue
import com.google.firebase.firestore.FirebaseFirestore
import com.google.firebase.firestore.ListenerRegistration
import com.google.firebase.firestore.Query
import com.google.firebase.firestore.SetOptions
import com.google.firebase.storage.FirebaseStorage
import com.google.firebase.storage.StorageException
import com.jarvis.commandcenter.config.JarvisConfig
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.tasks.await
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

data class FirestoreSyncResult<T>(
    val data: T? = null,
    val error: String? = null
)

/**
 * Shared Firestore synchronization repository targeting the exact Jarvis database
 * (`ai-studio-cf7d9270-04fb-4899-b614-8e31f5307504`) and strictly honoring firestore.rules.
 *
 * Uses SetOptions.merge() on `/users/{uid}` so Web-only fields (`customVoiceStyle`,
 * `customGreeting`, `defaultCity`, `defaultTimezone`) are preserved, converts `micSensitivity`
 * to [10..100], and surfaces snapshot/write errors cleanly to UI state.
 */
class FirestoreSyncRepository {

    private fun firestoreOrNull(): FirebaseFirestore? {
        return try {
            val app = FirebaseApp.getInstance()
            FirebaseFirestore.getInstance(app, JarvisConfig.FIRESTORE_DATABASE_ID)
        } catch (_: Exception) {
            null
        }
    }

    private fun storageOrNull(): FirebaseStorage? {
        return try {
            val app = FirebaseApp.getInstance()
            val configuredBucket = app.options.storageBucket?.trim().orEmpty()
                .ifEmpty { JarvisConfig.FIREBASE_STORAGE_BUCKET.trim() }
            if (configuredBucket.isNotEmpty()) {
                val gsUrl = if (configuredBucket.startsWith("gs://")) {
                    configuredBucket
                } else {
                    "gs://$configuredBucket"
                }
                FirebaseStorage.getInstance(app, gsUrl)
            } else {
                FirebaseStorage.getInstance(app)
            }
        } catch (_: Exception) {
            null
        }
    }

    fun observeConversation(uid: String): Flow<FirestoreSyncResult<List<ChatMessageItem>>> = callbackFlow {
        val db = firestoreOrNull()
        if (db == null || uid.isBlank()) {
            trySend(FirestoreSyncResult(data = emptyList()))
            awaitClose { }
            return@callbackFlow
        }

        val registration: ListenerRegistration = db
            .collection("users")
            .document(uid)
            .collection("messages")
            .orderBy("createdAt", Query.Direction.DESCENDING)
            .limit(80)
            .addSnapshotListener { snap, err ->
                if (err != null) {
                    trySend(
                        FirestoreSyncResult(
                            error = "Firestore conversation sync error: ${err.message ?: err.code.name}"
                        )
                    )
                    return@addSnapshotListener
                }
                if (snap == null) return@addSnapshotListener
                val items = snap.documents
                    .mapNotNull { doc ->
                        val role = doc.getString("role") ?: return@mapNotNull null
                        val text = doc.getString("text") ?: return@mapNotNull null
                        val source = doc.getString("source") ?: "text"
                        val timestampLabel = doc.getString("timestampLabel") ?: ""
                        ChatMessageItem(
                            id = doc.id,
                            role = role,
                            text = text,
                            source = source,
                            timestampLabel = timestampLabel
                        )
                    }
                    .reversed()
                trySend(FirestoreSyncResult(data = items, error = null))
            }

        awaitClose { registration.remove() }
    }

    suspend fun appendMessage(
        uid: String,
        role: String,
        text: String,
        isVoiceSource: Boolean
    ): Result<Unit> {
        val db = firestoreOrNull()
            ?: return Result.failure(IllegalStateException("Firestore unavailable"))
        val cleanText = text.trim().take(4000)
        if (cleanText.isEmpty()) return Result.success(Unit)
        val cleanRole = if (role == "assistant") "assistant" else "user"
        // firestore.rules enforces source in ['voice', 'text', 'system']
        val cleanSource = if (isVoiceSource) "voice" else "text"
        val label = SimpleDateFormat("HH:mm", Locale.getDefault()).format(Date()).take(16)

        val payload = hashMapOf<String, Any>(
            "ownerId" to uid,
            "role" to cleanRole,
            "text" to cleanText,
            "source" to cleanSource,
            "timestampLabel" to label,
            "createdAt" to FieldValue.serverTimestamp()
        )
        return try {
            db.collection("users")
                .document(uid)
                .collection("messages")
                .add(payload)
                .await()
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    fun observeUserSettings(uid: String): Flow<FirestoreSyncResult<JarvisUserSettings>> = callbackFlow {
        val db = firestoreOrNull()
        if (db == null || uid.isBlank()) {
            trySend(FirestoreSyncResult(data = JarvisUserSettings()))
            awaitClose { }
            return@callbackFlow
        }

        val reg = db
            .collection("users")
            .document(uid)
            .addSnapshotListener { doc, err ->
                if (err != null) {
                    trySend(
                        FirestoreSyncResult(
                            error = "Firestore settings sync error: ${err.message ?: err.code.name}"
                        )
                    )
                    return@addSnapshotListener
                }
                if (doc == null || !doc.exists()) return@addSnapshotListener
                val rawData = doc.data ?: emptyMap()
                trySend(
                    FirestoreSyncResult(
                        data = SettingsSyncMapper.fromFirestoreMap(rawData),
                        error = null
                    )
                )
            }

        awaitClose { reg.remove() }
    }

    suspend fun saveUserSettings(uid: String, settings: JarvisUserSettings): Result<Unit> {
        val db = firestoreOrNull()
            ?: return Result.failure(IllegalStateException("Firestore unavailable"))
        if (uid.isBlank()) {
            return Result.failure(IllegalArgumentException("Authenticated uid required"))
        }
        val payload = SettingsSyncMapper.toFirestorePayload(
            uid = uid,
            settings = settings,
            updatedAtMarker = FieldValue.serverTimestamp()
        )
        return try {
            db.collection("users")
                .document(uid)
                .set(payload, SetOptions.merge())
                .await()
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }

    /**
     * Deletes owner-owned Firebase Storage media blobs first, then deletes
     * owner-deletable Firestore subcollections and the root /users/{uid} document.
     * Note: /users/{uid}/devices and /users/{uid}/cloudTasks are server-owned mirrors
     * purged by POST /api/account/delete before this runs.
     */
    suspend fun deleteOwnerWorkspaceData(uid: String): Result<Unit> {
        val db = firestoreOrNull()
            ?: return Result.failure(IllegalStateException("Firestore unavailable"))
        if (uid.isBlank()) {
            return Result.failure(IllegalArgumentException("Authenticated uid required"))
        }
        val subcollections = listOf(
            "tasks",
            "messages",
            "workItems",
            "websites",
            "memories",
            "workflows",
            "socialAccounts",
            "publishingJobs",
            "socialCampaigns",
            "socialAnalytics"
        )
        return try {
            val userDoc = db.collection("users").document(uid)

            // Delete owner's Firebase Storage media objects before removing mediaAssets Firestore docs
            // so retries after partial failure can still locate remaining storage paths.
            var hasMoreMedia = true
            var mediaFailure: Throwable? = null
            while (hasMoreMedia) {
                val snap = userDoc.collection("mediaAssets").limit(200).get().await()
                if (snap.isEmpty) {
                    hasMoreMedia = false
                } else {
                    val batch = db.batch()
                    var batchCount = 0
                    for (d in snap.documents) {
                        val rawStoragePath = d.getString("storagePath")?.trim().orEmpty()
                        val storageKind = d.getString("storage")?.trim().orEmpty()
                        if (rawStoragePath.isNotEmpty() || storageKind == "firebase_storage") {
                            val safePath = AccountLifecycleRules.validateOwnerMediaStoragePath(uid, rawStoragePath)
                            if (safePath != null) {
                                val storage = storageOrNull()
                                    ?: throw IllegalStateException("Firebase Storage unavailable for media cleanup")
                                try {
                                    storage.reference.child(safePath).delete().await()
                                } catch (se: StorageException) {
                                    if (se.errorCode != StorageException.ERROR_OBJECT_NOT_FOUND) {
                                        mediaFailure = se
                                        break
                                    }
                                } catch (t: Throwable) {
                                    mediaFailure = t
                                    break
                                }
                            }
                        }
                        batch.delete(d.reference)
                        batchCount += 1
                    }
                    if (batchCount > 0) {
                        batch.commit().await()
                    }
                    if (mediaFailure != null) {
                        throw mediaFailure
                    }
                    hasMoreMedia = snap.size() == 200
                }
            }

            for (sub in subcollections) {
                var hasMore = true
                while (hasMore) {
                    val snap = userDoc.collection(sub).limit(250).get().await()
                    if (snap.isEmpty) {
                        hasMore = false
                    } else {
                        val batch = db.batch()
                        for (d in snap.documents) {
                            batch.delete(d.reference)
                        }
                        batch.commit().await()
                        hasMore = snap.size() == 250
                    }
                }
            }
            userDoc.delete().await()
            Result.success(Unit)
        } catch (t: Throwable) {
            Result.failure(t)
        }
    }
}
