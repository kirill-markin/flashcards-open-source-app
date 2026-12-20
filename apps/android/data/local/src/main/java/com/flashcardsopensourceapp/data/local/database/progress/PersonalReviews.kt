package com.flashcardsopensourceapp.data.local.database.progress

import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import com.flashcardsopensourceapp.data.local.database.entities.ReviewModeSyncStateEntity
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating

// Shared history has no reviewer ID. Only a local submission or the owner's stack proves ownership.
@Entity(
    tableName = "progress_personal_reviews", primaryKeys = ["ownerKey", "workspaceId", "actionId"],
    indices = [Index("ownerKey", "workspaceId", "localDate"), Index("ownerKey", "workspaceId", "throughSequence")],
    foreignKeys = [ForeignKey(
        entity = ReviewModeSyncStateEntity::class, parentColumns = ["ownerKey", "workspaceId"],
        childColumns = ["ownerKey", "workspaceId"], onDelete = ForeignKey.CASCADE
    )]
)
data class PersonalReview(
    val ownerKey: String,
    val workspaceId: String,
    val actionId: String,
    val reviewedAtMillis: Long,
    val localDate: String?,
    val rating: ReviewRating,
    val afterSequence: Long,
    val throughSequence: Long?,
    val dispatched: Boolean
)

data class CancelledAnswer(
    val workspaceId: String,
    val actionId: String,
    val sequenceId: Long?,
    val afterCancellation: Long,
    val dispatched: Boolean,
    val localDate: String?,
    val reviewRating: ReviewRating?,
    val throughSequence: Long?,
    val practiceCardId: String?,
    val isPractice: Boolean
)

data class PersonalReviewDay(
    val localDate: String,
    val afterSequence: Long,
    val throughSequence: Long
)
