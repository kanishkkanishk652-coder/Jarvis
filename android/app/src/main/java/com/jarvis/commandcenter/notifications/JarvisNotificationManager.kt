package com.jarvis.commandcenter.notifications

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.jarvis.commandcenter.MainActivity
import com.jarvis.commandcenter.data.JarvisNotificationItem

/**
 * Manages Jarvis task, approval, and device health notifications for Android.
 * Persists announced fingerprints & read/unread state per ownerUid across restarts,
 * updates changed alerts in place, cancels removed server alerts, and attaches safe
 * non-secret deep-link navigation extras.
 */
class JarvisNotificationManager(
    context: Context,
    storagePort: NotificationStateStoragePort = EncryptedNotificationStateStorage(context)
) {
    private val appContext = context.applicationContext
    private val coordinator = NotificationPersistenceCoordinator(storagePort)

    fun ensureChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val mgr = appContext.getSystemService(NotificationManager::class.java)
            val channel = NotificationChannel(
                CHANNEL_TASKS_AND_DEVICES,
                "Jarvis Tasks & Devices",
                NotificationManager.IMPORTANCE_DEFAULT
            ).apply {
                description = "Task completions, Windows approval requests, and device connectivity alerts."
            }
            mgr?.createNotificationChannel(channel)
        }
    }

    fun hasNotificationPermission(): Boolean {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            ContextCompat.checkSelfPermission(
                appContext,
                Manifest.permission.POST_NOTIFICATIONS
            ) == PackageManager.PERMISSION_GRANTED
        } else {
            true
        }
    }

    fun getReadIds(ownerUid: String): Set<String> = coordinator.getReadIds(ownerUid)

    fun markRead(ownerUid: String, notificationId: String): Set<String> {
        val updated = coordinator.markRead(ownerUid, notificationId)
        if (notificationId.isNotBlank()) {
            runCatching { NotificationManagerCompat.from(appContext).cancel(notificationId.hashCode()) }
        }
        return updated
    }

    fun markAllRead(ownerUid: String, currentItems: List<JarvisNotificationItem>): Set<String> {
        val updated = coordinator.markAllRead(ownerUid, currentItems)
        clearActiveTrayNotifications(ownerUid)
        return updated
    }

    fun clearActiveTrayNotifications(ownerUid: String? = null) {
        val compat = NotificationManagerCompat.from(appContext)
        if (!ownerUid.isNullOrBlank()) {
            coordinator.getKnownIds(ownerUid).forEach { id ->
                runCatching { compat.cancel(id.hashCode()) }
            }
        } else {
            runCatching { compat.cancelAll() }
        }
    }

    fun reconcileAndDispatch(ownerUid: String, items: List<JarvisNotificationItem>): Set<String> {
        val plan = coordinator.reconcileIncoming(ownerUid = ownerUid, incoming = items)
        val compat = NotificationManagerCompat.from(appContext)

        // Remove OS notifications no longer active on the server
        for (removedId in plan.toCancelIds) {
            runCatching { compat.cancel(removedId.hashCode()) }
        }

        if (hasNotificationPermission() && plan.toPost.isNotEmpty()) {
            ensureChannels()
            for (item in plan.toPost) {
                postSystemNotification(compat, item)
            }
        }

        return plan.readIds
    }

    fun reconcilePushAndDispatch(ownerUid: String, item: JarvisNotificationItem): Boolean {
        val result = coordinator.reconcilePushItem(ownerUid = ownerUid, item = item)
        if (!result.shouldPost || !hasNotificationPermission()) {
            return false
        }
        ensureChannels()
        postSystemNotification(NotificationManagerCompat.from(appContext), item)
        return true
    }

    private fun postSystemNotification(compat: NotificationManagerCompat, item: JarvisNotificationItem) {
        val priority = when (item.severity) {
            "error", "warning" -> NotificationCompat.PRIORITY_HIGH
            else -> NotificationCompat.PRIORITY_DEFAULT
        }
        val launchIntent = Intent(appContext, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_NOTIFICATION_ID, item.id)
            putExtra(EXTRA_NOTIFICATION_CATEGORY, item.category)
            item.taskId?.let { putExtra(EXTRA_TASK_ID, it) }
            item.deviceId?.let { putExtra(EXTRA_DEVICE_ID, it) }
        }
        val pendingIntent = PendingIntent.getActivity(
            appContext,
            item.id.hashCode(),
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val notif = NotificationCompat.Builder(appContext, CHANNEL_TASKS_AND_DEVICES)
            .setSmallIcon(android.R.drawable.stat_notify_more)
            .setContentTitle(item.title.take(64))
            .setContentText(item.body.take(160))
            .setPriority(priority)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        try {
            compat.notify(item.id.hashCode(), notif)
        } catch (_: SecurityException) {
            // Permission revoked mid-flight; ignore safely.
        }
    }

    companion object {
        const val CHANNEL_TASKS_AND_DEVICES = "jarvis_tasks_and_devices"
        const val EXTRA_NOTIFICATION_ID = "jarvis.extra.NOTIFICATION_ID"
        const val EXTRA_NOTIFICATION_CATEGORY = "jarvis.extra.NOTIFICATION_CATEGORY"
        const val EXTRA_TASK_ID = "jarvis.extra.TASK_ID"
        const val EXTRA_DEVICE_ID = "jarvis.extra.DEVICE_ID"
    }
}
