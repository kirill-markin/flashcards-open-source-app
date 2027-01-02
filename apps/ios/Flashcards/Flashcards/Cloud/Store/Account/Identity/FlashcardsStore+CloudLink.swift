import Foundation

struct CloudLinkCreation {
    let userId: String
    let apiBaseUrl: String
    let serverRevision: UUID
    let installationId: String
    let selection: CloudWorkspaceLinkSelection
    let workspace: CloudWorkspaceSummary
}

struct PreservedGuestWorkspaceLink: Equatable {
    let sourceWorkspaceId: String
    let targetWorkspaceId: String
    let userId: String
}

enum CloudBootstrapEligibilityError: LocalizedError {
    case remoteWorkspaceIsNotEmpty

    var errorDescription: String? {
        self.visiblePostAuthMessage
    }

    var visiblePostAuthMessage: String {
        switch self {
        case .remoteWorkspaceIsNotEmpty:
            return "Choose a new or empty workspace on this server before uploading the current local data."
        }
    }
}

@MainActor
extension FlashcardsStore {
    func sendCloudSignInCode(email: String) async throws -> CloudSendCodeResult {
        try await self.sendCloudSignInCode(email: email, captureContext: nil)
    }

    func sendCloudSignInCode(
        email: String,
        captureContext: TechnicalErrorCaptureContext?
    ) async throws -> CloudSendCodeResult {
        let configuration = try self.currentCloudServiceConfiguration()
        do {
            let result = try await self.cloudRuntime.sendCode(email: email, configuration: configuration)
            self.globalErrorMessage = ""
            return result
        } catch {
            if isRequestCancellationError(error: error) {
                throw error
            }
            if isSilentlyIgnorableNetworkTransportFailure(error: error) == false {
                self.captureCloudAuthFailure(
                    error: error,
                    configuration: configuration,
                    action: .sendCode,
                    captureContext: captureContext
                )
            }
            throw error
        }
    }

    func verifyCloudOtp(challenge: CloudOtpChallenge, code: String) async throws -> CloudVerifiedAuthContext {
        try await self.verifyCloudOtp(challenge: challenge, code: code, captureContext: nil)
    }

    func verifyCloudOtp(
        challenge: CloudOtpChallenge,
        code: String,
        captureContext: TechnicalErrorCaptureContext?
    ) async throws -> CloudVerifiedAuthContext {
        let configuration = try self.currentCloudServiceConfiguration()
        do {
            let context = try await self.cloudRuntime.verifyCode(
                challenge: challenge,
                code: code,
                configuration: configuration
            )
            self.globalErrorMessage = ""
            return context
        } catch {
            if isRequestCancellationError(error: error) {
                throw error
            }
            if isSilentlyIgnorableNetworkTransportFailure(error: error) == false {
                self.captureCloudAuthFailure(
                    error: error,
                    configuration: configuration,
                    action: .verifyCode,
                    captureContext: captureContext
                )
            }
            throw error
        }
    }

    func prepareCloudLink(verifiedContext: CloudVerifiedAuthContext) async throws -> CloudWorkspaceLinkContext {
        let detectedAt = Date()
        let postAuthRecoveryRoute = try self.resolvePostAuthRecoveryRouteBeforeIdentitySideEffects(
            apiBaseUrl: verifiedContext.apiBaseUrl,
            detectedAt: detectedAt
        )

        switch postAuthRecoveryRoute {
        case .linkedCredentialRestore:
            return try await self.prepareLinkedCredentialRecoveryLink(verifiedContext: verifiedContext)
        case .guestLocalRecovery:
            return try await self.prepareGuestLocalRecoveryLink(
                verifiedContext: verifiedContext,
                postAuthRecoveryRoute: .guestLocalRecovery
            )
        case .pendingGuestUpgradeMissingGuestSessionRecovery:
            return try await self.prepareGuestLocalRecoveryLink(
                verifiedContext: verifiedContext,
                postAuthRecoveryRoute: .pendingGuestUpgradeMissingGuestSessionRecovery
            )
        case .pendingGuestUpgradeRecovery:
            return try await self.prepareStandardCloudLink(
                verifiedContext: verifiedContext,
                detectedAt: detectedAt,
                postAuthRecoveryRoute: .pendingGuestUpgradeRecovery
            )
        case .none:
            return try await self.prepareStandardCloudLink(
                verifiedContext: verifiedContext,
                detectedAt: detectedAt,
                postAuthRecoveryRoute: .none
            )
        }
    }

    private func resolvePostAuthRecoveryRouteBeforeIdentitySideEffects(
        apiBaseUrl: String,
        detectedAt: Date
    ) throws -> CloudPostAuthRecoveryRoute {
        if self.cloudCredentialRecoveryState?.reason == .invalidStoredState {
            try self.throwIfCloudCredentialRecoveryRequired()
        }
        if let pendingGuestUpgradeRecoveryRoute = try self.pendingGuestUpgradePostAuthRecoveryRoute(
            apiBaseUrl: apiBaseUrl,
            detectedAt: detectedAt
        ) {
            return pendingGuestUpgradeRecoveryRoute
        }
        guard let recoveryState = self.cloudCredentialRecoveryState else {
            return .none
        }

        switch recoveryState.reason {
        case .linkedCredentialsMissing, .linkedWorkspaceUnavailable:
            guard recoveryState.previousCloudState == .linked else {
                try self.throwIfCloudCredentialRecoveryRequired()
                return .none
            }
            return .linkedCredentialRestore
        case .guestSessionMissing:
            return .guestLocalRecovery
        case .invalidStoredState:
            try self.throwIfCloudCredentialRecoveryRequired()
            return .none
        }
    }

    private func prepareStandardCloudLink(
        verifiedContext: CloudVerifiedAuthContext,
        detectedAt: Date,
        postAuthRecoveryRoute: CloudPostAuthRecoveryRoute
    ) async throws -> CloudWorkspaceLinkContext {
        let checkpoint = try self.loadPendingGuestUpgradeState()
        let loadingId = self.cloudSignInAttempt.postAuthLoadingState?.id
        func validateGuestPreparation() throws {
            guard let checkpoint else { return }
            try Task.checkCancellation()
            guard self.cloudSignInAttempt.postAuthLoadingState?.id == loadingId,
                  !self.cloudSignInAttempt.isLoggingOut,
                  try self.loadPendingGuestUpgradeState() == checkpoint else { throw CancellationError() }
        }
        if try self.hasCompletedPendingGuestUpgradeRecoveryCheckpoint(apiBaseUrl: verifiedContext.apiBaseUrl) {
            let account = try await self.cloudRuntime.fetchCloudAccount(verifiedContext: verifiedContext)
            try validateGuestPreparation()
            return try self.prepareCompletedPendingGuestUpgradeRecoveryLink(
                verifiedContext: verifiedContext, account: account
            )
        }

        if postAuthRecoveryRoute == .none {
            try await self.prepareOfflineFirstCardAdditionTransferIfNeeded(
                verifiedContext: verifiedContext, detectedAt: detectedAt
            )
            try validateGuestPreparation()
        }

        let prevalidatedAccount: CloudAccountSnapshot?
        if try self.shouldValidatePendingGuestUpgradeAccountBeforePrepare(apiBaseUrl: verifiedContext.apiBaseUrl) {
            let account = try await self.cloudRuntime.fetchCloudAccount(verifiedContext: verifiedContext)
            try validateGuestPreparation()
            try self.validatePendingGuestUpgradeAccountIfNeeded(
                userId: account.userId,
                apiBaseUrl: verifiedContext.apiBaseUrl
            )
            prevalidatedAccount = account
        } else {
            prevalidatedAccount = nil
        }

        let guestUpgradePreparation = try await self.prepareGuestUpgradeIfNeeded(
            verifiedContext: verifiedContext,
            detectedAt: detectedAt
        )
        let account: CloudAccountSnapshot
        if let prevalidatedAccount {
            account = prevalidatedAccount
        } else {
            account = try await self.cloudRuntime.fetchCloudAccount(verifiedContext: verifiedContext)
            try self.validatePendingGuestUpgradeAccountIfNeeded(
                userId: account.userId,
                apiBaseUrl: verifiedContext.apiBaseUrl
            )
        }
        try validateGuestPreparation()
        try self.validateCloudCredentialRecoveryAccountBeforeIdentityReset(
            account: account,
            apiBaseUrl: verifiedContext.apiBaseUrl
        )
        try self.resetLocalStateIfLinkedUserDiffers(nextUserId: account.userId)

        self.globalErrorMessage = ""
        return CloudWorkspaceLinkContext(
            userId: account.userId,
            email: account.email,
            apiBaseUrl: verifiedContext.apiBaseUrl,
            credentials: verifiedContext.credentials,
            workspaces: try self.workspacesForCloudCredentialReplacement(account: account),
            preferences: account.preferences,
            guestUpgradeMode: guestUpgradePreparation?.mode,
            demoOnlyDestinationWorkspaceId: guestUpgradePreparation?.demoOnlyDestinationWorkspaceId,
            postAuthRecoveryRoute: postAuthRecoveryRoute
        )
    }

    private func prepareOfflineFirstCardAdditionTransferIfNeeded(
        verifiedContext: CloudVerifiedAuthContext, detectedAt: Date
    ) async throws {
        let database = try requireLocalDatabase(database: self.database)
        guard try database.hasPendingOfflineFirstCardAdditionAdoption(),
              let installationId = self.cloudSettings?.installationId else { return }
        let configuration = try self.currentCloudServiceConfiguration()
        guard configuration.apiBaseUrl == verifiedContext.apiBaseUrl else { throw CancellationError() }
        let supportsAdoption = try await self.serverSupportsOfflineFirstCardAdditionAdoption(configuration: configuration)
        try Task.checkCancellation()
        guard self.database === database, self.cloudSettings?.installationId == installationId,
              try self.currentCloudServiceConfiguration() == configuration else { throw CancellationError() }
        if supportsAdoption {
            // The guest must hold the decision before upgrade preparation can bind the verified account.
            _ = try await self.restoreGuestCloudSessionIfNeeded(trigger: self.postAuthCloudSyncTrigger(now: detectedAt))
        }
    }

    private func workspacesForCloudCredentialReplacement(account: CloudAccountSnapshot) throws -> [CloudWorkspaceSummary] {
        guard self.cloudSettings?.cloudState == .linked,
            self.cloudSettings?.linkedUserId == account.userId else {
            return account.workspaces.filter { $0.isVisible }
        }
        guard let workspaceId = self.cloudSettings?.activeWorkspaceId ?? self.cloudSettings?.linkedWorkspaceId,
            let workspace = account.workspaces.first(where: { $0.workspaceId == workspaceId }) else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedWorkspaceUnavailable))
        }

        // Visibility cannot discard a linked workspace or its pending outbox.
        return [workspace]
    }

    private func prepareLinkedCredentialRecoveryLink(
        verifiedContext: CloudVerifiedAuthContext
    ) async throws -> CloudWorkspaceLinkContext {
        let account = try await self.cloudRuntime.fetchCloudAccount(verifiedContext: verifiedContext)
        let expectedWorkspace = try self.linkedCredentialRecoveryWorkspaceBeforeIdentitySideEffects(
            account: account,
            apiBaseUrl: verifiedContext.apiBaseUrl
        )
        try self.resetLocalStateIfLinkedUserDiffers(nextUserId: account.userId)

        self.globalErrorMessage = ""
        return CloudWorkspaceLinkContext(
            userId: account.userId,
            email: account.email,
            apiBaseUrl: verifiedContext.apiBaseUrl,
            credentials: verifiedContext.credentials,
            workspaces: [expectedWorkspace],
            preferences: account.preferences,
            guestUpgradeMode: nil,
            demoOnlyDestinationWorkspaceId: nil,
            postAuthRecoveryRoute: .linkedCredentialRestore
        )
    }

    private func prepareGuestLocalRecoveryLink(
        verifiedContext: CloudVerifiedAuthContext,
        postAuthRecoveryRoute: CloudPostAuthRecoveryRoute
    ) async throws -> CloudWorkspaceLinkContext {
        let account = try await self.cloudRuntime.fetchCloudAccount(verifiedContext: verifiedContext)

        self.globalErrorMessage = ""
        return CloudWorkspaceLinkContext(
            userId: account.userId,
            email: account.email,
            apiBaseUrl: verifiedContext.apiBaseUrl,
            credentials: verifiedContext.credentials,
            workspaces: account.workspaces,
            preferences: account.preferences,
            guestUpgradeMode: nil,
            demoOnlyDestinationWorkspaceId: nil,
            postAuthRecoveryRoute: postAuthRecoveryRoute
        )
    }

    func completeCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection
    ) async throws {
        try await self.completeCloudLink(
            linkContext: linkContext,
            selection: selection,
            technicalErrorCaptureContext: nil
        )
    }

    private func preflightStudyLink(
        localWorkspaceId: String, linkContext: CloudWorkspaceLinkContext, selection: CloudWorkspaceLinkSelection
    ) async throws {
        let database = try requireLocalDatabase(database: self.database)
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        if settings.cloudState == .linked && settings.linkedUserId == linkContext.userId { return }

        if selection != .existing(workspaceId: localWorkspaceId) {
            try database.requireOtherWorkspacesReplaceable(localWorkspaceId: localWorkspaceId)
        }
        guard try database.hasStudyLinkConstraints(workspaceId: localWorkspaceId) else { return }
        if settings.linkedUserId != nil {
            try database.requireNoPendingStudy(workspaceId: localWorkspaceId)
        }
        if case .existing(let id) = selection {
            let service = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            let empty = try await service.isWorkspaceEmptyForBootstrap(
                apiBaseUrl: linkContext.apiBaseUrl, authorizationHeader: "Bearer \(linkContext.credentials.idToken)",
                workspaceId: id, installationId: settings.installationId
            )
            try Task.checkCancellation()
            if !empty {
                do {
                    try database.requireReplaceableStudyWorkspace(workspaceId: localWorkspaceId)
                } catch StudyTransferError.needsEmptyWorkspace {
                    throw CloudBootstrapEligibilityError.remoteWorkspaceIsNotEmpty
                }
                return
            }
        }
        if selection != .existing(workspaceId: localWorkspaceId) {
            try database.requireTransferableStudyHistory(workspaceId: localWorkspaceId)
        }
    }

    private func selectCloudLinkDestination(
        linkContext: CloudWorkspaceLinkContext, selection: CloudWorkspaceLinkSelection, workspace: Workspace
    ) async throws -> CloudWorkspaceSummary {
        let installationId = try requireCloudSettings(cloudSettings: self.cloudSettings).installationId
        let revision = self.cloudServerIdentityRevision
        try Task.checkCancellation()
        if let created = self.cloudSignInAttempt.createdWorkspace,
           created.userId == linkContext.userId, created.apiBaseUrl == linkContext.apiBaseUrl,
           created.serverRevision == revision, created.installationId == installationId,
           created.selection == selection {
            return created.workspace
        }
        let destination = try await self.cloudRuntime.selectOrCreateWorkspace(
            linkContext: linkContext, selection: selection, localWorkspaceName: workspace.name
        )
        try Task.checkCancellation()
        guard revision == self.cloudServerIdentityRevision, self.cloudSettings?.installationId == installationId else {
            throw CancellationError()
        }
        if case .existing(let id) = selection {
            guard id == destination.workspaceId else { throw CancellationError() }
        } else {
            self.cloudSignInAttempt.createdWorkspace = CloudLinkCreation(
                userId: linkContext.userId, apiBaseUrl: linkContext.apiBaseUrl, serverRevision: revision,
                installationId: installationId, selection: selection, workspace: destination
            )
        }
        return destination
    }

    func completeCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        technicalErrorCaptureContext: TechnicalErrorCaptureContext?
    ) async throws {
        if linkContext.postAuthRecoveryRoute == .guestLocalRecovery {
            try await self.completeGuestLocalRecoveryCloudLink(
                linkContext: linkContext,
                selection: selection,
                technicalErrorCaptureContext: technicalErrorCaptureContext
            )
            return
        }

        _ = try await self.cloudRuntime.runWorkspaceCompletion { [weak self] in
            guard let self else {
                throw LocalStoreError.uninitialized("Flashcards store is unavailable")
            }

            guard let workspace = self.workspace else {
                throw LocalStoreError.uninitialized("Workspace is unavailable")
            }

            let trigger = self.postAuthCloudSyncTrigger(
                now: Date(),
                technicalErrorCaptureContext: technicalErrorCaptureContext
            )
            try self.validatePostAuthRecoveryRouteBeforeCloudLinkCompletion(
                linkContext: linkContext,
                selection: selection
            )
            try self.validateCloudCredentialRecoveryUserBeforeIdentitySideEffects(
                userId: linkContext.userId,
                email: linkContext.email,
                apiBaseUrl: linkContext.apiBaseUrl
            )
            if linkContext.guestUpgradeMode == nil {
                let completedGuestUpgradeWorkspace: CloudWorkspaceSummary? = try self.completedPendingGuestUpgradeWorkspaceForRecoveredLink(
                    linkContext: linkContext
                )
                if let completedGuestUpgradeWorkspace {
                    try self.validateCompletedPendingGuestUpgradeRecoverySelection(
                        selection: selection,
                        workspace: completedGuestUpgradeWorkspace
                    )
                    let finalizedCompletedGuestUpgradeWorkspace: CloudWorkspaceSummary?
                    do {
                        defer {
                            self.applyCloudAccountPreferences(
                                preferences: linkContext.preferences,
                                linkContext: linkContext
                            )
                        }

                        finalizedCompletedGuestUpgradeWorkspace = try await self.finalizeCompletedPendingGuestUpgradeForRecoveredLinkIfNeeded(
                            linkContext: linkContext,
                            trigger: trigger
                        )
                    }
                    if let completedGuestUpgradeWorkspace = finalizedCompletedGuestUpgradeWorkspace {
                        self.globalErrorMessage = ""
                        return completedGuestUpgradeWorkspace
                    }
                }
            }
            try self.validateCloudCredentialRecoveryWorkspaceSelectionBeforeIdentitySideEffects(
                selection: selection,
                apiBaseUrl: linkContext.apiBaseUrl
            )

            let revision = self.cloudServerIdentityRevision
            let installationId = try requireCloudSettings(cloudSettings: self.cloudSettings).installationId
            try await self.preflightStudyLink(
                localWorkspaceId: workspace.workspaceId, linkContext: linkContext, selection: selection
            )
            let linkedWorkspace = try await self.selectCloudLinkDestination(
                linkContext: linkContext, selection: selection, workspace: workspace
            )

            let configuration = try self.currentCloudServiceConfiguration()
            let settings = try requireLocalDatabase(database: self.database).workspaceSettingsStore.loadCloudSettings()
            guard revision == self.cloudServerIdentityRevision, settings.installationId == installationId,
                  equivalentStoredCloudApiBaseUrls(configuration: configuration).contains(linkContext.apiBaseUrl),
                  settings.installationId == self.cloudSettings?.installationId else { throw CancellationError() }
            let resumingLink = settings.cloudState == .linked && settings.linkedUserId == linkContext.userId
                && self.cloudSettings?.cloudState == .linked && self.cloudSettings?.linkedUserId == linkContext.userId
                && settings.linkedWorkspaceId == linkedWorkspace.workspaceId
                && settings.activeWorkspaceId == linkedWorkspace.workspaceId
                && self.workspace?.workspaceId == linkedWorkspace.workspaceId
            if !resumingLink && self.shouldValidateEmptyRemoteWorkspaceBeforeBootstrap(configuration: configuration) {
                let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
                let isWorkspaceEmpty = try await cloudSyncService.isWorkspaceEmptyForBootstrap(
                    apiBaseUrl: linkContext.apiBaseUrl,
                    authorizationHeader: "Bearer \(linkContext.credentials.idToken)",
                    workspaceId: linkedWorkspace.workspaceId,
                    installationId: installationId
                )
                if isWorkspaceEmpty == false {
                    throw CloudBootstrapEligibilityError.remoteWorkspaceIsNotEmpty
                }
            }

            if selection != .existing(workspaceId: linkedWorkspace.workspaceId) {
                try await self.preflightStudyLink(
                    localWorkspaceId: workspace.workspaceId, linkContext: linkContext,
                    selection: .existing(workspaceId: linkedWorkspace.workspaceId)
                )
            }
            // Everything below writes for `linkContext`'s identity, and the awaits above can have
            // resumed already when an erase or an account deletion cancels this task: the resumed
            // job runs straight after the synchronous reset, with cancellation set and nothing
            // reading it. `validateCloudCredentialRecoveryUserBeforeIdentitySideEffects` sits before
            // those awaits and cannot re-gate them, so the cancel has to be re-read right here.
            // This one check also covers `finishCloudLink` below, which nothing suspends before.
            try Task.checkCancellation()
            guard revision == self.cloudServerIdentityRevision, try self.currentCloudServiceConfiguration() == configuration,
                  self.cloudSettings?.installationId == settings.installationId else { throw CancellationError() }
            try self.saveSignInCredentials(credentials: linkContext.credentials)
            let linkedSession = CloudLinkedSession(
                userId: linkContext.userId,
                workspaceId: linkedWorkspace.workspaceId,
                email: linkContext.email,
                configurationMode: configuration.mode,
                apiBaseUrl: linkContext.apiBaseUrl,
                authorization: .bearer(linkContext.credentials.idToken)
            )
            do {
                defer {
                    self.applyCloudAccountPreferences(
                        preferences: linkContext.preferences,
                        linkContext: linkContext
                    )
                }

                try await self.finishCloudLink(
                    linkedSession: linkedSession,
                    trigger: trigger
                )
            } catch {
                // A first sync failing after the local link leaves the install linked, and its
                // `.syncOnly` retry never comes back here, so the name is applied now or never.
                if Task.isCancelled == false {
                    self.applyServerWorkspaceNameAfterCloudLink(linkedWorkspace: linkedWorkspace)
                }
                throw error
            }
            // `finishCloudLink` suspends, so the check above no longer covers the writes below.
            try Task.checkCancellation()
            self.applyServerWorkspaceNameAfterCloudLink(linkedWorkspace: linkedWorkspace)
            if linkContext.guestUpgradeMode == nil {
                self.clearPendingGuestUpgradeStateAndUnblockMutations()
            }
            // The analytics-only marker is always cleared before this install enters guest cloud
            // state, so a marked credential here belongs to analytics and nothing else — this route
            // is also reached from `.guest` when a credential recovery has no matching in-flight
            // upgrade, and the marker, not the route, is what tells the two apart. That one credential
            // is claimed for the account in the background below and cleared only once the claim
            // succeeds; every other stored guest credential is cleared here exactly as before.
            //
            // `try?`, because a completed sign-in must not fail on an analytics question: a read this
            // line cannot answer falls back to the unconditional clear it has always performed.
            //
            // `performAnalyticsGuestIdentityLinkResume` answers the same unreadable read the opposite
            // way and keeps the credential. That asymmetry is deliberate, and it is about deferral,
            // not about what the credential is worth: the resume may always do nothing and ask again
            // at the next launch or the next sign-in, so keeping costs it nothing. This site has no
            // later attempt — it is the one point that must reach a terminal decision about a guest
            // credential a signed-in install is not allowed to keep sitting in the Keychain, and the
            // safe default for a credential it cannot classify is the behaviour that shipped. The
            // cost is the permanent loss of one install's analytics tail, and only in the unreadable
            // sidecar state `GuestCloudCredentialStore.loadSidecar` shows to be unreachable.
            let analyticsOnlyGuestSession = try? self.loadAnalyticsOnlyGuestSessionForCurrentConfiguration()
            if analyticsOnlyGuestSession == nil {
                try self.clearGuestSessionIfNeeded()
            }
            self.clearCloudCredentialRecoveryState()
            if linkContext.postAuthRecoveryRoute == .linkedCredentialRestore {
                self.retryPendingFirstCardAdditionOnboardingRefresh(session: linkedSession)
            }
            self.globalErrorMessage = ""
            // Started, never awaited: nothing analytics does may delay or fail a completed sign-in,
            // and this claim retries over the network. Started here as well as at startup, because
            // startup runs once per process: a sign-in later in the same session would otherwise wait
            // for the next cold launch to claim anything.
            self.resumeAnalyticsGuestIdentityLinkIfNeeded()
            self.cloudSignInAttempt.createdWorkspace = nil
            return linkedWorkspace
        }
        self.triggerFirstReviewOnboardingPush()
    }

    /// The link migration keeps the local workspace name and sync never writes it, so the server
    /// name is applied once the local row is the linked one. Best-effort: a display name must not
    /// fail a completed link or cut off the cleanup after it.
    private func applyServerWorkspaceNameAfterCloudLink(linkedWorkspace: CloudWorkspaceSummary) {
        guard let workspace = self.workspace,
              workspace.workspaceId == linkedWorkspace.workspaceId,
              workspace.name != linkedWorkspace.name else {
            return
        }
        do {
            let database = try requireLocalDatabase(database: self.database)
            self.workspace = try database.updateWorkspaceName(
                workspaceId: linkedWorkspace.workspaceId,
                name: linkedWorkspace.name
            )
        } catch {
            FlashcardsObservability.captureSilentFailure(
                error: error,
                scope: IOSObservationScope(
                    feature: .cloudSync,
                    userId: self.cloudSettings?.linkedUserId,
                    workspaceId: linkedWorkspace.workspaceId,
                    requestId: nil,
                    clientRequestId: nil,
                    sessionId: nil,
                    runId: nil,
                    cloudState: self.cloudSettings?.cloudState,
                    configurationMode: try? self.currentCloudServiceConfiguration().mode
                ),
                action: "cloud_link_apply_workspace_name",
                stage: nil,
                statusCode: nil,
                backendCode: nil,
                requestId: nil
            )
        }
    }

    private func completeGuestLocalRecoveryCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        technicalErrorCaptureContext: TechnicalErrorCaptureContext?
    ) async throws {
        _ = try await self.cloudRuntime.runWorkspaceCompletion { [weak self] in
            guard let self else {
                throw LocalStoreError.uninitialized("Flashcards store is unavailable")
            }

            guard let workspace = self.workspace else {
                throw LocalStoreError.uninitialized("Workspace is unavailable")
            }

            let trigger = self.postAuthCloudSyncTrigger(
                now: Date(),
                technicalErrorCaptureContext: technicalErrorCaptureContext
            )
            let recoveryState = try self.validateGuestLocalRecoveryBeforeCloudLinkCompletion(
                linkContext: linkContext,
                selection: selection
            )
            let configuration = try self.currentCloudServiceConfiguration()

            let linkedWorkspace: CloudWorkspaceSummary
            var credentials: StoredCloudCredentials
            let retryWorkspace = try self.guestLocalRecoveryRetryWorkspace(linkContext: linkContext)
            if retryWorkspace == nil {
                let database = try requireLocalDatabase(database: self.database)
                try database.requireGuestRecoveryStudyTransfer(localWorkspaceId: workspace.workspaceId)
            }
            if let retryWorkspace {
                linkedWorkspace = retryWorkspace
                credentials = try await self.guestLocalRecoveryCredentials(
                    linkContextCredentials: linkContext.credentials,
                    configuration: configuration,
                    forceRefresh: false
                )
            } else if let checkpointWorkspace = try self.guestLocalRecoveryCheckpointWorkspace(
                linkContext: linkContext,
                recoveryState: recoveryState
            ) {
                linkedWorkspace = checkpointWorkspace
                credentials = try await self.guestLocalRecoveryCredentials(
                    linkContextCredentials: linkContext.credentials,
                    configuration: configuration,
                    forceRefresh: false
                )
            } else {
                credentials = try await self.guestLocalRecoveryCredentials(
                    linkContextCredentials: linkContext.credentials,
                    configuration: configuration,
                    forceRefresh: false
                )
                try Task.checkCancellation()
                let database = try requireLocalDatabase(database: self.database)
                try database.requireGuestRecoveryStudyTransfer(localWorkspaceId: workspace.workspaceId)
                let workspaceCreation = try await self.createGuestLocalRecoveryWorkspace(
                    linkContext: linkContext,
                    configuration: configuration,
                    localWorkspaceName: workspace.name,
                    credentials: credentials
                )
                linkedWorkspace = workspaceCreation.workspace
                credentials = workspaceCreation.credentials
                // The workspace creation above suspends, so this checkpoint can be reached after an
                // erase has already cleared the recovery state it belongs to. Persisting it then
                // would strand a checkpoint pointing at the abandoned account's new workspace.
                try Task.checkCancellation()
                try self.saveGuestLocalRecoveryWorkspaceCheckpoint(
                    linkContext: linkContext,
                    recoveryState: recoveryState,
                    workspace: linkedWorkspace
                )
            }

            if retryWorkspace == nil {
                try Task.checkCancellation()
                let database = try requireLocalDatabase(database: self.database)
                try database.requireGuestRecoveryStudyTransfer(localWorkspaceId: workspace.workspaceId)
            }

            // Every branch above reaches here through an await, so re-read the cancel before the
            // link is finished for this identity. Placed outside the `do` on purpose: a throw here
            // must not run the `defer` that applies the abandoned account's preferences.
            try Task.checkCancellation()
            let linkedSession: CloudLinkedSession
            do {
                defer {
                    self.applyCloudAccountPreferences(
                        preferences: linkContext.preferences,
                        linkContext: linkContext
                    )
                }

                linkedSession = try await self.finishGuestLocalRecoveryCloudLink(
                    linkContext: linkContext,
                    linkedWorkspace: linkedWorkspace,
                    configuration: configuration,
                    credentials: credentials,
                    trigger: trigger
                )
            }
            self.clearPendingGuestUpgradeStateAndUnblockMutations()
            // Unconditional, unlike `completeCloudLink` above. Safe only because guest local
            // recovery is reached from `guest` alone, where `loadOrCreateGuestCloudSession`'s fatal
            // clear has already removed the marker, so no credential here can be analytics-only.
            // Re-check this site, and the same call in `finalizePendingGuestUpgradeCompletion`, if
            // that clear point ever moves.
            try self.clearGuestSessionIfNeeded()
            self.clearCloudCredentialRecoveryState()
            self.retryPendingFirstCardAdditionOnboardingRefresh(session: linkedSession)
            self.globalErrorMessage = ""
            return linkedWorkspace
        }
        self.triggerFirstReviewOnboardingPush()
    }

    private func guestLocalRecoveryCredentials(
        linkContextCredentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        forceRefresh: Bool
    ) async throws -> StoredCloudCredentials {
        // Two of the call sites are authorization retries that run after an awaited failure, so the
        // credential write below can be reached with the identity already abandoned.
        try Task.checkCancellation()
        let storedCredentials = try self.cloudRuntime.loadCredentials()
        if let storedCredentials {
            if storedCredentials.refreshToken != linkContextCredentials.refreshToken {
                try self.saveSignInCredentials(credentials: linkContextCredentials)
            }
        } else {
            try self.saveSignInCredentials(credentials: linkContextCredentials)
        }

        return try await self.cloudRuntime.refreshCloudCredentials(
            forceRefresh: forceRefresh,
            configuration: configuration,
            now: Date()
        )
    }

    private func createGuestLocalRecoveryWorkspace(
        linkContext: CloudWorkspaceLinkContext,
        configuration: CloudServiceConfiguration,
        localWorkspaceName: String,
        credentials: StoredCloudCredentials
    ) async throws -> (workspace: CloudWorkspaceSummary, credentials: StoredCloudCredentials) {
        do {
            let workspace = try await self.cloudRuntime.selectOrCreateWorkspace(
                linkContext: self.guestLocalRecoveryLinkContext(
                    linkContext: linkContext,
                    credentials: credentials
                ),
                selection: .createNew,
                localWorkspaceName: localWorkspaceName
            )
            return (workspace, credentials)
        } catch {
            guard self.isCloudAuthorizationError(error) else {
                throw error
            }
        }

        let refreshedCredentials = try await self.guestLocalRecoveryCredentials(
            linkContextCredentials: linkContext.credentials,
            configuration: configuration,
            forceRefresh: true
        )
        let workspace = try await self.cloudRuntime.selectOrCreateWorkspace(
            linkContext: self.guestLocalRecoveryLinkContext(
                linkContext: linkContext,
                credentials: refreshedCredentials
            ),
            selection: .createNew,
            localWorkspaceName: localWorkspaceName
        )
        return (workspace, refreshedCredentials)
    }

    private func finishGuestLocalRecoveryCloudLink(
        linkContext: CloudWorkspaceLinkContext,
        linkedWorkspace: CloudWorkspaceSummary,
        configuration: CloudServiceConfiguration,
        credentials: StoredCloudCredentials,
        trigger: CloudSyncTrigger
    ) async throws -> CloudLinkedSession {
        let linkedSession = self.guestLocalRecoveryLinkedSession(
            linkContext: linkContext,
            linkedWorkspace: linkedWorkspace,
            configuration: configuration,
            credentials: credentials
        )

        do {
            try await self.finishCloudLink(linkedSession: linkedSession, trigger: trigger)
            return linkedSession
        } catch {
            // `finishCloudLink` captures its failure and rethrows it boxed in
            // `ObservedTechnicalError`, so the relink retry only sees a rejected token
            // through the box.
            guard self.isCloudAuthorizationError(technicalErrorPresentationSource(error: error)) else {
                throw error
            }
        }

        let refreshedCredentials = try await self.guestLocalRecoveryCredentials(
            linkContextCredentials: linkContext.credentials,
            configuration: configuration,
            forceRefresh: true
        )
        let refreshedSession = self.guestLocalRecoveryLinkedSession(
            linkContext: linkContext,
            linkedWorkspace: linkedWorkspace,
            configuration: configuration,
            credentials: refreshedCredentials
        )
        try await self.finishCloudLink(linkedSession: refreshedSession, trigger: trigger)
        return refreshedSession
    }

    private func guestLocalRecoveryLinkContext(
        linkContext: CloudWorkspaceLinkContext,
        credentials: StoredCloudCredentials
    ) -> CloudWorkspaceLinkContext {
        CloudWorkspaceLinkContext(
            userId: linkContext.userId,
            email: linkContext.email,
            apiBaseUrl: linkContext.apiBaseUrl,
            credentials: credentials,
            workspaces: linkContext.workspaces,
            preferences: linkContext.preferences,
            guestUpgradeMode: linkContext.guestUpgradeMode,
            demoOnlyDestinationWorkspaceId: linkContext.demoOnlyDestinationWorkspaceId,
            postAuthRecoveryRoute: linkContext.postAuthRecoveryRoute
        )
    }

    private func guestLocalRecoveryLinkedSession(
        linkContext: CloudWorkspaceLinkContext,
        linkedWorkspace: CloudWorkspaceSummary,
        configuration: CloudServiceConfiguration,
        credentials: StoredCloudCredentials
    ) -> CloudLinkedSession {
        CloudLinkedSession(
            userId: linkContext.userId,
            workspaceId: linkedWorkspace.workspaceId,
            email: linkContext.email,
            configurationMode: configuration.mode,
            apiBaseUrl: linkContext.apiBaseUrl,
            authorization: .bearer(credentials.idToken)
        )
    }

    private func guestLocalRecoveryRetryWorkspace(
        linkContext: CloudWorkspaceLinkContext
    ) throws -> CloudWorkspaceSummary? {
        guard let cloudSettings = self.cloudSettings,
            cloudSettings.cloudState == .linked,
            cloudSettings.linkedUserId == linkContext.userId else {
            return nil
        }

        let targetWorkspaceId = cloudSettings.activeWorkspaceId ?? cloudSettings.linkedWorkspaceId
        guard let workspace = self.workspace,
            targetWorkspaceId == workspace.workspaceId else {
            return nil
        }

        let configuration = try self.currentCloudServiceConfiguration()
        guard configuration.apiBaseUrl == linkContext.apiBaseUrl else {
            return nil
        }

        return CloudWorkspaceSummary(
            workspaceId: workspace.workspaceId,
            name: workspace.name,
            createdAt: workspace.createdAt,
            isSelected: true
        )
    }

    private func guestLocalRecoveryCheckpointWorkspace(
        linkContext: CloudWorkspaceLinkContext,
        recoveryState: CloudCredentialRecoveryState
    ) throws -> CloudWorkspaceSummary? {
        guard let storedCheckpoint = try loadGuestLocalRecoveryWorkspaceCheckpoint(
            userDefaults: self.userDefaults,
            decoder: self.decoder
        ) else {
            return nil
        }

        let configuration = try self.currentCloudServiceConfiguration()
        let checkpoint = canonicalizedGuestLocalRecoveryWorkspaceCheckpoint(
            checkpoint: storedCheckpoint,
            configuration: configuration
        )
        guard checkpoint.userId == linkContext.userId,
            checkpoint.apiBaseUrl == linkContext.apiBaseUrl,
            checkpoint.configurationMode == configuration.mode,
            checkpoint.recoveryDetectedAt == recoveryState.detectedAt else {
            self.blockCloudSyncForCredentialRecovery()
            throw LocalStoreError.validation(
                localizedCloudCredentialRecoveryBlockedMessage(reason: .guestSessionMissing)
            )
        }

        return checkpoint.workspace
    }

    private func saveGuestLocalRecoveryWorkspaceCheckpoint(
        linkContext: CloudWorkspaceLinkContext,
        recoveryState: CloudCredentialRecoveryState,
        workspace: CloudWorkspaceSummary
    ) throws {
        let configuration = try self.currentCloudServiceConfiguration()
        try Flashcards.saveGuestLocalRecoveryWorkspaceCheckpoint(
            checkpoint: GuestLocalRecoveryWorkspaceCheckpoint(
                userId: linkContext.userId,
                apiBaseUrl: linkContext.apiBaseUrl,
                configurationMode: configuration.mode,
                recoveryDetectedAt: recoveryState.detectedAt,
                workspace: workspace
            ),
            userDefaults: self.userDefaults,
            encoder: self.encoder
        )
    }

    private func prepareCompletedPendingGuestUpgradeRecoveryLink(
        verifiedContext: CloudVerifiedAuthContext, account: CloudAccountSnapshot
    ) throws -> CloudWorkspaceLinkContext {
        let baseLinkContext = CloudWorkspaceLinkContext(
            userId: account.userId,
            email: account.email,
            apiBaseUrl: verifiedContext.apiBaseUrl,
            credentials: verifiedContext.credentials,
            workspaces: account.workspaces,
            preferences: account.preferences,
            guestUpgradeMode: nil,
            demoOnlyDestinationWorkspaceId: nil,
            postAuthRecoveryRoute: .pendingGuestUpgradeRecovery
        )
        try self.validatePendingGuestUpgradeAccountIfNeeded(
            userId: account.userId,
            apiBaseUrl: verifiedContext.apiBaseUrl
        )
        try self.validateCloudCredentialRecoveryAccountBeforeIdentityReset(
            account: account,
            apiBaseUrl: verifiedContext.apiBaseUrl
        )
        guard let completedGuestUpgradeWorkspace = try self.completedPendingGuestUpgradeWorkspaceForRecoveredLink(
            linkContext: baseLinkContext
        ) else {
            throw LocalStoreError.validation(
                localizedCloudCredentialRecoveryInterruptedUpgradeAccountMessage()
            )
        }
        guard account.workspaces.contains(where: { $0.workspaceId == completedGuestUpgradeWorkspace.workspaceId }) else {
            throw LocalStoreError.validation(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedWorkspaceUnavailable))
        }
        try self.resetLocalStateIfLinkedUserDiffers(nextUserId: account.userId)

        self.globalErrorMessage = ""
        return CloudWorkspaceLinkContext(
            userId: account.userId,
            email: account.email,
            apiBaseUrl: verifiedContext.apiBaseUrl,
            credentials: verifiedContext.credentials,
            workspaces: [completedGuestUpgradeWorkspace],
            preferences: account.preferences,
            guestUpgradeMode: nil,
            demoOnlyDestinationWorkspaceId: nil,
            postAuthRecoveryRoute: .pendingGuestUpgradeRecovery
        )
    }

    func finishCloudLink(linkedSession: CloudLinkedSession, trigger: CloudSyncTrigger) async throws {
        try self.throwIfCustomGuestWorkspacePausedDuringSync(linkedSession: linkedSession)
        try await self.cloudRuntime.runCloudLinkTransition { [weak self] in
            guard let self else {
                throw LocalStoreError.uninitialized("Flashcards store is unavailable")
            }

            try await self.performCloudLink(linkedSession: linkedSession, trigger: trigger)
        }
        self.triggerAppLanguageSaveIfNeeded()
        self.triggerFirstReviewOnboardingPush()
        if self.serverSupportsFirstCardAdditionOnboarding == nil {
            self.refreshFirstCardAdditionOnboardingAfterCloudWrite(session: linkedSession)
        }
    }

    private func performCloudLink(linkedSession: CloudLinkedSession, trigger: CloudSyncTrigger) async throws {
        self.preservedGuestWorkspaceLink = nil
        if self.cloudSettings?.cloudState == .linked
            && self.cloudSettings?.linkedUserId == linkedSession.userId {
            let database = try requireLocalDatabase(database: self.database)
            if self.workspace?.workspaceId == linkedSession.workspaceId {
                // Nothing suspends between the head of the link transition task and this write, so
                // the head check in `CloudSessionRuntime.runCloudLinkTransition` is the only
                // cancellation read it gets; an await introduced above it needs its own.
                try database.updateCloudSettings(
                    cloudState: .linked,
                    linkedUserId: linkedSession.userId,
                    linkedWorkspaceId: linkedSession.workspaceId,
                    activeWorkspaceId: linkedSession.workspaceId,
                    linkedEmail: linkedSession.email
                )
                try self.reload()
                try await self.performSameWorkspaceCloudRestore(linkedSession: linkedSession, trigger: trigger)
            } else {
                try await self.performActiveWorkspaceCloudRestore(linkedSession: linkedSession, trigger: trigger)
            }
            return
        }

        let context = try requireLocalMutationContext(database: self.database, workspace: self.workspace)

        self.syncStatus = .syncing
        var didCompleteLocalLink = false
        do {
            let (remoteWorkspaceIsEmpty, destinationScheduler) = try await self.cloudLinkDestination(
                context: context, linkedSession: linkedSession
            )
            let migrationKind = remoteWorkspaceIsEmpty ? "preserve_local_data" : "replace_local_shell"
            logCloudFlowPhase(
                phase: .linkLocalWorkspace,
                outcome: "start",
                workspaceId: linkedSession.workspaceId,
                installationId: self.cloudSettings?.installationId,
                sourceWorkspaceId: context.workspaceId,
                targetWorkspaceId: linkedSession.workspaceId,
                migrationKind: migrationKind,
                remoteWorkspaceIsEmpty: remoteWorkspaceIsEmpty
            )
            // `context` was captured before the await above, so after an erase `context.workspaceId`
            // names the workspace that no longer exists and the migration's
            // `deleteOtherWorkspaces(exceptWorkspaceId:)` would delete the one the erase just
            // created, leaving the install `linked` to the abandoned account with its credentials
            // already cleared. The task head cannot cover a write this far past a suspension.
            try Task.checkCancellation()
            try context.database.migrateLocalWorkspaceToLinkedWorkspace(
                localWorkspaceId: context.workspaceId,
                linkedSession: linkedSession,
                remoteWorkspaceIsEmpty: remoteWorkspaceIsEmpty,
                destinationScheduler: destinationScheduler,
                userDefaults: self.userDefaults
            )
            if linkedSession.authorization.isGuest {
                if remoteWorkspaceIsEmpty {
                    self.preservedGuestWorkspaceLink = PreservedGuestWorkspaceLink(
                        sourceWorkspaceId: context.workspaceId,
                        targetWorkspaceId: linkedSession.workspaceId,
                        userId: linkedSession.userId
                    )
                }
            }

            try self.bindUnlinkedReviewTiming(to: linkedSession)
            self.cloudRuntime.setActiveCloudSession(linkedSession: linkedSession)
            try self.reload()
            if linkedSession.authorization.isGuest {
                self.triggerFirstReviewOnboardingPush()
            }
            didCompleteLocalLink = true
            logCloudFlowPhase(
                phase: .linkLocalWorkspace,
                outcome: "success",
                workspaceId: linkedSession.workspaceId,
                installationId: self.cloudSettings?.installationId,
                sourceWorkspaceId: context.workspaceId,
                targetWorkspaceId: linkedSession.workspaceId,
                migrationKind: migrationKind,
                remoteWorkspaceIsEmpty: remoteWorkspaceIsEmpty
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
        } catch StudyTransferError.needsEmptyWorkspace {
            self.syncStatus = .idle
            if self.cloudCredentialRecoveryState?.reason == .guestSessionMissing {
                throw StudySyncRecoveryError.guestDestinationChanged(workspaceId: linkedSession.workspaceId)
            }
            throw CloudBootstrapEligibilityError.remoteWorkspaceIsNotEmpty
        } catch {
            if isRequestCancellationError(error: error) {
                self.syncStatus = .idle
                throw error
            }
            if try self.enterCustomGuestWorkspacePauseIfNeeded(
                error: error,
                linkedSession: linkedSession,
                detectedAt: Date()
            ) {
                try self.throwIfCustomGuestWorkspacePaused()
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
            let didCapture = self.captureCloudSyncFailureIfNeeded(
                error: error,
                linkedSession: linkedSession,
                fallbackCloudState: self.cloudSettings?.cloudState,
                trigger: trigger,
                action: "cloud_link_sync"
            )
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error, trigger: trigger)
            if trigger.surfacesGlobalErrorMessage {
                self.globalErrorMessage = Flashcards.errorMessage(error: error)
            }
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    private func cloudLinkDestination(
        context: LocalMutationContext, linkedSession: CloudLinkedSession
    ) async throws -> (empty: Bool, destinationScheduler: WorkspaceSchedulerSettings?) {
        let preserve = try self.shouldPreserveLocalDataForCloudCredentialRecovery(linkedSession: linkedSession)
        let recoveringGuest = preserve && self.cloudCredentialRecoveryState?.reason == .guestSessionMissing
        let database = context.database
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        let needsScheduler = try recoveringGuest
            ? database.hasPendingSchedulerReplay(workspaceId: context.workspaceId)
            : settings.linkedUserId == nil && database.hasLegacySchedulerSettings(workspaceId: context.workspaceId)
        if needsScheduler {
            let service = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            let scheduler = try await service.loadEmptyWorkspaceScheduler(
                session: linkedSession, installationId: settings.installationId
            )
            return (true, scheduler)
        }
        if preserve {
            if recoveringGuest, try database.hasStudyLinkConstraints(workspaceId: context.workspaceId),
               try await !self.isLinkedWorkspaceEmptyForBootstrap(linkedSession: linkedSession) {
                throw StudyTransferError.needsEmptyWorkspace
            }
            return (true, nil)
        }

        let remoteWorkspaceIsEmpty = try await self.isLinkedWorkspaceEmptyForBootstrap(
            linkedSession: linkedSession
        )
        let isRetryBeforeInitialGuestLink = self.customGuestWorkspaceRetrySession == linkedSession
            && self.cloudSettings?.cloudState != .guest
        if isRetryBeforeInitialGuestLink && remoteWorkspaceIsEmpty == false {
            throw CloudBootstrapEligibilityError.remoteWorkspaceIsNotEmpty
        }
        return (remoteWorkspaceIsEmpty, nil)
    }
}
