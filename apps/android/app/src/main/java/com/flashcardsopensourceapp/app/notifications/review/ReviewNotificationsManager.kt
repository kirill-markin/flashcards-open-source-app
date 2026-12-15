package com.flashcardsopensourceapp.app.notifications.review

import android.app.NotificationManager
import android.content.Context
import android.service.notification.StatusBarNotification
import android.util.Log
import androidx.core.app.NotificationManagerCompat
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.await
import com.flashcardsopensourceapp.app.notifications.NotificationDelayRange
import com.flashcardsopensourceapp.app.notifications.NotificationDeliveryGate
import com.flashcardsopensourceapp.app.notifications.NotificationExpectedWorkInfoReadback
import com.flashcardsopensourceapp.app.notifications.calculateNotificationDelayRange
import com.flashcardsopensourceapp.app.notifications.emptyNotificationDelayRange
import com.flashcardsopensourceapp.app.notifications.hasMissingExpectedWorkNames
import com.flashcardsopensourceapp.app.notifications.hasNotificationPermission
import com.flashcardsopensourceapp.app.notifications.hasOnlyCancelledOrFailedExpectedWork
import com.flashcardsopensourceapp.app.notifications.loadExpectedWorkInfoReadback
import com.flashcardsopensourceapp.app.notifications.loadWorkInfoStateCountsByTag
import com.flashcardsopensourceapp.app.notifications.reviewReminderNotificationKind
import com.flashcardsopensourceapp.app.notifications.reviewNotificationChannelId
import com.flashcardsopensourceapp.app.observability.renderSanitizedThrowableLogFields
import com.flashcardsopensourceapp.core.observability.AndroidBreadcrumbEvent
import com.flashcardsopensourceapp.core.observability.AndroidNotificationSchedulingDiagnostic
import com.flashcardsopensourceapp.core.observability.AndroidWarningIssueEvent
import com.flashcardsopensourceapp.core.observability.AndroidWorkInfoStateCounts
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.core.observability.analytics.Analytics
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsEvent
import com.flashcardsopensourceapp.core.observability.analytics.AnalyticsNotificationKind
import com.flashcardsopensourceapp.core.ui.R as CoreUiR
import com.flashcardsopensourceapp.core.ui.content.makeMarkdownPlainText
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.review.loadTopActiveReviewCard
import com.flashcardsopensourceapp.data.local.model.cards.DeckFilterDefinition
import com.flashcardsopensourceapp.data.local.model.cards.decodeDeckFilterDefinitionJson
import com.flashcardsopensourceapp.data.local.model.cards.normalizeTagKey
import com.flashcardsopensourceapp.data.local.model.review.ReviewFilter
import com.flashcardsopensourceapp.data.local.model.review.makeReviewTagFilter
import com.flashcardsopensourceapp.data.local.model.review.resolveReviewTagFilter
import com.flashcardsopensourceapp.data.local.notifications.CurrentReviewNotificationCard
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationMode
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsReconcileTrigger
import com.flashcardsopensourceapp.data.local.notifications.ReviewNotificationsStore
import com.flashcardsopensourceapp.data.local.notifications.ScheduledReviewNotificationPayload
import com.flashcardsopensourceapp.data.local.notifications.StrictRemindersStore
import com.flashcardsopensourceapp.data.local.notifications.appNotificationWorkLimit
import com.flashcardsopensourceapp.data.local.notifications.buildFallbackDailyReminderPayloads
import com.flashcardsopensourceapp.data.local.notifications.buildFallbackInactivityReminderPayloads
import com.flashcardsopensourceapp.data.local.notifications.buildDailyReminderPayloads
import com.flashcardsopensourceapp.data.local.notifications.buildInactivityReminderPayloads
import com.flashcardsopensourceapp.data.local.notifications.makePersistedReviewFilter
import com.flashcardsopensourceapp.data.local.notifications.mergeReportedScheduledNotifications
import com.flashcardsopensourceapp.data.local.notifications.reviewNotificationWorkLimit
import com.flashcardsopensourceapp.data.local.notifications.reviewReminderScheduledNotificationIdentities
import com.flashcardsopensourceapp.data.local.notifications.strictReminderWorkLimit
import com.flashcardsopensourceapp.data.local.notifications.unreportedScheduledNotificationIdentities
import com.flashcardsopensourceapp.data.local.repository.ReviewRepository
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import com.flashcardsopensourceapp.feature.review.reviewTextProvider
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.channels.ClosedSendChannelException
import kotlinx.coroutines.launch
import java.time.ZoneId
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

const val reviewNotificationFrontTextDataKey: String = "frontText"
const val reviewNotificationRequestIdDataKey: String = "requestId"
const val reviewNotificationWorkspaceIdDataKey: String = "workspaceId"
const val reviewNotificationWorkTag: String = "review-notification"
private const val reviewNotificationsManagerLogTag: String = "ReviewNotificationsManager"

private sealed interface ReviewSourceRefresh {
    data class Ready(val frontText: String) : ReviewSourceRefresh
    data object Stale : ReviewSourceRefresh
    data object Suppressed : ReviewSourceRefresh
}

private data class ReviewNotificationsReconcileCommand(
    val trigger: ReviewNotificationsReconcileTrigger,
    val nowMillis: Long,
    val generation: Long,
    val requiresDeliveredCleanup: Boolean,
    val completion: CompletableDeferred<Unit>?
)

private data class ReviewNotificationsReconcileBatch(
    val trigger: ReviewNotificationsReconcileTrigger,
    val nowMillis: Long,
    val generation: Long,
    val requiresDeliveredCleanup: Boolean,
    val completions: List<CompletableDeferred<Unit>>
) {
    fun merge(command: ReviewNotificationsReconcileCommand): ReviewNotificationsReconcileBatch {
        return ReviewNotificationsReconcileBatch(
            // A question refresh must not replace an explicit scheduling request in the same batch.
            trigger = if (command.trigger == ReviewNotificationsReconcileTrigger.REVIEW_QUEUE_CHANGED) {
                trigger
            } else command.trigger,
            nowMillis = command.nowMillis,
            generation = command.generation,
            requiresDeliveredCleanup = requiresDeliveredCleanup || command.requiresDeliveredCleanup,
            completions = if (command.completion == null) {
                completions
            } else {
                completions + command.completion
            }
        )
    }
}

private fun makeReviewNotificationsReconcileBatch(
    command: ReviewNotificationsReconcileCommand
): ReviewNotificationsReconcileBatch {
    return ReviewNotificationsReconcileBatch(
        trigger = command.trigger,
        nowMillis = command.nowMillis,
        generation = command.generation,
        requiresDeliveredCleanup = command.requiresDeliveredCleanup,
        completions = listOfNotNull(command.completion)
    )
}

class ReviewNotificationsManager(
    private val context: Context,
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val currentWorkspaceIdProvider: suspend () -> String?,
    private val reviewPreferencesStore: ReviewPreferencesStore,
    private val reviewNotificationsStore: ReviewNotificationsStore,
    private val strictRemindersStore: StrictRemindersStore,
    private val notificationDeliveryGate: NotificationDeliveryGate,
    private val observability: AppObservability,
    private val analytics: Analytics,
    private val appVersion: String?,
    private val versionCode: Int?
) {
    private val workManager: WorkManager = WorkManager.getInstance(context)
    private val scopeJob = SupervisorJob()
    private val scope = CoroutineScope(scopeJob + Dispatchers.Default)
    private val reconcileRequestSequence = AtomicLong(0)
    private val reconcileCommandChannel = Channel<ReviewNotificationsReconcileCommand>(
        capacity = Channel.UNLIMITED
    )
    private val isClosed = AtomicBoolean(false)
    private val reconcileProcessorJob = scope.launch {
        var deliveredCleanupRequired = false
        for (firstCommand in reconcileCommandChannel) {
            var batch = makeReviewNotificationsReconcileBatch(command = firstCommand)
            while (true) {
                val nextCommand = reconcileCommandChannel.tryReceive().getOrNull() ?: break
                batch = batch.merge(command = nextCommand)
            }
            deliveredCleanupRequired = deliveredCleanupRequired || batch.requiresDeliveredCleanup
            try {
                reconcileCurrentWorkspaceReviewNotifications(
                    trigger = batch.trigger,
                    nowMillis = batch.nowMillis,
                    generation = batch.generation,
                    shouldClearDeliveredReviewNotifications = deliveredCleanupRequired,
                    onDeliveredCleanupCompleted = {
                        deliveredCleanupRequired = false
                    }
                )
                batch.completions.forEach { completion ->
                    completion.complete(Unit)
                }
            } catch (error: CancellationException) {
                batch.completions.forEach { completion ->
                    completion.completeExceptionally(error)
                }
                throw error
            } catch (error: Exception) {
                batch.completions.forEach { completion ->
                    completion.completeExceptionally(error)
                }
                Log.e(
                    reviewNotificationsManagerLogTag,
                    "event=review_notifications_reconcile_failed " +
                        "trigger=${batch.trigger.name.lowercase()} " +
                        "generation=${batch.generation} " +
                        "awaited=${batch.completions.isNotEmpty()} " +
                        "delivered_cleanup_required=$deliveredCleanupRequired " +
                        renderSanitizedThrowableLogFields(error = error)
                )
            }
        }
    }

    internal suspend fun reconcileIfReviewSourceChanged(
        workspaceId: String?,
        cardId: String?,
        filterMatchesNone: Boolean,
        reviewRepository: ReviewRepository
    ) {
        if (workspaceId == null || !reviewNotificationsStore.loadSettings().isEnabled ||
            !hasNotificationPermission(context = context)
        ) return
        try {
            notificationDeliveryGate.runExclusive {
                val scheduled = reviewNotificationsStore.loadScheduledPayloads()
                val now = System.currentTimeMillis()
                // A filtered fallback can lose its last matching tag while both card IDs stay null.
                val changed = scheduled.filter {
                    it.workspaceId == workspaceId && (it.cardId != cardId || filterMatchesNone)
                }
                if (scheduled.isEmpty() || changed.any { it.scheduledAtMillis > now }) {
                    reconcileCurrentWorkspaceReviewNotifications(
                        trigger = ReviewNotificationsReconcileTrigger.REVIEW_QUEUE_CHANGED,
                        nowMillis = now
                    )
                }
                clearIneligibleDeliveredQuestions(
                    workspaceId = workspaceId,
                    occurrences = changed.filter { it.cardId != null && it.scheduledAtMillis <= now },
                    reviewRepository = reviewRepository
                )
            }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            Log.e(
                reviewNotificationsManagerLogTag,
                "event=review_notification_source_refresh_failed workspace_id=$workspaceId " +
                    renderSanitizedThrowableLogFields(error = error)
            )
        }
    }

    private suspend fun clearIneligibleDeliveredQuestions(
        workspaceId: String,
        occurrences: List<ScheduledReviewNotificationPayload>,
        reviewRepository: ReviewRepository
    ) {
        if (occurrences.isEmpty()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        val delivered = manager.activeNotifications.filter(::isReviewReminderNotification).associateBy { it.tag }
        val candidates = occurrences.filter { reviewReminderNotificationTag(it.requestId) in delivered }
        // A question can still be eligible after another card moves ahead of it.
        for ((id, reminders) in candidates.groupBy { it.cardId }) {
            if (id == null || reviewRepository.loadActiveReviewCard(ReviewFilter.AllCards, id) != null) continue
            if (currentWorkspaceIdProvider() != workspaceId) return
            for (reminder in reminders) {
                val notification = delivered.getValue(reviewReminderNotificationTag(reminder.requestId))
                manager.cancel(notification.tag, notification.id)
            }
        }
    }

    // WorkManager owns the occurrence. Its original text may predate a hold or its expiry.
    internal suspend fun refreshReviewSource(
        workspaceId: String,
        matches: (ScheduledReviewNotificationPayload) -> Boolean
    ): String? {
        val source = refreshScheduledReviewSource(workspaceId, matches)
        return (source as? ReviewSourceRefresh.Ready)?.frontText
    }

    private suspend fun refreshScheduledReviewSource(
        workspaceId: String,
        matches: (ScheduledReviewNotificationPayload) -> Boolean
    ): ReviewSourceRefresh {
        if (preferencesStore.currentCloudSettings().activeWorkspaceId != workspaceId) return ReviewSourceRefresh.Stale
        val scheduled = reviewNotificationsStore.loadScheduledPayloads()
        if (scheduled.none { it.workspaceId == workspaceId && matches(it) }) return ReviewSourceRefresh.Stale
        val filterPlan = loadReviewNotificationFilterPlan(
            workspaceId = workspaceId,
            selectedReviewFilter = reviewPreferencesStore.loadSelectedReviewFilter(workspaceId)
        )
        val plan = when (filterPlan) {
            is ReviewNotificationFilterPlan.Schedule -> filterPlan
            ReviewNotificationFilterPlan.SuppressScheduledPayloads -> return ReviewSourceRefresh.Suppressed
        }
        val card = loadCurrentReviewNotificationCard(workspaceId, plan.queryReviewFilter, System.currentTimeMillis())
        val text = card?.frontText ?: reviewTextProvider(context = context).notificationFallbackFrontText
        val filter = makePersistedReviewFilter(plan.payloadReviewFilter)
        val updated = scheduled.map { payload ->
            if (payload.workspaceId == workspaceId && matches(payload)) {
                payload.copy(reviewFilter = filter, cardId = card?.cardId, frontText = text)
            } else payload
        }
        if (updated != scheduled) reviewNotificationsStore.saveScheduledPayloads(updated)
        return ReviewSourceRefresh.Ready(text)
    }

    fun reconcileCurrentWorkspaceReviewNotifications(
        trigger: ReviewNotificationsReconcileTrigger,
        nowMillis: Long
    ) {
        enqueueReconcileCommandIfOpen(
            command = makeReconcileCommand(
                trigger = trigger,
                nowMillis = nowMillis,
                completion = null
            )
        )
    }

    suspend fun reconcileCurrentWorkspaceReviewNotificationsAndWait(
        trigger: ReviewNotificationsReconcileTrigger,
        nowMillis: Long
    ) {
        val completion = CompletableDeferred<Unit>()
        enqueueRequiredReconcileCommand(
            command = makeReconcileCommand(
                trigger = trigger,
                nowMillis = nowMillis,
                completion = completion
            )
        )
        completion.await()
    }

    suspend fun close() {
        if (isClosed.compareAndSet(false, true).not()) {
            return
        }
        reconcileCommandChannel.close()
        reconcileProcessorJob.cancelAndJoin()
        val closeError = CancellationException("Review notifications manager is closed.")
        while (true) {
            val pendingCommand = reconcileCommandChannel.tryReceive().getOrNull() ?: break
            pendingCommand.completion?.completeExceptionally(closeError)
        }
        scopeJob.cancelAndJoin()
    }

    private fun makeReconcileCommand(
        trigger: ReviewNotificationsReconcileTrigger,
        nowMillis: Long,
        completion: CompletableDeferred<Unit>?
    ): ReviewNotificationsReconcileCommand {
        val settings = reviewNotificationsStore.loadSettings()
        return ReviewNotificationsReconcileCommand(
            trigger = trigger,
            nowMillis = nowMillis,
            generation = reconcileRequestSequence.incrementAndGet(),
            requiresDeliveredCleanup = trigger.shouldClearDeliveredReviewNotifications || settings.isEnabled.not(),
            completion = completion
        )
    }

    private fun enqueueReconcileCommandIfOpen(command: ReviewNotificationsReconcileCommand) {
        if (tryEnqueueReconcileCommand(command = command)) {
            return
        }
        Log.w(
            reviewNotificationsManagerLogTag,
            "event=review_notifications_reconcile_rejected " +
                "trigger=${command.trigger.name.lowercase()} generation=${command.generation} manager_closed=true"
        )
    }

    private fun enqueueRequiredReconcileCommand(command: ReviewNotificationsReconcileCommand) {
        if (tryEnqueueReconcileCommand(command = command)) {
            return
        }
        throw IllegalStateException("Review notifications manager is closed.")
    }

    private fun tryEnqueueReconcileCommand(command: ReviewNotificationsReconcileCommand): Boolean {
        if (isClosed.get()) {
            return false
        }
        val result = reconcileCommandChannel.trySend(command)
        if (result.isSuccess) {
            return true
        }
        val sendException = result.exceptionOrNull()
        if (isClosed.get() || sendException is ClosedSendChannelException) {
            return false
        }
        throw IllegalStateException(
            "Review notifications reconciliation could not be enqueued.",
            sendException
        )
    }

    private suspend fun reconcileCurrentWorkspaceReviewNotifications(
        trigger: ReviewNotificationsReconcileTrigger,
        nowMillis: Long,
        generation: Long,
        shouldClearDeliveredReviewNotifications: Boolean,
        onDeliveredCleanupCompleted: () -> Unit
    ) {
        val workspaceId = currentWorkspaceIdProvider()
        if (workspaceId == null) {
            clearReviewScheduling()
            clearDeliveredReviewReminderNotifications()
            onDeliveredCleanupCompleted()
            return
        }
        val strictRemindersSettings = strictRemindersStore.loadStrictRemindersSettings()
        val strictRemindersEnabled: Boolean = strictRemindersSettings.isEnabled
        val workLimit: Int = reviewNotificationWorkLimit(strictRemindersSettings = strictRemindersSettings)
        val permissionAllowed: Boolean = hasNotificationPermission(context = context)
        reviewNotificationsStore.migrateLegacySettings(currentWorkspaceId = workspaceId)
        val storedScheduledCountBefore: Int = reviewNotificationsStore.loadScheduledPayloads().size
        if (trigger == ReviewNotificationsReconcileTrigger.REVIEW_QUEUE_CHANGED &&
            !shouldClearDeliveredReviewNotifications && storedScheduledCountBefore > 0 &&
            permissionAllowed && reviewNotificationsStore.loadSettings().isEnabled
        ) {
            val source = notificationDeliveryGate.runExclusive {
                val now = System.currentTimeMillis()
                refreshScheduledReviewSource(workspaceId) { it.scheduledAtMillis > now }
            }
            if (source == ReviewSourceRefresh.Suppressed && currentWorkspaceIdProvider() == workspaceId) {
                clearReviewScheduling()
            }
            return
        }
        emitReviewSchedulingBreadcrumb(
            diagnostic = makeReviewSchedulingDiagnostic(
                stage = "reconcile_start",
                trigger = trigger,
                workspaceId = workspaceId,
                permissionAllowed = permissionAllowed,
                plannedCount = null,
                workLimit = workLimit,
                strictRemindersEnabled = strictRemindersEnabled,
                storedScheduledCountBefore = storedScheduledCountBefore,
                storedScheduledCountAfter = null,
                tagWorkStateCounts = null,
                expectedWorkReadback = null,
                delayRange = emptyNotificationDelayRange(),
                generation = generation
            )
        )

        clearReviewScheduling()
        var deliveredCleanupCompleted = false
        if (shouldClearDeliveredReviewNotifications) {
            clearDeliveredReviewReminderNotifications()
            onDeliveredCleanupCompleted()
            deliveredCleanupCompleted = true
        }
        emitReviewSchedulingBreadcrumb(
            diagnostic = makeReviewSchedulingDiagnostic(
                stage = "after_cancel",
                trigger = trigger,
                workspaceId = workspaceId,
                permissionAllowed = permissionAllowed,
                plannedCount = null,
                workLimit = workLimit,
                strictRemindersEnabled = strictRemindersEnabled,
                storedScheduledCountBefore = storedScheduledCountBefore,
                storedScheduledCountAfter = reviewNotificationsStore.loadScheduledPayloads().size,
                tagWorkStateCounts = loadWorkInfoStateCountsByTag(
                    workManager = workManager,
                    workTag = reviewNotificationWorkTag
                ),
                expectedWorkReadback = null,
                delayRange = emptyNotificationDelayRange(),
                generation = generation
            )
        )

        val settings = reviewNotificationsStore.loadSettings()
        if (settings.isEnabled.not()) {
            clearDeliveredReviewReminderNotifications()
            if (deliveredCleanupCompleted.not()) {
                onDeliveredCleanupCompleted()
            }
            saveEmptyReviewSchedulingAndEmitSkippedDiagnostic(
                stage = "settings_disabled",
                trigger = trigger,
                workspaceId = workspaceId,
                permissionAllowed = permissionAllowed,
                workLimit = workLimit,
                strictRemindersEnabled = strictRemindersEnabled,
                storedScheduledCountBefore = storedScheduledCountBefore,
                generation = generation
            )
            return
        }
        if (permissionAllowed.not()) {
            // Keep the internal setting enabled; Android permission alone gates delivery.
            saveEmptyReviewSchedulingAndEmitSkippedDiagnostic(
                stage = "permission_blocked",
                trigger = trigger,
                workspaceId = workspaceId,
                permissionAllowed = permissionAllowed,
                workLimit = workLimit,
                strictRemindersEnabled = strictRemindersEnabled,
                storedScheduledCountBefore = storedScheduledCountBefore,
                generation = generation
            )
            return
        }
        val selectedReviewFilter = reviewPreferencesStore.loadSelectedReviewFilter(
            workspaceId = workspaceId
        )
        val reviewNotificationFilterPlan = loadReviewNotificationFilterPlan(
            workspaceId = workspaceId,
            selectedReviewFilter = selectedReviewFilter
        )
        val scheduledFilterPlan = when (reviewNotificationFilterPlan) {
            is ReviewNotificationFilterPlan.Schedule -> reviewNotificationFilterPlan
            ReviewNotificationFilterPlan.SuppressScheduledPayloads -> {
                saveEmptyReviewSchedulingAndEmitSkippedDiagnostic(
                    stage = "filter_suppressed",
                    trigger = trigger,
                    workspaceId = workspaceId,
                    permissionAllowed = permissionAllowed,
                    workLimit = workLimit,
                    strictRemindersEnabled = strictRemindersEnabled,
                    storedScheduledCountBefore = storedScheduledCountBefore,
                    generation = generation
                )
                return
            }
        }
        val persistedPayloadReviewFilter = makePersistedReviewFilter(
            reviewFilter = scheduledFilterPlan.payloadReviewFilter
        )

        val currentCard = loadCurrentReviewNotificationCard(
            workspaceId = workspaceId,
            reviewFilter = scheduledFilterPlan.queryReviewFilter,
            nowMillis = nowMillis
        )?.copy(reviewFilter = persistedPayloadReviewFilter)

        val zoneId = ZoneId.systemDefault()
        val payloads = if (currentCard != null) {
            when (settings.selectedMode) {
                ReviewNotificationMode.DAILY -> buildDailyReminderPayloads(
                    workspaceId = workspaceId,
                    currentCard = currentCard,
                    nowMillis = nowMillis,
                    zoneId = zoneId,
                    settings = settings.daily,
                    workLimit = workLimit
                )

                ReviewNotificationMode.INACTIVITY -> {
                    val lastActiveAtMillis = reviewNotificationsStore.loadLastActiveAtMillis()
                        ?: return saveEmptyReviewSchedulingAndEmitSkippedDiagnostic(
                            stage = "missing_last_active",
                            trigger = trigger,
                            workspaceId = workspaceId,
                            permissionAllowed = permissionAllowed,
                            workLimit = workLimit,
                            strictRemindersEnabled = strictRemindersEnabled,
                            storedScheduledCountBefore = storedScheduledCountBefore,
                            generation = generation
                        )
                    buildInactivityReminderPayloads(
                        workspaceId = workspaceId,
                        currentCard = currentCard,
                        nowMillis = nowMillis,
                        lastActiveAtMillis = lastActiveAtMillis,
                        zoneId = zoneId,
                        settings = settings.inactivity,
                        workLimit = workLimit
                    )
                }
            }
        } else {
            val fallbackFrontText = reviewTextProvider(context = context).notificationFallbackFrontText
            when (settings.selectedMode) {
                ReviewNotificationMode.DAILY -> buildFallbackDailyReminderPayloads(
                    workspaceId = workspaceId,
                    reviewFilter = persistedPayloadReviewFilter,
                    fallbackFrontText = fallbackFrontText,
                    nowMillis = nowMillis,
                    zoneId = zoneId,
                    settings = settings.daily,
                    workLimit = workLimit
                )

                ReviewNotificationMode.INACTIVITY -> {
                    val lastActiveAtMillis = reviewNotificationsStore.loadLastActiveAtMillis()
                        ?: return saveEmptyReviewSchedulingAndEmitSkippedDiagnostic(
                            stage = "missing_last_active",
                            trigger = trigger,
                            workspaceId = workspaceId,
                            permissionAllowed = permissionAllowed,
                            workLimit = workLimit,
                            strictRemindersEnabled = strictRemindersEnabled,
                            storedScheduledCountBefore = storedScheduledCountBefore,
                            generation = generation
                        )
                    buildFallbackInactivityReminderPayloads(
                        workspaceId = workspaceId,
                        reviewFilter = persistedPayloadReviewFilter,
                        fallbackFrontText = fallbackFrontText,
                        nowMillis = nowMillis,
                        lastActiveAtMillis = lastActiveAtMillis,
                        zoneId = zoneId,
                        settings = settings.inactivity,
                        workLimit = workLimit
                    )
                }
            }
        }
        notificationDeliveryGate.runExclusive {
            payloads.forEach { payload ->
                enqueuePayload(payload = payload, nowMillis = nowMillis)
            }
            reviewNotificationsStore.saveScheduledPayloads(payloads = payloads)
        }
        reportScheduledReviewNotifications(
            mode = settings.selectedMode,
            payloads = payloads,
            zoneId = zoneId,
            nowMillis = nowMillis
        )
        val expectedWorkReadback: NotificationExpectedWorkInfoReadback = loadExpectedWorkInfoReadback(
            workManager = workManager,
            expectedUniqueWorkNames = payloads.map { payload ->
                payload.requestId
            }
        )
        val tagWorkStateCounts: AndroidWorkInfoStateCounts = loadWorkInfoStateCountsByTag(
            workManager = workManager,
            workTag = reviewNotificationWorkTag
        )
        val delayRange: NotificationDelayRange = calculateNotificationDelayRange(
            scheduledAtMillisValues = payloads.map { payload ->
                payload.scheduledAtMillis
            },
            nowMillis = nowMillis
        )
        val afterEnqueueDiagnostic: AndroidNotificationSchedulingDiagnostic = makeReviewSchedulingDiagnostic(
            stage = "after_enqueue",
            trigger = trigger,
            workspaceId = workspaceId,
            permissionAllowed = permissionAllowed,
            plannedCount = payloads.size,
            workLimit = workLimit,
            strictRemindersEnabled = strictRemindersEnabled,
            storedScheduledCountBefore = storedScheduledCountBefore,
            storedScheduledCountAfter = reviewNotificationsStore.loadScheduledPayloads().size,
            tagWorkStateCounts = tagWorkStateCounts,
            expectedWorkReadback = expectedWorkReadback,
            delayRange = delayRange,
            generation = generation
        )
        emitReviewSchedulingBreadcrumb(diagnostic = afterEnqueueDiagnostic)
        emitReviewSchedulingWarningIfNeeded(
            diagnostic = afterEnqueueDiagnostic,
            plannedCount = payloads.size,
            expectedWorkReadback = expectedWorkReadback
        )
    }

    /**
     * Removes only already-delivered review reminders from the notification shade.
     *
     * Review reminders are identified by the dedicated review channel and the
     * `review-notification::` tag namespace. Legacy reminders without a tag are
     * also removed as long as they are still posted on the review channel.
     *
     * Public so callers can serialize launcher icon badge cleanup, e.g. when the
     * user disables the "Show app icon badge" toggle.
     */
    suspend fun clearDeliveredReviewReminderNotifications() {
        notificationDeliveryGate.runExclusive {
            clearDeliveredReviewReminderNotificationsInsideGate()
        }
    }

    private fun clearDeliveredReviewReminderNotificationsInsideGate() {
        val notificationManager = context.getSystemService(NotificationManager::class.java)
        val deliveredNotifications = notificationManager.activeNotifications.filter { notification ->
            isReviewReminderNotification(notification = notification)
        }
        if (deliveredNotifications.isEmpty()) {
            return
        }

        val compatManager = NotificationManagerCompat.from(context)
        deliveredNotifications.forEach { notification ->
            val tag = notification.tag
            if (tag == null) {
                compatManager.cancel(notification.id)
            } else {
                compatManager.cancel(tag, notification.id)
            }
        }
    }

    private fun isReviewReminderNotification(notification: StatusBarNotification): Boolean {
        if (notification.packageName != context.packageName) {
            return false
        }

        val postedNotification = notification.notification
        if (postedNotification.channelId != reviewNotificationChannelId) {
            return false
        }

        val tag = notification.tag ?: return true
        return tag.startsWith(reviewReminderNotificationTagPrefix)
    }

    private suspend fun enqueuePayload(
        payload: ScheduledReviewNotificationPayload,
        nowMillis: Long
    ) {
        val delayMillis = maxOf(1L, payload.scheduledAtMillis - nowMillis)
        val inputData = Data.Builder()
            .putString(reviewNotificationFrontTextDataKey, payload.frontText)
            .putString(reviewNotificationRequestIdDataKey, payload.requestId)
            .putString(reviewNotificationWorkspaceIdDataKey, payload.workspaceId)
            .build()
        val request = OneTimeWorkRequestBuilder<ReviewNotificationWorker>()
            .setInitialDelay(delayMillis, TimeUnit.MILLISECONDS)
            .setInputData(inputData)
            .setConstraints(
                Constraints.Builder()
                    .setRequiresBatteryNotLow(false)
                    .build()
            )
            .addTag(reviewNotificationWorkspaceTag(workspaceId = payload.workspaceId))
            .addTag(reviewNotificationWorkTag)
            .build()

        workManager.enqueueUniqueWork(
            payload.requestId,
            ExistingWorkPolicy.REPLACE,
            request
        ).await()
    }

    /**
     * Reports every reminder just enqueued that the ledger has not seen, then records it.
     *
     * The payloads are the enqueued set rather than a readback: `enqueueUniqueWork` is the act of
     * scheduling on this platform, and the readback below exists to catch work WorkManager later
     * dropped, which is not the same question as whether a reminder was scheduled.
     */
    private fun reportScheduledReviewNotifications(
        mode: ReviewNotificationMode,
        payloads: List<ScheduledReviewNotificationPayload>,
        zoneId: ZoneId,
        nowMillis: Long
    ) {
        val reported = reviewNotificationsStore.loadReportedScheduledReviewNotifications()
        val identities = reviewReminderScheduledNotificationIdentities(
            mode = mode,
            payloads = payloads,
            zoneId = zoneId
        )
        val unreported = unreportedScheduledNotificationIdentities(
            identities = identities,
            reported = reported
        )
        repeat(unreported.size) {
            analytics.track(
                event = AnalyticsEvent.NotificationScheduled(
                    notificationKind = AnalyticsNotificationKind.REVIEW_REMINDER
                )
            )
        }
        val merged = mergeReportedScheduledNotifications(
            reported = reported,
            identities = identities,
            nowMillis = nowMillis
        )
        if (merged != reported) {
            reviewNotificationsStore.saveReportedScheduledReviewNotifications(reported = merged)
        }
    }

    private suspend fun clearReviewScheduling() {
        workManager.cancelAllWorkByTag(reviewNotificationWorkTag).await()
        notificationDeliveryGate.runExclusive {
            reviewNotificationsStore.saveScheduledPayloads(payloads = emptyList())
        }
    }

    private suspend fun saveEmptyReviewSchedulingAndEmitSkippedDiagnostic(
        stage: String,
        trigger: ReviewNotificationsReconcileTrigger,
        workspaceId: String,
        permissionAllowed: Boolean,
        workLimit: Int,
        strictRemindersEnabled: Boolean,
        storedScheduledCountBefore: Int,
        generation: Long
    ) {
        reviewNotificationsStore.saveScheduledPayloads(payloads = emptyList())
        emitReviewSchedulingBreadcrumb(
            diagnostic = makeReviewSchedulingDiagnostic(
                stage = stage,
                trigger = trigger,
                workspaceId = workspaceId,
                permissionAllowed = permissionAllowed,
                plannedCount = 0,
                workLimit = workLimit,
                strictRemindersEnabled = strictRemindersEnabled,
                storedScheduledCountBefore = storedScheduledCountBefore,
                storedScheduledCountAfter = reviewNotificationsStore.loadScheduledPayloads().size,
                tagWorkStateCounts = loadWorkInfoStateCountsByTag(
                    workManager = workManager,
                    workTag = reviewNotificationWorkTag
                ),
                expectedWorkReadback = null,
                delayRange = emptyNotificationDelayRange(),
                generation = generation
            )
        )
    }

    private fun makeReviewSchedulingDiagnostic(
        stage: String,
        trigger: ReviewNotificationsReconcileTrigger,
        workspaceId: String,
        permissionAllowed: Boolean,
        plannedCount: Int?,
        workLimit: Int,
        strictRemindersEnabled: Boolean,
        storedScheduledCountBefore: Int?,
        storedScheduledCountAfter: Int?,
        tagWorkStateCounts: AndroidWorkInfoStateCounts?,
        expectedWorkReadback: NotificationExpectedWorkInfoReadback?,
        delayRange: NotificationDelayRange,
        generation: Long
    ): AndroidNotificationSchedulingDiagnostic {
        return AndroidNotificationSchedulingDiagnostic(
            notificationKind = reviewReminderNotificationKind,
            stage = stage,
            trigger = trigger.name.lowercase(),
            requestId = null,
            workspaceId = workspaceId,
            permissionAllowed = permissionAllowed,
            plannedCount = plannedCount,
            workLimit = workLimit,
            appNotificationWorkLimit = appNotificationWorkLimit,
            strictReminderWorkLimit = strictReminderWorkLimit,
            strictRemindersEnabled = strictRemindersEnabled,
            plannedCountEqualsWorkLimit = plannedCount?.let { count ->
                count == workLimit
            },
            storedScheduledCountBefore = storedScheduledCountBefore,
            storedScheduledCountAfter = storedScheduledCountAfter,
            workTag = reviewNotificationWorkTag,
            tagWorkStateCounts = tagWorkStateCounts,
            expectedWorkStateCounts = expectedWorkReadback?.stateCounts,
            expectedWorkNameCount = expectedWorkReadback?.expectedWorkNameCount,
            missingExpectedWorkNameCount = expectedWorkReadback?.missingExpectedWorkNameCount,
            firstScheduledAtMillis = delayRange.firstScheduledAtMillis,
            lastScheduledAtMillis = delayRange.lastScheduledAtMillis,
            minDelaySeconds = delayRange.minDelaySeconds,
            maxDelaySeconds = delayRange.maxDelaySeconds,
            generation = generation,
            managerClosed = null,
            enqueueRejected = null
        )
    }

    private fun emitReviewSchedulingBreadcrumb(diagnostic: AndroidNotificationSchedulingDiagnostic) {
        observability.addBreadcrumb(
            event = AndroidBreadcrumbEvent.NotificationSchedulingBreadcrumb(
                diagnostic = diagnostic,
                appVersion = appVersion,
                clientVersion = appVersion,
                versionCode = versionCode
            )
        )
    }

    private fun emitReviewSchedulingWarningIfNeeded(
        diagnostic: AndroidNotificationSchedulingDiagnostic,
        plannedCount: Int,
        expectedWorkReadback: NotificationExpectedWorkInfoReadback
    ) {
        if (plannedCount == 0) {
            return
        }

        val warningReason: String = when {
            hasMissingExpectedWorkNames(readback = expectedWorkReadback) -> "expected_work_missing"
            hasOnlyCancelledOrFailedExpectedWork(readback = expectedWorkReadback) -> {
                "expected_work_cancelled_or_failed"
            }
            else -> return
        }
        observability.captureWarning(
            event = AndroidWarningIssueEvent.NotificationSchedulingWarning(
                diagnostic = diagnostic,
                warningReason = warningReason,
                appVersion = appVersion,
                clientVersion = appVersion,
                versionCode = versionCode
            )
        )
    }

    private suspend fun loadCurrentReviewNotificationCard(
        workspaceId: String,
        reviewFilter: ReviewFilter,
        nowMillis: Long
    ): CurrentReviewNotificationCard? {
        return when (reviewFilter) {
            ReviewFilter.AllCards -> loadCurrentAllCardsReviewNotificationCard(
                workspaceId = workspaceId,
                nowMillis = nowMillis
            )

            is ReviewFilter.Deck -> loadCurrentDeckReviewNotificationCard(
                workspaceId = workspaceId,
                deckId = reviewFilter.deckId,
                nowMillis = nowMillis
            )

            is ReviewFilter.Tags -> loadCurrentTagsReviewNotificationCard(
                workspaceId = workspaceId,
                tags = reviewFilter.tags,
                nowMillis = nowMillis
            )
        }
    }

    private suspend fun loadReviewNotificationFilterPlan(
        workspaceId: String,
        selectedReviewFilter: ReviewFilter
    ): ReviewNotificationFilterPlan {
        val selectedDeckFilterDefinition = when (selectedReviewFilter) {
            is ReviewFilter.Deck -> loadCurrentWorkspaceDeckFilterDefinitionOrNull(
                workspaceId = workspaceId,
                deckId = selectedReviewFilter.deckId
            )

            ReviewFilter.AllCards,
            is ReviewFilter.Tags -> null
        }

        return resolveReviewNotificationFilterPlan(
            selectedReviewFilter = selectedReviewFilter,
            activeReviewTagNames = loadActiveReviewTagNames(workspaceId = workspaceId),
            selectedDeckFilterDefinition = selectedDeckFilterDefinition
        )
    }

    private suspend fun loadCurrentWorkspaceDeckFilterDefinitionOrNull(
        workspaceId: String,
        deckId: String
    ): DeckFilterDefinition? {
        val deck = database.deckDao().loadDeck(deckId = deckId) ?: return null
        if (deck.workspaceId != workspaceId || deck.deletedAtMillis != null) {
            return null
        }

        return decodeDeckFilterDefinitionJson(filterDefinitionJson = deck.filterDefinitionJson)
    }

    private fun makeReviewNotificationFrontText(card: CardEntity): String {
        return makeMarkdownPlainText(
            markdown = card.frontText,
            emptyImageAltText = context.getString(CoreUiR.string.markdown_preview_image)
        )
    }

    private suspend fun loadCurrentAllCardsReviewNotificationCard(
        workspaceId: String,
        nowMillis: Long
    ): CurrentReviewNotificationCard? {
        val card = loadTopActiveReviewCard(
            database = database,
            preferencesStore = preferencesStore,
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = emptyList()
        ) ?: return null

        return CurrentReviewNotificationCard(
            reviewFilter = makePersistedReviewFilter(reviewFilter = ReviewFilter.AllCards),
            cardId = card.cardId,
            frontText = makeReviewNotificationFrontText(card = card)
        )
    }

    private suspend fun loadCurrentDeckReviewNotificationCard(
        workspaceId: String,
        deckId: String,
        nowMillis: Long
    ): CurrentReviewNotificationCard? {
        val deck = database.deckDao().loadDeck(deckId = deckId)
        if (deck == null || deck.workspaceId != workspaceId || deck.deletedAtMillis != null) {
            return loadCurrentAllCardsReviewNotificationCard(
                workspaceId = workspaceId,
                nowMillis = nowMillis
            )
        }

        val filterDefinition = decodeDeckFilterDefinitionJson(filterDefinitionJson = deck.filterDefinitionJson)
        val card = loadCurrentDeckReviewCardEntity(
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            filterDefinition = filterDefinition
        ) ?: return null

        return CurrentReviewNotificationCard(
            reviewFilter = makePersistedReviewFilter(reviewFilter = ReviewFilter.Deck(deckId = deck.deckId)),
            cardId = card.cardId,
            frontText = makeReviewNotificationFrontText(card = card)
        )
    }

    private suspend fun loadCurrentTagsReviewNotificationCard(
        workspaceId: String,
        tags: List<String>,
        nowMillis: Long
    ): CurrentReviewNotificationCard? {
        val exactTagNames = loadExactStoredReviewTagNames(
            workspaceId = workspaceId,
            requestedTagNames = tags
        )
        if (exactTagNames.isEmpty()) {
            return null
        }

        val card = loadTopActiveReviewCard(
            database = database,
            preferencesStore = preferencesStore,
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = exactTagNames
        ) ?: return null

        return CurrentReviewNotificationCard(
            reviewFilter = makePersistedReviewFilter(
                reviewFilter = makeReviewTagFilter(tagNames = exactTagNames)
            ),
            cardId = card.cardId,
            frontText = makeReviewNotificationFrontText(card = card)
        )
    }

    private suspend fun loadCurrentDeckReviewCardEntity(
        workspaceId: String,
        nowMillis: Long,
        filterDefinition: DeckFilterDefinition
    ): CardEntity? {
        val exactTagNames = loadExactStoredReviewTagNames(
            workspaceId = workspaceId,
            requestedTagNames = filterDefinition.tags
        )
        val hasTagPredicate = filterDefinition.tags.isNotEmpty()
        if (hasTagPredicate && exactTagNames.isEmpty()) {
            return null
        }

        return loadTopActiveReviewCard(
            database = database,
            preferencesStore = preferencesStore,
            workspaceId = workspaceId,
            nowMillis = nowMillis,
            tagNames = exactTagNames
        )
    }

    private suspend fun loadExactStoredReviewTagNames(
        workspaceId: String,
        requestedTagNames: List<String>
    ): List<String> {
        return resolveExactStoredReviewTagNames(
            requestedTagNames = requestedTagNames,
            storedTagNames = loadActiveReviewTagNames(workspaceId = workspaceId)
        )
    }

    private suspend fun loadActiveReviewTagNames(workspaceId: String): List<String> {
        return database.tagDao().loadReviewTagNames(workspaceId = workspaceId)
    }
}

internal sealed interface ReviewNotificationFilterPlan {
    data class Schedule(
        val queryReviewFilter: ReviewFilter,
        val payloadReviewFilter: ReviewFilter
    ) : ReviewNotificationFilterPlan

    data object SuppressScheduledPayloads : ReviewNotificationFilterPlan
}

internal fun resolveReviewNotificationFilterPlan(
    selectedReviewFilter: ReviewFilter,
    activeReviewTagNames: List<String>,
    selectedDeckFilterDefinition: DeckFilterDefinition?
): ReviewNotificationFilterPlan {
    return when (selectedReviewFilter) {
        ReviewFilter.AllCards -> ReviewNotificationFilterPlan.Schedule(
            queryReviewFilter = ReviewFilter.AllCards,
            payloadReviewFilter = ReviewFilter.AllCards
        )
        is ReviewFilter.Tags -> {
            when (
                val resolvedReviewFilter = resolveReviewTagFilter(
                    selectedTagNames = selectedReviewFilter.tags,
                    availableTagNames = activeReviewTagNames
                )
            ) {
                is ReviewFilter.Tags -> if (resolvedReviewFilter.tags.isEmpty()) {
                    ReviewNotificationFilterPlan.SuppressScheduledPayloads
                } else {
                    ReviewNotificationFilterPlan.Schedule(
                        queryReviewFilter = resolvedReviewFilter,
                        payloadReviewFilter = selectedReviewFilter
                    )
                }

                ReviewFilter.AllCards -> ReviewNotificationFilterPlan.Schedule(
                    queryReviewFilter = ReviewFilter.AllCards,
                    payloadReviewFilter = ReviewFilter.AllCards
                )
                is ReviewFilter.Deck -> error("Tag filter resolution cannot produce a deck filter.")
            }
        }

        is ReviewFilter.Deck -> {
            if (selectedDeckFilterDefinition == null) {
                return ReviewNotificationFilterPlan.Schedule(
                    queryReviewFilter = ReviewFilter.AllCards,
                    payloadReviewFilter = ReviewFilter.AllCards
                )
            }

            if (hasImpossibleStoredTagDeckPredicate(
                    filterDefinition = selectedDeckFilterDefinition,
                    storedTagNames = activeReviewTagNames
                )
            ) {
                ReviewNotificationFilterPlan.SuppressScheduledPayloads
            } else {
                ReviewNotificationFilterPlan.Schedule(
                    queryReviewFilter = selectedReviewFilter,
                    payloadReviewFilter = selectedReviewFilter
                )
            }
        }
    }
}

internal fun hasImpossibleStoredTagDeckPredicate(
    filterDefinition: DeckFilterDefinition,
    storedTagNames: List<String>
): Boolean {
    return filterDefinition.tags.isNotEmpty() && resolveExactStoredReviewTagNames(
        requestedTagNames = filterDefinition.tags,
        storedTagNames = storedTagNames
    ).isEmpty()
}

internal fun resolveExactStoredReviewTagNames(
    requestedTagNames: List<String>,
    storedTagNames: List<String>
): List<String> {
    val requestedTagKeys: List<String> = requestedTagNames.map { tagName ->
        normalizeTagKey(tag = tagName)
    }.filter { tagKey ->
        tagKey.isNotEmpty()
    }.distinct()
    if (requestedTagKeys.isEmpty()) {
        return emptyList()
    }

    val requestedTagKeySet: Set<String> = requestedTagKeys.toSet()
    return storedTagNames.filter { storedTagName ->
        requestedTagKeySet.contains(normalizeTagKey(tag = storedTagName))
    }.distinct()
}

fun reviewNotificationWorkspaceTag(workspaceId: String): String {
    return "review-notification::$workspaceId"
}
