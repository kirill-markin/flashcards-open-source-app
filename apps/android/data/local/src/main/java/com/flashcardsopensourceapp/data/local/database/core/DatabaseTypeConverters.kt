package com.flashcardsopensourceapp.data.local.database.core

import androidx.room.TypeConverter
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.scheduling.FsrsCardState
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating

class DatabaseTypeConverters {
    @TypeConverter
    fun fromCardStatus(value: CardStatus): String {
        return value.wireValue
    }

    @TypeConverter
    fun toCardStatus(value: String): CardStatus {
        return requireNotNull(CardStatus.entries.firstOrNull { status -> status.wireValue == value }) {
            "Unknown persisted card status '$value'."
        }
    }

    @TypeConverter
    fun fromReviewRating(value: ReviewRating): String {
        return value.name
    }

    @TypeConverter
    fun toReviewRating(value: String): ReviewRating {
        return ReviewRating.valueOf(value)
    }

    @TypeConverter
    fun fromFsrsCardState(value: FsrsCardState): String {
        return value.name
    }

    @TypeConverter
    fun toFsrsCardState(value: String): FsrsCardState {
        return FsrsCardState.valueOf(value)
    }
}
