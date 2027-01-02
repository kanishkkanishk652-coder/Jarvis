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
    val BgCanvas = Color(0xFF0A1113)
    val SurfaceLowest = Color(0xFF0F181B)
    val SurfaceCard = Color(0xFF142125)
    val SurfaceHigh = Color(0xFF1B2C31)
    val PrimaryGold = Color(0xFF4FD1C5)
    val OnPrimaryGold = Color(0xFF042422)
    val SecondaryTeal = Color(0xFFF6AD55)
    val TertiaryIce = Color(0xFF90CDF4)
    val ErrorRed = Color(0xFFFFB4AB)
    val TextPrimary = Color(0xFFE6F1F3)
    val TextMuted = Color(0xFF9BB4BC)
    val OutlineHairline = Color(0xFF263B42)
}

private val JarvisColorScheme = darkColorScheme(
    primary = JarvisColors.PrimaryGold,
    onPrimary = JarvisColors.OnPrimaryGold,
    secondary = JarvisColors.SecondaryTeal,
    onSecondary = Color(0xFF331D00),
    tertiary = JarvisColors.TertiaryIce,
    onTertiary = Color(0xFF00243C),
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
        fontSize = 22.sp,
        lineHeight = 28.sp,
        color = JarvisColors.TextPrimary
    ),
    titleMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.sp,
        lineHeight = 22.sp,
        color = JarvisColors.TextPrimary
    ),
    bodyMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontSize = 14.sp,
        lineHeight = 21.sp,
        color = JarvisColors.TextPrimary
    ),
    labelMedium = TextStyle(
        fontFamily = FontFamily.SansSerif,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.2.sp,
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
