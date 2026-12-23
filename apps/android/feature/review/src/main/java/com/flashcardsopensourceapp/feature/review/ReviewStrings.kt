package com.flashcardsopensourceapp.feature.review

import android.content.Context
import android.content.res.Resources
import android.icu.text.ListFormatter
import android.os.Build
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewMode
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewIntervalDescription
import com.flashcardsopensourceapp.data.local.model.review.StudyRejectionReason
import com.flashcardsopensourceapp.data.local.notifications.StrictReminderTimeOffset
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

internal val AnalyticsReviewMode.titleResource: Int
    get() = when (this) {
        AnalyticsReviewMode.REVIEW -> R.string.review_title
        AnalyticsReviewMode.PRACTICE -> R.string.review_practice_title
    }

internal val AnalyticsReviewMode.descriptionResource: Int
    get() = when (this) {
        AnalyticsReviewMode.REVIEW -> R.string.review_mode_review_description
        AnalyticsReviewMode.PRACTICE -> R.string.review_mode_practice_description
    }

class ReviewTextProvider(
    private val resources: Resources
) {
    val loadingLabel: String
        get() = resources.getString(R.string.review_loading)

    val reviewUpdatedOnAnotherDeviceMessage: String
        get() = resources.getString(R.string.review_updated_on_another_device)

    val studySyncUnsupported: String
        get() = resources.getString(R.string.study_sync_unsupported)

    fun studySyncRejected(reason: StudyRejectionReason): String = when (reason) {
        StudyRejectionReason.UNDO_CONFLICT -> reviewUndoConflict
        StudyRejectionReason.CLOCK_AHEAD -> resources.getString(R.string.study_sync_clock_ahead)
        StudyRejectionReason.OTHER -> resources.getString(R.string.study_sync_rejected)
    }

    val reviewUndoConflict: String
        get() = resources.getString(R.string.review_undo_conflict)

    val reviewUndoFailed: String
        get() = resources.getString(R.string.review_undo_failed)

    val reviewFilterUnavailable: String
        get() = resources.getString(R.string.review_filter_unavailable)

    val reviewCardChanged: String
        get() = resources.getString(R.string.review_card_changed)

    val studySyncPending: String
        get() = resources.getString(R.string.study_sync_pending)

    val technicalErrorTitle: String
        get() = resources.getString(R.string.review_technical_error_title)

    val reviewCouldNotBeSaved: String
        get() = resources.getString(R.string.review_could_not_be_saved)

    val reviewQueueCouldNotBeLoaded: String
        get() = resources.getString(R.string.review_queue_could_not_be_loaded)

    val speechUnavailableMessage: String
        get() = resources.getString(R.string.review_speech_unavailable)

    val notificationFallbackFrontText: String
        get() = resources.getString(R.string.review_notification_fallback_front_text)

    fun strictReminderBody(timeOffset: StrictReminderTimeOffset): String {
        return when (timeOffset) {
            StrictReminderTimeOffset.FOUR_HOURS -> {
                resources.getString(R.string.review_strict_reminder_body_4h)
            }

            StrictReminderTimeOffset.THREE_HOURS -> {
                resources.getString(R.string.review_strict_reminder_body_3h)
            }

            StrictReminderTimeOffset.TWO_HOURS -> {
                resources.getString(R.string.review_strict_reminder_body_2h)
            }
        }
    }

    fun allCardsTitle(): String = resources.getString(R.string.review_all_cards)

    fun emptyBackTextPlaceholder(): String = resources.getString(R.string.review_no_back_text)

    fun laterSectionTitle(): String = resources.getString(R.string.review_later_section)

    fun intervalDescription(intervalDescription: ReviewIntervalDescription): String {
        return when (intervalDescription) {
            ReviewIntervalDescription.Now -> resources.getString(R.string.review_interval_now)
            ReviewIntervalDescription.LessThanOneMinute -> {
                resources.getString(R.string.review_interval_less_than_one_minute)
            }

            is ReviewIntervalDescription.Minutes -> resources.getString(
                R.string.review_interval_minutes_label,
                intervalDescription.count
            )

            is ReviewIntervalDescription.Hours -> resources.getQuantityString(
                R.plurals.review_interval_hours,
                intervalDescription.count,
                intervalDescription.count
            )

            is ReviewIntervalDescription.Days -> resources.getQuantityString(
                R.plurals.review_interval_days,
                intervalDescription.count,
                intervalDescription.count
            )
        }
    }

    fun tagsLabel(tags: List<String>): String {
        return if (tags.isEmpty()) {
            resources.getString(R.string.review_no_tags_label)
        } else {
            tags.joinToString(separator = ", ")
        }
    }

    fun dueLabel(dueAtMillis: Long?): String {
        if (dueAtMillis == null) {
            return resources.getString(R.string.review_due_new)
        }

        val locale = resources.configuration.locales[0] ?: Locale.getDefault()
        return DateTimeFormatter
            .ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
            .withLocale(locale)
            .format(Instant.ofEpochMilli(dueAtMillis).atZone(ZoneId.systemDefault()))
    }

    /** [deckTitle] is the resolved deck's name, used only for a deck filter. */
    fun filterTitle(
        selectedFilter: ReviewFilter,
        deckTitle: String
    ): String {
        return when (selectedFilter) {
            ReviewFilter.AllCards -> allCardsTitle()
            is ReviewFilter.CatalogImport -> selectedFilter.title
            is ReviewFilter.Deck -> deckTitle

            is ReviewFilter.Tags -> when (selectedFilter.tags.size) {
                0 -> resources.getString(R.string.review_no_tags_label)
                1 -> selectedFilter.tags.single()
                else -> resources.getQuantityString(
                    R.plurals.review_filter_tag_count,
                    selectedFilter.tags.size,
                    selectedFilter.tags.size
                )
            }
        }
    }
}

fun reviewTextProvider(context: Context): ReviewTextProvider {
    return ReviewTextProvider(resources = context.resources)
}

/**
 * A tags filter matches cards with any of its tags, so its label joins their names with "or".
 */
internal fun reviewFilterScopeLabel(
    selectedFilter: ReviewFilter,
    selectedFilterTitle: String,
    locale: Locale
): String {
    if (selectedFilter !is ReviewFilter.Tags || selectedFilter.tags.isEmpty()) {
        return selectedFilterTitle
    }

    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        return ListFormatter.getInstance(locale, ListFormatter.Type.OR, ListFormatter.Width.WIDE)
            .format(selectedFilter.tags)
    }

    return selectedFilter.tags.joinToString(separator = ", ")
}
