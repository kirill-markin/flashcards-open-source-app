import Foundation

struct PendingUserAddition {
    let operationId: String
    let cardId: String
    let createdAt: String
}

private struct CardOutboxPayload: Codable {
    let cardId: String
    let frontText: String
    let backText: String
    let cardType: String
    let metadata: CardMetadata
    let tags: [String]
    let status: CardStatus?
    let statusOnly: Bool?
    let previouslyReviewable: Bool
    let dueAt: String?
    let createdAt: String
    let reps: Int
    let lapses: Int
    let fsrsCardState: String
    let fsrsStepIndex: Int?
    let fsrsStability: Double?
    let fsrsDifficulty: Double?
    let fsrsLastReviewedAt: String?
    let fsrsScheduledDays: Int?
    let deletedAt: String?
}

private struct CardOutboxIntent: Decodable {
    let statusOnly: Bool?
}

private struct LegacyCardOutboxPayload: Decodable {
    let frontText: String
    let backText: String
    let tags: [String]
    let effortLevel: String?
    let dueAt: String?
    let reps: Int
    let lapses: Int
    let fsrsCardState: String
    let fsrsStepIndex: Int?
    let fsrsStability: Double?
    let fsrsDifficulty: Double?
    let fsrsLastReviewedAt: String?
    let fsrsScheduledDays: Int?
    let deletedAt: String?
}

private struct PendingCardOutboxPayload: Decodable {
    let cardId: String
    let status: CardStatus?
    let previouslyReviewable: Bool?
    let deletedAt: String?
}

private struct DeckOutboxPayload: Codable {
    let deckId: String
    let name: String
    let filterDefinition: DeckFilterDefinition
    let createdAt: String
    let deletedAt: String?
}

private struct WorkspaceSchedulerSettingsOutboxPayload: Codable {
    let algorithm: String
    let desiredRetention: Double
    let learningStepsMinutes: [Int]
    let relearningStepsMinutes: [Int]
    let maximumIntervalDays: Int
    let enableFuzz: Bool
}

private struct ReviewEventOutboxPayload: Codable {
    let reviewEventId: String
    let cardId: String
    let installationId: String
    let clientEventId: String
    let rating: Int
    let reviewedAtClient: String
    let reviewedTimeZone: String?
}

private struct ReviewEventOutboxCandidate {
    let operationId: String
    let payloadJson: String
}

private enum OutboxSelection {
    case pending
    case push(ReviewModeScope?)
}

private func reviewModeTimestamp(_ millis: Int64) -> String {
    formatIsoTimestamp(date: Date(timeIntervalSince1970: Double(millis) / 1_000))
}

private struct PendingReviewScheduleCardTotalDeltaEntry {
    let operationId: String
    let entityId: String
    let isInitialCreate: Bool
    let payloadJson: String
    let locallySuspended: Bool
}

private struct PendingReviewScheduleCardTotalChange {
    let previouslyReviewable: Bool
    let finallyReviewable: Bool
}

struct DeletedOutboxEntriesSummary: Hashable {
    let operationCount: Int
}

struct OutboxStore {
    let core: DatabaseCore

    private static let contentPredicate = "entity_type NOT IN ('review_deferral', 'practice_answer')"

    // Local receipt only. Never infer a terminal outcome from an error message or retry count.
    static let rejectedPracticePredicate = "entity_type = 'practice_answer' AND operation_type = 'rejected'"

    // An installation can serve several owners. Match the private row for delivery and unlink alike.
    private static let ownedReviewOperationPredicate = """
        installation_id = ? AND (
            (entity_type = 'review_deferral' AND EXISTS (
                SELECT 1 FROM review_deferrals d WHERE d.workspace_id = outbox.workspace_id
                    AND d.owner_id = :owner AND d.card_id = outbox.entity_id
                    AND d.last_operation_id = outbox.operation_id
            )) OR (entity_type = 'practice_answer' AND EXISTS (
                SELECT 1 FROM practice_answers a WHERE a.workspace_id = outbox.workspace_id
                    AND a.owner_id = :owner AND a.attempt_id = outbox.entity_id
                    AND a.card_id = json_extract(outbox.payload_json, '$.cardId')
            ))
        )
        """

    func hasPendingContentOperations(workspaceId: String) throws -> Bool {
        try self.core.scalarInt(
            sql: "SELECT EXISTS (SELECT 1 FROM outbox WHERE workspace_id = ? AND \(Self.contentPredicate))",
            values: [.text(workspaceId)]
        ) == 1
    }

    func pendingOperationCount(workspaceId: String) throws -> Int {
        try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM outbox WHERE workspace_id = ? AND NOT (\(Self.rejectedPracticePredicate))",
            values: [.text(workspaceId)]
        )
    }

    func loadOutboxEntries(workspaceId: String, limit: Int) throws -> [PersistedOutboxEntry] {
        try self.loadOutboxEntries(workspaceId: workspaceId, limit: limit, excludingCardIds: [], selection: .pending)
    }

    private func loadOutboxEntries(
        workspaceId: String, limit: Int, excludingCardIds: Set<String>, selection: OutboxSelection
    ) throws -> [PersistedOutboxEntry] {
        var values: [SQLiteValue] = [.text(workspaceId), .text(try self.core.encodeJsonString(value: excludingCardIds))]
        var deliveryPredicate = ""
        if case .push(let scope) = selection {
            deliveryPredicate = "AND (\(Self.contentPredicate) OR (\(Self.ownedReviewOperationPredicate)))"
            values.append(scope.map { .text($0.installationId) } ?? .null)
            values.append(scope.map { .text($0.ownerId) } ?? .null)
        }
        return try self.core.query(
            sql: """
            SELECT operation_id, workspace_id, entity_type, entity_id, operation_type, payload_json, client_updated_at,
                created_at, attempt_count, last_error, review_schedule_impact, guest_demo_cleanup_dispatched
            FROM outbox
            WHERE workspace_id = ? AND NOT (\(Self.rejectedPracticePredicate)) AND NOT EXISTS (
                SELECT 1 FROM json_each(?) WHERE value = CASE entity_type
                    WHEN 'card' THEN entity_id
                    WHEN 'review_deferral' THEN entity_id
                    WHEN 'practice_answer' THEN json_extract(payload_json, '$.cardId')
                    WHEN 'review_event' THEN json_extract(payload_json, '$.cardId')
                END
            )
            \(deliveryPredicate)
            ORDER BY rowid ASC
            LIMIT ?
            """,
            values: values + [.integer(Int64(limit))]
        ) { statement in
            let entityTypeRaw = DatabaseCore.columnText(statement: statement, index: 2)
            guard let entityType = SyncEntityType(rawValue: entityTypeRaw) else {
                throw LocalStoreError.database("Stored outbox entity type is invalid: \(entityTypeRaw)")
            }

            let actionRaw = DatabaseCore.columnText(statement: statement, index: 4)
            guard let action = SyncAction(rawValue: actionRaw) else {
                throw LocalStoreError.database("Stored outbox action is invalid: \(actionRaw)")
            }

            let payloadJson = DatabaseCore.columnText(statement: statement, index: 5)
            let operationId = DatabaseCore.columnText(statement: statement, index: 0)
            let entityId = DatabaseCore.columnText(statement: statement, index: 3)
            let clientUpdatedAt = DatabaseCore.columnText(statement: statement, index: 6)

            return PersistedOutboxEntry(
                operationId: operationId,
                workspaceId: DatabaseCore.columnText(statement: statement, index: 1),
                createdAt: DatabaseCore.columnText(statement: statement, index: 7),
                attemptCount: Int(DatabaseCore.columnInt64(statement: statement, index: 8)),
                lastError: DatabaseCore.columnOptionalText(statement: statement, index: 9) ?? "",
                reviewScheduleImpact: DatabaseCore.columnInt64(statement: statement, index: 10) != 0,
                guestDemoCleanupDispatched: DatabaseCore.columnInt64(statement: statement, index: 11) != 0,
                operation: try self.decodeOutboxOperation(
                    workspaceId: workspaceId,
                    operationId: operationId,
                    entityType: entityType,
                    entityId: entityId,
                    action: action,
                    clientUpdatedAt: clientUpdatedAt,
                    payloadJson: payloadJson
                )
            )
        }
    }

    func claimNextPushBatch(
        workspaceId: String, limit: Int, deferringUserAdditionsForInstallationId: String?
    ) throws -> [PersistedOutboxEntry] {
        try self.claimNextPushBatch(
            workspaceId: workspaceId, limit: limit,
            deferringUserAdditionsForInstallationId: deferringUserAdditionsForInstallationId,
            reviewScope: nil
        )
    }

    func claimNextPushBatch(
        workspaceId: String, limit: Int, deferringUserAdditionsForInstallationId: String?,
        reviewScope: ReviewModeScope?
    ) throws -> [PersistedOutboxEntry] {
        while true {
            let (entries, claimed) = try self.core.inTransaction {
                if let reviewScope {
                    let settings = try WorkspaceSettingsStore(core: self.core).loadCloudSettings()
                    guard try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings) == reviewScope else {
                        throw CancellationError()
                    }
                }
                let deferredCardIds = try deferringUserAdditionsForInstallationId.map { installationId in
                    Set(try self.pendingUserAdditions(
                        workspaceId: workspaceId, installationId: installationId, operationIds: nil
                    ).map(\.cardId))
                } ?? []
                let entries = try self.loadOutboxEntries(
                    workspaceId: workspaceId, limit: limit, excludingCardIds: deferredCardIds,
                    selection: .push(reviewScope)
                )
                let claimed = try entries.filter { entry in
                    guard case .guestDemoCleanup(let payload) = entry.operation.payload,
                          !entry.guestDemoCleanupDispatched else {
                        return true
                    }
                    let card = try CardStore(core: self.core).loadOptionalCardIncludingDeleted(
                        workspaceId: workspaceId, cardId: entry.operation.entityId
                    )
                    guard let card, card.isReviewable, card.metadata.onboardingDemo?.wasEdited != true,
                          card.lastOperationId == payload.expectedLastOperationId,
                          card.clientUpdatedAt == payload.expectedClientUpdatedAt else {
                        try self.deleteOutboxEntries(operationIds: [entry.operationId])
                        return false
                    }
                    // The claim is durable before transport. A concurrent edit can only cancel unclaimed cleanup.
                    try self.core.execute(
                        sql: "UPDATE outbox SET guest_demo_cleanup_dispatched = 1 WHERE operation_id = ?",
                        values: [.text(entry.operationId)]
                    )
                    return true
                }
                return (entries, claimed)
            }
            if entries.isEmpty || !claimed.isEmpty {
                return claimed
            }
        }
    }

    func nextCardMutationTimestamp(card: Card, proposed: String) throws -> String {
        let lastQueuedVersion = try self.core.query(
            sql: """
            SELECT client_updated_at FROM outbox
            WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = 'upsert'
            ORDER BY rowid DESC
            LIMIT 1
            """,
            values: [.text(card.workspaceId), .text(card.cardId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        }.first
        let version = try cardMutationTimestamp(proposed: proposed, after: card.clientUpdatedAt)
        guard let lastQueuedVersion else { return version }
        return try cardMutationTimestamp(proposed: version, after: lastQueuedVersion)
    }

    func repairPendingUserAdditionVersions(workspaceId: String, installationId: String) throws {
        try self.core.inTransaction {
            let cardIds = try self.pendingUserAdditions(
                workspaceId: workspaceId, installationId: installationId, operationIds: nil
            ).map(\.cardId)
            guard !cardIds.isEmpty else { return }
            let entries = try self.core.query(
                sql: """
                SELECT entity_id, operation_id, client_updated_at FROM outbox
                WHERE workspace_id = ? AND entity_type = 'card' AND operation_type = 'upsert'
                    AND entity_id IN (SELECT value FROM json_each(?))
                ORDER BY rowid ASC
                """,
                values: [.text(workspaceId), .text(try self.core.encodeJsonString(value: cardIds))]
            ) { statement in
                (
                    cardId: DatabaseCore.columnText(statement: statement, index: 0),
                    operationId: DatabaseCore.columnText(statement: statement, index: 1),
                    version: DatabaseCore.columnText(statement: statement, index: 2)
                )
            }
            // Repair the full chain before a batch or bootstrap can retire its initial create.
            var lastVersions: [String: String] = [:]
            for entry in entries {
                let version = try lastVersions[entry.cardId].map {
                    try cardMutationTimestamp(proposed: entry.version, after: $0)
                } ?? entry.version
                lastVersions[entry.cardId] = version
                guard version != entry.version else { continue }
                try self.core.execute(
                    sql: "UPDATE outbox SET client_updated_at = ? WHERE operation_id = ?",
                    values: [.text(version), .text(entry.operationId)]
                )
                try self.core.execute(
                    sql: """
                    UPDATE cards SET client_updated_at = ?
                    WHERE workspace_id = ? AND card_id = ? AND last_operation_id = ? AND client_updated_at = ?
                    """,
                    values: [
                        .text(version), .text(workspaceId), .text(entry.cardId),
                        .text(entry.operationId), .text(entry.version)
                    ]
                )
            }
        }
    }

    func deleteOutboxEntries(operationIds: [String]) throws {
        for operationId in operationIds {
            _ = try self.core.execute(
                sql: "DELETE FROM outbox WHERE operation_id = ?",
                values: [.text(operationId)]
            )
        }
    }

    func deleteReviewModeOperations(scope: ReviewModeScope) throws {
        try self.core.requireReviewModeTransaction()
        try self.core.execute(
            sql: "DELETE FROM outbox WHERE workspace_id = ? AND \(Self.ownedReviewOperationPredicate)",
            values: [.text(scope.workspaceId), .text(scope.installationId), .text(scope.ownerId)]
        )
    }

    func deleteContentOperations(workspaceId: String) throws {
        try self.core.execute(
            sql: "DELETE FROM outbox WHERE workspace_id = ? AND \(Self.contentPredicate)",
            values: [.text(workspaceId)]
        )
    }

    func deleteAllOutboxEntries(workspaceId: String) throws {
        _ = try self.core.execute(
            sql: "DELETE FROM outbox WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
    }

    func deleteStaleReviewEventOutboxEntries(
        workspaceId: String,
        currentInstallationId: String
    ) throws -> DeletedOutboxEntriesSummary {
        let candidates = try self.core.query(
            sql: """
            SELECT operation_id, payload_json
            FROM outbox
            WHERE workspace_id = ? AND entity_type = 'review_event'
            """,
            values: [.text(workspaceId)]
        ) { statement in
            ReviewEventOutboxCandidate(
                operationId: DatabaseCore.columnText(statement: statement, index: 0),
                payloadJson: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }

        let staleCandidates = try candidates.filter { candidate in
            let payload = try self.core.decoder.decode(
                ReviewEventOutboxPayload.self,
                from: Data(candidate.payloadJson.utf8)
            )
            return payload.installationId != currentInstallationId
        }

        let staleOperationIds = staleCandidates.map(\.operationId)
        try self.deleteOutboxEntries(operationIds: staleOperationIds)
        return DeletedOutboxEntriesSummary(operationCount: staleOperationIds.count)
    }

    func hasPendingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.hasPendingReviewScheduleImpactingCardOperation(
            workspaceId: workspaceId,
            installationId: installationId
        )
    }

    func hasPendingReviewScheduleImpactingCardOperation(
        workspaceId: String,
        installationId: String
    ) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1
                FROM outbox
                WHERE workspace_id = ?
                    AND installation_id = ?
                    AND entity_type = 'card'
                    AND review_schedule_impact = 1
                LIMIT 1
            )
            """,
            values: [
                .text(workspaceId),
                .text(installationId),
            ]
        ) == 1
    }

    func pendingCardStatus(workspaceId: String, cardId: String) throws -> CardStatus? {
        let status = try self.core.query(
            sql: """
            SELECT json_extract(payload_json, '$.status')
            FROM outbox
            WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = 'upsert'
                AND json_extract(payload_json, '$.status') IS NOT NULL
            ORDER BY rowid DESC
            LIMIT 1
            """,
            values: [.text(workspaceId), .text(cardId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        }.first
        guard let status else { return nil }
        guard let cardStatus = CardStatus(rawValue: status) else {
            throw LocalStoreError.database("Invalid pending study status for card (cardId)")
        }
        return cardStatus
    }

    func cancelGuestDemoCleanup(workspaceId: String, cardId: String) throws {
        try self.core.execute(
            sql: """
            DELETE FROM outbox
            WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = ?
                AND guest_demo_cleanup_dispatched = 0
            """,
            values: [.text(workspaceId), .text(cardId), .text(SyncAction.deleteGuestDemo.rawValue)]
        )
    }

    func releaseGuestDemoCleanupClaims(operationIds: Set<String>) throws {
        for operationId in operationIds {
            try self.core.execute(
                sql: "UPDATE outbox SET guest_demo_cleanup_dispatched = 0 WHERE operation_id = ? AND operation_type = ?",
                values: [.text(operationId), .text(SyncAction.deleteGuestDemo.rawValue)]
            )
        }
    }

    func rebasePendingCardReviewEligibility(workspaceId: String, cardId: String, isReviewable: Bool) throws {
        try self.core.execute(
            sql: """
            UPDATE outbox
            SET payload_json = json_set(payload_json, '$.previouslyReviewable', json(?))
            WHERE operation_id = (
                SELECT operation_id FROM outbox
                WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ? AND operation_type = 'upsert'
                    AND review_schedule_impact = 1
                ORDER BY rowid ASC
                LIMIT 1
            )
            """,
            values: [.text(isReviewable ? "true" : "false"), .text(workspaceId), .text(cardId)]
        )
    }

    func pendingCardReviewEligibilityBaseline(workspaceId: String, cardId: String) throws -> Bool? {
        try self.core.query(
            sql: """
            SELECT COALESCE(json_extract(outbox.payload_json, '$.previouslyReviewable'),
                            NOT outbox.is_initial_create AND COALESCE(cards.status <> 'suspended', 1))
            FROM outbox
            LEFT JOIN cards ON cards.workspace_id = outbox.workspace_id AND cards.card_id = outbox.entity_id
            WHERE outbox.workspace_id = ? AND outbox.entity_type = 'card' AND outbox.entity_id = ?
                AND outbox.operation_type = 'upsert' AND outbox.review_schedule_impact = 1
            ORDER BY outbox.rowid ASC
            LIMIT 1
            """,
            values: [.text(workspaceId), .text(cardId)]
        ) { statement in
            DatabaseCore.columnInt64(statement: statement, index: 0) != 0
        }.first
    }

    func pendingUserAdditions(
        workspaceId: String?, installationId: String, operationIds: [String]?
    ) throws -> [PendingUserAddition] {
        let workspace = workspaceId.map(SQLiteValue.text) ?? .null
        let operations = try operationIds.map { .text(try self.core.encodeJsonString(value: $0)) } ?? SQLiteValue.null
        return try self.core.query(
            sql: """
            SELECT operation_id, entity_id, json_extract(payload_json, '$.createdAt') FROM outbox
            WHERE installation_id = ? AND (? IS NULL OR workspace_id = ?)
                AND (? IS NULL OR operation_id IN (SELECT value FROM json_each(?)))
                AND entity_type = 'card' AND operation_type = 'upsert' AND is_initial_create = 1
                AND json_extract(payload_json, '$.metadata.creationKind') = 'user_added'
                AND json_extract(payload_json, '$.metadata.onboardingDemo') IS NULL
                AND json_extract(payload_json, '$.deletedAt') IS NULL
            ORDER BY created_at ASC, rowid ASC
            """,
            values: [.text(installationId), workspace, workspace, operations, operations]
        ) { statement in
            PendingUserAddition(
                operationId: DatabaseCore.columnText(statement: statement, index: 0),
                cardId: DatabaseCore.columnText(statement: statement, index: 1),
                createdAt: DatabaseCore.columnText(statement: statement, index: 2)
            )
        }
    }

    func loadPendingReviewScheduleCardTotalDelta(
        workspaceId: String,
        installationId: String
    ) throws -> Int {
        let entries = try self.core.query(
            sql: """
            SELECT outbox.operation_id, outbox.entity_id, outbox.is_initial_create, outbox.payload_json, cards.status
            FROM outbox
            LEFT JOIN cards ON cards.workspace_id = outbox.workspace_id AND cards.card_id = outbox.entity_id
            WHERE outbox.workspace_id = ?
                AND outbox.installation_id = ?
                AND outbox.entity_type = 'card'
                AND outbox.operation_type = 'upsert'
                AND outbox.review_schedule_impact = 1
            ORDER BY outbox.rowid ASC
            """,
            values: [
                .text(workspaceId),
                .text(installationId),
            ]
        ) { statement in
            PendingReviewScheduleCardTotalDeltaEntry(
                operationId: DatabaseCore.columnText(statement: statement, index: 0),
                entityId: DatabaseCore.columnText(statement: statement, index: 1),
                isInitialCreate: DatabaseCore.columnInt64(statement: statement, index: 2) != 0,
                payloadJson: DatabaseCore.columnText(statement: statement, index: 3),
                locallySuspended: DatabaseCore.columnOptionalText(statement: statement, index: 4) == CardStatus.suspended.rawValue
            )
        }

        var changesByCardId: [String: PendingReviewScheduleCardTotalChange] = [:]
        for entry in entries {
            let existingChange = changesByCardId[entry.entityId]
            let parsedChange = try self.parsePendingReviewScheduleCardTotalChange(entry: entry, precedingChange: existingChange)
            changesByCardId[entry.entityId] = PendingReviewScheduleCardTotalChange(
                previouslyReviewable: parsedChange.previouslyReviewable,
                finallyReviewable: parsedChange.finallyReviewable
            )
        }

        return changesByCardId.values.reduce(0) { total, change in
            total + (change.finallyReviewable ? 1 : 0) - (change.previouslyReviewable ? 1 : 0)
        }
    }

    func markOutboxEntriesFailed(operationIds: [String], message: String) throws {
        for operationId in operationIds {
            _ = try self.core.execute(
                sql: """
                UPDATE outbox
                SET attempt_count = attempt_count + 1, last_error = ?
                WHERE operation_id = ? AND NOT (\(Self.rejectedPracticePredicate))
                """,
                values: [
                    .text(message),
                    .text(operationId)
                ]
            )
        }
    }

    func recordPracticeRejection(scope: ReviewModeScope, operationId: String, message: String) throws {
        try self.core.requireReviewModeTransaction()
        guard try self.core.execute(
            sql: """
            UPDATE outbox SET operation_type = 'rejected', attempt_count = attempt_count + 1, last_error = ?
            WHERE operation_id = ? AND workspace_id = ? AND entity_type = 'practice_answer'
                AND operation_type = 'append' AND \(Self.ownedReviewOperationPredicate)
            """,
            values: [.text(message), .text(operationId), .text(scope.workspaceId), .text(scope.installationId), .text(scope.ownerId)]
        ) == 1 else {
            throw LocalStoreError.validation("Missing owned Practice operation \(operationId) for rejection")
        }
    }

    func latestPracticeRejection(scope: ReviewModeScope) throws -> String? {
        try self.core.query(
            sql: """
            SELECT last_error FROM outbox WHERE workspace_id = ?
                AND \(Self.rejectedPracticePredicate) AND \(Self.ownedReviewOperationPredicate)
            ORDER BY rowid DESC LIMIT 1
            """,
            values: [.text(scope.workspaceId), .text(scope.installationId), .text(scope.ownerId)]
        ) { DatabaseCore.columnText(statement: $0, index: 0) }.first
    }

    #if !os(watchOS)
    func pendingCardMaintenanceRefresh(workspaceId: String) throws -> PendingCardMaintenanceRefresh? {
        try self.core.query(
            sql: """
            SELECT refresh_token, preview_fingerprint, is_acknowledged
            FROM pending_card_maintenance_refresh
            WHERE workspace_id = ?
            """,
            values: [.text(workspaceId)]
        ) { statement in
            PendingCardMaintenanceRefresh(
                token: DatabaseCore.columnText(statement: statement, index: 0),
                previewFingerprint: DatabaseCore.columnText(statement: statement, index: 1),
                status: DatabaseCore.columnInt64(statement: statement, index: 2) == 1 ? .acknowledged : .unresolved
            )
        }.first
    }

    func beginCardMaintenanceRefresh(workspaceId: String, token: String, previewFingerprint: String) throws {
        try self.core.inTransaction {
            let insertedRows = try self.core.execute(
                sql: """
                INSERT INTO pending_card_maintenance_refresh (workspace_id, refresh_token, preview_fingerprint, is_acknowledged)
                VALUES (?, ?, ?, 0)
                ON CONFLICT(workspace_id) DO NOTHING
                """,
                values: [.text(workspaceId), .text(token), .text(previewFingerprint)]
            )
            guard insertedRows == 1 else {
                throw CardMaintenanceError.refreshRequired
            }
        }
    }

    func acknowledgeCardMaintenanceRefresh(workspaceId: String, token: String) throws {
        try self.core.execute(
            sql: "UPDATE pending_card_maintenance_refresh SET is_acknowledged = 1 WHERE workspace_id = ? AND refresh_token = ?",
            values: [.text(workspaceId), .text(token)]
        )
    }

    func finishCardMaintenanceRefresh(workspaceId: String, token: String) throws {
        try self.core.execute(
            sql: "DELETE FROM pending_card_maintenance_refresh WHERE workspace_id = ? AND refresh_token = ?",
            values: [.text(workspaceId), .text(token)]
        )
    }

    func assertCardMaintenanceAllowsSnapshotWrites(workspaceId: String) throws {
        guard try self.pendingCardMaintenanceRefresh(workspaceId: workspaceId) == nil else {
            throw LocalStoreError.validation(CardMaintenanceError.refreshRequiredMessage)
        }
    }
    #endif

    // `isInitialCreate` is the explicit "this is the very first local upsert for
    // this card" bit consumed by loadPendingReviewScheduleCardTotalDelta. Callers
    // pass true exactly once per card (the create path) and false for every later
    // upsert (edits, tombstones, review-applied schedule writes). The bit is
    // persisted on the outbox row (see is_initial_create column, schema v15) so
    // pending card-total deltas read intent directly instead of inferring it from
    // a timestamp coincidence.
    func enqueueCardUpsertOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        card: Card,
        statusChange: CardStatus?,
        statusOnly: Bool,
        previouslyReviewable: Bool,
        isInitialCreate: Bool,
        reviewScheduleImpact: Bool
    ) throws {
        #if !os(watchOS)
        try self.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        #endif
        try self.cancelGuestDemoCleanup(workspaceId: workspaceId, cardId: card.cardId)
        let payloadJson = try self.core.encodeJsonString(
            value: CardOutboxPayload(
                cardId: card.cardId,
                frontText: card.frontText,
                backText: card.backText,
                cardType: card.cardType,
                metadata: card.metadata,
                tags: card.tags,
                status: statusChange,
                statusOnly: statusOnly ? true : nil,
                previouslyReviewable: previouslyReviewable,
                dueAt: card.dueAt,
                createdAt: card.createdAt,
                reps: card.reps,
                lapses: card.lapses,
                fsrsCardState: card.fsrsCardState.rawValue,
                fsrsStepIndex: card.fsrsStepIndex,
                fsrsStability: card.fsrsStability,
                fsrsDifficulty: card.fsrsDifficulty,
                fsrsLastReviewedAt: card.fsrsLastReviewedAt,
                fsrsScheduledDays: card.fsrsScheduledDays,
                deletedAt: card.deletedAt
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "card",
            entityId: card.cardId,
            operationType: "upsert",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: isInitialCreate,
            reviewScheduleImpact: reviewScheduleImpact
        )
    }

    #if !os(watchOS)
    func enqueueGuestDemoCleanup(
        workspaceId: String,
        installationId: String,
        card: Card,
        clientUpdatedAt: String
    ) throws -> Bool {
        let hasPendingOperation = try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1 FROM outbox WHERE workspace_id = ? AND entity_type = 'card' AND entity_id = ?
            )
            """,
            values: [.text(workspaceId), .text(card.cardId)]
        ) == 1
        guard !hasPendingOperation else {
            return false
        }

        try self.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        let payload = GuestDemoCleanupSyncPayload(
            expectedLastOperationId: card.lastOperationId,
            expectedClientUpdatedAt: card.clientUpdatedAt
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: UUID().uuidString.lowercased(),
            entityType: SyncEntityType.card.rawValue,
            entityId: card.cardId,
            operationType: SyncAction.deleteGuestDemo.rawValue,
            payloadJson: self.core.encodeJsonString(value: payload),
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
        return true
    }
    #endif

    func enqueueDeckUpsertOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        deck: Deck
    ) throws {
        #if !os(watchOS)
        try self.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        #endif
        let payloadJson = try self.core.encodeJsonString(
            value: DeckOutboxPayload(
                deckId: deck.deckId,
                name: deck.name,
                filterDefinition: deck.filterDefinition,
                createdAt: deck.createdAt,
                deletedAt: deck.deletedAt
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "deck",
            entityId: deck.deckId,
            operationType: "upsert",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
    }

    func enqueueWorkspaceSchedulerSettingsUpsertOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        settings: WorkspaceSchedulerSettings
    ) throws {
        let payloadJson = try self.core.encodeJsonString(
            value: WorkspaceSchedulerSettingsOutboxPayload(
                algorithm: settings.algorithm,
                desiredRetention: settings.desiredRetention,
                learningStepsMinutes: settings.learningStepsMinutes,
                relearningStepsMinutes: settings.relearningStepsMinutes,
                maximumIntervalDays: settings.maximumIntervalDays,
                enableFuzz: settings.enableFuzz
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "workspace_scheduler_settings",
            entityId: workspaceId,
            operationType: "upsert",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
    }

    // review_event outbox rows are structurally non-impacting: the row records
    // only the rating/timestamp pair for the review history stream. The card
    // schedule write that follows a review is enqueued separately on the matching
    // `card` upsert with reviewScheduleImpact: true (see LocalDatabase+Review.swift).
    // Pending-card-total deltas (loadPendingReviewScheduleCardTotalDelta) and the
    // post-acknowledge counters
    // (CloudSyncResult.acknowledgedReviewScheduleImpactingOperationCount,
    // cleanedUpReviewScheduleImpactingOperationCount) must never include
    // review_event rows. The v13→v14 backfill enforces this for legacy rows; new
    // rows enforce it via the literal `false` passed below.
    func enqueueReviewEventAppendOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        clientUpdatedAt: String,
        reviewEvent: ReviewEvent
    ) throws {
        let payloadJson = try self.core.encodeJsonString(
            value: ReviewEventOutboxPayload(
                reviewEventId: reviewEvent.reviewEventId,
                cardId: reviewEvent.cardId,
                installationId: installationId,
                clientEventId: reviewEvent.clientEventId,
                rating: reviewEvent.rating.rawValue,
                reviewedAtClient: reviewEvent.reviewedAtClient,
                reviewedTimeZone: reviewEvent.reviewedTimeZone
            )
        )
        try self.enqueueOutboxOperation(
            workspaceId: workspaceId,
            installationId: installationId,
            operationId: operationId,
            entityType: "review_event",
            entityId: reviewEvent.reviewEventId,
            operationType: "append",
            payloadJson: payloadJson,
            clientUpdatedAt: clientUpdatedAt,
            isInitialCreate: false,
            reviewScheduleImpact: false
        )
    }

    func enqueueReviewDeferralUpsertOperation(scope: ReviewModeScope, deferral: LocalReviewDeferral) throws {
        try self.core.requireReviewModeTransaction()
        guard let deadline = deferral.deferredUntilMillis, deferral.deletedAtMillis == nil,
              deferral.lastModifiedByReplicaId == scope.installationId, UUID(uuidString: deferral.lastOperationId) != nil,
              try ReviewModeStore(core: self.core, scope: scope).loadReviewDeferral(cardId: deferral.cardId)?
                .lastOperationId == deferral.lastOperationId else {
            throw LocalStoreError.validation("Cannot queue an uncommitted or inactive deferral for card \(deferral.cardId)")
        }
        let payload = ReviewDeferralSyncPayload(
            cardId: deferral.cardId, deferredUntil: reviewModeTimestamp(deadline),
            fsrsLastReviewedAt: deferral.fsrsLastReviewedAtMillis.map(reviewModeTimestamp),
            maintenanceRevision: deferral.maintenanceRevision
        )
        try self.enqueueOutboxOperation(
            workspaceId: scope.workspaceId, installationId: scope.installationId,
            operationId: deferral.lastOperationId, entityType: SyncEntityType.reviewDeferral.rawValue,
            entityId: deferral.cardId, operationType: SyncAction.upsert.rawValue,
            payloadJson: self.core.encodeJsonString(value: payload),
            clientUpdatedAt: reviewModeTimestamp(deferral.clientUpdatedAtMillis),
            isInitialCreate: false, reviewScheduleImpact: false
        )
    }

    func enqueuePracticeAnswerAppendOperation(
        scope: ReviewModeScope, operationId: String, attempt: LocalPracticeAttempt
    ) throws {
        try self.core.requireReviewModeTransaction()
        guard UUID(uuidString: operationId) != nil,
              try ReviewModeStore(core: self.core, scope: scope).loadPracticeAnswer(attemptId: attempt.attemptId)?
                .attempt == attempt else {
            throw LocalStoreError.validation("Cannot queue practice answer \(attempt.attemptId) without its local attempt")
        }
        let payload = PracticeAnswerSyncPayload(
            attemptId: attempt.attemptId.uuidString.lowercased(), cardId: attempt.cardId,
            sessionId: attempt.sessionId.uuidString.lowercased(), rating: attempt.rating,
            answeredAtClient: reviewModeTimestamp(attempt.answeredAtClientMillis), timeZone: attempt.timeZone,
            delaySeconds: attempt.delaySeconds, shownEarly: attempt.shownEarly
        )
        try self.enqueueOutboxOperation(
            workspaceId: scope.workspaceId, installationId: scope.installationId,
            operationId: operationId, entityType: SyncEntityType.practiceAnswer.rawValue,
            entityId: payload.attemptId, operationType: SyncAction.append.rawValue,
            payloadJson: self.core.encodeJsonString(value: payload), clientUpdatedAt: payload.answeredAtClient,
            isInitialCreate: false, reviewScheduleImpact: false
        )
    }

    private func enqueueOutboxOperation(
        workspaceId: String,
        installationId: String,
        operationId: String,
        entityType: String,
        entityId: String,
        operationType: String,
        payloadJson: String,
        clientUpdatedAt: String,
        isInitialCreate: Bool,
        reviewScheduleImpact: Bool
    ) throws {
        try self.core.execute(
            sql: """
            INSERT INTO outbox (
                operation_id,
                workspace_id,
                installation_id,
                entity_type,
                entity_id,
                operation_type,
                payload_json,
                client_updated_at,
                created_at,
                attempt_count,
                review_schedule_impact,
                is_initial_create,
                last_error
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)
            """,
            values: [
                .text(operationId),
                .text(workspaceId),
                .text(installationId),
                .text(entityType),
                .text(entityId),
                .text(operationType),
                .text(payloadJson),
                .text(clientUpdatedAt),
                .text(nowIsoTimestamp()),
                .integer(reviewScheduleImpact ? 1 : 0),
                .integer(isInitialCreate ? 1 : 0)
            ]
        )
    }

    private func decodeOutboxOperation(
        workspaceId: String,
        operationId: String,
        entityType: SyncEntityType,
        entityId: String,
        action: SyncAction,
        clientUpdatedAt: String,
        payloadJson: String
    ) throws -> SyncOperation {
        let payloadData = Data(payloadJson.utf8)

        switch entityType {
        case .reviewDeferral:
            let payload = try self.core.decoder.decode(ReviewDeferralSyncPayload.self, from: payloadData)
            guard action == .upsert, payload.cardId == entityId else {
                throw LocalStoreError.database("Invalid review_deferral outbox operation \(operationId)")
            }
            return SyncOperation(
                operationId: operationId, entityType: entityType, entityId: entityId, action: action,
                clientUpdatedAt: clientUpdatedAt, statusOnly: false, payload: .reviewDeferral(payload)
            )
        case .practiceAnswer:
            let payload = try self.core.decoder.decode(PracticeAnswerSyncPayload.self, from: payloadData)
            guard action == .append, payload.attemptId == entityId,
                  let answeredAt = parseStrictIsoTimestampEpochMillis(value: payload.answeredAtClient),
                  parseStrictIsoTimestampEpochMillis(value: clientUpdatedAt) == answeredAt else {
                throw LocalStoreError.database("Invalid practice_answer outbox operation \(operationId)")
            }
            return SyncOperation(
                operationId: operationId, entityType: entityType, entityId: entityId, action: action,
                clientUpdatedAt: clientUpdatedAt, statusOnly: false, payload: .practiceAnswer(payload)
            )
        case .card where action == .deleteGuestDemo:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .guestDemoCleanup(try self.core.decoder.decode(GuestDemoCleanupSyncPayload.self, from: payloadData))
            )
        case .card:
            let intent = try self.core.decoder.decode(CardOutboxIntent.self, from: payloadData)
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: intent.statusOnly == true,
                payload: .card(
                    try self.decodeCardPayload(
                        workspaceId: workspaceId,
                        cardId: entityId,
                        payloadData: payloadData
                    )
                )
            )
        case .deck:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .deck(try self.core.decoder.decode(DeckSyncPayload.self, from: payloadData))
            )
        case .mediaAsset:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .mediaAsset(try self.core.decoder.decode(MediaAssetSyncPayload.self, from: payloadData))
            )
        case .workspaceSchedulerSettings:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .workspaceSchedulerSettings(
                    try self.core.decoder.decode(WorkspaceSchedulerSettingsSyncPayload.self, from: payloadData)
                )
            )
        case .reviewEvent:
            return SyncOperation(
                operationId: operationId,
                entityType: entityType,
                entityId: entityId,
                action: action,
                clientUpdatedAt: clientUpdatedAt,
                statusOnly: false,
                payload: .reviewEvent(try self.core.decoder.decode(ReviewEventSyncPayload.self, from: payloadData))
            )
        }
    }

    private func decodeCardPayload(
        workspaceId: String,
        cardId: String,
        payloadData: Data
    ) throws -> CardSyncPayload {
        do {
            return try self.core.decoder.decode(CardSyncPayload.self, from: payloadData)
        } catch DecodingError.keyNotFound(let missingKey, _) where missingKey.stringValue == "createdAt" {
            let legacyPayload = try self.core.decoder.decode(LegacyCardOutboxPayload.self, from: payloadData)
            let createdAt = try self.loadCardCreatedAt(workspaceId: workspaceId, cardId: cardId)

            return CardSyncPayload(
                cardId: cardId,
                frontText: legacyPayload.frontText,
                backText: legacyPayload.backText,
                cardType: basicCardType,
                metadata: makeDefaultCardMetadata(createdAt: createdAt),
                tags: try tagsAppendingLegacyEffortTag(
                    tags: legacyPayload.tags,
                    effortLevel: legacyPayload.effortLevel
                ),
                status: nil,
                dueAt: legacyPayload.dueAt,
                createdAt: createdAt,
                reps: legacyPayload.reps,
                lapses: legacyPayload.lapses,
                fsrsCardState: legacyPayload.fsrsCardState,
                fsrsStepIndex: legacyPayload.fsrsStepIndex,
                fsrsStability: legacyPayload.fsrsStability,
                fsrsDifficulty: legacyPayload.fsrsDifficulty,
                fsrsLastReviewedAt: legacyPayload.fsrsLastReviewedAt,
                fsrsScheduledDays: legacyPayload.fsrsScheduledDays,
                deletedAt: legacyPayload.deletedAt
            )
        }
    }

    private func parsePendingReviewScheduleCardTotalChange(
        entry: PendingReviewScheduleCardTotalDeltaEntry,
        precedingChange: PendingReviewScheduleCardTotalChange?
    ) throws -> PendingReviewScheduleCardTotalChange {
        let payload = try self.core.decoder.decode(
            PendingCardOutboxPayload.self,
            from: Data(entry.payloadJson.utf8)
        )
        guard payload.cardId == entry.entityId else {
            throw LocalStoreError.database(
                "Pending card outbox entry \(entry.operationId) entityId \(entry.entityId) does not match payload cardId \(payload.cardId)"
            )
        }

        let previouslyReviewable = precedingChange?.previouslyReviewable
            ?? payload.previouslyReviewable
            ?? (!entry.isInitialCreate && !entry.locallySuspended)
        let statusReviewability = payload.status.map { $0 == .active }
            ?? precedingChange?.finallyReviewable
            ?? (entry.isInitialCreate || previouslyReviewable)
        return PendingReviewScheduleCardTotalChange(
            previouslyReviewable: previouslyReviewable,
            finallyReviewable: payload.deletedAt == nil && statusReviewability
        )
    }

    private func loadCardCreatedAt(workspaceId: String, cardId: String) throws -> String {
        do {
            return try self.core.scalarText(
                sql: """
                SELECT created_at
                FROM cards
                WHERE workspace_id = ? AND card_id = ?
                LIMIT 1
                """,
                values: [
                    .text(workspaceId),
                    .text(cardId)
                ]
            )
        } catch {
            throw LocalStoreError.database(
                "Stored card outbox payload is missing createdAt and card \(cardId) in workspace \(workspaceId) could not be loaded"
            )
        }
    }
}
