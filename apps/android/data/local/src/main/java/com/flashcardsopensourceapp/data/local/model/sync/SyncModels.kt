package com.flashcardsopensourceapp.data.local.model.sync

import java.time.Instant
import com.flashcardsopensourceapp.data.local.model.review.StudyEntry
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsReviewTimingControl
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsSurface
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.CardMetadata
import com.flashcardsopensourceapp.data.local.model.cards.CardStatus
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.review.prompts.RemoteReviewPromptConfig
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

sealed interface SyncEntityKind

// Only workspace entities participate in the shared identity fork and conflict lookup.
enum class SyncEntityType : SyncEntityKind {
    CARD,
    DECK,
    WORKSPACE_SCHEDULER_SETTINGS,
    MEDIA_ASSET,
    REVIEW_EVENT
}

enum class PersonalSyncEntityType(val wireValue: String) : SyncEntityKind {
    REVIEW_DEFERRAL("review_deferral"),
    STUDY_ACTION("study_action"),
    STUDY_UNDO("study_undo"),
    PRACTICE_ANSWER("practice_answer")
}

enum class SyncAction {
    UPSERT,
    APPEND,
    DELETE_GUEST_DEMO
}

sealed interface SyncStatus {
    data object Idle : SyncStatus

    data object Syncing : SyncStatus

    data class Blocked(
        val message: String,
        val installationId: String
    ) : SyncStatus

    data class Failed(
        val message: String
    ) : SyncStatus
}

data class RejectedReviewDeferral(val cardId: String, val reason: String)

data class ReviewSyncWarning(
    val unsupportedServer: Boolean,
    val rejectedPracticeAnswer: String?,
    val rejectedDeferrals: List<RejectedReviewDeferral>
)

data class SyncStatusSnapshot(
    val status: SyncStatus,
    val lastSuccessfulSyncAtMillis: Long?,
    val lastErrorMessage: String,
    val reviewSyncWarning: ReviewSyncWarning?
) {
    constructor(status: SyncStatus, lastSuccessfulSyncAtMillis: Long?, lastErrorMessage: String) :
        this(status, lastSuccessfulSyncAtMillis, lastErrorMessage, null)
}

const val defaultAccentColor: String = "#FF6719"

enum class AccentTextColor(val wireValue: String, val overrideArgb: Int?) {
    AUTOMATIC("automatic", null),
    BLACK("black", android.graphics.Color.BLACK),
    WHITE("white", android.graphics.Color.WHITE);

    companion object {
        fun parse(wireValue: String): AccentTextColor =
            requireNotNull(entries.firstOrNull { it.wireValue == wireValue }) {
                "Invalid account preference accentTextColor: $wireValue"
            }
    }
}

enum class AccountTheme(val wireValue: String) {
    DARK("dark"),
    LIGHT("light")
}

fun parseAccountTheme(wireValue: String): AccountTheme {
    return requireNotNull(AccountTheme.entries.firstOrNull { theme -> theme.wireValue == wireValue }) {
        "Account preference theme must be \"dark\" or \"light\": $wireValue"
    }
}

@Serializable
enum class ReviewDelay(val wireKey: String, val defaultSeconds: Int) {
    REVIEW_LATER("reviewLaterDelaySeconds", 7200),
    PRACTICE_AGAIN("practiceAgainSeconds", 60),
    PRACTICE_HARD("practiceHardSeconds", 600),
    PRACTICE_GOOD("practiceGoodSeconds", 900),
    PRACTICE_EASY("practiceEasySeconds", 1200),
    PRACTICE_LATER("practiceLaterSeconds", 1500)
}

val AnalyticsReviewTimingControl.delay: ReviewDelay
    get() = when (this) {
        AnalyticsReviewTimingControl.REVIEW_LATER -> ReviewDelay.REVIEW_LATER
        AnalyticsReviewTimingControl.PRACTICE_AGAIN -> ReviewDelay.PRACTICE_AGAIN
        AnalyticsReviewTimingControl.PRACTICE_HARD -> ReviewDelay.PRACTICE_HARD
        AnalyticsReviewTimingControl.PRACTICE_GOOD -> ReviewDelay.PRACTICE_GOOD
        AnalyticsReviewTimingControl.PRACTICE_EASY -> ReviewDelay.PRACTICE_EASY
        AnalyticsReviewTimingControl.PRACTICE_LATER_IN_LATER_SETTINGS,
        AnalyticsReviewTimingControl.PRACTICE_LATER_IN_PRACTICE_SETTINGS -> ReviewDelay.PRACTICE_LATER
    }

@Serializable
internal enum class ReviewTimingEditor(val screen: AnalyticsSurface) {
    LATER(AnalyticsSurface.SETTINGS_LATER),
    PRACTICE(AnalyticsSurface.SETTINGS_PRACTICE);

    fun control(delay: ReviewDelay): AnalyticsReviewTimingControl =
        AnalyticsReviewTimingControl.entries.single { it.screen == screen && it.delay == delay }
}

@Serializable
data class ReviewTimingPreferences(
    @SerialName("reviewLaterEnabled") internal val reportedReviewLaterEnabled: Boolean?,
    internal val delays: Map<ReviewDelay, Int>
) {
    init {
        delays.forEach { (delay, seconds) ->
            require(seconds > 0) { "${delay.wireKey} must be a positive number of seconds." }
        }
    }

    // Legacy responses can omit fields. Defaults are for display and scheduling only.
    val reviewLaterEnabled: Boolean get() = reportedReviewLaterEnabled ?: true

    fun seconds(delay: ReviewDelay): Int = delays[delay] ?: delay.defaultSeconds

    internal fun applying(update: ReviewTimingUpdate): ReviewTimingPreferences = ReviewTimingPreferences(
        reportedReviewLaterEnabled = update.reviewLaterEnabled ?: reportedReviewLaterEnabled,
        delays = delays + update.delays
    )
}

fun defaultReviewTimingPreferences(): ReviewTimingPreferences = ReviewTimingPreferences(
    reportedReviewLaterEnabled = null,
    delays = emptyMap()
)

@Serializable
data class ReviewTimingUpdate(
    val reviewLaterEnabled: Boolean?,
    val delays: Map<ReviewDelay, Int>
) {
    constructor(enabled: Boolean) : this(enabled, emptyMap())
    constructor(delay: ReviewDelay, seconds: Int) : this(null, mapOf(delay to seconds))

    internal fun changesFrom(previous: ReviewTimingPreferences): ReviewTimingUpdate? {
        val enabled = reviewLaterEnabled?.takeIf { it != previous.reviewLaterEnabled }
        val changed = delays.filter { (delay, seconds) -> seconds != previous.seconds(delay) }
        return if (enabled == null && changed.isEmpty()) null else ReviewTimingUpdate(enabled, changed)
    }

    init {
        require(reviewLaterEnabled != null || delays.isNotEmpty()) { "Choose a review timing preference to change." }
        delays.forEach { (delay, seconds) ->
            require(seconds > 0) { "${delay.wireKey} must be a positive number of seconds: $seconds" }
        }
    }
}

data class ReviewTimingStatus(
    val owner: String,
    val pending: Boolean,
    val rejected: ReviewTimingUpdate?
)

data class ReviewTimingEdit(val owner: String, val update: ReviewTimingUpdate)

data class AccountPreferences(
    val accentColor: String,
    val accentTextColor: AccentTextColor,
    val theme: AccountTheme,
    /** True shows the device's dark theme setting instead of [theme], which stays stored beside it. */
    val followSystemAppearance: Boolean,
    val reviewReactionAnimationsEnabled: Boolean,
    val aiChatSuggestionsEnabled: Boolean,
    val reviewTiming: ReviewTimingPreferences,
    val reviewTimingStatus: ReviewTimingStatus?,
    /**
     * The product-analytics off switch. Null is "nobody answered", which reads as on: the basis is
     * legitimate interest and nothing prompts for it, so only an explicit false opts out.
     */
    val productAnalyticsEnabled: Boolean?,
    /** Null is a legacy cache awaiting initialization; network snapshots require a boolean. */
    val firstReviewOnboardingCompleted: Boolean?,
    val firstCardAdditionOnboardingCompleted: Boolean?,
    val firstCardAdditionOnboardingReset: FirstCardAdditionReset?,
    val aiChatSuggestionsRevision: String? = null
) {
    init {
        require(Regex("^#[0-9A-F]{6}$").matches(accentColor)) {
            "Account preference accentColor must be an uppercase #RRGGBB color: $accentColor"
        }
    }
}

// An explicit null cutoff is distinct from a legacy response that omits it.
data class FirstCardAdditionReset(val at: Instant?)

/**
 * Who asked for the analytics value beside it in one `PATCH /v1/me/preferences`.
 *
 * [USER_ACTION] is the person pressing the control on this device, now, with the control still
 * waiting on the result. [RECONCILIATION] is this device carrying over an answer it has been
 * holding, given at a time nothing in the request records and possibly for another identity.
 *
 * The route refuses a [RECONCILIATION] that would loosen a stored refusal and answers with the
 * stored value instead, so a remembered opt-in cannot revert an opt-out taken since on another
 * device. A [USER_ACTION] is always stored, which is what keeps the switch reversible by the
 * control that moved it. An omitted origin means `user_action` on the route, which is what every
 * client sent before the field existed.
 */
enum class AnalyticsPreferenceWriteOrigin(val wireValue: String) {
    USER_ACTION("user_action"),
    RECONCILIATION("reconciliation")
}

/** Mirrors `PATCH /v1/me/preferences`: a null field is one this update leaves alone. */
@ConsistentCopyVisibility
data class AccountPreferencesUpdate private constructor(
    val accentColor: String?,
    val accentTextColor: AccentTextColor?,
    /** Sent alone; the route then stores `followSystemAppearance = false`. */
    val theme: AccountTheme?,
    /** Only `true` is sent, alone; choosing Dark or Light turns it off through [theme]. */
    val followSystemAppearance: Boolean?,
    val reviewReactionAnimationsEnabled: Boolean?,
    val aiChatSuggestionsEnabled: Boolean?,
    val legacySuggestionsSource: String?,
    val expectedSuggestionsRevision: String?,
    val productAnalyticsEnabled: Boolean?,
    /**
     * Who asked for [productAnalyticsEnabled]. Null leaves the route's `user_action` default, which
     * is what the controls a person presses want, so only a carried-over answer names it.
     */
    val productAnalyticsEnabledOrigin: AnalyticsPreferenceWriteOrigin?,
    /** The interface language the app displays, as the BCP 47 tag analytics sends as `uiLocale`. */
    val locale: String?,
    val firstReviewOnboardingCompleted: Boolean?,
    val firstCardAdditionOnboardingCompleted: Boolean?,
    val reviewTiming: ReviewTimingEdit?
) {
    constructor(
        accentColor: String?,
        accentTextColor: AccentTextColor?,
        theme: AccountTheme?,
        followSystemAppearance: Boolean?,
        reviewReactionAnimationsEnabled: Boolean?,
        aiChatSuggestionsEnabled: Boolean?,
        productAnalyticsEnabled: Boolean?,
        productAnalyticsEnabledOrigin: AnalyticsPreferenceWriteOrigin? = null,
        locale: String?,
        firstReviewOnboardingCompleted: Boolean?,
        firstCardAdditionOnboardingCompleted: Boolean?,
        legacySuggestionsSource: String? = null,
        expectedSuggestionsRevision: String? = null
    ) : this(
        accentColor, accentTextColor, theme, followSystemAppearance, reviewReactionAnimationsEnabled,
        aiChatSuggestionsEnabled, legacySuggestionsSource, expectedSuggestionsRevision,
        productAnalyticsEnabled, productAnalyticsEnabledOrigin, locale,
        firstReviewOnboardingCompleted, firstCardAdditionOnboardingCompleted, null
    )

    constructor(reviewTiming: ReviewTimingEdit) : this(
        accentColor = null,
        accentTextColor = null,
        theme = null,
        followSystemAppearance = null,
        reviewReactionAnimationsEnabled = null,
        aiChatSuggestionsEnabled = null,
        legacySuggestionsSource = null,
        expectedSuggestionsRevision = null,
        productAnalyticsEnabled = null,
        productAnalyticsEnabledOrigin = null,
        locale = null,
        firstReviewOnboardingCompleted = null,
        firstCardAdditionOnboardingCompleted = null,
        reviewTiming = reviewTiming
    )
}

/** The app language this install last saved to `PATCH /v1/me/preferences`, and the user it was saved for. */
data class SavedAppLocale(
    val userId: String,
    val locale: String
)

fun defaultAccountPreferences(): AccountPreferences {
    return AccountPreferences(
        accentColor = defaultAccentColor,
        accentTextColor = AccentTextColor.AUTOMATIC,
        theme = AccountTheme.DARK,
        followSystemAppearance = false,
        reviewReactionAnimationsEnabled = true,
        aiChatSuggestionsEnabled = true,
        reviewTiming = defaultReviewTimingPreferences(),
        reviewTimingStatus = null,
        productAnalyticsEnabled = null,
        firstReviewOnboardingCompleted = false,
        firstCardAdditionOnboardingCompleted = null,
        firstCardAdditionOnboardingReset = null
    )
}

fun isProductAnalyticsEnabled(preferences: AccountPreferences): Boolean {
    return preferences.productAnalyticsEnabled != false
}

fun applyAccountPreferencesUpdate(
    preferences: AccountPreferences,
    update: AccountPreferencesUpdate
): AccountPreferences {
    return preferences.copy(
        accentColor = update.accentColor ?: preferences.accentColor,
        accentTextColor = update.accentTextColor ?: preferences.accentTextColor,
        theme = update.theme ?: preferences.theme,
        followSystemAppearance = update.followSystemAppearance
            ?: if (update.theme != null) false else preferences.followSystemAppearance,
        reviewReactionAnimationsEnabled = update.reviewReactionAnimationsEnabled
            ?: preferences.reviewReactionAnimationsEnabled,
        aiChatSuggestionsEnabled = update.aiChatSuggestionsEnabled ?: preferences.aiChatSuggestionsEnabled,
        reviewTiming = update.reviewTiming?.update?.let(preferences.reviewTiming::applying) ?: preferences.reviewTiming,
        productAnalyticsEnabled = update.productAnalyticsEnabled ?: preferences.productAnalyticsEnabled,
        firstReviewOnboardingCompleted = update.firstReviewOnboardingCompleted ?: preferences.firstReviewOnboardingCompleted,
        firstCardAdditionOnboardingCompleted = update.firstCardAdditionOnboardingCompleted
            ?: preferences.firstCardAdditionOnboardingCompleted
    )
}

data class CloudAccountSnapshot(
    val userId: String,
    val email: String?,
    val preferences: AccountPreferences,
    val workspaces: List<CloudWorkspaceSummary>,
    val authenticatedIdentity: CloudAuthenticatedAccountIdentity?,
    /** Null when GET /me has no `reviewPrompts`, which keeps the current config. */
    val reviewPromptConfig: RemoteReviewPromptConfig?
) {
    constructor(
        userId: String,
        email: String?,
        preferences: AccountPreferences,
        workspaces: List<CloudWorkspaceSummary>
    ) : this(userId, email, preferences, workspaces, null, null)
}

data class CloudAuthenticatedAccountIdentity(
    val originalClientUserId: String,
    val canonicalAccountId: String,
    val linkedAccountIds: List<String>
)

/** Only freshly authenticated metadata can project a credential onto the persisted local owner. */
fun CloudAccountSnapshot.preservingLocalAccountIdentity(settings: CloudSettings): CloudAccountSnapshot {
    if (settings.cloudState != CloudAccountState.LINKED) {
        return this
    }
    val identity: CloudAuthenticatedAccountIdentity = authenticatedIdentity ?: return this
    val localUserId: String? = settings.linkedUserId
    if (localUserId.isNullOrBlank() || localUserId !in identity.linkedAccountIds) {
        return this
    }
    return copy(userId = localUserId)
}

data class CardSyncPayload(
    val cardId: String,
    // Omit status on legacy or status-independent writes so they preserve the remote value.
    val status: CardStatus?,
    val frontText: String,
    val backText: String,
    val cardType: String,
    val metadata: CardMetadata,
    val tags: List<String>,
    // TODO: Remove legacy effortLevel once the backend wire contract drops it.
    val effortLevel: String,
    val dueAt: String?,
    val createdAt: String,
    val reps: Int,
    val lapses: Int,
    val fsrsCardState: String,
    val fsrsStepIndex: Int?,
    val fsrsStability: Double?,
    val fsrsDifficulty: Double?,
    val fsrsLastReviewedAt: String?,
    val fsrsScheduledDays: Int?,
    val deletedAt: String?
)

data class DeckSyncPayload(
    val deckId: String,
    val name: String,
    val filterDefinition: DeckFilterDefinition,
    val createdAt: String,
    val deletedAt: String?
)

data class WorkspaceSchedulerSettingsSyncPayload(
    val algorithm: String,
    val desiredRetention: Double,
    val learningStepsMinutes: List<Int>,
    val relearningStepsMinutes: List<Int>,
    val maximumIntervalDays: Int,
    val enableFuzz: Boolean
)

data class ReviewEventSyncPayload(
    val reviewEventId: String,
    val cardId: String,
    val clientEventId: String,
    val rating: Int,
    val reviewedAtClient: String,
    val reviewedTimeZone: String?
)

data class PracticeHistoryAnswer(
    val attemptId: String,
    val workspaceId: String,
    val cardId: String,
    val sessionId: String,
    val rating: Int,
    val answeredAtMillis: Long,
    val timeZone: String,
    val localDate: String,
    val delaySeconds: Int,
    val shownEarly: Boolean,
    val answeredAtServer: String,
    val practiceSequenceId: Long
)

data class PracticeHistoryPage(
    val practiceAnswers: List<PracticeHistoryAnswer>,
    val nextPracticeSequenceId: Long,
    val practiceHasMore: Boolean
)

data class MediaAssetSyncPayload(
    val mediaAssetId: String,
    val workspaceId: String,
    val mimeType: String,
    val sizeBytes: Long,
    val sha256: String,
    val sourceUrl: String?,
    val createdAt: String,
    val deletedAt: String?
)

sealed interface SyncOperationPayload {
    data class Card(
        val payload: CardSyncPayload,
        val contentOnly: Boolean
    ) : SyncOperationPayload

    data class Study(
        val entry: StudyEntry,
        val dependsOnOperationId: String?
    ) : SyncOperationPayload

    data class GuestDemoCleanup(
        val expectedLastOperationId: String,
        val expectedClientUpdatedAt: String
    ) : SyncOperationPayload

    data class Deck(
        val payload: DeckSyncPayload
    ) : SyncOperationPayload

    data class WorkspaceSchedulerSettings(
        val payload: WorkspaceSchedulerSettingsSyncPayload
    ) : SyncOperationPayload

    data class MediaAsset(
        val payload: MediaAssetSyncPayload
    ) : SyncOperationPayload

    data class ReviewEvent(
        val payload: ReviewEventSyncPayload
    ) : SyncOperationPayload

    data class ReviewDeferral(
        val cardId: String,
        val deferredUntil: String,
        val fsrsLastReviewedAt: String?,
        val maintenanceRevision: Long
    ) : SyncOperationPayload {
        init {
            require(maintenanceRevision in 0L..9007199254740991L) { "Invalid deferral maintenance revision." }
        }
    }

    data class PracticeAnswer(
        val attemptId: String,
        val cardId: String,
        val sessionId: String,
        val rating: Int,
        val answeredAtClient: String,
        val timeZone: String,
        val delaySeconds: Int,
        val shownEarly: Boolean
    ) : SyncOperationPayload {
        init {
            require(rating in 0..3 && delaySeconds > 0) { "Invalid practice rating or delay." }
        }
    }
}

data class SyncOperation(
    val operationId: String,
    val entityType: SyncEntityKind,
    val entityId: String,
    val action: SyncAction,
    val clientUpdatedAt: String,
    val statusOnly: Boolean,
    val payload: SyncOperationPayload
)

data class PersistedOutboxEntry(
    val operationId: String,
    val workspaceId: String,
    val createdAtMillis: Long,
    val attemptCount: Int,
    val lastError: String,
    val operation: SyncOperation,
    val cardAdditionOwner: String?
)

enum class AppMetadataStorage {
    ROOM_SQLITE
}

sealed interface AppMetadataSyncStatus {
    data object NotConnected : AppMetadataSyncStatus

    data object SignInCompleteChooseWorkspace : AppMetadataSyncStatus

    data object GuestAiSession : AppMetadataSyncStatus

    data object Synced : AppMetadataSyncStatus

    data object Syncing : AppMetadataSyncStatus

    data class Message(
        val text: String
    ) : AppMetadataSyncStatus
}

data class AppMetadataSummary(
    val currentWorkspaceName: String?,
    val workspaceName: String?,
    val deckCount: Int,
    val cardCount: Int,
    val localStorage: AppMetadataStorage,
    val syncStatus: AppMetadataSyncStatus
)

data class DeviceDiagnosticsSummary(
    val workspaceId: String,
    val workspaceName: String,
    val outboxEntriesCount: Int,
    val lastSyncCursor: String?,
    val lastSyncAttemptAtMillis: Long?,
    val lastSuccessfulSyncAtMillis: Long?,
    val lastSyncErrorMessage: String?
)

data class LocalSyncDiagnosticsSummary(
    val cardsSync: LocalSyncDiagnosticsCardsSync,
    val managedMediaSync: LocalSyncDiagnosticsManagedMediaSync,
    val problemRecords: LocalSyncDiagnosticsProblemRecords
)

data class LocalSyncDiagnosticsCardsSync(
    val workspaceId: String,
    val installationId: String,
    val cloudState: CloudAccountState,
    val localActiveCards: Int,
    val localDeletedCards: Int,
    val pendingCardOperations: Int,
    val failedCardOperations: Int,
    val oldestPendingCardOperationAtMillis: Long?,
    val latestCardSyncSuccessAtMillis: Long?,
    val hotStateHydrated: Boolean,
    val hotCursor: String?,
    val reviewCursor: Long?,
    val latestSyncError: String?
)

data class LocalSyncDiagnosticsManagedMediaSync(
    val localActiveMediaAssets: Int,
    val deletedMediaAssets: Int,
    val localMediaBlobs: Int,
    val localMediaBytes: Long,
    val referencedMediaInCards: Int,
    val referencesMissingLocalAsset: Int,
    val assetsMissingLocalBlob: Int,
    val pendingMediaUploads: Int,
    val failedMediaUploads: Int,
    val pendingMediaDownloads: Int?,
    val failedMediaDownloads: Int?,
    val oldestPendingMediaTransferAtMillis: Long?,
    val latestMediaUploadSuccessAtMillis: Long?,
    val latestMediaDownloadCacheSuccessAtMillis: Long?,
    val latestMediaTransferError: String?
)

data class LocalSyncDiagnosticsProblemRecords(
    val failedCardOutboxEntries: List<LocalSyncDiagnosticsCardOutboxProblem>,
    val failedMediaTransfers: List<LocalSyncDiagnosticsMediaTransferProblem>,
    val missingMediaReferences: List<LocalSyncDiagnosticsMissingMediaReferenceProblem>,
    val assetsMissingLocalBlob: List<LocalSyncDiagnosticsMissingMediaBlobProblem>
)

data class LocalSyncDiagnosticsCardOutboxProblem(
    val operationId: String,
    val cardId: String,
    val createdAtMillis: Long,
    val attemptCount: Int,
    val lastError: String?
)

data class LocalSyncDiagnosticsMediaTransferProblem(
    val transferId: String,
    val mediaAssetId: String,
    val kind: String,
    val status: String,
    val createdAtMillis: Long,
    val attemptCount: Int,
    val lastError: String?
)

data class LocalSyncDiagnosticsMissingMediaReferenceProblem(
    val cardId: String,
    val mediaAssetId: String
)

data class LocalSyncDiagnosticsMissingMediaBlobProblem(
    val mediaAssetId: String,
    val sha256: String
)
