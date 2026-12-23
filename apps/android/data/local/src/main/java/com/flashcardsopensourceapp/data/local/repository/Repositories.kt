package com.flashcardsopensourceapp.data.local.repository

import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewTimingControl
import com.flashcardsopensourceapp.data.local.model.review.StudyRejectionFeedback
import com.flashcardsopensourceapp.data.local.model.review.StudySettlement
import com.flashcardsopensourceapp.data.local.model.sync.AppMetadataSummary
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructions
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructionsScope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatCustomInstructionsScopeChangedException
import com.flashcardsopensourceapp.data.local.model.ai.AiChatImportRequest
import com.flashcardsopensourceapp.data.local.model.ai.AiChatAttachment
import com.flashcardsopensourceapp.data.local.model.ai.AiChatBootstrapResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveEvent
import com.flashcardsopensourceapp.data.local.model.ai.AiChatLiveStreamEnvelope
import com.flashcardsopensourceapp.data.local.model.ai.AiChatDraftState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatOlderMessagesResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatPersistedState
import com.flashcardsopensourceapp.data.local.model.ai.AiChatResumeDiagnostics
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistoryPage
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionHistorySummary
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionProvisioningResult
import com.flashcardsopensourceapp.data.local.model.ai.AiChatSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStopRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatStartRunResponse
import com.flashcardsopensourceapp.data.local.model.ai.AiChatTranscriptionResult
import com.flashcardsopensourceapp.data.local.model.ai.AiUsageStatus
import com.flashcardsopensourceapp.data.local.model.ai.OwnOpenAiKeySettings
import com.flashcardsopensourceapp.data.local.model.cards.CardDraft
import com.flashcardsopensourceapp.data.local.model.cards.CardEdits
import com.flashcardsopensourceapp.data.local.model.cards.CardImportText
import com.flashcardsopensourceapp.data.local.model.cards.CardFilter
import com.flashcardsopensourceapp.data.local.model.cards.CardSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudEntitlement
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSendCodeResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkContext
import com.flashcardsopensourceapp.data.local.model.cloud.CloudServiceConfiguration
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCommunityProfile
import com.flashcardsopensourceapp.data.local.model.cloud.CloudFriendInvitationCreateRequest
import com.flashcardsopensourceapp.data.local.model.cloud.CloudFriendInvitationCreateResponse
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudOtpChallenge
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressLeaderboard
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressLeaderboardProfile
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressReviewSchedule
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSummary
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressStreakLeaderboard
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceAttempt
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceConfirmation
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenancePreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCardMaintenanceTarget
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeletePreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceDeleteResult
import com.flashcardsopensourceapp.data.local.model.progress.CloudProgressSeries
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceResetProgressPreview
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceResetProgressResult
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceLinkSelection
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackPromptEventType
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackPromptOwner
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackState
import com.flashcardsopensourceapp.data.local.model.feedback.CloudFeedbackTrigger
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.MediaAssetDownloadUrl
import com.flashcardsopensourceapp.data.local.model.media.ReviewMediaAssetFile
import com.flashcardsopensourceapp.data.local.model.cloud.StoredCloudCredentials
import com.flashcardsopensourceapp.data.local.model.cloud.AgentApiKeyConnection
import com.flashcardsopensourceapp.data.local.model.cloud.AgentApiKeyConnectionsResult
import com.flashcardsopensourceapp.data.local.model.cloud.AccountDeletionState
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingEdit
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingPreferences
import com.flashcardsopensourceapp.data.local.model.sync.ReviewTimingUpdate
import com.flashcardsopensourceapp.data.local.model.sync.delay
import com.flashcardsopensourceapp.data.local.model.cards.DeckDraft
import com.flashcardsopensourceapp.data.local.model.cards.DeckSummary
import com.flashcardsopensourceapp.data.local.model.sync.DeviceDiagnosticsSummary
import com.flashcardsopensourceapp.data.local.model.sync.LocalSyncDiagnosticsSummary
import com.flashcardsopensourceapp.data.local.model.review.PendingReviewedCard
import com.flashcardsopensourceapp.data.local.model.review.PracticeAdvance
import com.flashcardsopensourceapp.data.local.model.review.PracticeSession
import com.flashcardsopensourceapp.data.local.model.progress.ProgressLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressReviewScheduleSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSeriesSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressStreakLeaderboardSnapshot
import com.flashcardsopensourceapp.data.local.model.progress.ProgressSummarySnapshot
import com.flashcardsopensourceapp.data.local.model.review.StudyEntry
import com.flashcardsopensourceapp.data.local.model.review.StudyRestore
import com.flashcardsopensourceapp.data.local.model.review.StudyFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewCard
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptConfig
import com.flashcardsopensourceapp.data.local.review.prompts.ReviewPromptCounters
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilterOptions
import com.flashcardsopensourceapp.data.local.model.review.WorkspaceReviewDueCount
import com.flashcardsopensourceapp.data.local.model.review.WorkspaceReviewDueForecast
import com.flashcardsopensourceapp.data.local.model.review.ReviewQueueHead
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryInputs
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionQueryResult
import com.flashcardsopensourceapp.data.local.model.review.ReviewSessionSnapshot
import com.flashcardsopensourceapp.data.local.model.review.ReviewTimelinePage
import com.flashcardsopensourceapp.data.local.model.sync.SyncStatusSnapshot
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceOverviewSummary
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportDownloadResponse
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportFormat
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportPreview
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageExportRequest
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmOptions
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportConfirmResult
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspacePackageImportPreview
import com.flashcardsopensourceapp.data.local.model.scheduling.WorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.workspace.WorkspaceTagsSummary
import com.flashcardsopensourceapp.data.local.repository.review.ReviewActionScope
import com.flashcardsopensourceapp.data.local.repository.review.ReviewOwner
import com.flashcardsopensourceapp.data.local.repository.sync.AutoSyncRequest
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.emptyFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.flowOf
import java.io.File
import java.time.ZoneId

class CardUnavailableException(cardId: String) : IllegalStateException("Card '$cardId' is unavailable.")

class CardImportWorkspaceChangedException : IllegalStateException("The active workspace changed before importing cards.")

interface CardsRepository {
    fun observeCards(searchQuery: String, filter: CardFilter): Flow<List<CardSummary>>
    fun observeCard(cardId: String): Flow<CardSummary?>
    suspend fun createCard(cardDraft: CardDraft)
    suspend fun importSpreadsheetCards(workspaceId: String, rows: List<CardImportText>, tags: List<String>)
    suspend fun updateCard(cardId: String, cardDraft: CardDraft, savedTags: List<String>): CardDraft
    suspend fun applyCardEdits(cardId: String, edits: CardEdits): CardDraft

    /** Soft-deletes a card. Missing and already deleted cards are successful no-ops. */
    suspend fun deleteCard(cardId: String)
}

interface DecksRepository {
    fun observeDecks(): Flow<List<DeckSummary>>
    fun observeDeck(deckId: String): Flow<DeckSummary?>
    fun observeDeckCards(deckId: String): Flow<List<CardSummary>>
    suspend fun createDeck(deckDraft: DeckDraft): String
    suspend fun updateDeck(deckId: String, deckDraft: DeckDraft, savedDraft: DeckDraft)
    suspend fun deleteDeck(deckId: String)
}

interface WorkspaceRepository {
    fun observeWorkspace(): Flow<WorkspaceSummary?>
    fun observeAppMetadata(): Flow<AppMetadataSummary>
    fun observeWorkspaceOverview(): Flow<WorkspaceOverviewSummary?>
    fun observeWorkspaceSchedulerSettings(): Flow<WorkspaceSchedulerSettings?>
    fun observeWorkspaceTagsSummary(): Flow<WorkspaceTagsSummary>
    fun observeDeviceDiagnostics(): Flow<DeviceDiagnosticsSummary?>
    fun observeLocalSyncDiagnostics(): Flow<LocalSyncDiagnosticsSummary?>
    suspend fun updateWorkspaceSchedulerSettings(
        desiredRetention: Double,
        learningStepsMinutes: List<Int>,
        relearningStepsMinutes: List<Int>,
        maximumIntervalDays: Int,
        enableFuzz: Boolean
    )
}

data class ReviewTimelinePins(
    val scope: ReviewActionScope,
    val presentedCardId: String?,
    val preparedNextCardId: String?
)

interface ReviewRepository {
    fun observeStudySettlements(scope: ReviewActionScope): Flow<StudySettlement>
    fun observeStudyRejections(scope: ReviewActionScope): Flow<StudyRejectionFeedback>
    suspend fun acknowledgeStudyRejection(scope: ReviewActionScope, feedback: StudyRejectionFeedback)
    fun observeStudyUnsupported(scope: ReviewActionScope): Flow<Boolean>
    fun observeStudyTop(scope: ReviewActionScope): Flow<StudyEntry?>

    suspend fun recordStudyReview(
        scope: ReviewActionScope, filter: StudyFilter, card: ReviewCard, rating: ReviewRating, tappedAtMillis: Long,
        restored: StudyRestore?
    ): String

    suspend fun deferStudyReview(
        scope: ReviewActionScope, filter: StudyFilter, card: ReviewCard, tappedAtMillis: Long, delaySeconds: Int,
        restored: StudyRestore?
    ): String

    suspend fun recordStudyPractice(
        scope: ReviewActionScope, filter: StudyFilter, advance: PracticeAdvance, rating: ReviewRating?
    ): String

    suspend fun undoStudy(scope: ReviewActionScope, targetActionId: String, tappedAtMillis: Long): StudyRestore

    fun observeReviewOwner(): Flow<ReviewOwner>
    fun observeReviewActionScope(workspaceIds: Flow<String?>): Flow<Result<ReviewActionScope?>>
    fun isCurrentReviewScope(scope: ReviewActionScope): Boolean
    fun observeReviewTiming(): Flow<ReviewTimingPreferences>
    fun currentReviewTiming(): ReviewTimingPreferences

    fun newPracticeSession(scope: ReviewActionScope, selectedFilter: ReviewFilter): PracticeSession
    fun observePracticeSession(
        scope: ReviewActionScope, selectedFilter: Flow<ReviewFilter>, initial: PracticeSession
    ): Flow<PracticeSession>

    suspend fun deferReviewCard(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        card: ReviewCard,
        tappedAtMillis: Long,
        delaySeconds: Int
    )

    suspend fun recordPracticeAnswer(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        advance: PracticeAdvance,
        rating: ReviewRating,
        zoneId: ZoneId
    )

    /** Changed [queryInputs] re-run only the bounded queue window and counts, not the workspace-wide reads. */
    fun observeReviewSession(
        selectedFilter: ReviewFilter,
        queryInputs: Flow<ReviewSessionQueryInputs>
    ): Flow<ReviewSessionSnapshot>

    fun observeReviewSessionWithInputs(
        selectedFilter: ReviewFilter,
        queryInputs: Flow<ReviewSessionQueryInputs>
    ): Flow<ReviewSessionQueryResult>

    /** Deck and tag choices with due counts; collect only while the filter sheet is open. */
    fun observeReviewFilterOptions(): Flow<ReviewFilterOptions>

    fun observeWorkspaceReviewDueCount(): Flow<WorkspaceReviewDueCount?>

    /** Null without a current workspace. */
    fun observeReviewQueueHead(): Flow<ReviewQueueHead?>

    /** The [dayCount] local days after today, oldest first. Null without a current workspace. */
    fun observeWorkspaceReviewDueForecast(dayCount: Int): Flow<WorkspaceReviewDueForecast?>

    fun observeReviewMediaAssets(): Flow<List<MediaAsset>>

    suspend fun loadCachedReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile

    suspend fun loadReviewMediaAssetFile(mediaAssetId: String): ReviewMediaAssetFile

    suspend fun loadReviewMediaAssetDownloadUrl(mediaAssetId: String): MediaAssetDownloadUrl

    fun observeReviewTimelineInvalidations(): Flow<Unit> = observeReviewTimelineInvalidations(ReviewFilter.AllCards)

    fun observeReviewTimelineInvalidations(selectedFilter: ReviewFilter): Flow<Unit>

    suspend fun loadReviewTimelinePage(
        selectedFilter: ReviewFilter,
        pendingReviewedCards: Set<PendingReviewedCard>,
        offset: Int,
        limit: Int
    ): ReviewTimelinePage = loadReviewTimelinePage(selectedFilter, pendingReviewedCards, offset, limit, pins = null)

    suspend fun loadReviewTimelinePage(
        selectedFilter: ReviewFilter,
        pendingReviewedCards: Set<PendingReviewedCard>,
        offset: Int,
        limit: Int,
        pins: ReviewTimelinePins?
    ): ReviewTimelinePage

    suspend fun loadReviewPromptCounters(nowMillis: Long, zoneId: ZoneId, config: ReviewPromptConfig): ReviewPromptCounters

    /** The card while it is due and in [selectedFilter] in the current workspace; pending ratings are the caller's to exclude. */
    suspend fun loadActiveReviewCard(selectedFilter: ReviewFilter, cardId: String): ReviewCard?

    suspend fun recordReview(cardId: String, rating: ReviewRating, reviewedAtMillis: Long)

    suspend fun recordReview(
        scope: ReviewActionScope,
        selectedFilter: ReviewFilter,
        card: ReviewCard,
        rating: ReviewRating,
        reviewedAtMillis: Long
    )
}

data class CompletedWorkspaceSync(
    val workspaceId: String,
    val installationId: String,
    val apiBaseUrl: String,
    val userId: String,
    val startedAtNanos: Long
)

interface SyncRepository {
    fun observeSyncStatus(): Flow<SyncStatusSnapshot>
    fun observeCompletedWorkspaceSyncs(): Flow<CompletedWorkspaceSync> = emptyFlow()
    suspend fun scheduleSync()
    suspend fun syncNow()
    suspend fun syncForPostAuth() = syncNow()
    fun deferPracticeHistoryForPostAuth(): AutoCloseable = AutoCloseable {}
    fun observePendingPostAuthSyncId(): Flow<String?> = flowOf(null)
    suspend fun resumePostAuthSync(request: AutoSyncRequest): Boolean = false
}

class GuestCardChangesPendingException internal constructor(
    message: String,
    cause: Throwable
) : IllegalStateException(message, cause)

open class SyncBlockedException(
    message: String,
    cause: Throwable?
) : IllegalStateException(message, cause)

/**
 * The server refused a product-analytics answer in a way repeating cannot fix, and the refusal was
 * recorded so this device stops re-issuing it.
 *
 * Distinct from an ordinary failure because it removes the retry: the pending marker is dropped and
 * the refusal record blocks it from being re-armed, so nothing sends this answer again until the
 * person toggles the switch themselves. A caller that tells them "the app will retry" would be
 * wrong here, which is the whole reason this is a type of its own. The device keeps honoring the
 * answer locally either way.
 */
class ProductAnalyticsPreferencePushRefusedException(
    cause: Throwable?
) : IllegalStateException("Product analytics preference was refused by the server.", cause)

/**
 * The product-analytics answer is still owed to the server, and a later account read will deliver
 * it. The ordinary failure: something between here and the server did not work this time.
 *
 * Carries no cause where the push never ran — a concurrent account read can take the answer,
 * deliver it and leave it owed without this caller ever issuing a request of its own, and the
 * outcome is the same either way.
 */
class ProductAnalyticsPreferencePushPendingException(
    cause: Throwable?
) : IllegalStateException("Product analytics preference is still owed to the server.", cause)

/**
 * The product-analytics answer is still owed and nothing will deliver it on its own, because there
 * is no server-side identity to deliver it to and this answer is the one that stops the client ever
 * asking for one.
 *
 * An opt-out with no analytics credential: a client told to stop never flushes, so it never mints
 * the guest session the answer would be written to, and a session the server just revoked is gone
 * for the same reason. Distinct from [ProductAnalyticsPreferencePushRefusedException] because
 * answering again on this device changes nothing here — only signing in gives the answer somewhere
 * to land. The device has already stopped collecting either way.
 */
class ProductAnalyticsPreferencePushUndeliverableException(
    cause: Throwable?
) : IllegalStateException("Product analytics opt-out has no account to reach.", cause)

interface ProgressRepository {
    fun observeSummarySnapshot(): Flow<ProgressSummarySnapshot?>
    fun observeSeriesSnapshot(): Flow<ProgressSeriesSnapshot?>
    fun observeReviewScheduleSnapshot(): Flow<ProgressReviewScheduleSnapshot?>
    fun observeLeaderboardSnapshot(): Flow<ProgressLeaderboardSnapshot?>
    fun observeStreakLeaderboardSnapshot(): Flow<ProgressStreakLeaderboardSnapshot?>
    suspend fun refreshSummaryIfInvalidated()
    suspend fun refreshSeriesIfInvalidated()
    suspend fun refreshReviewScheduleIfInvalidated()
    suspend fun refreshLeaderboardIfInvalidated()
    suspend fun refreshStreakLeaderboardIfInvalidated()
    suspend fun refreshLeaderboardForReviewShortcut()
    suspend fun refreshSummaryManually()
    suspend fun refreshSeriesManually()
    suspend fun refreshReviewScheduleManually()
    suspend fun refreshLeaderboardManually()
    suspend fun refreshStreakLeaderboardManually()
    suspend fun loadLeaderboardProfile(publicProfileId: String): CloudProgressLeaderboardProfile
}

interface FeedbackRepository {
    suspend fun recordAutomaticPromptEvent(
        owner: CloudFeedbackPromptOwner,
        feedbackPromptEventId: String,
        eventType: CloudFeedbackPromptEventType,
        nowMillis: Long
    ): CloudFeedbackState?
    suspend fun submitFeedback(trigger: CloudFeedbackTrigger, message: String): CloudFeedbackState
}

interface CloudAccountRepository {
    fun observeCloudSettings(): Flow<CloudSettings>
    fun observeAccountPreferences(): Flow<AccountPreferences>
    fun observeAccountDeletionState(): Flow<AccountDeletionState>
    fun observeServerConfiguration(): Flow<CloudServiceConfiguration>
    fun observeCloudCredentialRecoveryState(): Flow<CloudCredentialRecoveryState?>

    /** The last entitlement a sync pull delivered for the linked user; null until one arrives. */
    fun observeEntitlement(): Flow<CloudEntitlement?>
    suspend fun eraseLocalDataForCredentialRecovery()
    suspend fun beginAccountDeletion()
    suspend fun resumePendingAccountDeletionIfNeeded()
    suspend fun retryPendingAccountDeletion()
    suspend fun refreshAccountContext()
    suspend fun updateAccountPreferences(update: AccountPreferencesUpdate): AccountPreferences
    suspend fun updateReviewTimingPreferences(owner: String, update: ReviewTimingUpdate): AccountPreferences =
        updateAccountPreferences(AccountPreferencesUpdate(ReviewTimingEdit(owner, update)))
    fun reviewTimingAnalyticsGeneration(owner: String): String? = null
    suspend fun updateReviewTimingPreferences(
        owner: String,
        control: AnalyticsReviewTimingControl,
        seconds: Int,
        generation: String?
    ): AccountPreferences = updateReviewTimingPreferences(owner, ReviewTimingUpdate(control.delay, seconds))
    suspend fun toggleReviewLater(owner: String, generation: String?) {
        val enabled = observeAccountPreferences().first().reviewTiming.reviewLaterEnabled
        updateReviewTimingPreferences(owner, ReviewTimingUpdate(enabled = !enabled))
    }
    suspend fun updateFirstReviewOnboardingCompleted(completed: Boolean)
    suspend fun updateFirstCardAdditionOnboardingCompleted(completed: Boolean)

    /**
     * Saves [locale], the interface language the app displays, unless this install already saved
     * it for the current cloud user. Does nothing without a linked or guest user, during a credential
     * recovery, or while an account deletion is pending. Uses the account refresh's session, so it
     * throws the same way when startup reconciliation has not yet repaired a user with no credentials.
     */
    suspend fun saveAppLocaleIfChanged(locale: String)

    /**
     * Available with no cloud account at all: an install that never
     * signed in still reports product analytics, so the off switch has to reach it. The answer is
     * stored locally first and stays stored even when the server write fails, because the person
     * asked this device to stop; the failure is raised so the caller can say the account copy is
     * still owed.
     *
     * Returns once the answer is no longer owed, which is asserted from the stored outcome rather
     * than from having performed the push: a concurrent account read can deliver — or be refused on
     * — the same answer, leaving this call's own push nothing to do and nothing to report.
     *
     * Throws [ProductAnalyticsPreferencePushRefusedException] where the server refused it for good,
     * [ProductAnalyticsPreferencePushUndeliverableException] where it is owed with no identity to
     * reach, and [ProductAnalyticsPreferencePushPendingException] or the underlying failure where it
     * stays owed and a later account read will deliver it.
     */
    suspend fun updateProductAnalyticsEnabled(enabled: Boolean)
    suspend fun sendCode(email: String): CloudSendCodeResult
    suspend fun prepareVerifiedSignIn(credentials: StoredCloudCredentials): CloudWorkspaceLinkContext
    /** [onVerified] runs where verification succeeds, never where its link context is published. */
    suspend fun verifyCode(
        challenge: CloudOtpChallenge,
        code: String,
        onVerified: () -> Unit
    ): CloudWorkspaceLinkContext
    suspend fun completeCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection
    ): CloudWorkspaceSummary
    suspend fun refreshGuestUpgradeWorkspaces(
        linkContext: CloudWorkspaceLinkContext,
        socialAttemptId: String?
    ): CloudWorkspaceLinkContext
    suspend fun completeGuestUpgrade(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        onGuestCompletionStarted: () -> Unit,
        onGuestCompletionFinished: () -> Unit
    ): CloudWorkspaceSummary
    suspend fun completeLinkedWorkspaceTransition(selection: CloudWorkspaceLinkSelection): CloudWorkspaceSummary
    suspend fun resetInvalidCloudCredentialRecoveryState()
    suspend fun logout()
    suspend fun renameCurrentWorkspace(name: String): CloudWorkspaceSummary
    suspend fun loadCurrentWorkspaceDeletePreview(): CloudWorkspaceDeletePreview
    suspend fun deleteCurrentWorkspace(expectedWorkspaceId: String, confirmationText: String): CloudWorkspaceDeleteResult
    suspend fun loadCurrentWorkspaceResetProgressPreview(): CloudWorkspaceResetProgressPreview
    suspend fun resetCurrentWorkspaceProgress(confirmationText: String): CloudWorkspaceResetProgressResult
    suspend fun previewCardMaintenance(target: CloudCardMaintenanceTarget): CloudCardMaintenancePreview
    suspend fun executeCardMaintenance(confirmation: CloudCardMaintenanceConfirmation): Int
    fun loadCardMaintenanceAttempt(workspaceId: String, attemptId: String): CloudCardMaintenanceAttempt?
    fun observeCardMaintenanceAttempt(workspaceId: String, attemptId: String): Flow<CloudCardMaintenanceAttempt?>
    suspend fun refreshCardMaintenanceWorkspace(workspaceId: String, attemptId: String)
    suspend fun previewCurrentWorkspacePackageExport(
        expectedWorkspaceId: String,
        request: WorkspacePackageExportRequest
    ): WorkspacePackageExportPreview
    suspend fun exportCurrentWorkspacePackage(
        expectedWorkspaceId: String,
        expectedInstallationId: String,
        expectedUserId: String,
        format: WorkspacePackageExportFormat,
        request: WorkspacePackageExportRequest,
        destination: File
    ): WorkspacePackageExportDownloadResponse
    suspend fun previewCurrentWorkspacePackageImport(packageBytes: ByteArray): WorkspacePackageImportPreview
    suspend fun confirmCurrentWorkspacePackageImport(
        fileName: String,
        packageBytes: ByteArray,
        options: WorkspacePackageImportConfirmOptions
    ): WorkspacePackageImportConfirmResult
    suspend fun loadProgressSummary(timeZone: String): CloudProgressSummary
    suspend fun loadProgressSeries(timeZone: String, from: String, to: String): CloudProgressSeries
    suspend fun loadProgressReviewSchedule(timeZone: String): CloudProgressReviewSchedule
    suspend fun loadProgressLeaderboard(): CloudProgressLeaderboard
    suspend fun loadProgressStreakLeaderboard(): CloudProgressStreakLeaderboard
    suspend fun loadProgressLeaderboardProfile(publicProfileId: String): CloudProgressLeaderboardProfile
    suspend fun loadCommunityProfile(): CloudCommunityProfile
    suspend fun updateCommunityLeaderboardParticipation(
        leaderboardParticipationEnabled: Boolean
    ): CloudCommunityProfile
    suspend fun createFriendInvitation(request: CloudFriendInvitationCreateRequest): CloudFriendInvitationCreateResponse
    suspend fun deleteAccount(confirmationText: String)
    suspend fun listLinkedWorkspaces(): List<CloudWorkspaceSummary>
    suspend fun switchLinkedWorkspace(selection: CloudWorkspaceLinkSelection): CloudWorkspaceSummary
    suspend fun listAgentConnections(): AgentApiKeyConnectionsResult
    suspend fun revokeAgentConnection(connectionId: String): AgentApiKeyConnectionsResult
    suspend fun currentServerConfiguration(): CloudServiceConfiguration
    suspend fun validateCustomServer(customOrigin: String): CloudServiceConfiguration
    suspend fun applyCustomServer(configuration: CloudServiceConfiguration)
    suspend fun resetToOfficialServer()
}

data class AiChatPreparedRemoteSession(
    val workspaceId: String,
    val apiBaseUrl: String,
    val authorizationHeader: String,
    val instructionsScope: AiChatCustomInstructionsScope
)

data class AiChatPreparedImport(
    val request: AiChatImportRequest,
    val remoteSession: AiChatPreparedRemoteSession
)

interface AiChatRepository {
    suspend fun awaitPendingGuestUpgradeClear()
    fun observeConsent(): Flow<Boolean>
    fun hasConsent(): Boolean
    fun updateConsent(hasConsent: Boolean)
    fun observeOwnOpenAiKeySettings(): Flow<OwnOpenAiKeySettings>
    fun currentOwnOpenAiKeySettings(): OwnOpenAiKeySettings
    /** True while chat and dictation requests carry the person's own OpenAI key. */
    fun isOwnOpenAiKeyActive(): Boolean
    fun updateOwnOpenAiKeyEnabled(isEnabled: Boolean)
    fun updateOwnOpenAiKey(apiKey: String, storageGeneration: Long)
    suspend fun loadAiUsage(workspaceId: String?): AiUsageStatus
    fun makeExplicitSessionId(): String
    suspend fun prepareSessionForAi(workspaceId: String?): AiChatPreparedRemoteSession
    suspend fun prepareImportSession(request: AiChatImportRequest): AiChatPreparedImport
    suspend fun ensureReadyForSend(workspaceId: String?)
    suspend fun loadPersistedState(workspaceId: String?): AiChatPersistedState
    suspend fun savePersistedState(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    )
    suspend fun refreshDefaultChatCache(
        workspaceId: String?,
        state: AiChatPersistedState,
        importRequest: AiChatImportRequest?
    )
    suspend fun moveDraft(
        workspaceId: String,
        sourceSessionId: String,
        sourceDraft: AiChatDraftState,
        targetState: AiChatPersistedState,
        targetDraft: AiChatDraftState
    )
    suspend fun listDraftSessions(workspaceId: String): Map<String, String?>
    suspend fun clearPersistedState(workspaceId: String?)
    suspend fun loadDraftState(workspaceId: String?, sessionId: String?): AiChatDraftState
    suspend fun saveDraftState(
        workspaceId: String?,
        sessionId: String?,
        state: AiChatDraftState
    ): Boolean
    suspend fun clearDraftState(workspaceId: String?, sessionId: String?)
    suspend fun saveImportState(state: AiChatPersistedState, draftState: AiChatDraftState)
    suspend fun finishImport(request: AiChatImportRequest, state: AiChatPersistedState?): Boolean
    suspend fun ensureSessionId(
        workspaceId: String?,
        persistedState: AiChatPersistedState,
        provisionalSessionId: String?,
        uiLocale: String?
    ): AiChatSessionProvisioningResult
    suspend fun loadBootstrap(
        workspaceId: String?,
        sessionId: String,
        limit: Int,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): AiChatBootstrapResponse
    suspend fun loadBootstrapFromPreparedSession(
        preparedSession: AiChatPreparedRemoteSession,
        sessionId: String?,
        limit: Int,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): AiChatBootstrapResponse
    /** Loads the workspace's latest non-archived chat. */
    suspend fun loadCurrentBootstrap(workspaceId: String?, limit: Int): AiChatBootstrapResponse
    suspend fun loadOlderMessages(
        workspaceId: String,
        sessionId: String,
        beforeCursor: String,
        limit: Int
    ): AiChatOlderMessagesResponse
    suspend fun createNewSession(
        workspaceId: String?,
        sessionId: String,
        uiLocale: String?
    ): AiChatSessionSnapshot
    suspend fun createNewSessionFromPreparedSession(
        preparedSession: AiChatPreparedRemoteSession,
        sessionId: String,
        uiLocale: String?
    ): AiChatSessionSnapshot
    suspend fun transcribeAudio(
        workspaceId: String?,
        sessionId: String,
        fileName: String,
        mediaType: String,
        audioBytes: ByteArray
    ): AiChatTranscriptionResult
    suspend fun warmUpLinkedSession()
    /** Uploads the turn's file attachments, then starts the run that names them. */
    suspend fun startRun(
        workspaceId: String?,
        state: AiChatPersistedState,
        draftMessage: String,
        pendingAttachments: List<AiChatAttachment>,
        uiLocale: String?,
        preparedImport: AiChatPreparedImport?,
        allowNonCurrentSession: Boolean
    ): AiChatStartRunResponse
    fun attachLiveRun(
        workspaceId: String?,
        sessionId: String,
        runId: String,
        liveStream: AiChatLiveStreamEnvelope,
        afterCursor: String?,
        resumeDiagnostics: AiChatResumeDiagnostics?
    ): Flow<AiChatLiveEvent>
    suspend fun stopRun(workspaceId: String?, sessionId: String, runId: String?): AiChatStopRunResponse
    suspend fun listChatSessions(
        workspaceId: String,
        cursor: String?,
        searchText: String?
    ): AiChatSessionHistoryPage
    suspend fun renameChatSession(
        workspaceId: String,
        sessionId: String,
        title: String
    ): AiChatSessionHistorySummary
    suspend fun archiveChatSession(workspaceId: String, sessionId: String)
    /** The newest known custom chat instructions of this account's workspace; null while unset or not loaded yet. */
    fun observeCustomInstructions(workspaceId: String): Flow<String?>
    /** Changes whenever the account or the current workspace changes; null while no workspace is resolved. */
    fun observeCustomInstructionsScope(): Flow<AiChatCustomInstructionsScope?>
    suspend fun loadCustomInstructions(scope: AiChatCustomInstructionsScope): AiChatCustomInstructions
    /** Blank text clears the instructions; throws [AiChatCustomInstructionsScopeChangedException] once [scope] is no longer current. */
    suspend fun saveCustomInstructions(
        scope: AiChatCustomInstructionsScope,
        customInstructions: String
    ): AiChatCustomInstructions
}

class FirstReviewOnboardingPushPendingException(cause: Exception) : IllegalStateException(
    "The first review onboarding change is saved on this device and is pending cloud delivery.",
    cause
)
