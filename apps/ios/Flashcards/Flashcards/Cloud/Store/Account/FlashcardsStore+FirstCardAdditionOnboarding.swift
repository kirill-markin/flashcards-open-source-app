import Foundation

@MainActor
extension FlashcardsStore {
    var canChangeFirstCardAdditionOnboarding: Bool {
        if self.canPersistAccountPreferences {
            return self.serverSupportsFirstCardAdditionOnboarding == true
        }
        return self.firstCardAdditionOnboardingCompleted != nil
    }

    func reloadFirstCardAdditionOnboardingReportingFailure() {
        do {
            let state = try requireLocalDatabase(database: self.database).loadFirstCardAdditionOnboarding()
            self.firstCardAdditionOnboardingCompleted = state.displayedCompletion
            self.serverSupportsFirstCardAdditionOnboarding = state.serverSupportsPreference
        } catch {
            self.firstCardAdditionOnboardingCompleted = nil
            self.serverSupportsFirstCardAdditionOnboarding = nil
            self.captureAccountPreferencesSilentFailure(
                error: error, action: "first_card_addition_onboarding_load", stage: "local_read"
            )
        }
    }

    func adoptServerFirstCardAdditionOnboarding(preferences: AccountPreferences, userId: String) {
        guard let snapshot = preferences.firstCardAdditionOnboardingSnapshot else { return }
        do {
            try requireLocalDatabase(database: self.database).adoptFirstCardAdditionOnboarding(
                preferences: preferences.firstCardAdditionOnboarding, userId: userId, snapshot: snapshot
            )
            self.reloadFirstCardAdditionOnboardingReportingFailure()
        } catch {
            self.captureAccountPreferencesSilentFailure(
                error: error, action: "first_card_addition_onboarding_adopt", stage: "local_write"
            )
        }
    }

    func refreshFirstCardAdditionOnboardingAfterCloudWrite(session: CloudLinkedSession) {
        guard self.matchesFirstCardAdditionOnboardingIdentity(session) else { return }
        do {
            let database = try requireLocalDatabase(database: self.database)
            _ = try database.loadFirstCardAdditionOnboarding()
            try database.recordFirstCardAdditionOnboardingRefresh(userId: session.userId)
            self.retryPendingFirstCardAdditionOnboardingRefresh(session: session)
        } catch {
            self.captureAccountPreferencesSilentFailure(
                error: error, action: "first_card_addition_onboarding_refresh", stage: "local_write"
            )
        }
    }

    func retryPendingFirstCardAdditionOnboardingRefresh(session: CloudLinkedSession) {
        guard !self.isCloudCredentialRecoveryRequired,
              self.matchesFirstCardAdditionOnboardingIdentity(session),
              let database = self.database,
              let installationId = self.cloudSettings?.installationId else { return }
        let serverRevision = self.cloudServerIdentityRevision
        Task { @MainActor in
            @MainActor func isCurrentIdentity() -> Bool {
                self.database === database && self.cloudSettings?.installationId == installationId
                    && self.cloudServerIdentityRevision == serverRevision
                    && self.matchesFirstCardAdditionOnboardingIdentity(session)
            }
            guard isCurrentIdentity(), self.isAccountPreferencesUpdateInFlight == false else { return }
            do {
                let state = try database.loadFirstCardAdditionOnboarding()
                guard state.ownerUserId == session.userId, state.hasPendingServerRead else { return }
                let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
                guard let currentSession = try await self.cloudSessionForAccountContextRefresh(),
                      isCurrentIdentity(), self.isAccountPreferencesUpdateInFlight == false,
                      currentSession.userId == session.userId,
                      currentSession.configurationMode == session.configurationMode,
                      currentSession.apiBaseUrl == session.apiBaseUrl else { return }
                let account = try await cloudSyncService.fetchCloudAccountContext(
                    apiBaseUrl: currentSession.apiBaseUrl,
                    authorizationHeader: currentSession.authorizationHeaderValue
                )
                guard isCurrentIdentity(), account.userId == session.userId else { return }
                self.adoptServerFirstCardAdditionOnboarding(preferences: account.preferences, userId: account.userId)
            } catch {
                if isCurrentIdentity(),
                   isRequestCancellationError(error: error) == false,
                   isSilentlyIgnorableNetworkTransportFailure(error: error) == false {
                    self.captureAccountPreferencesSilentFailure(
                        error: error, action: "first_card_addition_onboarding_refresh", stage: "reconciliation"
                    )
                }
            }
        }
    }

    private func matchesFirstCardAdditionOnboardingIdentity(_ session: CloudLinkedSession) -> Bool {
        self.canPersistAccountPreferences
            && self.cloudSettings?.linkedUserId == session.userId
            && self.accountPreferencesIdentityKey == "\(session.configurationMode.rawValue)|\(session.apiBaseUrl)|\(session.userId)"
    }
}
