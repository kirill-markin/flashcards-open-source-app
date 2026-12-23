package com.flashcardsopensourceapp.core.ui.theme

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialExpressiveTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ProvidableCompositionLocal
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver
import androidx.compose.ui.graphics.toArgb
import androidx.core.graphics.ColorUtils

enum class FlashcardsAppearance {
    DARK,
    LIGHT
}

/** The appearance of the enclosing [FlashcardsTheme], for colors that differ between Dark and Light. */
val LocalFlashcardsAppearance: ProvidableCompositionLocal<FlashcardsAppearance> = staticCompositionLocalOf {
    error("LocalFlashcardsAppearance is read outside FlashcardsTheme.")
}

val FlashcardsDarkColorScheme = darkColorScheme(
    primary = FlashcardsOrange,
    onPrimary = Color.Black,
    secondary = FlashcardsOrange,
    tertiary = FlashcardsOrange,
    background = FlashcardsBackground,
    onBackground = FlashcardsOnSurface,
    surface = FlashcardsSurface,
    onSurface = FlashcardsOnSurface,
    surfaceVariant = FlashcardsSurfaceVariant,
    onSurfaceVariant = FlashcardsOnSurfaceVariant
)

private val graphiteBackground = Color(0xFF141311)
private val graphiteOnSurface = Color(0xFFF6F1EC)
private val graphiteHigh = Color(0xFF302E2B)
private val graphiteHighest = Color(0xFF3D3A36)
private val graphiteOutline = Color(0xFF938E88)

private val flashcardsAppDarkColorScheme = FlashcardsDarkColorScheme.copy(
    secondary = Color(0xFFFFB48B),
    primaryContainer = Color(0xFF602F16),
    onPrimaryContainer = Color(0xFFFFDACA),
    secondaryContainer = Color(0xFF56311E),
    onSecondaryContainer = Color(0xFFFFD9C6),
    background = graphiteBackground,
    onBackground = graphiteOnSurface,
    surface = graphiteBackground,
    onSurface = graphiteOnSurface,
    surfaceVariant = graphiteHigh,
    onSurfaceVariant = Color(0xFFC9C4BD),
    surfaceTint = graphiteOutline,
    inverseSurface = graphiteOnSurface,
    inverseOnSurface = graphiteBackground,
    surfaceBright = graphiteHighest,
    surfaceDim = graphiteBackground,
    surfaceContainerLowest = Color(0xFF100F0E),
    surfaceContainerLow = Color(0xFF1E1D1B),
    surfaceContainer = Color(0xFF252422),
    surfaceContainerHigh = graphiteHigh,
    surfaceContainerHighest = graphiteHighest,
    outline = graphiteOutline,
    outlineVariant = Color(0xFF4B4844)
)

private val FlashcardsLightColorScheme = lightColorScheme(
    primary = FlashcardsOrange,
    onPrimary = Color.Black,
    secondary = FlashcardsOrange,
    tertiary = FlashcardsOrange,
    // Primary, secondary and tertiary containers stay neutral gray instead of Material's default lavender and pink.
    primaryContainer = FlashcardsLightSecondaryContainer,
    onPrimaryContainer = FlashcardsLightOnSurface,
    secondaryContainer = FlashcardsLightSecondaryContainer,
    onSecondaryContainer = FlashcardsLightOnSurface,
    tertiaryContainer = FlashcardsLightSecondaryContainer,
    onTertiaryContainer = FlashcardsLightOnSurface,
    background = FlashcardsLightBackground,
    onBackground = FlashcardsLightOnSurface,
    surface = FlashcardsLightSurface,
    onSurface = FlashcardsLightOnSurface,
    surfaceVariant = FlashcardsLightSurfaceVariant,
    onSurfaceVariant = FlashcardsLightOnSurfaceVariant,
    outline = FlashcardsLightOutline,
    outlineVariant = FlashcardsLightOutlineVariant,
    inverseSurface = FlashcardsLightInverseSurface,
    inverseOnSurface = FlashcardsLightInverseOnSurface,
    surfaceBright = FlashcardsLightSurface,
    surfaceDim = FlashcardsLightSurfaceDim,
    // Cards sit on the gray background as white, like list rows; High and Highest stay gray for content inside them.
    surfaceContainerLowest = FlashcardsLightSurface,
    surfaceContainerLow = FlashcardsLightSurface,
    surfaceContainer = FlashcardsLightSurface,
    surfaceContainerHigh = FlashcardsLightSurfaceContainerHigh,
    surfaceContainerHighest = FlashcardsLightSurfaceContainerHighest
)

@Composable
fun FlashcardsTheme(content: @Composable () -> Unit) {
    FlashcardsTheme(
        appearance = FlashcardsAppearance.DARK,
        accentColor = FlashcardsOrange,
        accentTextOverrideArgb = null,
        content = content
    )
}

@Composable
fun FlashcardsTheme(
    appearance: FlashcardsAppearance,
    accentColor: Color,
    accentTextOverrideArgb: Int?,
    content: @Composable () -> Unit
) {
    val colorScheme: ColorScheme = remember(appearance, accentColor, accentTextOverrideArgb) {
        val baseScheme = when (appearance) {
            FlashcardsAppearance.DARK -> darkSchemeForAccent(accentColor = accentColor)
            FlashcardsAppearance.LIGHT -> FlashcardsLightColorScheme.copy(secondary = accentColor)
        }
        val onAccent = accentContentColor(accentColor, accentTextOverrideArgb)
        baseScheme.copy(
            primary = accentColor,
            onPrimary = onAccent,
            onSecondary = when (appearance) {
                FlashcardsAppearance.DARK -> accentContentColor(baseScheme.secondary, null)
                FlashcardsAppearance.LIGHT -> onAccent
            },
            tertiary = accentColor,
            onTertiary = onAccent
        )
    }
    CompositionLocalProvider(LocalFlashcardsAppearance provides appearance) {
        MaterialExpressiveTheme(
            colorScheme = colorScheme,
            typography = FlashcardsTypography,
            content = content
        )
    }
}

private fun darkSchemeForAccent(accentColor: Color): ColorScheme {
    val colorScheme = flashcardsAppDarkColorScheme
    if (accentColor == FlashcardsOrange) {
        return colorScheme
    }

    // Keep dark-theme labels readable even when the saved accent is black.
    return colorScheme.copy(
        secondary = accentColor.copy(alpha = 0.30f).compositeOver(colorScheme.onSurface),
        primaryContainer = accentColor.copy(alpha = 0.30f).compositeOver(colorScheme.surfaceContainer),
        onPrimaryContainer = colorScheme.onSurface,
        secondaryContainer = accentColor.copy(alpha = 0.16f).compositeOver(colorScheme.surfaceContainer),
        onSecondaryContainer = colorScheme.onSurface
    )
}

fun accentContentColor(fill: Color, overrideArgb: Int?): Color {
    if (overrideArgb != null) return Color(overrideArgb)
    val luminance = ColorUtils.calculateLuminance(fill.toArgb())
    return if ((luminance + 0.05) / 0.05 >= 1.05 / (luminance + 0.05)) Color.Black else Color.White
}
