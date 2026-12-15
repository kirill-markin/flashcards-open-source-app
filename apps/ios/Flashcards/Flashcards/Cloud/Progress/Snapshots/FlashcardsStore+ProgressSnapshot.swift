import Foundation

@MainActor
extension FlashcardsStore {
    private struct ProgressSummaryRenderInputs {
        let scopeKey: ProgressSummaryScopeKey
        let localFallbackSummary: ProgressSummary
        let mergedActiveReviewDates: Set<String>
        let pendingLocalOverlayState: ProgressPendingLocalOverlayState
    }

    func prepareProgressScope(now: Date) throws -> ProgressScopeKey {
        let scopeKey = try self.currentProgressScopeKey(now: now)
        let previousScopeKey = self.progressObservedScopeKey

        let changedServer = self.progressReviewedAtClientCache.map { $0.key.serverRevision != self.cloudServerIdentityRevision } ?? false
        if previousScopeKey != scopeKey || changedServer {
            let summaryBase = try self.loadPersistedProgressSummaryServerBase(
                scopeKey: progressSummaryScopeKey(seriesScopeKey: scopeKey)
            )
            let seriesBase = try self.loadPersistedProgressSeriesServerBase(scopeKey: scopeKey)
            self.progressObservedScopeKey = scopeKey
            self.progressReviewedAtClientRevision += 1
            self.progressReviewScheduleLocalRevision += 1
            self.progressSummaryServerBaseCache = summaryBase
            self.progressSeriesServerBaseCache = seriesBase
            self.progressReviewScheduleServerBaseCache = self.loadPersistedReviewScheduleServerBase(
                scopeKey: reviewScheduleScopeKey(seriesScopeKey: scopeKey)
            )
            self.progressLeaderboardServerBaseCache = self.loadPersistedProgressLeaderboardServerBase(
                scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
            )
            self.progressStreakLeaderboardServerBaseCache = self.loadPersistedProgressStreakLeaderboardServerBase(
                scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
            )
            self.clearProgressErrorMessage()
            if previousScopeKey != nil {
                self.invalidateProgress(
                    scopeKey: scopeKey,
                    summaryScopeKey: progressSummaryScopeKey(seriesScopeKey: scopeKey)
                )
            }
        }

        return scopeKey
    }

    func currentProgressLeaderboardScopeKey(seriesScopeKey: ProgressScopeKey) -> ProgressLeaderboardScopeKey {
        progressLeaderboardScopeKey(
            seriesScopeKey: seriesScopeKey,
            localeIdentifier: progressLeaderboardPreferredLocaleIdentifier()
        )
    }

    func prepareProgressSnapshot(now: Date) throws -> ProgressScopeKey {
        let startedAt = Date()
        let refreshNeeds = ProgressOperationRefreshNeeds(
            summary: nil,
            series: nil,
            reviewSchedule: nil,
            leaderboard: nil,
            streakLeaderboard: nil
        )
        var observedCloudState = self.cloudSettings?.cloudState
        self.addProgressForegroundOperationBreadcrumb(
            action: .progressSnapshotPrepare,
            phase: .start,
            startedAt: nil,
            cloudState: observedCloudState,
            refreshNeeds: refreshNeeds,
            errorSummary: nil
        )
        do {
            let scopeKey = try self.prepareProgressScope(now: now)
            observedCloudState = scopeKey.cloudState
            let scheduleScopeKey = reviewScheduleScopeKey(seriesScopeKey: scopeKey)
            let leaderboardScopeKey = self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
            let presentationCalendar = try makeProgressPresentationCalendar(
                timeZoneIdentifier: scopeKey.timeZone,
                userCalendar: Calendar.current
            )

            // Local review data changes leave the charts stale until Progress is shown;
            // see docs/fsrs-scheduling-logic.md#non-blocking-review.
            if self.progressSnapshot?.scopeKey != scopeKey
                || self.progressSnapshot?.presentationCalendar != presentationCalendar
                || self.progressSnapshotPublishedClientRevision != self.progressReviewedAtClientRevision {
                try self.publishProgressSnapshot(scopeKey: scopeKey)
            }
            try self.observeProgressReviewScheduleChanges(scopeKey: scheduleScopeKey)
            if self.reviewScheduleSnapshot?.scopeKey != scheduleScopeKey
                || self.progressReviewScheduleInvalidatedScopeKeys.contains(scheduleScopeKey) {
                self.publishReviewScheduleSnapshotIsolatingErrors(scopeKey: scheduleScopeKey)
            }
            // Republish on scope rotation, and also when local review data changed
            // while the leaderboard publish was skipped (for example a sync pull that
            // completed on the Review tab), so the viewer overlay never lags the chart.
            if self.progressLeaderboardSnapshot?.scopeKey != leaderboardScopeKey
                || self.progressLeaderboardPublishedClientRevision != self.progressReviewedAtClientRevision {
                self.publishProgressLeaderboardSnapshotIsolatingErrors(scopeKey: leaderboardScopeKey, now: now)
            }
            if self.progressStreakLeaderboardSnapshot?.scopeKey != leaderboardScopeKey
                || self.progressStreakLeaderboardPublishedClientRevision != self.progressReviewedAtClientRevision {
                self.publishProgressStreakLeaderboardSnapshotIsolatingErrors(
                    scopeKey: leaderboardScopeKey,
                    seriesScopeKey: scopeKey,
                    now: now
                )
            }

            self.addProgressForegroundOperationBreadcrumb(
                action: .progressSnapshotPrepare,
                phase: .success,
                startedAt: startedAt,
                cloudState: observedCloudState,
                refreshNeeds: refreshNeeds,
                errorSummary: nil
            )
            return scopeKey
        } catch {
            self.addProgressForegroundOperationBreadcrumb(
                action: .progressSnapshotPrepare,
                phase: .failure,
                startedAt: startedAt,
                cloudState: observedCloudState,
                refreshNeeds: refreshNeeds,
                errorSummary: Flashcards.errorMessage(error: error)
            )
            throw error
        }
    }

    func publishProgressSnapshot(scopeKey: ProgressScopeKey) throws {
        let timeZone = try progressTimeZone(identifier: scopeKey.timeZone)
        let calendar = makeProgressStoreCalendar(timeZone: timeZone)
        let reviewedAtClientSources = try self.loadProgressReviewedAtClientSources()
        let renderedProgress = try self.makeProgressRenderedSummaryAndSeries(
            scopeKey: scopeKey,
            reviewedAtClientSources: reviewedAtClientSources
        )

        let snapshot = try makeProgressSnapshot(
            summary: renderedProgress.renderedSummary.summary,
            insights: renderedProgress.renderedSummary.insights,
            series: renderedProgress.renderedSeries.series,
            scopeKey: scopeKey,
            summarySourceState: renderedProgress.renderedSummary.sourceState,
            seriesSourceState: renderedProgress.renderedSeries.sourceState,
            calendar: calendar
        )
        self.applyProgressSnapshot(snapshot: try self.includingPractice(snapshot: snapshot))
        self.progressSnapshotPublishedClientRevision = self.progressReviewedAtClientRevision
    }

    private func makeProgressSummaryRenderInputs(
        scopeKey: ProgressScopeKey,
        reviewedAtClientSources: ProgressReviewedAtClientSources
    ) throws -> ProgressSummaryRenderInputs {
        let summaryScopeKey = progressSummaryScopeKey(seriesScopeKey: scopeKey)
        let localFallbackActiveDates = try progressActiveDatesFromReviewEvents(
            reviewEvents: reviewedAtClientSources.canonicalReviewEvents,
            timeZone: summaryScopeKey.timeZone
        )
        let pendingLocalOverlayActiveDates = try progressActiveDatesFromReviewEvents(
            reviewEvents: reviewedAtClientSources.pendingReviewEvents,
            timeZone: summaryScopeKey.timeZone
        )
        let mergedActiveReviewDates = localFallbackActiveDates.union(pendingLocalOverlayActiveDates)
        self.prepareProgressPractice(scopeKey: scopeKey, pendingReviewDates: pendingLocalOverlayActiveDates)
        let localFallbackSummary = try makeProgressSummary(
            reviewDates: localFallbackActiveDates,
            timeZone: summaryScopeKey.timeZone,
            generatedAt: progressReferenceDate(
                localDate: scopeKey.to,
                timeZoneIdentifier: summaryScopeKey.timeZone
            )
        )

        return ProgressSummaryRenderInputs(
            scopeKey: summaryScopeKey,
            localFallbackSummary: localFallbackSummary,
            mergedActiveReviewDates: mergedActiveReviewDates,
            pendingLocalOverlayState: reviewedAtClientSources.pendingLocalOverlayState
        )
    }

    private func renderProgressSummary(inputs: ProgressSummaryRenderInputs) throws -> ProgressRenderedSummary {
        try makeProgressRenderedSummary(
            serverBase: self.progressSummaryServerBaseCache,
            scopeKey: inputs.scopeKey,
            localFallbackSummary: inputs.localFallbackSummary,
            localFallbackActiveDates: inputs.mergedActiveReviewDates,
            pendingLocalOverlayState: inputs.pendingLocalOverlayState
        )
    }

    func matchesPracticeIdentity(_ identity: ProgressPracticeIdentity) -> Bool {
        self.progressObservedScopeKey == identity.scopeKey
            && self.cloudSettings?.installationId == identity.installationId
            && self.cloudSettings?.linkedUserId == identity.scopeKey.linkedUserId
            && self.cloudSettings?.cloudState == identity.scopeKey.cloudState
            && self.cloudServerIdentityRevision == identity.serverRevision
    }

    func progressPracticeHistoryDidChange(_ change: PracticeHistoryInvalidation) async {
        do {
            guard let settings = self.cloudSettings, let databaseURL = self.localDatabaseURL,
                  self.workspace?.workspaceId == change.scope.workspaceId,
                  try ReviewModeScope(workspaceId: change.scope.workspaceId, cloudSettings: settings) == change.scope else {
                return
            }
            let configuration = try self.currentCloudServiceConfiguration()
            guard configuration.mode == change.configurationMode,
                  equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(change.apiBaseUrl) else { return }

            let now = Date()
            let scopeKey = try self.prepareProgressScope(now: now)
            self.invalidateProgressSummaryAndSeries(
                scopeKey: scopeKey, summaryScopeKey: progressSummaryScopeKey(seriesScopeKey: scopeKey)
            )
            self.progressSnapshotPublishedClientRevision = nil
            self.progressStreakLeaderboardPublishedClientRevision = nil
            self.scheduleDeferredProgressRefresh()
            let cache = self.progressReviewedAtClientCache?.practice
            cache?.load?.cancel()
            cache?.request = nil
            // Both a local grade and a history page send this signal. The page need not contain today.
            guard let identity = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey).practiceIdentity,
                  cache?.answeredToday != identity,
                  try await hasPracticeOnDate(databaseURL: databaseURL, scope: change.scope, localDate: scopeKey.to),
                  self.matchesPracticeIdentity(identity), self.workspace?.workspaceId == change.scope.workspaceId,
                  self.progressReviewedAtClientCache?.practice === cache, cache?.answeredToday != identity else { return }
            let entry = self.progressReviewedAtClientCache
            let personalBadge = cache?.projection?.summary != nil || entry?.sources.hasOnlyLocalReviews == true
            let summary = try progressBadgeAfterPractice(
                identity: identity, previousIdentity: entry?.key.practiceIdentity,
                badge: personalBadge ? self.reviewProgressBadgeSource : nil,
                serverSummary: self.progressSummaryServerBaseCache?.serverBase.summary
            )
            cache?.answeredToday = identity
            self.applyReviewProgressBadgeSummary(summary: summary, scopeKey: scopeKey)
        } catch {
            if !isRequestCancellationError(error: error) { self.presentTechnicalError(error) }
        }
    }

    private func prepareProgressPractice(scopeKey: ProgressScopeKey, pendingReviewDates: Set<String>) {
        guard let entry = self.progressReviewedAtClientCache, let identity = entry.key.practiceIdentity,
              identity.scopeKey == scopeKey, let databaseURL = self.localDatabaseURL else { return }
        let cache = entry.practice
        if cache.projection?.summary != nil, pendingReviewDates.contains(scopeKey.to) {
            cache.answeredToday = identity
        }
        let request = ProgressPracticeRequest(
            identity: identity, reviewRevision: entry.key.revision,
            summary: self.progressSummaryServerBaseCache, series: self.progressSeriesServerBaseCache
        )
        guard cache.request != request else { return }
        cache.load?.cancel()
        if cache.request?.summary != request.summary || cache.request?.series != request.series {
            cache.projection = nil
        }
        cache.request = request
        let reviewSources = entry.sources
        cache.load = Task { @MainActor [weak self, weak cache] in
            do {
                let result = try await request.readProjection(databaseURL: databaseURL, reviewSources: reviewSources) { ownerId in
                    try self?.loadConfirmedActivity(ownerId: ownerId)
                }
                guard !Task.isCancelled, let self, let cache, cache.request == request,
                      self.progressReviewedAtClientCache?.practice === cache, self.matchesPracticeIdentity(identity),
                      self.progressReviewedAtClientRevision == request.reviewRevision else { return }
                cache.projection = result
                try self.publishProgressPractice(scopeKey: scopeKey)
            } catch {
                guard !Task.isCancelled, let self, let cache, self.matchesPracticeIdentity(identity) else { return }
                cache.request = nil
                if !isRequestCancellationError(error: error) { self.presentTechnicalError(error) }
            }
        }
    }

    private func includingPractice(summary: ProgressSummary, scopeKey: ProgressScopeKey) throws -> ProgressSummary {
        guard let entry = self.progressReviewedAtClientCache, entry.key.scopeKey == scopeKey,
              let identity = entry.key.practiceIdentity, self.matchesPracticeIdentity(identity) else { return summary }
        let answeredToday = entry.practice.answeredToday == identity
        if answeredToday, entry.practice.projection?.summary == nil, self.progressSummaryServerBaseCache == nil,
           let badge = self.reviewProgressBadgeSource, badge.scopeKey == scopeKey, badge.summary.hasReviewedToday {
            return badge.summary
        }
        let projected = entry.practice.projection?.summary ?? summary
        guard !projected.hasReviewedToday else { return projected }
        if !answeredToday {
            guard let report = self.progressSummaryServerBaseCache,
                  try ProgressStreakCheckpoint(report: report).dates.contains(scopeKey.to) else { return projected }
        }
        return try progressSummaryByApplyingTodayReviewOverlay(serverBase: projected, referenceLocalDate: scopeKey.to)
    }

    private func includingPractice(snapshot: ProgressSnapshot) throws -> ProgressSnapshot {
        guard let entry = self.progressReviewedAtClientCache, entry.key.scopeKey == snapshot.scopeKey else { return snapshot }
        return try snapshot.applyingPractice(
            entry.practice.projection, summary: self.includingPractice(summary: snapshot.summary, scopeKey: snapshot.scopeKey)
        )
    }

    private func publishProgressPractice(scopeKey: ProgressScopeKey) throws {
        if self.currentVisibleTab == .progress, let snapshot = self.progressSnapshot, snapshot.scopeKey == scopeKey {
            self.applyProgressSnapshot(snapshot: try self.includingPractice(snapshot: snapshot))
            self.publishProgressStreakLeaderboardSnapshotIsolatingErrors(
                scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey),
                seriesScopeKey: scopeKey, now: Date()
            )
            return
        }
        self.progressSnapshotPublishedClientRevision = nil
        self.progressStreakLeaderboardPublishedClientRevision = nil
        if let badge = self.reviewProgressBadgeSource, badge.scopeKey == scopeKey {
            self.applyReviewProgressBadgeSummary(
                summary: try self.includingPractice(summary: badge.summary, scopeKey: scopeKey), scopeKey: scopeKey
            )
        }
        #if !targetEnvironment(macCatalyst)
        if let widget = self.widgetProgressSnapshot, widget.scopeKey == scopeKey {
            self.widgetProgressSnapshot = try self.includingPractice(snapshot: widget)
        }
        #endif
    }

    private func makeProgressRenderedSummaryAndSeries(
        scopeKey: ProgressScopeKey,
        reviewedAtClientSources: ProgressReviewedAtClientSources
    ) throws -> (
        renderedSummary: ProgressRenderedSummary,
        renderedSeries: ProgressRenderedSeries
    ) {
        let summaryInputs = try self.makeProgressSummaryRenderInputs(
            scopeKey: scopeKey,
            reviewedAtClientSources: reviewedAtClientSources
        )
        let localFallbackSeries = try makeProgressSeriesFromReviewEvents(
            reviewEvents: reviewedAtClientSources.canonicalReviewEvents,
            requestRange: progressRequestRange(scopeKey: scopeKey)
        )
        let pendingLocalOverlaySeries = try makeProgressSeriesFromReviewEvents(
            reviewEvents: reviewedAtClientSources.pendingReviewEvents,
            requestRange: progressRequestRange(scopeKey: scopeKey)
        )
        let renderedSeries = try makeProgressRenderedSeries(
            serverBase: self.progressSeriesServerBaseCache,
            scopeKey: scopeKey,
            localFallbackSeries: localFallbackSeries,
            pendingLocalOverlaySeries: pendingLocalOverlaySeries,
            mergedActiveReviewDates: summaryInputs.mergedActiveReviewDates
        )

        return (
            renderedSummary: try self.renderProgressSummary(inputs: summaryInputs),
            renderedSeries: renderedSeries
        )
    }

    func publishReviewScheduleSnapshot(scopeKey: ReviewScheduleScopeKey) throws {
        if let serverBase = self.progressReviewScheduleServerBaseCache,
           serverBase.scopeKey == scopeKey {
            try self.publishReviewScheduleSnapshotFromServerBase(
                serverBase: serverBase,
                scopeKey: scopeKey
            )
            return
        }

        let database = try requireLocalDatabase(database: self.database)
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
        let localFallbackSchedule = try self.loadReviewScheduleLocalFallback(
            database: database,
            workspaceIds: workspaceIds
        )
        try self.publishReviewScheduleSnapshot(
            schedule: localFallbackSchedule,
            scopeKey: scopeKey,
            sourceState: .localOnly,
            usesUserWideLocalOverlay: false
        )
    }

    func publishReviewScheduleSnapshotIsolatingErrors(scopeKey: ReviewScheduleScopeKey) {
        do {
            try self.publishReviewScheduleSnapshot(scopeKey: scopeKey)
            self.clearProgressReviewScheduleRenderErrorMessage()
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            self.applyReviewScheduleSnapshot(snapshot: nil)
            self.presentTechnicalError(error)
            self.replaceProgressReviewScheduleRenderErrorMessage(
                message: localizedProgressReviewScheduleRenderErrorMessage()
            )
        }
    }

    private func publishReviewScheduleSnapshotFromServerBase(
        serverBase: PersistedReviewScheduleServerBase,
        scopeKey: ReviewScheduleScopeKey
    ) throws {
        let database = try requireLocalDatabase(database: self.database)
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
        let renderedServerBase = try database.core.inReadTransaction {
            try self.makeProgressReviewScheduleRenderedServerBase(
                serverBase: serverBase,
                database: database,
                workspaceIds: workspaceIds
            )
        }
        if renderedServerBase.sourceState != .serverBase,
           renderedServerBase.usesUserWideLocalOverlay != serverBase.hasValidatedLocalOverlay {
            var verifiedServerBase = serverBase
            verifiedServerBase.hasValidatedLocalOverlay = renderedServerBase.usesUserWideLocalOverlay
            try self.persistReviewScheduleServerBase(serverBase: verifiedServerBase)
            self.progressReviewScheduleServerBaseCache = verifiedServerBase
        }
        try self.publishReviewScheduleSnapshot(
            schedule: renderedServerBase.renderedSchedule,
            scopeKey: scopeKey,
            sourceState: renderedServerBase.sourceState,
            usesUserWideLocalOverlay: renderedServerBase.usesUserWideLocalOverlay
        )
    }

    func makeProgressReviewScheduleRenderedServerBase(
        serverBase: PersistedReviewScheduleServerBase,
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> ProgressReviewScheduleRenderedServerBase {
        let serverBaseSchedule = serverBase.serverBase
        let pendingLocalOverlayState = try self.computeReviewSchedulePendingLocalOverlayState(
            database: database,
            workspaceIds: workspaceIds
        )

        let changeTokens = try database.workspaceSyncStateStore.loadReviewScheduleChangeTokens(
            workspaceIds: workspaceIds
        )
        self.observeProgressReviewScheduleChanges(scopeKey: serverBase.scopeKey, changeTokens: changeTokens)
        let serverBaseHasUnseenChanges = serverBase.changeTokens != changeTokens
        if pendingLocalOverlayState == .empty && !serverBase.requiresRefresh && !serverBaseHasUnseenChanges {
            return ProgressReviewScheduleRenderedServerBase(
                renderedSchedule: serverBaseSchedule,
                sourceState: .serverBase,
                usesUserWideLocalOverlay: false
            )
        }

        let localEntry = try self.ensureProgressReviewScheduleLocalCacheEntry(
            database: database,
            workspaceIds: workspaceIds
        )

        let useLocalOverlay: Bool
        if serverBaseHasUnseenChanges {
            useLocalOverlay = localEntry.localCoverage == .userWide && serverBase.hasValidatedLocalOverlay
        } else {
            let pendingDelta = pendingLocalOverlayState == .present
                ? try self.computeReviewSchedulePendingLocalCardTotalDelta(database: database, workspaceIds: workspaceIds)
                : 0
            useLocalOverlay = canReplaceServerReviewScheduleForPendingLocalChange(
                serverBaseSchedule: serverBaseSchedule,
                localFallbackSchedule: localEntry.reviewSchedule,
                localFallbackCoverage: localEntry.localCoverage,
                pendingLocalCardTotalDelta: pendingDelta
            )
        }

        return ProgressReviewScheduleRenderedServerBase(
            renderedSchedule: useLocalOverlay ? localEntry.reviewSchedule : serverBaseSchedule,
            sourceState: .serverBaseWithPendingLocalOverlay,
            usesUserWideLocalOverlay: useLocalOverlay
        )
    }

    func observeProgressReviewScheduleChanges(scopeKey: ReviewScheduleScopeKey) throws {
        let database = try requireLocalDatabase(database: self.database)
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
        try self.observeProgressReviewScheduleChanges(
            scopeKey: scopeKey,
            changeTokens: database.workspaceSyncStateStore.loadReviewScheduleChangeTokens(workspaceIds: workspaceIds)
        )
    }

    private func observeProgressReviewScheduleChanges(scopeKey: ReviewScheduleScopeKey, changeTokens: [String: String]) {
        let didObserveNewChanges = self.progressReviewScheduleObservedChangeTokens != changeTokens
        if didObserveNewChanges {
            self.progressReviewScheduleObservedChangeTokens = changeTokens
            self.progressReviewScheduleLocalRevision += 1
        }
        if self.hasUnrefreshedProgressReviewScheduleChanges(scopeKey: scopeKey) {
            self.progressReviewScheduleInvalidatedScopeKeys.insert(scopeKey)
            if didObserveNewChanges {
                self.supersedeProgressReviewScheduleRefresh()
            }
        }
    }

    func hasUnrefreshedProgressReviewScheduleChanges(scopeKey: ReviewScheduleScopeKey) -> Bool {
        let cachedServerBase = self.progressReviewScheduleServerBaseCache
        let cachedChangeTokens = cachedServerBase?.scopeKey == scopeKey ? cachedServerBase?.changeTokens : nil
        return (cachedChangeTokens ?? [:]) != self.progressReviewScheduleObservedChangeTokens
    }

    func acceptFreshProgressReviewScheduleServerBase(
        scopeKey: ReviewScheduleScopeKey,
        serverBaseSchedule: UserReviewSchedule,
        storedAt: String,
        database: LocalDatabase,
        workspaceIds: [String],
        changeTokens: [String: String]
    ) throws -> Bool {
        try database.core.inReadTransaction {
            let currentChangeTokens = try database.workspaceSyncStateStore.loadReviewScheduleChangeTokens(workspaceIds: workspaceIds)
            guard currentChangeTokens == changeTokens else {
                self.observeProgressReviewScheduleChanges(scopeKey: scopeKey, changeTokens: currentChangeTokens)
                return false
            }
            let pendingLocalOverlayState = try self.computeReviewSchedulePendingLocalOverlayState(
                database: database,
                workspaceIds: workspaceIds
            )
            let requiresRefresh = pendingLocalOverlayState == .present
            let persistedServerBase = PersistedReviewScheduleServerBase(
                scopeKey: scopeKey,
                serverBase: serverBaseSchedule,
                storedAt: storedAt,
                requiresRefresh: requiresRefresh,
                changeTokens: changeTokens
            )
            try self.persistReviewScheduleServerBase(serverBase: persistedServerBase)
            self.progressReviewScheduleServerBaseCache = persistedServerBase
            if requiresRefresh {
                self.progressReviewScheduleInvalidatedScopeKeys.insert(scopeKey)
            } else {
                self.progressReviewScheduleInvalidatedScopeKeys.remove(scopeKey)
            }
            self.observeProgressReviewScheduleChanges(scopeKey: scopeKey, changeTokens: changeTokens)
            return true
        }
    }

    private func publishReviewScheduleSnapshot(
        schedule: UserReviewSchedule,
        scopeKey: ReviewScheduleScopeKey,
        sourceState: ProgressSourceState,
        usesUserWideLocalOverlay: Bool
    ) throws {
        let snapshot = try makeReviewScheduleSnapshot(
            schedule: schedule,
            scopeKey: scopeKey,
            sourceState: sourceState,
            usesUserWideLocalOverlay: usesUserWideLocalOverlay
        )
        self.applyReviewScheduleSnapshot(snapshot: snapshot)
        #if !targetEnvironment(macCatalyst)
        self.reviewScheduleSnapshotPublishedLocalRevision = self.progressReviewScheduleLocalRevision
        #endif
    }

    /// Renders the leaderboard section state from the local account state and the
    /// cached server payload, overlaying only the viewer's live qualified count.
    func publishProgressLeaderboardSnapshot(
        scopeKey: ProgressLeaderboardScopeKey,
        now: Date
    ) throws {
        let snapshot = try self.makeCurrentProgressLeaderboardSnapshot(scopeKey: scopeKey, now: now)
        self.applyProgressLeaderboardSnapshot(snapshot: snapshot)
        self.progressLeaderboardPublishedClientRevision = self.progressReviewedAtClientRevision
    }

    private func makeCurrentProgressLeaderboardSnapshot(
        scopeKey: ProgressLeaderboardScopeKey,
        now: Date
    ) throws -> ProgressLeaderboardSnapshot {
        switch scopeKey.cloudState {
        case .none, .some(.disconnected), .some(.linkingReady), .some(.guest):
            return makeProgressLeaderboardPlaceholderSnapshot(
                scopeKey: scopeKey,
                state: .signInRequired
            )
        case .some(.linked):
            break
        }

        guard let cachedServerBase = self.progressLeaderboardServerBaseCache,
              cachedServerBase.scopeKey == scopeKey else {
            return makeProgressLeaderboardPlaceholderSnapshot(
                scopeKey: scopeKey,
                state: .awaitingServerData
            )
        }

        let reviewedAtClientSources = try self.loadProgressReviewedAtClientSources()
        return try makeProgressLeaderboardSnapshot(
            leaderboard: cachedServerBase.serverBase,
            scopeKey: scopeKey,
            canonicalQualifiedReviewEvents: reviewedAtClientSources.canonicalQualifiedReviewEvents,
            pendingQualifiedReviewEvents: reviewedAtClientSources.pendingQualifiedReviewEvents,
            now: now
        )
    }

    func publishProgressLeaderboardSnapshotIsolatingErrors(
        scopeKey: ProgressLeaderboardScopeKey,
        now: Date
    ) {
        do {
            try self.publishProgressLeaderboardSnapshot(scopeKey: scopeKey, now: now)
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            self.applyProgressLeaderboardSnapshot(snapshot: nil)
            self.presentTechnicalError(error)
            self.replaceProgressLeaderboardRefreshErrorMessage(
                message: localizedProgressLeaderboardRefreshErrorMessage()
            )
        }
    }

    func publishProgressStreakLeaderboardSnapshot(
        scopeKey: ProgressLeaderboardScopeKey,
        seriesScopeKey: ProgressScopeKey,
        now: Date
    ) throws {
        let snapshot = try self.makeCurrentProgressStreakLeaderboardSnapshot(
            scopeKey: scopeKey,
            seriesScopeKey: seriesScopeKey,
            now: now
        )
        self.applyProgressStreakLeaderboardSnapshot(snapshot: snapshot)
        self.progressStreakLeaderboardPublishedClientRevision = self.progressReviewedAtClientRevision
    }

    private func makeCurrentProgressStreakLeaderboardSnapshot(
        scopeKey: ProgressLeaderboardScopeKey,
        seriesScopeKey: ProgressScopeKey,
        now: Date
    ) throws -> ProgressStreakLeaderboardSnapshot {
        _ = now
        let personalStreakDays = try self.currentProgressStreakDays(seriesScopeKey: seriesScopeKey)
        switch scopeKey.cloudState {
        case .none, .some(.disconnected), .some(.linkingReady), .some(.guest):
            return try makeProgressStreakLeaderboardSnapshot(
                leaderboard: nil,
                scopeKey: scopeKey,
                personalStreakDays: personalStreakDays
            )
        case .some(.linked):
            break
        }

        guard let cachedServerBase = self.progressStreakLeaderboardServerBaseCache,
              cachedServerBase.scopeKey == scopeKey else {
            return try makeProgressStreakLeaderboardSnapshot(
                leaderboard: nil,
                scopeKey: scopeKey,
                personalStreakDays: personalStreakDays
            )
        }

        return try makeProgressStreakLeaderboardSnapshot(
            leaderboard: cachedServerBase.serverBase,
            scopeKey: scopeKey,
            personalStreakDays: personalStreakDays
        )
    }

    private func currentProgressStreakDays(seriesScopeKey: ProgressScopeKey) throws -> Int? {
        if let badgeSource = self.reviewProgressBadgeSource,
           badgeSource.scopeKey == seriesScopeKey {
            return badgeSource.summary.currentStreakDays
        }

        let reviewedAtClientSources = try self.loadProgressReviewedAtClientSources()
        let renderedProgress = try self.makeProgressRenderedSummaryAndSeries(
            scopeKey: seriesScopeKey,
            reviewedAtClientSources: reviewedAtClientSources
        )
        return renderedProgress.renderedSummary.summary.currentStreakDays
    }

    func publishProgressStreakLeaderboardSnapshotIsolatingErrors(
        scopeKey: ProgressLeaderboardScopeKey,
        seriesScopeKey: ProgressScopeKey,
        now: Date
    ) {
        do {
            try self.publishProgressStreakLeaderboardSnapshot(
                scopeKey: scopeKey,
                seriesScopeKey: seriesScopeKey,
                now: now
            )
        } catch {
            if isRequestCancellationError(error: error) {
                return
            }

            self.applyProgressStreakLeaderboardSnapshot(snapshot: nil)
            self.presentTechnicalError(error)
            self.replaceProgressStreakLeaderboardRefreshErrorMessage(
                message: localizedProgressStreakLeaderboardRefreshErrorMessage()
            )
        }
    }

    func applyProgressLeaderboardSnapshot(snapshot: ProgressLeaderboardSnapshot?) {
        if self.progressLeaderboardSnapshot != snapshot {
            self.progressLeaderboardSnapshot = snapshot
        }
        self.applyReviewLeaderboardBadgeState(
            badgeState: makeReviewLeaderboardBadgeState(progressLeaderboardSnapshot: snapshot)
        )
    }

    func applyProgressStreakLeaderboardSnapshot(snapshot: ProgressStreakLeaderboardSnapshot?) {
        if self.progressStreakLeaderboardSnapshot != snapshot {
            self.progressStreakLeaderboardSnapshot = snapshot
        }
    }

    /// Publishes only the Review streak badge, so a rating never builds the widgets' year history on main; see
    /// docs/fsrs-scheduling-logic.md#non-blocking-review.
    func publishReviewProgressBadgeState(scopeKey: ProgressScopeKey) throws {
        let reviewedAtClientSources = try self.loadProgressReviewedAtClientSources()
        let summaryInputs = try self.makeProgressSummaryRenderInputs(
            scopeKey: scopeKey,
            reviewedAtClientSources: reviewedAtClientSources
        )

        self.applyReviewProgressBadgeSummary(
            summary: try self.includingPractice(summary: self.renderProgressSummary(inputs: summaryInputs).summary, scopeKey: scopeKey),
            scopeKey: scopeKey
        )
    }

    func publishReviewProgressBadgeAndWidgetProgressState(scopeKey: ProgressScopeKey) throws {
        #if targetEnvironment(macCatalyst)
        try self.publishReviewProgressBadgeState(scopeKey: scopeKey)
        #else
        let reviewedAtClientSources = try self.loadProgressReviewedAtClientSources()
        let renderedProgress = try self.makeProgressRenderedSummaryAndSeries(
            scopeKey: scopeKey,
            reviewedAtClientSources: reviewedAtClientSources
        )

        self.applyReviewProgressBadgeSummary(
            summary: try self.includingPractice(summary: renderedProgress.renderedSummary.summary, scopeKey: scopeKey),
            scopeKey: scopeKey
        )
        self.publishWidgetProgressSnapshotIsolatingErrors(
            summary: renderedProgress.renderedSummary,
            series: renderedProgress.renderedSeries,
            scopeKey: scopeKey
        )
        #endif
    }

    #if !targetEnvironment(macCatalyst)
    /// Only the widgets read this snapshot, so its failure clears the widgets' history instead of failing the badge.
    private func publishWidgetProgressSnapshotIsolatingErrors(
        summary: ProgressRenderedSummary,
        series: ProgressRenderedSeries,
        scopeKey: ProgressScopeKey
    ) {
        let snapshot: ProgressSnapshot?
        do {
            let rendered = try makeProgressSnapshot(
                summary: summary.summary,
                insights: summary.insights,
                series: series.series,
                scopeKey: scopeKey,
                summarySourceState: summary.sourceState,
                seriesSourceState: series.sourceState,
                calendar: makeProgressStoreCalendar(timeZone: try progressTimeZone(identifier: scopeKey.timeZone))
            )
            snapshot = try self.includingPractice(snapshot: rendered)
        } catch {
            snapshot = nil
            self.captureWidgetFailure(
                error: error,
                workspaceId: self.workspace?.workspaceId,
                action: "widget_progress_snapshot_build"
            )
        }
        if self.widgetProgressSnapshot != snapshot {
            self.widgetProgressSnapshot = snapshot
        }
    }
    #endif

    func applyReviewProgressBadgeSummary(summary: ProgressSummary, scopeKey: ProgressScopeKey) {
        self.reviewProgressBadgeSource = ReviewProgressBadgeSource(scopeKey: scopeKey, summary: summary)
        self.applyReviewProgressBadgeState(badgeState: makeReviewProgressBadgeState(summary: summary))
    }

    func applyProgressSnapshot(snapshot: ProgressSnapshot?) {
        let previousSnapshot = self.progressScreenSnapshot
        if previousSnapshot?.progress != snapshot {
            self.progressScreenSnapshot = snapshot.map {
                ProgressScreenSnapshot(progress: $0, previousSnapshot: previousSnapshot)
            }
        }
        #if !targetEnvironment(macCatalyst)
        if self.widgetProgressSnapshot != snapshot {
            self.widgetProgressSnapshot = snapshot
        }
        #endif
        self.reviewProgressBadgeSource = snapshot.map { snapshot in
            ReviewProgressBadgeSource(scopeKey: snapshot.scopeKey, summary: snapshot.summary)
        }
        if snapshot == nil {
            self.applyReviewScheduleSnapshot(snapshot: nil)
            self.applyProgressLeaderboardSnapshot(snapshot: nil)
            self.applyProgressStreakLeaderboardSnapshot(snapshot: nil)
        }

        self.applyReviewProgressBadgeState(
            badgeState: makeReviewProgressBadgeState(progressSnapshot: snapshot)
        )
    }

    func applyReviewScheduleSnapshot(snapshot: ReviewScheduleSnapshot?) {
        if self.reviewScheduleSnapshot != snapshot {
            self.reviewScheduleSnapshot = snapshot
        }
    }

    private func applyReviewProgressBadgeState(badgeState: ReviewProgressBadgeState) {
        if self.reviewProgressBadgeState != badgeState {
            self.reviewProgressBadgeState = badgeState
        }
    }

    private func applyReviewLeaderboardBadgeState(badgeState: ReviewLeaderboardBadgeState) {
        if self.reviewLeaderboardBadgeState != badgeState {
            self.reviewLeaderboardBadgeState = badgeState
        }
    }

    func loadProgressReviewedAtClientSources() throws -> ProgressReviewedAtClientSources {
        let database = try requireLocalDatabase(database: self.database)
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
        return try self.ensureProgressReviewedAtClientCacheEntry(
            database: database,
            workspaceIds: workspaceIds
        ).sources
    }

    func loadReviewScheduleLocalFallback(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> UserReviewSchedule {
        try self.ensureProgressReviewScheduleLocalCacheEntry(
            database: database,
            workspaceIds: workspaceIds
        ).reviewSchedule
    }

    /// Reads the whole review history off the main thread, so the publishes after it hit the cache.
    /// Returns false when a rating, sync or scope change superseded the read and left the cache stale.
    func preloadProgressReviewedAtClientSourcesOffMain(now: Date) async throws -> Bool {
        let scopeKey = try self.prepareProgressScope(now: now)
        let cacheKey = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey)
        if self.progressReviewedAtClientCache?.key == cacheKey {
            return true
        }

        let database = try requireLocalDatabase(database: self.database)
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
        let sources = try await loadProgressReviewedAtClientSourcesInBackground(
            databaseURL: database.databaseURL,
            workspaceIds: workspaceIds,
            installationId: cacheKey.installationId
        )
        // A rating or sync during the read bumped the revision and owns the next read.
        guard self.progressObservedScopeKey == scopeKey,
              self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey) == cacheKey else {
            return false
        }

        self.progressReviewedAtClientCache = self.makeProgressCacheEntry(key: cacheKey, sources: sources)
        return true
    }

    private func makeProgressReviewedAtClientCacheKey(scopeKey: ProgressScopeKey) -> ProgressReviewedAtClientCacheKey {
        ProgressReviewedAtClientCacheKey(
            scopeKey: scopeKey,
            installationId: self.cloudSettings?.installationId,
            serverRevision: self.cloudServerIdentityRevision,
            revision: self.progressReviewedAtClientRevision
        )
    }

    private func makeProgressCacheEntry(
        key: ProgressReviewedAtClientCacheKey, sources: ProgressReviewedAtClientSources
    ) -> ProgressReviewedAtClientCacheEntry {
        let previous = self.progressReviewedAtClientCache
        let practice: ProgressPracticeCache
        if let previous, previous.key.practiceIdentity == key.practiceIdentity {
            practice = previous.practice
        } else {
            practice = ProgressPracticeCache(store: self)
            if previous?.practice.answeredToday == key.practiceIdentity {
                practice.answeredToday = key.practiceIdentity
            }
        }
        return ProgressReviewedAtClientCacheEntry(key: key, sources: sources, practice: practice)
    }

    private func ensureProgressReviewedAtClientCacheEntry(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> ProgressReviewedAtClientCacheEntry {
        guard let scopeKey = self.progressObservedScopeKey else {
            throw LocalStoreError.database(
                "Progress reviewed-at-client cache requires a prepared progress scope"
            )
        }
        let cacheKey = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey)
        if let entry = self.progressReviewedAtClientCache, entry.key == cacheKey {
            return entry
        }

        let entry = self.makeProgressCacheEntry(
            key: cacheKey,
            sources: try readProgressReviewedAtClientSources(
                database: database,
                workspaceIds: workspaceIds,
                installationId: cacheKey.installationId
            )
        )
        self.progressReviewedAtClientCache = entry
        return entry
    }

    private func ensureProgressReviewScheduleLocalCacheEntry(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> ProgressReviewScheduleLocalCacheEntry {
        guard let scopeKey = self.progressObservedScopeKey else {
            throw LocalStoreError.database(
                "Progress review-schedule local cache requires a prepared progress scope"
            )
        }
        let scheduleScopeKey = reviewScheduleScopeKey(seriesScopeKey: scopeKey)
        let cacheKey = ProgressReviewScheduleLocalCacheKey(
            workspaceMembershipKey: scopeKey.workspaceMembershipKey,
            timeZone: scheduleScopeKey.timeZone,
            referenceLocalDate: scheduleScopeKey.referenceLocalDate,
            installationId: self.cloudSettings?.installationId,
            revision: self.progressReviewScheduleLocalRevision
        )
        let localCoverage = try self.computeReviewScheduleLocalCoverage(database: database, workspaceIds: workspaceIds)
        if let entry = self.progressReviewScheduleLocalCache,
           entry.key == cacheKey, entry.localCoverage == localCoverage {
            return entry
        }

        let entry = ProgressReviewScheduleLocalCacheEntry(
            key: cacheKey,
            reviewSchedule: try self.computeReviewScheduleLocalFallback(
                database: database,
                workspaceIds: workspaceIds,
                scopeKey: scheduleScopeKey
            ),
            localCoverage: localCoverage
        )
        self.progressReviewScheduleLocalCache = entry
        return entry
    }

    private func computeReviewSchedulePendingLocalOverlayState(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> ProgressPendingLocalOverlayState {
        guard let installationId = self.cloudSettings?.installationId else {
            return .empty
        }

        for workspaceId in workspaceIds {
            if try database.hasPendingReviewScheduleImpactingCardOperation(
                workspaceId: workspaceId,
                installationId: installationId
            ) {
                return .present
            }
        }

        return .empty
    }

    private func computeReviewSchedulePendingLocalCardTotalDelta(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> Int {
        guard let installationId = self.cloudSettings?.installationId else {
            return 0
        }

        return try database.loadPendingReviewScheduleCardTotalDelta(
            workspaceIds: workspaceIds,
            installationId: installationId
        )
    }

    private func computeReviewScheduleLocalFallback(
        database: LocalDatabase,
        workspaceIds: [String],
        scopeKey: ReviewScheduleScopeKey
    ) throws -> UserReviewSchedule {
        try database.cardStore.loadReviewSchedule(
            workspaceIds: workspaceIds,
            timeZone: scopeKey.timeZone,
            referenceLocalDate: scopeKey.referenceLocalDate
        )
    }

    private func computeReviewScheduleLocalCoverage(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> ReviewScheduleLocalCoverage {
        guard let cloudSettings = self.cloudSettings else {
            return .userWide
        }

        switch cloudSettings.cloudState {
        case .guest, .linked:
            return try self.loadHydratedReviewScheduleLocalCoverage(
                database: database,
                workspaceIds: workspaceIds
            )
        case .disconnected, .linkingReady:
            return .userWide
        }
    }

    private func loadHydratedReviewScheduleLocalCoverage(
        database: LocalDatabase,
        workspaceIds: [String]
    ) throws -> ReviewScheduleLocalCoverage {
        for workspaceId in workspaceIds {
            if try !database.hasHydratedHotState(workspaceId: workspaceId)
                || database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId) {
                return .partialOrUnknown
            }
        }

        return .userWide
    }

    private func currentProgressScopeKey(now: Date) throws -> ProgressScopeKey {
        let database = try requireLocalDatabase(database: self.database)
        let requestRange = try makeProgressRequestRange(
            now: now,
            timeZone: .current,
            dayCount: recentProgressHistoryDayCount
        )
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)

        return ProgressScopeKey(
            cloudState: self.cloudSettings?.cloudState,
            linkedUserId: self.cloudSettings?.linkedUserId,
            workspaceMembershipKey: makeProgressWorkspaceMembershipKey(workspaceIds: workspaceIds),
            timeZone: requestRange.timeZone,
            from: requestRange.from,
            to: requestRange.to
        )
    }

    func loadCanonicalProgressWorkspaceIds(database: LocalDatabase) throws -> [String] {
        let workspaceIds = try database.workspaceSettingsStore.loadCachedWorkspaces().map(\.workspaceId)
        guard workspaceIds.isEmpty == false else {
            throw LocalStoreError.database("Progress requires at least one cached workspace")
        }

        return workspaceIds
    }
}

/// The summary behind the Review streak badge, patched in memory per rating.
struct ReviewProgressBadgeSource: Hashable, Sendable {
    let scopeKey: ProgressScopeKey
    let summary: ProgressSummary
}

func progressBadgeAfterPractice(
    identity: ProgressPracticeIdentity,
    previousIdentity: ProgressPracticeIdentity?,
    badge: ReviewProgressBadgeSource?,
    serverSummary: ProgressSummary?
) throws -> ProgressSummary {
    let scope = identity.scopeKey
    let today = scope.to
    let current = previousIdentity == identity && badge?.scopeKey == scope ? badge?.summary : nil
    if let base = current ?? serverSummary {
        return base.hasReviewedToday ? base
            : try progressSummaryByApplyingTodayReviewOverlay(serverBase: base, referenceLocalDate: today)
    }
    if let previousIdentity, let badge, badge.scopeKey == previousIdentity.scopeKey,
       previousIdentity.installationId == identity.installationId, previousIdentity.serverRevision == identity.serverRevision,
       badge.scopeKey.cloudState == scope.cloudState, badge.scopeKey.linkedUserId == scope.linkedUserId,
       badge.scopeKey.workspaceMembershipKey == scope.workspaceMembershipKey, badge.summary.hasReviewedToday,
       badge.scopeKey.to == (try progressShiftLocalDateForStore(value: today, offsetDays: -1)) {
        return try progressSummaryByApplyingTodayReviewOverlay(serverBase: badge.summary, referenceLocalDate: today)
    }
    return try makeProgressActivity(reviewDates: [today], today: today).summary
}

func readProgressReviewedAtClientSources(
    database: LocalDatabase,
    workspaceIds: [String],
    installationId: String?
) throws -> ProgressReviewedAtClientSources {
    var canonicalReviewEvents: [ProgressReviewEventSource] = []
    var localReviewIndices = IndexSet()
    var canonicalQualifiedReviewEvents: [ProgressQualifiedReviewEventSource] = []
    for workspaceId in workspaceIds {
        for reviewEvent in try database.loadReviewEvents(workspaceId: workspaceId) {
            // Only local writes carry this installation ID. Other replicas do not identify their author.
            if reviewEvent.replicaId == installationId {
                localReviewIndices.insert(canonicalReviewEvents.count)
            }
            canonicalReviewEvents.append(
                ProgressReviewEventSource(
                    reviewEventId: reviewEvent.reviewEventId,
                    reviewedAtClient: reviewEvent.reviewedAtClient,
                    reviewedTimeZone: reviewEvent.reviewedTimeZone,
                    rating: reviewEvent.rating
                )
            )
            if reviewEvent.rating != .again {
                canonicalQualifiedReviewEvents.append(
                    ProgressQualifiedReviewEventSource(
                        reviewEventId: reviewEvent.reviewEventId,
                        reviewedAtClient: reviewEvent.reviewedAtClient
                    )
                )
            }
        }
    }

    var pendingReviewEvents: [ProgressReviewEventSource] = []
    var pendingQualifiedReviewEvents: [ProgressQualifiedReviewEventSource] = []
    if let installationId {
        for workspaceId in workspaceIds {
            let pendingPayloads = try database.loadPendingReviewEventPayloads(
                workspaceId: workspaceId,
                installationId: installationId
            )
            for pendingPayload in pendingPayloads {
                guard let pendingRating = ReviewRating(rawValue: pendingPayload.rating) else {
                    throw LocalStoreError.validation(
                        "Pending review event rating is invalid: \(pendingPayload.rating)"
                    )
                }

                pendingReviewEvents.append(
                    ProgressReviewEventSource(
                        reviewEventId: pendingPayload.reviewEventId,
                        reviewedAtClient: pendingPayload.reviewedAtClient,
                        reviewedTimeZone: pendingPayload.reviewedTimeZone,
                        rating: pendingRating
                    )
                )
                if pendingRating != .again {
                    pendingQualifiedReviewEvents.append(
                        ProgressQualifiedReviewEventSource(
                            reviewEventId: pendingPayload.reviewEventId,
                            reviewedAtClient: pendingPayload.reviewedAtClient
                        )
                    )
                }
            }
        }
    }

    return ProgressReviewedAtClientSources(
        canonicalReviewEvents: canonicalReviewEvents,
        localReviewIndices: localReviewIndices,
        pendingReviewEvents: pendingReviewEvents,
        canonicalQualifiedReviewEvents: canonicalQualifiedReviewEvents,
        pendingQualifiedReviewEvents: pendingQualifiedReviewEvents
    )
}

func makeProgressWorkspaceMembershipKey(workspaceIds: [String]) -> String {
    workspaceIds.sorted().joined(separator: ",")
}

/// Cache-scope key component: a device language change rotates the leaderboard
/// scope and forces a refetch. Anonymous display names always come verbatim from
/// the server response, which resolves their language from account settings; the
/// client never derives or generates names from this locale value.
func progressLeaderboardPreferredLocaleIdentifier() -> String {
    Locale.preferredLanguages.first ?? "en"
}
