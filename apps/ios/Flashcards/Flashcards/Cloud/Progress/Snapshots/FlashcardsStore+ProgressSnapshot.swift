import Foundation

@MainActor
extension FlashcardsStore {
    private struct ProgressSummaryRenderInputs {
        let scopeKey: ProgressSummaryScopeKey
        let localFallbackSummary: ProgressSummary
        let mergedActiveReviewDates: Set<String>
        let pendingLocalOverlayState: ProgressPendingLocalOverlayState
        let reports: ProgressStudyReports
        let additions: [ProgressReviewEventSource]
    }

    func prepareProgressScope(now: Date) throws -> ProgressScopeKey {
        let previousScopeKey = self.progressObservedScopeKey

        let changedServer = self.progressStudyState.serverRevision != self.cloudServerIdentityRevision
        let database = try requireLocalDatabase(database: self.database)
        let serverOrigin = changedServer
            ? try loadCloudServerOverride(userDefaults: self.userDefaults, decoder: self.decoder)?.customOrigin
            : self.progressStudyState.revisions["server"]
        let (study, refreshes, workspaceIds) = try ProgressStudyState.read(
            database: database, membership: self.progressStudyState.membership,
            serverRevision: self.cloudServerIdentityRevision, serverOrigin: serverOrigin
        )
        let scopeKey = try self.currentProgressScopeKey(now: now, workspaceIds: workspaceIds)
        let changedHistory = self.progressStudyState != study
        if previousScopeKey != scopeKey || changedHistory {
            if study.membership != self.progressStudyState.membership || changedServer
                || previousScopeKey?.linkedUserId != scopeKey.linkedUserId {
                self.applyProgressLeaderboardSnapshot(snapshot: nil)
            }
            var regradeSource: ReviewProgressBadgeSource?
            if changedHistory {
                let cache = self.progressReviewedAtClientCache?.practice
                let source = self.reviewProgressBadgeSource ?? cache?.regradeSource
                self.resetStudyProjections()
                if let source, self.matchesPracticeIdentity(source.identity),
                   let identity = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey).practiceIdentity,
                   try source.identity == identity || source.identity.isYesterday(for: identity),
                   try study.onlyUndidToday(since: self.progressStudyState, today: source.scopeKey.to) {
                    regradeSource = source
                }
            }
            self.progressStudyState = study
            let summaryBase = try self.loadPersistedProgressSummaryServerBase(
                scopeKey: progressSummaryScopeKey(seriesScopeKey: scopeKey)
            )
            let seriesBase = try self.loadPersistedProgressSeriesServerBase(scopeKey: scopeKey)
            self.progressObservedScopeKey = scopeKey
            self.progressReviewedAtClientRevision += 1
            self.progressReviewScheduleLocalRevision += 1
            let summaryCoverage = summaryBase?.serverBase.reviewHistoryWatermarks.cancellationCoverage ?? [:]
            let seriesCoverage = seriesBase?.serverBase.reviewHistoryWatermarks.cancellationCoverage ?? [:]
            var coverage = study.cursors.merging(summaryCoverage, uniquingKeysWith: max)
            coverage.merge(seriesCoverage, uniquingKeysWith: max)
            if let userId = scopeKey.linkedUserId {
                coverage.merge(try database.observedProgressCoverage(userId: userId), uniquingKeysWith: max)
            }
            if let activity = try self.activeConfirmedActivity(database: database) {
                coverage.merge(activity.coverage, uniquingKeysWith: max)
            }
            let scheduleBase = self.loadPersistedReviewScheduleServerBase(
                scopeKey: reviewScheduleScopeKey(seriesScopeKey: scopeKey)
            )
            let scheduleCoverage = scheduleBase?.serverBase.reviewHistoryWatermarks.cancellationCoverage ?? [:]
            coverage.merge(scheduleCoverage, uniquingKeysWith: max)
            coverage = coverage.filter { study.membership.includes($0.key) }
            if coverage == self.progressCancellationCoverage, let regradeSource {
                self.progressReviewedAtClientCache?.practice.regradeSource = regradeSource
            }
            self.progressCancellationCoverage = coverage
            self.progressSummaryServerBaseCache = summaryCoverage == coverage ? summaryBase : nil
            self.progressSeriesServerBaseCache = seriesCoverage == coverage ? seriesBase : nil
            self.progressReviewScheduleServerBaseCache = scheduleCoverage == coverage ? scheduleBase : nil
            self.progressLeaderboardServerBaseCache = self.loadPersistedProgressLeaderboardServerBase(
                scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
            )
            self.progressStreakLeaderboardServerBaseCache = self.loadPersistedProgressStreakLeaderboardServerBase(
                scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: scopeKey)
            )
            self.clearProgressErrorMessage()
            if previousScopeKey != nil || !study.pending.isEmpty {
                self.invalidateProgress(
                    scopeKey: scopeKey,
                    summaryScopeKey: progressSummaryScopeKey(seriesScopeKey: scopeKey)
                )
            }
        }

        self.progressStudyRefreshes = refreshes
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

    private func activeConfirmedActivity(database: LocalDatabase) throws -> ProgressConfirmedActivity? {
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        guard let ownerId = try database.workspaceSyncStateStore.progressPracticeOwnerId(settings: settings) else { return nil }
        return try self.loadConfirmedActivity(ownerId: ownerId)
    }

    private func prepareStudyReports(
        sources: ProgressReviewedAtClientSources, scope: ProgressScopeKey
    ) throws -> ProgressStudyReports {
        var reports = ProgressStudyReports(summary: self.progressSummaryServerBaseCache, series: self.progressSeriesServerBaseCache)
        guard !sources.undos.isEmpty || reports.summary == nil || reports.series == nil else { return reports }
        let activity = try self.activeConfirmedActivity(database: requireLocalDatabase(database: self.database))
        let saved = activity?.coverage == self.progressCancellationCoverage ? activity : nil
        reports.activity = saved
        guard !sources.undos.isEmpty else { return reports }
        // Yesterday's reports can prove which modes contributed to saved dates, but cannot render today's scope.
        var evidence = reports
        if evidence.summary == nil, let saved, let key = saved.summaryScope,
           let prior = try self.loadPersistedProgressSummaryServerBase(scopeKey: key),
           prior.practiceHistoryOwnerId == saved.practiceHistoryOwnerId,
           prior.serverBase.reviewHistoryWatermarks.cancellationCoverage == saved.coverage {
            evidence.summary = prior
        }
        if evidence.series == nil, let saved, let key = saved.seriesScope,
           let prior = try self.loadPersistedProgressSeriesServerBase(scopeKey: key),
           prior.practiceHistoryOwnerId == saved.practiceHistoryOwnerId,
           prior.serverBase.reviewHistoryWatermarks.cancellationCoverage == saved.coverage {
            evidence.series = prior
        }
        try reports.apply(sources, scope: scope, evidence: evidence)
        return reports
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
        var reports = try self.prepareStudyReports(sources: reviewedAtClientSources, scope: scopeKey)
        if reports.needsRefresh {
            self.progressSummaryInvalidatedScopeKeys.insert(summaryScopeKey)
            self.progressSeriesInvalidatedScopeKeys.insert(scopeKey)
        }
        let additions = reviewedAtClientSources.additions(to: reports.series?.serverBase)
        try reviewedAtClientSources.includeEarlierStudy(in: &reports, additions: additions, scope: scopeKey)
        self.prepareProgressPractice(scopeKey: scopeKey, pendingReviewDates: pendingLocalOverlayActiveDates, reports: reports)
        let localFallbackSummary: ProgressSummary
        if let replay = reports.undoActivity.summary {
            localFallbackSummary = replay
        } else if reports.summary == nil && !reports.removedDates.isEmpty {
            let practiceDates = reviewedAtClientSources.practiceDays.values.flatMap { $0.map(\.date) }
            localFallbackSummary = try provisionalProgressSummary(
                active: mergedActiveReviewDates.union(practiceDates), today: scopeKey.to
            )
        } else {
            localFallbackSummary = try makeProgressSummary(
                reviewDates: localFallbackActiveDates,
                timeZone: summaryScopeKey.timeZone,
                generatedAt: progressReferenceDate(
                    localDate: scopeKey.to,
                    timeZoneIdentifier: summaryScopeKey.timeZone
                )
            )
        }

        return ProgressSummaryRenderInputs(
            scopeKey: summaryScopeKey,
            localFallbackSummary: localFallbackSummary,
            mergedActiveReviewDates: mergedActiveReviewDates,
            pendingLocalOverlayState: reviewedAtClientSources.pendingLocalOverlayState, reports: reports, additions: additions
        )
    }

    private func renderProgressSummary(inputs: ProgressSummaryRenderInputs) throws -> ProgressRenderedSummary {
        try makeProgressRenderedSummary(
            serverBase: inputs.reports.summary,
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
            guard self.progressStudyState.membership.includes(change.scope.workspaceId) else { return }
            self.invalidateProgressSummaryAndSeries(
                scopeKey: scopeKey, summaryScopeKey: progressSummaryScopeKey(seriesScopeKey: scopeKey)
            )
            self.progressReviewedAtClientRevision += 1
            self.progressSnapshotPublishedClientRevision = nil
            self.progressStreakLeaderboardPublishedClientRevision = nil
            self.scheduleDeferredProgressRefresh()
            let cache = self.progressReviewedAtClientCache?.practice
            cache?.load?.cancel()
            cache?.request = nil
            cache?.projection = nil
            let study = self.progressStudyState
            let coverage = self.progressCancellationCoverage
            let workspaceId = change.scope.workspaceId
            let behind = self.progressStudyState.cursors[workspaceId, default: 0] < self.progressCancellationCoverage[workspaceId, default: 0]
            let day = change.localAttempt?.answeredLocalDate ?? scopeKey.to
            guard let identity = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey).practiceIdentity,
                  day != scopeKey.to || cache?.answeredToday != identity,
                  try await hasPracticeOnDate(
                    databaseURL: databaseURL, change: change, localDate: day, behind: behind
                  ),
                  self.localDatabaseURL == databaseURL, self.workspace?.workspaceId == workspaceId else { return }
            let currentScope = try self.prepareProgressScope(now: Date())
            guard let current = self.makeProgressReviewedAtClientCacheKey(scopeKey: currentScope).practiceIdentity,
                  try identity == current || identity.isYesterday(for: current) else { return }
            let currentCache = self.progressReviewedAtClientCache?.practice
            if currentCache !== cache || self.progressStudyState != study || self.progressCancellationCoverage != coverage {
                // A receipt or midnight refresh can race the read. Recheck only the saved ID against fresh exclusions.
                guard let attempt = change.localAttempt, let database = self.database,
                      try hasEffectivePracticeAttempt(core: database.core, scope: change.scope, attempt: attempt) else { return }
            }
            if day != currentScope.to {
                try self.applyPreviousDayReviewIfNeeded(day: day, scopeKey: currentScope)
                return
            }
            guard currentCache?.answeredToday != current else { return }
            let summary = try self.badgeAfterAnswerToday(scopeKey: currentScope)
            currentCache?.answeredToday = current
            self.applyReviewProgressBadgeSummary(summary: summary, scopeKey: currentScope)
        } catch {
            if !isRequestCancellationError(error: error) { self.presentTechnicalError(error) }
        }
    }

    func applyPreviousDayReviewIfNeeded(day: String, scopeKey: ProgressScopeKey) throws {
        guard let identity = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey).practiceIdentity,
              day == (try progressShiftLocalDateForStore(value: scopeKey.to, offsetDays: -1)) else {
            if self.reviewProgressBadgeSource?.scopeKey != scopeKey {
                self.reviewProgressBadgeSource = nil
                self.applyReviewProgressBadgeState(badgeState: makeEmptyReviewProgressBadgeState())
            }
            return
        }
        let summary = try progressBadgeAfterYesterdayAnswer(
            identity: identity, day: day, badge: self.reviewProgressBadgeSource,
            regrade: self.progressReviewedAtClientCache?.practice.regradeSource
        )
        self.applyReviewProgressBadgeSummary(summary: summary, scopeKey: scopeKey)
    }

    func badgeAfterAnswerToday(scopeKey: ProgressScopeKey) throws -> ProgressSummary {
        guard let identity = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey).practiceIdentity else {
            throw LocalStoreError.uninitialized("Progress badge requires an active installation")
        }
        return try progressBadgeAfterAnswer(
            identity: identity, badge: self.reviewProgressBadgeSource,
            regrade: self.progressReviewedAtClientCache?.practice.regradeSource,
            study: self.progressStudyState, serverSummary: self.progressSummaryServerBaseCache?.serverBase.summary
        )
    }

    private func prepareProgressPractice(
        scopeKey: ProgressScopeKey, pendingReviewDates: Set<String>, reports: ProgressStudyReports
    ) {
        guard let entry = self.progressReviewedAtClientCache, let identity = entry.key.practiceIdentity,
              identity.scopeKey == scopeKey, let databaseURL = self.localDatabaseURL else { return }
        let cache = entry.practice
        if cache.projection?.summary != nil, pendingReviewDates.contains(scopeKey.to) {
            cache.answeredToday = identity
        }
        let request = ProgressPracticeRequest(
            identity: identity, reviewRevision: entry.key.revision,
            summary: reports.summary, lifetimeReport: self.progressSummaryServerBaseCache,
            series: reports.series, removedDates: reports.removedDates, activity: reports.activity,
            undoActivity: reports.undoActivity,
            coverage: self.progressCancellationCoverage
        )
        guard cache.request != request else { return }
        cache.load?.cancel()
        if cache.request?.summary != request.summary || cache.request?.series != request.series
            || cache.request?.removedDates != request.removedDates || cache.request?.activity != request.activity
            || cache.request?.undoActivity != request.undoActivity || cache.request?.lifetimeReport != request.lifetimeReport {
            cache.projection = nil
        }
        cache.request = request
        let reviewSources = entry.sources
        cache.load = Task { @MainActor [weak self, weak cache] in
            do {
                let result = try await request.readProjection(databaseURL: databaseURL, reviewSources: reviewSources)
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
           let badge = self.reviewProgressBadgeSource, badge.identity == identity, badge.summary.hasReviewedToday {
            return badge.summary
        }
        let projected = entry.practice.projection?.summary ?? summary
        guard !projected.hasReviewedToday else { return projected }
        if !answeredToday {
            guard let report = entry.practice.request?.summary,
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
            reviewEvents: summaryInputs.additions,
            requestRange: progressRequestRange(scopeKey: scopeKey)
        )
        let renderedSeries = try makeProgressRenderedSeries(
            serverBase: summaryInputs.reports.series,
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

    private func canUseLocalReviewSchedule(workspaceIds: [String]) -> Bool {
        !workspaceIds.isEmpty && self.progressCancellationCoverage == self.progressStudyState.cursors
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
        guard self.canUseLocalReviewSchedule(workspaceIds: workspaceIds) else {
            self.applyReviewScheduleSnapshot(snapshot: nil)
            return
        }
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
        guard self.canUseLocalReviewSchedule(workspaceIds: workspaceIds) else {
            return ProgressReviewScheduleRenderedServerBase(
                renderedSchedule: serverBaseSchedule, sourceState: .serverBase, usesUserWideLocalOverlay: false
            )
        }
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
        if snapshot.state == .awaitingServerData {
            self.progressLeaderboardInvalidatedScopeKeys.insert(scopeKey)
            if let key = self.progressObservedScopeKey,
               self.progressReviewedAtClientCache?.sources.settledUndoEvents.contains(where: { $0.cancelledBy == nil }) == true {
                self.progressSummaryInvalidatedScopeKeys.insert(progressSummaryScopeKey(seriesScopeKey: key))
            }
        }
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

        guard var cachedServerBase = self.progressLeaderboardServerBaseCache,
              cachedServerBase.scopeKey == scopeKey else {
            return makeProgressLeaderboardPlaceholderSnapshot(
                scopeKey: scopeKey,
                state: .awaitingServerData
            )
        }

        let reviewedAtClientSources = try self.loadProgressReviewedAtClientSources()
        var excludedIds = cachedServerBase.excludedReviewIds ?? []
        if cachedServerBase.serverBase.status == .ready, !reviewedAtClientSources.undispatchedStudyOperations.isEmpty {
            let database = try requireLocalDatabase(database: self.database)
            let undispatched = try database.undispatchedLeaderboardReviews(scopeKey: scopeKey)
            if !undispatched.isSubset(of: excludedIds) {
                excludedIds.formUnion(undispatched)
                cachedServerBase.excludedReviewIds = excludedIds
                try self.persistProgressLeaderboardServerBase(serverBase: cachedServerBase)
                self.progressLeaderboardServerBaseCache = cachedServerBase
            }
        }
        return try makeProgressLeaderboardSnapshot(
            leaderboard: cachedServerBase.serverBase,
            scopeKey: scopeKey,
            canonicalQualifiedReviewEvents: reviewedAtClientSources.leaderboardEvents(excludedIds: excludedIds),
            pendingQualifiedReviewEvents: [],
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

        if let payload = cachedServerBase.serverBase.readyPayload, let personalStreakDays,
           let entry = self.progressReviewedAtClientCache, let request = entry.practice.request {
            let removedDay = !request.removedDates.isEmpty
            let hasNewReport = !request.coverage.isEmpty && request.summary != nil
            if removedDay || hasNewReport {
                try validateProgressStreakLeaderboard(leaderboard: cachedServerBase.serverBase)
                return try makeProgressStreakLeaderboardSnapshot(
                    readyPayload: payload, scopeKey: scopeKey, viewerDays: personalStreakDays
                )
            }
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
        self.reviewProgressBadgeSource = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey).practiceIdentity.map {
            ReviewProgressBadgeSource(identity: $0, summary: summary)
        }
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
        if let snapshot {
            self.applyReviewProgressBadgeSummary(summary: snapshot.summary, scopeKey: snapshot.scopeKey)
        } else {
            self.reviewProgressBadgeSource = nil
            self.applyReviewProgressBadgeState(badgeState: makeEmptyReviewProgressBadgeState())
            self.applyReviewScheduleSnapshot(snapshot: nil)
            self.applyProgressLeaderboardSnapshot(snapshot: nil)
            self.applyProgressStreakLeaderboardSnapshot(snapshot: nil)
        }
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
        return try await self.preloadProgressReviewedAtClientSourcesOffMain(scopeKey: scopeKey)
    }

    func preloadProgressReviewedAtClientSourcesOffMain(scopeKey: ProgressScopeKey) async throws -> Bool {
        let cacheKey = self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey)
        if self.progressReviewedAtClientCache?.key == cacheKey {
            return true
        }

        let database = try requireLocalDatabase(database: self.database)
        let workspaceIds = try self.loadCanonicalProgressWorkspaceIds(database: database)
        let sources = try await loadProgressReviewedAtClientSourcesInBackground(
            databaseURL: database.databaseURL,
            workspaceIds: workspaceIds,
            installationId: cacheKey.installationId,
            cancellationCoverage: self.progressCancellationCoverage
        )
        // A rating or sync during the read bumped the revision and owns the next read.
        guard self.progressObservedScopeKey == scopeKey,
              self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey) == cacheKey else {
            return false
        }

        self.progressReviewedAtClientCache = self.makeProgressCacheEntry(key: cacheKey, sources: sources)
        return true
    }

    func hasCurrentProgressReviewedAtClientSources(scopeKey: ProgressScopeKey) -> Bool {
        self.progressObservedScopeKey == scopeKey
            && self.progressReviewedAtClientCache?.key == self.makeProgressReviewedAtClientCacheKey(scopeKey: scopeKey)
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
            // Midnight can publish a fresh cache before yesterday's last save completes.
            if let identity = key.practiceIdentity, let prior = previous?.key.practiceIdentity,
               prior.sameOwner(as: identity), prior.scopeKey.to < identity.scopeKey.to {
                practice.regradeSource = ReviewProgressBadgeSource.preferredCheckpoint(
                    badge: self.reviewProgressBadgeSource, regrade: previous?.practice.regradeSource
                ) { $0 == prior }
            }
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
            sources: try database.core.inReadTransaction {
                try readProgressReviewedAtClientSources(
                    database: database, workspaceIds: workspaceIds, installationId: cacheKey.installationId,
                    cancellationCoverage: self.progressCancellationCoverage
                )
            }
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

    private func currentProgressScopeKey(now: Date, workspaceIds: [String]) throws -> ProgressScopeKey {
        let requestRange = try makeProgressRequestRange(
            now: now,
            timeZone: .current,
            dayCount: recentProgressHistoryDayCount
        )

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
        try self.progressStudyState.membership.workspaceIds(store: database.workspaceSettingsStore)
    }
}

/// The summary behind the Review streak badge, patched in memory per rating.
struct ReviewProgressBadgeSource: Hashable, Sendable {
    let identity: ProgressPracticeIdentity
    let summary: ProgressSummary

    var scopeKey: ProgressScopeKey { identity.scopeKey }

    static func preferredCheckpoint(
        badge: Self?, regrade: Self?, matches: (ProgressPracticeIdentity) -> Bool
    ) -> Self? {
        let sources = [badge, regrade].compactMap { $0 }.filter { matches($0.identity) }
        return sources.first { !$0.summary.isProvisional } ?? sources.first
    }
}

private extension ProgressPracticeIdentity {
    func sameOwner(as current: Self) -> Bool {
        installationId == current.installationId && serverRevision == current.serverRevision
            && scopeKey.cloudState == current.scopeKey.cloudState && scopeKey.linkedUserId == current.scopeKey.linkedUserId
            && scopeKey.workspaceMembershipKey == current.scopeKey.workspaceMembershipKey
    }

    func isYesterday(for current: Self) throws -> Bool {
        try sameOwner(as: current) && scopeKey.to == progressShiftLocalDateForStore(value: current.scopeKey.to, offsetDays: -1)
    }
}

func progressBadgeAfterYesterdayAnswer(
    identity: ProgressPracticeIdentity, day: String, badge: ReviewProgressBadgeSource?, regrade: ReviewProgressBadgeSource?
) throws -> ProgressSummary {
    let current = badge?.identity == identity ? badge?.summary : nil
    let today = identity.scopeKey.to
    let activeToday = current?.hasReviewedToday == true
    let checkpoint = ReviewProgressBadgeSource.preferredCheckpoint(badge: badge, regrade: regrade) {
        $0.scopeKey.to == day && $0.sameOwner(as: identity)
    }
    let earned: ProgressSummary
    if let checkpoint {
        earned = checkpoint.summary.hasReviewedToday ? checkpoint.summary
            : try progressSummaryByApplyingTodayReviewOverlay(serverBase: checkpoint.summary, referenceLocalDate: day)
    } else {
        earned = try provisionalProgressSummary(active: [day], today: day)
    }
    let rolled = ProgressSummary(
        currentStreakDays: earned.currentStreakDays, longestStreakDays: earned.longestStreakDays,
        hasReviewedToday: false, lastReviewedOn: earned.lastReviewedOn, activeReviewDays: earned.activeReviewDays,
        streakFreeze: earned.streakFreeze, isProvisional: earned.isProvisional
    )
    let result = activeToday
        ? try progressSummaryByApplyingTodayReviewOverlay(serverBase: rolled, referenceLocalDate: today) : rolled
    if var current, current.currentStreakDays > result.currentStreakDays
        || (current.currentStreakDays == result.currentStreakDays && result.isProvisional) {
        // A longer refreshed streak already counted yesterday, possibly as a freeze.
        if current.lastReviewedOn != day { current.isProvisional = true }
        return current
    }
    return result
}

func progressBadgeAfterAnswer(
    identity: ProgressPracticeIdentity, badge: ReviewProgressBadgeSource?, regrade: ReviewProgressBadgeSource?,
    study: ProgressStudyState, serverSummary: ProgressSummary?
) throws -> ProgressSummary {
    let scope = identity.scopeKey
    let today = scope.to
    let current = badge?.identity == identity ? badge?.summary : nil
    let checkpoint = regrade?.identity == identity ? regrade?.summary : nil
    let effective = current?.isProvisional == true ? checkpoint ?? current : current ?? checkpoint
    let base = effective ?? (study.pending.isEmpty ? serverSummary : nil)
    if let base {
        return base.hasReviewedToday ? base
            : try progressSummaryByApplyingTodayReviewOverlay(serverBase: base, referenceLocalDate: today)
    }
    if let badge, badge.summary.hasReviewedToday, try badge.identity.isYesterday(for: identity) {
        return try progressSummaryByApplyingTodayReviewOverlay(serverBase: badge.summary, referenceLocalDate: today)
    }
    return try provisionalProgressSummary(active: [today], today: today)
}

func readProgressReviewedAtClientSources(
    database: LocalDatabase,
    workspaceIds: [String],
    installationId: String?,
    cancellationCoverage: [String: Int64]
) throws -> ProgressReviewedAtClientSources {
    var personal: [ProgressReviewEventSource] = []
    var pending: [ProgressReviewEventSource] = []
    var undos: [ProgressPendingUndo] = []
    var staleWorkspaces = Set<String>()
    var studyWorkspaces: [String: String] = [:]
    var reviewEvidence: [String: ProgressReviewEvidence] = [:]
    var absentThrough: [String: Int64] = [:]
    var practiceDays: [String: [ProgressPracticeDay]] = [:]
    var practiceOwners: [String: String] = [:]
    var practiceCursors: [String: Int64] = [:]
    var confirmedPractice: [String: [StudyStackEntry]] = [:]
    var settledUndoEvents: [ProgressQualifiedReviewEventSource] = []
    // A frozen ranking can still include a removed workspace, even after its shell and cursors are gone.
    if let userId = try database.workspaceSettingsStore.loadCloudSettings().linkedUserId {
        settledUndoEvents = try database.core.query(
            sql: "SELECT retirement_confirmed_by FROM study_progress_membership WHERE owner_id = ?",
            values: [.text(try ReviewModeScope.linkedOwnerId(userId: userId))]
        ) { statement in
            ProgressQualifiedReviewEventSource(
                reviewEventId: nil, reviewedAtClient: nil, cancelled: true,
                cancelledBy: DatabaseCore.columnOptionalInt64(statement: statement, index: 0)
            )
        }
    }
    let cached = Set(workspaceIds)
    for (workspaceId, sequence) in cancellationCoverage where sequence > 0 && !cached.contains(workspaceId) {
        try Task.checkCancellation()
        let scope = try database.reviewModeScope(workspaceId: workspaceId)
        let store = ReviewModeStore(core: database.core, scope: scope)
        settledUndoEvents += try store.leaderboardCancellations(missingThrough: sequence)
    }
    for workspaceId in workspaceIds {
        try Task.checkCancellation()
        let scope = try database.reviewModeScope(workspaceId: workspaceId)
        let store = ReviewModeStore(core: database.core, scope: scope)
        let excluded = try database.studyExcludedActionIds(scope: scope)
        let checkpoint = try store.progressCancellationCheckpoint()
        let missingThrough = cancellationCoverage[workspaceId].flatMap { $0 > checkpoint.cursor ? $0 : nil }
        let behind = checkpoint.hasMore || missingThrough != nil
        if behind { staleWorkspaces.insert(workspaceId) }
        let stack = try store.confirmedStack()
        let confirmed = Set(stack.map(\.actionId))
        let evidence = try store.progressReviewEvidence()
        let reviewCursor = try database.loadLastAppliedReviewSequenceId(workspaceId: workspaceId)
        let practiceState = try database.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope)
        practiceOwners[workspaceId] = practiceState.practiceOwnerId
        let practiceCursor = practiceState.lastAppliedPracticeSequenceId
        if !behind { practiceCursors[workspaceId] = practiceCursor }
        let local = Set(try database.core.query(
            sql: "SELECT action_id FROM study_local_actions WHERE workspace_id = ? AND owner_id = ? AND rejected = 0",
            values: scope.bindings
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
        let undispatched = Set(try database.core.query(
            sql: """
            SELECT entity_id FROM outbox WHERE \(ReviewModeStore.pendingStudySQL) AND entity_type = 'study_action'
              AND NOT EXISTS (SELECT 1 FROM study_progress_dispatch d WHERE d.operation_id = outbox.operation_id)
            """, values: scope.bindings
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
        for id in local.union(evidence.keys) { studyWorkspaces[id] = workspaceId }
        for id in local where evidence[id]?.through == nil {
            absentThrough[id] = undispatched.contains(id) && !confirmed.contains(id) && evidence[id] == nil
                ? Int64.max : reviewCursor
        }
        reviewEvidence.merge(evidence) { _, latest in latest }
        let pendingUndos = try store.pendingProgressUndos(confirmed: evidence, absentThrough: absentThrough, practiceCursor: practiceCursor)
        undos += pendingUndos
        var seen = Set<String>()
        if let installationId {
            let payloads = try database.loadPendingReviewEventPayloads(workspaceId: workspaceId, installationId: installationId)
            for payload in payloads where !excluded.contains(payload.reviewEventId) {
                guard let rating = ReviewRating(rawValue: payload.rating) else {
                    throw LocalStoreError.validation("Invalid pending rating \(payload.rating) in \(workspaceId)")
                }
                let event = ProgressReviewEventSource(
                    reviewEventId: payload.reviewEventId, reviewedAtClient: payload.reviewedAtClient,
                    reviewedTimeZone: payload.reviewedTimeZone, rating: rating
                )
                if !behind || (undispatched.contains(event.reviewEventId) && evidence[event.reviewEventId] == nil)
                    || !local.contains(event.reviewEventId) {
                    pending.append(event)
                    personal.append(event)
                    seen.insert(event.reviewEventId)
                }
            }
        }
        settledUndoEvents += try store.leaderboardCancellations(missingThrough: missingThrough)
        if checkpoint.hasMore {
            // The next page can extend past every observed report.
            settledUndoEvents.append(ProgressQualifiedReviewEventSource(
                reviewEventId: nil, reviewedAtClient: nil, cancelled: true
            ))
        }
        guard !behind else { continue }
        // Shared history carries a replica but no reviewer. The private stack can precede its raw page.
        for entry in stack where entry.payload.kind == .reviewRating && !excluded.contains(entry.actionId) {
            if let event = entry.progressEvent, seen.insert(entry.actionId).inserted {
                personal.append(event)
                studyWorkspaces[entry.actionId] = workspaceId
            }
        }
        confirmedPractice[workspaceId] = stack.filter {
            $0.payload.kind == .practiceRating && !excluded.contains($0.actionId)
        }
        for event in try database.loadReviewEvents(workspaceId: workspaceId) {
            let id = event.reviewEventId
            guard event.replicaId == installationId || local.contains(id) || evidence[id] != nil else { continue }
            guard !excluded.contains(id), seen.insert(id).inserted else { continue }
            personal.append(ProgressReviewEventSource(
                reviewEventId: event.reviewEventId, reviewedAtClient: event.reviewedAtClient,
                reviewedTimeZone: event.reviewedTimeZone, rating: event.rating
            ))
        }
    }

    if !undos.isEmpty {
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        let activeOwner = try database.workspaceSyncStateStore.progressPracticeOwnerId(settings: settings)
        for workspaceId in workspaceIds {
            guard practiceOwners[workspaceId] == activeOwner else {
                practiceCursors[workspaceId] = nil
                confirmedPractice[workspaceId] = nil
                continue
            }
            let scope = try database.reviewModeScope(workspaceId: workspaceId)
            practiceDays[workspaceId] = try ReviewModeStore(core: database.core, scope: scope).progressPracticeDays(
                cursor: practiceCursors[workspaceId, default: 0], behind: staleWorkspaces.contains(workspaceId)
            )
        }
    }
    return ProgressReviewedAtClientSources(
        canonicalReviewEvents: personal, pendingReviewEvents: pending,
        canonicalQualifiedReviewEvents: personal.compactMap(\.qualified),
        undos: undos, undispatchedStudyOperations: try database.undispatchedStudyOperations(),
        staleWorkspaces: staleWorkspaces, studyWorkspaces: studyWorkspaces,
        reviewEvidence: reviewEvidence, absentThrough: absentThrough, practiceDays: practiceDays,
        practiceCursors: practiceCursors, confirmedPractice: confirmedPractice,
        settledUndoEvents: settledUndoEvents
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
