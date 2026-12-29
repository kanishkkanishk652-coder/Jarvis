package com.jarvis.commandcenter.security

import com.jarvis.commandcenter.data.RegisteredDeviceRecord
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

private class InMemoryCredentialVault : CredentialVaultPort {
    var available: Boolean = true
    var storedOwner: String? = null
    var storedDeviceId: String? = null
    var storedCred: String? = null
    var revokedOwner: String? = null
    var seq: Int = 1

    override fun isAvailable(): Boolean = available

    override fun currentDeviceId(ownerUid: String): String? =
        if (storedOwner == ownerUid) storedDeviceId else null

    override fun isDeviceRevoked(ownerUid: String): Boolean =
        revokedOwner == ownerUid

    override fun markDeviceRevokedAndClear(ownerUid: String, revokedDeviceId: String?) {
        storedCred = null
        storedDeviceId = null
        storedOwner = ownerUid
        revokedOwner = ownerUid
    }

    override fun mintFreshDeviceIdAfterRevocation(ownerUid: String): String {
        revokedOwner = null
        storedCred = null
        storedOwner = ownerUid
        val next = "android_fresh_${seq++}"
        storedDeviceId = next
        return next
    }

    override fun getOrCreateDeviceId(ownerUid: String): String {
        if (storedOwner == ownerUid && !storedDeviceId.isNullOrBlank()) {
            return storedDeviceId!!
        }
        storedOwner = ownerUid
        storedCred = null
        val next = "android_init_${seq++}"
        storedDeviceId = next
        return next
    }

    override fun storeDeviceCredential(ownerUid: String, deviceId: String, credential: String): Boolean {
        if (!available) return false
        storedOwner = ownerUid
        storedDeviceId = deviceId
        storedCred = credential
        revokedOwner = null
        return true
    }

    override fun readCredentialForTransport(ownerUid: String, deviceId: String): String? {
        if (revokedOwner == ownerUid) return null
        if (storedOwner != ownerUid || storedDeviceId != deviceId) return null
        return storedCred
    }

    override fun clearDeviceCredential() {
        storedCred = null
    }
}

class DeviceLifecycleCoordinatorTest {

    @Test
    fun `active paired device allows heartbeat and reuses stable id and credential`() {
        val vault = InMemoryCredentialVault()
        val coordinator = DeviceLifecycleCoordinator(vault)

        val prep = coordinator.prepareRegistration("owner_1", deliberateUserAction = false)
        assertTrue(prep is RegistrationPrepResult.Proceed)
        val deviceId = (prep as RegistrationPrepResult.Proceed).deviceId

        vault.storeDeviceCredential("owner_1", deviceId, "dc_secret_v1")
        assertTrue(coordinator.shouldRunHeartbeat("owner_1"))
        assertEquals("dc_secret_v1", vault.readCredentialForTransport("owner_1", deviceId))
    }

    @Test
    fun `revocation wipes credential, halts heartbeats, and blocks silent re-registration`() {
        val vault = InMemoryCredentialVault()
        val coordinator = DeviceLifecycleCoordinator(vault)

        val initialId = vault.getOrCreateDeviceId("owner_1")
        vault.storeDeviceCredential("owner_1", initialId, "dc_secret_v1")

        coordinator.handleDeviceRevoked("owner_1", initialId)

        assertTrue(coordinator.isDeviceRevoked("owner_1"))
        assertFalse(coordinator.shouldRunHeartbeat("owner_1"))
        assertNull(vault.currentDeviceId("owner_1"))
        assertNull(vault.readCredentialForTransport("owner_1", initialId))

        // Background or non-deliberate registration MUST NOT silently reuse revoked deviceId or auto-register
        val silentAttempt = coordinator.prepareRegistration("owner_1", deliberateUserAction = false)
        assertTrue(silentAttempt is RegistrationPrepResult.BlockedRevokedRequiresDeliberateAction)
    }

    @Test
    fun `deliberate re-registration mints fresh deviceId and resumes lifecycle`() {
        val vault = InMemoryCredentialVault()
        val coordinator = DeviceLifecycleCoordinator(vault)

        val revokedId = vault.getOrCreateDeviceId("owner_1")
        vault.storeDeviceCredential("owner_1", revokedId, "dc_old")
        coordinator.handleDeviceRevoked("owner_1", revokedId)

        val reReg = coordinator.prepareRegistration("owner_1", deliberateUserAction = true)
        assertTrue(reReg is RegistrationPrepResult.Proceed)
        val proceed = reReg as RegistrationPrepResult.Proceed
        assertNotEquals(revokedId, proceed.deviceId)
        assertNull(proceed.existingCredential)

        vault.storeDeviceCredential("owner_1", proceed.deviceId, "dc_new")
        assertFalse(coordinator.isDeviceRevoked("owner_1"))
        assertTrue(coordinator.shouldRunHeartbeat("owner_1"))
    }

    @Test
    fun `remote revocation observed in overview clears local credential immediately`() {
        val vault = InMemoryCredentialVault()
        val coordinator = DeviceLifecycleCoordinator(vault)

        val localId = vault.getOrCreateDeviceId("owner_1")
        vault.storeDeviceCredential("owner_1", localId, "dc_active")

        val devices = listOf(
            RegisteredDeviceRecord(
                deviceId = localId,
                ownerId = "owner_1",
                deviceType = "android",
                displayName = "Pixel 9",
                appVersion = "1.9.0",
                capabilities = listOf("ui.control"),
                status = "revoked",
                online = false,
                lastSeenAtMs = 1700000000000L,
                credentialVersion = 2,
                hasCredential = false
            )
        )

        val detected = coordinator.reconcileOverview("owner_1", devices)
        assertTrue(detected)
        assertFalse(coordinator.shouldRunHeartbeat("owner_1"))
        assertNull(vault.readCredentialForTransport("owner_1", localId))
    }
}
