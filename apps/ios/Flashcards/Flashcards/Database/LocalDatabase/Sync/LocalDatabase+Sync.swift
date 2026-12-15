import CryptoKit
import Foundation
import os

private let latestDeferralOwnerRequests = OSAllocatedUnfairLock(initialState: [String: ContinuousClock.Instant]())
private let referencedMediaAssetCacheValidationChunkSizeBytes: Int = 1_048_576

private struct ReferencedMediaAssetCacheFileValidation: Hashable {
    let sizeBytes: Int64
    let sha256: String
}

struct HotBootstrapPushSnapshot {
    let entries: [SyncBootstrapEntryEnvelope]
    let coveredOutboxEntries: [PersistedOutboxEntry]
}

let reviewDeferralRefreshTokenPrefix = "review_deferral:"

extension ReviewModeScope {
    // Mirrors buildSystemWorkspaceReplicaId in sync/identity/replica.ts.
    private func maintenanceReplicaId(actorKey: String) -> String {
        let seed = "\(self.workspaceId):workspace_reset:\(actorKey)"
        var bytes = Array(SHA256.hash(data: Data(seed.utf8)).prefix(16))
        bytes[6] = (bytes[6] & 0x0f) | 0x50
        bytes[8] = (bytes[8] & 0x3f) | 0x80
        return UUID(uuid: (
            bytes[0], bytes[1], bytes[2], bytes[3], bytes[4], bytes[5], bytes[6], bytes[7],
            bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14], bytes[15]
        )).uuidString.lowercased()
    }

    var resetProgressReplicaId: String { self.maintenanceReplicaId(actorKey: "reset-progress") }
    var removeTagReplicaId: String { self.maintenanceReplicaId(actorKey: "remove-tag") }

    var deferralBasisBindings: [SQLiteValue] {
        [
            .text(self.resetProgressReplicaId), .text(self.installationId),
            .text(self.installationId), .text(self.removeTagReplicaId)
        ]
    }
}

extension ReviewModeStore {
    static let matchingDeferralBasisSQL = """
        \(cardStoreReviewableSQL) AND d.deleted_at_millis IS NULL AND \(reviewDeferralMatchesCardSQL)
        """

    func hasMatchingDeferralBasis(cardId: String) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS (
                SELECT 1 FROM review_deferrals d CROSS JOIN cards
                WHERE d.workspace_id = ? AND d.owner_id = ? AND d.card_id = ?
                    AND \(Self.matchingDeferralBasisSQL)
            )
            """,
            values: self.scope.bindings + [.text(cardId)] + self.scope.deferralBasisBindings
        ) == 1
    }
}

extension LocalDatabase {
    func reviewModeSyncScope(session: CloudLinkedSession, installationId: String) throws -> ReviewModeScope? {
        try Task.checkCancellation()
        let settings = try self.workspaceSettingsStore.loadCloudSettings()
        guard settings.installationId == installationId else { throw CancellationError() }
        guard let userId = settings.linkedUserId, !userId.isEmpty else { return nil }
        guard settings.cloudState == (session.authorization.isGuest ? .guest : .linked),
              userId == session.userId, (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == session.workspaceId else {
            throw CancellationError()
        }
        let configuration = try loadCloudServiceConfiguration()
        guard configuration.mode == session.configurationMode,
              equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(session.apiBaseUrl) else {
            throw CancellationError()
        }
        return try ReviewModeScope(workspaceId: session.workspaceId, cloudSettings: settings)
    }

    private func deferralOwnerKey(
        installationId: String, localUserId: String, apiBaseUrl: String, mode: CloudServiceConfigurationMode
    ) throws -> String {
        let hosts = equivalentStoredCloudApiBaseUrls(apiBaseUrl: apiBaseUrl, mode: mode)
        let identity = [installationId, localUserId, mode.rawValue] + hosts.sorted()
        let digest = SHA256.hash(data: try JSONEncoder().encode(identity))
        return "review-deferral-owner." + Data(digest).base64EncodedString()
    }

    func recordVerifiedDeferralOwner(
        identity: CloudAccountIdentity, localUserId: String, installationId: String, apiBaseUrl: String,
        requestedAt: ContinuousClock.Instant
    ) throws {
        guard let canonical = identity.canonicalAccountId, !canonical.isEmpty,
              let aliases = identity.linkedAccountIds, !aliases.contains(""),
              aliases.contains(canonical), aliases.contains(identity.originalUserId), aliases.contains(localUserId) else {
            return
        }
        let configuration = try loadCloudServiceConfiguration()
        guard equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(apiBaseUrl) else { return }
        let key = try self.deferralOwnerKey(
            installationId: installationId, localUserId: localUserId, apiBaseUrl: apiBaseUrl, mode: configuration.mode
        )
        let members = Set(aliases)
        let signature = Data(SHA256.hash(data: try JSONEncoder().encode([canonical] + members.sorted())))
        // Both /me callers can finish out of order, even across sync service instances.
        latestDeferralOwnerRequests.withLock { requests in
            if let latest = requests[key], requestedAt < latest { return }
            requests[key] = requestedAt
            let previous = UserDefaults.standard.data(forKey: key)
            guard members.count > 1 || previous != nil else { return }
            if signature != previous { UserDefaults.standard.set(signature, forKey: key) }
        }
    }

    // Consume a verified membership change at the next serialized hot sync. A /me
    // response during pagination must not let the old snapshot mark the new owner hydrated.
    func reconcileDeferralOwnerIfNeeded(session: CloudLinkedSession, installationId: String) throws {
        guard !session.authorization.isGuest else { return }
        let key = try self.deferralOwnerKey(
            installationId: installationId, localUserId: session.userId,
            apiBaseUrl: session.apiBaseUrl, mode: session.configurationMode
        )
        let appliedKey = key + ".applied"
        guard let signature = UserDefaults.standard.data(forKey: key),
              signature != UserDefaults.standard.data(forKey: appliedKey),
              let scope = try self.reviewModeSyncScope(session: session, installationId: installationId) else { return }
        try self.withHotSyncTransaction(session: session, installationId: installationId, scope: scope) { _ in
            _ = try self.core.execute(
                sql: "UPDATE review_mode_sync_state SET review_deferrals_snapshot_change_id = NULL WHERE owner_id = ?",
                values: [.text(scope.ownerId)]
            )
        }
        UserDefaults.standard.set(signature, forKey: appliedKey)
    }

    func withHotSyncTransaction<Result>(
        session: CloudLinkedSession, installationId: String, scope: ReviewModeScope?,
        _ body: (ReviewModeStore?) throws -> Result
    ) throws -> Result {
        guard let scope else {
            // Legacy links without a verified user can sync ordinary content only.
            return try self.core.inTransaction {
                guard try self.reviewModeSyncScope(session: session, installationId: installationId) == nil else {
                    throw CancellationError()
                }
                return try body(nil)
            }
        }
        return try self.withReviewModeTransaction(scope: scope) { store in
            guard try self.reviewModeSyncScope(session: session, installationId: installationId) == scope else {
                throw CancellationError()
            }
            return try body(store)
        }
    }

    func markReviewDeferralsRefreshPending(workspaceId: String) throws {
        let previous = try self.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId)
        if let previous, !previous.hasPrefix(reviewDeferralRefreshTokenPrefix) {
            // Rotate the pending token without narrowing an unfinished card refresh.
            try self.workspaceSyncStateStore.markRemoteCardRefreshPending(workspaceId: workspaceId, reviewScheduleImpact: false)
            return
        }
        try self.core.execute(
            sql: "UPDATE sync_state SET pending_remote_card_refresh_token = ? WHERE workspace_id = ?",
            values: [.text(reviewDeferralRefreshTokenPrefix + UUID().uuidString), .text(workspaceId)]
        )
    }

    /// Loads the next FIFO outbox page for one batched push request.
    func loadOutboxEntries(workspaceId: String, limit: Int) throws -> [PersistedOutboxEntry] {
        try self.outboxStore.loadOutboxEntries(workspaceId: workspaceId, limit: limit)
    }

    func deleteOutboxEntries(operationIds: [String]) throws {
        try self.outboxStore.deleteOutboxEntries(operationIds: operationIds)
    }

    func deleteAllOutboxEntries(workspaceId: String) throws {
        try self.outboxStore.deleteAllOutboxEntries(workspaceId: workspaceId)
    }

    func disconnectCloudServerKeepingLocalWorkspace(workspaceId: String) throws {
        try self.core.inTransaction {
            let settings = try self.workspaceSettingsStore.loadCloudSettings()
            if settings.cloudState == .linked || settings.cloudState == .guest,
               settings.linkedUserId?.isEmpty == false {
                for workspace in try self.workspaceSettingsStore.loadCachedWorkspaces() {
                    let scope = try ReviewModeScope(workspaceId: workspace.workspaceId, cloudSettings: settings)
                    try self.outboxStore.deleteReviewModeOperations(scope: scope)
                    try ReviewModeStore(core: self.core, scope: scope).clearReviewModes()
                }
            }
            // Content is bootstrapped from local rows. Only the outbox retains private operation IDs.
            try self.outboxStore.deleteContentOperations(workspaceId: workspaceId)
            #if !os(watchOS)
            if let pending = try self.outboxStore.pendingCardMaintenanceRefresh(workspaceId: workspaceId) {
                try self.outboxStore.finishCardMaintenanceRefresh(workspaceId: workspaceId, token: pending.token)
            }
            #endif

            try self.workspaceSettingsStore.updateCloudSettings(
                cloudState: .disconnected,
                linkedUserId: nil,
                linkedWorkspaceId: nil,
                activeWorkspaceId: workspaceId,
                linkedEmail: nil
            )
            try self.workspaceSyncStateStore.resetCheckpointsForDisconnect(workspaceId: workspaceId)
        }
    }

    func deleteStaleReviewEventOutboxEntries(workspaceId: String) throws -> DeletedOutboxEntriesSummary {
        try self.core.inTransaction {
            let cloudSettings = try self.workspaceSettingsStore.loadCloudSettings()
            return try self.outboxStore.deleteStaleReviewEventOutboxEntries(
                workspaceId: workspaceId,
                currentInstallationId: cloudSettings.installationId
            )
        }
    }

    func markOutboxEntriesFailed(operationIds: [String], message: String) throws {
        try self.outboxStore.markOutboxEntriesFailed(operationIds: operationIds, message: message)
    }

    func loadLastAppliedHotChangeId(workspaceId: String) throws -> Int64 {
        try self.workspaceSyncStateStore.loadLastAppliedHotChangeId(workspaceId: workspaceId)
    }

    func setLastAppliedHotChangeId(workspaceId: String, changeId: Int64) throws {
        try self.workspaceSyncStateStore.setLastAppliedHotChangeId(workspaceId: workspaceId, changeId: changeId)
    }

    func loadLastAppliedReviewSequenceId(workspaceId: String) throws -> Int64 {
        try self.workspaceSyncStateStore.loadLastAppliedReviewSequenceId(workspaceId: workspaceId)
    }

    func setLastAppliedReviewSequenceId(workspaceId: String, reviewSequenceId: Int64) throws {
        try self.workspaceSyncStateStore.setLastAppliedReviewSequenceId(
            workspaceId: workspaceId,
            reviewSequenceId: reviewSequenceId
        )
    }

    func hasHydratedHotState(workspaceId: String) throws -> Bool {
        try self.workspaceSyncStateStore.hasHydratedHotState(workspaceId: workspaceId)
    }

    func setHasHydratedHotState(workspaceId: String, hasHydratedHotState: Bool) throws {
        try self.workspaceSyncStateStore.setHasHydratedHotState(
            workspaceId: workspaceId,
            hasHydratedHotState: hasHydratedHotState
        )
    }

    func hasHydratedReviewHistory(workspaceId: String) throws -> Bool {
        try self.workspaceSyncStateStore.hasHydratedReviewHistory(workspaceId: workspaceId)
    }

    func setHasHydratedReviewHistory(workspaceId: String, hasHydratedReviewHistory: Bool) throws {
        try self.workspaceSyncStateStore.setHasHydratedReviewHistory(
            workspaceId: workspaceId,
            hasHydratedReviewHistory: hasHydratedReviewHistory
        )
    }

    func hasPendingReviewHistoryImport(workspaceId: String) throws -> Bool {
        try self.workspaceSyncStateStore.hasPendingReviewHistoryImport(workspaceId: workspaceId)
    }

    func setPendingReviewHistoryImport(workspaceId: String, pendingReviewHistoryImport: Bool) throws {
        try self.workspaceSyncStateStore.setPendingReviewHistoryImport(
            workspaceId: workspaceId,
            pendingReviewHistoryImport: pendingReviewHistoryImport
        )
    }

    func loadReviewEvents(workspaceId: String) throws -> [ReviewEvent] {
        try self.cardStore.loadReviewEvents(workspaceId: workspaceId)
    }

    func loadPendingReviewEventPayloads(
        workspaceId: String,
        installationId: String
    ) throws -> [ReviewEventSyncPayload] {
        let outboxEntries = try self.outboxStore.loadOutboxEntries(
            workspaceId: workspaceId,
            limit: Int.max
        )

        var pendingReviewEvents: [ReviewEventSyncPayload] = []
        for outboxEntry in outboxEntries {
            guard outboxEntry.operation.entityType == .reviewEvent else {
                continue
            }

            guard outboxEntry.operation.action == .append else {
                throw LocalStoreError.database(
                    "Pending review event outbox action is invalid: \(outboxEntry.operation.action.rawValue)"
                )
            }

            guard case .reviewEvent(let payload) = outboxEntry.operation.payload else {
                throw LocalStoreError.database("Pending review event outbox payload is invalid")
            }

            guard payload.installationId == installationId else {
                continue
            }

            pendingReviewEvents.append(payload)
        }

        return pendingReviewEvents
    }

    func hasPendingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.outboxStore.hasPendingCardOperation(
            workspaceId: workspaceId,
            installationId: installationId
        )
    }

    func hasPendingReviewScheduleImpactingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.outboxStore.hasPendingReviewScheduleImpactingCardOperation(
            workspaceId: workspaceId,
            installationId: installationId
        )
    }

    func loadPendingReviewScheduleCardTotalDelta(
        workspaceIds: [String],
        installationId: String
    ) throws -> Int {
        var totalDelta = 0
        for workspaceId in workspaceIds {
            totalDelta += try self.outboxStore.loadPendingReviewScheduleCardTotalDelta(
                workspaceId: workspaceId,
                installationId: installationId
            )
        }

        return totalDelta
    }

    func loadJournalMode() throws -> String {
        try self.core.scalarText(sql: "PRAGMA journal_mode;", values: [])
    }

    /// Exports the current mutable workspace winners for empty-remote bootstrap.
    func loadHotBootstrapPushSnapshot(
        workspaceId: String, installationId: String, deferringUserAdditions: Bool
    ) throws -> HotBootstrapPushSnapshot {
        let pendingUserAdditions = try self.outboxStore.pendingUserAdditions(
            workspaceId: workspaceId, installationId: installationId, operationIds: nil
        )
        let pendingUserAdditionIds = Set(pendingUserAdditions.map(\.cardId))
        let localCards = try self.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId)
        let userAddedCardIds = Set(localCards.filter { card in
            pendingUserAdditionIds.contains(card.cardId)
                && card.metadata.creationKind == .userAdded
                && card.metadata.onboardingDemo == nil
        }.map(\.cardId))
        // Inserting a tombstone first would consume the insert that proves the live creation.
        let replayedCardIds = deferringUserAdditions ? pendingUserAdditionIds : Set(localCards.filter { card in
            userAddedCardIds.contains(card.cardId) && card.deletedAt != nil
        }.map(\.cardId))
        let cards = localCards.filter { !replayedCardIds.contains($0.cardId) }.map { card in
            SyncBootstrapEntryEnvelope(
                entry: SyncBootstrapEntry(entityType: .card, entityId: card.cardId, action: .upsert, payload: .card(card)),
                pendingUserAddition: userAddedCardIds.contains(card.cardId)
            )
        }
        let decks = try self.deckStore.loadDecksIncludingDeleted(workspaceId: workspaceId).map { deck in
            SyncBootstrapEntryEnvelope(
                entry: SyncBootstrapEntry(entityType: .deck, entityId: deck.deckId, action: .upsert, payload: .deck(deck)),
                pendingUserAddition: false
            )
        }
        let schedulerSettings = try self.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
        let schedulerEntry = SyncBootstrapEntryEnvelope(
            entry: SyncBootstrapEntry(
                entityType: .workspaceSchedulerSettings, entityId: workspaceId,
                action: .upsert, payload: .workspaceSchedulerSettings(schedulerSettings)
            ),
            pendingUserAddition: false
        )
        let coveredOutboxEntries = try self.loadOutboxEntries(workspaceId: workspaceId, limit: Int.max).filter { entry in
            switch entry.operation.payload {
            case .reviewDeferral, .practiceAnswer:
                return false
            case .card:
                return !replayedCardIds.contains(entry.operation.entityId)
            case .reviewEvent(let payload):
                // Ordinary review pushes must remain available if historical import is deferred.
                return !deferringUserAdditions && !replayedCardIds.contains(payload.cardId)
            default:
                return true
            }
        }

        // Media assets are registered remotely only through the upload API.
        return HotBootstrapPushSnapshot(
            entries: cards + decks + [schedulerEntry],
            coveredOutboxEntries: coveredOutboxEntries
        )
    }

    @discardableResult
    func prepareReferencedMediaAssetUploadsForHotBootstrap(workspaceId: String) throws -> [MediaTransferQueueEntry] {
        let activeCards = try self.cardStore.loadCardsIncludingDeleted(workspaceId: workspaceId).filter { card in
            card.deletedAt == nil
        }
        let referencedMediaAssetIds = managedMediaAssetIdsReferencedByCards(cards: activeCards)
        guard referencedMediaAssetIds.isEmpty == false else {
            return []
        }

        let createdAt = nowIsoTimestamp()
        return try self.core.inTransaction {
            var transferEntries: [MediaTransferQueueEntry] = []
            for mediaAssetId in referencedMediaAssetIds.sorted() {
                if let transferEntry = try self.prepareReferencedMediaAssetUploadForHotBootstrap(
                    workspaceId: workspaceId,
                    mediaAssetId: mediaAssetId,
                    createdAt: createdAt
                ) {
                    transferEntries.append(transferEntry)
                }
            }

            return transferEntries
        }
    }

    func loadOptionalMediaAssetIncludingDeleted(workspaceId: String, mediaAssetId: String) throws -> MediaAsset? {
        try self.mediaAssetStore.loadOptionalMediaAssetIncludingDeleted(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId
        )
    }

    /// Applies one bootstrap entry from the hot current-state lane.
    func applySyncBootstrapEntry(workspaceId: String, entry: SyncBootstrapEntry) throws -> SyncApplyResult {
        try self.core.inTransaction {
            let result = try self.syncApplier.applySyncBootstrapEntry(workspaceId: workspaceId, entry: entry, reviewStore: nil)
            if entry.entityType == .card && result.didApply {
                try self.workspaceSyncStateStore.markRemoteCardRefreshPending(
                    workspaceId: workspaceId,
                    reviewScheduleImpact: result.reviewScheduleImpact
                )
            }
            return result
        }
    }

    /// Applies one immutable review-history event from background pull/import.
    ///
    /// Review history is no longer part of hot change replay. Keep this path
    /// aligned with:
    /// - `apps/ios/Flashcards/Flashcards/Cloud/Sync/CloudSyncService.swift`
    /// - `apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/cloud/sync/SyncLocalStore.kt`
    /// - the iOS sync tests that cover review-history application semantics
    func applyReviewHistoryEvent(workspaceId: String, reviewEvent: ReviewEvent) throws -> Bool {
        try self.core.inTransaction {
            try self.syncApplier.applyReviewHistoryEvent(workspaceId: workspaceId, reviewEvent: reviewEvent)
        }
    }

    /// Applies one hot current-state change from `/sync/pull`.
    ///
    /// If you add another hot entity type here, update the pull contract in
    /// `apps/backend/src/sync/contracts/types.ts`,
    /// `apps/android/data/local/src/main/java/com/flashcardsopensourceapp/data/local/cloud/sync/SyncLocalStore.kt`,
    /// and the iOS sync tests that assert hot-state application semantics.
    func applySyncChange(workspaceId: String, change: SyncChange) throws -> SyncApplyResult {
        try self.core.inTransaction {
            let result = try self.syncApplier.applySyncChange(workspaceId: workspaceId, change: change, reviewStore: nil)
            if change.entityType == .card && result.didApply {
                try self.workspaceSyncStateStore.markRemoteCardRefreshPending(
                    workspaceId: workspaceId,
                    reviewScheduleImpact: result.reviewScheduleImpact
                )
            }
            return result
        }
    }

    func prepareReferencedMediaAssetUploadForSavedCard(
        workspaceId: String,
        mediaAssetId: String,
        createdAt: String
    ) throws -> MediaTransferQueueEntry? {
        try self.prepareReferencedMediaAssetUpload(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId,
            createdAt: createdAt,
            context: .savedCard,
            existingTransferPolicy: .anyUpload
        )
    }

    private func prepareReferencedMediaAssetUploadForHotBootstrap(
        workspaceId: String,
        mediaAssetId: String,
        createdAt: String
    ) throws -> MediaTransferQueueEntry? {
        try self.prepareReferencedMediaAssetUpload(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId,
            createdAt: createdAt,
            context: .hotBootstrap,
            existingTransferPolicy: .pendingOnly
        )
    }

    private func prepareReferencedMediaAssetUpload(
        workspaceId: String,
        mediaAssetId: String,
        createdAt: String,
        context: ReferencedMediaAssetUploadContext,
        existingTransferPolicy: ReferencedMediaAssetUploadExistingTransferPolicy
    ) throws -> MediaTransferQueueEntry? {
        guard let mediaAsset = try self.mediaAssetStore.loadOptionalMediaAssetIncludingDeleted(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId
        ) else {
            throw LocalStoreError.validation(
                "\(context.actionDescription) because a card references a missing media asset: workspaceId=\(workspaceId) mediaAssetId=\(mediaAssetId)"
            )
        }
        guard mediaAsset.deletedAt == nil else {
            throw LocalStoreError.validation(
                "\(context.actionDescription) because a card references a deleted media asset: workspaceId=\(workspaceId) mediaAssetId=\(mediaAssetId)"
            )
        }

        let normalizedSha256 = try normalizedMediaSha256(sha256: mediaAsset.sha256)
        guard let cacheEntry = try self.mediaTransferStore.loadOptionalBlobCacheEntry(sha256: normalizedSha256) else {
            throw LocalStoreError.validation(
                "\(context.actionDescription) because referenced media is not cached for upload: workspaceId=\(workspaceId) mediaAssetId=\(mediaAssetId) sha256=\(normalizedSha256)"
            )
        }
        try validateReferencedMediaAssetCache(
            databaseURL: self.databaseURL,
            mediaAsset: mediaAsset,
            cacheEntry: cacheEntry,
            context: context
        )

        guard try self.hasExistingReferencedMediaAssetUploadTransfer(
            workspaceId: workspaceId,
            mediaAssetId: mediaAssetId,
            sha256: normalizedSha256,
            mimeType: mediaAsset.mimeType,
            sizeBytes: mediaAsset.sizeBytes,
            existingTransferPolicy: existingTransferPolicy
        ) == false else {
            return nil
        }

        return try self.mediaTransferStore.enqueueTransfer(
            request: MediaTransferEnqueueRequest(
                transferId: UUID().uuidString.lowercased(),
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                kind: .upload,
                sha256: normalizedSha256,
                mimeType: mediaAsset.mimeType,
                sizeBytes: mediaAsset.sizeBytes,
                createdAt: createdAt
            )
        )
    }

    private func hasExistingReferencedMediaAssetUploadTransfer(
        workspaceId: String,
        mediaAssetId: String,
        sha256: String,
        mimeType: String,
        sizeBytes: Int64,
        existingTransferPolicy: ReferencedMediaAssetUploadExistingTransferPolicy
    ) throws -> Bool {
        switch existingTransferPolicy {
        case .pendingOnly:
            return try self.mediaTransferStore.hasPendingUploadTransferMatchingAsset(
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                sha256: sha256,
                mimeType: mimeType,
                sizeBytes: sizeBytes
            )
        case .anyUpload:
            return try self.mediaTransferStore.hasUploadTransferMatchingAsset(
                workspaceId: workspaceId,
                mediaAssetId: mediaAssetId,
                sha256: sha256,
                mimeType: mimeType,
                sizeBytes: sizeBytes
            )
        }
    }
}

private enum ReferencedMediaAssetUploadContext {
    case hotBootstrap
    case savedCard

    var actionDescription: String {
        switch self {
        case .hotBootstrap:
            return "Cannot bootstrap workspace"
        case .savedCard:
            return "Cannot save card"
        }
    }
}

private enum ReferencedMediaAssetUploadExistingTransferPolicy {
    case pendingOnly
    case anyUpload
}

private func managedMediaAssetIdsReferencedByCards(cards: [Card]) -> Set<String> {
    cards.reduce(into: Set<String>()) { result, card in
        result.formUnion(managedMediaAssetIdsReferencedInMarkdown(text: card.frontText))
        result.formUnion(managedMediaAssetIdsReferencedInMarkdown(text: card.backText))
    }
}

private func validateReferencedMediaAssetCache(
    databaseURL: URL,
    mediaAsset: MediaAsset,
    cacheEntry: MediaBlobCacheEntry,
    context: ReferencedMediaAssetUploadContext
) throws {
    let normalizedSha256 = try normalizedMediaSha256(sha256: mediaAsset.sha256)
    let expectedRelativePath = try mediaBlobCacheRelativePath(sha256: normalizedSha256)
    guard mediaAsset.sizeBytes > 0 else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media asset size must be positive: mediaAssetId=\(mediaAsset.mediaAssetId) sizeBytes=\(mediaAsset.sizeBytes)"
        )
    }
    guard cacheEntry.sha256 == normalizedSha256,
          cacheEntry.localRelativePath == expectedRelativePath,
          cacheEntry.mimeType.lowercased() == mediaAsset.mimeType.lowercased(),
          cacheEntry.sizeBytes == mediaAsset.sizeBytes else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache metadata does not match the media asset: mediaAssetId=\(mediaAsset.mediaAssetId)"
        )
    }

    let cacheURL = databaseURL
        .deletingLastPathComponent()
        .appendingPathComponent(cacheEntry.localRelativePath, isDirectory: false)
    guard FileManager.default.fileExists(atPath: cacheURL.path) else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file is missing: mediaAssetId=\(mediaAsset.mediaAssetId) path=\(cacheEntry.localRelativePath)"
        )
    }

    let fileValidation = try streamReferencedMediaAssetCacheFileValidation(
        fileURL: cacheURL,
        mediaAssetId: mediaAsset.mediaAssetId,
        context: context
    )
    guard fileValidation.sizeBytes == mediaAsset.sizeBytes else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file size does not match the media asset: mediaAssetId=\(mediaAsset.mediaAssetId) expected=\(mediaAsset.sizeBytes) actual=\(fileValidation.sizeBytes)"
        )
    }
    guard fileValidation.sha256 == normalizedSha256 else {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file SHA-256 does not match the media asset: mediaAssetId=\(mediaAsset.mediaAssetId) expected=\(normalizedSha256) actual=\(fileValidation.sha256)"
        )
    }
}

private func streamReferencedMediaAssetCacheFileValidation(
    fileURL: URL,
    mediaAssetId: String,
    context: ReferencedMediaAssetUploadContext
) throws -> ReferencedMediaAssetCacheFileValidation {
    do {
        let fileHandle = try FileHandle(forReadingFrom: fileURL)
        return try scanReferencedMediaAssetCacheFile(
            fileHandle: fileHandle,
            mediaAssetId: mediaAssetId
        )
    } catch let error as LocalStoreError {
        throw error
    } catch {
        throw LocalStoreError.validation(
            "\(context.actionDescription) because referenced media cache file is unreadable: mediaAssetId=\(mediaAssetId) path=\(fileURL.path) error=\(Flashcards.errorMessage(error: error))"
        )
    }
}

private func scanReferencedMediaAssetCacheFile(
    fileHandle: FileHandle,
    mediaAssetId: String
) throws -> ReferencedMediaAssetCacheFileValidation {
    do {
        var sizeBytes: Int64 = 0
        var hasher = SHA256()
        while true {
            guard let chunk = try fileHandle.read(upToCount: referencedMediaAssetCacheValidationChunkSizeBytes),
                  chunk.isEmpty == false else {
                break
            }

            hasher.update(data: chunk)
            sizeBytes += Int64(chunk.count)
        }

        try closeReferencedMediaAssetCacheFileHandle(fileHandle: fileHandle, mediaAssetId: mediaAssetId)
        return ReferencedMediaAssetCacheFileValidation(
            sizeBytes: sizeBytes,
            sha256: referencedMediaAssetHexSHA256(digest: hasher.finalize())
        )
    } catch {
        try closeReferencedMediaAssetCacheFileHandleAfterFailure(
            fileHandle: fileHandle,
            mediaAssetId: mediaAssetId,
            failure: error
        )
    }
}

private func closeReferencedMediaAssetCacheFileHandle(
    fileHandle: FileHandle,
    mediaAssetId: String
) throws {
    do {
        try fileHandle.close()
    } catch {
        throw LocalStoreError.validation(
            "Cannot bootstrap workspace because referenced media cache file close failed: mediaAssetId=\(mediaAssetId) error=\(Flashcards.errorMessage(error: error))"
        )
    }
}

private func closeReferencedMediaAssetCacheFileHandleAfterFailure(
    fileHandle: FileHandle,
    mediaAssetId: String,
    failure: Error
) throws -> Never {
    do {
        try fileHandle.close()
    } catch {
        throw LocalStoreError.validation(
            "Cannot bootstrap workspace because referenced media cache file validation and close failed: mediaAssetId=\(mediaAssetId) validationError=\(Flashcards.errorMessage(error: failure)); closeError=\(Flashcards.errorMessage(error: error))"
        )
    }

    throw failure
}

private func referencedMediaAssetHexSHA256(digest: SHA256.Digest) -> String {
    digest.map { byte in
        String(format: "%02x", byte)
    }.joined()
}
