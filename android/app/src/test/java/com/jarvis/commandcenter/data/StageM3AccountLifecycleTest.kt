package com.jarvis.commandcenter.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StageM3AccountLifecycleTest {

    @Test
    fun emailAndPasswordValidationRejectsBadInputs() {
        assertNotNull(AccountLifecycleRules.validateEmail(""))
        assertNotNull(AccountLifecycleRules.validateEmail("not-an-email"))
        assertNull(AccountLifecycleRules.validateEmail("user@example.com"))

        assertNotNull(AccountLifecycleRules.validateSignIn("user@example.com", "12345"))
        assertNull(AccountLifecycleRules.validateSignIn("user@example.com", "123456"))

        assertNotNull(AccountLifecycleRules.validateSignUp("user@example.com", "secret1", "secret2"))
        assertNull(AccountLifecycleRules.validateSignUp("user@example.com", "secret1", "secret1"))
    }

    @Test
    fun unverifiedEmailBlocksWorkspaceAccess() {
        val unverified = AuthUserProfile(
            uid = "u1",
            displayName = "Test User",
            email = "test@example.com",
            emailVerified = false,
            providerIds = listOf("password")
        )
        val verified = unverified.copy(emailVerified = true)

        assertFalse(AccountLifecycleRules.isWorkspaceAccessAllowed(null))
        assertFalse(AccountLifecycleRules.isWorkspaceAccessAllowed(unverified))
        assertTrue(AccountLifecycleRules.isWorkspaceAccessAllowed(verified))
    }

    @Test
    fun passwordResetSuppressesMissingUserErrorsForNonEnumeration() {
        assertTrue(AccountLifecycleRules.shouldSuppressPasswordResetError("ERROR_USER_NOT_FOUND"))
        assertTrue(AccountLifecycleRules.shouldSuppressPasswordResetError("FirebaseAuthInvalidUserException"))
        assertFalse(AccountLifecycleRules.shouldSuppressPasswordResetError("ERROR_NETWORK_REQUEST_FAILED"))
    }

    @Test
    fun accountDeletionEnforcesPlatformOwnerProtectionConfirmationAndReauth() {
        assertNotNull(
            AccountLifecycleRules.canProceedWithAccountDeletion(
                isPlatformOwner = true,
                confirmPhrase = "DELETE",
                reauthMethod = "google",
                password = null
            )
        )
        assertNotNull(
            AccountLifecycleRules.canProceedWithAccountDeletion(
                isPlatformOwner = false,
                confirmPhrase = "delete",
                reauthMethod = "google",
                password = null
            )
        )
        assertNotNull(
            AccountLifecycleRules.canProceedWithAccountDeletion(
                isPlatformOwner = false,
                confirmPhrase = "DELETE",
                reauthMethod = "password",
                password = ""
            )
        )
        assertNull(
            AccountLifecycleRules.canProceedWithAccountDeletion(
                isPlatformOwner = false,
                confirmPhrase = "DELETE",
                reauthMethod = "password",
                password = "current-password"
            )
        )
    }

    @Test
    fun firebaseAuthDeletionRequiresServerAndFirestoreCleanupAndAllowsRetryOnFailure() {
        assertFalse(AccountLifecycleRules.shouldDeleteFirebaseAuthUser(serverCleanupOk = false, firestoreCleanupOk = true))
        assertFalse(AccountLifecycleRules.shouldDeleteFirebaseAuthUser(serverCleanupOk = true, firestoreCleanupOk = false))
        assertTrue(AccountLifecycleRules.shouldDeleteFirebaseAuthUser(serverCleanupOk = true, firestoreCleanupOk = true))

        assertTrue(AccountLifecycleRules.shouldAllowDeletionRetry(serverCleanupOk = false, firestoreCleanupOk = false, authDeleteOk = false))
        assertTrue(AccountLifecycleRules.shouldAllowDeletionRetry(serverCleanupOk = true, firestoreCleanupOk = false, authDeleteOk = false))
        assertTrue(AccountLifecycleRules.shouldAllowDeletionRetry(serverCleanupOk = true, firestoreCleanupOk = true, authDeleteOk = false))
        assertFalse(AccountLifecycleRules.shouldAllowDeletionRetry(serverCleanupOk = true, firestoreCleanupOk = true, authDeleteOk = true))
    }
}
