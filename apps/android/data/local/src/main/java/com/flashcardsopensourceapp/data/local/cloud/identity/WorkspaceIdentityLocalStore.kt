package com.flashcardsopensourceapp.data.local.cloud.identity

import android.util.Log
import androidx.room.withTransaction
import com.flashcardsopensourceapp.data.local.database.core.AppDatabase
import com.flashcardsopensourceapp.data.local.database.entities.CardEntity
import com.flashcardsopensourceapp.data.local.database.entities.CardTagEntity
import com.flashcardsopensourceapp.data.local.database.entities.DeckEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaAssetEntity
import com.flashcardsopensourceapp.data.local.database.entities.MediaTransferQueueEntity
import com.flashcardsopensourceapp.data.local.database.entities.OutboxEntryEntity
import com.flashcardsopensourceapp.data.local.database.entities.ReviewDeferralEntity
import com.flashcardsopensourceapp.data.local.database.entities.reviewModeOwnerKey
import com.flashcardsopensourceapp.data.local.database.progress.PersonalReview
import com.flashcardsopensourceapp.data.local.database.sync.archivedDeferralWorkspaceKey
import com.flashcardsopensourceapp.data.local.database.sync.deferralRejectedKey
import com.flashcardsopensourceapp.data.local.database.sync.deferralReplayKey
import com.flashcardsopensourceapp.data.local.database.entities.ReviewLogEntity
import com.flashcardsopensourceapp.data.local.database.entities.TagEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceEntity
import com.flashcardsopensourceapp.data.local.database.entities.WorkspaceSchedulerSettingsEntity
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.cloud.sync.dispatchedCardReplayKey
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewHistoryChangePublisher
import com.flashcardsopensourceapp.data.local.cloud.sync.SyncOutboxLocalStore
import com.flashcardsopensourceapp.data.local.cloud.sync.reviewScopeMarker
import com.flashcardsopensourceapp.data.local.cloud.wire.decodeOutboxOperation
import com.flashcardsopensourceapp.data.local.cloud.sync.ReviewHistoryChangedEvent
import com.flashcardsopensourceapp.data.local.cloud.sync.emptySyncStateEntity
import com.flashcardsopensourceapp.data.local.cloud.sync.verifyIndependentStudyFork
import com.flashcardsopensourceapp.data.local.cloud.wire.toRemoteValue
import com.flashcardsopensourceapp.data.local.model.cards.cardMaintenanceRevisionKey
import com.flashcardsopensourceapp.data.local.model.cloud.CloudWorkspaceSummary
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.CloudCredentialRecoveryReason
import com.flashcardsopensourceapp.data.local.model.cloud.CloudSettings
import com.flashcardsopensourceapp.data.local.model.cloud.parseIsoTimestamp
import com.flashcardsopensourceapp.data.local.model.media.rewriteManagedMediaAssetReferences
import com.flashcardsopensourceapp.data.local.model.sync.SyncAction
import com.flashcardsopensourceapp.data.local.model.sync.CloudAccountSnapshot
import com.flashcardsopensourceapp.data.local.model.sync.SyncEntityType
import com.flashcardsopensourceapp.data.local.model.sync.SyncOperationPayload
import com.flashcardsopensourceapp.data.local.model.scheduling.encodeSchedulerStepListJson
import com.flashcardsopensourceapp.data.local.model.scheduling.makeDefaultWorkspaceSchedulerSettings
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.missingGuestReviewOwners
import com.flashcardsopensourceapp.data.local.repository.cloudsync.sync.reviewModeOwnerForWorkspace
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.loadCurrentWorkspaceOrNull
import com.flashcardsopensourceapp.data.local.repository.cloudsync.workspace.buildClientWorkspaceReplicaId
import com.flashcardsopensourceapp.data.local.repository.progress.cache.LocalProgressCacheStore
import com.flashcardsopensourceapp.data.local.review.ReviewPreferencesStore
import java.util.UUID
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.withContext
import org.json.JSONObject

private const val cloudMigrationLogTag: String = "FlashcardsCloudMigration"
private const val archivedReplayHoldKey = "_localDeferralReplayHold"

private fun metadataWithoutMaintenanceRevision(metadataJson: String): String {
    val metadata = JSONObject(metadataJson)
    return if (metadata.remove(cardMaintenanceRevisionKey) == null) metadataJson else metadata.toString()
}

private data class WorkspaceForkSnapshot(
    val cards: List<CardEntity>,
    val decks: List<DeckEntity>,
    val tags: List<TagEntity>,
    val cardTags: List<CardTagEntity>,
    val reviewLogs: List<ReviewLogEntity>,
    val mediaAssets: List<MediaAssetEntity>,
    val mediaTransfers: List<MediaTransferQueueEntity>,
    val outboxEntries: List<OutboxEntryEntity>,
    val schedulerSettings: WorkspaceSchedulerSettingsEntity?
)

internal data class LinkedWorkspaceShellMigration(
    val workspace: WorkspaceEntity,
    val previousWorkspaceId: String?,
    val migrationKind: String,
    val reviewHistoryChange: ReviewHistoryChangedEvent?
)

internal class WorkspaceIdentityLocalStore(
    private val database: AppDatabase,
    private val preferencesStore: CloudPreferencesStore,
    private val outboxLocalStore: SyncOutboxLocalStore,
    private val reviewPreferencesStore: ReviewPreferencesStore,
    private val localProgressCacheStore: LocalProgressCacheStore,
    private val reviewHistoryChangePublisher: ReviewHistoryChangePublisher
) {
    suspend fun reidentifyWorkspaceForkConflictEntity(
        workspaceId: String,
        entityType: SyncEntityType,
        entityId: String
    ): String {
        return database.withTransaction {
            when (entityType) {
                SyncEntityType.CARD -> reidentifyCardWorkspaceForkConflictInTransaction(
                    workspaceId = workspaceId,
                    cardId = entityId
                )

                SyncEntityType.DECK -> reidentifyDeckWorkspaceForkConflictInTransaction(
                    workspaceId = workspaceId,
                    deckId = entityId
                )

                SyncEntityType.REVIEW_EVENT -> reidentifyReviewEventWorkspaceForkConflictInTransaction(
                    workspaceId = workspaceId,
                    reviewEventId = entityId
                )

                SyncEntityType.WORKSPACE_SCHEDULER_SETTINGS,
                SyncEntityType.MEDIA_ASSET -> throw IllegalArgumentException(
                    "Cannot recover workspace fork conflict for unsupported entity type " +
                        "'${entityType.toRemoteValue()}' in workspace '$workspaceId'."
                )
            }
        }
    }

    suspend fun forkWorkspaceIdentity(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspaceId: String
    ): WorkspaceEntity {
        val destinationWorkspace = requireNotNull(
            database.workspaceDao().loadWorkspaceById(workspaceId = destinationWorkspaceId)
        ) {
            "Cannot fork workspace identity because local workspace '$destinationWorkspaceId' does not exist."
        }
        return forkWorkspaceIdentity(
            currentLocalWorkspaceId = currentLocalWorkspaceId,
            sourceWorkspaceId = sourceWorkspaceId,
            destinationWorkspace = CloudWorkspaceSummary(
                workspaceId = destinationWorkspace.workspaceId,
                name = destinationWorkspace.name,
                createdAtMillis = destinationWorkspace.createdAtMillis,
                isSelected = true
            )
        )
    }

    suspend fun forkWorkspaceIdentity(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspace: CloudWorkspaceSummary
    ): WorkspaceEntity {
        database.withTransaction {
            forkWorkspaceIdentityInTransaction(
                currentLocalWorkspaceId = currentLocalWorkspaceId,
                sourceWorkspaceId = sourceWorkspaceId,
                destinationWorkspace = destinationWorkspace,
                linkedAccount = null
            )
        }
        return requireNotNull(
            database.workspaceDao().loadWorkspaceById(workspaceId = destinationWorkspace.workspaceId)
        ) {
            "Workspace identity fork did not leave local workspace '${destinationWorkspace.workspaceId}'."
        }
    }

    suspend fun migrateLocalShellToLinkedWorkspace(
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ): WorkspaceEntity {
        val migration = database.withTransaction {
            migrateLocalShellToLinkedWorkspaceInTransaction(workspace, remoteWorkspaceIsEmpty, linkedAccount = null)
        }
        publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty)
        return migration.workspace
    }

    suspend fun commitLinkedWorkspaceSwitch(
        accountSnapshot: CloudAccountSnapshot,
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean
    ) {
        withContext(NonCancellable) {
            val migration = preferencesStore.commitLinkedWorkspaceSelection(accountSnapshot, workspace.workspaceId) { settings ->
                val source = currentWorkspaceIdOrNull()
                val retained = if (source != null && source != workspace.workspaceId) {
                    archiveReviewDiagnostics(settings, source, deleting = false)
                } else emptyList()
                val result = migrateLocalShellToLinkedWorkspaceInTransaction(workspace, remoteWorkspaceIsEmpty, accountSnapshot)
                restoreReviewDiagnostics(retained, settings, workspace.workspaceId)
                result
            }
            publishLinkedWorkspaceShellMigration(migration, remoteWorkspaceIsEmpty)
        }
    }

    // The transfer outbox intentionally omits duplicate Later receipts. Keep their row order relative to
    // warnings so canonical reconciliation can clear only the warnings that preceded a winning receipt.
    private suspend fun archiveReviewDiagnostics(
        settings: CloudSettings,
        source: String,
        deleting: Boolean
    ): List<OutboxEntryEntity> {
        val dao = database.outboxDao()
        val owner = reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
        val marker = reviewScopeMarker(owner)
        val terminal = if (deleting) {
            dao.loadArchivedPracticeRejections(source) + dao.loadPersonalOutbox(source, marker).filter {
                it.entityType == "review_deferral" && JSONObject(it.payloadJson).has(archivedDeferralWorkspaceKey)
            }
        } else outboxLocalStore.archivePracticeRejections(settings, source)
        val later = terminal.filter { it.entityType == "review_deferral" }.associateBy { it.outboxEntryId }
        val ids = database.openHelper.writableDatabase.query(
            """SELECT outboxEntryId FROM outbox_entries
               WHERE workspaceId = ? AND installationId = ? AND entityType = 'review_deferral'
                 AND instr(payloadJson, ?) > 0
                 AND (instr(payloadJson, '"$deferralReplayKey":true') > 0 OR instr(payloadJson, '"$deferralRejectedKey":true') > 0)
               ORDER BY rowid""",
            arrayOf(source, settings.installationId, marker)
        ).use { cursor -> buildList { while (cursor.moveToNext()) add(cursor.getString(0)) } }
        val receipts = ids.filterNot(later::containsKey).chunked(900)
            .flatMap { dao.loadOutboxEntriesByIds(source, it) }.associateBy { it.outboxEntryId }
        val replica = buildClientWorkspaceReplicaId(source, settings.installationId)
        return terminal.filter { it.entityType == "practice_answer" } + ids.mapNotNull { id ->
            later[id]?.let { return@mapNotNull it }
            val row = receipts.getValue(id)
            val payload = JSONObject(row.payloadJson)
            if (deleting && !payload.has(archivedDeferralWorkspaceKey)) return@mapNotNull null
            check(row.operationType == "upsert" && payload.getBoolean(deferralReplayKey) &&
                !payload.optBoolean(deferralRejectedKey) && row.entityId == payload.getString("cardId")
            ) { "Cannot verify the original Later receipt." }
            if (!payload.has(archivedDeferralWorkspaceKey)) {
                val hold = database.reviewModeDao().loadDeferral(owner, source, row.entityId)
                if (hold != null && hold.lastOperationId == id && hold.lastModifiedByReplicaId == replica && hold.deletedAtMillis == null) {
                    payload.put(archivedReplayHoldKey, true)
                }
                payload.put(archivedDeferralWorkspaceKey, source)
            }
            row.copy(payloadJson = payload.toString())
        }
    }

    private suspend fun restoreReviewDiagnostics(rows: List<OutboxEntryEntity>, settings: CloudSettings, destination: String) {
        val owner = reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl)
        val warnings = mutableListOf<OutboxEntryEntity>()
        for (row in rows) {
            val payload = JSONObject(row.payloadJson)
            if (!payload.optBoolean(deferralReplayKey)) {
                warnings += row
                continue
            }
            outboxLocalStore.restorePracticeRejections(warnings, settings, destination)
            warnings.clear()
            check(row.installationId == settings.installationId && reviewScopeMarker(owner) in row.payloadJson) {
                "The Later receipt belongs to a different account or installation."
            }
            if (payload.getString(archivedDeferralWorkspaceKey) == destination) {
                payload.remove(archivedDeferralWorkspaceKey)
                if (payload.remove(archivedReplayHoldKey) == true) {
                    val hold = decodeOutboxOperation(row).payload as SyncOperationPayload.ReviewDeferral
                    database.reviewModeDao().upsertDeferral(ReviewDeferralEntity(
                        ownerKey = owner, workspaceId = destination, cardId = hold.cardId, deferralId = null,
                        deferredUntilMillis = parseIsoTimestamp(hold.deferredUntil),
                        clientUpdatedAtMillis = parseIsoTimestamp(row.clientUpdatedAtIso),
                        lastModifiedByReplicaId = buildClientWorkspaceReplicaId(destination, settings.installationId),
                        lastOperationId = row.outboxEntryId, fsrsLastReviewedAtMillis = hold.fsrsLastReviewedAt?.let(::parseIsoTimestamp),
                        maintenanceRevision = hold.maintenanceRevision, deletedAtMillis = null
                    ))
                }
            }
            database.outboxDao().insertOutboxEntry(row.copy(workspaceId = destination, payloadJson = payload.toString()))
        }
        outboxLocalStore.restorePracticeRejections(warnings, settings, destination)
    }

    suspend fun migrateLocalShellToLinkedWorkspaceInTransaction(
        workspace: CloudWorkspaceSummary,
        remoteWorkspaceIsEmpty: Boolean,
        linkedAccount: CloudAccountSnapshot?
    ): LinkedWorkspaceShellMigration {
        val currentWorkspaceId = currentWorkspaceIdOrNull()
        val reusesCurrentWorkspace = currentWorkspaceId == workspace.workspaceId
        val didDeleteReviewHistory = reusesCurrentWorkspace.not() &&
            remoteWorkspaceIsEmpty.not() &&
            database.reviewLogDao().countReviewLogs() > 0
        val migrationKind = if (reusesCurrentWorkspace) {
            "reuse_local_shell"
        } else if (remoteWorkspaceIsEmpty) {
            "fork_local_data"
        } else {
            "replace_local_shell"
        }
        logLinkedWorkspaceMigration(
            outcome = "start",
            fromWorkspaceId = currentWorkspaceId,
            toWorkspaceId = workspace.workspaceId,
            remoteWorkspaceIsEmpty = remoteWorkspaceIsEmpty,
            migrationKind = migrationKind
        )
        if (reusesCurrentWorkspace) {
            refreshCurrentWorkspaceShellInTransaction(workspace = workspace)
        } else if (remoteWorkspaceIsEmpty) {
            val sourceWorkspaceId = requireNotNull(currentWorkspaceId) {
                "Workspace is required before linking to cloud."
            }
            forkWorkspaceIdentityInTransaction(
                currentLocalWorkspaceId = sourceWorkspaceId,
                sourceWorkspaceId = sourceWorkspaceId,
                destinationWorkspace = workspace,
                linkedAccount = linkedAccount
            )
        } else {
            replaceLocalShellForNonEmptyRemoteWorkspaceInTransaction(workspace = workspace)
        }
        val localWorkspaces = database.workspaceDao().loadWorkspaces()
        check(localWorkspaces.size == 1) {
            "Linked workspace migration must leave exactly one local workspace. " +
                "Local workspaces=${localWorkspaces.map(WorkspaceEntity::workspaceId)}"
        }
        val resultingWorkspace = localWorkspaces.single()
        check(resultingWorkspace.workspaceId == workspace.workspaceId) {
            "Linked workspace migration did not create the expected local workspace '${workspace.workspaceId}'."
        }
        val reviewHistoryChange = if (didDeleteReviewHistory && currentWorkspaceId != null) {
            ReviewHistoryChangedEvent(workspaceIds = setOf(currentWorkspaceId), latestReviewedAtMillis = null)
        } else {
            null
        }
        return LinkedWorkspaceShellMigration(resultingWorkspace, currentWorkspaceId, migrationKind, reviewHistoryChange)
    }

    fun publishLinkedWorkspaceShellMigration(
        migration: LinkedWorkspaceShellMigration,
        remoteWorkspaceIsEmpty: Boolean
    ) {
        migration.reviewHistoryChange?.let(reviewHistoryChangePublisher::publishReviewHistoryChangedEvent)
        logLinkedWorkspaceMigration(
            outcome = "success",
            fromWorkspaceId = migration.previousWorkspaceId,
            toWorkspaceId = migration.workspace.workspaceId,
            remoteWorkspaceIsEmpty = remoteWorkspaceIsEmpty,
            migrationKind = migration.migrationKind
        )
    }

    /**
     * Bound guest upgrade must reuse the existing local guest workspace as-is.
     * Refresh the workspace shell metadata, but do not rewrite identity or
     * clear any sync progress or blocked state.
     */
    suspend fun bindGuestUpgradeToLinkedWorkspace(workspace: CloudWorkspaceSummary): WorkspaceEntity {
        val currentWorkspaceId = requireNotNull(currentWorkspaceIdOrNull()) {
            "Bound guest upgrade requires a current local workspace."
        }
        check(currentWorkspaceId == workspace.workspaceId) {
            "Bound guest upgrade must preserve the existing workspace identity. " +
                "Current='$currentWorkspaceId' Remote='${workspace.workspaceId}'."
        }
        database.withTransaction {
            refreshCurrentWorkspaceShellInTransaction(workspace = workspace)
        }

        val localWorkspaces = database.workspaceDao().loadWorkspaces()
        check(localWorkspaces.size == 1) {
            "Bound guest upgrade must leave exactly one local workspace. " +
                "Local workspaces=${localWorkspaces.map(WorkspaceEntity::workspaceId)}"
        }
        return requireNotNull(
            database.workspaceDao().loadWorkspaceById(workspaceId = workspace.workspaceId)
        ) {
            "Bound guest upgrade did not keep the expected local workspace '${workspace.workspaceId}'."
        }
    }

    suspend fun replaceDeletedWorkspaceShellInTransaction(
        deletedWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary
    ): ReviewHistoryChangedEvent? {
        val settings = preferencesStore.requirePersistedCloudSettings()
        val retained = archiveReviewDiagnostics(settings, deletedWorkspaceId, deleting = true)
        val hadReviewHistory = database.reviewLogDao().countReviewLogs() > 0
        replaceLocalShellForNonEmptyRemoteWorkspaceInTransaction(workspace = replacementWorkspace)
        restoreReviewDiagnostics(retained, settings, replacementWorkspace.workspaceId)
        return if (hadReviewHistory) {
            ReviewHistoryChangedEvent(workspaceIds = setOf(deletedWorkspaceId), latestReviewedAtMillis = null)
        } else {
            null
        }
    }

    private suspend fun currentWorkspaceIdOrNull(): String? {
        return loadCurrentWorkspaceOrNull(
            database = database,
            preferencesStore = preferencesStore
        )?.workspaceId
    }

    private suspend fun replaceLocalShellForNonEmptyRemoteWorkspaceInTransaction(workspace: CloudWorkspaceSummary) {
        val currentLocalWorkspaceId = database.workspaceDao().loadAnyWorkspace()?.workspaceId
        if (currentLocalWorkspaceId != null) {
            database.outboxDao().deleteOutboxEntriesForWorkspace(workspaceId = currentLocalWorkspaceId)
        }
        database.reviewLogDao().deleteAllReviewLogs()
        localProgressCacheStore.clearAllInTransaction()
        database.tagDao().deleteAllCardTags()
        database.cardDao().deleteAllCards()
        database.deckDao().deleteAllDecks()
        database.tagDao().deleteAllTags()
        database.syncStateDao().deleteAllSyncState()
        database.workspaceDao().deleteAllWorkspaces()

        database.workspaceDao().insertWorkspace(
            workspace = WorkspaceEntity(
                workspaceId = workspace.workspaceId,
                name = workspace.name,
                createdAtMillis = workspace.createdAtMillis
            )
        )
        val defaultSettings = makeDefaultWorkspaceSchedulerSettings(
            workspaceId = workspace.workspaceId,
            updatedAtMillis = workspace.createdAtMillis
        )
        database.workspaceSchedulerSettingsDao().insertWorkspaceSchedulerSettings(
            settings = WorkspaceSchedulerSettingsEntity(
                workspaceId = defaultSettings.workspaceId,
                algorithm = defaultSettings.algorithm,
                desiredRetention = defaultSettings.desiredRetention,
                learningStepsMinutesJson = encodeSchedulerStepListJson(defaultSettings.learningStepsMinutes),
                relearningStepsMinutesJson = encodeSchedulerStepListJson(defaultSettings.relearningStepsMinutes),
                maximumIntervalDays = defaultSettings.maximumIntervalDays,
                enableFuzz = defaultSettings.enableFuzz,
                updatedAtMillis = defaultSettings.updatedAtMillis
            )
        )
        database.syncStateDao().insertSyncState(
            syncState = emptySyncStateEntity(workspaceId = workspace.workspaceId)
        )
    }

    private suspend fun refreshCurrentWorkspaceShellInTransaction(workspace: CloudWorkspaceSummary) {
        val currentWorkspace = requireNotNull(database.workspaceDao().loadWorkspaceById(workspaceId = workspace.workspaceId)) {
            "Workspace '${workspace.workspaceId}' is missing locally."
        }
        database.workspaceDao().updateWorkspace(
            workspace = currentWorkspace.copy(
                name = workspace.name,
                createdAtMillis = workspace.createdAtMillis
            )
        )
    }

    suspend fun verifyReviewFork(source: String, linkedAccount: CloudAccountSnapshot?) {
        val dao = database.studyDao()
        if (linkedAccount == null) return database.verifyIndependentStudyFork(source)
        val settings = preferencesStore.requirePersistedCloudSettings()
        check(settings.cloudState == CloudAccountState.LINKED &&
            settings.linkedUserId == linkedAccount.userId && settings.linkedWorkspaceId == source &&
            settings.activeWorkspaceId == source && linkedAccount.workspaces.any { it.workspaceId == source } &&
            dao.pendingCount(source) == 0 &&
            dao.state(reviewModeOwnerKey(settings, preferencesStore.currentServerConfiguration().apiBaseUrl), source)
                ?.let { it.stackReceivedAtMillis != null && !it.replayCancellations && it.refreshCardsJson == null } == true
        ) {
            "Cannot fork '$source'. Sync and verify access to the original workspace first."
        }
    }

    private suspend fun forkWorkspaceIdentityInTransaction(
        currentLocalWorkspaceId: String,
        sourceWorkspaceId: String,
        destinationWorkspace: CloudWorkspaceSummary,
        linkedAccount: CloudAccountSnapshot?
    ) {
        val currentLocalWorkspace = requireNotNull(
            database.workspaceDao().loadWorkspaceById(workspaceId = currentLocalWorkspaceId)
        ) {
            "Cannot fork workspace identity because current local workspace '$currentLocalWorkspaceId' does not exist."
        }
        check(currentLocalWorkspaceId == destinationWorkspace.workspaceId ||
            !database.outboxDao().hasBootstrapCardReplay(currentLocalWorkspaceId, "\"$dispatchedCardReplayKey\":true")
        ) {
            "Finish pending card replay in workspace '$currentLocalWorkspaceId' before moving its local data."
        }
        verifyReviewFork(currentLocalWorkspaceId, linkedAccount)
        val snapshot = loadWorkspaceForkSnapshot(workspaceId = currentLocalWorkspaceId)
        val personal = personalReviewsForFork(currentLocalWorkspaceId)
        val pendingGradeIds = database.studyDao().pendingGradeIds(currentLocalWorkspaceId).toSet()
        val forkMappings = buildWorkspaceForkIdMappings(
            sourceWorkspaceId = sourceWorkspaceId,
            destinationWorkspaceId = destinationWorkspace.workspaceId,
            cards = snapshot.cards,
            decks = snapshot.decks,
            reviewLogs = snapshot.reviewLogs,
            mediaAssets = snapshot.mediaAssets
        )
        val destinationMatchesCurrentWorkspace = currentLocalWorkspaceId == destinationWorkspace.workspaceId

        if (destinationMatchesCurrentWorkspace) {
            database.workspaceDao().updateWorkspace(
                workspace = currentLocalWorkspace.copy(
                    name = destinationWorkspace.name,
                    createdAtMillis = destinationWorkspace.createdAtMillis
                )
            )
        } else {
            database.syncStateDao().deleteSyncState(workspaceId = destinationWorkspace.workspaceId)
            database.workspaceDao().loadWorkspaceById(workspaceId = destinationWorkspace.workspaceId)?.let {
                database.workspaceDao().deleteWorkspace(workspaceId = destinationWorkspace.workspaceId)
            }
            database.workspaceDao().insertWorkspace(
                workspace = WorkspaceEntity(
                    workspaceId = destinationWorkspace.workspaceId,
                    name = destinationWorkspace.name,
                    createdAtMillis = destinationWorkspace.createdAtMillis
                )
            )
            snapshot.schedulerSettings?.let {
                database.workspaceSchedulerSettingsDao().reassignWorkspace(
                    oldWorkspaceId = currentLocalWorkspaceId,
                    newWorkspaceId = destinationWorkspace.workspaceId
                )
            }
            if (snapshot.tags.isNotEmpty()) {
                database.tagDao().reassignWorkspace(
                    oldWorkspaceId = currentLocalWorkspaceId,
                    newWorkspaceId = destinationWorkspace.workspaceId
                )
            }
            localProgressCacheStore.reassignWorkspaceInTransaction(
                oldWorkspaceId = currentLocalWorkspaceId,
                newWorkspaceId = destinationWorkspace.workspaceId
            )
        }

        if (snapshot.cards.isNotEmpty()) {
            val cardsToInsert = snapshot.cards.mapNotNull { card ->
                val rewrittenCardId = forkMappings.cardIdsBySourceId.requireMappedId(
                    entityType = "card",
                    sourceId = card.cardId
                )
                if (destinationMatchesCurrentWorkspace && rewrittenCardId == card.cardId) {
                    return@mapNotNull null
                }
                card.copy(
                    cardId = rewrittenCardId,
                    workspaceId = destinationWorkspace.workspaceId,
                    lastSyncedOperationId = null,
                    metadataJson = if (rewrittenCardId != card.cardId) {
                        metadataWithoutMaintenanceRevision(metadataJson = card.metadataJson)
                    } else {
                        card.metadataJson
                    },
                    frontText = rewriteManagedMediaAssetReferences(
                        markdown = card.frontText,
                        mediaAssetIdsBySourceId = forkMappings.mediaAssetIdsBySourceId
                    ),
                    backText = rewriteManagedMediaAssetReferences(
                        markdown = card.backText,
                        mediaAssetIdsBySourceId = forkMappings.mediaAssetIdsBySourceId
                    )
                )
            }
            if (cardsToInsert.isNotEmpty()) {
                database.cardDao().insertCards(cards = cardsToInsert)
            }
        }
        if (snapshot.decks.isNotEmpty()) {
            val decksToInsert = snapshot.decks.mapNotNull { deck ->
                val rewrittenDeckId = forkMappings.deckIdsBySourceId.requireMappedId(
                    entityType = "deck",
                    sourceId = deck.deckId
                )
                if (destinationMatchesCurrentWorkspace && rewrittenDeckId == deck.deckId) {
                    return@mapNotNull null
                }
                deck.copy(
                    deckId = rewrittenDeckId,
                    workspaceId = destinationWorkspace.workspaceId
                )
            }
            if (decksToInsert.isNotEmpty()) {
                database.deckDao().insertDecks(decks = decksToInsert)
            }
        }
        if (snapshot.cardTags.isNotEmpty()) {
            val cardTagsToInsert = snapshot.cardTags.mapNotNull { cardTag ->
                val rewrittenCardId = forkMappings.cardIdsBySourceId.requireMappedId(
                    entityType = "card",
                    sourceId = cardTag.cardId
                )
                if (destinationMatchesCurrentWorkspace && rewrittenCardId == cardTag.cardId) {
                    return@mapNotNull null
                }
                CardTagEntity(cardId = rewrittenCardId, tagId = cardTag.tagId)
            }
            if (cardTagsToInsert.isNotEmpty()) {
                database.tagDao().insertCardTags(cardTags = cardTagsToInsert)
            }
        }
        if (snapshot.reviewLogs.isNotEmpty()) {
            // The provisional log, its personal attribution and its operation must keep one ID.
            fun destinationId(id: String): String = if (id in pendingGradeIds) id
                else forkMappings.reviewEventIdsBySourceId.requireMappedId("review_event", id)
            val study = database.studyDao()
            if (!destinationMatchesCurrentWorkspace) {
                for (owner in personal.map { it.ownerKey }.distinct()) study.ensureScope(owner, destinationWorkspace.workspaceId)
            }
            for (review in personal) {
                if (review.actionId !in forkMappings.reviewEventIdsBySourceId) continue
                val id = destinationId(review.actionId)
                if (!destinationMatchesCurrentWorkspace) {
                    // History sequence bounds belong to the source workspace.
                    database.progressLocalCacheDao().rememberReview(review.copy(
                        workspaceId = destinationWorkspace.workspaceId, actionId = id, afterSequence = 0L, throughSequence = null
                    ))
                } else if (id != review.actionId) {
                    study.reidentifyPersonalReview(currentLocalWorkspaceId, review.actionId, id)
                }
            }
            val reviewLogsToInsert = snapshot.reviewLogs.mapNotNull { reviewLog ->
                val rewrittenReviewEventId = destinationId(reviewLog.reviewLogId)
                if (destinationMatchesCurrentWorkspace && rewrittenReviewEventId == reviewLog.reviewLogId &&
                    forkMappings.cardIdsBySourceId[reviewLog.cardId] == reviewLog.cardId
                ) {
                    return@mapNotNull null
                }
                reviewLog.copy(
                    reviewLogId = rewrittenReviewEventId,
                    workspaceId = destinationWorkspace.workspaceId,
                    cardId = forkMappings.cardIdsBySourceId.requireMappedId(
                        entityType = "card",
                        sourceId = reviewLog.cardId
                    )
                )
            }
            if (reviewLogsToInsert.isNotEmpty()) {
                database.reviewLogDao().insertReviewLogs(reviewLogs = reviewLogsToInsert)
            }
        }
        if (snapshot.mediaAssets.isNotEmpty()) {
            val mediaAssetsToInsert = snapshot.mediaAssets.mapNotNull { mediaAsset ->
                val rewrittenMediaAssetId = forkMappings.mediaAssetIdsBySourceId.requireMappedId(
                    entityType = "media_asset",
                    sourceId = mediaAsset.mediaAssetId
                )
                if (destinationMatchesCurrentWorkspace && rewrittenMediaAssetId == mediaAsset.mediaAssetId) {
                    return@mapNotNull null
                }
                mediaAsset.copy(
                    mediaAssetId = rewrittenMediaAssetId,
                    workspaceId = destinationWorkspace.workspaceId
                )
            }
            if (mediaAssetsToInsert.isNotEmpty()) {
                database.mediaAssetDao().insertMediaAssets(mediaAssets = mediaAssetsToInsert)
            }
        }
        if (snapshot.mediaTransfers.isNotEmpty()) {
            // Transfers carry no foreign key to the registry, so derive the forked
            // asset id directly instead of failing on a transfer that outlived its
            // media asset row.
            val mediaTransfersToUpsert = snapshot.mediaTransfers.mapNotNull { mediaTransfer ->
                val rewrittenMediaAssetId = forkedMediaAssetId(
                    sourceWorkspaceId = sourceWorkspaceId,
                    destinationWorkspaceId = destinationWorkspace.workspaceId,
                    sourceMediaAssetId = mediaTransfer.mediaAssetId
                )
                if (
                    rewrittenMediaAssetId == mediaTransfer.mediaAssetId &&
                    mediaTransfer.workspaceId == destinationWorkspace.workspaceId
                ) {
                    return@mapNotNull null
                }
                mediaTransfer.copy(
                    mediaAssetId = rewrittenMediaAssetId,
                    workspaceId = destinationWorkspace.workspaceId
                )
            }
            if (mediaTransfersToUpsert.isNotEmpty()) {
                database.mediaTransferDao().upsertMediaTransfers(mediaTransfers = mediaTransfersToUpsert)
            }
        }
        if (snapshot.outboxEntries.isNotEmpty()) {
            val (cleanupEntries, entries) = snapshot.outboxEntries.partition { entry ->
                entry.operationType == SyncAction.DELETE_GUEST_DEMO.toRemoteValue()
            }
            if (cleanupEntries.isNotEmpty()) {
                database.outboxDao().deleteOutboxEntries(operationIds = cleanupEntries.map(OutboxEntryEntity::outboxEntryId))
            }
            val outboxEntriesToInsert = entries.mapNotNull { entry ->
                val rewrittenEntry = rewriteOutboxEntryForFork(
                    entry = entry,
                    destinationWorkspaceId = destinationWorkspace.workspaceId,
                    forkMappings = forkMappings
                )
                if (
                    destinationMatchesCurrentWorkspace &&
                    rewrittenEntry.workspaceId == entry.workspaceId &&
                    rewrittenEntry.entityId == entry.entityId &&
                    rewrittenEntry.payloadJson == entry.payloadJson
                ) {
                    return@mapNotNull null
                }
                rewrittenEntry
            }
            if (outboxEntriesToInsert.isNotEmpty()) {
                database.outboxDao().updateOutboxEntries(entries = outboxEntriesToInsert)
            }
        }

        if (destinationMatchesCurrentWorkspace) {
            val didRewriteLocalEntityIds: Boolean = hasWorkspaceForkEntityIdRewrites(
                snapshot = snapshot,
                forkMappings = forkMappings
            )
            snapshot.decks
                .filter { deck ->
                    forkMappings.deckIdsBySourceId.requireMappedId(
                        entityType = "deck",
                        sourceId = deck.deckId
                    ) != deck.deckId
                }
                .forEach { deck -> database.deckDao().deleteDeck(deckId = deck.deckId) }
            snapshot.cards
                .filter { card ->
                    forkMappings.cardIdsBySourceId.requireMappedId(
                        entityType = "card",
                        sourceId = card.cardId
                    ) != card.cardId
                }
                .forEach { card -> database.cardDao().deleteCard(cardId = card.cardId) }
            snapshot.mediaAssets
                .filter { mediaAsset ->
                    forkMappings.mediaAssetIdsBySourceId.requireMappedId(
                        entityType = "media_asset",
                        sourceId = mediaAsset.mediaAssetId
                    ) != mediaAsset.mediaAssetId
                }
                .forEach { mediaAsset ->
                    database.mediaAssetDao().deleteMediaAsset(mediaAssetId = mediaAsset.mediaAssetId)
                }
            if (didRewriteLocalEntityIds) {
                resetVolatileWorkspaceSelectionsAfterLocalEntityReId(workspaceId = destinationWorkspace.workspaceId)
            }
        } else {
            database.studyDao().moveOutbox(currentLocalWorkspaceId, destinationWorkspace.workspaceId)
            database.workspaceDao().deleteWorkspace(workspaceId = currentLocalWorkspaceId)
            database.syncStateDao().deleteSyncState(workspaceId = currentLocalWorkspaceId)
        }

        // Preserve the upload intent through sign-in retries, even before the first bootstrap request.
        val needsUpload = snapshot.cards.isNotEmpty() || snapshot.decks.any { it.deletedAtMillis == null }
        database.syncStateDao().insertSyncState(
            emptySyncStateEntity(destinationWorkspace.workspaceId).copy(pendingReviewHistoryImport = needsUpload)
        )
    }

    private suspend fun personalReviewsForFork(source: String): List<PersonalReview> {
        val reviews = database.studyDao().personalReviewsForFork(source)
        if (reviews.isEmpty()) return emptyList()
        val recovery = preferencesStore.loadCloudCredentialRecoveryState()
        val owners = if (recovery?.reason == CloudCredentialRecoveryReason.GUEST_SESSION_MISSING) {
            preferencesStore.missingGuestReviewOwners(recovery, source)
        } else setOf(preferencesStore.reviewModeOwnerForWorkspace(database, source))
        return reviews.filter { it.ownerKey in owners }
    }

    private suspend fun loadWorkspaceForkSnapshot(workspaceId: String): WorkspaceForkSnapshot {
        val cards = database.cardDao().loadCards(workspaceId = workspaceId)
        // The linked source keeps the raw ledger. History import can only copy effective answers.
        val cancelled = database.studyDao().confirmedReviewCancellationIds(workspaceId).toSet()
        return WorkspaceForkSnapshot(
            cards = cards,
            decks = database.deckDao().loadDecks(workspaceId = workspaceId),
            tags = database.tagDao().loadTags(workspaceId = workspaceId),
            cardTags = database.tagDao().loadCardTags(workspaceId = workspaceId),
            reviewLogs = database.reviewLogDao().loadReviewLogs(workspaceId).filterNot { it.reviewLogId in cancelled },
            mediaAssets = database.mediaAssetDao().loadMediaAssets(workspaceId = workspaceId),
            mediaTransfers = database.mediaTransferDao().loadMediaTransfersForWorkspace(workspaceId = workspaceId),
            outboxEntries = database.outboxDao().loadAllOutboxEntries(workspaceId).filterNot {
                it.entityType == "review_event" && it.entityId in cancelled
            },
            schedulerSettings = database.workspaceSchedulerSettingsDao()
                .loadWorkspaceSchedulerSettings(workspaceId = workspaceId)
        )
    }

    private suspend fun reidentifyCardWorkspaceForkConflictInTransaction(
        workspaceId: String,
        cardId: String
    ): String {
        val card = requireNotNull(database.cardDao().loadCard(cardId = cardId)) {
            "Cannot recover workspace fork conflict for card '$cardId' in workspace '$workspaceId' " +
                "because the local card does not exist."
        }
        require(card.workspaceId == workspaceId) {
            "Cannot recover workspace fork conflict for card '$cardId' in workspace '$workspaceId' " +
                "because the local card belongs to workspace '${card.workspaceId}'."
        }

        val newCardId = generateFreshCardIdInTransaction()
        database.cardDao().insertCard(
            card = card.copy(
                cardId = newCardId,
                lastSyncedOperationId = null,
                metadataJson = metadataWithoutMaintenanceRevision(metadataJson = card.metadataJson)
            )
        )
        database.tagDao().reassignCardTagsToCard(oldCardId = cardId, newCardId = newCardId)
        database.reviewLogDao().reassignReviewLogsToCard(
            workspaceId = workspaceId,
            oldCardId = cardId,
            newCardId = newCardId
        )
        rewriteOutboxEntriesForWorkspaceForkEntityReId(
            workspaceId = workspaceId,
            entityType = SyncEntityType.CARD,
            oldEntityId = cardId,
            newEntityId = newCardId
        )
        database.cardDao().deleteCard(cardId = cardId)
        resetVolatileWorkspaceSelectionsAfterLocalEntityReId(workspaceId = workspaceId)
        return newCardId
    }

    private suspend fun reidentifyDeckWorkspaceForkConflictInTransaction(
        workspaceId: String,
        deckId: String
    ): String {
        val deck = requireNotNull(database.deckDao().loadDeck(deckId = deckId)) {
            "Cannot recover workspace fork conflict for deck '$deckId' in workspace '$workspaceId' " +
                "because the local deck does not exist."
        }
        require(deck.workspaceId == workspaceId) {
            "Cannot recover workspace fork conflict for deck '$deckId' in workspace '$workspaceId' " +
                "because the local deck belongs to workspace '${deck.workspaceId}'."
        }

        val newDeckId = generateFreshDeckIdInTransaction()
        database.deckDao().insertDeck(deck = deck.copy(deckId = newDeckId))
        rewriteOutboxEntriesForWorkspaceForkEntityReId(
            workspaceId = workspaceId,
            entityType = SyncEntityType.DECK,
            oldEntityId = deckId,
            newEntityId = newDeckId
        )
        database.deckDao().deleteDeck(deckId = deckId)
        resetVolatileWorkspaceSelectionsAfterLocalEntityReId(workspaceId = workspaceId)
        return newDeckId
    }

    private suspend fun reidentifyReviewEventWorkspaceForkConflictInTransaction(
        workspaceId: String,
        reviewEventId: String
    ): String {
        val reviewLog = requireNotNull(database.reviewLogDao().loadReviewLog(reviewLogId = reviewEventId)) {
            "Cannot recover workspace fork conflict for review_event '$reviewEventId' in workspace '$workspaceId' " +
                "because the local review log does not exist."
        }
        require(reviewLog.workspaceId == workspaceId) {
            "Cannot recover workspace fork conflict for review_event '$reviewEventId' in workspace '$workspaceId' " +
                "because the local review log belongs to workspace '${reviewLog.workspaceId}'."
        }

        val newReviewEventId = generateFreshReviewEventIdInTransaction()
        database.reviewLogDao().insertReviewLogs(
            reviewLogs = listOf(reviewLog.copy(reviewLogId = newReviewEventId))
        )
        rewriteOutboxEntriesForWorkspaceForkEntityReId(
            workspaceId = workspaceId,
            entityType = SyncEntityType.REVIEW_EVENT,
            oldEntityId = reviewEventId,
            newEntityId = newReviewEventId
        )
        database.studyDao().reidentifyPersonalReview(workspaceId, reviewEventId, newReviewEventId)
        database.reviewLogDao().deleteReviewLogs(reviewLogIds = listOf(reviewEventId))
        resetVolatileWorkspaceSelectionsAfterLocalEntityReId(workspaceId = workspaceId)
        return newReviewEventId
    }

    private suspend fun rewriteOutboxEntriesForWorkspaceForkEntityReId(
        workspaceId: String,
        entityType: SyncEntityType,
        oldEntityId: String,
        newEntityId: String
    ) {
        val rewrittenEntries = database.outboxDao()
            .loadAllOutboxEntries(workspaceId = workspaceId)
            .mapNotNull { entry ->
                val rewrittenEntry = rewriteOutboxEntryForWorkspaceForkEntityReId(
                    entry = entry,
                    entityType = entityType,
                    oldEntityId = oldEntityId,
                    newEntityId = newEntityId
                )
                if (rewrittenEntry == entry) {
                    null
                } else {
                    rewrittenEntry
                }
            }
        if (rewrittenEntries.isNotEmpty()) {
            database.outboxDao().updateOutboxEntries(entries = rewrittenEntries)
        }
    }

    private suspend fun generateFreshCardIdInTransaction(): String {
        repeat(10) {
            val candidate = UUID.randomUUID().toString()
            if (database.cardDao().loadCard(cardId = candidate) == null) {
                return candidate
            }
        }
        throw IllegalStateException("Unable to generate a fresh local card id after 10 attempts.")
    }

    private suspend fun generateFreshDeckIdInTransaction(): String {
        repeat(10) {
            val candidate = UUID.randomUUID().toString()
            if (database.deckDao().loadDeck(deckId = candidate) == null) {
                return candidate
            }
        }
        throw IllegalStateException("Unable to generate a fresh local deck id after 10 attempts.")
    }

    private suspend fun generateFreshReviewEventIdInTransaction(): String {
        repeat(10) {
            val candidate = UUID.randomUUID().toString()
            if (database.reviewLogDao().loadReviewLog(reviewLogId = candidate) == null) {
                return candidate
            }
        }
        throw IllegalStateException("Unable to generate a fresh local review_event id after 10 attempts.")
    }

    /**
     * Local re-id recovery is rare; reset volatile persisted selections instead
     * of preserving state that may still point at old entity ids.
     */
    private fun resetVolatileWorkspaceSelectionsAfterLocalEntityReId(workspaceId: String) {
        reviewPreferencesStore.clearSelectedReviewFilter(workspaceId = workspaceId)
    }
}

private fun hasWorkspaceForkEntityIdRewrites(
    snapshot: WorkspaceForkSnapshot,
    forkMappings: WorkspaceForkIdMappings
): Boolean {
    return snapshot.cards.any { card ->
        forkMappings.cardIdsBySourceId.requireMappedId(
            entityType = "card",
            sourceId = card.cardId
        ) != card.cardId
    } || snapshot.decks.any { deck ->
        forkMappings.deckIdsBySourceId.requireMappedId(
            entityType = "deck",
            sourceId = deck.deckId
        ) != deck.deckId
    } || snapshot.reviewLogs.any { reviewLog ->
        forkMappings.reviewEventIdsBySourceId.requireMappedId(
            entityType = "review_event",
            sourceId = reviewLog.reviewLogId
        ) != reviewLog.reviewLogId
    } || snapshot.mediaAssets.any { mediaAsset ->
        forkMappings.mediaAssetIdsBySourceId.requireMappedId(
            entityType = "media_asset",
            sourceId = mediaAsset.mediaAssetId
        ) != mediaAsset.mediaAssetId
    }
}

private fun logLinkedWorkspaceMigration(
    outcome: String,
    fromWorkspaceId: String?,
    toWorkspaceId: String,
    remoteWorkspaceIsEmpty: Boolean,
    migrationKind: String
) {
    Log.i(
        cloudMigrationLogTag,
        "outcome=$outcome fromWorkspaceId=${fromWorkspaceId ?: "-"} " +
            "toWorkspaceId=$toWorkspaceId remoteWorkspaceIsEmpty=$remoteWorkspaceIsEmpty " +
            "migrationKind=$migrationKind"
    )
}
