import Foundation

struct StudyRejectionSummary: Hashable, Sendable {
    private enum Reason: CaseIterable, Hashable, Sendable {
        case clockAhead
        case undoConflict

        init?(_ error: String, rejectedOperationIds: Set<UUID>) {
            if error == "Study tap exceeds server time by more than five minutes" {
                self = .clockAhead
            } else if error.hasPrefix(undoConflictPrefix)
                || Self.isUndoOnlyError(error, rejectedOperationIds: rejectedOperationIds) {
                self = .undoConflict
            } else {
                return nil
            }
        }

        private static func isUndoOnlyError(_ error: String, rejectedOperationIds: Set<UUID>) -> Bool {
            let parts = error.split(separator: " ", maxSplits: 2)
            guard parts.count == 3, let id = UUID(uuidString: String(parts[1])) else { return false }
            switch parts[0] {
            case "Target":
                if parts[2] == "is unavailable for this user and workspace" {
                    // The server checks the Undo target before its dependency on a rejected action.
                    return !rejectedOperationIds.contains(id)
                }
                return parts[2] == "is already cancelled" || parts[2] == "is expired"
                    || parts[2] == "is not the latest eligible action"
                    || parts[2].hasPrefix("is invalidated by ")
                    || (parts[2].hasPrefix("or Undo ID ") && parts[2].hasSuffix(" is already cancelled or in use"))
            case "Card":
                return parts[2] == "has a different Review hold" || parts[2] == "is missing the Review hold"
                    || parts[2] == "is missing the previous Review hold"
            default:
                return false
            }
        }

        var message: String {
            switch self {
            case .clockAhead:
                String(
                    localized: "review.sync.clock_ahead",
                    defaultValue: "Your device was more than five minutes ahead. Check its date and time settings.",
                    table: "ReviewCards"
                )
            case .undoConflict:
                StudyConflict.undo.message
            }
        }
    }

    private let reasons: [String: Reason]

    init(diagnostics: [String]) {
        var errors = [String: String]()
        for diagnostic in diagnostics {
            for receipt in diagnostic.components(separatedBy: "; ") {
                guard let separator = receipt.range(of: ": ") else { continue }
                errors[receipt[..<separator.lowerBound].lowercased()] = String(receipt[separator.upperBound...])
            }
        }
        let rejectedOperationIds = Set(errors.keys.compactMap(UUID.init(uuidString:)))
        reasons = errors.compactMapValues { Reason($0, rejectedOperationIds: rejectedOperationIds) }
    }

    static var title: String {
        String(
            localized: "review.sync.rejected", defaultValue: "Some study changes were rejected during sync.",
            table: "ReviewCards"
        )
    }

    var details: String {
        Reason.allCases.filter { reasons.values.contains($0) }.map(\.message).joined(separator: "\n")
    }

    var message: String {
        [Self.title, details].filter { !$0.isEmpty }.joined(separator: "\n")
    }

    func message(for operationId: UUID) -> String {
        reasons[operationId.uuidString.lowercased()]?.message ?? Self.title
    }
}

// Target and hold failures identify Undo even in older receipts. Schedule and card
// failures also occur on ratings, so mark those before the outbox loses the type.
private let undoConflictPrefix = "Undo conflict: "

extension SyncOperationResult {
    var rejectionDiagnostic: String {
        let reason = error ?? "Unknown rejection"
        let needsUndoMarker = entityType == .studyUndo && (
            reason.hasSuffix(" is missing, suspended or deleted") || reason.contains(" afterSchedule mismatch:")
        )
        return "\(operationId): " + (needsUndoMarker ? undoConflictPrefix : "") + reason
    }
}

extension LocalDatabase {
    func finishStudyHistoryRefresh(_ refresh: StudyHistoryRefresh) throws {
        try withReviewModeTransaction(scope: refresh.scope) { store in
            guard try store.pendingStudyHistoryRefresh() == refresh else { return }
            // UserDefaults writes are asynchronous. Fence every older report in the same commit as the ACK.
            try store.core.execute(
                sql: """
                INSERT INTO study_progress_revisions(workspace_id, owner_id, revision) VALUES (?, ?, ?)
                ON CONFLICT(workspace_id, owner_id) DO UPDATE SET revision = excluded.revision
                """, values: refresh.scope.bindings + [.text(refresh.token)]
            )
            try store.core.execute(
                sql: "UPDATE study_state SET refresh_token = NULL WHERE workspace_id = ? AND owner_id = ? AND refresh_token = ?",
                values: refresh.scope.bindings + [.text(refresh.token)]
            )
        }
    }
}

extension ReviewModeStore {
    func studyRequest() throws -> StudyPullRequest {
        // The first pull has no study_state generation to invalidate on owner rebind.
        let ownerId = try WorkspaceSyncStateStore(core: core).loadReviewModeSyncState(scope: scope).practiceOwnerId
        return try core.query(
            sql: "SELECT stack_generation, cursor FROM study_state WHERE workspace_id = ? AND owner_id = ?",
            values: scope.bindings
        ) { statement in
            StudyPullRequest(
                practiceOwnerId: ownerId,
                stackGeneration: DatabaseCore.columnInt64(statement: statement, index: 0),
                afterCancellationSequenceId: DatabaseCore.columnInt64(statement: statement, index: 1)
            )
        }.first ?? StudyPullRequest(practiceOwnerId: ownerId, stackGeneration: 0, afterCancellationSequenceId: 0)
    }

    private func saveStack(_ stack: [StudyStackEntry], cursor: Int64) throws {
        try core.execute(
            sql: """
            INSERT INTO study_state(workspace_id, owner_id, cursor, stack_json, stack_generation) VALUES (?, ?, ?, ?, 1)
            ON CONFLICT(workspace_id, owner_id) DO UPDATE SET
                cursor = excluded.cursor, stack_json = excluded.stack_json, stack_generation = stack_generation + 1
            """, values: scope.bindings + [.integer(cursor), .text(try core.encodeJsonString(value: stack))]
        )
        // Ownership survives stack eviction. Shared Review history itself carries no reviewer.
        try core.execute(
            sql: """
            INSERT OR IGNORE INTO study_progress_reviews(workspace_id, owner_id, action_id)
            SELECT s.workspace_id, s.owner_id, json_extract(e.value, '$.actionId')
            FROM study_state s, json_each(s.stack_json) e
            WHERE s.workspace_id = ? AND s.owner_id = ? AND json_extract(e.value, '$.payload.kind') = 'review_rating'
            """, values: scope.bindings
        )
    }

    private func markStudyHistoryRefresh() throws {
        try core.execute(
            sql: """
            INSERT INTO study_state(workspace_id, owner_id, refresh_token) VALUES (?, ?, ?)
            ON CONFLICT(workspace_id, owner_id) DO UPDATE SET refresh_token = excluded.refresh_token
            """, values: scope.bindings + [.text(UUID().uuidString)]
        )
    }

    func pendingStudyHistoryRefresh() throws -> StudyHistoryRefresh? {
        let token = try core.scalarOptionalText(
            sql: "SELECT (SELECT refresh_token FROM study_state WHERE workspace_id = ? AND owner_id = ?)",
            values: scope.bindings
        )
        return token.map { StudyHistoryRefresh(scope: scope, token: $0) }
    }

    private func cancel(actionId: String, kind: StudyKind, sequence: Int64?) throws {
        try core.execute(
            sql: """
            INSERT INTO study_cancellations(workspace_id, owner_id, action_id, kind, cancellation_sequence)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(workspace_id, owner_id, action_id) DO UPDATE SET cancellation_sequence = excluded.cancellation_sequence
            WHERE excluded.cancellation_sequence IS NOT NULL
            """, values: scope.bindings + [.text(actionId), .text(kind.rawValue), sequence.map(SQLiteValue.integer) ?? .null]
        )
    }

    func applyStudyPage(_ page: StudyPullPage, request: StudyPullRequest, limit: Int) throws -> Bool {
        try core.requireReviewModeTransaction()
        try page.validate(request: request, limit: limit)
        guard try studyRequest() == request else {
            throw CancellationError()
        }
        let changed = try confirmedStack() != page.stack
        try saveStack(page.stack, cursor: page.nextCancellationSequenceId)
        for cancellation in page.cancellations {
            try cancel(actionId: cancellation.actionId, kind: cancellation.kind, sequence: cancellation.sequenceId)
        }
        // A final empty page also invalidates a projection made during an interrupted pull.
        let pagingChanged = try core.execute(
            sql: """
            UPDATE study_state SET cancellations_have_more = :more
            WHERE workspace_id = :workspace AND owner_id = :owner AND cancellations_have_more != :more
            """, values: [.integer(page.cancellationsHaveMore ? 1 : 0)] + scope.bindings
        )
        if !page.cancellations.isEmpty || pagingChanged > 0 { try markStudyHistoryRefresh() }
        // Another device's action can first appear after we queued a suspension,
        // even when a later local reactivation already makes the card reviewable.
        let invalidated = try core.execute(
            sql: """
            INSERT OR IGNORE INTO study_invalidations(workspace_id, owner_id, action_id, operation_id)
            SELECT s.workspace_id, s.owner_id, json_extract(e.value, '$.actionId'), o.operation_id
            FROM study_state s, json_each(s.stack_json) e
            JOIN outbox o ON o.workspace_id = s.workspace_id AND o.entity_type = 'card'
              AND o.entity_id = json_extract(e.value, '$.payload.cardId') AND o.operation_type = 'upsert'
            WHERE s.workspace_id = ? AND s.owner_id = ?
              AND (json_extract(o.payload_json, '$.status') = 'suspended'
                   OR json_extract(o.payload_json, '$.deletedAt') IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM outbox a
                WHERE a.operation_id = json_extract(e.value, '$.actionId') AND a.rowid > o.rowid)
            """, values: scope.bindings
        )
        // The server leaves gaps for winning invalidations. Only its new stack
        // can restore an action after a losing mutation, never a local reactivation.
        let reconciled = try core.execute(
            sql: """
            DELETE FROM study_invalidations
            WHERE workspace_id = :workspace AND owner_id = :owner
              AND NOT EXISTS (SELECT 1 FROM outbox WHERE operation_id = study_invalidations.operation_id)
              AND NOT EXISTS (
                SELECT 1 FROM study_state s, json_each(s.stack_json) e
                JOIN outbox o ON o.workspace_id = :workspace AND o.entity_type = 'card'
                  AND o.entity_id = json_extract(e.value, '$.payload.cardId')
                  AND json_extract(o.payload_json, '$.status') = 'active'
                WHERE s.workspace_id = :workspace AND s.owner_id = :owner
                  AND json_extract(e.value, '$.actionId') = study_invalidations.action_id
              )
            """, values: scope.bindings
        )
        return changed || invalidated > 0 || reconciled > 0
    }

    func hasPendingStudyGrade(cardId: String) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM outbox WHERE \(Self.pendingStudySQL)
              AND json_extract(payload_json, '$.entry.payload.cardId') = ? AND review_schedule_impact = 1)
            """, values: scope.bindings + [.text(cardId)]
        ) == 1
    }

    func hasPendingStudyReview(cardId: String) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM outbox WHERE \(Self.pendingStudySQL)
              AND json_extract(payload_json, '$.entry.payload.cardId') = ?
              AND json_extract(payload_json, '$.entry.payload.kind') IN ('review_rating', 'review_later'))
            """, values: scope.bindings + [.text(cardId)]
        ) == 1
    }

    func completeStudyRepairs(_ repairs: [(id: String, reason: String?, predecessor: String?)]) throws {
        try core.requireReviewModeTransaction()
        for repair in repairs {
            // A receipt during the snapshot must not be retired by the older repair.
            guard try core.execute(
                sql: """
                DELETE FROM study_repairs WHERE workspace_id = ? AND owner_id = ? AND card_id = ?
                  AND hot_id IS NULL AND reason IS ? AND predecessor IS ?
                """, values: scope.bindings + [
                    .text(repair.id), repair.reason.map(SQLiteValue.text) ?? .null,
                    repair.predecessor.map(SQLiteValue.text) ?? .null
                ]
            ) == 1 else { throw CancellationError() }
        }
        let messages = repairs.compactMap(\.reason)
        guard !messages.isEmpty else { return }
        try core.execute(
            sql: "INSERT INTO study_rejections(workspace_id, owner_id, issue_id, message) VALUES (?, ?, ?, ?)",
            values: scope.bindings + [.text(UUID().uuidString), .text(messages.joined(separator: "; "))]
        )
    }

    func pendingStudyRejections() throws -> StudyRejections? {
        let issues = try core.query(
            sql: "SELECT issue_id, message FROM study_rejections WHERE workspace_id = ? AND owner_id = ? ORDER BY rowid",
            values: scope.bindings
        ) { statement in
            (id: DatabaseCore.columnText(statement: statement, index: 0),
             message: DatabaseCore.columnText(statement: statement, index: 1))
        }
        guard !issues.isEmpty else { return nil }
        return StudyRejections(
            scope: scope, issueIds: issues.map(\.id),
            summary: StudyRejectionSummary(diagnostics: issues.map(\.message))
        )
    }

    func acknowledgeStudyRejections(_ delivered: StudyRejections) throws {
        try core.requireReviewModeTransaction()
        guard delivered.scope == scope else { throw CancellationError() }
        try core.execute(
            sql: """
            DELETE FROM study_rejections WHERE workspace_id = ? AND owner_id = ?
              AND issue_id IN (SELECT value FROM json_each(?))
            """, values: scope.bindings + [.text(try core.encodeJsonString(value: delivered.issueIds))]
        )
    }

    func needsCanonicalCard(_ cardId: String) throws -> Bool {
        try core.scalarInt(
            sql: "SELECT COUNT(*) FROM study_repairs WHERE workspace_id = ? AND owner_id = ? AND card_id = ?",
            values: scope.bindings + [.text(cardId)]
        ) != 0
    }

    // An ACK can precede its canonical hot row by a restart. Keep its dependency
    // and force canonical reconciliation even if an optimistic edit sorts later.
    private func awaitCanonical(
        cardId: String, reason: String?, hotId: Int64?, predecessor: String?
    ) throws {
        try core.execute(
            sql: """
            INSERT INTO study_repairs(workspace_id, owner_id, card_id, reason, hot_id, predecessor)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(workspace_id, owner_id, card_id) DO UPDATE SET
                reason = CASE WHEN reason IS NULL THEN excluded.reason WHEN excluded.reason IS NULL THEN reason
                              ELSE reason || '; ' || excluded.reason END,
                -- A behind-cursor receipt (NULL) still needs a snapshot even if a later edit has a hot row.
                hot_id = MAX(hot_id, excluded.hot_id),
                predecessor = COALESCE(excluded.predecessor, predecessor)
            """, values: scope.bindings + [
                .text(cardId), reason.map(SQLiteValue.text) ?? .null, hotId.map(SQLiteValue.integer) ?? .null,
                predecessor.map(SQLiteValue.text) ?? .null
            ]
        )
    }

    func reconcileStudyReceipts(
        entries: [PersistedOutboxEntry], results: [SyncOperationResult], cursor: Int64
    ) throws {
        try core.requireReviewModeTransaction()
        let receipts = Dictionary(uniqueKeysWithValues: results.map { ($0.operationId, $0) })
        var rejected = [String: String]()
        var stack = try confirmedStack()
        var changed = false
        for entry in entries {
            let op = entry.operation
            guard let receipt = receipts[op.operationId] else { throw CancellationError() }
            let hot = receipt.resultingHotChangeId.flatMap { $0 > cursor ? $0 : nil }
            // Older hosts can omit the hot ID for ordinary applied card edits.
            if op.contentOnly, receipt.status != "rejected",
               receipt.resultingHotChangeId != nil || receipt.status != "applied" {
                try awaitCanonical(cardId: op.entityId, reason: nil, hotId: hot, predecessor: nil)
            }
            guard case .study(let write) = op.payload else { continue }
            guard write.ownerId == scope.ownerId else { throw CancellationError() }
            if receipt.status == "rejected" {
                rejected[op.operationId] = receipt.rejectionDiagnostic
                continue
            }
            let action = write.entry
            if op.entityType == .studyUndo {
                try cancel(actionId: action.actionId, kind: action.payload.kind, sequence: nil)
                try markStudyHistoryRefresh()
                stack.removeAll { $0.actionId == action.actionId }
            } else if !stack.contains(where: { $0.actionId == action.actionId }) {
                for index in stack.indices { stack[index].position += 1 }
                stack.removeAll { $0.position > 20 }
                stack.insert(action, at: 0)
            }
            changed = true
            if action.payload.kind.isReview {
                try awaitCanonical(cardId: action.payload.cardId, reason: nil, hotId: hot, predecessor: op.operationId)
            }
        }
        if changed {
            try saveStack(stack, cursor: studyRequest().afterCancellationSequenceId)
            // A single batch can exceed the stack or contain both the grade and its Undo.
            let owned = entries.compactMap { entry -> String? in
                guard case .study(let write) = entry.operation.payload, write.entry.payload.kind == .reviewRating,
                      rejected[entry.operationId] == nil else { return nil }
                return write.entry.actionId
            }
            try core.execute(
                sql: """
                INSERT OR IGNORE INTO study_progress_reviews(workspace_id, owner_id, action_id)
                SELECT ?, ?, value FROM json_each(?)
                """, values: scope.bindings + [.text(try core.encodeJsonString(value: owned))]
            )
        }
        guard !rejected.isEmpty else { return }
        try markStudyHistoryRefresh()
        // Include descendants queued during the request or beyond this batch.
        let pending = try core.query(
            sql: "SELECT operation_id, payload_json FROM outbox WHERE \(Self.pendingStudySQL) ORDER BY rowid",
            values: scope.bindings
        ) { statement in
            let json = DatabaseCore.columnText(statement: statement, index: 1)
            return (DatabaseCore.columnText(statement: statement, index: 0),
                    try core.decoder.decode(PendingStudyWrite.self, from: Data(json.utf8)))
        }
        for (id, write) in pending {
            if let parent = write.dependsOnOperationId, rejected[parent] != nil {
                guard receipts[id] == nil || receipts[id]?.status == "rejected" else {
                    throw LocalStoreError.validation("Accepted \(id) depends on rejected study operation \(parent)")
                }
                if rejected[id] == nil { rejected[id] = "\(id): Depends on rejected operation \(parent)" }
            }
            guard let message = rejected[id] else { continue }
            try awaitCanonical(cardId: write.entry.payload.cardId, reason: message, hotId: nil, predecessor: nil)
            // Later and Undo have no local answer row. Record the refused operation, never its target.
            guard try core.execute(
                sql: """
                INSERT INTO study_local_actions(workspace_id, owner_id, action_id, rejected) VALUES (?, ?, ?, 1)
                ON CONFLICT(workspace_id, action_id) DO UPDATE SET rejected = 1
                WHERE owner_id = excluded.owner_id
                """, values: scope.bindings + [.text(id)]
            ) == 1 else {
                throw LocalStoreError.validation("Study rejection \(id) belongs to a different owner")
            }
        }
        for (id, write) in pending.reversed() where rejected[id] != nil {
            let p = write.entry.payload
            let basis = id == write.entry.actionId ? p.beforeSchedule : p.afterSchedule
            try basis?.persist(core: core, workspaceId: scope.workspaceId, cardId: p.cardId)
            try removeProvisionalDeferral(cardId: p.cardId, matchingOperationId: id)
        }
        try OutboxStore(core: core).deleteOutboxEntries(operationIds: Array(rejected.keys))
    }
}
