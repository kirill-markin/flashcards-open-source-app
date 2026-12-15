package com.flashcardsopensourceapp.feature.settings.review

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.error
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.SavedStateHandle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewTimingControl
import com.flashcardsopensourceapp.data.local.model.sync.ReviewDelay
import com.flashcardsopensourceapp.data.local.model.sync.delay
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.ReviewTimingUiState
import com.flashcardsopensourceapp.feature.settings.SettingsScreenScaffold
import com.flashcardsopensourceapp.feature.settings.settingsScreenCardSpacing
import com.flashcardsopensourceapp.feature.settings.settingsScreenContentPadding
import java.text.DecimalFormatSymbols
import java.text.NumberFormat
import java.util.Locale

fun settingsReviewDurationFieldTag(control: AnalyticsReviewTimingControl): String =
    "${control.screen.wireValue}_${control.field}_field"

class ReviewDurationEdits(internal val drafts: SavedStateHandle) {
    internal val fields = mutableSetOf<() -> Boolean>()

    fun submitOnDeparture(): Boolean {
        var canLeave = true
        fields.forEach { submit -> if (!submit()) canLeave = false }
        return canLeave
    }
}

val LocalReviewDurationEdits = staticCompositionLocalOf<ReviewDurationEdits> {
    error("Review timing fields need their destination's edit scope.")
}

@Composable
internal fun ReviewTimingSettingsScreen(
    title: String,
    screenTag: String,
    uiState: ReviewTimingUiState?,
    onBack: () -> Unit,
    content: @Composable (ReviewTimingUiState) -> Unit
) {
    SettingsScreenScaffold(title = title, onBack = onBack, isBackEnabled = true) { innerPadding ->
        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.TopCenter) {
            if (uiState == null) {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
            } else {
                Column(
                    verticalArrangement = Arrangement.spacedBy(settingsScreenCardSpacing),
                    modifier = Modifier
                        .widthIn(max = 600.dp)
                        .fillMaxWidth()
                        .verticalScroll(rememberScrollState())
                        .padding(settingsScreenContentPadding(innerPadding))
                        .testTag(screenTag)
                ) {
                    key(uiState.status.owner) { content(uiState) }
                }
            }
        }
    }
}

@Composable
internal fun ReviewDurationField(
    state: ReviewTimingUiState,
    control: AnalyticsReviewTimingControl,
    label: String,
    focusRequester: FocusRequester,
    nextFocusRequester: FocusRequester?,
    onSubmit: (String, AnalyticsReviewTimingControl, Int?) -> Unit
) {
    val locale = LocalConfiguration.current.locales[0]
    val focusManager = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    val window = LocalWindowInfo.current
    val activityLifecycle = (LocalActivity.current as? LifecycleOwner)?.lifecycle
    val delay = control.delay
    val seconds = state.preferences.seconds(delay)
    val unitSeconds = if (delay == ReviewDelay.REVIEW_LATER) 3600 else 60
    val savedText = remember(locale, seconds, unitSeconds) { formatDuration(seconds, unitSeconds, locale) }
    val edits = LocalReviewDurationEdits.current
    val fieldKey = "reviewDuration:${state.status.owner}:${control.name}"
    val draftState = remember(edits, fieldKey) { edits.drafts.getMutableStateFlow<String?>(fieldKey, null) }
    val errorState = remember(edits, fieldKey) { edits.drafts.getMutableStateFlow<Int?>("$fieldKey:error", null) }
    val draft by draftState.collectAsState()
    val inputError by errorState.collectAsState()
    var focused by remember { mutableStateOf(false) }

    fun submit(): Boolean {
        val text = draftState.value ?: return true
        if (errorState.value != null) return false
        return when (val parsed = parseDuration(text, unitSeconds, locale)) {
            is DurationInput.Invalid -> {
                errorState.value = parsed.message
                onSubmit(state.status.owner, control, null)
                false
            }
            is DurationInput.Valid -> {
                draftState.value = null
                onSubmit(state.status.owner, control, parsed.seconds)
                true
            }
        }
    }

    DisposableEffect(edits, state.status.owner, control, locale) {
        // Show a new error once. Another Back can leave the draft with the invoking entry.
        val submitField = { errorState.value != null || submit() }
        edits.fields.add(submitField)
        onDispose { edits.fields.remove(submitField) }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        if (draft != null && inputError == null) focusRequester.requestFocus()
    }
    val message = when {
        inputError != null -> stringResource(requireNotNull(inputError))
        draft == null && state.status.rejected?.delays?.containsKey(delay) == true ->
            stringResource(R.string.settings_review_preferences_save_failed)
        else -> null
    }
    val clockText = remember(draft, seconds, unitSeconds, locale) {
        val clockSeconds = draft?.let { text ->
            when (val parsed = parseDuration(text, unitSeconds, locale)) {
                is DurationInput.Valid -> parsed.seconds
                is DurationInput.Invalid -> 0
            }
        } ?: seconds
        formatClockDuration(clockSeconds, unitSeconds, locale)
    }
    val edit = stringResource(R.string.settings_edit)
    Column(modifier = Modifier.fillMaxWidth()) {
        OutlinedTextField(
            value = draft ?: savedText,
            onValueChange = { text ->
                draftState.value = text
                errorState.value = null
            },
            label = { Text(label) },
            isError = message != null,
            supportingText = if (message == null) null else { { Text(message) } },
            singleLine = true,
            keyboardOptions = KeyboardOptions(
                keyboardType = KeyboardType.Decimal,
                imeAction = if (nextFocusRequester == null) ImeAction.Done else ImeAction.Next
            ),
            keyboardActions = KeyboardActions(
                onNext = { if (submit()) nextFocusRequester?.requestFocus() },
                onDone = { if (submit()) focusManager.clearFocus() }
            ),
            modifier = Modifier
                .fillMaxWidth()
                .testTag(settingsReviewDurationFieldTag(control))
                .semantics { if (message != null) error(message) }
                .focusRequester(focusRequester)
                .onFocusChanged { focus ->
                    if (focused && !focus.isFocused && window.isWindowFocused &&
                        activityLifecycle?.currentState == Lifecycle.State.RESUMED
                    ) {
                        submit()
                    }
                    focused = focus.isFocused
                }
        )
        // Decimal keyboards may lack a colon, even when correcting a clock value.
        TextButton(
            onClick = {
                draftState.value = clockText
                errorState.value = null
                focusRequester.requestFocus()
                keyboard?.show()
            },
            modifier = Modifier.testTag("${settingsReviewDurationFieldTag(control)}_clock")
        ) {
            Text(
                text = "$edit $clockText",
                modifier = Modifier.clearAndSetSemantics { contentDescription = "$edit $label $clockText" }
            )
        }
    }
}

private sealed interface DurationInput {
    data class Valid(val seconds: Int) : DurationInput
    data class Invalid(val message: Int) : DurationInput
}

private fun parseDuration(text: String, unitSeconds: Int, locale: Locale): DurationInput {
    val invalid = DurationInput.Invalid(R.string.settings_review_duration_invalid)
    val separator = DecimalFormatSymbols.getInstance(locale).decimalSeparator
    val normalized = buildString {
        for (char in text.trim()) {
            when {
                char.isDigit() -> append(char.digitToInt())
                char == separator || char == '.' -> append('.')
                char == ':' -> append(':')
                else -> return invalid
            }
        }
    }
    val seconds = if (':' in normalized) {
        val parts = normalized.split(':')
        val expectedParts = if (unitSeconds == 3600) 3 else 2
        if (parts.size != expectedParts || '.' in normalized || parts.first().isEmpty()) return invalid
        var value = parts.first().toBigDecimal()
        for (part in parts.drop(1)) {
            if (part.length != 2 || part.toInt() >= 60) return invalid
            value = value * 60.toBigDecimal() + part.toBigDecimal()
        }
        value
    } else {
        val amount = normalized.toBigDecimalOrNull() ?: return invalid
        amount * unitSeconds.toBigDecimal()
    }
    return when {
        seconds.signum() <= 0 -> invalid
        seconds > Int.MAX_VALUE.toBigDecimal() -> DurationInput.Invalid(R.string.settings_review_duration_too_long)
        seconds.stripTrailingZeros().scale() > 0 -> DurationInput.Invalid(R.string.settings_review_duration_precision_invalid)
        else -> DurationInput.Valid(seconds.intValueExact())
    }
}

private fun formatDuration(seconds: Int, unitSeconds: Int, locale: Locale): String {
    // One second, for example, has no finite decimal representation in minutes or hours.
    val amount = try {
        seconds.toBigDecimal().divide(unitSeconds.toBigDecimal())
    } catch (_: ArithmeticException) {
        return formatClockDuration(seconds, unitSeconds, locale)
    }
    return NumberFormat.getNumberInstance(locale).apply {
        isGroupingUsed = false
        maximumFractionDigits = amount.scale()
    }.format(amount)
}

private fun formatClockDuration(seconds: Int, unitSeconds: Int, locale: Locale): String {
    return if (unitSeconds == 3600) {
        String.format(locale, "%d:%02d:%02d", seconds / 3600, seconds / 60 % 60, seconds % 60)
    } else {
        String.format(locale, "%d:%02d", seconds / 60, seconds % 60)
    }
}
