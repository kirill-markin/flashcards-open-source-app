import Foundation

enum StudyTap: Sendable {
    case reviewRating(ReviewRating, timeZone: String)
    case reviewLater(delaySeconds: Int)
    case practiceRating(LocalPracticeAttempt)
    case practiceLater(sessionId: UUID, delaySeconds: Int)
}

struct StudyChange: Sendable {
    let entry: StudyStackEntry
    let restoredByOperationId: UUID?
    let previousCard: Card
    let card: Card
    var restoredQuery: ResolvedReviewQuery?
}

struct LocalStudyUndo: Sendable {
    static let notificationName = Notification.Name("localStudyUndo")
    let owner: ReviewActionOwner
    let databaseURL: URL
}

extension ReviewFilter {
    var studyTagQuery: ResolvedReviewQuery? {
        guard case .tags(let tags) = self else { return nil }
        return ResolvedReviewQuery(reviewFilter: self, queryDefinition: .studyTags(tags))
    }
}

extension LocalDatabase {
    func loadStudyTop(scope: ReviewModeScope, now: Date) throws -> StudyStackEntry? {
        try core.inReadTransaction {
            guard try reviewModeScope(workspaceId: scope.workspaceId) == scope else { throw CancellationError() }
            return try ReviewModeStore(core: core, scope: scope).topStudyAction(now: now)
        }
    }

    private func studyCard(owner: ReviewActionOwner, cardId: String) throws -> Card {
        let config = try loadCloudServiceConfiguration()
        let workspaceId = owner.scope.workspaceId
        guard config.mode == owner.configurationMode,
              equivalentStoredCloudApiBaseUrls(configuration: config).contains(owner.apiBaseUrl),
              try workspaceSettingsStore.loadWorkspace().workspaceId == workspaceId else {
            throw StudyConflict.unavailable.validationError("Study account or workspace changed before saving card \(cardId)")
        }
        try cardMaintenanceRefreshStore.assertCardMaintenanceAllowsSnapshotWrites(workspaceId: workspaceId)
        guard let card = try cardStore.loadOptionalCardIncludingDeleted(workspaceId: workspaceId, cardId: cardId),
              card.isReviewable else {
            throw StudyConflict.unavailable.validationError("Study card \(cardId) is unavailable")
        }
        if let reason = try core.scalarOptionalText(
            sql: "SELECT (SELECT reason FROM study_repairs WHERE workspace_id = ? AND owner_id = ? AND card_id = ?)",
            values: owner.scope.bindings + [.text(cardId)]
        ) {
            let summary = StudyRejectionSummary(diagnostics: [reason])
            throw studyValidationError(
                message: summary.message + "\n" + StudyConflict.syncRequired.message,
                detail: "Sync required for card \(cardId): \(reason)"
            )
        }
        return card
    }

    func loadStudyQuery(workspaceId: String, filter: StudyFilter) throws -> ResolvedReviewQuery {
        let selection = filter.reviewFilter()
        if let query = selection.studyTagQuery { return query }
        let query = try loadResolvedReviewQuery(workspaceId: workspaceId, reviewFilter: selection)
        guard query.reviewFilter == selection else {
            throw StudyConflict.selection.validationError("Study filter \(selection.id) is unavailable in workspace \(workspaceId)")
        }
        return query
    }

    private func validateStudySelection(_ filter: StudyFilter, card: Card, restoredByOperationId: UUID?) throws {
        let selection = filter.reviewFilter()
        var decks: [Deck] = []
        if case .deck(let id) = selection {
            guard let deck = try loadOptionalDeck(workspaceId: card.workspaceId, deckId: id) else {
                throw StudyConflict.selection.validationError("Study deck \(id) is unavailable in workspace \(card.workspaceId)")
            }
            decks = [deck]
        }
        let matches = restoredByOperationId == nil
            ? cardMatchesResolvedReviewFilter(reviewFilter: selection, decks: decks, card: card)
            : selection.allowsRestoredCard(card)
        guard matches else {
            throw StudyConflict.selection.validationError("Card \(card.cardId) left study filter \(selection.id)")
        }
    }

    func isRejectedStudyOperation(scope: ReviewModeScope, operationId: UUID) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM study_local_actions
                WHERE workspace_id = ? AND owner_id = ? AND action_id = ? AND rejected = 1)
            """, values: scope.bindings + [.text(operationId.uuidString.lowercased())]
        ) == 1
    }

    // Only the hold reinstated by this very Undo belongs to the restored presentation.
    private func reviewAvailable(
        card: Card, store: ReviewModeStore, now: Date, restoredByOperationId: UUID?
    ) throws -> Bool {
        if try loadEligibleReviewCards(
            workspaceId: card.workspaceId, cardIds: [card.cardId], reviewQueryDefinition: .allCards, now: now
        )[card.cardId] != nil { return true }
        guard let restoredByOperationId, card.isReviewable,
              isActiveReviewOrderBucket(bucket: makeReviewOrderRank(card: card, now: now).bucket),
              let hold = try store.loadReviewDeferral(cardId: card.cardId) else { return false }
        return hold.lastOperationId == restoredByOperationId.uuidString.lowercased()
    }

    func loadRestoredReviewCard(
        workspaceId: String, cardId: String, filter: ReviewFilter, operationId: UUID, now: Date
    ) throws -> Card? {
        let scope = try reviewModeScope(workspaceId: workspaceId)
        guard try !isRejectedStudyOperation(scope: scope, operationId: operationId),
              let card = try cardStore.loadOptionalCardIncludingDeleted(workspaceId: workspaceId, cardId: cardId),
              filter.allowsRestoredCard(card),
              try reviewAvailable(
                  card: card, store: ReviewModeStore(core: core, scope: scope), now: now, restoredByOperationId: operationId
              ) else { return nil }
        return card
    }

    func recordStudyAction(
        owner: ReviewActionOwner, actionId: UUID, cardSnapshot: Card, filter: StudyFilter,
        occurredAt: Date, tap: StudyTap, restoredByOperationId: UUID?
    ) throws -> StudyChange {
        let scope = owner.scope
        return try withReviewModeTransaction(scope: scope) { store in
            let card = try studyCard(owner: owner, cardId: cardSnapshot.cardId)
            if let restoredByOperationId, try isRejectedStudyOperation(scope: scope, operationId: restoredByOperationId) {
                let issues = try store.pendingStudyRejections()
                throw studyValidationError(
                    message: issues?.summary.message(for: restoredByOperationId) ?? StudyRejectionSummary.title,
                    detail: "Undo \(restoredByOperationId) was rejected for card \(card.cardId)"
                )
            }
            try validateStudySelection(filter, card: card, restoredByOperationId: restoredByOperationId)
            guard cardSnapshot.workspaceId == scope.workspaceId else { throw CancellationError() }
            let id = actionId.uuidString.lowercased()
            let stamp = formatIsoTimestamp(date: occurredAt)
            let millis = try studyTimestamp(stamp)
            var payload: StudyActionPayload
            var previousDeadline: String?
            var schedulerSettings: WorkspaceSchedulerSettings?
            var updated = card
            switch tap {
            case .reviewRating(let rating, let zone):
                payload = StudyActionPayload(kind: .reviewRating, cardId: card.cardId, filter: filter)
                payload.rating = rating
                payload.timeZone = zone
                payload.beforeSchedule = try StudySchedule(card: card)
                let settings = try workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: scope.workspaceId)
                schedulerSettings = settings
                let schedule = try computeReviewSchedule(
                    card: card, settings: settings,
                    rating: rating, now: Date(timeIntervalSince1970: Double(millis) / 1_000)
                )
                let after = StudySchedule(schedule: schedule)
                payload.afterSchedule = after
                updated = after.applying(to: card, maintenanceRevision: card.metadata.maintenanceRevision)
            case .reviewLater(let delay):
                guard ReviewTimingPreferences.validSeconds.contains(delay) else {
                    throw LocalStoreError.validation("Invalid Review Later delay \(delay)")
                }
                payload = StudyActionPayload(kind: .reviewLater, cardId: card.cardId, filter: filter)
                payload.fsrsLastReviewedAt = try StudyNullable(wrappedValue: StudySchedule(card: card).fsrsLastReviewedAt)
                payload.deferredUntil = formatIsoTimestamp(date: occurredAt.addingTimeInterval(Double(delay)))
            case .practiceRating(let attempt):
                guard attempt.attemptId == actionId, attempt.cardId == card.cardId, attempt.answeredAtClientMillis == millis else {
                    throw LocalStoreError.validation("Practice attempt does not match action \(id) on card \(card.cardId)")
                }
                payload = StudyActionPayload(kind: .practiceRating, cardId: card.cardId, filter: filter)
                payload.sessionId = attempt.sessionId.uuidString.lowercased()
                payload.delaySeconds = attempt.delaySeconds
                payload.rating = attempt.rating
                payload.timeZone = attempt.timeZone
                payload.shownEarly = attempt.shownEarly
                let answer = LocalPracticeAnswer(attempt: attempt, answeredAtServerMillis: nil, practiceSequenceId: nil)
                guard try store.upsertPracticeAnswer(answer) == .inserted else {
                    throw LocalStoreError.validation("Duplicate Practice attempt \(id)")
                }
            case .practiceLater(let session, let delay):
                payload = StudyActionPayload(kind: .practiceLater, cardId: card.cardId, filter: filter)
                payload.sessionId = session.uuidString.lowercased()
                payload.delaySeconds = delay
            }
            if payload.kind.isReview {
                try StudySchedule(card: cardSnapshot).requireMatch(card: card, conflict: .cardChanged)
                guard try reviewAvailable(
                    card: card, store: store, now: occurredAt, restoredByOperationId: restoredByOperationId
                ) else {
                    throw StudyConflict.cardChanged.validationError("Card \(card.cardId) is no longer available for Review")
                }
                payload.maintenanceRevision = cardSnapshot.metadata.maintenanceRevision ?? 0
                if let hold = try store.loadReviewDeferral(cardId: card.cardId),
                   let until = hold.deferredUntilMillis, until > millis, try store.hasMatchingDeferralBasis(cardId: card.cardId) {
                    previousDeadline = formatIsoTimestamp(date: Date(timeIntervalSince1970: Double(until) / 1_000))
                }
                if let after = payload.afterSchedule, let rating = payload.rating {
                    _ = try cardStore.appendReviewEvent(
                        workspaceId: scope.workspaceId, cardId: card.cardId, rating: rating, reviewedAtClient: stamp,
                        reviewedTimeZone: payload.timeZone, installationId: scope.installationId, reviewEventId: id,
                        clientEventId: id, reviewedAtServer: nowIsoTimestamp()
                    )
                    try after.persist(core: core, workspaceId: scope.workspaceId, cardId: card.cardId)
                    try setFirstReviewOnboardingCompleted(completed: true, reviewToken: "\(card.cardId)|\(stamp)")
                }
                try store.setStudyHold(card: updated, deadline: payload.deferredUntil, operationId: id, timestamp: stamp)
            }
            let entry = StudyStackEntry(
                position: 1, actionId: id, occurredAt: stamp, payload: payload, previousDeferredUntil: previousDeadline
            )
            try store.enqueueStudy(
                entry: entry, operationId: id, timestamp: stamp, card: card,
                schedulerSettings: schedulerSettings, restoredByOperationId: restoredByOperationId
            )
            return StudyChange(entry: entry, restoredByOperationId: nil, previousCard: card, card: updated)
        }
    }

    func undoStudyAction(owner: ReviewActionOwner, targetActionId: String, now: Date) throws -> StudyChange {
        let change = try withReviewModeTransaction(scope: owner.scope) { store in
            let top = try store.topStudyAction(now: now)
            guard let entry = top, entry.actionId == targetActionId else {
                throw StudyConflict.undo.validationError("Cannot undo \(targetActionId), current target: \(top?.actionId ?? "none")")
            }
            let payload = entry.payload
            let card = try studyCard(owner: owner, cardId: payload.cardId)
            let undoId = UUID()
            let query = try loadStudyQuery(workspaceId: card.workspaceId, filter: payload.filter)
            guard query.reviewFilter.allowsRestoredCard(card) else {
                throw StudyConflict.selection.validationError(
                    "Study filter \(query.reviewFilter.id) is unavailable for card \(card.cardId), cannot undo \(targetActionId)"
                )
            }
            let id = undoId.uuidString.lowercased()
            let stamp = formatIsoTimestamp(date: now)
            var updated = card
            if payload.kind.isReview {
                let hold = try store.loadReviewDeferral(cardId: card.cardId)
                let deadline = hold?.deletedAtMillis == nil ? hold?.deferredUntilMillis : nil
                let expected = try payload.deferredUntil.map(studyTimestamp)
                let expired = expected.map { $0 <= epochMillis(date: now) } == true && deadline == nil
                guard deadline == expected || expired else {
                    throw StudyConflict.undo.validationError("Review hold changed for \(card.cardId), cannot undo \(targetActionId)")
                }
                if let after = payload.afterSchedule, let before = payload.beforeSchedule {
                    try after.requireMatch(card: card, conflict: .undo)
                    try before.persist(core: core, workspaceId: card.workspaceId, cardId: card.cardId)
                    updated = before.applying(to: card, maintenanceRevision: card.metadata.maintenanceRevision)
                } else if try payload.fsrsLastReviewedAt?.wrappedValue != StudySchedule(card: card).fsrsLastReviewedAt {
                    throw StudyConflict.undo.validationError("Review Later basis changed for \(card.cardId), cannot undo \(targetActionId)")
                }
                try store.setStudyHold(card: updated, deadline: entry.previousDeferredUntil, operationId: id, timestamp: stamp)
            }
            try store.enqueueStudy(
                entry: entry, operationId: id, timestamp: stamp, card: card,
                schedulerSettings: nil, restoredByOperationId: nil
            )
            return StudyChange(
                entry: entry, restoredByOperationId: undoId, previousCard: card, card: updated, restoredQuery: query
            )
        }
        if change.entry.payload.rating != nil {
            NotificationCenter.default.post(
                name: LocalStudyUndo.notificationName,
                object: LocalStudyUndo(owner: owner, databaseURL: databaseURL)
            )
        }
        return change
    }
}
