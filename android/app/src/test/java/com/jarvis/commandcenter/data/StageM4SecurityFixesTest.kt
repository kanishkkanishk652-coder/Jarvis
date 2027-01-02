package com.jarvis.commandcenter.data

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StageM4SecurityFixesTest {

    @Test
    fun `validateOwnerMediaStoragePath accepts valid owner originals and derivatives paths`() {
        val orig = AccountLifecycleRules.validateOwnerMediaStoragePath(
            uid = "user_alpha",
            rawPath = "users/user_alpha/media/originals/media-1/clip.mp4"
        )
        val deriv = AccountLifecycleRules.validateOwnerMediaStoragePath(
            uid = "user_alpha",
            rawPath = "users/user_alpha/media/derivatives/media-1/converted/media-2/out.mp4"
        )
        assertEquals("users/user_alpha/media/originals/media-1/clip.mp4", orig)
        assertEquals("users/user_alpha/media/derivatives/media-1/converted/media-2/out.mp4", deriv)
    }

    @Test
    fun `validateOwnerMediaStoragePath rejects foreign UID traversal or external URLs`() {
        assertNull(
            AccountLifecycleRules.validateOwnerMediaStoragePath(
                uid = "user_alpha",
                rawPath = "users/user_beta/media/originals/media-1/clip.mp4"
            )
        )
        assertNull(
            AccountLifecycleRules.validateOwnerMediaStoragePath(
                uid = "user_alpha",
                rawPath = "users/user_alpha/media/../secrets/token.txt"
            )
        )
        assertNull(
            AccountLifecycleRules.validateOwnerMediaStoragePath(
                uid = "user_alpha",
                rawPath = "users/user_alpha/settings/profile.json"
            )
        )
        assertNull(
            AccountLifecycleRules.validateOwnerMediaStoragePath(
                uid = "user_alpha",
                rawPath = "https://example.com/users/user_alpha/media/originals/clip.mp4"
            )
        )
        assertNull(
            AccountLifecycleRules.validateOwnerMediaStoragePath(
                uid = "user_alpha",
                rawPath = "/users/user_alpha/media/originals/clip.mp4"
            )
        )
        assertNull(
            AccountLifecycleRules.validateOwnerMediaStoragePath(
                uid = "user_alpha",
                rawPath = "users\\user_alpha\\media\\originals\\clip.mp4"
            )
        )
        assertNull(AccountLifecycleRules.validateOwnerMediaStoragePath("user_alpha", "   "))
        assertNull(AccountLifecycleRules.validateOwnerMediaStoragePath(" ", "users/user_alpha/media/a.mp4"))
    }
}
