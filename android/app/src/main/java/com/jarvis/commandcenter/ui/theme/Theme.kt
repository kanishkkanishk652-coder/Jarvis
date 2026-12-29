package com.jarvis.commandcenter.ui.theme

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

object JarvisColors {
    val BgCanvas = Color(0xFF141312)
    val SurfaceLowest = Color(0xFF191716)
    val SurfaceCard = Color(0xFF1D1B1A)
    val SurfaceHigh = Color(0xFF282524)
    val PrimaryGold = Color(0xFFFFD165)
    val OnPrimaryGold = Color(0xFF291C00)
    val SecondaryTeal = Color(0xFF4FDBC8)
    val TertiaryIce = Color(0xFFADDDFF)
    val ErrorRed = Color(0xFFFFB4AB)
    val TextPrimary = Color(0xFFEDE6DF)
    val TextMuted = Color(0xFFBEB5AC)
    val OutlineHairline = Color(0xFF423B34)
}

private val JarvisColorScheme = darkColorScheme(
    primary = JarvisColors.PrimaryGold,
    onPrimary = JarvisColors.OnPrimaryGold,
    secondary = JarvisColors.SecondaryTeal,
    onSecondary = Color(0xFF00201C),
    tertiary = JarvisColors.TertiaryIce,
    onTertiary = Color(0xFF001E2E),
    background = JarvisColors.BgCanvas,
    onBackground = JarvisColors.TextPrimary,
    surface = JarvisColors.SurfaceCard,
    onSurface = JarvisColors.TextPrimary,
    surfaceVariant = JarvisColors.SurfaceHigh,
    onSurfaceVariant = JarvisColors.TextMuted,
    outline = JarvisColors.OutlineHairline,
    error = JarvisColors.ErrorRed,
    onError = Color(0xFF690005)
)

private val JarvisTypography = Typography(
    headlineSmall = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 20.sp,
        lineHeight = 26.sp,
        color = JarvisColors.TextPrimary
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 15.sp,
        lineHeight = 22.sp,
        color = JarvisColors.TextPrimary
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        color = JarvisColors.TextPrimary
    ),
    labelMedium = TextStyle(
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.Medium,
        fontSize = 11.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.4.sp,
        color = JarvisColors.TextMuted
    )
)

@Composable
fun JarvisSmokedBronzeTheme(content: @Composable () -> Unit) {
    MaterialTheme(
        colorScheme = JarvisColorScheme,
        typography = JarvisTypography,
        content = content
    )
}
