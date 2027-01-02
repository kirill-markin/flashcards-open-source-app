import Foundation

@MainActor
extension FlashcardsStore {
    func validateCustomCloudServer(customOrigin: String) async throws -> CloudServiceConfiguration {
        let configuration = try makeCustomCloudServiceConfiguration(customOrigin: customOrigin)
        try await self.cloudServiceConfigurationValidator.validate(configuration: configuration)
        return configuration
    }

    func applyCustomCloudServer(configuration: CloudServiceConfiguration) async throws {
        if configuration.mode != .custom {
            throw LocalStoreError.validation("Custom server configuration is required")
        }

        try await self.switchCloudServer(override: CloudServerOverride(customOrigin: try requireCustomOrigin(configuration: configuration)))
    }

    func resetToOfficialCloudServer() async throws {
        try await self.switchCloudServer(override: nil)
    }

    func shouldValidateEmptyRemoteWorkspaceBeforeBootstrap(configuration: CloudServiceConfiguration) -> Bool {
        return configuration.mode == .custom
            && self.userDefaults.bool(forKey: pendingCloudServerBootstrapUserDefaultsKey)
            && self.cloudCredentialRecoveryState == nil
    }

    func isLinkedWorkspaceEmptyForBootstrap(linkedSession: CloudLinkedSession) async throws -> Bool {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let cloudSettings = try requireCloudSettings(cloudSettings: self.cloudSettings)
        return try await cloudSyncService.isWorkspaceEmptyForBootstrap(
            apiBaseUrl: linkedSession.apiBaseUrl,
            authorizationHeader: linkedSession.authorizationHeaderValue,
            workspaceId: linkedSession.workspaceId,
            installationId: cloudSettings.installationId
        )
    }

    private func verifySourceHistory(snapshot: CloudServerDisconnectSnapshot, workspaceId: String) async throws {
        guard !snapshot.checkpoints.isEmpty else { return }
        let configuration = try self.currentCloudServiceConfiguration()
        let settings = snapshot.settings
        let unavailable = LocalStoreError.validation("Reconnect the original workspace to verify Review history before switching servers.")
        guard let userId = settings.linkedUserId, !userId.isEmpty else { throw unavailable }
        let authorization: CloudAuthorization
        if settings.cloudState == .guest {
            guard let guest = try self.dependencies.guestCredentialStore.loadGuestSession(),
                  guest.userId == userId, guest.workspaceId == workspaceId,
                  guest.configurationMode == configuration.mode, guest.apiBaseUrl == configuration.apiBaseUrl else {
                throw unavailable
            }
            authorization = .guest(guest.guestToken)
        } else {
            authorization = .bearer(try await self.refreshCloudCredentials(forceRefresh: false).idToken)
        }
        let session = CloudLinkedSession(
            userId: userId, workspaceId: workspaceId, email: settings.linkedEmail,
            configurationMode: configuration.mode, apiBaseUrl: configuration.apiBaseUrl, authorization: authorization
        )
        let service = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        try await service.verifyReviewTransfer(session: session, snapshot: snapshot)
        guard try self.currentCloudServiceConfiguration() == configuration else { throw CancellationError() }
    }

    private func switchCloudServer(override: CloudServerOverride?) async throws {
        try self.throwIfCloudCredentialRecoveryRequired()
        let context = try requireLocalMutationContext(database: self.database, workspace: self.workspace)

        let encodedOverride = try override.map { try self.encoder.encode($0) }
        let revision = self.cloudServerIdentityRevision
        let snapshot = try context.database.prepareCloudServerDisconnect()
        try await self.verifySourceHistory(snapshot: snapshot, workspaceId: context.workspaceId)
        try Task.checkCancellation()
        try self.throwIfCloudCredentialRecoveryRequired()
        guard revision == self.cloudServerIdentityRevision, self.database === context.database,
              self.cloudSettings?.installationId == snapshot.settings.installationId else { throw CancellationError() }
        try self.withRecoverableCredentialClear { clear in
            try context.database.disconnectCloudServerKeepingLocalWorkspace(
                workspaceId: context.workspaceId, verified: snapshot, clearCredentials: clear
            ) { disconnected in
                self.userDefaults.set(encodedOverride, forKey: customCloudServerOverrideUserDefaultsKey)
                self.bootstrapLoadStartSequence += 1
                self.publishedBootstrapLoadSequence = self.bootstrapLoadStartSequence
                self.cloudSettings = disconnected
            }
        }
        self.cloudRuntime.cancelForAccountDeletion()
        self.cloudServerIdentityRevision = UUID()
        self.preservedGuestWorkspaceLink = nil
        self.reviewRuntime.invalidateReviewSource()
        self.clearCloudCredentialRecoveryState()
        Analytics.reset()
        #if !targetEnvironment(macCatalyst)
        self.clearLastReportedWidgetPlacementForCloudIdentityReset()
        #endif
        ProductAnalyticsPreference.clearIdentityBindingForCloudIdentityReset(userDefaults: self.userDefaults)
        self.applyStoredProductAnalyticsPreference()
        self.clearProductAnalyticsPushFailureReportsForCloudIdentityReset()
        self.clearPendingGuestUpgradeStateAndUnblockMutations()
        if override == nil {
            self.userDefaults.removeObject(forKey: pendingCloudServerBootstrapUserDefaultsKey)
        } else {
            self.userDefaults.set(true, forKey: pendingCloudServerBootstrapUserDefaultsKey)
        }
        self.clearCustomGuestWorkspacePause()
        self.syncStatus = .idle
        self.lastSuccessfulCloudSyncAt = nil
        self.globalErrorMessage = ""
        do {
            try self.reload()
        } catch {
            self.reloadCachedAccountPreferencesForCurrentIdentity()
            self.reloadCachedCloudEntitlementForCurrentIdentity()
            self.reloadFeedbackPromptStateForCurrentIdentity()
            throw error
        }
    }
}
