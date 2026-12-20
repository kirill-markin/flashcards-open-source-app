import Foundation
import UserNotifications

@MainActor
extension FlashcardsStore {
    /**
     This reset is the boundary that intentionally breaks identity continuity
     across logout and account deletion. The next guest cloud restore creates a
     brand new server-side guest session with a new guest user/workspace, so we
     never try to merge a future guest account into another linked account as if
     it were the same pre-reset guest identity.

     The recreated workspace starts with the onboarding demo card, seeded
     before the reload so the next screen already shows it.
     */
    func resetLocalStateForCloudIdentityChange() throws {
        let database = try self.clearLocalStateForCloudIdentityChange(reset: .explicitErase)
        database.seedOnboardingDemoCardAfterCloudIdentityResetReportingFailure()
        try self.reloadAfterCloudIdentityReset()
    }

    func resetForAccountReplacement() throws {
        let database = try self.clearLocalStateForCloudIdentityChange(reset: .accountReplacement)
        database.seedOnboardingDemoCardAfterCloudIdentityResetReportingFailure()
        try self.reloadAfterCloudIdentityReset()
    }

    func resetAfterInvalidCredentials() throws {
        self.cloudNativeSignIn.resetPendingSignIn()
        do {
            try self.resetForAccountReplacement()
        } catch {
            // A rejected replacement must not leave the mismatched bearer active for sync.
            self.cloudRuntime.cancelForWorkspaceSwitch()
            self.cloudRuntime.disconnectSession()
            if let settings = self.cloudSettings, settings.cloudState == .linked,
               try self.database?.workspaceSettingsStore.loadCloudSettings().installationId == settings.installationId {
                try self.markCloudCredentialRecoveryRequired(
                    reason: .linkedCredentialsMissing, cloudSettings: settings,
                    configuration: self.currentCloudServiceConfiguration(), detectedAt: Date()
                )
            }
            throw error
        }
    }

    /// The same reset without the onboarding demo card: every UI-test launch scenario builds its own
    /// starting content on top of an empty workspace.
    func resetLocalStateForUITestLaunch() throws {
        self.cloudNativeSignIn.resetPendingSignIn()
        try self.cloudNativeSignIn.forgetRememberedHint()
        self.eraseStylePreviewForCurrentIdentity()
        _ = try self.clearLocalStateForCloudIdentityChange(reset: .explicitErase)
        try self.reloadAfterCloudIdentityReset()
    }

    private enum IdentityReset {
        case explicitErase
        case accountReplacement
    }

    // Snapshot the Keychain records before clearing them. A partial delete or failed
    // SQLite commit must leave the previous account usable on the original server.
    func withRecoverableCredentialClear(_ transition: (() throws -> Void) throws -> Void) throws {
        let resetConsent = try self.prepareAIConsentIdentityReset()
        let guestStore = self.dependencies.guestCredentialStore
        var credentials: StoredCloudCredentials?
        let guest = try guestStore.loadGuestSession()
        let creationKey = try guestStore.loadGuestSessionCreationIdempotencyKey()
        let analyticsToken = try guestStore.loadAnalyticsOnlyGuestToken()
        var clearing = false
        do {
            try transition {
                credentials = try self.cloudRuntime.takeCredentialsForReset()
                clearing = true
                try guestStore.clearGuestSession()
            }
            resetConsent()
        } catch {
            let failure = error
            if clearing {
                do {
                    if let credentials { try self.cloudRuntime.saveCredentials(credentials: credentials) }
                    if let guest { try guestStore.saveGuestSession(session: guest) }
                    if let creationKey { try guestStore.saveGuestSessionCreationIdempotencyKey(idempotencyKey: creationKey) }
                    if let analyticsToken { try guestStore.saveAnalyticsOnlyGuestToken(guestToken: analyticsToken) }
                } catch {
                    throw LocalStoreError.validation("Identity change failed: \(failure.localizedDescription). Credential restoration failed: \(error.localizedDescription)")
                }
            }
            throw failure
        }
    }

    private func clearLocalStateForCloudIdentityChange(reset: IdentityReset) throws -> LocalDatabase {
        let database = try requireLocalDatabase(database: self.database)
        let previousStrictReminderNotificationScope = storedStrictReminderNotificationScope(userDefaults: self.userDefaults)
        if reset == .accountReplacement {
            try self.withRecoverableCredentialClear { clear in
                try database.core.resetForAccountDeletion(validate: {
                    let settings = try database.workspaceSettingsStore.loadCloudSettings()
                    guard settings.installationId == self.cloudSettings?.installationId,
                          settings.cloudState == self.cloudSettings?.cloudState,
                          settings.linkedUserId == self.cloudSettings?.linkedUserId else {
                        throw CancellationError()
                    }
                    try database.requireStudyWorkSynced()
                }, clearIdentity: clear)
            }
        }
        self.preservedGuestWorkspaceLink = nil
        Analytics.reset()
        self.restoreSurfaceForPromptsClosedByCloudIdentityReset()
        if reset == .explicitErase {
            let resetConsent = try self.prepareAIConsentIdentityReset()
            resetConsent()
        }
        self.reviewRuntime.cancelForAccountDeletion()
        self.cloudRuntime.cancelForAccountDeletion()
        let previousStrictRemindersReconciliationTask = self.cancelStrictRemindersReconciliation()
        if reset == .explicitErase {
            try self.cloudRuntime.clearCredentials()
            self.hasReportedPendingSignOut = false
            try self.dependencies.guestCredentialStore.clearGuestSession()
            self.resetOwnOpenAIKeyForCloudIdentityReset()
            try database.resetForAccountDeletion()
        } else {
            self.hasReportedPendingSignOut = false
            self.resetOwnOpenAIKeyForCloudIdentityReset()
        }
        #if !targetEnvironment(macCatalyst)
        self.deleteWidgetSnapshotForCloudIdentityReset()
        self.clearLastReportedWidgetPlacementForCloudIdentityReset()
        #endif
        let nextStrictReminderNotificationScope = rotateStrictReminderNotificationScope(
            userDefaults: self.userDefaults
        )
        self.invalidateAppNotificationPresentationOwnership(
            strictReminderScope: nextStrictReminderNotificationScope
        )
        clearPendingAppNotificationTap(userDefaults: self.userDefaults)
        self.removeStrictReminderNotificationsForCloudIdentityReset(
            previousNotificationScope: previousStrictReminderNotificationScope,
            previousReconciliationTask: previousStrictRemindersReconciliationTask
        )
        clearStoredReviewFilters(userDefaults: self.userDefaults)
        clearStoredStrictReminders(userDefaults: self.userDefaults)
        self.userDefaults.removeObject(forKey: reviewNotificationLastActiveAtUserDefaultsKey)
        self.userDefaults.removeObject(forKey: accountDeletionPendingUserDefaultsKey)
        self.userDefaults.removeObject(forKey: aiChatExternalProviderConsentUserDefaultsKey)
        self.clearGuestSignInAfterReviewPromptState()
        self.clearFeedbackPromptState()
        self.clearPaywallStateForCloudIdentityReset()
        self.resetAccountPreferencesForCloudIdentityReset()
        self.resetCloudEntitlementForCloudIdentityReset()
        self.aiUsageSnapshot = nil
        self.cachedAIChatStore?.clearLocalHistory()
        clearStoredAIChatHistories(userDefaults: self.userDefaults)
        self.reviewRuntime = ReviewQueueRuntime(
            reviewSeedQueueSize: reviewSeedQueueSize,
            reviewQueueReplenishmentThreshold: reviewQueueReplenishmentThreshold
        )
        self.applyReviewPublishedState(
            reviewState: ReviewQueueRuntime.makeInitialPublishedState(selectedReviewFilter: .allCards)
        )
        self.isReviewNotificationPrePromptPresented = false
        self.accountDeletionState = .hidden
        self.accountDeletionSuccessMessage = nil
        self.cloudSyncFastPollingUntil = nil
        self.pendingReviewCardIds = []
        self.reviewSubmissionFailure = nil
        self.isAccountDeletionRunning = false
        self.clearTransientBanners()
        self.lastSuccessfulCloudSyncAt = nil
        self.syncStatus = .idle
        self.globalErrorMessage = ""
        self.clearPendingGuestUpgradeStateAndUnblockMutations()
        return database
    }

    private func reloadAfterCloudIdentityReset() throws {
        try self.reload()
        self.clearCloudCredentialRecoveryState()
        self.clearCustomGuestWorkspacePause()
    }

    /**
     * Hands the surface back for whichever of our two in-app prompts this reset is about to close.
     *
     * The reset closes them by writing their presentation state directly, which reports no
     * `prompt_answered` — nobody answered one — but also bypasses SwiftUI's binding write-back, so
     * neither prompt's own restore runs, and `Analytics.reset` rotates the identity without touching
     * the surface tracker. Left undone the tracker keeps naming a prompt that is gone: the next
     * `permission_prompt_answered` would carry it, and the person's genuine next arrival on the tab
     * underneath would be swallowed by the dedupe.
     *
     * Placed after `Analytics.reset` on purpose. The person is on that tab now, under the identity
     * this reset just started, and that is the only identity the report can honestly carry.
     */
    private func restoreSurfaceForPromptsClosedByCloudIdentityReset() {
        let landingSurface = self.currentVisibleAnalyticsSurface
        if self.isReviewNotificationPrePromptPresented {
            Analytics.trackScreenViewedOnDismiss(
                of: .notificationsPrePrompt,
                restoring: landingSurface
            )
        }
        if self.isGuestSignInAfterReviewPromptPresented {
            Analytics.trackScreenViewedOnDismiss(
                of: .signInAfterReviewPrompt,
                restoring: landingSurface
            )
        }
    }

    private func removeStrictReminderNotificationsForCloudIdentityReset(
        previousNotificationScope: String?,
        previousReconciliationTask: Task<Void, Never>
    ) {
        Task { @MainActor in
            await previousReconciliationTask.value
            await removePendingAndDeliveredStrictReminders(
                center: UNUserNotificationCenter.current(),
                removalScope: previousNotificationScope
            )
        }
    }

    func resetLocalStateIfLinkedUserDiffers(nextUserId: String) throws {
        guard self.cloudSettings?.cloudState == .linked else {
            return
        }

        guard let linkedUserId = self.cloudSettings?.linkedUserId, linkedUserId.isEmpty == false else {
            return
        }

        if linkedUserId != nextUserId {
            try self.throwIfLinkedWorkspaceUnavailableRecoveryRequired()
            // Only this switch carries a completed onboarding to the next account; the shared reset
            // also serves logout and account deletion, which must not. The carry is best-effort: an
            // onboarding storage failure is reported and never blocks the sign-in. Nothing may suspend
            // between this read and the reset, which also cancels any stale push to the departing account.
            let carriesOnboardingCompletion: Bool
            do {
                let departingOnboarding = try requireLocalDatabase(database: self.database).loadFirstReviewOnboarding()
                carriesOnboardingCompletion = departingOnboarding.isKnown && departingOnboarding.completed
            } catch {
                self.captureAccountPreferencesSilentFailure(
                    error: error, action: "first_review_onboarding_carry", stage: "local_read"
                )
                carriesOnboardingCompletion = false
            }
            try self.resetForAccountReplacement()
            if carriesOnboardingCompletion {
                do {
                    try requireLocalDatabase(database: self.database).seedCarriedFirstReviewOnboardingCompletion()
                } catch {
                    self.captureAccountPreferencesSilentFailure(
                        error: error, action: "first_review_onboarding_carry", stage: "local_write"
                    )
                }
                self.reloadFirstReviewOnboardingReportingFailure()
            }
        }
    }

    func loadGuestSessionForCurrentConfiguration() throws -> StoredGuestCloudSession? {
        try self.guestSessionForCurrentConfiguration(
            storedGuestSession: self.dependencies.guestCredentialStore.loadGuestSession()
        )
    }

    private func guestSessionForCurrentConfiguration(
        storedGuestSession: StoredGuestCloudSession?
    ) throws -> StoredGuestCloudSession? {
        guard let storedGuestSession else {
            return nil
        }

        let configuration = try self.currentCloudServiceConfiguration()
        if storedGuestSession.apiBaseUrl != configuration.apiBaseUrl
            || storedGuestSession.configurationMode != configuration.mode {
            try self.dependencies.guestCredentialStore.clearGuestSession()
            return nil
        }

        return storedGuestSession
    }

    /**
     * The stored guest session, but only when this install has adopted it as its cloud session.
     *
     * A credential minted to authenticate analytics is not a cloud session: it must never restore
     * guest cloud state, migrate the local workspace or start a sync. `loadOrCreateGuestCloudSession`
     * adopts that same credential when the person opts into AI chat, feedback or cloud sync, so an
     * install still only ever has one guest identity.
     */
    func reconcileDiscoveredCloudGuestSession(
        discovery: GuestCloudSessionDiscovery
    ) throws -> StoredGuestCloudSession? {
        let guestStore = self.dependencies.guestCredentialStore
        let storedSession = try guestStore.resolveGuestSession(record: discovery.record)
        let usableSession = try self.guestSessionForCurrentConfiguration(storedGuestSession: storedSession)
        // Server mismatch removes the whole sidecar, including the creation key.
        var sidecar = storedSession != nil && usableSession == nil ? .success(nil) : discovery.sidecar
        let session: StoredGuestCloudSession?
        if let usableSession {
            session = usableSession
        } else {
            session = try self.restoreStoredGuestSessionFromActiveSession()
            if session != nil, (try? guestStore.clearAnalyticsOnlyGuestToken(sidecar: sidecar.get())) != nil {
                sidecar = .success(nil)
            }
        }

        guard let session else {
            try? guestStore.clearAnalyticsOnlyGuestToken(sidecar: sidecar.get())
            return nil
        }
        if self.cloudSettings?.cloudState == .guest {
            return session
        }
        // An unreadable marker cannot authorize adopting a credential for cloud sync.
        guard case .success(let storedSidecar) = sidecar else {
            return nil
        }
        guard let analyticsOnlyToken = storedSidecar?.analyticsOnlyGuestToken else {
            return session
        }
        guard analyticsOnlyToken != session.guestToken else {
            return nil
        }
        try? guestStore.clearAnalyticsOnlyGuestToken(sidecar: storedSidecar)
        return session
    }

    /// The stored guest session when this install created it to authenticate analytics and has not
    /// adopted it as its cloud session. Such a credential owns nothing, which is what makes it safe to
    /// hand to the identity link route instead of the guest upgrade flow.
    func loadAnalyticsOnlyGuestSessionForCurrentConfiguration() throws -> StoredGuestCloudSession? {
        guard let storedGuestSession = try self.loadGuestSessionForCurrentConfiguration() else {
            return nil
        }
        guard try self.isAnalyticsOnlyGuestSession(storedGuestSession: storedGuestSession) else {
            return nil
        }

        return storedGuestSession
    }

    /**
     * Whether the stored guest session is the analytics-only credential, sweeping the marker whenever
     * it names something else.
     *
     * The marker is authoritative only by value: this answers `true` only for the exact token the
     * session record holds. Every guest token the server hands out is freshly random, on a first
     * create and on an idempotency-key rotation alike, so a marker that outlives its session names a
     * value nothing will ever hold again. That is what makes a diverged marker harmless — it
     * mismatches, answers `false`, and is swept right here.
     *
     * The marker and the session record are two Keychain items, so they do diverge: a session record
     * written straight from an active cloud session, a clear that removed only one of the two, or a
     * failed write between them. The sweeps that follow such a divergence — here, in
     * `reconcileDiscoveredCloudGuestSession`, in `clearGuestSessionIfNeeded`, in
     * `createAndStoreGuestCloudSession`'s rollback and in
     * `loadUsableGuestSessionForCurrentConfiguration` — are opportunistic hygiene that stop the
     * sidecar carrying a dead token. They are best-effort because no answer depends on them.
     *
     * Do not replace the value comparison with a presence check. Presence is what would let a stale
     * marker capture the next credential, and it is what would turn those hygiene sweeps into
     * load-bearing steps that must not be skipped. The one sweep that is load-bearing today is the
     * fatal clear in `loadOrCreateGuestCloudSession`, and it is load-bearing precisely because the
     * marker there names the very token being adopted, so the two values do match.
     */
    private func isAnalyticsOnlyGuestSession(storedGuestSession: StoredGuestCloudSession) throws -> Bool {
        guard let analyticsOnlyGuestToken = try self.dependencies.guestCredentialStore.loadAnalyticsOnlyGuestToken() else {
            return false
        }
        guard analyticsOnlyGuestToken == storedGuestSession.guestToken else {
            try? self.dependencies.guestCredentialStore.clearAnalyticsOnlyGuestToken()
            return false
        }

        return true
    }

    private func loadAuthenticatedCloudAccountSnapshot(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration
    ) async throws -> CloudAccountSnapshot {
        try await self.cloudRuntime.fetchCloudAccount(
            verifiedContext: CloudVerifiedAuthContext(
                apiBaseUrl: configuration.apiBaseUrl,
                credentials: credentials
            )
        )
    }

    func isAuthenticatedSilentRestoreEligible(
        configuration: CloudServiceConfiguration,
        hasStoredCredentials: Bool,
        hasStoredGuestSession: Bool
    ) throws -> Bool {
        guard configuration.mode == .official else {
            return false
        }
        guard hasStoredCredentials else {
            return false
        }
        guard hasStoredGuestSession == false else {
            return false
        }
        guard self.cloudSettings?.cloudState == .disconnected || self.cloudSettings?.cloudState == .linkingReady else {
            return false
        }

        let database = try requireLocalDatabase(database: self.database)
        return try database.isSafeForAuthenticatedSilentRestore()
    }

    private func selectedWorkspaceForAuthenticatedSilentRestore(
        account: CloudAccountSnapshot
    ) throws -> CloudWorkspaceSummary {
        guard let selectedWorkspace = account.workspaces.first(where: { workspace in
            workspace.isSelected
        }) else {
            throw LocalStoreError.validation("Authenticated cloud account is missing a selected workspace")
        }

        return selectedWorkspace
    }

    private func performAuthenticatedSilentRestore(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        trigger: CloudSyncTrigger
    ) async throws {
        let account = try await self.loadAuthenticatedCloudAccountSnapshot(
            credentials: credentials,
            configuration: configuration
        )
        let selectedWorkspace = try self.selectedWorkspaceForAuthenticatedSilentRestore(account: account)

        do {
            defer {
                self.applyCloudAccountPreferences(account: account)
            }

            try await self.finishCloudLink(
                linkedSession: CloudLinkedSession(
                    userId: account.userId,
                    workspaceId: selectedWorkspace.workspaceId,
                    email: account.email,
                    configurationMode: configuration.mode,
                    apiBaseUrl: configuration.apiBaseUrl,
                    authorization: .bearer(credentials.idToken)
                ),
                trigger: trigger
            )
        }
        // This install has just become `linked` without passing through sign-in. The startup call has
        // already returned, because the state was still `disconnected` when it ran, so without this
        // the claim would wait a whole cold start. Started, never awaited, exactly as at sign-in.
        self.resumeAnalyticsGuestIdentityLinkIfNeeded()
    }

    func restoreAuthenticatedCloudSessionAfterReinstall(
        trigger: CloudSyncTrigger
    ) async throws {
        try await self.withStoredAuthenticatedCredentials { credentials, configuration in
            try await self.performAuthenticatedSilentRestore(
                credentials: credentials,
                configuration: configuration,
                trigger: trigger
            )
        }
    }

    func shouldResetLocalStateAfterAuthenticatedSilentRestoreFailure(error: Error) -> Bool {
        if self.cloudCredentialRecoveryState?.reason == .linkedWorkspaceUnavailable {
            return false
        }
        if error is URLError {
            return true
        }
        if error is CloudAuthError {
            return true
        }
        if error is CloudSyncError {
            return true
        }

        return false
    }

    /**
     Prevents stored credentials from silently restoring a different cloud
     account into local state that still belongs to the previous user.
     */
    @discardableResult
    private func resetLocalStateIfStoredCredentialsBelongToDifferentUser(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        validateContext: @MainActor () throws -> Void
    ) async throws -> Bool {
        guard self.cloudSettings?.cloudState == .linked else {
            return false
        }

        let authenticatedAccount = try await self.loadAuthenticatedCloudAccountSnapshot(
            credentials: credentials,
            configuration: configuration
        )
        try validateContext()
        guard let linkedUserId = self.cloudSettings?.linkedUserId, linkedUserId.isEmpty == false else {
            return false
        }

        if linkedUserId == authenticatedAccount.userId {
            self.applyCloudAccountPreferences(account: authenticatedAccount)
            return false
        }

        try self.throwIfLinkedWorkspaceUnavailableRecoveryRequired()
        try self.resetAfterInvalidCredentials()
        return true
    }

    func currentCloudServiceConfiguration() throws -> CloudServiceConfiguration {
        try loadCloudServiceConfiguration(
            bundle: .main,
            userDefaults: self.userDefaults,
            decoder: self.decoder
        )
    }

    func refreshCloudCredentials(forceRefresh: Bool) async throws -> StoredCloudCredentials {
        let configuration = try self.currentCloudServiceConfiguration()
        return try await self.cloudRuntime.refreshCloudCredentials(
            forceRefresh: forceRefresh,
            configuration: configuration,
            now: Date()
        )
    }

    func withStoredAuthenticatedCredentials<Result>(
        operation: @MainActor (StoredCloudCredentials, CloudServiceConfiguration) async throws -> Result
    ) async throws -> Result {
        try await self.withStoredAuthenticatedCredentials(validateContext: {}, operation: operation)
    }

    func withStoredAuthenticatedCredentials<Result>(
        validateContext: @MainActor () throws -> Void,
        operation: @MainActor (StoredCloudCredentials, CloudServiceConfiguration) async throws -> Result
    ) async throws -> Result {
        try validateContext()
        try self.throwIfCloudCredentialRecoveryRequired()
        let configuration = try self.currentCloudServiceConfiguration()
        let ownership = self.cloudRuntime.credentialOwnership(configuration: configuration)

        func validateCredentialContext() throws {
            try self.cloudRuntime.checkCredentialOwnership(ownership)
            try self.throwIfCloudCredentialRecoveryRequired()
            try validateContext()
        }

        func performOperation(forceRefresh: Bool) async throws -> Result {
            do {
                let credentials = try await self.cloudRuntime.refreshCloudCredentials(
                    forceRefresh: forceRefresh,
                    ownership: ownership,
                    now: Date(),
                    validateContext: validateCredentialContext
                )
                try validateCredentialContext()
                guard let credentials else {
                    if let cloudSettings = self.cloudSettings, cloudSettings.cloudState == .linked {
                        try self.markCloudCredentialRecoveryRequired(
                            reason: .linkedCredentialsMissing,
                            cloudSettings: cloudSettings,
                            configuration: configuration,
                            detectedAt: Date()
                        )
                        try self.throwIfCloudCredentialRecoveryRequired()
                    }
                    throw LocalStoreError.uninitialized("Cloud credentials are unavailable")
                }
                let result = try await operation(credentials, configuration)
                try validateContext()
                return result
            } catch {
                if self.isCloudCredentialRecoveryValidation(error) == false {
                    try validateCredentialContext()
                }
                throw error
            }
        }

        do {
            return try await performOperation(forceRefresh: false)
        } catch {
            guard self.isCloudAuthorizationError(technicalErrorPresentationSource(error: error)) else {
                throw error
            }
        }
        return try await performOperation(forceRefresh: true)
    }

    func restoreLinkedSessionFromCredentials(
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        trigger: CloudSyncTrigger,
        validateContext: @MainActor () throws -> Void,
        didChangeSyncGeneration: @MainActor (UUID) -> Void
    ) async throws {
        if try await self.resetLocalStateIfStoredCredentialsBelongToDifferentUser(
            credentials: credentials,
            configuration: configuration,
            validateContext: validateContext
        ) {
            return
        }

        try validateContext()
        let linkedSession = try self.cloudRuntime.storedLinkedSession(
            cloudSettings: self.cloudSettings,
            configuration: configuration,
            bearerToken: credentials.idToken
        )
        didChangeSyncGeneration(self.cloudRuntime.syncGeneration)
        if self.workspace?.workspaceId == linkedSession.workspaceId {
            try await self.performSameWorkspaceCloudRestore(linkedSession: linkedSession, trigger: trigger)
        } else {
            try await self.performActiveWorkspaceCloudRestore(
                linkedSession: linkedSession,
                trigger: trigger,
                didChangeSyncGeneration: didChangeSyncGeneration
            )
        }
        try validateContext()
        // The other silent restore into a linked session, for the same reason: whatever ran at startup
        // saw the state before this. Started, never awaited, and a no-op unless a claim is owed.
        self.resumeAnalyticsGuestIdentityLinkIfNeeded()
    }

    func clearGuestSessionIfNeeded() throws {
        guard try self.dependencies.guestCredentialStore.loadGuestSession() != nil else {
            // No session record to remove, but the analytics-only marker lives in its own Keychain
            // item and can outlive one. It is swept so the sidecar stops carrying a dead token, not
            // because it could name the next stored session: `isAnalyticsOnlyGuestSession` matches by
            // value and the token it names is gone for good. Best-effort for that reason, and because
            // this runs at the end of a completed cloud link, where credentials are already saved and
            // sync has already started, and no analytics bookkeeping question may fail a sign-in.
            try? self.dependencies.guestCredentialStore.clearAnalyticsOnlyGuestToken()
            return
        }

        try self.dependencies.guestCredentialStore.clearGuestSession()
    }

    /// Clears the stored guest session only while it is still the one named.
    ///
    /// The analytics identity claim suspends, and a logout during it resets local state and lets the
    /// next flush mint a fresh credential. Clearing whatever is stored when the claim finally returns
    /// would destroy that new identity, so the claim clears only the credential it actually linked.
    func clearGuestSessionIfStillStored(guestToken: String) throws {
        guard try self.dependencies.guestCredentialStore.loadGuestSession()?.guestToken == guestToken else {
            return
        }

        try self.dependencies.guestCredentialStore.clearGuestSession()
    }
}
