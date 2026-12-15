enum CloudSyncMapper {
    static func makeCard(workspaceId: String, payload: RemoteCardChangePayload) -> Card {
        Card(
            cardId: payload.cardId,
            workspaceId: workspaceId,
            frontText: payload.frontText,
            backText: payload.backText,
            cardType: payload.cardType,
            metadata: payload.metadata,
            tags: payload.tags,
            status: payload.status ?? .active,
            dueAt: payload.dueAt,
            createdAt: payload.createdAt,
            reps: payload.reps,
            lapses: payload.lapses,
            fsrsCardState: payload.fsrsCardState,
            fsrsStepIndex: payload.fsrsStepIndex,
            fsrsStability: payload.fsrsStability,
            fsrsDifficulty: payload.fsrsDifficulty,
            fsrsLastReviewedAt: payload.fsrsLastReviewedAt,
            fsrsScheduledDays: payload.fsrsScheduledDays,
            clientUpdatedAt: payload.clientUpdatedAt,
            lastModifiedByReplicaId: payload.lastModifiedByReplicaId,
            lastOperationId: payload.lastOperationId,
            updatedAt: payload.updatedAt,
            deletedAt: payload.deletedAt
        )
    }

    static func makeDeck(workspaceId: String, payload: RemoteDeckChangePayload) -> Deck {
        Deck(
            deckId: payload.deckId,
            workspaceId: workspaceId,
            name: payload.name,
            filterDefinition: payload.filterDefinition,
            createdAt: payload.createdAt,
            clientUpdatedAt: payload.clientUpdatedAt,
            lastModifiedByReplicaId: payload.lastModifiedByReplicaId,
            lastOperationId: payload.lastOperationId,
            updatedAt: payload.updatedAt,
            deletedAt: payload.deletedAt
        )
    }

    static func makeWorkspaceSchedulerSettings(
        payload: RemoteWorkspaceSchedulerSettingsChangePayload
    ) -> WorkspaceSchedulerSettings {
        WorkspaceSchedulerSettings(
            algorithm: payload.algorithm,
            desiredRetention: payload.desiredRetention,
            learningStepsMinutes: payload.learningStepsMinutes,
            relearningStepsMinutes: payload.relearningStepsMinutes,
            maximumIntervalDays: payload.maximumIntervalDays,
            enableFuzz: payload.enableFuzz,
            clientUpdatedAt: payload.clientUpdatedAt,
            lastModifiedByReplicaId: payload.lastModifiedByReplicaId,
            lastOperationId: payload.lastOperationId,
            updatedAt: payload.updatedAt
        )
    }

    static func makeMediaAsset(workspaceId: String, payload: RemoteMediaAssetChangePayload) -> MediaAsset {
        MediaAsset(
            mediaAssetId: payload.mediaAssetId,
            workspaceId: workspaceId,
            mimeType: payload.mimeType,
            sizeBytes: payload.sizeBytes,
            sha256: payload.sha256,
            sourceUrl: payload.sourceUrl,
            createdAt: payload.createdAt,
            clientUpdatedAt: payload.clientUpdatedAt,
            lastModifiedByReplicaId: payload.lastModifiedByReplicaId,
            lastOperationId: payload.lastOperationId,
            updatedAt: payload.updatedAt,
            deletedAt: payload.deletedAt
        )
    }

    static func makeReviewEvent(workspaceId: String, payload: RemoteReviewEventChangePayload) -> ReviewEvent {
        ReviewEvent(
            reviewEventId: payload.reviewEventId,
            workspaceId: workspaceId,
            cardId: payload.cardId,
            replicaId: payload.replicaId,
            clientEventId: payload.clientEventId,
            rating: payload.rating,
            reviewedAtClient: payload.reviewedAtClient,
            reviewedTimeZone: payload.reviewedTimeZone,
            reviewedAtServer: payload.reviewedAtServer
        )
    }

    static func makeReviewEvent(payload: RemoteReviewEventEnvelope) -> ReviewEvent {
        ReviewEvent(
            reviewEventId: payload.reviewEventId,
            workspaceId: payload.workspaceId,
            cardId: payload.cardId,
            replicaId: payload.replicaId,
            clientEventId: payload.clientEventId,
            rating: payload.rating,
            reviewedAtClient: payload.reviewedAtClient,
            reviewedTimeZone: payload.reviewedTimeZone,
            reviewedAtServer: payload.reviewedAtServer
        )
    }

    static func makeReviewDeferral(payload: RemoteReviewDeferralChangePayload) -> LocalReviewDeferral {
        LocalReviewDeferral(
            cardId: payload.cardId,
            deferralId: payload.deferralId,
            deferredUntilMillis: payload.deferredUntilMillis,
            clientUpdatedAtMillis: payload.clientUpdatedAtMillis,
            lastModifiedByReplicaId: payload.lastModifiedByReplicaId,
            lastOperationId: payload.lastOperationId,
            fsrsLastReviewedAtMillis: payload.fsrsLastReviewedAtMillis,
            maintenanceRevision: payload.maintenanceRevision,
            deletedAtMillis: payload.deletedAtMillis
        )
    }

    static func makeSyncBootstrapEntry(
        workspaceId: String,
        entry: RemoteSyncBootstrapEntryEnvelope
    ) -> SyncBootstrapEntry {
        switch entry.payload {
        case .reviewDeferral(let payload):
            return SyncBootstrapEntry(
                entityType: entry.entityType, entityId: entry.entityId, action: entry.action,
                payload: .reviewDeferral(payload)
            )
        case .card(let payload):
            return SyncBootstrapEntry(
                entityType: entry.entityType,
                entityId: entry.entityId,
                action: entry.action,
                payload: .card(Self.makeCard(workspaceId: workspaceId, payload: payload))
            )
        case .deck(let payload):
            return SyncBootstrapEntry(
                entityType: entry.entityType,
                entityId: entry.entityId,
                action: entry.action,
                payload: .deck(Self.makeDeck(workspaceId: workspaceId, payload: payload))
            )
        case .mediaAsset(let payload):
            return SyncBootstrapEntry(
                entityType: entry.entityType,
                entityId: entry.entityId,
                action: entry.action,
                payload: .mediaAsset(Self.makeMediaAsset(workspaceId: workspaceId, payload: payload))
            )
        case .workspaceSchedulerSettings(let payload):
            return SyncBootstrapEntry(
                entityType: entry.entityType,
                entityId: entry.entityId,
                action: entry.action,
                payload: .workspaceSchedulerSettings(Self.makeWorkspaceSchedulerSettings(payload: payload))
            )
        }
    }

    /// Maps one backend hot pull change into the local hot-state model.
    ///
    /// Hot pull must never contain review events. If that ever changes in the
    /// backend, update both this function and `RemoteSyncChangeEnvelope`.
    static func makeSyncChange(workspaceId: String, change: RemoteSyncChangeEnvelope) -> SyncChange {
        switch change.payload {
        case .reviewDeferral(let payload):
            return SyncChange(
                changeId: change.changeId, entityType: change.entityType, entityId: change.entityId,
                action: change.action, payload: .reviewDeferral(payload)
            )
        case .card(let payload):
            return SyncChange(
                changeId: change.changeId,
                entityType: change.entityType,
                entityId: change.entityId,
                action: change.action,
                payload: .card(Self.makeCard(workspaceId: workspaceId, payload: payload))
            )
        case .deck(let payload):
            return SyncChange(
                changeId: change.changeId,
                entityType: change.entityType,
                entityId: change.entityId,
                action: change.action,
                payload: .deck(Self.makeDeck(workspaceId: workspaceId, payload: payload))
            )
        case .mediaAsset(let payload):
            return SyncChange(
                changeId: change.changeId,
                entityType: change.entityType,
                entityId: change.entityId,
                action: change.action,
                payload: .mediaAsset(Self.makeMediaAsset(workspaceId: workspaceId, payload: payload))
            )
        case .workspaceSchedulerSettings(let payload):
            return SyncChange(
                changeId: change.changeId,
                entityType: change.entityType,
                entityId: change.entityId,
                action: change.action,
                payload: .workspaceSchedulerSettings(Self.makeWorkspaceSchedulerSettings(payload: payload))
            )
        }
    }
}
