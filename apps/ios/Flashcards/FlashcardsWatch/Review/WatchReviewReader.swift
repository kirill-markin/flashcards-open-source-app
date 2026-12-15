import Foundation

extension LocalDatabase {
    func watchReviewScope() throws -> ReviewModeScope {
        let settings = try self.workspaceSettingsStore.loadCloudSettings()
        guard settings.cloudState == .linked,
              let workspaceId = settings.activeWorkspaceId ?? settings.linkedWorkspaceId,
              try self.workspaceSettingsStore.loadWorkspace().workspaceId == workspaceId else {
            throw LocalStoreError.validation("Watch Review requires the linked workspace")
        }
        return try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings)
    }

    /// The caller holds the read or rating transaction for both owner and eligibility checks.
    func loadEligibleWatchSubmissionCard(
        scope: ReviewModeScope, request: ReviewSubmissionRequest, now: Date
    ) throws -> Card? {
        guard request.workspaceId == scope.workspaceId, try self.watchReviewScope() == scope else {
            throw LocalStoreError.validation("Watch Review account or workspace changed before saving")
        }
        return try self.loadEligibleReviewCard(
            workspaceId: scope.workspaceId, cardId: request.cardId,
            reviewFilter: request.reviewContext.selectedReviewFilter, now: now
        )?.card
    }
}

struct WatchReviewSnapshotRequest: Sendable {
    let scope: ReviewModeScope?
    let requestedReviewFilter: ReviewFilter
    let keptCardIds: Set<String>
    let now: Date
    let seedQueueSize: Int
}

/// One consistent read of everything the watch Review screen shows; bounded by the seed queue size.
struct WatchReviewSnapshot: Sendable {
    let scope: ReviewModeScope
    let remoteCardRefreshToken: String?
    let resolvedReviewQuery: ResolvedReviewQuery
    let reviewHead: ReviewHeadLoadState
    let reviewCounts: ReviewCounts
    let nextDueAt: Date?
    let schedulerSettings: WorkspaceSchedulerSettings
    let keptCards: [String: Card]
}

/// Reads the watch's review data off the main actor through its own connection, as
/// `ReviewSubmissionExecutor` writes through its own.
actor WatchReviewReader {
    private let databaseURL: URL
    private var database: LocalDatabase?

    init(databaseURL: URL) {
        self.databaseURL = databaseURL
        self.database = nil
    }

    func loadSnapshot(request: WatchReviewSnapshotRequest) throws -> WatchReviewSnapshot {
        let database = try self.resolvedDatabase()
        return try database.core.inReadTransaction {
            let scope = try database.watchReviewScope()
            if let expectedScope = request.scope, expectedScope != scope {
                throw LocalStoreError.validation("Watch Review account or workspace changed during refresh")
            }
            let workspaceId = scope.workspaceId
            // A deck that no longer exists resolves to all cards, as on iPhone.
            let resolvedReviewQuery = try database.loadResolvedReviewQuery(
                workspaceId: workspaceId,
                reviewFilter: request.requestedReviewFilter
            )
            let keptCards = try database.loadEligibleReviewCards(
                workspaceId: workspaceId,
                cardIds: request.keptCardIds,
                reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                now: request.now
            )
            return WatchReviewSnapshot(
                scope: scope,
                remoteCardRefreshToken: try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId),
                resolvedReviewQuery: resolvedReviewQuery,
                reviewHead: try database.loadReviewHead(
                    workspaceId: workspaceId,
                    resolvedReviewFilter: resolvedReviewQuery.reviewFilter,
                    reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                    now: request.now,
                    limit: request.seedQueueSize
                ),
                reviewCounts: try database.loadReviewCounts(
                    workspaceId: workspaceId,
                    reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                    now: request.now
                ),
                nextDueAt: try database.loadReviewUpcomingDueDates(
                    workspaceId: workspaceId,
                    reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                    now: request.now,
                    limit: 1
                ).first,
                schedulerSettings: try database.workspaceSettingsStore.loadWorkspaceSchedulerSettings(
                    workspaceId: workspaceId
                ),
                keptCards: keptCards
            )
        }
    }

    func remoteCardRefreshToken(scope: ReviewModeScope) throws -> String? {
        let database = try self.resolvedDatabase()
        return try database.core.inReadTransaction {
            guard try database.watchReviewScope() == scope else {
                throw LocalStoreError.validation("Watch Review account or workspace changed")
            }
            return try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: scope.workspaceId)
        }
    }

    func loadSubmissionCard(
        scope: ReviewModeScope, request: ReviewSubmissionRequest, now: Date
    ) throws -> (card: Card?, refreshToken: String?) {
        let database = try self.resolvedDatabase()
        return try database.core.inReadTransaction {
            let card = try database.loadEligibleWatchSubmissionCard(scope: scope, request: request, now: now)
            return (card, try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: scope.workspaceId))
        }
    }

    private func resolvedDatabase() throws -> LocalDatabase {
        if let database = self.database {
            return database
        }

        let database = try LocalDatabase(readOnlyDatabaseURL: self.databaseURL)
        self.database = database
        return database
    }
}
