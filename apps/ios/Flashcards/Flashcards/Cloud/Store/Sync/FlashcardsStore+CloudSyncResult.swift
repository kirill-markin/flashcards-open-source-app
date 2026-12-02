import Foundation

/**
 Whether the sync wrote anything Review reads: pulled or bootstrapped entities, pulled or imported review
 history, or a local id repair each record their entity type. Pushes and outbox cleanup record none, so a
 sync after a rating or an idle polling tick rebuilds nothing. See docs/fsrs-scheduling-logic.md#non-blocking-review.
 */
func syncAppliedRemoteChanges(result: CloudSyncResult) -> Bool {
    result.changedEntityTypes.isEmpty == false
}

@MainActor
extension FlashcardsStore {
    /// Called right after the sync returns, before anything that can throw, so a caller that fails or never
    /// applies the result still leaves the next applied sync to rebuild.
    func markUnrebuiltSyncWritesIfNeeded(syncResult: CloudSyncResult) {
        if syncAppliedRemoteChanges(result: syncResult) {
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
        try await self.refreshAfterCommittedSyncWrites(
            syncResult: syncResult,
            now: now,
            allowsVisibleChangeBanner: trigger.allowsVisibleChangeBanner,
            validateContext: validateContext
        )
        try validateContext()
        await self.handleProgressSyncCompletion(now: now, syncResult: syncResult, syncGeneration: syncGeneration)
        try validateContext()
        if let error = syncResult.deferredGuestContentFailure {
            self.syncStatus = .failed(message: Flashcards.errorMessage(error: error))
            if trigger.surfacesGlobalErrorMessage {
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
            return
        }
        self.lastSuccessfulCloudSyncAt = nowIsoTimestamp()
        self.syncStatus = .idle
        self.globalErrorMessage = ""
    }

    private func refreshAfterCommittedSyncWrites(
        syncResult: CloudSyncResult,
        now: Date,
        allowsVisibleChangeBanner: Bool,
        validateContext: () throws -> Void
    ) async throws {
        let database = self.database
        let workspaceId = self.workspace?.workspaceId
        let token: String?
        if let database, let workspaceId {
            token = try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: workspaceId)
        } else {
            token = nil
        }
        guard token != nil || self.hasUnrebuiltSyncWrites || syncAppliedRemoteChanges(result: syncResult) else {
            return
        }
        // A failed sync can leave committed card changes with no pull counters to describe them.
        if syncResult.reviewScheduleImpactingPullChangeCount > 0 || (token != nil && syncResult.appliedPullChangeCount == 0) {
            self.reviewDueSourceVersion += 1
        }
        #if !targetEnvironment(macCatalyst)
        if let database, let workspaceId, let pending = self.remoteCardRefreshAwaitingWidget,
           pending.database === database, pending.workspaceId == workspaceId {
            self.remoteCardRefreshAwaitingWidget = nil
        }
        #endif
        let reviewRefreshOutcome = try await self.rebuildReviewDataAfterSyncAppliedRemoteChanges(
            syncResult: syncResult,
            now: now,
            allowsVisibleChangeBanner: allowsVisibleChangeBanner,
            validateContext: validateContext
        )
        try validateContext()
        if reviewRefreshOutcome != .deferred, let database, let workspaceId, let token,
           self.database === database, self.workspace?.workspaceId == workspaceId {
            #if targetEnvironment(macCatalyst)
            try database.workspaceSyncStateStore.finishRemoteCardRefresh(workspaceId: workspaceId, token: token)
            #else
            self.remoteCardRefreshAwaitingWidget = (database, workspaceId, token)
            #endif
        }
        self.localReadVersion += 1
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
        if allowsVisibleChangeBanner {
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
