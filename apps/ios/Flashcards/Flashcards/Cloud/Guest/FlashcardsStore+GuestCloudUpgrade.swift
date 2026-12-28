import Foundation

struct GuestUpgradeDraftBindingRequired: Error {}

enum GuestUpgradeChatRequest: Hashable {
    case bootstrap
    case usage
}

private extension PendingGuestUpgradeInFlightState {
    var preparation: CloudGuestUpgradePreparation {
        let destinationWorkspaceId: String?
        if case .discardDemoOnly(let workspaceId) = self.selection {
            destinationWorkspaceId = workspaceId
        } else {
            destinationWorkspaceId = nil
        }
        return CloudGuestUpgradePreparation(
            mode: self.supportsDroppedEntities ? .mergeRequired : .bound,
            demoOnlyDestinationWorkspaceId: destinationWorkspaceId
        )
    }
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
            if var pendingState {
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
                        pendingState = .inFlight(state)
                        try self.savePendingGuestUpgradeState(state: pendingState)
                    }
                case .completed(let state):
                    pendingState = .completed(try self.bindCompletedGuestUpgradeDraftForSignIn(state))
                case .selectionRequired(let rejectedState):
                    guard linkContext.demoOnlyDestinationWorkspaceId == nil,
                          guestUpgradeMode == .mergeRequired else {
                        throw LocalStoreError.validation("Guest content changed. Prepare the account upgrade again and choose where to transfer it.")
                    }
                    _ = try self.loadPendingGuestUpgradeGuestSession(state: rejectedState, detectedAt: trigger.now)
                }
                if pendingState.requiresCompletion {
                    try self.acceptGuestUpgradeSignIn(
                        linkContext: linkContext, selection: selection, checkpoint: pendingState
                    )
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
            self.guestUpgradeStage = .syncingChanges
            defer { self.guestUpgradeStage = nil }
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
                let inFlightState = try pendingGuestUpgradeInFlightState(
                    linkContext: linkContext,
                    configuration: configuration,
                    guestSession: guestSession,
                    selection: selection,
                    supportsDroppedEntities: guestUpgradeMode == .mergeRequired,
                    chatDraft: chatDraft
                )
                try self.acceptGuestUpgradeSignIn(
                    linkContext: linkContext, selection: selection, checkpoint: inFlightState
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

    private func acceptGuestUpgradeSignIn(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        checkpoint: PendingGuestUpgradeState
    ) throws {
        let configuration = try self.currentCloudServiceConfiguration()
        let operation: CloudPostAuthSyncOperation = linkContext.guestUpgradeMode == nil
            ? .completeLink(linkContext: linkContext, selection: selection)
            : .completeGuestLink(linkContext: linkContext, selection: selection)
        let attempt = self.cloudSignInAttempt
        if let upgrade = attempt.guestUpgrade {
            guard upgrade.ownership == self.cloudRuntime.credentialOwnership(configuration: configuration),
                  attempt.postAuthSyncState?.operation == operation else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
            if upgrade.checkpoint.requiresCompletion {
                guard upgrade.operation == operation, upgrade.checkpoint == checkpoint else {
                    throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
                }
                return
            }
            // A new choice changes the destination, never the owner of the rotated credentials.
            guard case .selectionRequired(let rejected) = upgrade.checkpoint,
                  case .inFlight(let next) = checkpoint,
                  next.guestIdentity == rejected.guestIdentity, next.common.userId == rejected.common.userId,
                  try self.loadPendingGuestUpgradeState() == upgrade.checkpoint else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
        } else {
            try self.saveSignInCredentials(credentials: linkContext.credentials)
        }
        guard attempt.sessionConfiguration == configuration,
              attempt.postAuthSyncState?.operation == operation else { return }
        self.cloudSignInAttempt.guestUpgrade = CloudSignInGuestUpgrade(
            operation: operation,
            ownership: self.cloudRuntime.credentialOwnership(configuration: configuration),
            checkpoint: checkpoint
        )
    }

    // A recovery already running at presentation can clear its checkpoint before verification.
    func captureGuestRecoveryForSignIn() {
        guard self.cloudSignInAttempt.guestRecovery == nil else { return }
        do {
            guard let checkpoint = try self.loadPendingGuestUpgradeState(), checkpoint.requiresCompletion else { return }
            let configuration = try self.currentCloudServiceConfiguration()
            let task = self.cloudRuntime.state.activeWorkspaceCompletionTask?.task
            if task != nil, case .inFlight(let state) = checkpoint {
                guard self.cloudSettings?.cloudState == .guest,
                      self.cloudSettings?.linkedUserId == state.guestIdentity.userId,
                      self.workspace?.workspaceId == state.guestIdentity.workspaceId else {
                    throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
                }
            }
            self.cloudSignInAttempt.guestRecovery = .success(CloudSignInGuestRecovery(
                checkpoint: checkpoint, task: task,
                ownership: self.cloudRuntime.credentialOwnership(configuration: configuration)
            ))
        } catch {
            // An unreadable checkpoint or configuration, or a different guest, leaves no owner
            // to validate on Retry. Keep the reservation until a new presentation starts.
            self.cloudSignInAttempt.guestRecovery = .failure(error)
            let message: String
            if isSafeCloudPostAuthDomainFailure(error: error) {
                message = makeCloudPostAuthVisibleFailureMessage(error: error)
            } else {
                _ = self.captureTechnicalErrorActionIfNeeded(action: Flashcards.makeTechnicalErrorAction(error: error))
                message = localizedCloudCredentialRecoveryBlockedMessage(reason: .invalidStoredState)
            }
            self.cloudSignInAttempt.postAuthRecoveryNeededState = CloudPostAuthRecoveryNeededState(
                title: aiSettingsLocalized("settings.sync.recoveryGate.linkedCredentialsMissing.title", "Sign in again to reconnect"),
                message: message
            )
        }
    }

    private func prepareRecoveringGuestLink(
        verifiedContext: CloudVerifiedAuthContext, recovery: CloudSignInGuestRecovery
    ) async throws -> CloudWorkspaceLinkContext {
        guard let loadingId = self.cloudSignInAttempt.postAuthLoadingState?.id else { throw CancellationError() }
        let configuration = recovery.ownership.configuration
        let checkpoint = recovery.checkpoint
        func validateAttempt() throws {
            try self.cloudRuntime.checkCredentialOwnership(recovery.ownership)
            guard self.cloudSignInAttempt.postAuthLoadingState?.id == loadingId,
                  !self.cloudSignInAttempt.isLoggingOut,
                  self.cloudSignInAttempt.sessionConfiguration == configuration,
                  try self.currentCloudServiceConfiguration() == configuration else { throw CancellationError() }
            guard checkpoint.common.apiBaseUrl == configuration.apiBaseUrl,
                  checkpoint.common.configurationMode == configuration.mode,
                  verifiedContext.apiBaseUrl == configuration.apiBaseUrl else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
        }

        guard let task = recovery.task else {
            try validateAttempt()
            guard try self.loadPendingGuestUpgradeState() == checkpoint else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
            self.cloudSignInAttempt.guestRecovery = nil
            return try await self.prepareCloudLink(verifiedContext: verifiedContext)
        }
        let result = await task.result
        try validateAttempt()
        switch result {
        case .failure(let error):
            guard let current = try self.loadPendingGuestUpgradeState(), current.common == checkpoint.common else {
                throw error
            }
            self.cloudSignInAttempt.guestRecovery = nil
            // Only draft binding and credential recovery require the verified attempt to take over immediately.
            guard error is GuestUpgradeDraftBindingRequired || self.cloudCredentialRecoveryState != nil else {
                throw error
            }
            return try await self.prepareCloudLink(verifiedContext: verifiedContext)
        case .success(let workspace):
            let account = try await self.cloudRuntime.fetchCloudAccount(verifiedContext: verifiedContext)
            try validateAttempt()
            guard account.userId == checkpoint.common.userId else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
            guard account.workspaces.contains(where: { $0.workspaceId == workspace.workspaceId }) else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedWorkspaceUnavailable))
            }
            let preparation: CloudGuestUpgradePreparation?
            switch checkpoint {
            case .inFlight(let state):
                preparation = state.preparation
            case .completed(let state) where state.workspace.workspaceId == workspace.workspaceId:
                preparation = nil
            default:
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
            let context = CloudWorkspaceLinkContext(
                userId: account.userId, email: account.email, apiBaseUrl: verifiedContext.apiBaseUrl,
                credentials: verifiedContext.credentials, workspaces: [workspace], preferences: account.preferences,
                guestUpgradeMode: preparation?.mode, demoOnlyDestinationWorkspaceId: preparation?.demoOnlyDestinationWorkspaceId,
                postAuthRecoveryRoute: .pendingGuestUpgradeRecovery
            )
            try self.validateJoinedGuestUpgrade(context: context, workspace: workspace)
            return context
        }
    }

    func prepareSignInLink(verifiedContext: CloudVerifiedAuthContext) async throws -> CloudWorkspaceLinkContext {
        if let recovery = try self.cloudSignInAttempt.guestRecovery?.get() {
            return try await self.prepareRecoveringGuestLink(verifiedContext: verifiedContext, recovery: recovery)
        }
        guard let upgrade = self.cloudSignInAttempt.guestUpgrade,
              case .selectionRequired = upgrade.checkpoint else {
            return try await self.prepareCloudLink(verifiedContext: verifiedContext)
        }

        func validateSelection() throws {
            try Task.checkCancellation()
            let configuration = try self.currentCloudServiceConfiguration()
            guard self.cloudSignInAttempt.guestUpgrade?.ownership == upgrade.ownership,
                  upgrade.operation.linkContext?.credentials == verifiedContext.credentials,
                  verifiedContext.apiBaseUrl == configuration.apiBaseUrl,
                  try self.loadPendingGuestUpgradeState() == upgrade.checkpoint,
                  self.cloudRuntime.credentialOwnership(configuration: configuration) == upgrade.ownership else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
        }
        try validateSelection()
        guard let credentials = try await self.cloudRuntime.refreshCloudCredentials(
            forceRefresh: false, ownership: upgrade.ownership, now: Date(), validateContext: validateSelection
        ) else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedCredentialsMissing))
        }
        let context = try await self.prepareCloudLink(verifiedContext: CloudVerifiedAuthContext(
            apiBaseUrl: verifiedContext.apiBaseUrl, credentials: credentials
        ))
        try validateSelection()
        return context
    }

    func joinGuestUpgradeForSignIn(_ sync: CloudPostAuthSyncState) async throws -> CloudWorkspaceLinkContext? {
        guard let context = sync.operation.linkContext else { return nil }
        if let recovery = sync.resumedGuestUpgrade {
            let workspace = try await recovery.task.value
            try self.cloudRuntime.checkCredentialOwnership(recovery.ownership)
            try self.validateJoinedGuestUpgrade(context: context, workspace: workspace)
            return context
        }
        guard let recovery = try self.cloudSignInAttempt.guestRecovery?.get(), let task = recovery.task else { return nil }
        let workspace = try await task.value
        try self.cloudRuntime.checkCredentialOwnership(recovery.ownership)
        // A create or redirected merge can commit to a different workspace than the saved request.
        switch (recovery.checkpoint, sync.operation) {
        case (.inFlight(let state), .completeGuestLink(_, let selection))
            where state.selection.linkSelection == selection && state.preparation.mode == context.guestUpgradeMode
                && state.preparation.demoOnlyDestinationWorkspaceId == context.demoOnlyDestinationWorkspaceId:
            break
        case (.completed(let state), .completeLink(_, let selection)):
            try self.validateCompletedPendingGuestUpgradeRecoverySelection(selection: selection, workspace: state.workspace)
        default:
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
        }
        try self.validateJoinedGuestUpgrade(context: context, workspace: workspace)
        return context
    }

    private func validateJoinedGuestUpgrade(context: CloudWorkspaceLinkContext, workspace: CloudWorkspaceSummary) throws {
        let configuration = try self.currentCloudServiceConfiguration()
        guard configuration == self.cloudSignInAttempt.sessionConfiguration,
              try self.loadPendingGuestUpgradeState() == nil,
              self.cloudSettings?.cloudState == .linked, self.cloudSettings?.linkedUserId == context.userId,
              self.workspace?.workspaceId == workspace.workspaceId,
              let session = self.cloudRuntime.activeCloudSession(), case .bearer = session.authorization,
              session.userId == context.userId, session.workspaceId == workspace.workspaceId,
              session.apiBaseUrl == context.apiBaseUrl, session.configurationMode == configuration.mode else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
        }
    }

    private func observeGuestUpgradeRecovery(checkpoint: PendingGuestUpgradeState) throws {
        guard let upgrade = self.cloudSignInAttempt.guestUpgrade,
              upgrade.checkpoint == checkpoint,
              self.cloudSignInAttempt.postAuthFailureState != nil,
              !self.cloudSignInAttempt.isLoggingOut, !self.cloudSignInAttempt.isPostAuthActionInFlight,
              let active = self.cloudRuntime.state.activeWorkspaceCompletionTask else { return }
        let configuration = try self.currentCloudServiceConfiguration()
        guard upgrade.ownership == self.cloudRuntime.credentialOwnership(configuration: configuration) else { return }
        // Keep the failure underneath so cancellation restores Retry. The sheet may rebuild after the task finishes.
        self.cloudSignInAttempt.postAuthSyncState = CloudPostAuthSyncState(
            operation: upgrade.operation, resumedGuestUpgrade: (active.task, upgrade.ownership)
        )
    }

    func resumePendingGuestUpgradeIfNeeded(trigger: CloudSyncTrigger) async throws -> Bool {
        guard let state = try self.loadPendingGuestUpgradeState(), state.requiresCompletion else {
            return false
        }

        do {
            if let active = self.cloudRuntime.state.activeWorkspaceCompletionTask {
                _ = try await active.task.value
            } else {
                // Until sign-in accepts credentials it owns preparation and retry. A later automatic retry
                // can be observed only once the attempt has a matching operation and credential owner.
                let attempt = self.cloudSignInAttempt
                guard !attempt.isLoggingOut,
                      (attempt.guestRecovery == nil && attempt.verifiedMethod == nil)
                        || (attempt.guestUpgrade != nil && !attempt.isPostAuthActionInFlight),
                      !self.requiresGuestUpgradeDraftBinding(state.common.chatDraft) else { throw CancellationError() }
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
        self.cloudSignInAttempt.guestUpgrade = nil
        self.guestUpgradeStage = nil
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
            return pendingState.preparation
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
        self.guestUpgradeStage = .syncingChanges
        defer { self.guestUpgradeStage = nil }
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
        try self.acceptGuestUpgradeSignIn(
            linkContext: linkContext, selection: .existing(workspaceId: updated.workspace.workspaceId),
            checkpoint: .completed(updated)
        )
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

        try self.observeGuestUpgradeRecovery(checkpoint: pendingState)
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
        self.guestUpgradeStage = .loadingWorkspace
        defer { self.guestUpgradeStage = nil }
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
            try Task.checkCancellation()
            let guestSession = try self.loadPendingGuestUpgradeGuestSession(
                state: inFlightState,
                detectedAt: detectedAt
            )
            let ownership = self.cloudRuntime.credentialOwnership(configuration: try self.currentCloudServiceConfiguration())
            let credentials = try await self.loadPendingGuestUpgradeCredentials(
                commonState: inFlightState.common,
                detectedAt: detectedAt
            )
            func validateTransferContext() throws {
                try self.cloudRuntime.checkCredentialOwnership(ownership)
                guard try self.currentCloudServiceConfiguration() == ownership.configuration,
                      try self.loadPendingGuestUpgradeState() == state,
                      self.cloudSettings?.cloudState == .guest,
                      self.cloudSettings?.linkedUserId == guestSession.userId,
                      self.workspace?.workspaceId == guestSession.workspaceId else {
                    throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
                }
            }
            try validateTransferContext()
            self.guestUpgradeStage = .transferring
            defer { self.guestUpgradeStage = nil }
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
                    try validateTransferContext()
                    self.cloudRuntime.setActiveCloudSession(linkedSession: CloudLinkedSession(
                        userId: guestSession.userId,
                        workspaceId: guestSession.workspaceId,
                        email: nil,
                        configurationMode: guestSession.configurationMode,
                        apiBaseUrl: guestSession.apiBaseUrl,
                        authorization: .guest(guestSession.guestToken)
                    ))
                    try self.savePendingGuestUpgradeState(state: .selectionRequired(inFlightState))
                    if self.cloudSignInAttempt.guestUpgrade?.checkpoint == state {
                        self.cloudSignInAttempt.guestUpgrade?.checkpoint = .selectionRequired(inFlightState)
                    }
                    if let recovery = self.cloudCredentialRecoveryState,
                       recovery.reason == .linkedCredentialsMissing,
                       recovery.previousCloudState == .guest,
                       recovery.apiBaseUrl == inFlightState.common.apiBaseUrl,
                       recovery.configurationMode == inFlightState.common.configurationMode,
                       recovery.installationId == self.cloudSettings?.installationId,
                       recovery.linkedUserId == guestSession.userId {
                        if self.syncStatus == .blocked(message: localizedCloudCredentialRecoveryBlockedMessage(reason: recovery.reason)) {
                            self.syncStatus = .idle
                        }
                        self.clearCloudCredentialRecoveryState()
                    }
                    try self.unblockGuestUpgradeLocalOutboxMutationsIfPossible()
                }
                throw error
            }
            try validateTransferContext()
            let workspace = completion.workspace
            // An ordinary merge may redirect to a new workspace to preserve chat instructions.
            guard !workspace.workspaceId.isEmpty,
                  inFlightState.common.userId == guestSession.userId || workspace.workspaceId != guestSession.workspaceId else {
                throw LocalStoreError.validation(localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage())
            }
            if case .discardDemoOnly(let destination) = inFlightState.selection {
                guard destination == workspace.workspaceId, destination != inFlightState.guestIdentity.workspaceId else {
                    throw LocalStoreError.validation("Guest demo discard returned an unexpected destination workspace")
                }
            }
            let completionState = pendingGuestUpgradeCompletedState(
                state: inFlightState,
                workspace: workspace
            )
            self.isDrainingGuestChatAttachments = true
            defer { self.isDrainingGuestChatAttachments = false }
            try await self.drainGuestChatAttachments()
            try validateTransferContext()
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
            if self.cloudSignInAttempt.guestUpgrade?.checkpoint == state {
                self.cloudSignInAttempt.guestUpgrade?.checkpoint = .completed(completionState)
            }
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
