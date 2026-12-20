package com.flashcardsopensourceapp.data.local.database.entities

import androidx.room.ColumnInfo
import androidx.room.Entity
import androidx.room.ForeignKey
import androidx.room.Index
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings

internal fun reviewModeOwnerKey(settings: CloudSettings, apiBaseUrl: String): String {
    val userId = settings.linkedUserId
    require(apiBaseUrl.isNotBlank()) { "Review data needs a server scope." }
    if (userId != null) {
        require(userId.isNotBlank()) { "Review data needs a non-empty account ID." }
        return "$apiBaseUrl:user:$userId"
    }
    require(settings.cloudState != CloudAccountState.LINKED && settings.installationId.isNotBlank()) {
        "Cannot identify the owner of local review data."
    }
    return "$apiBaseUrl:installation:${settings.installationId}"
}

@Entity(
    tableName = "review_mode_sync_state",
    primaryKeys = ["ownerKey", "workspaceId"],
    foreignKeys = [
        ForeignKey(
            entity = WorkspaceEntity::class,
            parentColumns = ["workspaceId"],
            childColumns = ["workspaceId"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [Index("workspaceId")]
)
data class ReviewModeSyncStateEntity(
    val ownerKey: String,
    val workspaceId: String,
    @ColumnInfo(defaultValue = "0") val lastPracticeSequenceId: Long,
    @ColumnInfo(defaultValue = "0") val hasHydratedPracticeHistory: Boolean,
    val reviewDeferralsSnapshotHotChangeId: Long?,
    @ColumnInfo(defaultValue = "0") val deferralRevision: Long,
    @ColumnInfo(defaultValue = "0") val practiceRevision: Long
)

@Entity(
    tableName = "review_deferrals",
    primaryKeys = ["ownerKey", "workspaceId", "cardId"],
    foreignKeys = [
        ForeignKey(
            entity = ReviewModeSyncStateEntity::class,
            parentColumns = ["ownerKey", "workspaceId"],
            childColumns = ["ownerKey", "workspaceId"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [
        Index(value = ["ownerKey", "workspaceId", "deferralId"], unique = true),
        Index(value = ["ownerKey", "workspaceId", "deletedAtMillis", "deferredUntilMillis", "cardId"])
    ]
)
data class ReviewDeferralEntity(
    val ownerKey: String,
    val workspaceId: String,
    val cardId: String,
    val deferralId: String?,
    val deferredUntilMillis: Long?,
    val clientUpdatedAtMillis: Long,
    val lastModifiedByReplicaId: String,
    val lastOperationId: String,
    val fsrsLastReviewedAtMillis: Long?,
    val maintenanceRevision: Long?,
    val deletedAtMillis: Long?
) {
    init {
        require(deletedAtMillis != null || deferredUntilMillis != null) { "A live deferral needs a deadline." }
    }
}

@Entity(
    tableName = "practice_answers",
    primaryKeys = ["ownerKey", "workspaceId", "attemptId"],
    foreignKeys = [
        ForeignKey(
            entity = ReviewModeSyncStateEntity::class,
            parentColumns = ["ownerKey", "workspaceId"],
            childColumns = ["ownerKey", "workspaceId"],
            onDelete = ForeignKey.CASCADE
        )
    ],
    indices = [
        Index(value = ["ownerKey", "workspaceId", "practiceSequenceId"], unique = true),
        Index(value = ["ownerKey", "workspaceId", "localDate", "answeredAtMillis", "attemptId"]),
        Index(value = ["ownerKey", "workspaceId", "cardId", "answeredAtMillis", "attemptId"])
    ]
)
data class PracticeAnswerEntity(
    val ownerKey: String,
    val workspaceId: String,
    val attemptId: String,
    val cardId: String,
    val sessionId: String,
    val rating: Int,
    val answeredAtMillis: Long,
    val timeZone: String,
    val localDate: String,
    val answeredAtServerIso: String?,
    val practiceSequenceId: Long?,
    val progressAfterSequence: Long?,
    val delaySeconds: Int,
    val shownEarly: Boolean
) {
    init {
        require(rating in 0..3) { "Practice rating must be in 0..3, got $rating." }
        require(delaySeconds > 0) { "Practice delay must be positive, got $delaySeconds." }
        require(practiceSequenceId == null || practiceSequenceId > 0) { "Invalid practice sequence $practiceSequenceId." }
    }
}
