package com.flashcardsopensourceapp.feature.settings

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.size
import androidx.compose.material3.Badge
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsStyleEntryPoint
import com.flashcardsopensourceapp.core.ui.theme.FlashcardsAppearance
import com.flashcardsopensourceapp.core.ui.theme.LocalFlashcardsAppearance
import java.text.NumberFormat

@Composable
fun SettingsAttentionBadge(count: Int) {
    val locale = LocalConfiguration.current.locales[0]
    val formatter = remember(locale) { NumberFormat.getIntegerInstance(locale) }
    Badge(
        containerColor = MaterialTheme.colorScheme.error,
        contentColor = MaterialTheme.colorScheme.onError
    ) {
        Text(text = formatter.format(count))
    }
}

internal enum class StyleMarker { NONE, PREMIUM, CROWN, CHANGED }

internal fun SettingsStyleUiState.marker(field: AnalyticsStyleEntryPoint): StyleMarker = when {
    !isFree -> StyleMarker.NONE
    field in changed -> StyleMarker.CHANGED
    else -> StyleMarker.CROWN
}

internal fun SettingsStyleUiState.optionMarker(
    field: AnalyticsStyleEntryPoint,
    isDefault: Boolean,
    selected: Boolean
): StyleMarker = when {
    !isFree || isDefault -> StyleMarker.NONE
    selected -> marker(field)
    else -> StyleMarker.CROWN
}

@Composable
internal fun StyleLabel(title: String, marker: StyleMarker) {
    if (marker == StyleMarker.NONE) {
        Text(title)
        return
    }
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(title, modifier = Modifier.weight(1f, fill = marker == StyleMarker.CHANGED))
        if (marker == StyleMarker.CHANGED) {
            val description = stringResource(R.string.settings_style_preview_changed_content_description)
            Box(Modifier.align(Alignment.Top).clearAndSetSemantics { contentDescription = description }) {
                SettingsAttentionBadge(count = 1)
            }
        } else {
            PremiumCrown(size = if (marker == StyleMarker.PREMIUM) 20.dp else 16.dp)
        }
    }
}

@Composable
private fun PremiumCrown(size: Dp) {
    val tint = when (LocalFlashcardsAppearance.current) {
        FlashcardsAppearance.DARK -> Color(0xFFFFD047)
        FlashcardsAppearance.LIGHT -> Color(0xFFB47B00)
    }
    val description = stringResource(R.string.settings_premium_available_content_description)
    Canvas(Modifier.size(size).clearAndSetSemantics { contentDescription = description }) {
        val side = this.size.width
        drawPath(
            path = Path().apply {
                moveTo(0f, side * 0.22f)
                lineTo(side * 0.29f, side * 0.45f)
                lineTo(side * 0.50f, side * 0.08f)
                lineTo(side * 0.71f, side * 0.45f)
                lineTo(side, side * 0.22f)
                lineTo(side * 0.87f, side * 0.88f)
                lineTo(side * 0.13f, side * 0.88f)
                close()
            },
            color = tint
        )
    }
}
