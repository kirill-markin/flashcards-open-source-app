import Foundation
import SQLite3

struct ReviewModeScope: Hashable, Sendable {
    let workspaceId: String
    let ownerId: String
    let installationId: String

    init(workspaceId: String, cloudSettings: CloudSettings) throws {
        self.workspaceId = workspaceId
        self.installationId = cloudSettings.installationId
        switch cloudSettings.cloudState {
        case .linked, .guest:
            self.ownerId = try Self.linkedOwnerId(userId: cloudSettings.linkedUserId)
        case .disconnected, .linkingReady:
            guard cloudSettings.linkedUserId == nil, !cloudSettings.installationId.isEmpty else {
                throw LocalStoreError.database("Invalid local review owner for workspace \(workspaceId)")
            }
            self.ownerId = "local:\(cloudSettings.installationId)"
        }
    }

    static func linkedOwnerId(userId: String?) throws -> String {
        guard let userId, !userId.isEmpty else {
            throw LocalStoreError.database("Missing account ID for linked review data")
        }
        return "user:\(userId)"
    }

    var bindings: [SQLiteValue] {
        [.text(self.workspaceId), .text(self.ownerId)]
    }
}

struct LocalReviewDeferral: Equatable, Sendable {
    let cardId: String
    let deferralId: String?
    let deferredUntilMillis: Int64?
    let clientUpdatedAtMillis: Int64
    let lastModifiedByReplicaId: String
    let lastOperationId: String
    let fsrsLastReviewedAtMillis: Int64?
    let maintenanceRevision: Int64
    let deletedAtMillis: Int64?
}

struct LocalPracticeAttempt: Equatable, Sendable {
    let attemptId: UUID
    let cardId: String
    let sessionId: UUID
    let rating: ReviewRating
    let answeredAtClientMillis: Int64
    let timeZone: String
    let answeredLocalDate: String
    let delaySeconds: Int
    let shownEarly: Bool

    fileprivate func matchesReplay(_ other: Self) -> Bool {
        guard self.attemptId == other.attemptId, self.cardId == other.cardId, self.sessionId == other.sessionId,
              self.rating == other.rating, self.answeredAtClientMillis == other.answeredAtClientMillis,
              self.answeredLocalDate == other.answeredLocalDate, self.delaySeconds == other.delaySeconds,
              self.shownEarly == other.shownEarly else { return false }
        if self.timeZone == other.timeZone { return true }
        guard let zone = Self.canonicalTimeZone(self.timeZone) else { return false }
        return zone == Self.canonicalTimeZone(other.timeZone)
    }

    // Foundation's BCP 47 zone key resolves IANA aliases without equating unrelated zones at the same offset.
    private static func canonicalTimeZone(_ name: String) -> String? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let locale = Locale.identifier(.bcp47, from: "en@timezone=\(trimmed)")
        let zone = Locale(identifier: locale).timeZone?.identifier
        return zone == "Etc/GMT" ? "Etc/UTC" : zone
    }
}

struct LocalPracticeAnswer: Equatable, Sendable {
    let attempt: LocalPracticeAttempt
    let answeredAtServerMillis: Int64?
    let practiceSequenceId: Int64?
}

enum PracticeAnswerWriteResult: Sendable {
    case inserted
    case attachedServerMetadata
    case duplicate
}

extension DatabaseCore {
    static func columnOptionalInt64(statement: OpaquePointer, index: Int32) -> Int64? {
        sqlite3_column_type(statement, index) == SQLITE_NULL ? nil : self.columnInt64(statement: statement, index: index)
    }

    func requireReviewModeTransaction() throws {
        guard sqlite3_get_autocommit(self.connection) == 0 else {
            throw LocalStoreError.database("Review mode writes require a transaction with the outbox or sync checkpoint")
        }
    }
}

extension LocalDatabase {
    func reviewModeScope(workspaceId: String) throws -> ReviewModeScope {
        try ReviewModeScope(workspaceId: workspaceId, cloudSettings: self.workspaceSettingsStore.loadCloudSettings())
    }

    func withReviewModeTransaction<Result>(
        scope: ReviewModeScope,
        _ body: (ReviewModeStore) throws -> Result
    ) throws -> Result {
        try self.core.inTransaction {
            guard try self.reviewModeScope(workspaceId: scope.workspaceId) == scope else {
                throw LocalStoreError.validation("Review owner changed for workspace \(scope.workspaceId)")
            }
            return try body(ReviewModeStore(core: self.core, scope: scope))
        }
    }

    #if !os(watchOS)
    func submitReviewModeAction(_ request: ReviewModeSubmission) throws {
        let scope = request.owner.scope
        try self.withReviewModeTransaction(scope: scope) { store in
            let configuration = try loadCloudServiceConfiguration()
            guard configuration.mode == request.owner.configurationMode,
                  equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(request.owner.apiBaseUrl),
                  try self.workspaceSettingsStore.loadWorkspace().workspaceId == scope.workspaceId else {
                throw LocalStoreError.validation("Review account or workspace changed before saving the action")
            }
            switch request.action {
            case .deferReview(let card, let occurredAt, let delaySeconds):
                guard ReviewTimingPreferences.validSeconds.contains(delaySeconds) else {
                    throw LocalStoreError.validation("Invalid Review Later delay \(delaySeconds)")
                }
                guard card.workspaceId == scope.workspaceId,
                      try self.loadEligibleReviewCards(
                        workspaceId: scope.workspaceId, cardIds: [card.cardId],
                        reviewQueryDefinition: request.query.queryDefinition, now: occurredAt
                      )[card.cardId] != nil else {
                    throw LocalStoreError.validation("Card \(card.cardId) is no longer available for Review")
                }
                let reviewedAt = try card.fsrsLastReviewedAt.map { value in
                    guard let millis = parseStrictIsoTimestampEpochMillis(value: value) else {
                        throw LocalStoreError.validation("Invalid last review time for card \(card.cardId): \(value)")
                    }
                    return millis
                }
                let tappedAt = epochMillis(date: occurredAt)
                let deferral = LocalReviewDeferral(
                    cardId: card.cardId, deferralId: nil,
                    deferredUntilMillis: tappedAt + Int64(delaySeconds) * 1_000,
                    clientUpdatedAtMillis: tappedAt, lastModifiedByReplicaId: scope.installationId,
                    lastOperationId: request.operationId, fsrsLastReviewedAtMillis: reviewedAt,
                    maintenanceRevision: card.metadata.maintenanceRevision ?? 0, deletedAtMillis: nil
                )
                // A server clear can carry a pending card operation's ID. Only a new tap needs an unused ID.
                guard try self.core.scalarInt(
                    sql: "SELECT EXISTS (SELECT 1 FROM outbox WHERE operation_id = ?)",
                    values: [.text(deferral.lastOperationId)]
                ) == 0 else {
                    throw LocalStoreError.validation("Deferral operation \(deferral.lastOperationId) already belongs to a pending write")
                }
                // Eligibility above rules out a live hold. A prior publication (even a
                // tombstone) can sort after the real tap when the clock was corrected.
                let inactive = try store.loadReviewDeferral(cardId: card.cardId)
                guard try store.upsertReviewDeferral(deferral, replacingInactiveOperation: inactive?.lastOperationId) else {
                    throw LocalStoreError.validation("Review deferral for card \(card.cardId) was superseded")
                }
                try self.outboxStore.enqueueReviewDeferralUpsertOperation(scope: scope, deferral: deferral)
                guard try store.hasMatchingDeferralBasis(cardId: card.cardId) else {
                    throw LocalStoreError.validation("Review schedule changed for card \(card.cardId)")
                }
            case .practice(let attempt):
                guard try self.cardStore.loadPracticeCards(
                    workspaceId: scope.workspaceId, reviewQueryDefinition: request.query.queryDefinition,
                    cardIds: [attempt.cardId]
                )[attempt.cardId] != nil else {
                    throw LocalStoreError.validation("Card \(attempt.cardId) is no longer available for Practice")
                }
                let answer = LocalPracticeAnswer(attempt: attempt, answeredAtServerMillis: nil, practiceSequenceId: nil)
                guard try store.upsertPracticeAnswer(answer) == .inserted else {
                    throw LocalStoreError.validation("Practice attempt \(attempt.attemptId) was already recorded")
                }
                try self.outboxStore.enqueuePracticeAnswerAppendOperation(
                    scope: scope, operationId: request.operationId, attempt: attempt
                )
            }
        }
    }
    #endif

    // The fork deletes both workspace shells. A deferred FK keeps the local rows in this
    // transaction until the new shell exists and prevents a partial move from committing.
    func stageReviewModesForFork(
        sourceWorkspaceId: String,
        destinationWorkspaceId: String,
        settings: CloudSettings
    ) throws -> ReviewModeScope? {
        try self.core.requireReviewModeTransaction()
        let scope = try ReviewModeScope(workspaceId: sourceWorkspaceId, cloudSettings: settings)
        let cardIds = try self.core.query(
            sql: """
            SELECT card_id FROM review_deferrals WHERE workspace_id = ? AND owner_id = ?
            UNION
            SELECT card_id FROM practice_answers WHERE workspace_id = ? AND owner_id = ?
            """,
            values: scope.bindings + scope.bindings
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        }
        guard !cardIds.isEmpty else { return nil }
        let stagingId = UUID().uuidString.lowercased()
        let store = ReviewModeStore(core: self.core, scope: scope)
        for cardId in cardIds {
            let forkedId = forkedCardIdForWorkspace(
                sourceWorkspaceId: sourceWorkspaceId, destinationWorkspaceId: destinationWorkspaceId, sourceCardId: cardId
            )
            try store.remapCard(sourceCardId: cardId, replacementCardId: forkedId, destinationWorkspaceId: stagingId)
        }
        return try ReviewModeScope(workspaceId: stagingId, cloudSettings: settings)
    }

    func bindReviewModes(source: ReviewModeScope, session: CloudLinkedSession) throws {
        try self.core.requireReviewModeTransaction()
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: session.userId)
        let values = [SQLiteValue.text(session.workspaceId), .text(ownerId)] + source.bindings
        try self.core.execute(
            sql: "UPDATE review_deferrals SET workspace_id = ?, owner_id = ? WHERE workspace_id = ? AND owner_id = ?",
            values: values
        )
        try self.core.execute(
            sql: """
            UPDATE practice_answers
            SET workspace_id = ?, owner_id = ?, answered_at_server_millis = NULL, practice_sequence_id = NULL
            WHERE workspace_id = ? AND owner_id = ?
            """,
            values: values
        )
        try self.workspaceSyncStateStore.deleteReviewModeSyncState(scope: source)
    }
}

struct ReviewModeStore {
    let core: DatabaseCore
    let scope: ReviewModeScope

    func remapCard(sourceCardId: String, replacementCardId: String, destinationWorkspaceId: String) throws {
        try self.core.requireReviewModeTransaction()
        try WorkspaceOutboxRewriter(core: self.core).discardObsoleteDeferralBeforeRemap(
            store: self, sourceCardId: sourceCardId
        )
        let source = self.scope.bindings + [.text(sourceCardId)]
        try self.core.execute(
            sql: """
            UPDATE review_deferrals
            SET workspace_id = ?, card_id = ?, deferral_id = NULL, maintenance_revision = 0, last_modified_by_replica_id = ?
            WHERE workspace_id = ? AND owner_id = ? AND card_id = ?
            """,
            values: [.text(destinationWorkspaceId), .text(replacementCardId), .text(self.scope.installationId)] + source
        )
        try self.core.execute(
            sql: """
            UPDATE practice_answers SET workspace_id = ?, card_id = ?
            WHERE workspace_id = ? AND owner_id = ? AND card_id = ?
            """,
            values: [.text(destinationWorkspaceId), .text(replacementCardId)] + source
        )
    }

    func loadReviewDeferral(cardId: String) throws -> LocalReviewDeferral? {
        try self.core.query(
            sql: """
            SELECT card_id, deferral_id, deferred_until_millis, client_updated_at_millis,
                last_modified_by_replica_id, last_operation_id, fsrs_last_reviewed_at_millis,
                maintenance_revision, deleted_at_millis
            FROM review_deferrals WHERE workspace_id = ? AND owner_id = ? AND card_id = ?
            """,
            values: self.scope.bindings + [.text(cardId)]
        ) { statement in
            LocalReviewDeferral(
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                deferralId: DatabaseCore.columnOptionalText(statement: statement, index: 1),
                deferredUntilMillis: DatabaseCore.columnOptionalInt64(statement: statement, index: 2),
                clientUpdatedAtMillis: DatabaseCore.columnInt64(statement: statement, index: 3),
                lastModifiedByReplicaId: DatabaseCore.columnText(statement: statement, index: 4),
                lastOperationId: DatabaseCore.columnText(statement: statement, index: 5),
                fsrsLastReviewedAtMillis: DatabaseCore.columnOptionalInt64(statement: statement, index: 6),
                maintenanceRevision: DatabaseCore.columnInt64(statement: statement, index: 7),
                deletedAtMillis: DatabaseCore.columnOptionalInt64(statement: statement, index: 8)
            )
        }.first
    }

    func loadDeferredCardId(deferralId: String) throws -> String? {
        try self.core.query(
            sql: "SELECT card_id FROM review_deferrals WHERE workspace_id = ? AND owner_id = ? AND deferral_id = ?",
            values: self.scope.bindings + [.text(deferralId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        }.first
    }

    private func deferralBasisRevision(_ deferral: LocalReviewDeferral, previous: LocalReviewDeferral?) throws -> Int64 {
        let observed = deferral.maintenanceRevision
        guard deferral.fsrsLastReviewedAtMillis == nil, deferral.deletedAtMillis == nil else { return observed }
        let local = deferral.lastModifiedByReplicaId == self.scope.installationId
        guard (previous?.maintenanceRevision ?? 0) > observed || (local && observed > 0) else { return observed }
        let authored = try self.core.query(
            sql: """
            SELECT COALESCE(json_extract(metadata_json, '$.maintenanceRevision'), 0)
            FROM cards WHERE workspace_id = ? AND card_id = ?
            """,
            values: [.text(self.scope.workspaceId), .text(deferral.cardId)]
        ) { statement in
            DatabaseCore.columnInt64(statement: statement, index: 0)
        }.first
        if local, observed > (authored ?? 0) {
            throw LocalStoreError.validation("Review deferral for card \(deferral.cardId) is ahead of its authored revision")
        }
        // A replacement can inherit evidence ahead of the retained card. An
        // older tap cannot borrow a later hold's basis across an incorporated reset.
        guard let previous, previous.maintenanceRevision > observed, previous.fsrsLastReviewedAtMillis == nil,
              let authored, authored <= observed,
              try self.hasMatchingDeferralBasis(cardId: deferral.cardId) else { return observed }
        return previous.maintenanceRevision
    }

    @discardableResult
    func upsertReviewDeferral(_ deferral: LocalReviewDeferral) throws -> Bool {
        try self.upsertReviewDeferral(deferral, replacingInactiveOperation: nil)
    }

    fileprivate func upsertReviewDeferral(
        _ deferral: LocalReviewDeferral, replacingInactiveOperation: String?
    ) throws -> Bool {
        try self.core.requireReviewModeTransaction()
        let previous = try self.loadReviewDeferral(cardId: deferral.cardId)
        if previous == deferral { return false }
        let previousOperationId = previous?.lastOperationId
        let local = deferral.lastModifiedByReplicaId == self.scope.installationId
        let revision = try self.deferralBasisRevision(deferral, previous: previous)
        // An installation ID cannot break a tie against the server's winning replica.
        if let previous, !local, previous.lastModifiedByReplicaId == self.scope.installationId,
           previous.clientUpdatedAtMillis == deferral.clientUpdatedAtMillis,
           previous.lastOperationId != deferral.lastOperationId, previous.deletedAtMillis == nil {
            try self.removeProvisionalDeferral(cardId: previous.cardId, matchingOperationId: previous.lastOperationId)
        }

        let applied = try self.core.execute(
            sql: """
            INSERT INTO review_deferrals AS stored (
                workspace_id, owner_id, card_id, deferral_id, deferred_until_millis, client_updated_at_millis,
                last_modified_by_replica_id, last_operation_id, fsrs_last_reviewed_at_millis,
                maintenance_revision, deleted_at_millis
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace_id, owner_id, card_id) DO UPDATE SET
                deferral_id = COALESCE(excluded.deferral_id, stored.deferral_id),
                deferred_until_millis = excluded.deferred_until_millis,
                client_updated_at_millis = excluded.client_updated_at_millis,
                last_modified_by_replica_id = excluded.last_modified_by_replica_id,
                last_operation_id = excluded.last_operation_id,
                fsrs_last_reviewed_at_millis = excluded.fsrs_last_reviewed_at_millis,
                maintenance_revision = excluded.maintenance_revision,
                deleted_at_millis = excluded.deleted_at_millis
            WHERE ((excluded.client_updated_at_millis, excluded.last_modified_by_replica_id, excluded.last_operation_id)
                > (stored.client_updated_at_millis, stored.last_modified_by_replica_id, stored.last_operation_id)
                OR (stored.last_operation_id = :inactive AND excluded.last_operation_id <> stored.last_operation_id))
                AND (excluded.client_updated_at_millis <> stored.client_updated_at_millis
                    OR excluded.last_operation_id <> stored.last_operation_id
                    OR (stored.last_modified_by_replica_id <> :installation AND excluded.last_modified_by_replica_id <> :installation))
            """,
            values: self.scope.bindings + [
                .text(deferral.cardId), deferral.deferralId.map(SQLiteValue.text) ?? .null,
                deferral.deferredUntilMillis.map(SQLiteValue.integer) ?? .null, .integer(deferral.clientUpdatedAtMillis),
                .text(deferral.lastModifiedByReplicaId), .text(deferral.lastOperationId),
                deferral.fsrsLastReviewedAtMillis.map(SQLiteValue.integer) ?? .null, .integer(revision),
                deferral.deletedAtMillis.map(SQLiteValue.integer) ?? .null,
                replacingInactiveOperation.map(SQLiteValue.text) ?? .null, .text(self.scope.installationId)
            ]
        )
        if applied == 1 {
            if let previousOperationId, previousOperationId != deferral.lastOperationId, local {
                try self.core.execute(
                    sql: """
                    DELETE FROM outbox WHERE operation_id = ? AND workspace_id = ? AND installation_id = ?
                        AND entity_type = 'review_deferral' AND entity_id = ?
                    """,
                    values: [
                        .text(previousOperationId), .text(self.scope.workspaceId),
                        .text(self.scope.installationId), .text(deferral.cardId)
                    ]
                )
            }
            return true
        }

        // A matching echo can replace the provisional installation ID even when it sorts lower.
        // Neither the echo nor a local retry can resurrect a tombstone.
        return try self.core.execute(
            sql: """
            UPDATE review_deferrals
            SET deferral_id = CASE WHEN last_modified_by_replica_id = :installation
                    THEN COALESCE(:id, deferral_id) ELSE COALESCE(deferral_id, :id) END,
                last_modified_by_replica_id = CASE WHEN last_modified_by_replica_id = :installation
                    THEN :replica ELSE last_modified_by_replica_id END,
                maintenance_revision = CASE WHEN last_modified_by_replica_id = :installation AND :replica <> :installation
                    THEN :revision ELSE maintenance_revision END,
                deleted_at_millis = COALESCE(deleted_at_millis, :deleted)
            WHERE workspace_id = ? AND owner_id = ? AND card_id = ?
                AND client_updated_at_millis = ? AND last_operation_id = ?
                AND (last_modified_by_replica_id = :replica OR last_modified_by_replica_id = :installation OR :replica = :installation)
                AND ((deferral_id IS NULL AND :id IS NOT NULL)
                    OR (last_modified_by_replica_id = :installation AND :replica <> :installation)
                    OR (deleted_at_millis IS NULL AND :deleted IS NOT NULL))
            """,
            values: [
                .text(self.scope.installationId), deferral.deferralId.map(SQLiteValue.text) ?? .null,
                .text(deferral.lastModifiedByReplicaId), .integer(revision),
                deferral.deletedAtMillis.map(SQLiteValue.integer) ?? .null
            ] + self.scope.bindings + [
                .text(deferral.cardId), .integer(deferral.clientUpdatedAtMillis), .text(deferral.lastOperationId)
            ]
        ) == 1
    }

    @discardableResult
    func invalidateReviewDeferral(cardId: String, matchingOperationId: String, deletedAtMillis: Int64) throws -> Bool {
        try self.core.requireReviewModeTransaction()
        return try self.core.execute(
            sql: """
            UPDATE review_deferrals SET deleted_at_millis = ?
            WHERE workspace_id = ? AND owner_id = ? AND card_id = ? AND last_operation_id = ? AND deleted_at_millis IS NULL
            """,
            values: [.integer(deletedAtMillis)] + self.scope.bindings + [.text(cardId), .text(matchingOperationId)]
        ) == 1
    }

    @discardableResult
    func upsertPracticeAnswer(_ answer: LocalPracticeAnswer) throws -> PracticeAnswerWriteResult {
        try self.core.requireReviewModeTransaction()
        let attempt = answer.attempt
        let attemptId = attempt.attemptId.uuidString.lowercased()
        let inserted = try self.core.execute(
            sql: """
            INSERT INTO practice_answers (
                workspace_id, owner_id, attempt_id, card_id, session_id, rating, answered_at_client_millis,
                time_zone, answered_local_date, delay_seconds, shown_early, answered_at_server_millis, practice_sequence_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(attempt_id) DO NOTHING
            """,
            values: self.scope.bindings + [
                .text(attemptId), .text(attempt.cardId), .text(attempt.sessionId.uuidString.lowercased()),
                .integer(Int64(attempt.rating.rawValue)), .integer(attempt.answeredAtClientMillis),
                .text(attempt.timeZone), .text(attempt.answeredLocalDate),
                .integer(Int64(attempt.delaySeconds)), .integer(attempt.shownEarly ? 1 : 0),
                answer.answeredAtServerMillis.map(SQLiteValue.integer) ?? .null,
                answer.practiceSequenceId.map(SQLiteValue.integer) ?? .null
            ]
        )
        if inserted == 1 { return .inserted }

        guard let stored = try self.loadPracticeAnswer(attemptId: attempt.attemptId),
              stored.attempt.matchesReplay(attempt) else {
            throw LocalStoreError.validation("Practice attempt \(attemptId) was reused with a different owner or answer")
        }
        let serverMillis = answer.answeredAtServerMillis ?? stored.answeredAtServerMillis
        let sequenceId = answer.practiceSequenceId ?? stored.practiceSequenceId
        guard stored.answeredAtServerMillis == nil || stored.answeredAtServerMillis == serverMillis,
              stored.practiceSequenceId == nil || stored.practiceSequenceId == sequenceId else {
            throw LocalStoreError.validation("Conflicting server metadata for practice attempt \(attemptId)")
        }
        if stored.answeredAtServerMillis == serverMillis && stored.practiceSequenceId == sequenceId {
            return .duplicate
        }
        try self.core.execute(
            sql: """
            UPDATE practice_answers SET answered_at_server_millis = ?, practice_sequence_id = ?
            WHERE workspace_id = ? AND owner_id = ? AND attempt_id = ?
            """,
            values: [serverMillis.map(SQLiteValue.integer) ?? .null, sequenceId.map(SQLiteValue.integer) ?? .null]
                + self.scope.bindings + [.text(attemptId)]
        )
        return .attachedServerMetadata
    }

    func loadPracticeAnswer(attemptId: UUID) throws -> LocalPracticeAnswer? {
        try self.core.query(
            sql: "\(Self.practiceAnswerSQL) AND attempt_id = ?",
            values: self.scope.bindings + [.text(attemptId.uuidString.lowercased())],
            map: Self.mapPracticeAnswer
        ).first
    }

    func loadPracticeAnswers(
        cardId: String?,
        before: LocalPracticeAttempt?,
        limit: Int
    ) throws -> [LocalPracticeAnswer] {
        guard limit > 0 else {
            throw LocalStoreError.validation("Practice history page size must be positive")
        }
        var sql = Self.practiceAnswerSQL
        var values = self.scope.bindings
        if let cardId {
            sql += " AND card_id = ?"
            values.append(.text(cardId))
        }
        if let before {
            sql += " AND (answered_at_client_millis, attempt_id) < (?, ?)"
            values.append(.integer(before.answeredAtClientMillis))
            values.append(.text(before.attemptId.uuidString.lowercased()))
        }
        sql += " ORDER BY answered_at_client_millis DESC, attempt_id DESC LIMIT ?"
        values.append(.integer(Int64(limit)))
        return try self.core.query(sql: sql, values: values, map: Self.mapPracticeAnswer)
    }

    private static let practiceAnswerSQL = """
        SELECT attempt_id, card_id, session_id, rating, answered_at_client_millis, time_zone, answered_local_date,
            delay_seconds, shown_early, answered_at_server_millis, practice_sequence_id
        FROM practice_answers WHERE workspace_id = ? AND owner_id = ?
        """

    private static func mapPracticeAnswer(statement: OpaquePointer) throws -> LocalPracticeAnswer {
        let id = DatabaseCore.columnText(statement: statement, index: 0)
        guard let attemptId = UUID(uuidString: id),
              let sessionId = UUID(uuidString: DatabaseCore.columnText(statement: statement, index: 2)),
              let rating = ReviewRating(rawValue: Int(DatabaseCore.columnInt64(statement: statement, index: 3))),
              let delaySeconds = Int(exactly: DatabaseCore.columnInt64(statement: statement, index: 7)) else {
            throw LocalStoreError.database("Invalid stored practice attempt \(id)")
        }
        return LocalPracticeAnswer(
            attempt: LocalPracticeAttempt(
                attemptId: attemptId,
                cardId: DatabaseCore.columnText(statement: statement, index: 1),
                sessionId: sessionId,
                rating: rating,
                answeredAtClientMillis: DatabaseCore.columnInt64(statement: statement, index: 4),
                timeZone: DatabaseCore.columnText(statement: statement, index: 5),
                answeredLocalDate: DatabaseCore.columnText(statement: statement, index: 6),
                delaySeconds: delaySeconds,
                shownEarly: DatabaseCore.columnInt64(statement: statement, index: 8) == 1
            ),
            answeredAtServerMillis: DatabaseCore.columnOptionalInt64(statement: statement, index: 9),
            practiceSequenceId: DatabaseCore.columnOptionalInt64(statement: statement, index: 10)
        )
    }

    func clearReviewModes() throws {
        try self.core.requireReviewModeTransaction()
        try self.core.execute(sql: "DELETE FROM review_deferrals WHERE workspace_id = ? AND owner_id = ?", values: self.scope.bindings)
        try self.core.execute(sql: "DELETE FROM practice_answers WHERE workspace_id = ? AND owner_id = ?", values: self.scope.bindings)
        try WorkspaceSyncStateStore(core: self.core).deleteReviewModeSyncState(scope: self.scope)
    }
}
