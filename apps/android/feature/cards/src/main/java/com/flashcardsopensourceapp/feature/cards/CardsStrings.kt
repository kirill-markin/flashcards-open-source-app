package com.flashcardsopensourceapp.feature.cards

import android.content.Context
import android.content.res.Resources
import com.flashcardsopensourceapp.core.ui.R as CoreUiR
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import java.text.NumberFormat
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

data class CardsTextProvider(
    val cardsUpdatedOnAnotherDeviceMessage: String,
    val newCardTitle: String,
    val editCardTitle: String,
    val enterTagBeforeAdding: String,
    val frontTextRequired: String,
    val backTextRequired: String,
    val imageReferenceMissing: String,
    val cardUnavailable: String,
    val writesBlocked: String
)

fun cardsTextProvider(context: Context): CardsTextProvider {
    return CardsTextProvider(
        cardsUpdatedOnAnotherDeviceMessage = context.getString(R.string.cards_updated_on_another_device),
        newCardTitle = context.getString(R.string.cards_new_card_title),
        editCardTitle = context.getString(R.string.cards_edit_card_title),
        enterTagBeforeAdding = context.getString(R.string.cards_enter_tag_before_adding),
        frontTextRequired = context.getString(R.string.cards_front_text_required),
        backTextRequired = context.getString(R.string.cards_back_text_required),
        imageReferenceMissing = context.getString(R.string.cards_editor_image_reference_missing),
        cardUnavailable = context.getString(R.string.cards_editor_card_unavailable),
        writesBlocked = context.getString(R.string.cards_editor_writes_blocked)
    )
}

fun formatCardsTextPreview(resources: Resources, text: String): String {
    val trimmedText = text.trim()

    if (trimmedText.isEmpty()) {
        return resources.getString(R.string.cards_text_preview_placeholder)
    }

    return trimmedText
        .split('\n')
        .joinToString(separator = " ")
}

fun formatCardsTagSelectionSummary(resources: Resources, tags: List<String>): String {
    if (tags.isEmpty()) {
        return resources.getString(R.string.cards_no_tags_selected)
    }

    return tags.joinToString(separator = ", ")
}

fun formatCardsTagsLabel(resources: Resources, tags: List<String>): String {
    return if (tags.isEmpty()) {
        resources.getString(R.string.cards_no_tags_label)
    } else {
        tags.joinToString(separator = ", ")
    }
}

fun formatCardsDueLabel(resources: Resources, dueAtMillis: Long?): String {
    if (dueAtMillis == null) {
        return resources.getString(R.string.cards_due_new)
    }

    val locale = resources.configuration.locales[0] ?: Locale.getDefault()
    return DateTimeFormatter
        .ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
        .withLocale(locale)
        .format(Instant.ofEpochMilli(dueAtMillis).atZone(ZoneId.systemDefault()))
}

fun formatCardsCount(resources: Resources, count: Int): String {
    val locale = resources.configuration.locales[0] ?: Locale.getDefault()
    return NumberFormat.getIntegerInstance(locale).format(count)
}

internal fun formatCardStatus(resources: Resources, status: CardStatus): String {
    return resources.getString(
        when (status) {
            CardStatus.ACTIVE -> CoreUiR.string.card_review_status_active
            CardStatus.SUSPENDED -> CoreUiR.string.card_review_status_suspended
        }
    )
}

fun formatCardsMetadataSummary(resources: Resources, card: CardSummary): String {
    return listOf(
        formatCardsTagsLabel(resources = resources, tags = card.tags),
        formatCardsDueLabel(resources = resources, dueAtMillis = card.dueAtMillis),
        formatCardStatus(resources = resources, status = card.status)
    ).joinToString(separator = " | ")
}

fun formatCardsFilterSummary(resources: Resources, filter: CardFilter): String {
    val parts = buildList {
        if (filter.tags.isNotEmpty()) {
            add(
                resources.getString(
                    R.string.cards_filter_summary_tags,
                    filter.tags.joinToString(separator = ", ")
                )
            )
        }
    }

    return parts.joinToString(separator = " • ")
}
