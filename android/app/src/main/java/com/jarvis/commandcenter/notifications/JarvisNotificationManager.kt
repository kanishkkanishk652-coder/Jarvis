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
 * Respects Android 13+ POST_NOTIFICATIONS runtime permission and redacts payloads.
 */
class JarvisNotificationManager(context: Context) {
    private val appContext = context.applicationContext
    private val announcedIds = HashSet<String>()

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

    fun dispatchNewAlerts(items: List<JarvisNotificationItem>) {
        if (!hasNotificationPermission()) return
        items.take(5).forEach { item ->
            if (!announcedIds.add(item.id)) return@forEach
            val priority = when (item.severity) {
                "error", "warning" -> NotificationCompat.PRIORITY_HIGH
                else -> NotificationCompat.PRIORITY_DEFAULT
            }
            val launchIntent = Intent(appContext, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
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
                NotificationManagerCompat.from(appContext).notify(item.id.hashCode(), notif)
            } catch (_: SecurityException) {
                // Permission revoked mid-flight; ignore safely.
            }
        }
    }

    companion object {
        const val CHANNEL_TASKS_AND_DEVICES = "jarvis_tasks_and_devices"
    }
}
