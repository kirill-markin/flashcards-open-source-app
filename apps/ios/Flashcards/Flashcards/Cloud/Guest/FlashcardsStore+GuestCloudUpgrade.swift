import Foundation

struct GuestUpgradeDraftBindingRequired: Error {}

enum GuestUpgradeChatRequest: Hashable {
    case bootstrap
    case usage
}

@MainActor
extension FlashcardsStore {
    var isGuestUpgradeBlockingLocalOutboxMutations: Bool {
        self.access(keyPath: \.isGuestUpgradeBlockingLocalOutboxMutations)
        do {
            try self.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade()
            return false
        } catch {
            return true
        }
    }

    func assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade() throws {
        try Flashcards.assertLocalOutboxMutationAllowedDuringPendingGuestUpgrade(
            isGuestUpgradeLocalOutboxMutationBlocked: self.isGuestUpgradeLocalOutboxMutationBlocked,
            userDefaults: self.userDefaults
        )
    }

    func completeGuestCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection
    ) async throws {
        try await self.completeGuestCloudLink(
            linkContext: linkContext,
            selection: selection,
            technicalErrorCaptureContext: nil
        )
    }

    func completeGuestCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        technicalErrorCaptureContext: TechnicalErrorCaptureContext?
    ) async throws {
        _ = try await self.cloudRuntime.runWorkspaceCompletion { [weak self] in
            guard let self else {
                throw LocalStoreError.uninitialized("Flashcards store is unavailable")
            }

            if linkContext.postAuthRecoveryRoute == .guestLocalRecovery
                || linkContext.postAuthRecoveryRoute == .pendingGuestUpgradeMissingGuestSessionRecovery {
                try self.throwIfGuestLocalRecoveryRequired()
            }
            guard let guestUpgradeMode = linkContext.guestUpgradeMode else {
                throw LocalStoreError.uninitialized("Guest upgrade context is unavailable")
            }

            let configuration = try self.currentCloudServiceConfiguration()
            let trigger = self.postAuthCloudSyncTrigger(
                now: Date(),
                technicalErrorCaptureContext: technicalErrorCaptureContext
            )
            try self.validatePendingGuestUpgradeAccountIfNeeded(
                userId: linkContext.userId,
                apiBaseUrl: linkContext.apiBaseUrl
            )
            let pendingState = try self.loadPendingGuestUpgradeState()
            if let pendingState {
                guard pendingState.common.userId == linkContext.userId,
                      pendingState.common.apiBaseUrl == linkContext.apiBaseUrl,
                      pendingState.common.apiBaseUrl == configuration.apiBaseUrl,
                      pendingState.common.configurationMode == configuration.mode else {
                    throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
                }
                switch pendingState {
                case .inFlight(var state):
                    if let chat = self.cachedAIChatStore, chat.quotaSignIn?.draftId != nil {
                        let guest = try self.loadPendingGuestUpgradeGuestSession(state: state, detectedAt: trigger.now)
                        state.common.chatDraft = try chat.quotaDraftForGuestUpgrade(
                            guestUserId: guest.userId, guestWorkspaceId: guest.workspaceId,
                            apiBaseUrl: guest.apiBaseUrl, configurationMode: guest.configurationMode
                        )
                        try self.savePendingGuestUpgradeState(state: .inFlight(state))
                    }
                case .completed(let state):
                    _ = try self.bindCompletedGuestUpgradeDraftForSignIn(state)
                case .selectionRequired(let rejectedState):
                    guard linkContext.demoOnlyDestinationWorkspaceId == nil,
                          guestUpgradeMode == .mergeRequired else {
                        throw LocalStoreError.validation("Guest content changed. Prepare the account upgrade again and choose where to transfer it.")
                    }
                    _ = try self.loadPendingGuestUpgradeGuestSession(state: rejectedState, detectedAt: trigger.now)
                }
                if pendingState.requiresCompletion {
                    try self.saveSignInCredentials(credentials: linkContext.credentials)
                    return try await self.performPendingGuestUpgradeResume(trigger: trigger)
                }
            }
            guard let guestSession = try self.loadUsableGuestSessionForCurrentConfiguration() else {
                try self.markPendingGuestUpgradeGuestSessionMissing(detectedAt: trigger.now)
                try self.throwIfCloudCredentialRecoveryRequired()
                throw LocalStoreError.uninitialized("Guest AI session is unavailable")
            }
            let chatDraft = try self.cachedAIChatStore?.quotaDraftForGuestUpgrade(
                guestUserId: guestSession.userId, guestWorkspaceId: guestSession.workspaceId,
                apiBaseUrl: guestSession.apiBaseUrl, configurationMode: guestSession.configurationMode
            ) ?? pendingState?.common.chatDraft
            await self.blockGuestUpgradeLocalOutboxMutationsBeforeDrain()
            do {
                // The wait above is a bare `withCheckedContinuation` with no cancellation handler,
                // so a body parked in it never observes the cancel and resumes on its own schedule.
                // Re-read it here. Inside the `do` and before the drain on purpose: the drain's own
                // catch sets `syncStatus` and `globalErrorMessage` without short-circuiting on
                // cancellation, and someone who just erased their data must not be shown an error
                // about it. The catch below only unblocks mutations and rethrows.
                try Task.checkCancellation()
                // Guest upgrade completion only merges already-synced cloud state.
                // Drain normal guest sync first so no pending guest outbox is carried
                // into the linked workspace.
                try await self.drainGuestWorkspaceBeforeUpgrade(
                    guestSession: guestSession,
                    configuration: configuration,
                    trigger: trigger
                )
                try await self.flushGuestAIConsentBeforeUpgrade(guest: guestSession)
                try Task.checkCancellation()
                try self.saveSignInCredentials(credentials: linkContext.credentials)
                let inFlightState = try pendingGuestUpgradeInFlightState(
                    linkContext: linkContext,
                    configuration: configuration,
                    guestSession: guestSession,
                    selection: selection,
                    supportsDroppedEntities: guestUpgradeMode == .mergeRequired,
                    chatDraft: chatDraft
                )
                try self.savePendingGuestUpgradeState(state: inFlightState)

                let completionState = try await self.completePendingGuestUpgradeIfNeeded(
                    state: inFlightState,
                    detectedAt: trigger.now
                )
                let demoCardCleanup: GuestUpgradeDemoCardCleanup? = guestUpgradeMode == .mergeRequired
                    && linkContext.demoOnlyDestinationWorkspaceId == nil
                    ? self.captureGuestUpgradeDemoCardCleanupReportingFailure(guestWorkspaceId: guestSession.workspaceId)
                    : nil
                do {
                    defer {
                        self.applyCloudAccountPreferences(
                            preferences: linkContext.preferences,
                            linkContext: linkContext
                        )
                    }

                    try await self.finalizePendingGuestUpgradeCompletion(
                        state: completionState,
                        trigger: trigger
                    )
                }
                try self.unblockGuestUpgradeLocalOutboxMutationsIfPossible()
                if let demoCardCleanup {
                    self.queueGuestUpgradeDemoCleanupReportingFailure(cleanup: demoCardCleanup)
                }
                return completionState.workspace
            } catch {
                try self.unblockGuestUpgradeLocalOutboxMutationsIfPossible()
                throw error
            }
        }
    }

    func resumePendingGuestUpgradeIfNeeded(trigger: CloudSyncTrigger) async throws -> Bool {
        guard let state = try self.loadPendingGuestUpgradeState(), state.requiresCompletion else {
            return false
        }

        do {
            if let active = self.cloudRuntime.state.activeWorkspaceCompletionTask {
                _ = try await active.task.value
            } else {
                guard !self.requiresGuestUpgradeDraftBinding(state.common.chatDraft) else { throw CancellationError() }
                _ = try await self.cloudRuntime.runWorkspaceCompletion { [weak self] in
                    guard let self else {
                        throw LocalStoreError.uninitialized("Flashcards store is unavailable")
                    }
                    return try await self.performPendingGuestUpgradeResume(trigger: trigger)
                }
            }
        } catch is GuestUpgradeDraftBindingRequired {
            throw CancellationError()
        }
        return true
    }

    private func requiresGuestUpgradeDraftBinding(_ reference: GuestUpgradeChatDraft?) -> Bool {
        guard self.cloudSettings?.cloudState == .guest, let signIn = self.cachedAIChatStore?.quotaSignIn,
              let draftId = signIn.draftId else { return false }
        return reference?.draftId != draftId || reference?.sessionId != signIn.scope.sessionId
    }

    // Reload and lazy chat creation can run before the recovered account's first sync finishes.
    func deferChatRequestDuringGuestUpgrade(_ request: GuestUpgradeChatRequest) -> Bool {
        guard let recovery = self.cloudCredentialRecoveryState,
              let pending = try? self.loadPendingGuestUpgradeState(),
              pending.common.apiBaseUrl == recovery.apiBaseUrl,
              pending.common.configurationMode == recovery.configurationMode else { return false }
        self.deferredGuestUpgradeChatRequests.insert(request)
        return true
    }

    func clearPendingGuestUpgradeStateAndUnblockMutations() {
        self.deferredGuestUpgradeChatRequests.removeAll()
        self.withMutation(keyPath: \.isGuestUpgradeBlockingLocalOutboxMutations) {
            clearPendingGuestUpgradeState(userDefaults: self.userDefaults)
        }
        self.isGuestUpgradeLocalOutboxMutationBlocked = false
        self.reviewSubmissionOutboxMutationGate.unblockReviewSubmissions()
    }

    func prepareGuestUpgradeIfNeeded(
        verifiedContext: CloudVerifiedAuthContext,
        detectedAt: Date
    ) async throws -> CloudGuestUpgradePreparation? {
        guard try self.shouldPrepareGuestUpgradeModeForCloudLink(apiBaseUrl: verifiedContext.apiBaseUrl) else {
            return nil
        }
        if let pendingState = try self.matchingInFlightPendingGuestUpgradeState(apiBaseUrl: verifiedContext.apiBaseUrl) {
            let destinationWorkspaceId: String?
            if case .discardDemoOnly(let workspaceId) = pendingState.selection {
                destinationWorkspaceId = workspaceId
            } else {
                destinationWorkspaceId = nil
            }
            return CloudGuestUpgradePreparation(
                mode: pendingState.supportsDroppedEntities ? .mergeRequired : .bound,
                demoOnlyDestinationWorkspaceId: destinationWorkspaceId
            )
        }
        guard let guestSession = try self.loadUsableGuestSessionForCurrentConfiguration() else {
            try self.markPendingGuestUpgradeGuestSessionMissing(detectedAt: detectedAt)
            try self.throwIfCloudCredentialRecoveryRequired()
            throw LocalStoreError.uninitialized("Guest AI session is unavailable")
        }

        let configuration = try self.currentCloudServiceConfiguration()
        let requiresExplicitSelection: Bool
        if let pendingState = try self.loadPendingGuestUpgradeState(),
           case .selectionRequired(let rejectedState) = pendingState {
            _ = try self.loadPendingGuestUpgradeGuestSession(state: rejectedState, detectedAt: detectedAt)
            requiresExplicitSelection = true
        } else {
            requiresExplicitSelection = false
        }
        await self.blockGuestUpgradeLocalOutboxMutationsBeforeDrain()
        do {
            try Task.checkCancellation()
            // Only fresh preparation drains the guest; saved completions may have retired it.
            try await self.drainGuestWorkspaceBeforeUpgrade(
                guestSession: guestSession,
                configuration: configuration,
                trigger: self.postAuthCloudSyncTrigger(now: detectedAt)
            )
            try await self.flushGuestAIConsentBeforeUpgrade(guest: guestSession)
            try Task.checkCancellation()
            let preparation = try await self.dependencies.guestCloudAuthService.prepareGuestUpgrade(
                apiBaseUrl: verifiedContext.apiBaseUrl,
                bearerToken: verifiedContext.credentials.idToken,
                guestToken: guestSession.guestToken
            )
            try self.unblockGuestUpgradeLocalOutboxMutationsIfPossible()
            if requiresExplicitSelection {
                guard preparation.mode == .mergeRequired else {
                    throw LocalStoreError.validation("Rejected demo-only upgrade requires an existing-account transfer choice")
                }
                return CloudGuestUpgradePreparation(mode: .mergeRequired, demoOnlyDestinationWorkspaceId: nil)
            }
            return preparation
        } catch {
            try self.unblockGuestUpgradeLocalOutboxMutationsIfPossible()
            throw error
        }
    }

    func blockPendingGuestUpgradeRecoveryIfMissingGuestSession(
        apiBaseUrl: String,
        detectedAt: Date
    ) throws {
        guard self.cloudCredentialRecoveryState != nil else {
            return
        }
        try self.throwIfCredentialRecoveryBlocksPendingGuestUpgrade()
        guard try self.matchingInFlightPendingGuestUpgradeState(apiBaseUrl: apiBaseUrl) != nil else {
            return
        }
        guard try self.loadUsableGuestSessionForCurrentConfiguration() == nil else {
            return
        }

        try self.markPendingGuestUpgradeGuestSessionMissing(detectedAt: detectedAt)
        try self.throwIfCloudCredentialRecoveryRequired()
    }

    func pendingGuestUpgradePostAuthRecoveryRoute(
        apiBaseUrl: String,
        detectedAt: Date
    ) throws -> CloudPostAuthRecoveryRoute? {
        if try self.hasCompletedPendingGuestUpgradeRecoveryCheckpoint(apiBaseUrl: apiBaseUrl) {
            return .pendingGuestUpgradeRecovery
        }
        guard self.cloudCredentialRecoveryState != nil else {
            return nil
        }
        guard try self.matchingInFlightPendingGuestUpgradeState(apiBaseUrl: apiBaseUrl) != nil else {
            return nil
        }
        try self.throwIfCredentialRecoveryBlocksPendingGuestUpgrade()
        guard try self.loadUsableGuestSessionForCurrentConfiguration() != nil else {
            try self.markPendingGuestUpgradeGuestSessionMissing(detectedAt: detectedAt)
            return .pendingGuestUpgradeMissingGuestSessionRecovery
        }

        return .pendingGuestUpgradeRecovery
    }

    func validateNoPendingGuestUpgradeStateForGuestLocalRecovery(apiBaseUrl: String) throws {
        guard let pendingGuestUpgradeState = try self.loadPendingGuestUpgradeState() else {
            return
        }

        let configuration = try self.currentCloudServiceConfiguration()
        guard pendingGuestUpgradeState.common.apiBaseUrl == apiBaseUrl
            && pendingGuestUpgradeState.common.configurationMode == configuration.mode else {
            return
        }

        self.blockCloudSyncForCredentialRecoveryIfNeeded()
        throw LocalStoreError.validation(
            localizedCloudCredentialRecoveryBlockedMessage(reason: .guestSessionMissing)
        )
    }

    func shouldPrepareGuestUpgradeModeForCloudLink(apiBaseUrl: String) throws -> Bool {
        guard self.cloudSettings?.cloudState == .guest else {
            return false
        }
        guard self.cloudCredentialRecoveryState != nil else {
            return true
        }

        return try self.matchingInFlightPendingGuestUpgradeState(apiBaseUrl: apiBaseUrl) != nil
    }

    private func bindCompletedGuestUpgradeDraftForSignIn(
        _ state: PendingGuestUpgradeCompletedState
    ) throws -> PendingGuestUpgradeCompletedState {
        guard self.cloudSettings?.cloudState == .guest, let chat = self.cachedAIChatStore,
              chat.quotaSignIn?.draftId != nil else { return state }
        var updated = state
        updated.common.chatDraft = try chat.quotaDraftForGuestUpgrade(
            guestUserId: state.guestUserId,
            guestWorkspaceId: state.common.chatDraft?.guestWorkspaceId ?? self.workspace?.workspaceId,
            apiBaseUrl: state.common.apiBaseUrl, configurationMode: state.common.configurationMode
        )
        try self.savePendingGuestUpgradeState(state: .completed(updated))
        return updated
    }

    /// Call it only from a workspace completion body that reaches it with nothing suspended since
    /// the task head. The credential write below has no cancellation read of its own and relies on
    /// the head check in `CloudSessionRuntime.runWorkspaceCompletion`; a caller that arrives here
    /// through an await would restore the abandoned account's credentials after an erase cleared
    /// them, and has to read the cancel itself first.
    func finalizeCompletedPendingGuestUpgradeForRecoveredLinkIfNeeded(
        linkContext: CloudWorkspaceLinkContext,
        trigger: CloudSyncTrigger
    ) async throws -> CloudWorkspaceSummary? {
        guard let completedState = try self.completedPendingGuestUpgradeStateForRecoveredLink(
            linkContext: linkContext
        ) else {
            return nil
        }

        let updated = try self.bindCompletedGuestUpgradeDraftForSignIn(completedState)
        try self.saveSignInCredentials(credentials: linkContext.credentials)
        try await self.finalizePendingGuestUpgradeCompletion(
            state: updated,
            trigger: trigger
        )
        return completedState.workspace
    }

    func completedPendingGuestUpgradeWorkspaceForRecoveredLink(
        linkContext: CloudWorkspaceLinkContext
    ) throws -> CloudWorkspaceSummary? {
        try self.completedPendingGuestUpgradeStateForRecoveredLink(linkContext: linkContext)?.workspace
    }

    func shouldFinalizeCompletedPendingGuestUpgradeForRecoveredLink(
        linkContext: CloudWorkspaceLinkContext
    ) throws -> Bool {
        try self.completedPendingGuestUpgradeStateForRecoveredLink(linkContext: linkContext) != nil
    }

    func completedPendingGuestUpgradeRecoveryUserId(apiBaseUrl: String) throws -> String? {
        try self.completedPendingGuestUpgradeRecoveryCheckpoint(apiBaseUrl: apiBaseUrl)?.common.userId
    }

    func inFlightPendingGuestUpgradeRecoveryUserId(apiBaseUrl: String) throws -> String? {
        guard let recoveryState = self.cloudCredentialRecoveryState else {
            return nil
        }
        guard recoveryState.reason == .linkedCredentialsMissing,
            recoveryState.previousCloudState == .guest,
            recoveryState.apiBaseUrl == apiBaseUrl else {
            return nil
        }
        guard let pendingState = try self.matchingInFlightPendingGuestUpgradeState(apiBaseUrl: apiBaseUrl),
            recoveryState.configurationMode == pendingState.common.configurationMode else {
            return nil
        }

        return pendingState.common.userId
    }

    func validateCompletedPendingGuestUpgradeRecoverySelection(
        selection: CloudWorkspaceLinkSelection,
        workspace: CloudWorkspaceSummary
    ) throws {
        guard case .existing(let selectedWorkspaceId) = selection, selectedWorkspaceId == workspace.workspaceId else {
            throw LocalStoreError.validation(
                localizedCloudCredentialRecoveryUpgradeWorkspaceMessage(workspaceName: workspace.name)
            )
        }
    }

    func shouldValidatePendingGuestUpgradeAccountBeforePrepare(apiBaseUrl: String) throws -> Bool {
        guard let state = try self.loadPendingGuestUpgradeState() else {
            return false
        }
        let configuration = try self.currentCloudServiceConfiguration()
        guard state.common.apiBaseUrl == apiBaseUrl,
              state.common.configurationMode == configuration.mode else {
            return false
        }
        return try self.loadUsableGuestSessionForCurrentConfiguration() != nil
    }

    private func matchingInFlightPendingGuestUpgradeState(
        apiBaseUrl: String
    ) throws -> PendingGuestUpgradeInFlightState? {
        guard let pendingGuestUpgradeState = try self.loadPendingGuestUpgradeState(),
            case .inFlight(let pendingState) = pendingGuestUpgradeState else {
            return nil
        }

        let configuration = try self.currentCloudServiceConfiguration()
        guard pendingState.common.apiBaseUrl == apiBaseUrl
            && pendingState.common.configurationMode == configuration.mode else {
            return nil
        }

        return pendingState
    }

    func validatePendingGuestUpgradeAccountIfNeeded(
        userId: String,
        apiBaseUrl: String
    ) throws {
        guard let pendingState = try self.loadPendingGuestUpgradeState() else {
            return
        }

        let configuration = try self.currentCloudServiceConfiguration()
        guard pendingState.common.apiBaseUrl == apiBaseUrl
            && pendingState.common.configurationMode == configuration.mode else {
            return
        }
        guard pendingState.common.userId == userId else {
            throw LocalStoreError.validation(
                localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage()
            )
        }
    }

    func hasCompletedPendingGuestUpgradeRecoveryCheckpoint(apiBaseUrl: String) throws -> Bool {
        try self.completedPendingGuestUpgradeRecoveryCheckpoint(apiBaseUrl: apiBaseUrl) != nil
    }

    private func completedPendingGuestUpgradeStateForRecoveredLink(
        linkContext: CloudWorkspaceLinkContext
    ) throws -> PendingGuestUpgradeCompletedState? {
        guard let completedState = try self.completedPendingGuestUpgradeRecoveryCheckpoint(
            apiBaseUrl: linkContext.apiBaseUrl
        ) else {
            return nil
        }
        let configuration = try self.currentCloudServiceConfiguration()
        guard completedState.common.userId == linkContext.userId
            && completedState.common.apiBaseUrl == linkContext.apiBaseUrl
            && completedState.common.configurationMode == configuration.mode else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
        }

        return completedState
    }

    private func completedPendingGuestUpgradeRecoveryCheckpoint(
        apiBaseUrl: String
    ) throws -> PendingGuestUpgradeCompletedState? {
        let configuration = try self.currentCloudServiceConfiguration()
        guard configuration.apiBaseUrl == apiBaseUrl else {
            return nil
        }
        guard let pendingState = try self.loadPendingGuestUpgradeState() else {
            return nil
        }
        guard case .completed(let completedState) = pendingState else {
            return nil
        }
        guard completedState.common.apiBaseUrl == apiBaseUrl
            && completedState.common.configurationMode == configuration.mode else {
            return nil
        }

        return completedState
    }

    private func performPendingGuestUpgradeResume(trigger: CloudSyncTrigger) async throws -> CloudWorkspaceSummary {
        guard let pendingState = try self.loadPendingGuestUpgradeState() else {
            throw LocalStoreError.uninitialized("Pending guest upgrade state is unavailable")
        }

        let completionState = try await self.completePendingGuestUpgradeIfNeeded(
            state: pendingState,
            detectedAt: trigger.now
        )
        do {
            defer {
                self.applyCloudAccountPreferences(
                    preferences: completionState.common.preferences,
                    userId: completionState.common.userId,
                    configurationMode: completionState.common.configurationMode,
                    apiBaseUrl: completionState.common.apiBaseUrl
                )
            }

            try await self.finalizePendingGuestUpgradeCompletion(state: completionState, trigger: trigger)
        }
        return completionState.workspace
    }

    private func drainGuestWorkspaceBeforeUpgrade(
        guestSession: StoredGuestCloudSession,
        configuration: CloudServiceConfiguration,
        trigger: CloudSyncTrigger
    ) async throws {
        let context = try requireLocalMutationContext(database: self.database, workspace: self.workspace)
        guard context.workspaceId == guestSession.workspaceId else {
            throw CloudGuestUpgradeDrainError.workspaceMismatch(
                localWorkspaceId: context.workspaceId,
                guestWorkspaceId: guestSession.workspaceId
            )
        }

        let linkedSession = CloudLinkedSession(
            userId: guestSession.userId,
            workspaceId: guestSession.workspaceId,
            email: nil,
            configurationMode: configuration.mode,
            apiBaseUrl: configuration.apiBaseUrl,
            authorization: .guest(guestSession.guestToken)
        )

        self.cloudRuntime.setActiveCloudSession(linkedSession: linkedSession)
        self.syncStatus = .syncing
        do {
            let syncResult = try await self.runFreshLinkedSyncAfterActiveSyncSettles(
                linkedSession: linkedSession
            )
            try await self.applySyncResultWithoutBlockingReset(
                syncResult: syncResult,
                now: Date(),
                trigger: trigger
            )
            let database = try requireLocalDatabase(database: self.database)
            if let error = syncResult.guestFirstCardAdditionAdoptionFailure {
                throw error
            }
            let remainingOutboxEntries = try database.loadOutboxEntries(
                workspaceId: guestSession.workspaceId,
                limit: 1
            )
            if remainingOutboxEntries.isEmpty == false {
                throw CloudGuestUpgradeDrainError.pendingGuestOutboxEntries(
                    workspaceId: guestSession.workspaceId
                )
            }
        } catch {
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error, trigger: trigger)
            if trigger.surfacesGlobalErrorMessage {
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
            throw error
        }
    }

    private func finalizePendingGuestUpgradeCompletion(
        state: PendingGuestUpgradeCompletedState,
        trigger: CloudSyncTrigger
    ) async throws {
        // Reached from three completion bodies, each through an await, and the credential load below
        // both marks recovery state and refreshes credentials for this identity, so one check here
        // covers all three callers. Throwing from inside two of those callers' `do` still runs their
        // `applyCloudAccountPreferences` defer, which is safe on its own terms: it is keyed on the
        // current account identity and returns early once the reset has changed that key.
        try Task.checkCancellation()
        let credentials = try await self.loadPendingGuestUpgradeCredentials(
            commonState: state.common,
            detectedAt: trigger.now
        )
        let linkedSession = cloudLinkedSession(state: state, credentials: credentials)

        // The credential load suspends too, so re-read the cancel before the link is finished.
        try Task.checkCancellation()
        try await self.finishCompletedGuestCloudLink(
            linkedSession: linkedSession,
            state: state,
            trigger: trigger
        )
        try Task.checkCancellation()

        // Unconditional, unlike the sign-in site in `completeCloudLink`, which keeps an
        // analytics-only credential for its background claim. Safe only because this route is reached
        // from `guest` alone, where `loadOrCreateGuestCloudSession`'s fatal clear has already removed
        // the marker, so no credential here can be analytics-only. Re-check this site, and the same
        // call in `completeGuestLocalRecoveryCloudLink`, if that clear point ever moves.
        try self.clearGuestSessionIfNeeded()
        let deferred = self.isCloudCredentialRecoveryRequired ? self.deferredGuestUpgradeChatRequests : []
        self.clearPendingGuestUpgradeStateAndUnblockMutations()
        self.clearCloudCredentialRecoveryState()
        if state.common.chatDraft != nil || !deferred.isEmpty,
           let activeSession = self.cloudRuntime.activeCloudSession(),
           cloudLinkedSessionsMatchStableContext(activeSession, linkedSession) {
            self.cachedAIChatStore?.refreshChatAfterGuestUpgrade(state, deferred: deferred)
        }
        self.globalErrorMessage = ""
        self.retryAIConsentSync()
        self.triggerFirstReviewOnboardingPush()
        self.refreshFirstCardAdditionOnboardingAfterCloudWrite(session: linkedSession)
    }

    private func blockGuestUpgradeLocalOutboxMutationsBeforeDrain() async {
        self.isGuestUpgradeLocalOutboxMutationBlocked = true
        await self.reviewSubmissionOutboxMutationGate.blockNewReviewSubmissionsAndWaitForActiveSubmissions()
        if let activeSpreadsheetImportTask = self.activeSpreadsheetImportTask {
            _ = await activeSpreadsheetImportTask.result
        }
    }

    private func unblockGuestUpgradeLocalOutboxMutationsIfPossible() throws {
        self.isGuestUpgradeLocalOutboxMutationBlocked = false
        if try self.loadPendingGuestUpgradeState()?.requiresCompletion != true {
            self.reviewSubmissionOutboxMutationGate.unblockReviewSubmissions()
        }
    }

    private func drainGuestChatAttachments() async throws {
        while let transfer = self.cachedAIChatStore?.activeAttachmentTransfers.values.first {
            try Task.checkCancellation()
            await transfer.value
        }
        try Task.checkCancellation()
    }

    private func completePendingGuestUpgradeIfNeeded(
        state: PendingGuestUpgradeState,
        detectedAt: Date
    ) async throws -> PendingGuestUpgradeCompletedState {
        switch state {
        case .selectionRequired:
            throw LocalStoreError.validation("Guest content changed. Prepare the account upgrade again and choose where to transfer it.")
        case .completed(let completedState):
            return completedState
        case .inFlight(let inFlightState):
            let guestSession = try self.loadPendingGuestUpgradeGuestSession(
                state: inFlightState,
                detectedAt: detectedAt
            )
            let credentials = try await self.loadPendingGuestUpgradeCredentials(
                commonState: inFlightState.common,
                detectedAt: detectedAt
            )
            try Task.checkCancellation()
            let completion: GuestUpgradeCompleteEnvelope
            do {
                completion = try await self.dependencies.guestCloudAuthService.completeGuestUpgrade(
                    apiBaseUrl: inFlightState.common.apiBaseUrl,
                    bearerToken: credentials.idToken,
                    guestToken: guestSession.guestToken,
                    selection: cloudGuestUpgradeSelection(selection: inFlightState.selection),
                    supportsDroppedEntities: inFlightState.supportsDroppedEntities,
                    guestWorkspaceSyncedAndOutboxDrained: true
                )
            } catch {
                if case .discardDemoOnly = inFlightState.selection,
                   isDemoOnlyGuestUpgradeEligibilityRefusal(error: error) {
                    try Task.checkCancellation()
                    guard try self.loadPendingGuestUpgradeState() == .inFlight(inFlightState) else {
                        throw error
                    }
                    self.cloudRuntime.setActiveCloudSession(linkedSession: CloudLinkedSession(
                        userId: guestSession.userId,
                        workspaceId: guestSession.workspaceId,
                        email: nil,
                        configurationMode: guestSession.configurationMode,
                        apiBaseUrl: guestSession.apiBaseUrl,
                        authorization: .guest(guestSession.guestToken)
                    ))
                    try self.savePendingGuestUpgradeState(state: .selectionRequired(inFlightState))
                    if let recovery = self.cloudCredentialRecoveryState,
                       recovery.reason == .linkedCredentialsMissing,
                       recovery.previousCloudState == .guest,
                       recovery.apiBaseUrl == inFlightState.common.apiBaseUrl,
                       recovery.configurationMode == inFlightState.common.configurationMode {
                        self.clearCloudCredentialRecoveryState()
                    }
                    try self.unblockGuestUpgradeLocalOutboxMutationsIfPossible()
                }
                throw error
            }
            let workspace = completion.workspace
            if case .discardDemoOnly(let destination) = inFlightState.selection {
                guard destination == workspace.workspaceId, destination != inFlightState.guestIdentity.workspaceId else {
                    throw LocalStoreError.validation("Guest demo discard returned an unexpected destination workspace")
                }
            }
            let completionState = pendingGuestUpgradeCompletedState(
                state: inFlightState,
                workspace: workspace
            )
            // The backend completion above suspends. Persisting the checkpoint after an erase would
            // leave a pending-upgrade record naming the abandoned account behind a reset that has
            // already cleared it, so the write re-reads cancellation rather than trusting the await.
            try Task.checkCancellation()
            self.isDrainingGuestChatAttachments = true
            defer { self.isDrainingGuestChatAttachments = false }
            try await self.drainGuestChatAttachments()
            guard try self.loadPendingGuestUpgradeState() == state else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
            try self.aiConsent.transferAcknowledgedGuest(
                guest: AIConsentActor(session: CloudLinkedSession(
                    userId: guestSession.userId, workspaceId: guestSession.workspaceId, email: nil,
                    configurationMode: guestSession.configurationMode, apiBaseUrl: guestSession.apiBaseUrl,
                    authorization: .guest(guestSession.guestToken)
                )),
                account: AIConsentActor(session: CloudLinkedSession(
                    userId: inFlightState.common.userId, workspaceId: workspace.workspaceId, email: inFlightState.common.email,
                    configurationMode: inFlightState.common.configurationMode, apiBaseUrl: inFlightState.common.apiBaseUrl,
                    authorization: .bearer(credentials.idToken)
                ))
            )
            let database = try requireLocalDatabase(database: self.database)
            // The same destination can replay an ordinary merge. Only the receipt proves a drop.
            if case .discardDemoOnly = inFlightState.selection, let dropped = completion.droppedEntities {
                try database.recordDiscardedGuestDemo(guest: inFlightState.guestIdentity, droppedCardIds: dropped.cardIds)
            }
            try database.bindRejectedGuestPracticeAnswers(
                guest: inFlightState.guestIdentity, linkedUserId: completionState.common.userId
            )
            try self.savePendingGuestUpgradeState(state: .completed(completionState))
            return completionState
        }
    }

    private func loadPendingGuestUpgradeCredentials(
        commonState: PendingGuestUpgradeCommonState,
        detectedAt: Date
    ) async throws -> StoredCloudCredentials {
        let configuration = try self.currentCloudServiceConfiguration()
        guard configuration.apiBaseUrl == commonState.apiBaseUrl && configuration.mode == commonState.configurationMode else {
            throw LocalStoreError.database(
                "Pending guest upgrade cloud configuration mismatch: pendingApiBaseUrl=\(commonState.apiBaseUrl) currentApiBaseUrl=\(configuration.apiBaseUrl) pendingMode=\(commonState.configurationMode.rawValue) currentMode=\(configuration.mode.rawValue)"
            )
        }
        if let cloudSettings = self.cloudSettings,
            try await self.markLinkedCredentialRecoveryForMissingCredentialsIfNeeded(
                cloudSettings: cloudSettings,
                detectedAt: detectedAt
            ) {
            try self.throwIfCloudCredentialRecoveryRequired()
        }
        try await self.enforceCloudCredentialRecoveryGateOutsideIdentityResolution(detectedAt: detectedAt)

        return try await self.refreshCloudCredentials(forceRefresh: false)
    }

    private func loadPendingGuestUpgradeGuestSession(
        state: PendingGuestUpgradeInFlightState,
        detectedAt: Date
    ) throws -> StoredGuestCloudSession {
        // Only in-flight replay needs the guest token. Completed checkpoints
        // already have the linked workspace and must not require guest storage.
        let guestSession: StoredGuestCloudSession
        if let storedGuestSession = try self.dependencies.guestCredentialStore.loadGuestSession() {
            guestSession = storedGuestSession
        } else if let activeGuestSession = self.activePendingGuestUpgradeGuestSession(state: state) {
            try self.dependencies.guestCredentialStore.saveGuestSession(session: activeGuestSession)
            guestSession = activeGuestSession
        } else {
            try self.markPendingGuestUpgradeGuestSessionMissing(detectedAt: detectedAt)
            try self.throwIfCloudCredentialRecoveryRequired()
            throw LocalStoreError.database(
                "In-flight pending guest upgrade cannot replay backend completion because the guest credential is missing from secure storage."
            )
        }
        guard guestSession.apiBaseUrl == state.common.apiBaseUrl
            && guestSession.configurationMode == state.common.configurationMode else {
            throw LocalStoreError.database(
                "In-flight pending guest upgrade credential mismatch: pendingApiBaseUrl=\(state.common.apiBaseUrl) credentialApiBaseUrl=\(guestSession.apiBaseUrl) pendingMode=\(state.common.configurationMode.rawValue) credentialMode=\(guestSession.configurationMode.rawValue)"
            )
        }
        guard guestSession.userId == state.guestIdentity.userId,
              guestSession.workspaceId == state.guestIdentity.workspaceId,
              state.common.chatDraft == nil || state.common.chatDraft?.guestWorkspaceId == guestSession.workspaceId else {
            throw LocalStoreError.database(
                "In-flight pending guest upgrade guest identity mismatch: pendingGuestUserId=\(state.guestIdentity.userId) credentialGuestUserId=\(guestSession.userId) pendingGuestWorkspaceId=\(state.guestIdentity.workspaceId) credentialGuestWorkspaceId=\(guestSession.workspaceId). Restore the original guest session for this pending upgrade before retrying recovery."
            )
        }

        return guestSession
    }

    private func activePendingGuestUpgradeGuestSession(
        state: PendingGuestUpgradeInFlightState
    ) -> StoredGuestCloudSession? {
        guard let activeSession = self.cloudRuntime.activeCloudSession() else {
            return nil
        }
        guard activeSession.userId == state.guestIdentity.userId
            && activeSession.workspaceId == state.guestIdentity.workspaceId
            && activeSession.apiBaseUrl == state.common.apiBaseUrl
            && activeSession.configurationMode == state.common.configurationMode else {
            return nil
        }
        guard case .guest(let guestToken) = activeSession.authorization else {
            return nil
        }

        return StoredGuestCloudSession(
            guestToken: guestToken,
            userId: activeSession.userId,
            workspaceId: activeSession.workspaceId,
            configurationMode: activeSession.configurationMode,
            apiBaseUrl: activeSession.apiBaseUrl
        )
    }

    private func markPendingGuestUpgradeGuestSessionMissing(
        detectedAt: Date
    ) throws {
        guard let cloudSettings = self.cloudSettings, cloudSettings.cloudState == .guest else {
            return
        }

        let configuration = try self.currentCloudServiceConfiguration()
        try self.markCloudCredentialRecoveryRequired(
            reason: .guestSessionMissing,
            cloudSettings: cloudSettings,
            configuration: configuration,
            detectedAt: detectedAt
        )
    }

    private func savePendingGuestUpgradeState(state: PendingGuestUpgradeState) throws {
        let data = try self.encoder.encode(state)
        self.withMutation(keyPath: \.isGuestUpgradeBlockingLocalOutboxMutations) {
            self.userDefaults.set(data, forKey: pendingGuestUpgradeUserDefaultsKey)
        }
    }

    func loadPendingGuestUpgradeState() throws -> PendingGuestUpgradeState? {
        guard let data = self.userDefaults.data(forKey: pendingGuestUpgradeUserDefaultsKey) else {
            return nil
        }

        let state = try self.decoder.decode(PendingGuestUpgradeState.self, from: data)
        return canonicalizedPendingGuestUpgradeState(
            state: state,
            configuration: try self.currentCloudServiceConfiguration()
        )
    }

    private func finishCompletedGuestCloudLink(
        linkedSession: CloudLinkedSession,
        state: PendingGuestUpgradeCompletedState,
        trigger: CloudSyncTrigger
    ) async throws {
        try await self.cloudRuntime.runCloudLinkTransition { [weak self] in
            guard let self else {
                throw LocalStoreError.uninitialized("Flashcards store is unavailable")
            }

            try await self.performCompletedGuestCloudLink(
                linkedSession: linkedSession,
                state: state,
                trigger: trigger
            )
        }
        self.triggerAppLanguageSaveIfNeeded()
    }

    private func performCompletedGuestCloudLink(
        linkedSession: CloudLinkedSession,
        state: PendingGuestUpgradeCompletedState,
        trigger: CloudSyncTrigger
    ) async throws {
        let workspace = state.workspace
        if let reference = state.common.chatDraft {
            self.isDrainingGuestChatAttachments = true
            defer { self.isDrainingGuestChatAttachments = false }
            try await self.drainGuestChatAttachments()
            let isSource = self.cloudSettings?.cloudState == .guest
                && self.cloudSettings?.linkedUserId == state.guestUserId && self.workspace?.workspaceId == reference.guestWorkspaceId
            let isLinkedOwner = self.cloudSettings?.cloudState == .linked
                && self.cloudSettings?.linkedUserId == linkedSession.userId
            guard isSource || isLinkedOwner, try self.loadPendingGuestUpgradeState() == .completed(state) else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
        }
        // Only the verified sign-in can change the binding. The completed checkpoint survives this handoff.
        if self.requiresGuestUpgradeDraftBinding(state.common.chatDraft) {
            throw GuestUpgradeDraftBindingRequired()
        }
        let context = try requireLocalMutationContext(database: self.database, workspace: self.workspace)

        self.cloudRuntime.cancelForWorkspaceSwitch()
        self.syncStatus = .syncing
        var didCompleteLocalLink = false
        let migrationKind = "guest_upgrade_hydrate_remote"
        do {
            logCloudFlowPhase(
                phase: .linkLocalWorkspace,
                outcome: "start",
                workspaceId: linkedSession.workspaceId,
                installationId: self.cloudSettings?.installationId,
                sourceWorkspaceId: context.workspaceId,
                targetWorkspaceId: linkedSession.workspaceId,
                migrationKind: migrationKind,
                remoteWorkspaceIsEmpty: nil
            )
            try Task.checkCancellation()
            try context.database.switchGuestUpgradeToLinkedWorkspaceFromRemote(
                localWorkspaceId: context.workspaceId,
                linkedSession: linkedSession,
                workspace: workspace
            )

            self.transferGuestPaywallState(to: linkedSession)
            self.cloudRuntime.setActiveCloudSession(linkedSession: linkedSession)
            try self.reload()
            didCompleteLocalLink = true
            if state.common.chatDraft != nil {
                try self.aiChatStore.restoreQuotaDraftAfterGuestUpgrade(state)
            }
            logCloudFlowPhase(
                phase: .linkLocalWorkspace,
                outcome: "success",
                workspaceId: linkedSession.workspaceId,
                installationId: self.cloudSettings?.installationId,
                sourceWorkspaceId: context.workspaceId,
                targetWorkspaceId: linkedSession.workspaceId,
                migrationKind: migrationKind,
                remoteWorkspaceIsEmpty: nil
            )
            let syncResult = try await self.runLinkedSync(linkedSession: linkedSession)
            try await self.applySyncResultWithoutBlockingReset(
                syncResult: syncResult,
                now: Date(),
                trigger: trigger
            )
            self.userDefaults.removeObject(forKey: pendingCloudServerBootstrapUserDefaultsKey)
            guard syncResult.deferredGuestContentFailure == nil else { return }
            logCloudFlowPhase(
                phase: .linkedSync,
                outcome: "success",
                workspaceId: linkedSession.workspaceId,
                installationId: self.cloudSettings?.installationId
            )
        } catch {
            if isRequestCancellationError(error: error) {
                self.syncStatus = .idle
                throw error
            }
            if didCompleteLocalLink == false {
                logCloudFlowPhase(
                    phase: .linkLocalWorkspace,
                    outcome: "failure",
                    workspaceId: linkedSession.workspaceId,
                    installationId: self.cloudSettings?.installationId,
                    sourceWorkspaceId: context.workspaceId,
                    targetWorkspaceId: linkedSession.workspaceId,
                    errorMessage: Flashcards.errorMessage(error: error)
                )
            }
            logCloudFlowPhase(
                phase: .linkedSync,
                outcome: "failure",
                workspaceId: linkedSession.workspaceId,
                installationId: self.cloudSettings?.installationId,
                errorMessage: Flashcards.errorMessage(error: error)
            )
            if isRetryableNetworkTransportFailure(error: error) == false {
                self.captureCloudSyncFailure(
                    error: error,
                    linkedSession: linkedSession,
                    fallbackCloudState: self.cloudSettings?.cloudState,
                    action: "guest_cloud_link_sync",
                    captureContext: trigger.technicalErrorCaptureContext
                )
            }
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error, trigger: trigger)
            if trigger.surfacesGlobalErrorMessage {
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
            throw error
        }
    }
}
