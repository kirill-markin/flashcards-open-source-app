import Foundation

private enum HotBootstrapProjection {
    case all
    case cardStatuses
    case reviewDeferrals
}

struct InitialHotStateSyncResult: Hashable {
    let syncResult: CloudSyncResult
    let requiresPostPushHotHydration: Bool
    let schedulerSettings: WorkspaceSchedulerSettings?
}

extension CloudSyncRunner {
    private func bootstrapSchedulerSettings(
        page: RemoteBootstrapPullResponseEnvelope, workspaceId: String
    ) throws -> WorkspaceSchedulerSettings? {
        guard let entry = page.entries.first, entry.entityType == .workspaceSchedulerSettings else {
            if try database.hasPendingStudyRating(workspaceId: workspaceId) {
                throw LocalStoreError.validation("Missing canonical scheduler settings for workspace \(workspaceId)")
            }
            return nil
        }
        guard entry.entityId == workspaceId, case .workspaceSchedulerSettings(let payload) = entry.payload else {
            throw LocalStoreError.validation("Invalid scheduler settings entry \(entry.entityId) in workspace \(workspaceId)")
        }
        return CloudSyncMapper.makeWorkspaceSchedulerSettings(payload: payload)
    }

    func loadCanonicalScheduler(
        linkedSession: CloudLinkedSession, installationId: String, syncBasePath: String
    ) async throws -> WorkspaceSchedulerSettings {
        let page = try await loadHotBootstrapPage(
            linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
            cursor: nil, projection: .all
        )
        guard let settings = try bootstrapSchedulerSettings(page: page, workspaceId: linkedSession.workspaceId) else {
            throw LocalStoreError.validation("Missing scheduler settings after bootstrap of \(linkedSession.workspaceId)")
        }
        return settings
    }

    func performInitialHotStateSync(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferringUserAdditions: Bool
    ) async throws -> InitialHotStateSyncResult {
        let scope = try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId)
        let firstPage = try await self.loadHotBootstrapPage(
            linkedSession: linkedSession,
            installationId: installationId,
            syncBasePath: syncBasePath,
            cursor: nil,
            projection: .all
        )

        try database.withHotSyncTransaction(session: linkedSession, installationId: installationId, scope: scope) { store in
            guard let store else { return }
            try database.core.execute(
                sql: "UPDATE study_state SET stack_generation = stack_generation + 1, cursor = 0 WHERE workspace_id = ? AND owner_id = ?",
                values: store.scope.bindings
            )
            try database.core.execute(
                sql: "UPDATE study_repairs SET hot_id = NULL WHERE workspace_id = ? AND owner_id = ?",
                values: store.scope.bindings
            )
        }
        if firstPage.remoteIsEmpty {
            return try await bootstrapEmptyRemoteWorkspace(
                firstPage: firstPage, scope: scope, linkedSession: linkedSession, workspaceId: workspaceId,
                installationId: installationId, syncBasePath: syncBasePath, deferringUserAdditions: deferringUserAdditions
            )
        }

        return try await self.bootstrapNonEmptyRemoteWorkspace(
            firstPage: firstPage,
            scope: scope,
            linkedSession: linkedSession,
            workspaceId: workspaceId,
            installationId: installationId,
            syncBasePath: syncBasePath
        )
    }

    private func bootstrapNonEmptyRemoteWorkspace(
        firstPage: RemoteBootstrapPullResponseEnvelope,
        scope: ReviewModeScope?,
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> InitialHotStateSyncResult {
        var result = CloudSyncResult.noChanges
        var currentPage = firstPage
        var cursor: String?
        var includedDeferrals = true
        var pendingLocalHotEntityKeys = Set<PendingLocalHotEntityKey>()
        var appliedBootstrapHotEntityKeys = Set<PendingLocalHotEntityKey>()
        let scheduler = try bootstrapSchedulerSettings(page: firstPage, workspaceId: workspaceId)
        var requiresPostPushHotHydration = false

        while true {
            guard currentPage.bootstrapHotChangeId == firstPage.bootstrapHotChangeId else {
                throw LocalStoreError.validation("Bootstrap changed its hot watermark between pages")
            }
            includedDeferrals = includedDeferrals && currentPage.reviewDeferralsIncluded == true
            let page = try self.database.withHotSyncTransaction(
                session: linkedSession, installationId: installationId, scope: scope
            ) { reviewStore in
                if cursor == nil, let scheduler, let reviewStore,
                   try database.hasPendingSchedulerSettings(workspaceId: workspaceId) {
                    _ = try database.prepareSeededScheduler(scope: reviewStore.scope, remote: scheduler)
                }
                let latestPending = try self.loadPendingLocalHotEntityKeys(workspaceId: workspaceId)
                if !latestPending.isDisjoint(with: appliedBootstrapHotEntityKeys) {
                    requiresPostPushHotHydration = true
                }
                pendingLocalHotEntityKeys.formUnion(latestPending)
                if currentPage.entries.contains(where: { $0.entityType == .card }) {
                    try self.database.recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: linkedSession.userId)
                }
                var changes = HotSyncPageChanges()
                for entry in currentPage.entries {
                    try Task.checkCancellation()
                    if entry.entityType == .reviewDeferral && (reviewStore == nil || !includedDeferrals) { continue }
                    let key = self.makePendingLocalHotEntityKey(entityType: entry.entityType, entityId: entry.entityId)
                    if let key, pendingLocalHotEntityKeys.contains(key) {
                        requiresPostPushHotHydration = true
                        continue
                    }
                    if entry.entityType == .workspaceSchedulerSettings, let scheduler {
                        if try database.applyBootstrapSchedulerIfClean(workspaceId: workspaceId, canonical: scheduler) {
                            changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: entry.entityType)
                            appliedBootstrapHotEntityKeys.insert(PendingLocalHotEntityKey(entityType: entry.entityType, entityId: workspaceId))
                        }
                        continue
                    }
                    let applied = try self.database.syncApplier.applySyncBootstrapEntry(
                        workspaceId: workspaceId,
                        entry: CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: workspaceId, entry: entry),
                        reviewStore: reviewStore
                    )
                    if applied.didApply, let key { appliedBootstrapHotEntityKeys.insert(key) }
                    changes.record(applied, entityType: entry.entityType)
                }
                var page = try changes.finish(database: self.database, workspaceId: workspaceId, entitlement: nil)
                if !currentPage.hasMore {
                    if let reviewStore {
                        try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                            scope: reviewStore.scope, changeId: includedDeferrals ? firstPage.bootstrapHotChangeId : nil
                        )
                        if !includedDeferrals { page.reviewModeSyncIssue = reviewModeSyncUnavailable }
                    }
                    if !requiresPostPushHotHydration {
                        requiresPostPushHotHydration = try self.finalizeBootstrapHotStateIfClean(
                            workspaceId: workspaceId, bootstrapHotChangeId: firstPage.bootstrapHotChangeId,
                            appliedBootstrapHotEntityKeys: appliedBootstrapHotEntityKeys
                        )
                    }
                }
                return page
            }
            result = result.merging(page)
            if !currentPage.hasMore {
                return InitialHotStateSyncResult(
                    syncResult: result, requiresPostPushHotHydration: requiresPostPushHotHydration,
                    schedulerSettings: scheduler
                )
            }
            guard let nextCursor = currentPage.nextCursor, !nextCursor.isEmpty, nextCursor != cursor else {
                throw LocalStoreError.database("Bootstrap cursor did not advance while more pages remain")
            }
            cursor = nextCursor
            currentPage = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
                cursor: cursor, projection: .all
            )
        }
    }

    func hydrateReviewDeferralsIfNeeded(
        linkedSession: CloudLinkedSession, installationId: String, syncBasePath: String
    ) async throws -> CloudSyncResult {
        guard let scope = try self.database.reviewModeSyncScope(session: linkedSession, installationId: installationId),
              try self.database.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope)
                .reviewDeferralsSnapshotChangeId == nil else {
            return .noChanges
        }

        // Older versions could advance past hidden personal changes. Replay from the
        // existing general cursor after this snapshot, including writes made while paging.
        var result = CloudSyncResult.noChanges
        var cursor: String?
        var watermark: Int64?
        while true {
            try Task.checkCancellation()
            let page = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
                cursor: cursor, projection: .reviewDeferrals
            )
            guard page.reviewDeferralsIncluded == true else {
                result.reviewModeSyncIssue = reviewModeSyncUnavailable
                return result
            }
            if let watermark, watermark != page.bootstrapHotChangeId {
                throw LocalStoreError.validation("Review deferral snapshot changed its hot watermark between pages")
            }
            watermark = page.bootstrapHotChangeId
            let appliedPage = try self.database.withHotSyncTransaction(
                session: linkedSession, installationId: installationId, scope: scope
            ) { store in
                guard let store else { throw CancellationError() }
                var changes = HotSyncPageChanges()
                for entry in page.entries {
                    try Task.checkCancellation()
                    guard entry.entityType == .reviewDeferral else {
                        throw LocalStoreError.validation("Unexpected \(entry.entityType.rawValue) in review deferral snapshot")
                    }
                    let applied = try self.database.syncApplier.applySyncBootstrapEntry(
                        workspaceId: scope.workspaceId,
                        entry: CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: scope.workspaceId, entry: entry),
                        reviewStore: store
                    )
                    changes.record(applied, entityType: entry.entityType)
                }
                if !page.hasMore {
                    try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                        scope: scope, changeId: page.bootstrapHotChangeId
                    )
                }
                return try changes.finish(database: self.database, workspaceId: scope.workspaceId, entitlement: nil)
            }
            result = result.merging(appliedPage)
            if !page.hasMore { return result }
            guard let next = page.nextCursor, !next.isEmpty, next != cursor else {
                throw LocalStoreError.validation("Review deferral snapshot cursor did not advance")
            }
            cursor = next
            await Task.yield()
        }
    }

    func hydrateCardStatusesIfNeeded(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String
    ) async throws -> CloudSyncResult {
        guard try self.database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId) else {
            return .noChanges
        }

        // Upgrade and replay can leave the canonical status behind the saved hot cursor.
        let hotChangeId = try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId)
        let locallyAffectedCardIds = Set(try self.database.core.query(
            sql: """
            SELECT card_id FROM cards WHERE workspace_id = ? AND deleted_at IS NULL AND status = 'suspended'
            UNION
            SELECT entity_id FROM outbox WHERE workspace_id = ? AND entity_type = 'card'
                AND operation_type = 'upsert' AND review_schedule_impact = 1
            """,
            values: [.text(workspaceId), .text(workspaceId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        })
        var statuses: [String: (status: CardStatus, isReviewable: Bool)] = [:]
        var cursor: String?
        while true {
            let page = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession,
                installationId: installationId,
                syncBasePath: syncBasePath,
                cursor: cursor,
                projection: .cardStatuses
            )
            for entry in page.entries {
                guard case .card(let card) = entry.payload, let status = card.status else {
                    continue
                }
                if status == .suspended || locallyAffectedCardIds.contains(card.cardId) {
                    statuses[card.cardId] = (status, card.deletedAt == nil && status == .active)
                }
            }
            if page.hasMore == false {
                break
            }
            guard let nextCursor = page.nextCursor else {
                throw LocalStoreError.database("Bootstrap cursor is missing while recovering card study statuses")
            }
            cursor = nextCursor
        }

        let changeCount = try self.database.core.inTransaction {
            guard try self.database.workspaceSyncStateStore.needsCardStatusHydration(workspaceId: workspaceId),
                  try self.database.loadLastAppliedHotChangeId(workspaceId: workspaceId) == hotChangeId else {
                return 0
            }

            var changeCount = 0
            for (cardId, canonical) in statuses {
                let result = try self.database.syncApplier.applyRemoteCardStatus(
                    workspaceId: workspaceId,
                    cardId: cardId,
                    status: canonical.status,
                    isReviewable: canonical.isReviewable
                )
                if result.didApply {
                    changeCount += 1
                }
            }
            if changeCount > 0 {
                try self.database.workspaceSyncStateStore.markRemoteCardRefreshPending(workspaceId: workspaceId, reviewScheduleImpact: true)
            }
            try self.database.workspaceSyncStateStore.finishCardStatusHydration(workspaceId: workspaceId)
            return changeCount
        }
        guard changeCount > 0 else {
            return .noChanges
        }
        return CloudSyncResult(
            appliedPullChangeCount: changeCount,
            reviewScheduleImpactingPullChangeCount: changeCount,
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
    }

    func loadCanonicalCardReviewEligibility(
        cardIds: Set<String>,
        linkedSession: CloudLinkedSession,
        installationId: String,
        syncBasePath: String
    ) async throws -> [String: Bool] {
        var remainingCardIds = cardIds
        var eligibility = [String: Bool]()
        var cursor: String?
        while !remainingCardIds.isEmpty {
            let page = try await self.loadHotBootstrapPage(
                linkedSession: linkedSession,
                installationId: installationId,
                syncBasePath: syncBasePath,
                cursor: cursor,
                projection: .cardStatuses
            )
            try Task.checkCancellation()
            for entry in page.entries {
                guard case .card(let card) = entry.payload, remainingCardIds.remove(card.cardId) != nil else {
                    continue
                }
                eligibility[card.cardId] = card.deletedAt == nil && card.status != .suspended
            }
            if remainingCardIds.isEmpty {
                break
            }
            if !page.hasMore {
                for cardId in remainingCardIds {
                    eligibility[cardId] = false
                }
                break
            }
            guard let nextCursor = page.nextCursor else {
                throw LocalStoreError.database("Bootstrap cursor is missing while recovering duplicate card receipts")
            }
            cursor = nextCursor
        }
        return eligibility
    }

    private func loadHotBootstrapPage(
        linkedSession: CloudLinkedSession,
        installationId: String,
        syncBasePath: String,
        cursor: String?,
        projection: HotBootstrapProjection
    ) async throws -> RemoteBootstrapPullResponseEnvelope {
        try await self.transport.request(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorization.headerValue,
            path: "\(syncBasePath)/bootstrap",
            method: "POST",
            body: BootstrapPullRequest(
                mode: "pull",
                installationId: installationId,
                platform: "ios",
                appVersion: self.transport.appVersion(),
                osName: currentClientOsName(),
                deviceType: currentClientDeviceType(),
                isAutomation: AutomationRun.current.isAutomation,
                isTestDistribution: TestDistribution.isTestDistribution,
                cursor: cursor,
                limit: 200,
                includeMediaAssets: projection == .all,
                reviewDeferralsOnly: projection == .reviewDeferrals
            )
        )
    }

    private func finalizeBootstrapHotStateIfClean(
        workspaceId: String,
        bootstrapHotChangeId: Int64,
        appliedBootstrapHotEntityKeys: Set<PendingLocalHotEntityKey>
    ) throws -> Bool {
        try self.database.core.requireReviewModeTransaction()
        let latestPendingLocalHotEntityKeys = try self.loadPendingLocalHotEntityKeys(workspaceId: workspaceId)
        guard latestPendingLocalHotEntityKeys.isDisjoint(with: appliedBootstrapHotEntityKeys) else {
            return true
        }

        try self.database.setLastAppliedHotChangeId(
            workspaceId: workspaceId,
            changeId: bootstrapHotChangeId
        )
        if try database.hasPendingStudyRating(workspaceId: workspaceId) { return true }
        try database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: true)
        return false
    }

    private func bootstrapEmptyRemoteWorkspace(
        firstPage: RemoteBootstrapPullResponseEnvelope,
        scope: ReviewModeScope?,
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferringUserAdditions: Bool
    ) async throws -> InitialHotStateSyncResult {
        try database.prepareReferencedMediaAssetUploadsForHotBootstrap(workspaceId: workspaceId)
        let remote = try bootstrapSchedulerSettings(page: firstPage, workspaceId: workspaceId)
        let (snapshot, baseline) = try database.withHotSyncTransaction(
            session: linkedSession, installationId: installationId, scope: scope
        ) { store in
            let baseline: WorkspaceSchedulerSettings?
            if let remote, let store {
                baseline = try database.prepareSeededScheduler(scope: store.scope, remote: remote)
                // Order edits during upload after the local baseline being sent to the seed.
                if let baseline,
                   try database.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
                    .lastOperationId == baseline.lastOperationId {
                    _ = try database.applyBootstrapSchedulerIfClean(workspaceId: workspaceId, canonical: baseline)
                }
            } else if remote == nil {
                baseline = try database.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspaceId)
            } else {
                baseline = nil
            }
            let snapshot = try database.loadHotBootstrapPushSnapshot(
                workspaceId: workspaceId, installationId: installationId, deferringUserAdditions: deferringUserAdditions
            )
            if try database.core.scalarInt(
                sql: """
                SELECT EXISTS(SELECT 1 FROM review_events WHERE workspace_id = :workspace AND review_event_id NOT IN (
                    SELECT action_id FROM nonimportable_study_answers WHERE workspace_id = :workspace))
                """, values: [.text(workspaceId)]
            ) == 1 {
                try database.setPendingReviewHistoryImport(workspaceId: workspaceId, pendingReviewHistoryImport: true)
            }
            if !snapshot.schedulerReplay.isEmpty {
                guard let remote, let store else {
                    throw LocalStoreError.validation("Missing scheduler settings or owner before bootstrap of \(workspaceId)")
                }
                var replay = try BootstrapSchedulerReplay(scope: store.scope, canonical: baseline ?? remote)
                try replay.validate(snapshot.schedulerReplay)
            }
            try database.outboxStore.markDispatched(workspaceId: workspaceId, entries: snapshot.coveredOutboxEntries)
            return (snapshot, baseline)
        }
        var entries = snapshot.entries
        if let baseline {
            entries.append(SyncBootstrapEntryEnvelope(
                entry: SyncBootstrapEntry(
                    entityType: .workspaceSchedulerSettings, entityId: workspaceId,
                    action: .upsert, payload: .workspaceSchedulerSettings(baseline)
                ), pendingUserAddition: false
            ))
        }
        let coveredOutboxEntries = snapshot.coveredOutboxEntries
        let coveredReviewEventCount = coveredOutboxEntries.filter { $0.operation.entityType == .reviewEvent }.count
        let coveredScheduleImpactCount = coveredOutboxEntries.filter(\.reviewScheduleImpact).count

        var bootstrapHotChangeId = firstPage.bootstrapHotChangeId
        if entries.isEmpty == false {
            let response: RemoteBootstrapPushResponseEnvelope = try await self.transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl,
                authorizationHeader: linkedSession.authorization.headerValue,
                path: "\(syncBasePath)/bootstrap",
                method: "POST",
                body: BootstrapPushRequest(
                    mode: "push",
                    installationId: installationId,
                    platform: "ios",
                    appVersion: self.transport.appVersion(),
                    osName: currentClientOsName(),
                    deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation,
                    isTestDistribution: TestDistribution.isTestDistribution,
                    includeMediaAssets: true,
                    entries: entries
                )
            )
            guard response.appliedEntriesCount == entries.count, let responseHotChangeId = response.bootstrapHotChangeId,
                  responseHotChangeId >= firstPage.bootstrapHotChangeId else {
                throw LocalStoreError.validation("Incomplete bootstrap response for \(entries.count) entries in \(workspaceId)")
            }

            bootstrapHotChangeId = responseHotChangeId
        }

        // A successful snapshot does not report which settings won. Read them
        // before retiring any writes or sending grades against that version.
        let confirmed: WorkspaceSchedulerSettings?
        if remote != nil && !entries.isEmpty {
            confirmed = try await loadCanonicalScheduler(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath
            )
        } else {
            confirmed = remote
        }
        var changedEntityTypes = Set(entries.map(\.entry.entityType))
        let (unavailable, requiresHydration) = try self.database.withHotSyncTransaction(
            session: linkedSession, installationId: installationId, scope: scope
        ) { store in
            if try database.hasPendingStudyRating(workspaceId: workspaceId) {
                guard let confirmed, let store, !snapshot.schedulerReplay.isEmpty else {
                    throw LocalStoreError.validation("Offline grade added during bootstrap of \(workspaceId). Retry sync.")
                }
                var replay = try BootstrapSchedulerReplay(scope: store.scope, canonical: confirmed)
                try replay.validate(snapshot.schedulerReplay)
            }
            let acknowledgedOperationIds = coveredOutboxEntries.map(\.operationId)
            try self.database.acknowledgeFirstCardAddition(
                operationIds: acknowledgedOperationIds, userId: linkedSession.userId
            )
            try self.database.deleteOutboxEntries(operationIds: acknowledgedOperationIds)
            if let confirmed, try database.applyBootstrapSchedulerIfClean(workspaceId: workspaceId, canonical: confirmed) {
                changedEntityTypes.insert(.workspaceSchedulerSettings)
            }
            if coveredScheduleImpactCount > 0 {
                try self.database.workspaceSyncStateStore.recordReviewScheduleChange(workspaceId: workspaceId)
            }
            try self.database.setLastAppliedHotChangeId(
                workspaceId: workspaceId,
                changeId: bootstrapHotChangeId
            )
            let requiresHydration = try !snapshot.schedulerReplay.isEmpty || database.hasPendingSchedulerSettings(workspaceId: workspaceId)
            try self.database.setHasHydratedHotState(workspaceId: workspaceId, hasHydratedHotState: !requiresHydration)
            if let store {
                let included = firstPage.reviewDeferralsIncluded == true
                try self.database.workspaceSyncStateStore.setReviewDeferralsSnapshotChangeId(
                    scope: store.scope, changeId: included ? firstPage.bootstrapHotChangeId : nil
                )
                return (!included, requiresHydration)
            }
            return (false, requiresHydration)
        }

        let result = CloudSyncResult(
            appliedPullChangeCount: 0,
            reviewScheduleImpactingPullChangeCount: 0,
            changedEntityTypes: changedEntityTypes,
            localIdRepairEntityTypes: [],
            acknowledgedOperationCount: 0,
            acknowledgedReviewEventOperationCount: 0,
            acknowledgedReviewScheduleImpactingOperationCount: 0,
            cleanedUpOperationCount: coveredOutboxEntries.count,
            cleanedUpReviewEventOperationCount: coveredReviewEventCount,
            cleanedUpReviewScheduleImpactingOperationCount: coveredScheduleImpactCount,
            entitlement: nil,
            reviewModeSyncIssue: unavailable ? reviewModeSyncUnavailable : nil
        )
        return InitialHotStateSyncResult(
            syncResult: result, requiresPostPushHotHydration: requiresHydration, schedulerSettings: confirmed
        )
    }
}

extension CloudSyncRunner {
    // A rejection (or a duplicate behind our cursor) has no future hot change to wait for.
    func repairStudyChanges(
        linkedSession: CloudLinkedSession, installationId: String, syncBasePath: String
    ) async throws -> CloudSyncResult {
        guard let scope = try database.reviewModeSyncScope(session: linkedSession, installationId: installationId) else {
            return .noChanges
        }
        let repairs = try database.core.query(
            sql: """
            SELECT card_id, reason, predecessor FROM study_repairs
            WHERE workspace_id = ? AND owner_id = ? AND hot_id IS NULL ORDER BY card_id
            """,
            values: scope.bindings
        ) { statement in
            (
                id: DatabaseCore.columnText(statement: statement, index: 0),
                reason: DatabaseCore.columnOptionalText(statement: statement, index: 1),
                predecessor: DatabaseCore.columnOptionalText(statement: statement, index: 2)
            )
        }
        guard !repairs.isEmpty else { return .noChanges }
        let ids = Set(repairs.map(\.id))
        let messages = repairs.compactMap(\.reason)
        func repairFailure(_ detail: String) -> LocalStoreError {
            let summary = messages.isEmpty ? "" : StudyRejectionSummary(diagnostics: messages).message + "\n"
            return studyValidationError(
                message: summary + studyRefreshFailureMessage(),
                detail: "\(detail) in \(scope.workspaceId) for \(ids.sorted()): \(messages)"
            )
        }

        let needsHolds = !messages.isEmpty || repairs.contains { $0.predecessor != nil }
        var cards = [String: SyncBootstrapEntry]()
        var holds = [String: SyncBootstrapEntry]()
        var cursor: String?
        var watermark: Int64?
        repeat {
            try Task.checkCancellation()
            let page = try await loadHotBootstrapPage(
                linkedSession: linkedSession, installationId: installationId, syncBasePath: syncBasePath,
                cursor: cursor, projection: .all
            )
            guard !needsHolds || page.reviewDeferralsIncluded == true,
                  watermark == nil || watermark == page.bootstrapHotChangeId else {
                throw repairFailure("Incomplete study repair snapshot")
            }
            watermark = page.bootstrapHotChangeId
            for entry in page.entries {
                switch entry.payload {
                case .card(let card) where ids.contains(card.cardId):
                    cards[card.cardId] = CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: scope.workspaceId, entry: entry)
                case .reviewDeferral(let hold) where ids.contains(hold.cardId):
                    holds[hold.cardId] = CloudSyncMapper.makeSyncBootstrapEntry(workspaceId: scope.workspaceId, entry: entry)
                default: break
                }
            }
            if !page.hasMore { break }
            guard let next = page.nextCursor, !next.isEmpty, next != cursor else {
                throw repairFailure("Study repair cursor stalled")
            }
            cursor = next
        } while true

        return try database.withHotSyncTransaction(
            session: linkedSession, installationId: installationId, scope: scope
        ) { store in
            guard let store else { throw CancellationError() }
            var changes = HotSyncPageChanges()
            for id in ids {
                guard let card = cards[id] else {
                    throw repairFailure("Missing canonical study card \(id)")
                }
                let applied = try database.syncApplier.applySyncBootstrapEntry(
                    workspaceId: scope.workspaceId, entry: card, reviewStore: store
                )
                changes.record(applied, entityType: .card)
                guard needsHolds else { continue }
                if let hold = holds[id] {
                    let result = try database.syncApplier.applySyncBootstrapEntry(
                        workspaceId: scope.workspaceId, entry: hold, reviewStore: store
                    )
                    changes.record(result, entityType: .reviewDeferral)
                } else if try !store.hasPendingStudyReview(cardId: id) {
                    let removed = try database.core.execute(
                        sql: """
                        DELETE FROM review_deferrals WHERE workspace_id = ? AND owner_id = ? AND card_id = ?
                          AND NOT EXISTS (SELECT 1 FROM outbox WHERE operation_id = review_deferrals.last_operation_id)
                        """, values: scope.bindings + [.text(id)]
                    )
                    if removed > 0 {
                        changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: .reviewDeferral)
                    }
                }
            }
            try store.completeStudyRepairs(repairs)
            if !messages.isEmpty {
                changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: true), entityType: .card)
                changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: .studyUndo)
            }
            return try changes.finish(database: database, workspaceId: scope.workspaceId, entitlement: nil)
        }
    }
}
