package com.flashcardsopensourceapp.data.local.repository.review

import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.PendingGuestUpgradeState
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.AppLocalSettingsEntity
import com.flashcardsopensourceapp.data.local.database.entities.PracticeAnswerEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.review.matchesReviewMaintenanceBasis
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cards.isCardDue
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryRequiredException
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.review.PracticeAdvance
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.model.review.matchesReviewFilter
import com.flashcardsopensourceapp.data.local.repository.cards.toCardSummary
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.reviewModeOwnerForWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.verifiedUpgradeGuestId
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import java.time.Instant
import java.time.ZoneId
import java.util.UUID
import kotlinx.coroutines.flow.first

@ConsistentCopyVisibility
data class ReviewOwner internal constructor(
    internal val key: String,
    internal val installationId: String,
    internal val apiBaseUrl: String,
    internal val cloudState: CloudAccountState,
    internal val linkedUserId: String?
)

data class ReviewActionScope(val workspaceId: String, val owner: ReviewOwner) {
    fun sameOwnerAndWorkspace(other: ReviewActionScope?): Boolean =
        other != null && workspaceId == other.workspaceId && owner.key == other.owner.key &&
            owner.installationId == other.owner.installationId
}

internal fun AppLocalSettingsEntity.matchesReviewIdentity(settings: CloudSettings): Boolean =
    installationId == settings.installationId && activeWorkspaceId == settings.activeWorkspaceId &&
        cloudState == settings.cloudState.name && linkedUserId == settings.linkedUserId &&
        linkedWorkspaceId == settings.linkedWorkspaceId

// Input checks stay in memory. The transaction verifies the persisted identity and checkpoint again.
internal fun ReviewActionScope.isCurrent(preferences: CloudPreferencesStore): Boolean {
    val settings = preferences.currentCloudSettings()
    return (settings.activeWorkspaceId == null || settings.activeWorkspaceId == workspaceId) &&
        settings.installationId == owner.installationId && settings.cloudState == owner.cloudState &&
        settings.linkedUserId == owner.linkedUserId && preferences.currentServerConfiguration().apiBaseUrl == owner.apiBaseUrl &&
        preferences.loadCloudCredentialRecoveryState() == null
}

internal suspend fun CloudPreferencesStore.resolveReviewActionScope(
    database: AppDatabase,
    workspaceId: String
): ReviewActionScope {
    val settings = currentCloudSettings()
    val server = currentServerConfiguration()
    loadCloudCredentialRecoveryState()?.let { throw CloudCredentialRecoveryRequiredException(it) }
    check(settings.installationId.isNotBlank()) { "Review requires a verified installation." }
    if (settings.cloudState == CloudAccountState.GUEST) {
        check(settings.linkedWorkspaceId == null || settings.linkedWorkspaceId == workspaceId) {
            "The active workspace does not belong to the current guest."
        }
        val checkpoint = loadGuestUpgradeCheckpoint()
        check(checkpoint !is PendingGuestUpgradeState || checkpoint.boundCloudLink != null) {
            "Finish guest transfer recovery before reviewing this workspace."
        }
        if (checkpoint != null && settings.linkedUserId != null) {
            check(verifiedUpgradeGuestId(workspaceId) == settings.linkedUserId) {
                "The pending sign-in and the active guest have different review owners."
            }
        }
    }
    val owner = ReviewOwner(
        reviewModeOwnerForWorkspace(database, workspaceId), settings.installationId, server.apiBaseUrl,
        settings.cloudState, settings.linkedUserId
    )
    val scope = ReviewActionScope(workspaceId, owner)
    check(scope.isCurrent(this)) { "The review owner or workspace changed during verification." }
    return scope
}

internal suspend fun ReviewActionScope.requireCurrent(database: AppDatabase, preferences: CloudPreferencesStore) {
    check(sameOwnerAndWorkspace(preferences.resolveReviewActionScope(database, workspaceId))) {
        "The review owner or workspace changed before saving the action."
    }
}

internal suspend fun AppDatabase.loadSelectedActiveCard(
    workspaceId: String,
    selectedFilter: ReviewFilter,
    cardId: String
): CardSummary? {
    val row = cardDao().observeCardWithRelationsByWorkspace(cardId, workspaceId).first() ?: return null
    if (row.card.deletedAtMillis != null || row.card.status != CardStatus.ACTIVE) return null
    val card = toCardSummary(row)
    val decks = if (selectedFilter is ReviewFilter.Deck) {
        val deck = deckDao().loadDeck(selectedFilter.deckId) ?: return null
        if (deck.workspaceId != workspaceId || deck.deletedAtMillis != null) return null
        listOf(toReviewDeckSummary(deck, 0))
    } else emptyList()
    return card.takeIf { matchesReviewFilter(selectedFilter, decks, it) }
}

internal suspend fun AppDatabase.loadEligibleReviewCard(
    ownerKey: String,
    workspaceId: String,
    selectedFilter: ReviewFilter,
    cardId: String,
    nowMillis: Long
): CardSummary? {
    val card = loadSelectedActiveCard(workspaceId, selectedFilter, cardId) ?: return null
    if (!isCardDue(card, nowMillis)) return null
    val hold = reviewModeDao().loadDeferral(ownerKey, workspaceId, cardId)
    if (hold != null && hold.deletedAtMillis == null && (hold.deferredUntilMillis ?: nowMillis) > nowMillis &&
        hold.fsrsLastReviewedAtMillis == card.fsrsLastReviewedAtMillis &&
        matchesReviewMaintenanceBasis(hold.maintenanceRevision, card.metadata.maintenanceRevision)
    ) return null
    return card
}

internal fun ReviewActionScope.deferral(card: CardSummary, tappedAtMillis: Long, delaySeconds: Int): ReviewDeferralEntity =
    ReviewDeferralEntity(
        ownerKey = owner.key,
        workspaceId = workspaceId,
        cardId = card.cardId,
        deferralId = null,
        deferredUntilMillis = Math.addExact(tappedAtMillis, delaySeconds * 1_000L),
        clientUpdatedAtMillis = tappedAtMillis,
        lastModifiedByReplicaId = buildClientWorkspaceReplicaId(workspaceId, owner.installationId),
        lastOperationId = UUID.randomUUID().toString(),
        fsrsLastReviewedAtMillis = card.fsrsLastReviewedAtMillis,
        maintenanceRevision = card.metadata.maintenanceRevision ?: 0L,
        deletedAtMillis = null
    )

internal fun ReviewActionScope.practiceAnswer(
    advance: PracticeAdvance,
    rating: ReviewRating,
    zoneId: ZoneId
): PracticeAnswerEntity {
    val instant = Instant.ofEpochMilli(advance.tappedAtMillis)
    return PracticeAnswerEntity(
        ownerKey = owner.key,
        workspaceId = workspaceId,
        attemptId = advance.actionId,
        cardId = advance.presentation.card.cardId,
        sessionId = advance.sessionId,
        rating = rating.ordinal,
        answeredAtMillis = advance.tappedAtMillis,
        timeZone = zoneId.id,
        localDate = instant.atZone(zoneId).toLocalDate().toString(),
        answeredAtServerIso = null,
        practiceSequenceId = null,
        progressAfterSequence = null,
        delaySeconds = advance.delaySeconds,
        shownEarly = advance.presentation.shownEarly
    )
}
