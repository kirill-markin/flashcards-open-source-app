import Foundation
import OSLog

private let studyConflictLogger = Logger(subsystem: appBundleIdentifier(), category: "study_conflict")
private let reviewCardsStringsTableName = "ReviewCards"

enum StudyConflict {
    case undo
    case selection
    case unavailable
    case cardChanged
    case syncRequired

    var message: String {
        switch self {
        case .undo:
            String(
                localized: "review.undo.conflict",
                defaultValue: "Study progress changed. This action can no longer be undone.",
                table: reviewCardsStringsTableName
            )
        case .selection:
            String(
                localized: "review.study.selection_unavailable",
                defaultValue: "The study mode or filter changed or is no longer available.",
                table: reviewCardsStringsTableName
            )
        case .unavailable:
            aiSettingsLocalized(
                "settings.workspace.cardMaintenance.targetMissing",
                "This item is no longer available in the workspace."
            )
        case .cardChanged:
            String(localized: "cards.card_changed", table: reviewCardsStringsTableName)
        case .syncRequired:
            aiSettingsLocalized(
                "settings.workspace.cardMaintenance.refreshRequired",
                "Sync this workspace before editing or studying."
            )
        }
    }

    func validationError(_ detail: String) -> LocalStoreError {
        studyValidationError(message: message, detail: detail)
    }
}

func studyValidationError(message: String, detail: String) -> LocalStoreError {
    studyConflictLogger.info("Study conflict: \(detail, privacy: .public)")
    return .validation(message)
}

extension CardMetadata {
    func withMaintenanceRevision(_ revision: Int64?) -> CardMetadata {
        CardMetadata(
            source: source, onboardingDemo: onboardingDemo, maintenanceRevision: revision, creationKind: creationKind
        )
    }
}

extension StudySchedule {
    init(card: Card) throws {
        func normalized(_ stamp: String?) throws -> String? {
            try stamp.map {
                guard let date = parseIsoTimestamp(value: $0) else {
                    throw LocalStoreError.validation("Invalid schedule timestamp \($0) for card \(card.cardId)")
                }
                return formatIsoTimestamp(date: date)
            }
        }
        try self.init(
            dueAt: normalized(card.dueAt), reps: card.reps, lapses: card.lapses,
            fsrsCardState: card.fsrsCardState, fsrsStepIndex: card.fsrsStepIndex,
            fsrsStability: card.fsrsStability, fsrsDifficulty: card.fsrsDifficulty,
            fsrsLastReviewedAt: normalized(card.fsrsLastReviewedAt), fsrsScheduledDays: card.fsrsScheduledDays
        )
    }

    init(schedule: ReviewSchedule) {
        self.init(
            dueAt: formatIsoTimestamp(date: schedule.dueAt), reps: schedule.reps, lapses: schedule.lapses,
            fsrsCardState: schedule.fsrsCardState, fsrsStepIndex: schedule.fsrsStepIndex,
            fsrsStability: schedule.fsrsStability, fsrsDifficulty: schedule.fsrsDifficulty,
            fsrsLastReviewedAt: formatIsoTimestamp(date: schedule.fsrsLastReviewedAt),
            fsrsScheduledDays: schedule.fsrsScheduledDays
        )
    }

    func matches(_ actual: StudySchedule) -> Bool {
        func rounded(_ number: Double?) -> Double? { number.map { ($0 * 100_000_000).rounded() } }
        return dueAt == actual.dueAt && reps == actual.reps && lapses == actual.lapses
            && fsrsCardState == actual.fsrsCardState && fsrsStepIndex == actual.fsrsStepIndex
            && rounded(fsrsStability) == rounded(actual.fsrsStability)
            && rounded(fsrsDifficulty) == rounded(actual.fsrsDifficulty)
            && fsrsLastReviewedAt == actual.fsrsLastReviewedAt && fsrsScheduledDays == actual.fsrsScheduledDays
    }

    func requireMatch(card: Card, conflict: StudyConflict) throws {
        let actual = try StudySchedule(card: card)
        guard matches(actual) else {
            throw conflict.validationError("Schedule changed for card \(card.cardId): expected \(self), found \(actual)")
        }
    }

    func applying(to card: Card, maintenanceRevision: Int64?) -> Card {
        Card(
            cardId: card.cardId, workspaceId: card.workspaceId, frontText: card.frontText, backText: card.backText,
            cardType: card.cardType, metadata: card.metadata.withMaintenanceRevision(maintenanceRevision),
            tags: card.tags, status: card.status,
            dueAt: dueAt, createdAt: card.createdAt, reps: reps, lapses: lapses, fsrsCardState: fsrsCardState,
            fsrsStepIndex: fsrsStepIndex, fsrsStability: fsrsStability, fsrsDifficulty: fsrsDifficulty,
            fsrsLastReviewedAt: fsrsLastReviewedAt, fsrsScheduledDays: fsrsScheduledDays,
            clientUpdatedAt: card.clientUpdatedAt,
            lastModifiedByReplicaId: card.lastModifiedByReplicaId,
            lastOperationId: card.lastOperationId,
            updatedAt: card.updatedAt, deletedAt: card.deletedAt
        )
    }

    // Study writes do not participate in the ordinary card snapshot's content LWW clock.
    func persist(core: DatabaseCore, workspaceId: String, cardId: String) throws {
        try core.requireReviewModeTransaction()
        try validate(cardId: cardId)
        guard try core.execute(
            sql: """
            UPDATE cards SET due_at = ?, due_at_millis = ?, reps = ?, lapses = ?, fsrs_card_state = ?,
                fsrs_step_index = ?, fsrs_stability = ?, fsrs_difficulty = ?, fsrs_last_reviewed_at = ?,
                fsrs_last_reviewed_at_millis = ?, fsrs_scheduled_days = ?
            WHERE workspace_id = ? AND card_id = ?
            """,
            values: [
                dueAt.map(SQLiteValue.text) ?? .null, try dueAt.map { .integer(try studyTimestamp($0)) } ?? .null,
                .integer(Int64(reps)), .integer(Int64(lapses)), .text(fsrsCardState.rawValue),
                fsrsStepIndex.map { .integer(Int64($0)) } ?? .null, fsrsStability.map(SQLiteValue.real) ?? .null,
                fsrsDifficulty.map(SQLiteValue.real) ?? .null, fsrsLastReviewedAt.map(SQLiteValue.text) ?? .null,
                try fsrsLastReviewedAt.map { .integer(try studyTimestamp($0)) } ?? .null,
                fsrsScheduledDays.map { .integer(Int64($0)) } ?? .null, .text(workspaceId), .text(cardId)
            ]
        ) == 1 else { throw LocalStoreError.notFound("Missing study card \(cardId) in \(workspaceId)") }
    }
}

extension ReviewModeStore {
    static let pendingStudySQL = """
        workspace_id = ? AND json_extract(payload_json, '$.ownerId') = ?
        AND entity_type IN ('study_action', 'study_undo')
        """

    func confirmedStack() throws -> [StudyStackEntry] {
        let json = try core.scalarOptionalText(
            sql: "SELECT (SELECT stack_json FROM study_state WHERE workspace_id = ? AND owner_id = ?)", values: scope.bindings
        )
        guard let json else { return [] }
        return try core.decoder.decode([StudyStackEntry].self, from: Data(json.utf8))
    }

    func topStudyAction(now: Date) throws -> StudyStackEntry? {
        var stack = try core.query(
            sql: """
            SELECT payload_json FROM outbox WHERE \(Self.pendingStudySQL) AND entity_type = 'study_action'
              AND NOT EXISTS (SELECT 1 FROM study_cancellations c WHERE c.workspace_id = outbox.workspace_id
                AND c.owner_id = json_extract(outbox.payload_json, '$.ownerId') AND c.action_id = outbox.entity_id)
            ORDER BY rowid DESC LIMIT 20
            """, values: scope.bindings
        ) { statement in
            let json = DatabaseCore.columnText(statement: statement, index: 0)
            return try core.decoder.decode(PendingStudyWrite.self, from: Data(json.utf8)).entry
        }
        // A pull can already include an operation whose receipt was lost.
        let confirmed = try confirmedStack()
        let confirmedIds = Set(confirmed.map(\.actionId))
        stack.removeAll { confirmedIds.contains($0.actionId) }
        let count = stack.count
        for index in stack.indices { stack[index].position = index + 1 }
        for var entry in confirmed {
            entry.position += count
            if entry.position <= 20 { stack.append(entry) }
        }
        for entry in stack {
            guard try studyTimestamp(entry.occurredAt) + 86_400_000 > epochMillis(date: now) else { continue }
            // The stack may arrive before the imported card. Keep its target until Undo can check membership.
            let keepMissingCard: Int64 = if case .catalogImport = entry.payload.filter { 1 } else { 0 }
            let available = try core.scalarInt(
                sql: """
                SELECT NOT EXISTS (SELECT 1 FROM study_exclusions
                    WHERE workspace_id = :workspace AND owner_id = :owner AND action_id = :action)
                AND NOT EXISTS (SELECT 1 FROM study_invalidations
                    WHERE workspace_id = :workspace AND owner_id = :owner AND action_id = :action)
                AND COALESCE((SELECT deleted_at IS NULL AND status = 'active' FROM cards
                    WHERE workspace_id = :workspace AND card_id = ?), ?)
                """, values: scope.bindings + [.text(entry.actionId), .text(entry.payload.cardId), .integer(keepMissingCard)]
            )
            if available == 1 { return entry }
        }
        return nil
    }

    func enqueueStudy(
        entry: StudyStackEntry, operationId: String, timestamp: String, card: Card,
        schedulerSettings: WorkspaceSchedulerSettings?, restoredByOperationId: UUID?
    ) throws {
        try core.requireReviewModeTransaction()
        try entry.validate()
        let cardId = entry.payload.cardId
        // A pinned front can outlive reconciliation of its Undo. Only the server
        // can prove that operation's revision, even if a reset left the same schedule.
        let predecessor = try core.scalarOptionalText(
            sql: """
            SELECT COALESCE((SELECT operation_id FROM outbox WHERE \(Self.pendingStudySQL)
              AND json_extract(payload_json, '$.entry.payload.cardId') = ? ORDER BY rowid DESC LIMIT 1),
              (SELECT predecessor FROM study_repairs WHERE workspace_id = ? AND owner_id = ? AND card_id = ?))
            """, values: scope.bindings + [.text(cardId)] + scope.bindings + [.text(cardId)]
        ) ?? restoredByOperationId?.uuidString.lowercased()
        let write = PendingStudyWrite(
            cardVersion: StudyCardVersion(
                clientUpdatedAt: card.clientUpdatedAt, lastOperationId: card.lastOperationId, updatedAt: card.updatedAt
            ),
            schedulerSettings: schedulerSettings, ownerId: scope.ownerId, dependsOnOperationId: predecessor, entry: entry
        )
        let action = operationId == entry.actionId
        if action && entry.payload.rating != nil {
            try core.execute(
                sql: "INSERT INTO study_local_actions(workspace_id, owner_id, action_id) VALUES (?, ?, ?)",
                values: scope.bindings + [.text(entry.actionId)]
            )
        }
        let outbox = OutboxStore(core: core)
        try outbox.cancelGuestDemoCleanup(workspaceId: scope.workspaceId, cardId: cardId)
        try outbox.enqueueOutboxOperation(
            workspaceId: scope.workspaceId, installationId: scope.installationId, operationId: operationId,
            entityType: action ? "study_action" : "study_undo", entityId: entry.actionId, operationType: "append",
            payloadJson: try core.encodeJsonString(value: write), clientUpdatedAt: timestamp,
            isInitialCreate: false, reviewScheduleImpact: entry.payload.kind == .reviewRating
        )
    }

    func setStudyHold(card: Card, deadline: String?, operationId: String, timestamp: String) throws {
        let previous = try loadReviewDeferral(cardId: card.cardId)
        if let previous {
            guard try core.scalarInt(
                sql: "SELECT COUNT(*) FROM outbox WHERE operation_id = ? AND entity_type = 'review_deferral'",
                values: [.text(previous.lastOperationId)]
            ) == 0 else {
                throw StudyConflict.syncRequired.validationError(
                    "Sync earlier Review Later operation \(previous.lastOperationId) for \(card.cardId) first"
                )
            }
            try removeProvisionalDeferral(cardId: card.cardId, matchingOperationId: previous.lastOperationId)
        }
        // The outbox masks remote holds while a clear is pending. A local
        // tombstone could outlive the receipt and outrank a slower device.
        guard let deadline else { return }
        let hold = LocalReviewDeferral(
            cardId: card.cardId, deferralId: previous?.deferralId, deferredUntilMillis: try studyTimestamp(deadline),
            clientUpdatedAtMillis: try studyTimestamp(timestamp), lastModifiedByReplicaId: scope.installationId, lastOperationId: operationId,
            fsrsLastReviewedAtMillis: try StudySchedule(card: card).fsrsLastReviewedAt.map(studyTimestamp),
            maintenanceRevision: card.metadata.maintenanceRevision ?? 0, deletedAtMillis: nil
        )
        guard try upsertReviewDeferral(hold) else {
            throw LocalStoreError.database("Failed to save Review hold for \(card.cardId), operation \(operationId)")
        }
    }
}
