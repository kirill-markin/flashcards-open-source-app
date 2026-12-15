import Foundation

struct ReviewHistoryCursor: Equatable, Sendable {
    let reviewSequenceId: Int64
    let practiceOwnerId: String?
    let practiceSequenceId: Int64?
    let hasHydratedPracticeHistory: Bool
}

struct PracticeHistoryPage: Sendable {
    let answers: [LocalPracticeAnswer]
    let nextSequenceId: Int64
    let hasMore: Bool
}

struct ReviewHistoryPageChanges: Sendable {
    let insertedReviewCount: Int
    let practiceHistoryChanged: Bool
}

extension LocalDatabase {
    func hasLinkedHistoryOwner(scope: ReviewModeScope, session: CloudLinkedSession) throws -> Bool {
        let settings = try self.workspaceSettingsStore.loadCloudSettings()
        guard (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == session.workspaceId,
              try ReviewModeScope(workspaceId: session.workspaceId, cloudSettings: settings) == scope else {
            throw CancellationError()
        }

        switch settings.cloudState {
        case .linked, .guest:
            let configuration = try loadCloudServiceConfiguration()
            guard settings.linkedUserId == session.userId,
                  (settings.cloudState == .guest) == session.authorization.isGuest,
                  configuration.mode == session.configurationMode,
                  equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(session.apiBaseUrl) else {
                throw CancellationError()
            }
            return true
        case .disconnected, .linkingReady:
            // Until the local owner is bound, only ordinary workspace history can be pulled.
            return false
        }
    }

    func loadReviewHistoryCursor(scope: ReviewModeScope, session: CloudLinkedSession) throws -> ReviewHistoryCursor {
        let practice = try self.hasLinkedHistoryOwner(scope: scope, session: session)
            ? self.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope)
            : nil
        return ReviewHistoryCursor(
            reviewSequenceId: try self.loadLastAppliedReviewSequenceId(workspaceId: scope.workspaceId),
            practiceOwnerId: practice?.practiceOwnerId,
            practiceSequenceId: practice?.lastAppliedPracticeSequenceId,
            hasHydratedPracticeHistory: practice?.hasHydratedPracticeHistory == true
        )
    }

    func bindPracticeHistoryOwner(
        scope: ReviewModeScope,
        session: CloudLinkedSession,
        previousOwnerId: String,
        identity: CloudAccountIdentity
    ) throws -> String {
        guard !session.authorization.isGuest, !identity.originalUserId.isEmpty else {
            throw CancellationError()
        }
        let canonical = identity.canonicalAccountId ?? identity.originalUserId
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: canonical)
        if canonical != session.userId || identity.originalUserId != session.userId || ownerId != previousOwnerId {
            guard let aliases = identity.linkedAccountIds, identity.canonicalAccountId != nil,
                  aliases.contains(identity.originalUserId), aliases.contains(canonical), aliases.contains(session.userId),
                  aliases.contains(where: { "user:\($0)" == previousOwnerId }) else {
                throw LocalStoreError.validation("Unverified Practice history owner for workspace \(scope.workspaceId)")
            }
        }
        guard previousOwnerId != ownerId else { return ownerId }

        try self.withReviewModeTransaction(scope: scope) { store in
            try Task.checkCancellation()
            guard try self.hasLinkedHistoryOwner(scope: scope, session: session) else { throw CancellationError() }
            try self.workspaceSyncStateStore.rebindPracticeHistory(
                scope: scope, previousOwnerId: previousOwnerId, ownerId: ownerId
            )

            // The server preserves the attempt and its time, but assigns new positions in the destination stream.
            try self.core.execute(
                sql: """
                UPDATE practice_answers SET practice_sequence_id = NULL
                WHERE workspace_id = ? AND owner_id = ? AND practice_sequence_id IS NOT NULL
                """,
                values: store.scope.bindings
            )
            try Task.checkCancellation()
        }
        return ownerId
    }

    func applyReviewHistoryPage(
        scope: ReviewModeScope,
        session: CloudLinkedSession,
        cursor: ReviewHistoryCursor,
        reviews: SyncReviewHistoryPullResponse?,
        practice: PracticeHistoryPage?
    ) throws -> ReviewHistoryPageChanges {
        try self.withReviewModeTransaction(scope: scope) { store in
            try Task.checkCancellation()
            guard try self.loadReviewHistoryCursor(scope: scope, session: session) == cursor else {
                throw CancellationError()
            }

            var insertedReviewCount = 0
            if let reviews {
                for event in reviews.reviewEvents {
                    try Task.checkCancellation()
                    if try self.syncApplier.applyReviewHistoryEvent(workspaceId: scope.workspaceId, reviewEvent: event) {
                        insertedReviewCount += 1
                    }
                }
                if reviews.nextReviewSequenceId != cursor.reviewSequenceId {
                    try self.setLastAppliedReviewSequenceId(
                        workspaceId: scope.workspaceId, reviewSequenceId: reviews.nextReviewSequenceId
                    )
                }
                if !reviews.hasMore, try !self.hasHydratedReviewHistory(workspaceId: scope.workspaceId) {
                    try self.setHasHydratedReviewHistory(workspaceId: scope.workspaceId, hasHydratedReviewHistory: true)
                }
            }

            let practiceHistoryChanged = try self.applyPracticeHistoryPage(store: store, cursor: cursor, page: practice)
            try Task.checkCancellation()
            return ReviewHistoryPageChanges(
                insertedReviewCount: insertedReviewCount, practiceHistoryChanged: practiceHistoryChanged
            )
        }
    }

    private func applyPracticeHistoryPage(
        store: ReviewModeStore,
        cursor: ReviewHistoryCursor,
        page: PracticeHistoryPage?
    ) throws -> Bool {
        guard let sequenceId = cursor.practiceSequenceId else { return false }
        // A host without Practice cannot confirm completeness, even after a previous successful pull.
        let nextSequenceId = page?.nextSequenceId ?? sequenceId
        let hasHydrated = page?.hasMore == false
        guard nextSequenceId != sequenceId || hasHydrated != cursor.hasHydratedPracticeHistory else { return false }
        if let page {
            for answer in page.answers {
                try Task.checkCancellation()
                try store.upsertPracticeAnswer(answer)
            }
        }
        try self.workspaceSyncStateStore.setPracticeHistoryCheckpoint(
            scope: store.scope, sequenceId: nextSequenceId, hasHydrated: hasHydrated
        )
        return true
    }
}
