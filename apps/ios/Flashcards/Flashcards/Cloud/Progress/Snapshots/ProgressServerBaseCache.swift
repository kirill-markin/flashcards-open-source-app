import Foundation

struct PersistedProgressSummaryServerBase: StudyProgressCache, Hashable, Sendable {
    var studyRevisions: [String: String] = [:]
    let scopeKey: ProgressSummaryScopeKey
    var serverBase: UserProgressSummary
    let storedAt: String
    var practiceHistoryOwnerId: String?
}

struct PersistedProgressSeriesServerBase: StudyProgressCache, Hashable, Sendable {
    var studyRevisions: [String: String] = [:]
    let scopeKey: ProgressScopeKey
    var serverBase: UserProgressSeries
    let storedAt: String
    var practiceHistoryOwnerId: String?
}

struct ProgressStreakCheckpoint: Codable, Equatable, Sendable {
    let referenceDate: String
    let summary: ProgressSummary

    init(report: PersistedProgressSummaryServerBase) throws {
        self.summary = report.serverBase.summary
        guard let generatedAt = report.serverBase.generatedAt else {
            self.referenceDate = report.scopeKey.referenceLocalDate
            return
        }
        guard let date = parseIsoTimestamp(value: generatedAt) else {
            throw LocalStoreError.validation("Invalid progress summary generatedAt: \(generatedAt)")
        }
        let zone = try progressTimeZone(identifier: report.serverBase.timeZone ?? report.scopeKey.timeZone)
        self.referenceDate = progressLocalDateStringForStore(date: date, calendar: makeProgressStoreCalendar(timeZone: zone))
    }

    var dates: Set<String> {
        var dates = Set<String>()
        if let last = self.summary.lastReviewedOn { dates.insert(last) }
        if self.summary.hasReviewedToday { dates.insert(self.referenceDate) }
        return dates
    }
}

protocol StudyProgressCache: Codable {
    var studyRevisions: [String: String] { get set }
}

struct ProgressConfirmedActivity: StudyProgressCache, Equatable, Sendable {
    var studyRevisions: [String: String] = [:]
    let coverage: [String: Int64]
    let practiceHistoryOwnerId: String
    let dates: Set<String>
    let checkpoint: ProgressStreakCheckpoint?
    var priorCheckpoints: [ProgressStreakCheckpoint]?
    var summaryScope: ProgressSummaryScopeKey?
    var seriesScope: ProgressScopeKey?
}

struct PersistedReviewScheduleServerBase: StudyProgressCache, Hashable, Sendable {
    var studyRevisions: [String: String] = [:]
    let scopeKey: ReviewScheduleScopeKey
    let serverBase: UserReviewSchedule
    let storedAt: String
    let requiresRefresh: Bool
    let changeTokens: [String: String]
    var hasValidatedLocalOverlay: Bool

    enum CodingKeys: String, CodingKey {
        case scopeKey
        case serverBase
        case storedAt
        case requiresRefresh
        case changeTokens = "acknowledgementTokens"
        case hasValidatedLocalOverlay
        case studyRevisions
    }

    init(
        scopeKey: ReviewScheduleScopeKey,
        serverBase: UserReviewSchedule,
        storedAt: String,
        requiresRefresh: Bool,
        changeTokens: [String: String],
        hasValidatedLocalOverlay: Bool = false
    ) {
        self.scopeKey = scopeKey
        self.serverBase = serverBase
        self.storedAt = storedAt
        self.requiresRefresh = requiresRefresh
        self.changeTokens = changeTokens
        self.hasValidatedLocalOverlay = hasValidatedLocalOverlay
    }

    init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            scopeKey: try container.decode(ReviewScheduleScopeKey.self, forKey: .scopeKey),
            serverBase: try container.decode(UserReviewSchedule.self, forKey: .serverBase),
            storedAt: try container.decode(String.self, forKey: .storedAt),
            requiresRefresh: try container.decodeIfPresent(Bool.self, forKey: .requiresRefresh) ?? false,
            changeTokens: try container.decodeIfPresent(
                [String: String].self, forKey: .changeTokens
            ) ?? [:],
            hasValidatedLocalOverlay: try container.decodeIfPresent(Bool.self, forKey: .hasValidatedLocalOverlay) ?? false
        )
        self.studyRevisions = try container.decode([String: String].self, forKey: .studyRevisions)
    }
}

struct PersistedProgressLeaderboardServerBase: StudyProgressCache, Hashable, Sendable {
    var studyRevisions: [String: String] = [:]
    let scopeKey: ProgressLeaderboardScopeKey
    let serverBase: UserProgressLeaderboard
    let storedAt: String
    var excludedReviewIds: Set<String>?

    func retainedExclusions(for leaderboard: UserProgressLeaderboard) -> Set<String>? {
        // The job publishes all windows atomically and can replace the same hourly snapshot ID.
        guard serverBase.windows.elementsEqual(leaderboard.windows, by: { old, new in
            old.windowKey == new.windowKey && old.snapshotId == new.snapshotId
                && old.asOfServerHour == new.asOfServerHour && old.snapshotGeneratedAt == new.snapshotGeneratedAt
                && old.viewer.publicProfileId == new.viewer.publicProfileId
                && old.viewer.qualifiedReviewCount == new.viewer.qualifiedReviewCount
        }) else { return nil }
        return excludedReviewIds
    }
}

extension LocalDatabase {
    // Read after obtaining the snapshot. A preload may predate a concurrent push.
    func undispatchedLeaderboardReviews(scopeKey: ProgressLeaderboardScopeKey) throws -> Set<String> {
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: scopeKey.linkedUserId)
        return Set(try core.query(
            sql: """
            SELECT o.entity_id FROM outbox o
            WHERE o.entity_type = 'study_action' AND o.operation_id = o.entity_id AND o.attempt_count = 0
              AND json_extract(o.payload_json, '$.ownerId') = ?
              AND json_extract(o.payload_json, '$.entry.payload.kind') = 'review_rating'
              AND json_extract(o.payload_json, '$.entry.payload.rating') > 0
              AND json_extract(o.payload_json, '$.dispatched') IS NOT 1
              AND NOT EXISTS (SELECT 1 FROM study_progress_dispatch d WHERE d.operation_id = o.operation_id)
              AND NOT EXISTS (SELECT 1 FROM study_progress_reviews p WHERE p.workspace_id = o.workspace_id
                  AND p.owner_id = json_extract(o.payload_json, '$.ownerId') AND p.action_id = o.entity_id)
            """, values: [.text(ownerId)]
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
    }
}

struct PersistedProgressStreakLeaderboardServerBase: StudyProgressCache, Hashable, Sendable {
    var studyRevisions: [String: String] = [:]
    let scopeKey: ProgressLeaderboardScopeKey
    let serverBase: UserProgressStreakLeaderboard
    let storedAt: String
}

private let progressSummaryServerBaseCacheUserDefaultsKeyPrefix: String = "progress-summary-server-base"
private let progressSeriesServerBaseCacheUserDefaultsKeyPrefix: String = "progress-series-server-base"
private let reviewScheduleServerBaseCacheUserDefaultsKeyPrefix: String = "progress-review-schedule-server-base"
private let legacyProgressLeaderboardServerBaseCacheUserDefaultsKeyPrefix: String = "progress-leaderboard-server-base"
private let progressLeaderboardServerBaseCacheUserDefaultsKeyPrefix: String = "progress-leaderboard-server-base-v2"
private let progressStreakLeaderboardServerBaseCacheUserDefaultsKeyPrefix: String = "progress-streak-leaderboard-server-base-v1"

@MainActor
extension FlashcardsStore {
    func progressPracticeHistoryOwnerId(for session: CloudLinkedSession) throws -> String {
        let database = try requireLocalDatabase(database: self.database)
        let scope = try database.reviewModeScope(workspaceId: session.workspaceId)
        guard scope.installationId == self.cloudSettings?.installationId,
              scope.ownerId == (try ReviewModeScope.linkedOwnerId(userId: session.userId)) else {
            throw CancellationError()
        }
        return try database.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope).practiceOwnerId
    }

    private func encodeProgressCache<Value: StudyProgressCache>(_ value: Value) throws -> Data {
        var record = value
        record.studyRevisions = self.progressStudyState.revisions
        return try self.encoder.encode(record)
    }

    private func decodeProgressCache<Value: StudyProgressCache>(_ type: Value.Type, from data: Data) throws -> Value? {
        let record = try self.decoder.decode(type, from: data)
        return record.studyRevisions == self.progressStudyState.revisions ? record : nil
    }

    private func privateProgressKey(_ key: String) throws -> String {
        guard let custom = try loadCloudServerOverride(userDefaults: self.userDefaults, decoder: self.decoder) else {
            return key
        }
        return "\(key)|\(custom.customOrigin)"
    }

    func persistProgressSummaryServerBase(serverBase: PersistedProgressSummaryServerBase) throws {
        let checkpoint = try ProgressStreakCheckpoint(report: serverBase)
        let data = try self.encodeProgressCache(serverBase)
        self.userDefaults.set(
            data,
            forKey: try self.privateProgressKey(progressSummaryServerBaseUserDefaultsKey(scopeKey: serverBase.scopeKey))
        )
        try self.persistConfirmedActivity(
            dates: checkpoint.dates, checkpoint: checkpoint, summaryScope: serverBase.scopeKey, seriesScope: nil,
            ownerId: serverBase.practiceHistoryOwnerId
        )
    }

    func persistProgressSeriesServerBase(serverBase: PersistedProgressSeriesServerBase) throws {
        let data = try self.encodeProgressCache(serverBase)
        self.userDefaults.set(
            data,
            forKey: try self.privateProgressKey(progressSeriesServerBaseUserDefaultsKey(scopeKey: serverBase.scopeKey))
        )
        try self.persistConfirmedActivity(
            dates: serverBase.serverBase.confirmedActivityDates, checkpoint: nil, summaryScope: nil,
            seriesScope: serverBase.scopeKey, ownerId: serverBase.practiceHistoryOwnerId
        )
    }

    private func confirmedActivityKey(ownerId: String) throws -> String {
        try self.privateProgressKey("progress-confirmed-activity|\(ownerId)")
    }

    func loadConfirmedActivity(ownerId: String) throws -> ProgressConfirmedActivity? {
        let key = try self.confirmedActivityKey(ownerId: ownerId)
        guard let data = self.userDefaults.data(forKey: key) else { return nil }
        do {
            guard let activity = try self.decodeProgressCache(ProgressConfirmedActivity.self, from: data) else { return nil }
            guard activity.practiceHistoryOwnerId == ownerId else { return nil }
            if let checkpoint = activity.checkpoint {
                try validateProgressSummaryStreakContract(summary: checkpoint.summary)
            }
            return activity
        } catch {
            self.removeProgressServerBaseCache(
                key: key, cacheKind: "confirmed_activity", reason: "decode_failed",
                expectedScopeKey: ownerId, actualScopeKey: nil, errorMessage: Flashcards.errorMessage(error: error)
            )
            return nil
        }
    }

    private func persistConfirmedActivity(
        dates: Set<String>, checkpoint: ProgressStreakCheckpoint?, summaryScope: ProgressSummaryScopeKey?,
        seriesScope: ProgressScopeKey?, ownerId: String?
    ) throws {
        guard let ownerId else { return }
        let cached = try self.loadConfirmedActivity(ownerId: ownerId)
        let prior = cached?.coverage == self.progressCancellationCoverage ? cached : nil
        let confirmed = dates.union(prior?.dates ?? [])
        var priorCheckpoints = prior?.priorCheckpoints ?? []
        if let checkpoint, let previous = prior?.checkpoint,
           previous.summary.lastReviewedOn != checkpoint.summary.lastReviewedOn
            || previous.summary.hasReviewedToday != checkpoint.summary.hasReviewedToday {
            priorCheckpoints.insert(previous, at: 0)
        }
        let activity = ProgressConfirmedActivity(
            coverage: self.progressCancellationCoverage,
            practiceHistoryOwnerId: ownerId, dates: Set(confirmed.sorted().suffix(recentProgressHistoryDayCount)),
            checkpoint: checkpoint ?? prior?.checkpoint, priorCheckpoints: Array(priorCheckpoints.prefix(4)),
            summaryScope: summaryScope ?? prior?.summaryScope, seriesScope: seriesScope ?? prior?.seriesScope
        )
        self.userDefaults.set(try self.encodeProgressCache(activity), forKey: try self.confirmedActivityKey(ownerId: ownerId))
    }

    func persistReviewScheduleServerBase(serverBase: PersistedReviewScheduleServerBase) throws {
        let data = try self.encodeProgressCache(serverBase)
        self.userDefaults.set(
            data,
            forKey: reviewScheduleServerBaseUserDefaultsKey(scopeKey: serverBase.scopeKey)
        )
    }

    func persistProgressLeaderboardServerBase(serverBase: PersistedProgressLeaderboardServerBase) throws {
        let data = try self.encodeProgressCache(serverBase)
        self.userDefaults.set(
            data,
            forKey: progressLeaderboardServerBaseUserDefaultsKey(scopeKey: serverBase.scopeKey)
        )
        self.removeLegacyProgressLeaderboardServerBase(scopeKey: serverBase.scopeKey)
    }

    func persistProgressStreakLeaderboardServerBase(
        serverBase: PersistedProgressStreakLeaderboardServerBase
    ) throws {
        let data = try self.encodeProgressCache(serverBase)
        self.userDefaults.set(
            data,
            forKey: progressStreakLeaderboardServerBaseUserDefaultsKey(scopeKey: serverBase.scopeKey)
        )
    }

    func removePersistedReviewScheduleServerBase(scopeKey: ReviewScheduleScopeKey) {
        self.userDefaults.removeObject(
            forKey: reviewScheduleServerBaseUserDefaultsKey(scopeKey: scopeKey)
        )
    }

    func removePersistedProgressLeaderboardServerBase(scopeKey: ProgressLeaderboardScopeKey) {
        self.userDefaults.removeObject(
            forKey: progressLeaderboardServerBaseUserDefaultsKey(scopeKey: scopeKey)
        )
        self.removeLegacyProgressLeaderboardServerBase(scopeKey: scopeKey)
    }

    func removePersistedProgressStreakLeaderboardServerBase(scopeKey: ProgressLeaderboardScopeKey) {
        self.userDefaults.removeObject(
            forKey: progressStreakLeaderboardServerBaseUserDefaultsKey(scopeKey: scopeKey)
        )
    }

    func loadPersistedProgressSummaryServerBase(
        scopeKey: ProgressSummaryScopeKey
    ) throws -> PersistedProgressSummaryServerBase? {
        let key = try self.privateProgressKey(progressSummaryServerBaseUserDefaultsKey(scopeKey: scopeKey))
        guard let data = self.userDefaults.data(forKey: key) else {
            return nil
        }

        do {
            guard let serverBase = try self.decodeProgressCache(PersistedProgressSummaryServerBase.self, from: data) else { return nil }
            guard serverBase.scopeKey == scopeKey else {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "summary",
                    reason: "scope_mismatch",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: nil
                )
                return nil
            }

            do {
                try validateProgressSummaryMetadata(
                    summary: serverBase.serverBase,
                    scopeKey: scopeKey
                )
            } catch {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "summary",
                    reason: "validation_failed",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: Flashcards.errorMessage(error: error)
                )
                return nil
            }

            return serverBase
        } catch {
            self.removeProgressServerBaseCache(
                key: key,
                cacheKind: "summary",
                reason: "decode_failed",
                expectedScopeKey: scopeKey.storageKey,
                actualScopeKey: nil,
                errorMessage: Flashcards.errorMessage(error: error)
            )
            return nil
        }
    }

    func loadPersistedProgressSeriesServerBase(scopeKey: ProgressScopeKey) throws -> PersistedProgressSeriesServerBase? {
        let key = try self.privateProgressKey(progressSeriesServerBaseUserDefaultsKey(scopeKey: scopeKey))
        guard let data = self.userDefaults.data(forKey: key) else {
            return nil
        }

        do {
            guard let serverBase = try self.decodeProgressCache(PersistedProgressSeriesServerBase.self, from: data) else { return nil }
            guard serverBase.scopeKey == scopeKey else {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "series",
                    reason: "scope_mismatch",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: nil
                )
                return nil
            }

            do {
                let timeZone = try progressTimeZone(identifier: scopeKey.timeZone)
                try validateProgressSeries(
                    series: serverBase.serverBase,
                    scopeKey: scopeKey,
                    calendar: makeProgressStoreCalendar(timeZone: timeZone)
                )
            } catch {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "series",
                    reason: "validation_failed",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: Flashcards.errorMessage(error: error)
                )
                return nil
            }

            return serverBase
        } catch {
            self.removeProgressServerBaseCache(
                key: key,
                cacheKind: "series",
                reason: "decode_failed",
                expectedScopeKey: scopeKey.storageKey,
                actualScopeKey: nil,
                errorMessage: Flashcards.errorMessage(error: error)
            )
            return nil
        }
    }

    func loadPersistedReviewScheduleServerBase(
        scopeKey: ReviewScheduleScopeKey
    ) -> PersistedReviewScheduleServerBase? {
        let key = reviewScheduleServerBaseUserDefaultsKey(scopeKey: scopeKey)
        guard let data = self.userDefaults.data(forKey: key) else {
            return nil
        }

        do {
            guard let serverBase = try self.decodeProgressCache(PersistedReviewScheduleServerBase.self, from: data) else { return nil }
            guard serverBase.scopeKey == scopeKey else {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "review_schedule",
                    reason: "scope_mismatch",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: nil
                )
                return nil
            }

            do {
                try validateReviewSchedule(
                    schedule: serverBase.serverBase,
                    scopeKey: scopeKey
                )
            } catch {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "review_schedule",
                    reason: "validation_failed",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: Flashcards.errorMessage(error: error)
                )
                return nil
            }

            return serverBase
        } catch {
            self.removeProgressServerBaseCache(
                key: key,
                cacheKind: "review_schedule",
                reason: "decode_failed",
                expectedScopeKey: scopeKey.storageKey,
                actualScopeKey: nil,
                errorMessage: Flashcards.errorMessage(error: error)
            )
            return nil
        }
    }

    func loadPersistedProgressLeaderboardServerBase(
        scopeKey: ProgressLeaderboardScopeKey
    ) -> PersistedProgressLeaderboardServerBase? {
        self.removeLegacyProgressLeaderboardServerBase(scopeKey: scopeKey)

        let key = progressLeaderboardServerBaseUserDefaultsKey(scopeKey: scopeKey)
        guard let data = self.userDefaults.data(forKey: key) else {
            return nil
        }

        do {
            guard let serverBase = try self.decodeProgressCache(PersistedProgressLeaderboardServerBase.self, from: data) else { return nil }
            guard serverBase.scopeKey == scopeKey else {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "leaderboard",
                    reason: "scope_mismatch",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: nil
                )
                return nil
            }

            do {
                try validateProgressLeaderboard(leaderboard: serverBase.serverBase)
            } catch {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "leaderboard",
                    reason: "validation_failed",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: Flashcards.errorMessage(error: error)
                )
                return nil
            }

            return serverBase
        } catch {
            self.removeProgressServerBaseCache(
                key: key,
                cacheKind: "leaderboard",
                reason: "decode_failed",
                expectedScopeKey: scopeKey.storageKey,
                actualScopeKey: nil,
                errorMessage: Flashcards.errorMessage(error: error)
            )
            return nil
        }
    }

    func loadPersistedProgressStreakLeaderboardServerBase(
        scopeKey: ProgressLeaderboardScopeKey
    ) -> PersistedProgressStreakLeaderboardServerBase? {
        let key = progressStreakLeaderboardServerBaseUserDefaultsKey(scopeKey: scopeKey)
        guard let data = self.userDefaults.data(forKey: key) else {
            return nil
        }

        do {
            guard let serverBase = try self.decodeProgressCache(PersistedProgressStreakLeaderboardServerBase.self, from: data) else { return nil }
            guard serverBase.scopeKey == scopeKey else {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "streak_leaderboard",
                    reason: "scope_mismatch",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: nil
                )
                return nil
            }

            do {
                try validateProgressStreakLeaderboard(leaderboard: serverBase.serverBase)
            } catch {
                self.removeProgressServerBaseCache(
                    key: key,
                    cacheKind: "streak_leaderboard",
                    reason: "validation_failed",
                    expectedScopeKey: scopeKey.storageKey,
                    actualScopeKey: serverBase.scopeKey.storageKey,
                    errorMessage: Flashcards.errorMessage(error: error)
                )
                return nil
            }

            return serverBase
        } catch {
            self.removeProgressServerBaseCache(
                key: key,
                cacheKind: "streak_leaderboard",
                reason: "decode_failed",
                expectedScopeKey: scopeKey.storageKey,
                actualScopeKey: nil,
                errorMessage: Flashcards.errorMessage(error: error)
            )
            return nil
        }
    }

    private func removeLegacyProgressLeaderboardServerBase(scopeKey: ProgressLeaderboardScopeKey) {
        self.userDefaults.removeObject(
            forKey: legacyProgressLeaderboardServerBaseUserDefaultsKey(scopeKey: scopeKey)
        )
    }

    private func removeProgressServerBaseCache(
        key: String,
        cacheKind: String,
        reason: String,
        expectedScopeKey: String,
        actualScopeKey: String?,
        errorMessage: String?
    ) {
        FlashcardsObservability.captureWarning(
            .progressCacheRemoved(
                ProgressCacheRemovedWarning(
                    scope: IOSObservationScope(
                        feature: .progress,
                        userId: nil,
                        workspaceId: nil,
                        requestId: nil,
                        clientRequestId: nil,
                        sessionId: nil,
                        runId: nil,
                        cloudState: nil,
                        configurationMode: nil
                    ),
                    cacheKind: cacheKind,
                    key: key,
                    reason: reason,
                    expectedScopeKey: expectedScopeKey,
                    actualScopeKey: actualScopeKey,
                    errorSummary: errorMessage
                )
            )
        )
        self.userDefaults.removeObject(forKey: key)
    }
}

private func progressSummaryServerBaseUserDefaultsKey(scopeKey: ProgressSummaryScopeKey) -> String {
    "\(progressSummaryServerBaseCacheUserDefaultsKeyPrefix)|\(scopeKey.storageKey)"
}

private func progressSeriesServerBaseUserDefaultsKey(scopeKey: ProgressScopeKey) -> String {
    "\(progressSeriesServerBaseCacheUserDefaultsKeyPrefix)|\(scopeKey.storageKey)"
}

private func reviewScheduleServerBaseUserDefaultsKey(scopeKey: ReviewScheduleScopeKey) -> String {
    "\(reviewScheduleServerBaseCacheUserDefaultsKeyPrefix)|\(scopeKey.storageKey)"
}

private func progressLeaderboardServerBaseUserDefaultsKey(scopeKey: ProgressLeaderboardScopeKey) -> String {
    "\(progressLeaderboardServerBaseCacheUserDefaultsKeyPrefix)|\(scopeKey.storageKey)"
}

private func progressStreakLeaderboardServerBaseUserDefaultsKey(scopeKey: ProgressLeaderboardScopeKey) -> String {
    "\(progressStreakLeaderboardServerBaseCacheUserDefaultsKeyPrefix)|\(scopeKey.storageKey)"
}

private func legacyProgressLeaderboardServerBaseUserDefaultsKey(scopeKey: ProgressLeaderboardScopeKey) -> String {
    "\(legacyProgressLeaderboardServerBaseCacheUserDefaultsKeyPrefix)|\(scopeKey.storageKey)"
}
