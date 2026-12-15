import Foundation

private let progressRefreshHTTPMethod: String = "GET"
private let progressRefreshStage: String = "server_base_refresh"
private let progressSummaryRefreshEndpointPath: String = "/me/progress/summary"
private let progressSeriesRefreshEndpointPath: String = "/me/progress/series"
private let progressReviewScheduleRefreshEndpointPath: String = "/me/progress/review-schedule"
private let progressLeaderboardRefreshEndpointPath: String = "/me/progress/leaderboard"
private let progressStreakLeaderboardRefreshEndpointPath: String = "/me/progress/leaderboards/streak"

enum ProgressPostSyncContext {
    @TaskLocal static var generation: UUID?
}

@MainActor
extension FlashcardsStore {
    var isCurrentProgressPostSyncContext: Bool {
        guard let generation = ProgressPostSyncContext.generation else {
            return true
        }
        return Task.isCancelled == false && self.cloudRuntime.isCurrentSyncGeneration(generation)
    }

    private func withProgressCloudSession<Result>(
        linkedSession: CloudLinkedSession,
        operation: @MainActor (CloudLinkedSession) async throws -> Result
    ) async throws -> Result {
        if let generation = ProgressPostSyncContext.generation {
            return try await self.withCurrentCloudSession(
                linkedSession: linkedSession,
                syncGeneration: generation,
                operation: operation
            )
        }
        return try await self.withCloudSessionPreservingStableContext(linkedSession: linkedSession, operation: operation)
    }

    func shouldPresentProgressRefreshTechnicalError(error: Error) -> Bool {
        if isRequestCancellationError(error: error) {
            return false
        }

        if self.isCloudSyncBlocked {
            return false
        }

        if isSilentlyIgnorableNetworkTransportFailure(error: error) {
            return false
        }

        return true
    }

    private func presentProgressRefreshTechnicalError(
        error: Error,
        refreshKind: String,
        endpointPath: String,
        method: String,
        linkedSession: CloudLinkedSession
    ) {
        guard self.shouldPresentProgressRefreshTechnicalError(error: error) else {
            return
        }

        let scope: IOSObservationScope = IOSObservationScope(
            feature: .progress,
            userId: linkedSession.userId,
            workspaceId: linkedSession.workspaceId,
            requestId: nil,
            clientRequestId: nil,
            sessionId: nil,
            runId: nil,
            cloudState: self.cloudSettings?.cloudState,
            configurationMode: linkedSession.configurationMode
        )
        let transportDiagnostics: IOSNetworkTransportDiagnostics = makeIOSNetworkTransportDiagnostics(
            error: error,
            httpMethod: method,
            endpointPath: endpointPath,
            apiBaseUrl: linkedSession.apiBaseUrl
        )
        FlashcardsObservability.captureSilentFailure(
            error: error,
            scope: scope,
            action: refreshKind,
            stage: progressRefreshStage,
            statusCode: nil,
            backendCode: nil,
            requestId: nil,
            transportDiagnostics: transportDiagnostics
        )
        self.presentTechnicalError(markTechnicalErrorObserved(error: error))
    }

    func refreshProgressSummaryServerBase(
        scopeKey: ProgressSummaryScopeKey,
        linkedSession: CloudLinkedSession
    ) async {
        guard self.isCurrentProgressPostSyncContext else {
            return
        }
        let refreshToken = self.progressSummaryRefreshToken
        if self.progressActiveSummaryRefreshScopeKey == scopeKey,
           self.progressActiveSummaryRefreshToken == refreshToken {
            return
        }

        self.progressActiveSummaryRefreshScopeKey = scopeKey
        self.progressActiveSummaryRefreshToken = refreshToken
        self.isProgressSummaryRefreshing = true
        self.updateProgressRefreshingState()
        self.beginProgressSummaryRefreshErrorScope()

        defer {
            if self.progressActiveSummaryRefreshScopeKey == scopeKey,
               self.progressActiveSummaryRefreshToken == refreshToken {
                self.progressActiveSummaryRefreshScopeKey = nil
                self.progressActiveSummaryRefreshToken = nil
                self.isProgressSummaryRefreshing = false
                self.updateProgressRefreshingState()
            }
        }

        do {
            let practiceHistoryOwnerId = try self.progressPracticeHistoryOwnerId(for: linkedSession)
            let serverBase = try await self.loadProgressSummaryServerBaseWithSessionRecovery(
                scopeKey: scopeKey,
                linkedSession: linkedSession
            )

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressSummaryRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            let persistedServerBase = PersistedProgressSummaryServerBase(
                scopeKey: scopeKey,
                serverBase: serverBase,
                storedAt: nowIsoTimestamp(),
                practiceHistoryOwnerId: practiceHistoryOwnerId
            )
            try self.persistProgressSummaryServerBase(serverBase: persistedServerBase)
            self.progressSummaryServerBaseCache = persistedServerBase
            self.progressSummaryInvalidatedScopeKeys.remove(scopeKey)
            self.clearProgressSummaryRefreshErrorMessage()

            guard let observedScopeKey = self.progressObservedScopeKey,
                  progressSummaryScopeKey(seriesScopeKey: observedScopeKey) == scopeKey else {
                return
            }

            try self.publishReviewProgressBadgeAndWidgetProgressState(scopeKey: observedScopeKey)
            guard self.progressSnapshot != nil,
                  self.progressSeriesInvalidatedScopeKeys.contains(observedScopeKey) == false else {
                return
            }

            try self.publishProgressSnapshot(scopeKey: observedScopeKey)
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressSummaryRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            if self.isNonCriticalProgressRefreshTransportFailure(error: error) {
                return
            }

            self.presentProgressRefreshTechnicalError(
                error: error,
                refreshKind: "progress_summary_refresh_failed",
                endpointPath: progressSummaryRefreshEndpointPath,
                method: progressRefreshHTTPMethod,
                linkedSession: linkedSession
            )
            self.replaceProgressSummaryRefreshErrorMessage(
                message: localizedProgressSummaryRefreshErrorMessage()
            )
        }
    }

    func refreshProgressSeriesServerBase(
        scopeKey: ProgressScopeKey,
        linkedSession: CloudLinkedSession
    ) async {
        guard self.isCurrentProgressPostSyncContext else {
            return
        }
        let refreshToken = self.progressSeriesRefreshToken
        if self.progressActiveSeriesRefreshScopeKey == scopeKey,
           self.progressActiveSeriesRefreshToken == refreshToken {
            return
        }

        self.progressActiveSeriesRefreshScopeKey = scopeKey
        self.progressActiveSeriesRefreshToken = refreshToken
        self.isProgressSeriesRefreshing = true
        self.updateProgressRefreshingState()
        self.beginProgressSeriesRefreshErrorScope()

        defer {
            if self.progressActiveSeriesRefreshScopeKey == scopeKey,
               self.progressActiveSeriesRefreshToken == refreshToken {
                self.progressActiveSeriesRefreshScopeKey = nil
                self.progressActiveSeriesRefreshToken = nil
                self.isProgressSeriesRefreshing = false
                self.updateProgressRefreshingState()
            }
        }

        do {
            let practiceHistoryOwnerId = try self.progressPracticeHistoryOwnerId(for: linkedSession)
            let serverBase = try await self.loadProgressSeriesServerBaseWithSessionRecovery(
                scopeKey: scopeKey,
                linkedSession: linkedSession
            )

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressSeriesRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            let persistedServerBase = PersistedProgressSeriesServerBase(
                scopeKey: scopeKey,
                serverBase: serverBase,
                storedAt: nowIsoTimestamp(),
                practiceHistoryOwnerId: practiceHistoryOwnerId
            )
            try self.persistProgressSeriesServerBase(serverBase: persistedServerBase)
            self.progressSeriesServerBaseCache = persistedServerBase
            self.progressSeriesInvalidatedScopeKeys.remove(scopeKey)
            self.clearProgressSeriesRefreshErrorMessage()
            try self.publishProgressSnapshot(scopeKey: scopeKey)
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressSeriesRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            if self.isNonCriticalProgressRefreshTransportFailure(error: error) {
                return
            }

            self.presentProgressRefreshTechnicalError(
                error: error,
                refreshKind: "progress_series_refresh_failed",
                endpointPath: progressSeriesRefreshEndpointPath,
                method: progressRefreshHTTPMethod,
                linkedSession: linkedSession
            )
            self.replaceProgressSeriesRefreshErrorMessage(
                message: localizedProgressSeriesRefreshErrorMessage()
            )
        }
    }

    func refreshProgressReviewScheduleServerBase(
        scopeKey: ReviewScheduleScopeKey,
        linkedSession: CloudLinkedSession
    ) async {
        guard self.isCurrentProgressPostSyncContext else {
            return
        }
        let refreshToken = self.progressReviewScheduleRefreshToken
        if self.progressActiveReviewScheduleRefreshScopeKey == scopeKey,
           self.progressActiveReviewScheduleRefreshToken == refreshToken {
            return
        }

        self.progressActiveReviewScheduleRefreshScopeKey = scopeKey
        self.progressActiveReviewScheduleRefreshToken = refreshToken
        self.isProgressReviewScheduleRefreshing = true
        self.updateProgressRefreshingState()
        self.beginProgressReviewScheduleRefreshErrorScope()

        defer {
            if self.progressActiveReviewScheduleRefreshScopeKey == scopeKey,
               self.progressActiveReviewScheduleRefreshToken == refreshToken {
                self.progressActiveReviewScheduleRefreshScopeKey = nil
                self.progressActiveReviewScheduleRefreshToken = nil
                self.isProgressReviewScheduleRefreshing = false
                self.updateProgressRefreshingState()
            }
        }

        do {
            let database = try requireLocalDatabase(database: self.database)
            let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
            let changeTokens = try database.workspaceSyncStateStore.loadReviewScheduleChangeTokens(
                workspaceIds: workspaceIds
            )
            let serverBase = try await self.loadProgressReviewScheduleServerBaseWithSessionRecovery(
                scopeKey: scopeKey,
                linkedSession: linkedSession
            )

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressReviewScheduleRefresh(scopeKey: scopeKey, refreshToken: refreshToken),
                  self.database === database,
                  try self.loadCanonicalProgressWorkspaceIds(database: database) == workspaceIds,
                  try self.acceptFreshProgressReviewScheduleServerBase(
                      scopeKey: scopeKey,
                      serverBaseSchedule: serverBase,
                      storedAt: nowIsoTimestamp(),
                      database: database,
                      workspaceIds: workspaceIds,
                      changeTokens: changeTokens
                  ) else {
                return
            }
            self.clearProgressReviewScheduleRefreshErrorMessage()

            guard let observedScopeKey = self.progressObservedScopeKey,
                  reviewScheduleScopeKey(seriesScopeKey: observedScopeKey) == scopeKey else {
                return
            }

            self.publishReviewScheduleSnapshotIsolatingErrors(scopeKey: scopeKey)
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressReviewScheduleRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            if self.isNonCriticalProgressRefreshTransportFailure(error: error) {
                return
            }

            self.presentProgressRefreshTechnicalError(
                error: error,
                refreshKind: "progress_review_schedule_refresh_failed",
                endpointPath: progressReviewScheduleRefreshEndpointPath,
                method: progressRefreshHTTPMethod,
                linkedSession: linkedSession
            )
            self.replaceProgressReviewScheduleRefreshErrorMessage(
                message: localizedProgressReviewScheduleRefreshErrorMessage()
            )
        }
    }

    func refreshProgressLeaderboardServerBase(
        scopeKey: ProgressLeaderboardScopeKey,
        linkedSession: CloudLinkedSession
    ) async {
        guard self.isCurrentProgressPostSyncContext else {
            return
        }
        let refreshToken = self.progressLeaderboardRefreshToken
        if self.progressActiveLeaderboardRefreshScopeKey == scopeKey,
           self.progressActiveLeaderboardRefreshToken == refreshToken {
            return
        }

        self.progressActiveLeaderboardRefreshScopeKey = scopeKey
        self.progressActiveLeaderboardRefreshToken = refreshToken
        self.isProgressLeaderboardRefreshing = true
        self.updateProgressRefreshingState()
        self.beginProgressLeaderboardRefreshErrorScope()

        defer {
            if self.progressActiveLeaderboardRefreshScopeKey == scopeKey,
               self.progressActiveLeaderboardRefreshToken == refreshToken {
                self.progressActiveLeaderboardRefreshScopeKey = nil
                self.progressActiveLeaderboardRefreshToken = nil
                self.isProgressLeaderboardRefreshing = false
                self.updateProgressRefreshingState()
            }
        }

        do {
            let serverBase = try await self.loadProgressLeaderboardServerBaseWithSessionRecovery(
                linkedSession: linkedSession
            )

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressLeaderboardRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            let persistedServerBase = PersistedProgressLeaderboardServerBase(
                scopeKey: scopeKey,
                serverBase: serverBase,
                storedAt: nowIsoTimestamp()
            )
            try self.persistProgressLeaderboardServerBase(serverBase: persistedServerBase)
            self.progressLeaderboardServerBaseCache = persistedServerBase
            self.progressLeaderboardInvalidatedScopeKeys.remove(scopeKey)
            self.clearProgressLeaderboardRefreshErrorMessage()

            guard let observedScopeKey = self.progressObservedScopeKey,
                  self.currentProgressLeaderboardScopeKey(seriesScopeKey: observedScopeKey) == scopeKey else {
                return
            }

            self.publishProgressLeaderboardSnapshotIsolatingErrors(scopeKey: scopeKey, now: Date())
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressLeaderboardRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            if self.isNonCriticalProgressRefreshTransportFailure(error: error) {
                return
            }

            self.presentProgressRefreshTechnicalError(
                error: error,
                refreshKind: "progress_leaderboard_refresh_failed",
                endpointPath: progressLeaderboardRefreshEndpointPath,
                method: progressRefreshHTTPMethod,
                linkedSession: linkedSession
            )
            self.replaceProgressLeaderboardRefreshErrorMessage(
                message: localizedProgressLeaderboardRefreshErrorMessage()
            )
        }
    }

    func refreshProgressStreakLeaderboardServerBase(
        scopeKey: ProgressLeaderboardScopeKey,
        linkedSession: CloudLinkedSession
    ) async {
        guard self.isCurrentProgressPostSyncContext else {
            return
        }
        let refreshToken = self.progressStreakLeaderboardRefreshToken
        if self.progressActiveStreakLeaderboardRefreshScopeKey == scopeKey,
           self.progressActiveStreakLeaderboardRefreshToken == refreshToken {
            return
        }

        self.progressActiveStreakLeaderboardRefreshScopeKey = scopeKey
        self.progressActiveStreakLeaderboardRefreshToken = refreshToken
        self.isProgressStreakLeaderboardRefreshing = true
        self.updateProgressRefreshingState()
        self.beginProgressStreakLeaderboardRefreshErrorScope()

        defer {
            if self.progressActiveStreakLeaderboardRefreshScopeKey == scopeKey,
               self.progressActiveStreakLeaderboardRefreshToken == refreshToken {
                self.progressActiveStreakLeaderboardRefreshScopeKey = nil
                self.progressActiveStreakLeaderboardRefreshToken = nil
                self.isProgressStreakLeaderboardRefreshing = false
                self.updateProgressRefreshingState()
            }
        }

        do {
            let serverBase = try await self.loadProgressStreakLeaderboardServerBaseWithSessionRecovery(
                linkedSession: linkedSession
            )

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressStreakLeaderboardRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            let persistedServerBase = PersistedProgressStreakLeaderboardServerBase(
                scopeKey: scopeKey,
                serverBase: serverBase,
                storedAt: nowIsoTimestamp()
            )
            try self.persistProgressStreakLeaderboardServerBase(serverBase: persistedServerBase)
            self.progressStreakLeaderboardServerBaseCache = persistedServerBase
            self.progressStreakLeaderboardInvalidatedScopeKeys.remove(scopeKey)
            self.clearProgressStreakLeaderboardRefreshErrorMessage()

            guard let observedScopeKey = self.progressObservedScopeKey,
                  self.currentProgressLeaderboardScopeKey(seriesScopeKey: observedScopeKey) == scopeKey else {
                return
            }

            self.publishProgressStreakLeaderboardSnapshotIsolatingErrors(
                scopeKey: scopeKey,
                seriesScopeKey: observedScopeKey,
                now: Date()
            )
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            guard self.isCurrentProgressPostSyncContext,
                  self.isCurrentProgressStreakLeaderboardRefresh(scopeKey: scopeKey, refreshToken: refreshToken) else {
                return
            }

            if self.isNonCriticalProgressRefreshTransportFailure(error: error) {
                return
            }

            self.presentProgressRefreshTechnicalError(
                error: error,
                refreshKind: "progress_streak_leaderboard_refresh_failed",
                endpointPath: progressStreakLeaderboardRefreshEndpointPath,
                method: progressRefreshHTTPMethod,
                linkedSession: linkedSession
            )
            self.replaceProgressStreakLeaderboardRefreshErrorMessage(
                message: localizedProgressStreakLeaderboardRefreshErrorMessage()
            )
        }
    }

    func shouldRefreshProgressSummary(scopeKey: ProgressSummaryScopeKey) -> Bool {
        guard self.progressSummaryServerBaseCache?.scopeKey == scopeKey else {
            return true
        }

        return self.progressSummaryInvalidatedScopeKeys.contains(scopeKey)
    }

    func shouldRefreshProgressSeries(scopeKey: ProgressScopeKey) -> Bool {
        guard self.progressSeriesServerBaseCache?.scopeKey == scopeKey else {
            return true
        }

        return self.progressSeriesInvalidatedScopeKeys.contains(scopeKey)
    }

    func shouldRefreshProgressReviewSchedule(scopeKey: ReviewScheduleScopeKey) -> Bool {
        guard let cachedServerBase = self.progressReviewScheduleServerBaseCache,
              cachedServerBase.scopeKey == scopeKey else {
            return true
        }

        if self.progressReviewScheduleInvalidatedScopeKeys.contains(scopeKey) {
            return true
        }
        if cachedServerBase.requiresRefresh {
            return true
        }
        if let reviewScheduleSnapshot = self.reviewScheduleSnapshot,
           reviewScheduleSnapshot.scopeKey == scopeKey,
           reviewScheduleSnapshot.sourceState == .serverBaseWithPendingLocalOverlay {
            return true
        }

        return false
    }

    /// The leaderboard is fetched only for linked accounts; guests and disconnected
    /// users render the sign-in placeholder locally without a request. Cached
    /// payloads are reused until their server-provided nextRefreshAfter passes.
    func shouldRefreshProgressLeaderboard(
        scopeKey: ProgressLeaderboardScopeKey,
        now: Date
    ) -> Bool {
        guard scopeKey.cloudState == .linked else {
            return false
        }
        guard let cachedServerBase = self.progressLeaderboardServerBaseCache,
              cachedServerBase.scopeKey == scopeKey else {
            return true
        }
        if self.progressLeaderboardInvalidatedScopeKeys.contains(scopeKey) {
            return true
        }

        return progressLeaderboardRequiresScheduledRefresh(
            leaderboard: cachedServerBase.serverBase,
            now: now
        )
    }

    func shouldRefreshProgressStreakLeaderboard(
        scopeKey: ProgressLeaderboardScopeKey,
        now: Date
    ) -> Bool {
        guard scopeKey.cloudState == .linked else {
            return false
        }
        guard let cachedServerBase = self.progressStreakLeaderboardServerBaseCache,
              cachedServerBase.scopeKey == scopeKey else {
            return true
        }
        if self.progressStreakLeaderboardInvalidatedScopeKeys.contains(scopeKey) {
            return true
        }

        return progressStreakLeaderboardRequiresScheduledRefresh(
            leaderboard: cachedServerBase.serverBase,
            now: now
        )
    }

    func activeProgressCloudSession(scopeKey: ProgressScopeKey) -> CloudLinkedSession? {
        guard let cloudSettings = self.cloudSettings else {
            return nil
        }

        switch cloudSettings.cloudState {
        case .linked, .guest:
            break
        case .disconnected, .linkingReady:
            return nil
        }

        guard let activeSession = self.cloudRuntime.activeCloudSession() else {
            return nil
        }

        if let linkedUserId = scopeKey.linkedUserId, activeSession.userId != linkedUserId {
            return nil
        }

        return activeSession
    }

    func progressCloudSession(scopeKey: ProgressScopeKey) async throws -> CloudLinkedSession? {
        guard let activeSession = self.activeProgressCloudSession(scopeKey: scopeKey) else {
            return nil
        }

        return try await self.withProgressCloudSession(linkedSession: activeSession) { session in
            session
        }
    }

    func invalidateProgress(
        scopeKey: ProgressScopeKey,
        summaryScopeKey: ProgressSummaryScopeKey
    ) {
        let scheduleScopeKey = reviewScheduleScopeKey(seriesScopeKey: scopeKey)
        self.invalidateProgressSummaryAndSeries(scopeKey: scopeKey, summaryScopeKey: summaryScopeKey)
        self.invalidateProgressReviewSchedule(scopeKey: scheduleScopeKey)
        self.invalidateProgressLeaderboard(
            scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
        )
        self.invalidateProgressStreakLeaderboard(
            scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
        )
    }

    func invalidateProgressSummaryAndSeries(
        scopeKey: ProgressScopeKey,
        summaryScopeKey: ProgressSummaryScopeKey
    ) {
        self.progressSummaryInvalidatedScopeKeys.insert(summaryScopeKey)
        self.progressSeriesInvalidatedScopeKeys.insert(scopeKey)
        self.progressSummaryRefreshToken += 1
        self.progressSeriesRefreshToken += 1
        self.progressActiveSummaryRefreshScopeKey = nil
        self.progressActiveSeriesRefreshScopeKey = nil
        self.progressActiveSummaryRefreshToken = nil
        self.progressActiveSeriesRefreshToken = nil
        self.isProgressSummaryRefreshing = false
        self.isProgressSeriesRefreshing = false
        self.updateProgressRefreshingState()
    }

    func invalidateProgressReviewSchedule(scopeKey: ReviewScheduleScopeKey) {
        self.progressReviewScheduleInvalidatedScopeKeys.insert(scopeKey)
        self.removePersistedReviewScheduleServerBase(scopeKey: scopeKey)
        if self.progressReviewScheduleServerBaseCache?.scopeKey == scopeKey {
            self.progressReviewScheduleServerBaseCache = nil
        }
        self.supersedeProgressReviewScheduleRefresh()
    }

    func invalidateProgressLeaderboard(scopeKey: ProgressLeaderboardScopeKey) {
        // Keep the persisted payload so an offline manual refresh still renders the
        // cached leaderboard; the invalidation only forces the next online refetch.
        self.progressLeaderboardInvalidatedScopeKeys.insert(scopeKey)
        self.progressLeaderboardRefreshToken += 1
        self.progressActiveLeaderboardRefreshScopeKey = nil
        self.progressActiveLeaderboardRefreshToken = nil
        self.isProgressLeaderboardRefreshing = false
        self.updateProgressRefreshingState()
    }

    func invalidateProgressStreakLeaderboard(scopeKey: ProgressLeaderboardScopeKey) {
        // Keep the persisted payload so an offline manual refresh still renders the
        // cached leaderboard; the invalidation only forces the next online refetch.
        self.progressStreakLeaderboardInvalidatedScopeKeys.insert(scopeKey)
        self.progressStreakLeaderboardRefreshToken += 1
        self.progressActiveStreakLeaderboardRefreshScopeKey = nil
        self.progressActiveStreakLeaderboardRefreshToken = nil
        self.isProgressStreakLeaderboardRefreshing = false
        self.updateProgressRefreshingState()
    }

    func markProgressReviewSchedulePendingLocalOverlay(scopeKey: ReviewScheduleScopeKey) throws {
        self.progressReviewScheduleInvalidatedScopeKeys.insert(scopeKey)
        if let cachedServerBase = self.progressReviewScheduleServerBaseCache,
           cachedServerBase.scopeKey == scopeKey {
            let dirtyServerBase = PersistedReviewScheduleServerBase(
                scopeKey: cachedServerBase.scopeKey,
                serverBase: cachedServerBase.serverBase,
                storedAt: cachedServerBase.storedAt,
                requiresRefresh: true,
                changeTokens: cachedServerBase.changeTokens,
                hasValidatedLocalOverlay: cachedServerBase.hasValidatedLocalOverlay
            )
            try self.persistReviewScheduleServerBase(serverBase: dirtyServerBase)
            self.progressReviewScheduleServerBaseCache = dirtyServerBase
        }
        self.supersedeProgressReviewScheduleRefresh()
    }

    func supersedeProgressReviewScheduleRefresh() {
        self.progressReviewScheduleRefreshToken += 1
        self.progressActiveReviewScheduleRefreshScopeKey = nil
        self.progressActiveReviewScheduleRefreshToken = nil
        self.isProgressReviewScheduleRefreshing = false
        self.updateProgressRefreshingState()
    }

    func updateProgressRefreshingState() {
        let isRefreshing = self.isProgressSummaryRefreshing
            || self.isProgressSeriesRefreshing
            || self.isProgressReviewScheduleRefreshing
            || self.isProgressLeaderboardRefreshing
            || self.isProgressStreakLeaderboardRefreshing
        if self.isProgressRefreshing != isRefreshing {
            self.isProgressRefreshing = isRefreshing
        }
    }

    private func loadProgressSummaryServerBase(
        scopeKey: ProgressSummaryScopeKey,
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressSummary {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let summary = try await cloudSyncService.loadProgressSummary(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorizationHeaderValue,
            timeZone: scopeKey.timeZone
        )
        try validateProgressSummaryMetadata(summary: summary, scopeKey: scopeKey)
        return summary
    }

    private func loadProgressSummaryServerBaseWithSessionRecovery(
        scopeKey: ProgressSummaryScopeKey,
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressSummary {
        try await self.withProgressCloudSession(linkedSession: linkedSession) { refreshedSession in
            try await self.loadProgressSummaryServerBase(
                scopeKey: scopeKey,
                linkedSession: refreshedSession
            )
        }
    }

    private func loadProgressSeriesServerBase(
        scopeKey: ProgressScopeKey,
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressSeries {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let series = try await cloudSyncService.loadProgressSeries(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorizationHeaderValue,
            timeZone: scopeKey.timeZone,
            from: scopeKey.from,
            to: scopeKey.to
        )
        let timeZone = try progressTimeZone(identifier: scopeKey.timeZone)
        try validateProgressSeries(
            series: series,
            scopeKey: scopeKey,
            calendar: makeProgressStoreCalendar(timeZone: timeZone)
        )
        return series
    }

    private func loadProgressSeriesServerBaseWithSessionRecovery(
        scopeKey: ProgressScopeKey,
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressSeries {
        try await self.withProgressCloudSession(linkedSession: linkedSession) { refreshedSession in
            try await self.loadProgressSeriesServerBase(
                scopeKey: scopeKey,
                linkedSession: refreshedSession
            )
        }
    }

    private func loadProgressReviewScheduleServerBase(
        scopeKey: ReviewScheduleScopeKey,
        linkedSession: CloudLinkedSession
    ) async throws -> UserReviewSchedule {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let schedule = try await cloudSyncService.loadProgressReviewSchedule(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorizationHeaderValue,
            timeZone: scopeKey.timeZone
        )
        try validateReviewSchedule(
            schedule: schedule,
            scopeKey: scopeKey
        )
        return schedule
    }

    private func loadProgressReviewScheduleServerBaseWithSessionRecovery(
        scopeKey: ReviewScheduleScopeKey,
        linkedSession: CloudLinkedSession
    ) async throws -> UserReviewSchedule {
        try await self.withProgressCloudSession(linkedSession: linkedSession) { refreshedSession in
            try await self.loadProgressReviewScheduleServerBase(
                scopeKey: scopeKey,
                linkedSession: refreshedSession
            )
        }
    }

    private func loadProgressLeaderboardServerBase(
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressLeaderboard {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let leaderboard = try await cloudSyncService.loadProgressLeaderboard(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorizationHeaderValue
        )
        try validateProgressLeaderboard(leaderboard: leaderboard)
        return leaderboard
    }

    private func loadProgressLeaderboardServerBaseWithSessionRecovery(
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressLeaderboard {
        try await self.withProgressCloudSession(linkedSession: linkedSession) { refreshedSession in
            try await self.loadProgressLeaderboardServerBase(linkedSession: refreshedSession)
        }
    }

    private func loadProgressStreakLeaderboardServerBase(
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressStreakLeaderboard {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let leaderboard = try await cloudSyncService.loadProgressStreakLeaderboard(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorizationHeaderValue
        )
        try validateProgressStreakLeaderboard(leaderboard: leaderboard)
        return leaderboard
    }

    private func loadProgressStreakLeaderboardServerBaseWithSessionRecovery(
        linkedSession: CloudLinkedSession
    ) async throws -> UserProgressStreakLeaderboard {
        try await self.withProgressCloudSession(linkedSession: linkedSession) { refreshedSession in
            try await self.loadProgressStreakLeaderboardServerBase(linkedSession: refreshedSession)
        }
    }

    private func isCurrentProgressSummaryRefresh(
        scopeKey: ProgressSummaryScopeKey,
        refreshToken: Int
    ) -> Bool {
        self.progressActiveSummaryRefreshScopeKey == scopeKey
            && self.progressActiveSummaryRefreshToken == refreshToken
            && self.progressSummaryRefreshToken == refreshToken
    }

    private func isCurrentProgressSeriesRefresh(
        scopeKey: ProgressScopeKey,
        refreshToken: Int
    ) -> Bool {
        self.progressActiveSeriesRefreshScopeKey == scopeKey
            && self.progressActiveSeriesRefreshToken == refreshToken
            && self.progressSeriesRefreshToken == refreshToken
    }

    private func isCurrentProgressReviewScheduleRefresh(
        scopeKey: ReviewScheduleScopeKey,
        refreshToken: Int
    ) -> Bool {
        self.progressActiveReviewScheduleRefreshScopeKey == scopeKey
            && self.progressActiveReviewScheduleRefreshToken == refreshToken
            && self.progressReviewScheduleRefreshToken == refreshToken
    }

    private func isCurrentProgressLeaderboardRefresh(
        scopeKey: ProgressLeaderboardScopeKey,
        refreshToken: Int
    ) -> Bool {
        self.progressActiveLeaderboardRefreshScopeKey == scopeKey
            && self.progressActiveLeaderboardRefreshToken == refreshToken
            && self.progressLeaderboardRefreshToken == refreshToken
    }

    private func isCurrentProgressStreakLeaderboardRefresh(
        scopeKey: ProgressLeaderboardScopeKey,
        refreshToken: Int
    ) -> Bool {
        self.progressActiveStreakLeaderboardRefreshScopeKey == scopeKey
            && self.progressActiveStreakLeaderboardRefreshToken == refreshToken
            && self.progressStreakLeaderboardRefreshToken == refreshToken
    }

    func isNonCriticalProgressRefreshTransportFailure(error: Error) -> Bool {
        isRetryableNetworkTransportFailure(error: error)
    }
}
