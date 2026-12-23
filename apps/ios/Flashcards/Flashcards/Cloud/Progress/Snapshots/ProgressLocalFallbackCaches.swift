import Combine
import Foundation

struct ProgressReviewedAtClientCacheKey: Hashable, Sendable {
    let scopeKey: ProgressScopeKey
    let installationId: String?
    let serverRevision: UUID
    let revision: Int

    var practiceIdentity: ProgressPracticeIdentity? {
        guard let installationId else { return nil }
        return ProgressPracticeIdentity(
            scopeKey: self.scopeKey, installationId: installationId, serverRevision: self.serverRevision
        )
    }
}

struct ProgressReviewedAtClientCacheEntry: Sendable {
    let key: ProgressReviewedAtClientCacheKey
    let sources: ProgressReviewedAtClientSources
    let practice: ProgressPracticeCache
}

@MainActor
final class ProgressPracticeCache {
    let observation: AnyCancellable
    let undoObservation: AnyCancellable
    var request: ProgressPracticeRequest?
    var projection: ProgressPracticeProjection?
    var load: Task<Void, Never>?
    var answeredToday: ProgressPracticeIdentity?
    var regradeSource: ReviewProgressBadgeSource?

    init(store: FlashcardsStore) {
        self.undoObservation = NotificationCenter.default.publisher(for: LocalStudyUndo.notificationName)
            .compactMap { @Sendable notification in notification.object as? LocalStudyUndo }
            .sink { @Sendable [weak store] change in
                Task { @MainActor in store?.progressStudyDidUndo(change) }
            }
        self.observation = NotificationCenter.default.publisher(for: PracticeHistoryInvalidation.notificationName)
            .compactMap { @Sendable notification in notification.object as? PracticeHistoryInvalidation }
            .sink { @Sendable [weak store] change in
                Task { @MainActor in await store?.progressPracticeHistoryDidChange(change) }
            }
    }
}

struct ProgressPracticeRequest: Equatable, Sendable {
    let identity: ProgressPracticeIdentity
    let reviewRevision: Int
    let summary: PersistedProgressSummaryServerBase?
    let lifetimeReport: PersistedProgressSummaryServerBase?
    let series: PersistedProgressSeriesServerBase?
    let removedDates: Set<String>
    let activity: ProgressConfirmedActivity?
    let undoActivity: ProgressUndoActivity
    let coverage: [String: Int64]
}

extension ProgressPracticeIdentity {
    func readHistory<Result>(
        databaseURL: URL, read: (DatabaseCore, [ReviewModeScope]) throws -> Result
    ) throws -> Result {
        try Task.checkCancellation()
        let core = try DatabaseCore(readOnlyDatabaseURL: databaseURL)
        let result = try core.inReadTransaction {
            let settingsStore = WorkspaceSettingsStore(core: core)
            let settings = try settingsStore.loadCloudSettings()
            let membership = try ProgressWorkspaceMembership.read(core: core, userId: settings.linkedUserId)
            let workspaceIds = try membership.workspaceIds(store: settingsStore)
            guard settings.installationId == self.installationId,
                  settings.cloudState == self.scopeKey.cloudState, settings.linkedUserId == self.scopeKey.linkedUserId,
                  makeProgressWorkspaceMembershipKey(workspaceIds: workspaceIds) == self.scopeKey.workspaceMembershipKey else {
                throw CancellationError()
            }
            let scopes = try workspaceIds.map { try ReviewModeScope(workspaceId: $0, cloudSettings: settings) }
            return try read(core, scopes)
        }
        try core.close()
        return result
    }
}

extension WorkspaceSyncStateStore {
    // The active checkpoint identifies the account stream even if its history is retired.
    // Other workspaces may still have pre-merge checkpoints.
    func progressPracticeOwnerId(settings: CloudSettings) throws -> String? {
        guard let workspaceId = settings.activeWorkspaceId ?? settings.linkedWorkspaceId else { return nil }
        let scope = try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings)
        return try loadReviewModeSyncState(scope: scope).practiceOwnerId
    }
}

extension ProgressPracticeRequest {
    @concurrent
    func readProjection(
        databaseURL: URL, reviewSources: ProgressReviewedAtClientSources
    ) async throws -> ProgressPracticeProjection {
        let scope = self.identity.scopeKey
        var dates = Set<String>()
        var reportedDates = Set<String>()
        let (practice, ownerId, serverSummary, serverSeries) = try self.identity.readHistory(
            databaseURL: databaseURL
        ) { core, scopes in
            let sync = WorkspaceSyncStateStore(core: core)
            let histories = try scopes.map { (scope: $0, state: try sync.loadReviewModeSyncState(scope: $0)) }
            let settings = try WorkspaceSettingsStore(core: core).loadCloudSettings()
            guard let ownerId = try sync.progressPracticeOwnerId(settings: settings) else { throw CancellationError() }
            let serverSummary = self.summary.flatMap {
                $0.practiceHistoryOwnerId == ownerId && $0.scopeKey == progressSummaryScopeKey(seriesScopeKey: scope)
                    ? $0 : nil
            }
            let serverSeries = self.series.flatMap {
                $0.practiceHistoryOwnerId == ownerId && $0.scopeKey == scope ? $0.serverBase : nil
            }
            // Withholding an unreplayable streak does not invalidate independent Practice counts.
            let lifetimeBase = self.lifetimeReport.flatMap {
                $0.practiceHistoryOwnerId == ownerId && $0.scopeKey == progressSummaryScopeKey(seriesScopeKey: scope)
                    ? $0.serverBase.practicePayload : nil
            }
            let periodBase = serverSeries?.practicePayload
            let marks = (lifetimeBase?.practiceHistoryWatermarks ?? []) + (periodBase?.practiceHistoryWatermarks ?? [])
            let requiredWorkspaces = Set(marks.filter { $0.practiceSequenceId > 0 }.map(\.workspaceId))
            var lifetime = ProgressPracticeCounts()
            var period = ProgressPracticeCounts()
            var complete = requiredWorkspaces.isSubset(of: scopes.map(\.workspaceId))
            for (owner, state) in histories {
                try Task.checkCancellation()
                let lifetimeMark = lifetimeBase?.practiceHistoryWatermarks.first { $0.workspaceId == owner.workspaceId }
                let periodMark = periodBase?.practiceHistoryWatermarks.first { $0.workspaceId == owner.workspaceId }
                let latest = [lifetimeMark, periodMark].compactMap { $0?.practiceSequenceId }.max()
                guard state.practiceOwnerId == ownerId else {
                    // A zero watermark needs no pull, but detail must not expose rows from an older binding.
                    complete = try complete && latest == 0 && core.scalarInt(
                        sql: "SELECT EXISTS(SELECT 1 FROM effective_practice_answers WHERE workspace_id = ? AND owner_id = ?)",
                        values: owner.bindings
                    ) == 0
                    continue
                }
                let cursor = state.lastAppliedPracticeSequenceId
                if scope.cloudState == .linked || scope.cloudState == .guest {
                    let knownEmpty = latest == 0 && cursor == 0
                    if (latest ?? 0) > cursor || (!knownEmpty && !state.hasHydratedPracticeHistory) {
                        complete = false
                    }
                }
                let store = ReviewModeStore(core: core, scope: owner)
                let behind = reviewSources.staleWorkspaces.contains(owner.workspaceId)
                if behind { complete = false }
                let pendingFilter = behind ? pendingPracticeFilter : ""
                let undos = reviewSources.undos.filter { $0.workspaceId == owner.workspaceId && $0.kind == .practiceRating }
                var missing: [String: (card: String, date: String)] = [:]
                for entry in reviewSources.confirmedPractice[owner.workspaceId] ?? [] {
                    guard let event = entry.progressEvent,
                          try core.scalarInt(
                            sql: "SELECT EXISTS(SELECT 1 FROM practice_answers WHERE workspace_id = ? AND owner_id = ? AND attempt_id = ?)",
                            values: owner.bindings + [.text(entry.actionId)]
                          ) == 0 else { continue }
                    let date = try progressReviewEventLocalDate(reviewEvent: event, fallbackTimeZone: scope.timeZone)
                    missing[entry.actionId] = (entry.payload.cardId, date)
                    dates.insert(date)
                    complete = false
                }
                try lifetime.include(
                    store: store, range: nil, cursor: cursor, watermark: lifetimeMark, pendingFilter: pendingFilter,
                    undos: undos, report: lifetimeBase, missing: missing
                )
                try period.include(
                    store: store, range: scope.from...scope.to, cursor: cursor, watermark: periodMark, pendingFilter: pendingFilter,
                    undos: undos, report: periodBase, missing: missing
                )
                // Undo replay and Practice projection must use the same owner-scoped history snapshot.
                let days = try reviewSources.practiceDays[owner.workspaceId]
                    ?? store.progressPracticeDays(cursor: cursor, behind: behind)
                for day in days {
                    dates.insert(day.date)
                    if !self.removedDates.contains(day.date), day.isReported(through: lifetimeMark) {
                        reportedDates.insert(day.date)
                    }
                }
            }
            let all = lifetime.totals(base: lifetimeBase)
            let recent = period.totals(base: periodBase)
            complete = complete && all == lifetime.localTotals && recent == period.localTotals
            let snapshot = ProgressPracticeSnapshot(
                identity: self.identity,
                lifetime: complete || lifetimeBase != nil ? all : nil,
                period: complete || periodBase != nil ? recent : nil,
                hasCompleteHistory: complete
            )
            return (snapshot, ownerId, serverSummary, serverSeries)
        }
        let unreportedPracticeDates = dates.subtracting(reportedDates)
        let activity = self.activity?.practiceHistoryOwnerId == ownerId ? self.activity : nil
        if serverSummary != nil || activity != nil {
            if let replay = undoActivity.summary {
                return ProgressPracticeProjection(practice: practice, summary: replay, states: undoActivity.states)
            }
            reportedDates.formUnion(undoActivity.states.keys)
        }
        if serverSeries == nil, let activity { reportedDates.formUnion(activity.dates.subtracting(self.removedDates)) }
        let current = try serverSummary.map(ProgressStreakCheckpoint.init)
        guard (current?.referenceDate != scope.to && serverSeries != nil)
                || !reportedDates.isEmpty || !dates.isEmpty
                || (practice.lifetime?.answerCount ?? 0) > 0 || (practice.period?.answerCount ?? 0) > 0 else {
            return ProgressPracticeProjection(practice: practice, summary: nil, states: [:])
        }
        if let current { reportedDates.formUnion(current.dates) }
        let reviewDates = try reviewSources.personalReviewDates(timeZone: scope.timeZone)
        if !self.removedDates.isEmpty && current == nil {
            // A bounded suffix proves activity, but cannot establish a lifetime streak or freeze balance.
            let active = reportedDates.union(serverSeries?.confirmedActivityDates ?? []).subtracting(self.removedDates)
                .union(dates).union(reviewDates)
            let states = Dictionary(uniqueKeysWithValues: active.filter { (scope.from...scope.to).contains($0) }.map {
                ($0, ProgressStreakDayState.reviewed)
            })
            return ProgressPracticeProjection(
                practice: practice, summary: try provisionalProgressSummary(active: active, today: scope.to), states: states
            )
        }
        return try makeProgressPracticeProjection(
            practice: practice, practiceDates: unreportedPracticeDates, reportedDates: reportedDates,
            reviewDates: reviewDates, checkpoint: current ?? activity?.checkpoint, serverSeries: serverSeries
        )
    }
}

// Only consecutive proven dates can extend the streak without knowing the freeze balance.
func provisionalProgressSummary(active: Set<String>, today: String) throws -> ProgressSummary {
    var consecutive = Set<String>()
    if active.contains(today) { consecutive.insert(today) }
    var day = try progressShiftLocalDateForStore(value: today, offsetDays: -1)
    while active.contains(day) {
        consecutive.insert(day)
        day = try progressShiftLocalDateForStore(value: day, offsetDays: -1)
    }
    var summary = try makeProgressActivity(reviewDates: consecutive, today: today).summary
    summary.isProvisional = true
    return summary
}

@concurrent
func hasPracticeOnDate(
    databaseURL: URL, change: PracticeHistoryInvalidation, localDate: String, behind: Bool
) async throws -> Bool {
    let core = try DatabaseCore(readOnlyDatabaseURL: databaseURL)
    let exists: Bool
    if let attempt = change.localAttempt {
        exists = try hasEffectivePracticeAttempt(core: core, scope: change.scope, attempt: attempt)
    } else {
        exists = try core.scalarInt(
            sql: """
            SELECT EXISTS(SELECT 1 FROM effective_practice_answers WHERE workspace_id = ? AND owner_id = ?
                AND answered_local_date = ?\(behind ? pendingPracticeFilter : ""))
            """,
            values: change.scope.bindings + [.text(localDate)]
        ) == 1
    }
    try core.close()
    return exists
}

// Sync may have claimed this attempt already. Only its exact ID bypasses the dispatch check.
func hasEffectivePracticeAttempt(core: DatabaseCore, scope: ReviewModeScope, attempt: LocalPracticeAttempt) throws -> Bool {
    try core.scalarInt(
        sql: """
        SELECT EXISTS(SELECT 1 FROM effective_practice_answers WHERE workspace_id = ? AND owner_id = ?
            AND answered_local_date = ? AND attempt_id = ?)
        """,
        values: scope.bindings + [.text(attempt.answeredLocalDate), .text(attempt.attemptId.uuidString.lowercased())]
    ) == 1
}

private let pendingPracticeFilter = """
     AND EXISTS (SELECT 1 FROM outbox o WHERE o.workspace_id = effective_practice_answers.workspace_id
                 AND o.entity_id = effective_practice_answers.attempt_id AND o.entity_type IN ('practice_answer', 'study_action')
                 AND effective_practice_answers.practice_sequence_id IS NULL
                 AND NOT EXISTS (SELECT 1 FROM study_progress_dispatch d WHERE d.operation_id = o.operation_id))
    """

struct ProgressPracticeDay: Hashable, Sendable {
    let date: String
    let firstSequence: Int64?

    func isReported(through mark: ProgressPracticeHistoryWatermark?) -> Bool {
        guard let firstSequence, let mark else { return false }
        return firstSequence <= mark.practiceSequenceId
    }
}

extension ReviewModeStore {
    func progressPracticeDays(cursor: Int64, behind: Bool) throws -> [ProgressPracticeDay] {
        try core.query(
            sql: """
            SELECT answered_local_date, MIN(practice_sequence_id) FROM effective_practice_answers
            WHERE workspace_id = ? AND owner_id = ?\(behind ? pendingPracticeFilter : "") GROUP BY answered_local_date
            """,
            values: scope.bindings
        ) { statement in
            let first = DatabaseCore.columnOptionalInt64(statement: statement, index: 1)
            return ProgressPracticeDay(
                date: DatabaseCore.columnText(statement: statement, index: 0),
                firstSequence: first.flatMap { $0 <= cursor ? $0 : nil }
            )
        }
    }
}

private extension ProgressPracticeCounts {
    mutating func include(
        store: ReviewModeStore, range: ClosedRange<String>?, cursor: Int64, watermark: ProgressPracticeHistoryWatermark?,
        pendingFilter: String, undos: [ProgressPendingUndo], report: ProgressPracticePayload?,
        missing: [String: (card: String, date: String)]
    ) throws {
        let mark = watermark?.practiceSequenceId
        let covered = mark == 0 || (pendingFilter.isEmpty && (mark.map { $0 <= cursor } ?? false))
        let period = range == nil ? "" : " AND answered_local_date BETWEEN ? AND ?"
        let bounds: [SQLiteValue] = range.map { [.text($0.lowerBound), .text($0.upperBound)] } ?? []
        let rows = try store.core.query(
            sql: """
            SELECT card_id, COUNT(*),
                   COUNT(*) FILTER (WHERE practice_sequence_id <= :mark),
                   COUNT(*) FILTER (WHERE practice_sequence_id > :mark OR (practice_sequence_id IS NULL AND
                       (:covered OR EXISTS (
                           SELECT 1 FROM outbox o WHERE o.operation_id = effective_practice_answers.attempt_id
                           AND o.entity_type = 'study_action' AND NOT EXISTS (
                               SELECT 1 FROM study_progress_dispatch d WHERE d.operation_id = o.operation_id
                           )
                       ))))
            FROM effective_practice_answers
            WHERE workspace_id = ? AND owner_id = ?\(period)\(pendingFilter)
            GROUP BY card_id
            """,
            values: [mark.map(SQLiteValue.integer) ?? .null, .integer(covered ? 1 : 0)] + store.scope.bindings + bounds
        ) { statement in
            (card: DatabaseCore.columnText(statement: statement, index: 0),
             answers: Int(DatabaseCore.columnInt64(statement: statement, index: 1)),
             included: Int(DatabaseCore.columnInt64(statement: statement, index: 2)),
             added: Int(DatabaseCore.columnInt64(statement: statement, index: 3)))
        }
        var cards = Set(rows.map(\.card))
        var added = Set<String>()
        let retained = Set(rows.compactMap { $0.included > 0 ? $0.card : nil })
        for row in rows {
            answers += row.answers
            additionalAnswers += row.added
            if row.added > 0 { added.insert(row.card) }
            if row.answers != row.included + row.added { uncertain = true }
        }
        for item in missing.values where range?.contains(item.date) != false {
            cards.insert(item.card)
            answers += 1
            if covered {
                additionalAnswers += 1
                added.insert(item.card)
            } else {
                uncertain = true
            }
        }
        self.cards += cards.count
        guard report != nil else { return }
        var removed = Set<String>()
        for undo in undos {
            let date = try progressReviewEventLocalDate(reviewEvent: undo.event, fallbackTimeZone: "UTC")
            guard range?.contains(date) != false else { continue }
            switch undo.inclusion(marks: [], practice: report) {
            case .absent: continue
            case .unknown: uncertain = true
            case .present:
                if !pendingFilter.isEmpty { uncertain = true; continue }
                additionalAnswers -= 1
                removed.insert(undo.cardId)
            }
        }
        // A missing attempt in a partial prefix cannot prove a card is new or has lost its last answer.
        let newCards = added.subtracting(retained).subtracting(removed)
        let lostCards = removed.subtracting(retained).subtracting(added)
        if covered || report?.practice.answerCount == 0 {
            additionalCards += newCards.count - lostCards.count
        } else if !newCards.isEmpty || !lostCards.isEmpty {
            uncertain = true
        }
    }
}

struct ProgressReviewScheduleLocalCacheKey: Hashable, Sendable {
    let workspaceMembershipKey: String
    let timeZone: String
    let referenceLocalDate: String
    let installationId: String?
    let revision: Int
}

struct ProgressReviewScheduleLocalCacheEntry: Sendable {
    let key: ProgressReviewScheduleLocalCacheKey
    let reviewSchedule: UserReviewSchedule
    let localCoverage: ReviewScheduleLocalCoverage
}

struct ProgressReviewScheduleRenderedServerBase: Sendable {
    let renderedSchedule: UserReviewSchedule
    let sourceState: ProgressSourceState
    let usesUserWideLocalOverlay: Bool
}
