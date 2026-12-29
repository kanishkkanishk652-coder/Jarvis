package com.jarvis.commandcenter

import android.app.Application
import com.jarvis.commandcenter.config.JarvisConfig
import com.jarvis.commandcenter.notifications.JarvisNotificationManager

class JarvisApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        JarvisConfig.ensureFirebaseInitialized(this)
        JarvisNotificationManager(this).ensureChannels()
    }
}
