import Foundation
import XCTest
@testable import Flashcards

final class ProgressSyncCompletionTests: ProgressStoreTestCase {
    func testCloudSyncResultRequiresScheduleImpactForPulledCardReviewScheduleRefresh() {
        let textOnlyPulledCardResult = CloudSyncResult(
            appliedPullChangeCount: 1,
            reviewScheduleImpactingPullChangeCount: 0,
            changedEntityTypes: [.card],
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: 0,
            cleanedUpReviewEventOperationCount: 0,
            cleanedUpReviewScheduleImpactingOperationCount: 0,
            entitlement: nil
        )
        let schedulePulledCardResult = CloudSyncResult(
            appliedPullChangeCount: 1,
            reviewScheduleImpactingPullChangeCount: 1,
            changedEntityTypes: [.card],
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: 0,
            cleanedUpReviewEventOperationCount: 0,
            cleanedUpReviewScheduleImpactingOperationCount: 0,
            entitlement: nil
        )
        let pulledReviewHistoryResult = CloudSyncResult(
            appliedPullChangeCount: 1,
            reviewScheduleImpactingPullChangeCount: 0,
            changedEntityTypes: [.reviewEvent],
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: 0,
            cleanedUpReviewEventOperationCount: 0,
            cleanedUpReviewScheduleImpactingOperationCount: 0,
            entitlement: nil
        )

        XCTAssertTrue(textOnlyPulledCardResult.reviewDataChanged)
        XCTAssertFalse(textOnlyPulledCardResult.reviewScheduleDataChanged)
        XCTAssertTrue(schedulePulledCardResult.reviewScheduleDataChanged)
        XCTAssertTrue(pulledReviewHistoryResult.reviewProgressDataChanged)
        XCTAssertFalse(pulledReviewHistoryResult.reviewScheduleDataChanged)
    }

    @MainActor
    func testHandleProgressSyncCompletionDoesNotRefreshProgressForNonReviewOutboxAcknowledgement() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: "2026-04-02T15:50:57.000Z"
        )

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01"],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .progress)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        let initialReviewScheduleCallCount = context.cloudSyncService.loadProgressReviewScheduleCallCount

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 0,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 1,
                acknowledgedReviewEventOperationCount: 0,
                acknowledgedReviewScheduleImpactingOperationCount: 0,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )

        XCTAssertEqual(
            initialSummaryCallCount,
            context.cloudSyncService.loadProgressSummaryCallCount
        )
        XCTAssertEqual(
            initialSeriesCallCount,
            context.cloudSyncService.loadProgressSeriesCallCount
        )
        XCTAssertEqual(
            initialReviewScheduleCallCount,
            context.cloudSyncService.loadProgressReviewScheduleCallCount
        )
    }

    @MainActor
    func testHandleProgressSyncCompletionRefreshesReviewScheduleForScheduleImpactingOutboxAcknowledgement() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [:],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: [],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .progress)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        let initialReviewScheduleCallCount = context.cloudSyncService.loadProgressReviewScheduleCallCount
        context.cloudSyncService.serverReviewSchedule = makeTestReviewSchedule(
            timeZone: requestRange.timeZone,
            countsByBucketKey: [
                .days1To7: 3
            ],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        try database.workspaceSyncStateStore.recordReviewScheduleChange(workspaceId: workspace.workspaceId)
        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 0,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 1,
                acknowledgedReviewEventOperationCount: 0,
                acknowledgedReviewScheduleImpactingOperationCount: 1,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )

        XCTAssertEqual(initialSummaryCallCount, context.cloudSyncService.loadProgressSummaryCallCount)
        XCTAssertEqual(initialSeriesCallCount, context.cloudSyncService.loadProgressSeriesCallCount)
        XCTAssertEqual(
            initialReviewScheduleCallCount + 1,
            context.cloudSyncService.loadProgressReviewScheduleCallCount
        )
        let reviewScheduleSnapshot = try XCTUnwrap(context.store.reviewScheduleSnapshot)
        XCTAssertEqual(.serverBase, reviewScheduleSnapshot.sourceState)
        XCTAssertFalse(reviewScheduleSnapshot.isApproximate)
        XCTAssertEqual(3, reviewScheduleCount(snapshot: reviewScheduleSnapshot, key: .days1To7))
    }

    @MainActor
    func testHandleProgressSyncCompletionMarksReviewScheduleDirtyForMixedAckAndPullChanges() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [:],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: [],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        await context.store.refreshProgressIfNeeded(now: now)
        let scopeKey = try XCTUnwrap(context.store.progressObservedScopeKey)
        let scheduleScopeKey = reviewScheduleScopeKey(seriesScopeKey: scopeKey)
        context.store.updateCurrentVisibleTab(tab: .library)

        let cachedChangeTokens = context.store.progressReviewScheduleServerBaseCache?.changeTokens
        try database.workspaceSyncStateStore.recordReviewScheduleChange(workspaceId: workspace.workspaceId)
        try database.workspaceSyncStateStore.markRemoteCardRefreshPending(workspaceId: workspace.workspaceId, reviewScheduleImpact: true)

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 1,
                reviewScheduleImpactingPullChangeCount: 1,
                changedEntityTypes: [.card],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 1,
                acknowledgedReviewEventOperationCount: 0,
                acknowledgedReviewScheduleImpactingOperationCount: 1,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )

        XCTAssertEqual(context.store.progressReviewScheduleServerBaseCache?.changeTokens, cachedChangeTokens)
        XCTAssertTrue(context.store.hasUnrefreshedProgressReviewScheduleChanges(scopeKey: scheduleScopeKey))
        XCTAssertTrue(context.store.progressReviewScheduleInvalidatedScopeKeys.contains(scheduleScopeKey))
        XCTAssertTrue(context.store.shouldRefreshProgressReviewSchedule(scopeKey: scheduleScopeKey))
    }

    @MainActor
    func testHandleProgressSyncCompletionRefreshesProgressForReviewEventOutboxAcknowledgement() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: "2026-04-02T15:50:57.000Z"
        )
        let setupOutboxEntries = try database.loadOutboxEntries(
            workspaceId: workspace.workspaceId,
            limit: Int.max
        )
        try database.deleteOutboxEntries(
            operationIds: setupOutboxEntries.filter { $0.operation.entityType == .card }.map(\.operationId)
        )
        let pendingReviewEntries = try database.loadOutboxEntries(
            workspaceId: workspace.workspaceId,
            limit: Int.max
        )
        XCTAssertEqual([.reviewEvent], pendingReviewEntries.map { $0.operation.entityType })
        XCTAssertFalse(pendingReviewEntries.contains { $0.reviewScheduleImpact })

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01"],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerReviewSchedule = makeTestReviewSchedule(
            timeZone: requestRange.timeZone,
            countsByBucketKey: [
                .today: 4
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }
        context.cloudSyncService.serverReviewSchedule = initialServerReviewSchedule

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .progress)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        let initialReviewScheduleCallCount = context.cloudSyncService.loadProgressReviewScheduleCallCount
        let initialReviewScheduleSnapshot = try XCTUnwrap(context.store.reviewScheduleSnapshot)
        let initialReviewScheduleScopeKey = initialReviewScheduleSnapshot.scopeKey
        XCTAssertEqual(.serverBase, initialReviewScheduleSnapshot.sourceState)
        XCTAssertEqual(4, reviewScheduleCount(snapshot: initialReviewScheduleSnapshot, key: .today))
        let outboxEntries = try database.loadOutboxEntries(workspaceId: workspace.workspaceId, limit: Int.max)
        try database.deleteOutboxEntries(operationIds: outboxEntries.map(\.operationId))
        context.cloudSyncService.loadProgressReviewScheduleError = LocalStoreError.validation(
            "Review schedule should not refresh for review event acknowledgement"
        )
        context.cloudSyncService.serverSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2,
                "2026-04-02": 1
            ],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )
        context.cloudSyncService.serverSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01", "2026-04-02"],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 0,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 1,
                acknowledgedReviewEventOperationCount: 1,
                acknowledgedReviewScheduleImpactingOperationCount: 0,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )

        XCTAssertEqual(
            initialSummaryCallCount + 1,
            context.cloudSyncService.loadProgressSummaryCallCount
        )
        XCTAssertEqual(
            initialSeriesCallCount + 1,
            context.cloudSyncService.loadProgressSeriesCallCount
        )
        XCTAssertEqual(
            initialReviewScheduleCallCount,
            context.cloudSyncService.loadProgressReviewScheduleCallCount
        )
        let progressSnapshot = try XCTUnwrap(context.store.progressSnapshot)
        XCTAssertEqual(.serverBase, progressSnapshot.summarySourceState)
        XCTAssertEqual(.serverBase, progressSnapshot.seriesSourceState)
        XCTAssertFalse(progressSnapshot.isApproximate)
        XCTAssertEqual(2, progressSnapshot.summary.activeReviewDays)
        XCTAssertEqual("2026-04-02", progressSnapshot.summary.lastReviewedOn)
        let reviewScheduleSnapshot = try XCTUnwrap(context.store.reviewScheduleSnapshot)
        XCTAssertEqual(initialReviewScheduleScopeKey, reviewScheduleSnapshot.scopeKey)
        XCTAssertEqual(.serverBase, reviewScheduleSnapshot.sourceState)
        XCTAssertEqual(4, reviewScheduleCount(snapshot: reviewScheduleSnapshot, key: .today))
        XCTAssertNotNil(context.store.progressReviewScheduleServerBaseCache)
        XCTAssertTrue(context.store.progressErrorState.reviewScheduleRefreshMessage.isEmpty)
    }

    @MainActor
    func testHandleProgressSyncCompletionRefreshesSummaryAndSeriesOnlyForPulledRemoteReviewHistory() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: "2026-04-02T15:50:57.000Z"
        )
        let setupOutboxEntries = try database.loadOutboxEntries(
            workspaceId: workspace.workspaceId,
            limit: Int.max
        )
        try database.deleteOutboxEntries(
            operationIds: setupOutboxEntries.filter { $0.operation.entityType == .card }.map(\.operationId)
        )
        let pendingReviewEntries = try database.loadOutboxEntries(
            workspaceId: workspace.workspaceId,
            limit: Int.max
        )
        XCTAssertEqual([.reviewEvent], pendingReviewEntries.map { $0.operation.entityType })
        XCTAssertFalse(pendingReviewEntries.contains { $0.reviewScheduleImpact })

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01"],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerReviewSchedule = makeTestReviewSchedule(
            timeZone: requestRange.timeZone,
            countsByBucketKey: [
                .today: 4
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }
        context.cloudSyncService.serverReviewSchedule = initialServerReviewSchedule

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .progress)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        let initialReviewScheduleCallCount = context.cloudSyncService.loadProgressReviewScheduleCallCount
        let initialReviewScheduleSnapshot = try XCTUnwrap(context.store.reviewScheduleSnapshot)
        XCTAssertEqual(.serverBase, initialReviewScheduleSnapshot.sourceState)
        XCTAssertEqual(4, reviewScheduleCount(snapshot: initialReviewScheduleSnapshot, key: .today))

        let outboxEntries = try database.loadOutboxEntries(workspaceId: workspace.workspaceId, limit: Int.max)
        try database.deleteOutboxEntries(operationIds: outboxEntries.map(\.operationId))
        context.cloudSyncService.loadProgressReviewScheduleError = LocalStoreError.validation(
            "Review schedule should not refresh for pulled review history"
        )
        context.cloudSyncService.serverSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2,
                "2026-04-02": 1
            ],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )
        context.cloudSyncService.serverSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01", "2026-04-02"],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 1,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [.reviewEvent],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 0,
                acknowledgedReviewEventOperationCount: 0,
                acknowledgedReviewScheduleImpactingOperationCount: 0,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )

        XCTAssertEqual(
            initialSummaryCallCount + 1,
            context.cloudSyncService.loadProgressSummaryCallCount
        )
        XCTAssertEqual(
            initialSeriesCallCount + 1,
            context.cloudSyncService.loadProgressSeriesCallCount
        )
        XCTAssertEqual(
            initialReviewScheduleCallCount,
            context.cloudSyncService.loadProgressReviewScheduleCallCount
        )
        let progressSnapshot = try XCTUnwrap(context.store.progressSnapshot)
        XCTAssertEqual(.serverBase, progressSnapshot.summarySourceState)
        XCTAssertEqual(.serverBase, progressSnapshot.seriesSourceState)
        XCTAssertFalse(progressSnapshot.isApproximate)
        XCTAssertEqual(2, progressSnapshot.summary.activeReviewDays)
        XCTAssertEqual("2026-04-02", progressSnapshot.summary.lastReviewedOn)
        let reviewScheduleSnapshot = try XCTUnwrap(context.store.reviewScheduleSnapshot)
        XCTAssertEqual(.serverBase, reviewScheduleSnapshot.sourceState)
        XCTAssertEqual(4, reviewScheduleCount(snapshot: reviewScheduleSnapshot, key: .today))
        XCTAssertTrue(context.store.progressErrorState.reviewScheduleRefreshMessage.isEmpty)
    }

    @MainActor
    func testHandleProgressSyncCompletionRefreshesProgressForStaleReviewEventCleanup() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: "2026-04-02T15:50:57.000Z"
        )

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01"],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .progress)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        context.cloudSyncService.serverSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2,
                "2026-04-03": 1
            ],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )
        context.cloudSyncService.serverSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01", "2026-04-03"],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 0,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 0,
                acknowledgedReviewEventOperationCount: 0,
                acknowledgedReviewScheduleImpactingOperationCount: 0,
                cleanedUpOperationCount: 1,
                cleanedUpReviewEventOperationCount: 1,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )

        XCTAssertEqual(
            initialSummaryCallCount + 1,
            context.cloudSyncService.loadProgressSummaryCallCount
        )
        XCTAssertEqual(
            initialSeriesCallCount + 1,
            context.cloudSyncService.loadProgressSeriesCallCount
        )
    }

    @MainActor
    func testHandleProgressSyncCompletionKeepsBadgeColoredWhenOutboxClearsBeforeServerSummaryCatchesUp() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        let timeZone = try XCTUnwrap(TimeZone(identifier: "UTC"))
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: try makeReviewedAtClientForTests(
                localDate: "2026-04-18",
                hour: 9,
                timeZoneIdentifier: timeZone.identifier
            )
        )

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: timeZone,
            dayCount: recentProgressHistoryDayCount
        )
        let staleServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [:],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let staleServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: [],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: staleServerSummary,
            serverSeries: staleServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        context.store.updateCurrentVisibleTab(tab: .review)
        await context.store.refreshReviewProgressBadgeIfNeeded(now: now)

        XCTAssertTrue(context.store.reviewProgressBadgeState.hasReviewedToday)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        let outboxEntries = try database.loadOutboxEntries(workspaceId: workspace.workspaceId, limit: Int.max)
        try database.deleteOutboxEntries(operationIds: outboxEntries.map(\.operationId))
        context.cloudSyncService.serverSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: [],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 0,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 1,
                acknowledgedReviewEventOperationCount: 1,
                acknowledgedReviewScheduleImpactingOperationCount: 0,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )
        // On Review, a sync refreshes the badges on the deferred path.
        await context.store.runDeferredProgressRefresh(now: now)
        await self.waitForProgressRefreshCallCounts(
            cloudSyncService: context.cloudSyncService,
            summaryCount: initialSummaryCallCount + 1,
            seriesCount: initialSeriesCallCount
        )

        XCTAssertNil(context.store.progressSnapshot)
        XCTAssertEqual(
            ReviewProgressBadgeState(
                streakDays: 1,
                hasReviewedToday: true,
                streakFreezeAvailableCredits: 2,
                streakFreezeCapacity: 2,
                showsStreakFreezeBank: true,
                isInteractive: true
            ),
            context.store.reviewProgressBadgeState
        )
    }

    @MainActor
    func testHandleProgressSyncCompletionRefreshesBadgeWithoutUpdatingSharedSnapshotWhenReviewIsVisible() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: "2026-04-02T15:50:57.000Z"
        )

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01"],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .review)
        let initialSnapshot = try XCTUnwrap(context.store.progressSnapshot)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount

        let outboxEntries = try database.loadOutboxEntries(workspaceId: workspace.workspaceId, limit: Int.max)
        try database.deleteOutboxEntries(operationIds: outboxEntries.map(\.operationId))
        context.cloudSyncService.serverSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                requestRange.to: 1
            ],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )
        context.cloudSyncService.serverSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: [requestRange.to],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: CloudSyncResult(
                appliedPullChangeCount: 1,
                reviewScheduleImpactingPullChangeCount: 0,
                changedEntityTypes: [.reviewEvent],
                localIdRepairEntityTypes: [],
                acknowledgedOperationCount: 0,
                acknowledgedReviewEventOperationCount: 0,
                acknowledgedReviewScheduleImpactingOperationCount: 0,
                cleanedUpOperationCount: 0,
                cleanedUpReviewEventOperationCount: 0,
                cleanedUpReviewScheduleImpactingOperationCount: 0,
                entitlement: nil
            )
        )
        // On Review, a sync refreshes the badges on the deferred path.
        await context.store.runDeferredProgressRefresh(now: now)
        await self.waitForProgressRefreshCallCounts(
            cloudSyncService: context.cloudSyncService,
            summaryCount: initialSummaryCallCount + 1,
            seriesCount: initialSeriesCallCount
        )

        XCTAssertEqual(initialSnapshot, context.store.progressSnapshot)
        XCTAssertEqual(1, context.store.reviewProgressBadgeState.streakDays)
        XCTAssertTrue(context.store.reviewProgressBadgeState.hasReviewedToday)
        XCTAssertTrue(context.store.reviewProgressBadgeState.isInteractive)
    }

    @MainActor
    func testHandleProgressSyncCompletionSkipsReviewSummaryRefreshAfterNoOpSync() async throws {
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        try self.addReviewedCard(
            database: database,
            workspaceId: workspace.workspaceId,
            reviewedAtClient: "2026-04-02T15:50:57.000Z"
        )

        let now = try XCTUnwrap(parseIsoTimestamp(value: "2026-04-18T12:00:00.000Z"))
        let requestRange = try makeTestProgressRequestRange(
            now: now,
            timeZone: TimeZone.current,
            dayCount: recentProgressHistoryDayCount
        )
        let initialServerSeries = try makeTestProgressSeries(
            requestRange: requestRange,
            reviewCountsByDate: [
                "2026-04-01": 2
            ],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let initialServerSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01"],
            generatedAt: "2026-04-18T11:59:00.000Z"
        )
        let context = try self.makeProgressStoreContext(
            database: database,
            workspaceId: workspace.workspaceId,
            installationId: cloudSettings.installationId,
            serverSummary: initialServerSummary,
            serverSeries: initialServerSeries,
            loadProgressSummaryError: nil,
            loadProgressSeriesError: nil,
            cloudState: .guest
        )
        defer { context.tearDown() }

        await context.store.refreshProgressIfNeeded(now: now)
        context.store.updateCurrentVisibleTab(tab: .review)
        let initialSummaryCallCount = context.cloudSyncService.loadProgressSummaryCallCount
        let initialSeriesCallCount = context.cloudSyncService.loadProgressSeriesCallCount
        context.cloudSyncService.serverSummary = try makeTestProgressSummary(
            timeZone: requestRange.timeZone,
            reviewDates: ["2026-04-01", "2026-04-02"],
            generatedAt: "2026-04-18T12:01:00.000Z"
        )

        await context.store.handleProgressSyncCompletion(
            now: now,
            syncResult: .noChanges
        )

        XCTAssertEqual(initialSummaryCallCount, context.cloudSyncService.loadProgressSummaryCallCount)
        XCTAssertEqual(initialSeriesCallCount, context.cloudSyncService.loadProgressSeriesCallCount)
        let progressSnapshot = try XCTUnwrap(context.store.progressSnapshot)
        XCTAssertEqual(1, progressSnapshot.summary.activeReviewDays)
        XCTAssertEqual("2026-04-01", progressSnapshot.summary.lastReviewedOn)
    }
}
