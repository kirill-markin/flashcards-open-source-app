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
    var request: ProgressPracticeRequest?
    var projection: ProgressPracticeProjection?
    var load: Task<Void, Never>?
    var answeredToday: ProgressPracticeIdentity?

    init(store: FlashcardsStore) {
        self.observation = NotificationCenter.default.publisher(for: PracticeHistoryInvalidation.notificationName)
            .compactMap { $0.object as? PracticeHistoryInvalidation }
            .sink { [weak store] change in
                Task { @MainActor in await store?.progressPracticeHistoryDidChange(change) }
            }
    }
}

struct ProgressPracticeRequest: Equatable, Sendable {
    let identity: ProgressPracticeIdentity
    let reviewRevision: Int
    let summary: PersistedProgressSummaryServerBase?
    let series: PersistedProgressSeriesServerBase?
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
            let workspaceIds = try settingsStore.loadCachedWorkspaces().map(\.workspaceId)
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

extension ProgressPracticeRequest {
    @concurrent
    func readProjection(
        databaseURL: URL, reviewSources: ProgressReviewedAtClientSources,
        loadConfirmedActivity: @MainActor @Sendable (String) throws -> ProgressConfirmedActivity?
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
            let activeWorkspaceId = settings.activeWorkspaceId ?? settings.linkedWorkspaceId
            guard let active = histories.first(where: { $0.scope.workspaceId == activeWorkspaceId }) else {
                throw CancellationError()
            }
            // Reports belong to the active account. Other workspaces can still have pre-merge checkpoints.
            let ownerId = active.state.practiceOwnerId
            let serverSummary = self.summary.flatMap {
                $0.practiceHistoryOwnerId == ownerId && $0.scopeKey == progressSummaryScopeKey(seriesScopeKey: scope)
                    ? $0 : nil
            }
            let serverSeries = self.series.flatMap {
                $0.practiceHistoryOwnerId == ownerId && $0.scopeKey == scope ? $0.serverBase : nil
            }
            let lifetimeBase = serverSummary?.serverBase.practicePayload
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
                        sql: "SELECT EXISTS(SELECT 1 FROM practice_answers WHERE workspace_id = ? AND owner_id = ?)",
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
                try lifetime.include(store: store, range: nil, cursor: cursor, watermark: lifetimeMark)
                try period.include(store: store, range: scope.from...scope.to, cursor: cursor, watermark: periodMark)
                let days = try core.query(
                    sql: """
                    SELECT answered_local_date, MIN(practice_sequence_id) FROM practice_answers
                    WHERE workspace_id = ? AND owner_id = ? GROUP BY answered_local_date
                    """,
                    values: owner.bindings
                ) { statement in
                    (DatabaseCore.columnText(statement: statement, index: 0),
                     DatabaseCore.columnOptionalInt64(statement: statement, index: 1))
                }
                for (date, firstSequence) in days {
                    dates.insert(date)
                    if let firstSequence, let lifetimeMark, firstSequence <= min(cursor, lifetimeMark.practiceSequenceId) {
                        reportedDates.insert(date)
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
        let activity = serverSeries == nil || serverSummary == nil ? try await loadConfirmedActivity(ownerId) : nil
        if serverSeries == nil, let activity { reportedDates.formUnion(activity.dates) }
        let current = try serverSummary.map(ProgressStreakCheckpoint.init)
        guard !reviewSources.hasOnlyLocalReviews || (current?.referenceDate != scope.to && serverSeries != nil)
                || !reportedDates.isEmpty || !dates.isEmpty
                || (practice.lifetime?.answerCount ?? 0) > 0 || (practice.period?.answerCount ?? 0) > 0 else {
            return ProgressPracticeProjection(practice: practice, summary: nil, states: [:])
        }
        if let current { reportedDates.formUnion(current.dates) }
        let reviewDates = try reviewSources.personalReviewDates(timeZone: scope.timeZone)
        return try makeProgressPracticeProjection(
            practice: practice, practiceDates: unreportedPracticeDates, reportedDates: reportedDates,
            reviewDates: reviewDates, checkpoint: current ?? activity?.checkpoint, serverSeries: serverSeries
        )
    }
}

@concurrent
func hasPracticeOnDate(databaseURL: URL, scope: ReviewModeScope, localDate: String) async throws -> Bool {
    let core = try DatabaseCore(readOnlyDatabaseURL: databaseURL)
    let exists = try core.scalarInt(
        sql: """
        SELECT EXISTS(SELECT 1 FROM practice_answers WHERE workspace_id = ? AND owner_id = ? AND answered_local_date = ?)
        """,
        values: scope.bindings + [.text(localDate)]
    )
    try core.close()
    return exists == 1
}

private extension ProgressPracticeCounts {
    mutating func include(
        store: ReviewModeStore, range: ClosedRange<String>?, cursor: Int64, watermark: ProgressPracticeHistoryWatermark?
    ) throws {
        // A receipt removes the outbox entry before the UUID acquires a sequence. Only a pulled prefix
        // proves which unsequenced attempts and cards are absent from this particular server total.
        let covered = watermark.flatMap { $0.practiceSequenceId <= cursor ? $0.practiceSequenceId : nil }
        var values = [covered.map(SQLiteValue.integer) ?? .null] + store.scope.bindings
        var period = ""
        if let range {
            period = " AND answered_local_date BETWEEN ? AND ?"
            values += [.text(range.lowerBound), .text(range.upperBound)]
        }
        let rows = try store.core.query(
            sql: """
            SELECT COUNT(*), COUNT(DISTINCT card_id), COUNT(*) FILTER (WHERE included),
                   COUNT(DISTINCT card_id) FILTER (WHERE included)
            FROM (SELECT card_id, practice_sequence_id <= ? AS included FROM practice_answers
                  WHERE workspace_id = ? AND owner_id = ?\(period))
            """,
            values: values
        ) { statement in
            (
                answers: Int(DatabaseCore.columnInt64(statement: statement, index: 0)),
                cards: Int(DatabaseCore.columnInt64(statement: statement, index: 1)),
                coveredAnswers: Int(DatabaseCore.columnInt64(statement: statement, index: 2)),
                coveredCards: Int(DatabaseCore.columnInt64(statement: statement, index: 3))
            )
        }
        guard let counts = rows.first else { throw LocalStoreError.database("Missing Practice totals") }
        self.answers += counts.answers
        self.cards += counts.cards
        if covered != nil {
            self.additionalAnswers += counts.answers - counts.coveredAnswers
            self.additionalCards += counts.cards - counts.coveredCards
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
