import Foundation

/**
 Whether the sync wrote anything Review reads: pulled or bootstrapped entities, pulled or imported review
 history, or a local id repair each record their entity type. Pushes and outbox cleanup record none, so a
 sync after a rating or an idle polling tick rebuilds nothing. See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */
func syncAppliedRemoteChanges(result: CloudSyncResult) -> Bool {
    result.changedEntityTypes.isEmpty == false
}

private extension CloudSyncResult {
    var syncFailureMessage: String? {
        if let failure = self.deferredGuestContentFailure { return Flashcards.errorMessage(error: failure) }
        guard let studyRejections else { return self.reviewModeSyncIssue }
        return [self.reviewModeSyncIssue, studyRejections.message].compactMap { $0 }.joined(separator: "\n")
    }
}

// A retained card can be outside the SQL window. Check just this prepared set
// before the ordinary reconciliation has a chance to keep it from the card cache.
private func loadHeldPreparedCardIds(
    databaseURL: URL, scope: ReviewModeScope, cardIds: Set<String>, restored: RestoredStudyCard?, now: Date
) async throws -> Set<String> {
    guard !cardIds.isEmpty else { return [] }
    let reader = try LocalDatabase(readOnlyDatabaseURL: databaseURL)
    let held = try reader.core.inReadTransaction {
        guard try reader.reviewModeScope(workspaceId: scope.workspaceId) == scope else {
            throw CancellationError()
        }
        var held = Set(try reader.core.query(
            sql: """
            SELECT d.card_id FROM json_each(?) AS prepared
            CROSS JOIN review_deferrals d CROSS JOIN cards
            WHERE d.workspace_id = ? AND d.owner_id = ? AND d.card_id = prepared.value
                AND d.deferred_until_millis > ? AND \(ReviewModeStore.matchingDeferralBasisSQL)
            """,
            values: [.text(try reader.core.encodeJsonString(value: cardIds))] + scope.bindings
                + [.integer(epochMillis(date: now))] + scope.deferralBasisBindings
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        })
        if let restored, held.contains(restored.snapshot.cardId),
           try reader.loadRestoredReviewCard(
               workspaceId: scope.workspaceId, cardId: restored.snapshot.cardId,
               filter: restored.scope.filter, operationId: restored.operationId, now: now
           ) != nil {
            held.remove(restored.snapshot.cardId)
        }
        return held
    }
    try reader.close()
    return held
}

@MainActor
extension FlashcardsStore {
    /// Called right after the sync returns, before anything that can throw, so a caller that fails or never
    /// applies the result still leaves the next applied sync to rebuild.
    func markUnrebuiltSyncWritesIfNeeded(syncResult: CloudSyncResult) {
        if syncResult.pendingHistory?.publication == nil,
           !syncResult.changedEntityTypes.isSubset(of: [.reviewDeferral]) {
            self.hasUnrebuiltSyncWrites = true
        }
    }

    /// Pushed reviews still reach Progress through `handleProgressSyncCompletion` when nothing was rebuilt.
    func applySyncResultWithoutBlockingReset(
        syncResult: CloudSyncResult,
        now: Date,
        trigger: CloudSyncTrigger
    ) async throws {
        try await self.applySyncResultWithoutBlockingReset(
            syncResult: syncResult,
            now: now,
            trigger: trigger,
            syncGeneration: nil,
            validateContext: {}
        )
    }

    func applyCurrentLinkedSyncResult(
        syncResult: CloudSyncResult,
        linkedSession: CloudLinkedSession,
        syncGeneration: UUID,
        now: Date,
        trigger: CloudSyncTrigger
    ) async throws {
        try await self.applySyncResultWithoutBlockingReset(
            syncResult: syncResult,
            now: now,
            trigger: trigger,
            syncGeneration: syncGeneration,
            validateContext: {
                try self.cloudRuntime.checkSyncGeneration(syncGeneration)
                try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: linkedSession)
            }
        )
    }

    private func applySyncResultWithoutBlockingReset(
        syncResult: CloudSyncResult,
        now: Date,
        trigger: CloudSyncTrigger,
        syncGeneration: UUID?,
        validateContext: () throws -> Void
    ) async throws {
        try validateContext()
        if let history = syncResult.pendingHistory {
            guard let generation = history.syncGeneration else { throw CancellationError() }
            let publication: Task<Void, Error>
            if let existing = history.publication {
                publication = existing
            } else {
                publication = Task { @MainActor in
                    try await self.publishSyncResult(
                        syncResult: syncResult, now: now, trigger: trigger, syncGeneration: generation,
                        validateContext: { try self.validateHistoryContext(history, generation: generation) }
                    )
                    self.scheduleReviewHistory(history, generation: generation, trigger: trigger)
                }
                history.publication = publication
            }
            try await publication.value
            try validateContext()
            try self.validateHistoryContext(history, generation: generation)
            if trigger.allowsVisibleChangeBanner, let changes = history.libraryChanges {
                history.libraryChanges = nil
                self.enqueueBackgroundSyncVisibleChangeBannerIfNeeded(bootstrapRefreshOutcome: changes)
            }
        } else {
            try await self.publishSyncResult(
                syncResult: syncResult, now: now, trigger: trigger, syncGeneration: syncGeneration,
                validateContext: validateContext
            )
        }
        if trigger.surfacesGlobalErrorMessage {
            if let failure = syncResult.deferredGuestContentFailure {
                self.globalErrorMessage = Flashcards.errorMessage(error: failure)
            } else if let issue = syncResult.reviewModeSyncIssue {
                self.globalErrorMessage = issue
            }
        }
        // Keep durable rejection IDs until Review acknowledges exactly what the learner saw.
        if syncResult.studyRejections != nil || syncResult.changedEntityTypes.contains(.studyAction)
            || syncResult.changedEntityTypes.contains(.studyUndo) {
            self.studyHistoryVersion += 1
        }
    }

    private func publishSyncResult(
        syncResult: CloudSyncResult,
        now: Date,
        trigger: CloudSyncTrigger,
        syncGeneration: UUID?,
        validateContext: () throws -> Void
    ) async throws {
        try validateContext()
        try await self.refreshAfterCommittedSyncWrites(
            syncResult: syncResult, now: now,
            allowsVisibleChangeBanner: trigger.allowsVisibleChangeBanner, validateContext: validateContext
        )
        try validateContext()
        await self.handleProgressSyncCompletion(now: now, syncResult: syncResult, syncGeneration: syncGeneration)
        try validateContext()
        if let scope = syncResult.studyRejections?.scope {
            guard self.workspace?.workspaceId == scope.workspaceId,
                  try self.database?.reviewModeScope(workspaceId: scope.workspaceId) == scope else {
                throw CancellationError()
            }
        }
        if let message = syncResult.syncFailureMessage {
            self.syncStatus = .failed(message: message)
            return
        }
        self.lastSuccessfulCloudSyncAt = nowIsoTimestamp()
        self.syncStatus = .idle
        self.globalErrorMessage = ""
    }

    private func validateHistoryContext(_ history: ReviewHistoryPull, generation: UUID) throws {
        try self.cloudRuntime.checkSyncGeneration(generation)
        try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: history.linkedSession)
        try self.cloudRuntime.throwIfWorkspaceDeletionBlocksSync(linkedSession: history.linkedSession)
        guard self.workspace?.workspaceId == history.scope.workspaceId,
              self.cloudSettings?.installationId == history.scope.installationId else {
            throw CancellationError()
        }
    }

    private func scheduleReviewHistory(_ history: ReviewHistoryPull, generation: UUID, trigger: CloudSyncTrigger) {
        self.cloudRuntime.scheduleReviewHistory { [weak self] in
            guard let self else { return }
            do {
                try self.validateHistoryContext(history, generation: generation)
                // A first link may still be clearing the previous credential recovery gate.
                _ = try await self.cloudRuntime.waitForActiveCloudCompletionIfNeeded()
                try self.validateHistoryContext(history, generation: generation)
                if history.linkedSession.authorization.isGuest {
                    try self.throwIfCustomGuestWorkspacePausedDuringSync(linkedSession: history.linkedSession)
                    try await self.pullReviewHistory(history, session: history.linkedSession, generation: generation)
                } else {
                    // Retry a 401 once, without signing out for a rejected background request.
                    try await self.withStoredAuthenticatedCredentials(
                        validateContext: { try self.validateHistoryContext(history, generation: generation) }
                    ) { credentials, configuration in
                        guard let session = self.cloudRuntime.activeCloudSession(),
                              session.authorization == .bearer(credentials.idToken),
                              session.configurationMode == configuration.mode,
                              session.apiBaseUrl == configuration.apiBaseUrl else {
                            throw CancellationError()
                        }
                        try await self.pullReviewHistory(history, session: session, generation: generation)
                    }
                }
            } catch {
                guard !Task.isCancelled, !isRequestCancellationError(error: error),
                      self.cloudRuntime.isCurrentSyncGeneration(generation),
                      let session = self.cloudRuntime.activeCloudSession(),
                      cloudLinkedSessionsMatchStableContext(session, history.linkedSession) else { return }
                logCloudFlowPhase(
                    phase: .initialPull, outcome: "failure", workspaceId: history.scope.workspaceId,
                    installationId: history.scope.installationId, errorMessage: error.localizedDescription
                )
                self.captureCloudSyncFailureIfNeeded(
                    error: error, linkedSession: session, fallbackCloudState: self.cloudSettings?.cloudState,
                    trigger: trigger, action: "pull_review_history"
                )
                if self.syncStatus == .idle, !self.cloudRuntime.hasQueuedReviewHistory {
                    self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error)
                }
            }
        }
    }

    private func pullReviewHistory(
        _ history: ReviewHistoryPull,
        session: CloudLinkedSession,
        generation: UUID
    ) async throws {
        let credentialRevision = self.dependencies.credentialStore.revision
        do {
            try await history.pull(using: session) { changes in
                try self.validateHistoryContext(history, generation: generation)
                if changes.changedEntityTypes.contains(.studyAction) || changes.changedEntityTypes.contains(.studyUndo) {
                    self.studyHistoryVersion += 1
                }
                let now = Date()
                self.reconcileReviewReminderAttentionAfterReviewLogs(now: now)
                self.reconcileStrictReminders(trigger: .reviewHistoryImported, now: now)
                self.reconcileReviewNotifications(trigger: .filterChanged, now: now)
                await self.handleProgressSyncCompletion(now: now, syncResult: changes, syncGeneration: generation)
                try self.validateHistoryContext(history, generation: generation)
            }
        } catch {
            try self.validateHistoryContext(history, generation: generation)
            if session.authorization.isGuest {
                if try self.enterCustomGuestWorkspacePauseIfNeeded(error: error, linkedSession: session, detectedAt: Date()) {
                    return
                }
                throw error
            }
            let checkOwner = {
                try self.validateHistoryContext(history, generation: generation)
                guard self.cloudRuntime.activeCloudSession()?.authorization == session.authorization,
                      self.dependencies.credentialStore.revision == credentialRevision,
                      let settings = self.cloudSettings, settings.cloudState == .linked,
                      settings.linkedUserId == session.userId,
                      (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == session.workspaceId,
                      let database = self.database else { throw CancellationError() }
                try history.checkRecoveryOwner(database: database, session: session)
            }
            if self.isCloudAccountDeletedError(error) {
                try checkOwner()
                self.handleRemoteAccountDeletedCleanup()
                return
            }
            if try await self.enterLinkedWorkspaceUnavailableRecoveryIfNeeded(
                error: error, linkedSession: session, detectedAt: Date(), validateContext: checkOwner
            ) {
                return
            }
            throw error
        }
    }

    private func refreshAfterCommittedSyncWrites(
        syncResult: CloudSyncResult,
        now: Date,
        allowsVisibleChangeBanner: Bool,
        validateContext: () throws -> Void
    ) async throws {
        let database = self.database
        let workspaceId = self.workspace?.workspaceId
        var token: String?
        if let database, let workspaceId {
            token = try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId)
            #if !targetEnvironment(macCatalyst)
            if let pending = self.remoteCardRefreshAwaitingWidget,
               pending.database === database, pending.workspaceId == workspaceId, pending.token == token {
                token = nil
            }
            #endif
        }
        guard token != nil || self.hasUnrebuiltSyncWrites || syncAppliedRemoteChanges(result: syncResult) else {
            return
        }
        let hasDeferrals = syncResult.changedEntityTypes.contains(.reviewDeferral)
            || token?.hasPrefix(reviewDeferralRefreshTokenPrefix) == true
        let onlyDeferrals = hasDeferrals && !self.hasUnrebuiltSyncWrites
            && syncResult.changedEntityTypes.isSubset(of: [.reviewDeferral])
            && token?.hasPrefix(reviewDeferralRefreshTokenPrefix) != false
        let interrupted = self.reviewRuntime.activeReviewLoadRequestIds
        let studyScope = self.reviewStudyScope
        let removedHeldCards: Bool
        let invalidatedVersion: Int?
        if hasDeferrals || token != nil || syncResult.changedEntityTypes.contains(.card) {
            (removedHeldCards, invalidatedVersion) = try await self.removeHeldPreparedReviewCards(
                change: onlyDeferrals ? .deferralsOnly : .content, now: now, validateContext: validateContext
            )
        } else {
            removedHeldCards = false
            invalidatedVersion = nil
        }
        // A changed bootstrap resumes interrupted loads itself. An unchanged or failed
        // read still needs to settle the requests this refresh invalidated.
        defer {
            if let invalidatedVersion, self.database === database, self.reviewStudyScope == studyScope,
               self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: invalidatedVersion),
               !interrupted.isDisjoint(with: self.reviewRuntime.activeReviewLoadRequestIds) {
                // A window refresh can finish the chunk without clearing its request.
                if !self.isReviewQueueChunkLoading, let id = self.reviewRuntime.state.activeReviewQueueChunkRequestId,
                   interrupted.contains(id) {
                    self.reviewRuntime.cancelActiveReviewQueueChunkLoad()
                }
                self.resumeReviewLoadsInvalidatedBySourceChange(now: now)
            }
        }
        let refreshDeferrals = hasDeferrals || removedHeldCards || (token != nil && syncResult.appliedPullChangeCount == 0)
        if refreshDeferrals || syncResult.reviewScheduleImpactingPullChangeCount > 0 {
            self.reviewDueSourceVersion += 1
        }
        #if !targetEnvironment(macCatalyst)
        if token != nil, let database, let workspaceId, let pending = self.remoteCardRefreshAwaitingWidget,
           pending.database === database, pending.workspaceId == workspaceId {
            self.remoteCardRefreshAwaitingWidget = nil
        }
        #endif
        if refreshDeferrals {
            self.reviewScheduleVersion += 1
        }
        let reviewRefreshOutcome: ReviewRefreshOutcome
        if onlyDeferrals {
            // Mixed syncs reconcile reminders when publishing the bootstrap snapshot.
            if self.reviewNotificationsSettings.isEnabled {
                self.reconcileReviewNotifications(trigger: .filterChanged, now: now)
                self.workspaceReviewDue?.remindersRequestedForVersion = self.reviewDueSourceVersion
            }
            reviewRefreshOutcome = try await self.refreshReviewState(
                now: now, mode: .backgroundReconcileSilently, validateContext: validateContext
            )
        } else {
            reviewRefreshOutcome = try await self.rebuildReviewDataAfterSyncAppliedRemoteChanges(
                syncResult: syncResult,
                now: now,
                allowsVisibleChangeBanner: allowsVisibleChangeBanner,
                validateContext: validateContext
            )
        }
        try validateContext()
        if reviewRefreshOutcome != .deferred, let database, let workspaceId, let token,
           self.database === database, self.workspace?.workspaceId == workspaceId {
            #if targetEnvironment(macCatalyst)
            try database.workspaceSyncStateStore.finishRemoteCardRefresh(workspaceId: workspaceId, token: token)
            #else
            self.remoteCardRefreshAwaitingWidget = (database, workspaceId, token)
            #endif
        }
        if !onlyDeferrals { self.localReadVersion += 1 }
    }

    private var preparedReviewCardIds: Set<String> {
        var cardIds = Set(self.reviewQueue.map(\.cardId))
        if let presentedReviewCard { cardIds.insert(presentedReviewCard.cardId) }
        return cardIds
    }

    private func removeHeldPreparedReviewCards(
        change: ReviewQueueRuntime.SourceChange, now: Date, validateContext: () throws -> Void
    ) async throws -> (removed: Bool, invalidatedVersion: Int?) {
        guard let database, let workspaceId = self.workspace?.workspaceId else { return (false, nil) }
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        guard settings.linkedUserId?.isEmpty == false else { return (false, nil) }
        let scope = try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings)
        try Task.checkCancellation()
        let interrupted = self.reviewRuntime.activeReviewLoadRequestIds
        self.reviewRuntime.invalidateReviewSource(change)
        let invalidatedVersion = self.reviewRuntime.currentReviewSourceVersion()

        func stillOwnsInterruptedLoads() -> Bool {
            self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: invalidatedVersion)
                && !interrupted.isDisjoint(with: self.reviewRuntime.activeReviewLoadRequestIds)
        }

        func sameOwner() throws -> Bool {
            guard self.database === database, self.workspace?.workspaceId == workspaceId else { return false }
            return try database.reviewModeScope(workspaceId: workspaceId) == scope
        }

        while true {
            let sourceVersion = self.reviewRuntime.currentReviewSourceVersion()
            let restored = self.restoredReviewCard
            let cardIds: Set<String>
            let held: Set<String>
            do {
                // A resumed card page can make an already committed hold eligible.
                let hasHolds = try database.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { read in
                    guard read.ownerId == scope.ownerId else { throw CancellationError() }
                    return read.hasUnexpiredDeferrals
                }
                guard hasHolds else { return (false, invalidatedVersion) }
                cardIds = self.preparedReviewCardIds
                held = try await loadHeldPreparedCardIds(
                    databaseURL: database.databaseURL, scope: scope, cardIds: cardIds, restored: restored, now: now
                )
                try Task.checkCancellation()
                try validateContext()
            } catch {
                if stillOwnsInterruptedLoads(), try sameOwner() {
                    self.resumeReviewLoadsInvalidatedBySourceChange(now: now)
                }
                throw error
            }
            guard try sameOwner() else { throw CancellationError() }
            guard self.reviewRuntime.reviewSourceVersionMatches(sourceVersion: sourceVersion),
                  self.restoredReviewCard?.operationId == restored?.operationId,
                  self.preparedReviewCardIds == cardIds else { continue }
            guard !held.isEmpty else { return (false, invalidatedVersion) }

            // A head started during the read can restore its captured next card from the cache.
            let restartHead = self.isReviewHeadLoading
            if restartHead { self.reviewRuntime.cancelActiveReviewLoad() }
            self.reviewRuntime.invalidateReviewReconciliation()
            self.reviewQueue.removeAll { held.contains($0.cardId) }
            if let shown = self.presentedReviewCard, held.contains(shown.cardId) {
                self.restoredStudyCards[.review] = nil
                self.presentedReviewCard = self.reviewRuntime.visibleReviewQueue(publishedState: self.currentReviewPublishedState()).first
            }
            if restartHead || stillOwnsInterruptedLoads() { self.resumeReviewLoadsInvalidatedBySourceChange(now: now) }
            return (true, nil)
        }
    }

    /**
     The `.syncAppliedRemoteChanges` rebuild. Unlike `rebuildReviewData(reason:now:)`'s background rebuilds it is
     awaited, so the sync fails with it and can report a shown card that left review on another device.
     It also shows what earlier syncs wrote without a rebuild, so the flag is cleared before reading and
     restored on failure.
     */
    private func rebuildReviewDataAfterSyncAppliedRemoteChanges(
        syncResult: CloudSyncResult,
        now: Date,
        allowsVisibleChangeBanner: Bool,
        validateContext: () throws -> Void
    ) async throws -> ReviewRefreshOutcome {
        self.hasUnrebuiltSyncWrites = false
        do {
            let outcome = try await self.rebuildReviewDataForSyncResult(
                syncResult: syncResult,
                now: now,
                allowsVisibleChangeBanner: allowsVisibleChangeBanner,
                validateContext: validateContext
            )
            if outcome == .deferred {
                self.hasUnrebuiltSyncWrites = true
            }
            return outcome
        } catch {
            try validateContext()
            self.hasUnrebuiltSyncWrites = true
            throw error
        }
    }

    private func rebuildReviewDataForSyncResult(
        syncResult: CloudSyncResult,
        now: Date,
        allowsVisibleChangeBanner: Bool,
        validateContext: () throws -> Void
    ) async throws -> ReviewRefreshOutcome {
        self.addReviewDataRebuildBreadcrumb(reason: .syncAppliedRemoteChanges)
        let bootstrapRefreshOutcome = try await self.refreshBootstrapSnapshotWithoutReset(
            now: now,
            validateContext: validateContext
        )
        try validateContext()
        let didResetVolatileReviewSelection = self.resetVolatileReviewSelectionAfterLocalIdRepairIfNeeded(
            syncResult: syncResult,
            now: now
        )
        let reviewRefreshOutcome: ReviewRefreshOutcome
        if didResetVolatileReviewSelection {
            reviewRefreshOutcome = .deferred
        } else {
            let reviewRefreshMode: ReviewRefreshMode
            if allowsVisibleChangeBanner || syncResult.appliedPullChanges {
                reviewRefreshMode = .backgroundReconcileWithVisibleChangeBanner
            } else {
                reviewRefreshMode = .backgroundReconcileSilently
            }
            reviewRefreshOutcome = try await self.refreshReviewState(
                now: now,
                mode: reviewRefreshMode,
                validateContext: validateContext
            )
            try validateContext()
        }
        self.reconcileStrictReminders(trigger: .reviewHistoryImported, now: now)
        if let history = syncResult.pendingHistory {
            history.libraryChanges = bootstrapRefreshOutcome
        } else if allowsVisibleChangeBanner {
            self.enqueueBackgroundSyncVisibleChangeBannerIfNeeded(
                bootstrapRefreshOutcome: bootstrapRefreshOutcome
            )
        }
        return reviewRefreshOutcome
    }

    func failureErrorAfterRefreshingCommittedSyncWrites(
        error: Error,
        linkedSession: CloudLinkedSession,
        now: Date,
        syncGeneration: UUID
    ) async throws -> Error {
        let localIdRepairFailure = error as? CloudSyncLocalIdRepairFailure
        let workspaceId = linkedSession.workspaceId
        if let database = self.database,
           self.workspace?.workspaceId == workspaceId,
           let activeSession = self.cloudRuntime.activeCloudSession(),
           cloudLinkedSessionsMatchStableContext(activeSession, linkedSession) {
            let validateContext = {
                try self.cloudRuntime.checkSyncGeneration(syncGeneration)
                try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: linkedSession)
                guard self.database === database, self.workspace?.workspaceId == workspaceId else {
                    throw CancellationError()
                }
            }
            try validateContext()
            await self.refreshProgressReviewScheduleAfterFailedSync(
                database: database, now: now, syncGeneration: syncGeneration
            )
            try validateContext()
            if try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId) != nil {
                try await self.refreshAfterCommittedSyncWrites(
                    syncResult: localIdRepairFailure?.syncResult ?? .noChanges,
                    now: now,
                    allowsVisibleChangeBanner: false,
                    validateContext: validateContext
                )
            } else if let localIdRepairFailure {
                try await self.applyLocalIdRepairSideEffectsAfterSyncFailure(
                    syncResult: localIdRepairFailure.syncResult,
                    now: now,
                    syncGeneration: syncGeneration
                )
            }
        } else if let localIdRepairFailure {
            try await self.applyLocalIdRepairSideEffectsAfterSyncFailure(
                syncResult: localIdRepairFailure.syncResult,
                now: now,
                syncGeneration: syncGeneration
            )
        }

        return localIdRepairFailure?.underlyingError ?? error
    }

    private func applyLocalIdRepairSideEffectsAfterSyncFailure(
        syncResult: CloudSyncResult,
        now: Date,
        syncGeneration: UUID
    ) async throws {
        let bootstrapRefreshOutcome = try await self.refreshBootstrapSnapshotWithoutReset(now: now) {
            try self.cloudRuntime.checkSyncGeneration(syncGeneration)
        }
        try self.cloudRuntime.checkSyncGeneration(syncGeneration)
        let didResetVolatileReviewSelection = self.resetVolatileReviewSelectionAfterLocalIdRepairIfNeeded(
            syncResult: syncResult,
            now: now
        )
        if didResetVolatileReviewSelection {
            self.reconcileStrictReminders(trigger: .reviewHistoryImported, now: now)
        }
        if bootstrapRefreshOutcome.didChange || didResetVolatileReviewSelection {
            self.localReadVersion += 1
        }
    }

    /**
     Local re-id recovery can invalidate volatile review filters and selections
     that store entity ids. Reset broadly to All Cards instead of preserving
     individual filters with fragile per-entity repair logic.
     */
    private func resetVolatileReviewSelectionAfterLocalIdRepairIfNeeded(
        syncResult: CloudSyncResult,
        now: Date
    ) -> Bool {
        guard syncResult.localIdRepairEntityTypes.isEmpty == false else {
            return false
        }

        self.selectedReviewFilter = .allCards
        self.persistSelectedReviewFilter(reviewFilter: .allCards)
        self.startReviewLoad(reviewFilter: .allCards, now: now)
        self.reconcileReviewNotifications(trigger: .filterChanged, now: now)
        return true
    }

    private func enqueueBackgroundSyncVisibleChangeBannerIfNeeded(
        bootstrapRefreshOutcome: BootstrapSnapshotRefreshOutcome
    ) {
        guard self.currentVisibleTab == .library
            && self.currentLibraryAnalyticsSurface == .cards else {
            return
        }
        guard bootstrapRefreshOutcome.workspaceChanged
            || bootstrapRefreshOutcome.cardsChanged else {
            return
        }

        self.enqueueTransientBanner(banner: makeCardsUpdatedFromCloudBanner())
    }
}
