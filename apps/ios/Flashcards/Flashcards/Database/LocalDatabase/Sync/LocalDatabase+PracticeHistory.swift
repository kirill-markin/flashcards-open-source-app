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
    let reviewEvidenceChanged: Bool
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
            var reviewEvidenceChanged = false
            if let reviews {
                for event in reviews.reviewEvents {
                    try Task.checkCancellation()
                    if try self.syncApplier.applyReviewHistoryEvent(workspaceId: scope.workspaceId, reviewEvent: event) {
                        insertedReviewCount += 1
                    }
                }
                if reviews.nextReviewSequenceId != cursor.reviewSequenceId {
                    reviewEvidenceChanged = try store.recordProgressPage(reviews, after: cursor.reviewSequenceId)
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
                insertedReviewCount: insertedReviewCount, reviewEvidenceChanged: reviewEvidenceChanged,
                practiceHistoryChanged: practiceHistoryChanged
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

private extension ReviewModeStore {
    func recordProgressPage(_ page: SyncReviewHistoryPullResponse, after: Int64) throws -> Bool {
        guard page.nextReviewSequenceId - after >= Int64(page.reviewEvents.count) else {
            throw LocalStoreError.validation("Invalid Review sequence interval after \(after) for \(scope.workspaceId)")
        }
        try core.execute(
            sql: "INSERT OR IGNORE INTO study_state(workspace_id, owner_id) VALUES (?, ?)", values: scope.bindings
        )
        // Global sequences can have gaps. Every workspace watermark past the cursor
        // includes the first row, even when only the last row has an exact sequence.
        let count = page.reviewEvents.count
        let changed = try core.execute(
            sql: """
            INSERT INTO study_progress_reviews(
                workspace_id, owner_id, action_id, after_sequence, through_sequence, first_after_cursor
            )
            SELECT :workspace, :owner, json_extract(e.value, '$.reviewEventId'),
                   CASE WHEN e.key = :last THEN :high - 1 ELSE :low + e.key END,
                   :high - (:last - e.key), CASE WHEN e.key = 0 AND :last > 0 THEN :low END
            FROM json_each(:events) e
            WHERE EXISTS (SELECT 1 FROM review_events r WHERE r.workspace_id = :workspace AND r.replica_id = :installation
                AND r.review_event_id = json_extract(e.value, '$.reviewEventId'))
               OR EXISTS (SELECT 1 FROM study_local_actions a WHERE a.workspace_id = :workspace AND a.owner_id = :owner
                AND a.action_id = json_extract(e.value, '$.reviewEventId') AND a.rejected = 0)
               OR EXISTS (SELECT 1 FROM study_progress_reviews p WHERE p.workspace_id = :workspace AND p.owner_id = :owner
                AND p.action_id = json_extract(e.value, '$.reviewEventId'))
            ON CONFLICT(workspace_id, owner_id, action_id) DO UPDATE SET
                after_sequence = excluded.after_sequence, through_sequence = excluded.through_sequence,
                first_after_cursor = excluded.first_after_cursor
            """, values: scope.bindings + [.integer(Int64(count - 1)), .integer(page.nextReviewSequenceId),
                .integer(after), .text(try core.encodeJsonString(value: page.reviewEvents)), .text(scope.installationId)]
        )
        return changed > 0
    }
}
