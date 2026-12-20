import Foundation

private let historyPageLimit = 200
private let maximumHistorySequenceId: Int64 = 9_007_199_254_740_991

// All callers joining one hot sync receive the same continuation.
final class ReviewHistoryPull: Hashable, Sendable {
    let linkedSession: CloudLinkedSession
    let scope: ReviewModeScope
    private let databaseURL: URL
    private let transport: CloudSyncTransport
    fileprivate let successfulSyncObserver: CloudSyncRunner.SuccessfulSyncObserver?
    @MainActor fileprivate var reviewsExhausted = false
    @MainActor fileprivate var verifiedOwnerId: String?

    #if !os(watchOS)
    @MainActor var syncGeneration: UUID?
    @MainActor var publication: Task<Void, Error>?
    @MainActor var libraryChanges: BootstrapSnapshotRefreshOutcome?
    #endif

    init(
        linkedSession: CloudLinkedSession,
        scope: ReviewModeScope,
        databaseURL: URL,
        transport: CloudSyncTransport,
        successfulSyncObserver: CloudSyncRunner.SuccessfulSyncObserver?
    ) {
        self.linkedSession = linkedSession
        self.scope = scope
        self.databaseURL = databaseURL
        self.transport = transport
        self.successfulSyncObserver = successfulSyncObserver
    }

    static func == (lhs: ReviewHistoryPull, rhs: ReviewHistoryPull) -> Bool { lhs === rhs }

    func hash(into hasher: inout Hasher) {
        hasher.combine(ObjectIdentifier(self))
    }

    func pull() async throws -> CloudSyncResult {
        try await self.pull(using: self.linkedSession, publishReviews: { _ in })
    }

    @MainActor
    @discardableResult
    func pull(
        using session: CloudLinkedSession,
        publishReviews: @MainActor @Sendable (CloudSyncResult) async throws -> Void
    ) async throws -> CloudSyncResult {
        guard session.userId == self.linkedSession.userId, session.workspaceId == self.scope.workspaceId,
              session.configurationMode == self.linkedSession.configurationMode,
              session.apiBaseUrl == self.linkedSession.apiBaseUrl,
              session.authorization.isGuest == self.linkedSession.authorization.isGuest else {
            throw CancellationError()
        }
        self.verifiedOwnerId = nil
        return try await CloudSyncRunner.pullReviewHistory(
            linkedSession: session, history: self, databaseURL: self.databaseURL,
            transport: self.transport, syncBasePath: "/workspaces/\(self.scope.workspaceId)/sync",
            publishReviews: publishReviews
        )
    }

    @MainActor
    func checkRecoveryOwner(database: LocalDatabase, session: CloudLinkedSession) throws {
        try Task.checkCancellation()
        guard database.databaseURL == self.databaseURL,
              try database.hasLinkedHistoryOwner(scope: self.scope, session: session) else {
            throw CancellationError()
        }
        // Only the hot credential can be trusted before /me has verified a replacement.
        if let verifiedOwnerId {
            guard try database.workspaceSyncStateStore.loadReviewModeSyncState(scope: self.scope).practiceOwnerId == verifiedOwnerId else {
                throw CancellationError()
            }
        } else if session.authorization != self.linkedSession.authorization {
            throw CancellationError()
        }
    }
}

struct PracticeHistoryInvalidation: Sendable {
    static let notificationName = Notification.Name("practiceHistoryDidChange")

    let scope: ReviewModeScope
    let configurationMode: CloudServiceConfigurationMode
    let apiBaseUrl: String
    let localAttempt: LocalPracticeAttempt?
}

extension CloudSyncRunner {
    func markLegacyGuestLocalReviewHistoryImportIfNeeded(workspaceId: String) throws {
        guard try self.database.hasHydratedHotState(workspaceId: workspaceId) else {
            return
        }
        guard try self.database.hasHydratedReviewHistory(workspaceId: workspaceId) == false else {
            return
        }
        guard try self.database.hasPendingReviewHistoryImport(workspaceId: workspaceId) == false else {
            return
        }
        guard try self.database.importableReviewEvents(workspaceId: workspaceId).isEmpty == false else {
            return
        }

        // Legacy iOS guest-local recovery predates `pending_review_history_import`.
        // A device can upgrade after local hot state was committed to the new cloud
        // workspace but before local review history was imported. Convert that
        // partial state to the marker-driven recovery path used by current builds.
        try self.database.setPendingReviewHistoryImport(
            workspaceId: workspaceId,
            pendingReviewHistoryImport: true
        )
    }

    func importPendingLocalReviewHistory(
        linkedSession: CloudLinkedSession,
        workspaceId: String,
        installationId: String,
        syncBasePath: String,
        deferredCardIds: Set<String>
    ) async throws -> CloudSyncResult {
        let reviewEvents = try self.database.importableReviewEvents(workspaceId: workspaceId)
        // The workspace marker represents the initial import as a whole. Partial uploads would
        // leave it set and reimport acknowledged events on every sync.
        guard !reviewEvents.contains(where: { deferredCardIds.contains($0.cardId) }) else { return .noChanges }
        let importedCount = try await self.importReviewEventsToRemote(
            linkedSession: linkedSession,
            installationId: installationId,
            syncBasePath: syncBasePath,
            reviewEvents: reviewEvents
        )
        try self.database.setPendingReviewHistoryImport(workspaceId: workspaceId, pendingReviewHistoryImport: false)
        guard importedCount > 0 else { return .noChanges }

        return CloudSyncResult(
            appliedPullChangeCount: 0,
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
    }

    private func importReviewEventsToRemote(
        linkedSession: CloudLinkedSession,
        installationId: String,
        syncBasePath: String,
        reviewEvents: [ReviewEvent]
    ) async throws -> Int {
        var importedCount = 0
        var startIndex = 0
        while startIndex < reviewEvents.count {
            let endIndex = min(startIndex + 200, reviewEvents.count)
            let response: RemoteReviewHistoryImportResponseEnvelope = try await self.transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl,
                authorizationHeader: linkedSession.authorization.headerValue,
                path: "\(syncBasePath)/review-history/import",
                method: "POST",
                body: ReviewHistoryImportRequest(
                    installationId: installationId,
                    platform: "ios",
                    appVersion: self.transport.appVersion(),
                    osName: currentClientOsName(),
                    deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation,
                    isTestDistribution: TestDistribution.isTestDistribution,
                    reviewEvents: Array(reviewEvents[startIndex..<endIndex])
                )
            )
            guard response.nextReviewSequenceId != nil else {
                throw LocalStoreError.validation("Review history import response is missing nextReviewSequenceId")
            }

            importedCount += response.importedCount
            startIndex = endIndex
        }

        return importedCount
    }

    @concurrent
    static func pullReviewHistory(
        linkedSession: CloudLinkedSession,
        history: ReviewHistoryPull,
        databaseURL: URL,
        transport: CloudSyncTransport,
        syncBasePath: String,
        publishReviews: @MainActor @Sendable (CloudSyncResult) async throws -> Void
    ) async throws -> CloudSyncResult {
        try Task.checkCancellation()
        let scope = history.scope
        // A separate WAL connection keeps the page transaction off the Review reader's connection mutex.
        let database = try LocalDatabase(existingWritableDatabaseURL: databaseURL)
        let (osName, deviceType) = await MainActor.run { (currentClientOsName(), currentClientDeviceType()) }
        let initialCursor = try database.loadReviewHistoryCursor(scope: scope, session: linkedSession)
        var practiceOwnerId = initialCursor.practiceOwnerId
        var rebound = CloudSyncResult.noChanges
        if let previousOwnerId = practiceOwnerId, !linkedSession.authorization.isGuest {
            // The local session can intentionally retain a source alias, including on Watch.
            let identity: CloudAccountIdentity = try await transport.request(
                apiBaseUrl: linkedSession.apiBaseUrl, authorizationHeader: linkedSession.authorization.headerValue,
                path: "/me", method: "GET", body: Optional<String>.none
            )
            try Task.checkCancellation()
            let verifiedOwnerId = try database.bindPracticeHistoryOwner(
                scope: scope, session: linkedSession, previousOwnerId: previousOwnerId, identity: identity
            )
            practiceOwnerId = verifiedOwnerId
            await MainActor.run { history.verifiedOwnerId = verifiedOwnerId }
            if practiceOwnerId != previousOwnerId {
                await self.invalidatePracticeHistory(scope: scope, linkedSession: linkedSession)
                rebound = try await refreshReboundStudyOwner(
                    database: database, scope: scope, ownerId: verifiedOwnerId,
                    linkedSession: linkedSession, transport: transport, syncBasePath: syncBasePath
                )
                if rebound.reviewDataChanged { try await publishReviews(rebound) }
            }
        }
        var appliedReviewEventCount = 0
        var evidenceChanged = false
        var pullingReviews = await !history.reviewsExhausted
        var reportedUnsupportedPractice = false

        do {
            while true {
                try Task.checkCancellation()
                let cursor = try database.loadReviewHistoryCursor(scope: scope, session: linkedSession)
                guard cursor.practiceOwnerId == practiceOwnerId else { throw CancellationError() }
                let response: RemoteReviewHistoryPullResponseEnvelope = try await transport.request(
                    apiBaseUrl: linkedSession.apiBaseUrl,
                    authorizationHeader: linkedSession.authorization.headerValue,
                    path: "\(syncBasePath)/review-history/pull",
                    method: "POST",
                    body: ReviewHistoryPullRequest(
                        installationId: scope.installationId,
                        platform: "ios",
                        appVersion: transport.appVersion(),
                        osName: osName,
                        deviceType: deviceType,
                        isAutomation: AutomationRun.current.isAutomation,
                        isTestDistribution: TestDistribution.isTestDistribution,
                        afterReviewSequenceId: cursor.reviewSequenceId,
                        afterPracticeSequenceId: cursor.practiceSequenceId,
                        limit: historyPageLimit
                    )
                )
                try Task.checkCancellation()
                // Once exhausted, later reviews can reference cards that only the next hot pull will bring in.
                let reviews = pullingReviews
                    ? try response.reviewPage(workspaceId: scope.workspaceId, after: cursor.reviewSequenceId)
                    : nil
                let practice = try response.practice?.localPage(workspaceId: scope.workspaceId, after: cursor.practiceSequenceId)
                if cursor.practiceSequenceId != nil, practice == nil, !reportedUnsupportedPractice {
                    logCloudFlowPhase(
                        phase: .initialPull, outcome: "failure", code: "PRACTICE_HISTORY_UNSUPPORTED",
                        workspaceId: scope.workspaceId, installationId: scope.installationId
                    )
                    reportedUnsupportedPractice = true
                }

                let changes = try database.applyReviewHistoryPage(
                    scope: scope, session: linkedSession, cursor: cursor, reviews: reviews, practice: practice
                )
                appliedReviewEventCount += changes.insertedReviewCount
                evidenceChanged = evidenceChanged || changes.reviewEvidenceChanged
                if changes.practiceHistoryChanged {
                    await self.invalidatePracticeHistory(scope: scope, linkedSession: linkedSession)
                }
                pullingReviews = reviews?.hasMore == true
                if reviews != nil, !pullingReviews {
                    // A 401 during the remaining Practice pages resumes this same hot run.
                    await MainActor.run { history.reviewsExhausted = true }
                    if appliedReviewEventCount > 0 || evidenceChanged {
                        try await publishReviews(self.reviewHistoryResult(insertedCount: appliedReviewEventCount, evidenceChanged: evidenceChanged))
                    }
                }
                guard pullingReviews || practice?.hasMore == true else { break }
                await Task.yield()
            }
        } catch {
            // Earlier review pages are already durable. A retry will start past them.
            if pullingReviews, !Task.isCancelled, appliedReviewEventCount > 0 || evidenceChanged {
                try await publishReviews(self.reviewHistoryResult(insertedCount: appliedReviewEventCount, evidenceChanged: evidenceChanged))
            }
            throw error
        }
        try Task.checkCancellation()
        history.successfulSyncObserver?(scope.installationId, scope.workspaceId)
        return rebound.merging(self.reviewHistoryResult(insertedCount: appliedReviewEventCount, evidenceChanged: evidenceChanged))
    }

    // Only the serialized hot runner may consume the ordinary changes on these pages.
    private static func refreshReboundStudyOwner(
        database: LocalDatabase, scope: ReviewModeScope, ownerId: String,
        linkedSession: CloudLinkedSession, transport: CloudSyncTransport, syncBasePath: String
    ) async throws -> CloudSyncResult {
        guard try database.core.scalarInt(
            sql: "SELECT EXISTS(SELECT 1 FROM study_state WHERE workspace_id = ? AND owner_id = ?)", values: scope.bindings
        ) == 1 else { return .noChanges }
        let hot = try database.loadLastAppliedHotChangeId(workspaceId: scope.workspaceId)
        var changes = HotSyncPageChanges()
        while true {
            try Task.checkCancellation()
            let request = try ReviewModeStore(core: database.core, scope: scope).studyRequest()
            let envelope = try await loadHotPullPage(
                linkedSession: linkedSession, installationId: scope.installationId, syncBasePath: syncBasePath,
                transport: transport, afterHotChangeId: hot, study: request, limit: historyPageLimit
            )
            guard let page = envelope.study else {
                throw LocalStoreError.validation("Missing study history for rebound owner \(ownerId) in \(scope.workspaceId)")
            }
            let result = try database.withHotSyncTransaction(
                session: linkedSession, installationId: scope.installationId, scope: scope
            ) { store -> CloudSyncResult? in
                guard let store, try database.loadLastAppliedHotChangeId(workspaceId: scope.workspaceId) == hot,
                      try database.workspaceSyncStateStore.loadReviewModeSyncState(scope: scope).practiceOwnerId == ownerId else {
                    throw CancellationError()
                }
                if try store.applyStudyPage(page, request: request, limit: historyPageLimit) {
                    changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: .studyAction)
                }
                guard !page.cancellationsHaveMore else { return nil }
                let refresh = try store.pendingStudyHistoryRefresh()
                if refresh != nil {
                    changes.record(SyncApplyResult(didApply: true, reviewScheduleImpact: false), entityType: .studyUndo)
                }
                var result = try changes.finish(database: database, workspaceId: scope.workspaceId, entitlement: nil)
                result.studyHistoryRefresh = refresh
                return result
            }
            if let result { return result }
        }
    }

    private static func reviewHistoryResult(insertedCount: Int, evidenceChanged: Bool) -> CloudSyncResult {
        guard insertedCount > 0 || evidenceChanged else { return .noChanges }
        return CloudSyncResult(
            appliedPullChangeCount: insertedCount,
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
    }

    @MainActor
    private static func invalidatePracticeHistory(scope: ReviewModeScope, linkedSession: CloudLinkedSession) {
        guard !Task.isCancelled else { return }
        let invalidation = PracticeHistoryInvalidation(
            scope: scope, configurationMode: linkedSession.configurationMode, apiBaseUrl: linkedSession.apiBaseUrl,
            localAttempt: nil
        )
        NotificationCenter.default.post(name: PracticeHistoryInvalidation.notificationName, object: invalidation)
    }
}

private extension RemoteReviewHistoryPullResponseEnvelope {
    func reviewPage(workspaceId: String, after sequenceId: Int64) throws -> SyncReviewHistoryPullResponse {
        guard self.reviewEvents.count <= historyPageLimit,
              self.reviewEvents.allSatisfy({ $0.workspaceId == workspaceId }),
              self.nextReviewSequenceId >= sequenceId, self.nextReviewSequenceId <= maximumHistorySequenceId,
              !self.hasMore || self.nextReviewSequenceId > sequenceId else {
            throw LocalStoreError.validation("Invalid review history page after \(sequenceId) for workspace \(workspaceId)")
        }
        return SyncReviewHistoryPullResponse(
            reviewEvents: self.reviewEvents.map { CloudSyncMapper.makeReviewEvent(payload: $0) },
            nextReviewSequenceId: self.nextReviewSequenceId,
            hasMore: self.hasMore
        )
    }
}

private extension RemotePracticeHistoryPage {
    func localPage(workspaceId: String, after sequenceId: Int64?) throws -> PracticeHistoryPage {
        guard let sequenceId, self.practiceAnswers.count <= historyPageLimit,
              !self.practiceHasMore || !self.practiceAnswers.isEmpty else {
            throw LocalStoreError.validation("Unexpected or invalid practice history page for workspace \(workspaceId)")
        }
        var previousSequenceId = sequenceId
        var answers: [LocalPracticeAnswer] = []
        for answer in self.practiceAnswers {
            guard answer.workspaceId == workspaceId, answer.practiceSequenceId > previousSequenceId,
                  answer.practiceSequenceId <= maximumHistorySequenceId else {
                throw LocalStoreError.validation(
                    "Invalid practice attempt \(answer.attemptId) after \(previousSequenceId) for workspace \(workspaceId)"
                )
            }
            answers.append(try answer.localAnswer())
            previousSequenceId = answer.practiceSequenceId
        }
        guard self.nextPracticeSequenceId == previousSequenceId else {
            throw LocalStoreError.validation(
                "Practice history cursor \(self.nextPracticeSequenceId) does not match last sequence \(previousSequenceId)"
            )
        }
        return PracticeHistoryPage(answers: answers, nextSequenceId: self.nextPracticeSequenceId, hasMore: self.practiceHasMore)
    }
}

private extension RemotePracticeAnswerEnvelope {
    func localAnswer() throws -> LocalPracticeAnswer {
        guard let clientMillis = parseStrictIsoTimestampEpochMillis(value: self.answeredAtClient),
              let serverMillis = parseStrictIsoTimestampEpochMillis(value: self.answeredAtServer),
              progressStrictDate(localDate: self.localDate, calendar: makeProgressStoreCalendar(timeZone: .gmt)) != nil,
              !self.timeZone.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              (1...Int(Int32.max)).contains(self.delaySeconds) else {
            throw LocalStoreError.validation("Invalid dates, time zone or delay for practice attempt \(self.attemptId)")
        }
        return LocalPracticeAnswer(
            attempt: LocalPracticeAttempt(
                attemptId: self.attemptId,
                cardId: self.cardId.uuidString.lowercased(),
                sessionId: self.sessionId,
                rating: self.rating,
                answeredAtClientMillis: clientMillis,
                timeZone: self.timeZone,
                answeredLocalDate: self.localDate,
                delaySeconds: self.delaySeconds,
                shownEarly: self.shownEarly
            ),
            answeredAtServerMillis: serverMillis,
            practiceSequenceId: self.practiceSequenceId
        )
    }
}
