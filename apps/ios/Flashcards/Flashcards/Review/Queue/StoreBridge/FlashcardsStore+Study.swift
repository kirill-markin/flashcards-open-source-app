import Foundation

extension ReviewStudyScope {
    func sharesSession(with other: ReviewStudyScope) -> Bool {
        self.sessionId == other.sessionId && self.sharesWorkspace(with: other)
    }
}

struct StudyUndoTarget: Hashable, Sendable {
    let scope: ReviewStudyScope
    let actionId: String
}

struct RestoredStudyCard: Sendable {
    let scope: ReviewStudyScope
    let mode: AnalyticsReviewMode
    let snapshot: Card
    let operationId: UUID
}

struct StudyHistoryKey: Hashable {
    let scope: ReviewStudyScope?
    let version: Int
    let localReadVersion: Int
    let pending: StudyUndoTarget?
}

struct StudyHistorySnapshot: Sendable {
    let top: StudyStackEntry?
    let issues: StudyRejections?
    let rejected: Set<String>
    let settled: Set<String>
}

@concurrent
func loadStudyHistory(
    databaseURL: URL, owner: ReviewModeScope, pins: [RestoredStudyCard], turns: [PracticeSession.TurnRecovery]
) async throws -> StudyHistorySnapshot {
    let reader = try LocalDatabase(readOnlyDatabaseURL: databaseURL)
    let snapshot = try reader.core.inReadTransaction {
        guard try reader.reviewModeScope(workspaceId: owner.workspaceId) == owner else { throw CancellationError() }
        let store = ReviewModeStore(core: reader.core, scope: owner)
        let top = try store.topStudyAction(now: Date())
        let issues = try store.pendingStudyRejections()
        var rejected = Set<String>()
        var settled = Set<String>()
        for pin in pins where try reader.isRejectedStudyOperation(scope: owner, operationId: pin.operationId) {
            rejected.insert(pin.operationId.uuidString.lowercased())
        }
        // Receipts retire writes in order. Offline taps only need the first indexed lookup.
        if let first = turns.first, try issues != nil || reader.core.scalarInt(
            sql: "SELECT EXISTS (SELECT 1 FROM outbox WHERE operation_id = ?)", values: [.text(first.operationId)]
        ) == 0 {
            let results = try reader.core.query(
                sql: """
                SELECT ids.value, COALESCE(a.rejected, 0) FROM json_each(?) ids
                LEFT JOIN study_local_actions a ON a.workspace_id = ? AND a.owner_id = ? AND a.action_id = ids.value
                WHERE NOT EXISTS (SELECT 1 FROM outbox WHERE operation_id = ids.value)
                """, values: [.text(try reader.core.encodeJsonString(value: turns.map(\.operationId)))] + owner.bindings
            ) { statement in
                (DatabaseCore.columnText(statement: statement, index: 0), DatabaseCore.columnInt64(statement: statement, index: 1))
            }
            for (id, refused) in results {
                settled.insert(id)
                if refused == 1 { rejected.insert(id) }
            }
        }
        return StudyHistorySnapshot(top: top, issues: issues, rejected: rejected, settled: settled)
    }
    try reader.close()
    return snapshot
}

@MainActor
extension FlashcardsStore {
    var studyHistoryKey: StudyHistoryKey {
        StudyHistoryKey(
            scope: self.reviewStudyScope, version: self.studyHistoryVersion,
            localReadVersion: self.localReadVersion, pending: self.activeStudyTarget
        )
    }

    var activeStudyTarget: StudyUndoTarget? {
        guard let pending = self.pendingStudyTarget, self.reviewRuntime.state.isReviewProcessorRunning,
              let scope = self.reviewStudyScope, pending.scope.sharesWorkspace(with: scope) else { return nil }
        return StudyUndoTarget(scope: scope, actionId: pending.actionId)
    }

    var restoredTagScope: ReviewStudyScope? {
        guard let scope = self.reviewRuntime.restoredTagScope, scope == self.reviewStudyScope else { return nil }
        return scope
    }

    func resolveStudySelection(database: LocalDatabase, workspaceId: String, filter: ReviewFilter) throws -> ResolvedReviewQuery {
        // Undo preserves an explicit tag selection even if it now happens to cover every tag.
        if let scope = self.restoredTagScope, scope.workspaceId == workspaceId, scope.filter == filter,
           let query = filter.studyTagQuery {
            return query
        }
        return try database.loadResolvedReviewQuery(workspaceId: workspaceId, reviewFilter: filter)
    }

    var restoredReviewCard: RestoredStudyCard? {
        guard let pin = self.restoredStudyCards[.review], pin.scope == self.reviewStudyScope,
              self.presentedReviewCard?.cardId == pin.snapshot.cardId else { return nil }
        return pin
    }

    func studySubmission(
        owner: ReviewActionOwner, actionId: UUID, card: Card, scope: ReviewStudyScope, occurredAt: Date, tap: StudyTap
    ) -> StudySubmission {
        let mode: AnalyticsReviewMode
        switch tap {
        case .practiceLater, .practiceRating: mode = .practice
        case .reviewLater, .reviewRating: mode = .review
        }
        let pin = self.restoredStudyCards[mode].flatMap {
            $0.scope == scope && $0.snapshot.cardId == card.cardId ? $0 : nil
        }
        if pin != nil { self.restoredStudyCards[mode] = nil }
        return StudySubmission(
            owner: owner, actionId: actionId, card: pin?.snapshot ?? card, filter: scope.filter,
            occurredAt: occurredAt, tap: tap, restoredCard: pin
        )
    }

    // CardStore.loadCards orders the in-memory cache by creation time descending, then ID ascending.
    func replaceStudyCard(_ card: Card) {
        var lower = 0
        var upper = self.cards.count
        while lower < upper {
            let index = lower + (upper - lower) / 2
            let candidate = self.cards[index]
            if candidate.cardId == card.cardId {
                self.cards[index] = card
                return
            }
            if candidate.createdAt > card.createdAt ||
                (candidate.createdAt == card.createdAt && candidate.cardId < card.cardId) {
                lower = index + 1
            } else {
                upper = index
            }
        }
    }

    private var normalizedTagScope: ReviewStudyScope? {
        guard let scope = self.reviewStudyScope, scope.filter == .allCards,
              let original = self.reviewRuntime.normalizedTagScope, original.sharesSession(with: scope) else { return nil }
        return original
    }

    private func matchesUndoFilter(_ filter: ReviewFilter) -> Bool {
        if self.selectedReviewFilter == filter { return true }
        guard case .tags(let tags) = filter,
              case .tags(let selected) = self.normalizedTagScope?.filter ?? self.selectedReviewFilter else { return false }
        return Set(selected.map(normalizeTagKey)) == Set(tags.map(normalizeTagKey))
    }

    func matchesUndoScope(_ scope: ReviewStudyScope) -> Bool {
        self.reviewStudyScope?.sharesSession(with: scope) == true && self.matchesUndoFilter(scope.filter)
    }

    func restoreStudyQueue(
        change: StudyChange, query: ResolvedReviewQuery, owner: ReviewActionOwner, now: Date
    ) throws {
        let card = change.card
        let payload = change.entry.payload
        guard let operationId = change.restoredByOperationId, let databaseURL = self.localDatabaseURL else {
            throw LocalStoreError.validation("Missing Undo context for action \(change.entry.actionId)")
        }
        self.savedReviewPromptOpportunity = nil
        self.pendingStoreReviewRequestAttempt = nil
        self.reviewRuntime.state.lastTransitionId = nil
        let filterChanged = query.reviewFilter != self.selectedReviewFilter
        if payload.kind.isReview || filterChanged {
            let intent: ReviewShownCardIntent
            if payload.kind.isReview {
                self.reviewRuntime.invalidateReviewSource()
                self.reviewScheduleVersion += 1
                self.reviewDueSourceVersion += 1
                self.replaceStudyCard(card)
                intent = .restoreStudyCard(card, filterChanged ? nil : self.presentedReviewCard)
            } else if self.matchesUndoFilter(query.reviewFilter) {
                intent = .keepShownCard
            } else {
                self.reviewRuntime.invalidateReviewSource()
                intent = .startNewSession
            }
            self.startResolvedReviewLoad(
                resolvedReviewQuery: query, requestedReviewFilter: query.reviewFilter,
                shownCardIntent: intent, workspaceId: card.workspaceId, databaseURL: databaseURL, now: now
            )
        } else if case .tags = query.reviewFilter {
            let previousFilter = self.reviewRuntime.state.resolvedReviewQuery?.reviewFilter
            self.reviewRuntime.state.resolvedReviewQuery = query
            if previousFilter != query.reviewFilter {
                self.reviewRuntime.invalidateReviewReconciliation()
                self.refreshReviewAfterTagRestore(now: now)
            }
        }
        guard let scope = self.reviewStudyScope else {
            throw LocalStoreError.uninitialized("Study workspace unavailable after Undo \(operationId)")
        }
        let previousTagScope = self.restoredTagScope
        if case .tags = query.reviewFilter { self.reviewRuntime.restoredTagScope = scope }
        if payload.kind.isReview || filterChanged || previousTagScope != self.restoredTagScope {
            self.reconcileReviewNotifications(trigger: .filterChanged, now: now)
        }
        let mode: AnalyticsReviewMode = payload.kind.isReview ? .review : .practice
        self.restoredStudyCards[mode] = RestoredStudyCard(
            scope: scope, mode: mode, snapshot: card, operationId: operationId
        )
        if payload.kind == .reviewRating {
            self.handleReviewScheduleLocalCardStateDidChange(now: now)
        }
        if payload.rating != nil {
            NotificationCenter.default.post(
                name: PracticeHistoryInvalidation.notificationName,
                object: PracticeHistoryInvalidation(
                    scope: owner.scope, configurationMode: owner.configurationMode, apiBaseUrl: owner.apiBaseUrl,
                    localAttempt: nil
                )
            )
        }
    }

    var currentStudyRejections: StudyRejections? {
        guard let (scope, issues) = self.studyRejections,
              self.reviewStudyScope?.hasSameWorkspaceOwner(as: scope) == true else { return nil }
        return issues
    }

    func dismissStudyRejections(_ issues: StudyRejections) {
        guard self.currentStudyRejections == issues else { return }
        do {
            try requireLocalDatabase(database: self.database).withReviewModeTransaction(scope: issues.scope) { store in
                try store.acknowledgeStudyRejections(issues)
            }
            self.studyRejections = nil
            self.studyHistoryVersion += 1
        } catch {
            self.presentTechnicalError(error)
        }
    }
}
