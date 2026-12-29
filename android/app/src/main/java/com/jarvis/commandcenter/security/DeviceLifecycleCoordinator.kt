package com.jarvis.commandcenter.security

import com.jarvis.commandcenter.data.RegisteredDeviceRecord

/**
 * Pure-Kotlin abstraction over Android Keystore-backed device credential storage,
 * enabling deterministic JVM unit testing of registration, revocation, rotation,
 * and re-registration lifecycles without Android Keystore hardware mocks.
 */
interface CredentialVaultPort {
    fun isAvailable(): Boolean
    fun getOrCreateDeviceId(ownerUid: String): String
    fun currentDeviceId(ownerUid: String): String?
    fun isDeviceRevoked(ownerUid: String): Boolean
    fun markDeviceRevokedAndClear(ownerUid: String, revokedDeviceId: String?)
    fun mintFreshDeviceIdAfterRevocation(ownerUid: String): String
    fun storeDeviceCredential(ownerUid: String, deviceId: String, credential: String): Boolean
    fun readCredentialForTransport(ownerUid: String, deviceId: String): String?
    fun clearDeviceCredential()
}

sealed interface RegistrationPrepResult {
    data class Proceed(val deviceId: String, val existingCredential: String?) : RegistrationPrepResult
    data object BlockedVaultUnavailable : RegistrationPrepResult
    data object BlockedRevokedRequiresDeliberateAction : RegistrationPrepResult
}

/**
 * Enforces Stage 9 device credential lifecycle invariants across ViewModel, API client, and UI:
 * - Revoked devices immediately wipe cached secrets and halt background presence heartbeats.
 * - Remote revocations detected from `/api/jarvis/android/overview` wipe local secrets too.
 * - A revoked device is never silently re-registered; only deliberate user re-registration mints
 *   a fresh `android_<uuid>` identity.
 */
class DeviceLifecycleCoordinator(
    private val vault: CredentialVaultPort
) {
    fun isDeviceRevoked(ownerUid: String): Boolean {
        if (ownerUid.isBlank()) return false
        return vault.isDeviceRevoked(ownerUid)
    }

    fun shouldRunHeartbeat(ownerUid: String): Boolean {
        if (ownerUid.isBlank()) return false
        if (!vault.isAvailable()) return false
        if (vault.isDeviceRevoked(ownerUid)) return false
        val deviceId = vault.currentDeviceId(ownerUid) ?: return false
        return !vault.readCredentialForTransport(ownerUid, deviceId).isNullOrBlank()
    }

    fun prepareRegistration(
        ownerUid: String,
        deliberateUserAction: Boolean
    ): RegistrationPrepResult {
        if (ownerUid.isBlank() || !vault.isAvailable()) {
            return RegistrationPrepResult.BlockedVaultUnavailable
        }
        if (vault.isDeviceRevoked(ownerUid)) {
            if (!deliberateUserAction) {
                return RegistrationPrepResult.BlockedRevokedRequiresDeliberateAction
            }
            val freshId = vault.mintFreshDeviceIdAfterRevocation(ownerUid)
            return RegistrationPrepResult.Proceed(deviceId = freshId, existingCredential = null)
        }
        val deviceId = vault.getOrCreateDeviceId(ownerUid)
        val cred = vault.readCredentialForTransport(ownerUid, deviceId)
        return RegistrationPrepResult.Proceed(deviceId = deviceId, existingCredential = cred)
    }

    fun handleDeviceRevoked(ownerUid: String, revokedDeviceId: String?) {
        if (ownerUid.isBlank()) return
        vault.markDeviceRevokedAndClear(ownerUid, revokedDeviceId)
    }

    /**
     * Checks server overview device list for remote revocation of the currently paired local device
     * (e.g. revoked from Web or another device). Returns true if local device was revoked.
     */
    fun reconcileOverview(ownerUid: String, devices: List<RegisteredDeviceRecord>): Boolean {
        if (ownerUid.isBlank()) return false
        val currentId = vault.currentDeviceId(ownerUid)
        if (currentId != null) {
            val match = devices.firstOrNull { it.deviceId == currentId }
            if (match != null && match.status.equals("revoked", ignoreCase = true)) {
                vault.markDeviceRevokedAndClear(ownerUid, currentId)
                return true
            }
        }
        return vault.isDeviceRevoked(ownerUid)
    }
}
