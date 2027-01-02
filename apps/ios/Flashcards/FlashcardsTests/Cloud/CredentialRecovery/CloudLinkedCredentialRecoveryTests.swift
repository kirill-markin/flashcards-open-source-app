import Foundation
import XCTest
@testable import Flashcards

final class CloudLinkedCredentialRecoveryTests: CloudCredentialRecoveryTestCase {
    @MainActor
    func testLinkedMissingCredentialsPreservesLocalDataAndPersistsRecovery() async throws {
        let suiteName: String = "linked-credential-recovery-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        let savedCard: Card = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let outboxCountBefore: Int = try self.loadOutboxCount(database: database)
        let workspaceIdsBefore: [String] = try self.loadWorkspaceIds(database: database)
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: cloudSyncService
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }

        await store.syncCloudIfLinked(trigger: self.makeRecoverySyncTrigger())

        XCTAssertEqual(0, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertEqual(outboxCountBefore, try self.loadOutboxCount(database: database))
        XCTAssertEqual(workspaceIdsBefore, try self.loadWorkspaceIds(database: database))
        XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { card in
            card.cardId == savedCard.cardId
        })
        let cloudSettings: CloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        XCTAssertEqual(.linked, cloudSettings.cloudState)
        XCTAssertEqual(Optional("linked-user"), cloudSettings.linkedUserId)
        XCTAssertEqual(Optional(workspace.workspaceId), cloudSettings.activeWorkspaceId)

        let recoveryState: CloudCredentialRecoveryState = try XCTUnwrap(store.cloudCredentialRecoveryState)
        XCTAssertEqual(.linkedCredentialsMissing, recoveryState.reason)
        XCTAssertEqual(.linked, recoveryState.previousCloudState)
        XCTAssertEqual(Optional("linked-user"), recoveryState.linkedUserId)
        XCTAssertEqual(Optional(workspace.workspaceId), recoveryState.activeWorkspaceId)
        XCTAssertEqual(Optional("user@example.com"), recoveryState.linkedEmail)
        XCTAssertEqual(.custom, recoveryState.configurationMode)
        XCTAssertEqual("https://api.example.test/v1", recoveryState.apiBaseUrl)
        XCTAssertEqual(recoveryState, try self.loadPersistedRecoveryState(userDefaults: userDefaults, decoder: decoder))
        XCTAssertRecoveryPayloadHasNoSecrets(userDefaults: userDefaults, file: #filePath, line: #line)
        XCTAssertBlockedSyncStatus(
            store.syncStatus,
            expectedReason: .linkedCredentialsMissing,
            file: #filePath,
            line: #line
        )
    }

    @MainActor
    func testDirectAuthenticatedSessionMarksRecoveryWhenLinkedCredentialsMissing() async throws {
        let suiteName: String = "direct-auth-credential-recovery-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: GuestUpgradeDrainCloudSyncService()
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }

        do {
            _ = try await store.cloudSessionForAI()
            XCTFail("Expected missing linked credentials to block cloud session creation.")
        } catch let error as LocalStoreError {
            guard case .validation(let message) = error else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedCredentialsMissing), message)
        } catch {
            XCTFail("Unexpected error: \(Flashcards.errorMessage(error: error))")
        }

        let recoveryState: CloudCredentialRecoveryState = try XCTUnwrap(store.cloudCredentialRecoveryState)
        XCTAssertEqual(.linkedCredentialsMissing, recoveryState.reason)
        XCTAssertEqual(recoveryState, try self.loadPersistedRecoveryState(userDefaults: userDefaults, decoder: decoder))
        XCTAssertBlockedSyncStatus(
            store.syncStatus,
            expectedReason: .linkedCredentialsMissing,
            file: #filePath,
            line: #line
        )
    }

    @MainActor
    func testLinkedRecoveryRejectsDifferentAccountWithoutResettingLocalData() async throws {
        let suiteName: String = "linked-recovery-wrong-account-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        let savedCard: Card = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let outboxCountBefore: Int = try self.loadOutboxCount(database: database)
        let workspaceIdsBefore: [String] = try self.loadWorkspaceIds(database: database)
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let configuration: CloudServiceConfiguration = try makeCustomCloudServiceConfiguration(
            customOrigin: "https://example.test"
        )
        let credentials: StoredCloudCredentials = StoredCloudCredentials(
            refreshToken: "refresh-token",
            idToken: "id-token",
            idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        cloudSyncService.fetchCloudAccountHandler = { apiBaseUrl, bearerToken in
            XCTAssertEqual(configuration.apiBaseUrl, apiBaseUrl)
            XCTAssertEqual(credentials.idToken, bearerToken)
            return CloudAccountSnapshot(
                userId: "different-user",
                email: "other@example.com",
                workspaces: [
                    CloudWorkspaceSummary(
                        workspaceId: "different-workspace",
                        name: "Other",
                        createdAt: "2026-04-01T00:00:00.000Z",
                        isSelected: true
                    )
                ]
            )
        }
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: cloudSyncService
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }
        let cloudSettings: CloudSettings = try XCTUnwrap(store.cloudSettings)
        try store.markCloudCredentialRecoveryRequired(
            reason: .linkedWorkspaceUnavailable,
            cloudSettings: cloudSettings,
            configuration: configuration,
            detectedAt: Date(timeIntervalSince1970: 1_775_000_000)
        )

        do {
            _ = try await store.prepareCloudLink(
                verifiedContext: CloudVerifiedAuthContext(
                    apiBaseUrl: configuration.apiBaseUrl,
                    credentials: credentials
                )
            )
            XCTFail("Expected different linked account to be rejected during recovery.")
        } catch let error as LocalStoreError {
            guard case .validation(let message) = error else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryWrongLinkedAccountMessage(), message)
        } catch {
            XCTFail("Unexpected error: \(Flashcards.errorMessage(error: error))")
        }

        XCTAssertEqual(1, cloudSyncService.fetchCloudAccountCallCount)
        XCTAssertEqual(0, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertEqual(outboxCountBefore, try self.loadOutboxCount(database: database))
        XCTAssertEqual(workspaceIdsBefore, try self.loadWorkspaceIds(database: database))
        XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { card in
            card.cardId == savedCard.cardId
        })
        let cloudSettingsAfterRejectedLink: CloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        XCTAssertEqual(.linked, cloudSettingsAfterRejectedLink.cloudState)
        XCTAssertEqual(Optional("linked-user"), cloudSettingsAfterRejectedLink.linkedUserId)
        XCTAssertEqual(Optional(workspace.workspaceId), cloudSettingsAfterRejectedLink.activeWorkspaceId)
        let recoveryState: CloudCredentialRecoveryState = try XCTUnwrap(store.cloudCredentialRecoveryState)
        XCTAssertEqual(.linkedWorkspaceUnavailable, recoveryState.reason)
        XCTAssertEqual(Optional("linked-user"), recoveryState.linkedUserId)
        XCTAssertEqual(recoveryState, try self.loadPersistedRecoveryState(userDefaults: userDefaults, decoder: decoder))
        XCTAssertBlockedSyncStatus(
            store.syncStatus,
            expectedReason: .linkedWorkspaceUnavailable,
            file: #filePath,
            line: #line
        )
    }

    @MainActor
    func testLinkedRecoveryRestoresSameAccountAndWorkspace() async throws {
        try await self.checkLinkedRecovery(reason: .linkedWorkspaceUnavailable)
    }

    @MainActor
    func testRejectedRefreshPreservesUnsyncedCardThroughOfflineUseAndReconnection() async throws {
        try await self.checkLinkedRecovery(reason: .linkedCredentialsMissing)
    }

    @MainActor
    private func checkLinkedRecovery(reason: CloudCredentialRecoveryReason) async throws {
        let suiteName: String = "linked-recovery-same-account-workspace-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        // SQLite validates each study action against the app's current server.
        let configuration = try loadCloudServiceConfiguration()
        if let origin = configuration.customOrigin {
            try saveCloudServerOverride(
                override: CloudServerOverride(customOrigin: origin), userDefaults: userDefaults, encoder: encoder
            )
        }
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        let savedCard: Card = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let deck = try database.createDeck(
            workspaceId: workspace.workspaceId,
            input: DeckEditorInput(name: "Saved deck", filterDefinition: buildDeckFilterDefinition(tags: ["recovery"]))
        )
        let outboxCountBefore: Int = try self.loadOutboxCount(database: database)
        let workspaceIdsBefore: [String] = try self.loadWorkspaceIds(database: database)
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let credentials: StoredCloudCredentials = StoredCloudCredentials(
            refreshToken: "refresh-token",
            idToken: "id-token",
            idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        let expectedWorkspace: CloudWorkspaceSummary = CloudWorkspaceSummary(
            workspaceId: workspace.workspaceId,
            name: workspace.name,
            createdAt: workspace.createdAt,
            isSelected: true
        )
        try database.adoptFirstCardAdditionOnboarding(
            preferences: .legacy, userId: "linked-user", snapshot: database.beginFirstCardAdditionOnboardingSnapshot()
        )
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        cloudSyncService.fetchCloudAccountHandler = { apiBaseUrl, bearerToken in
            XCTAssertEqual(configuration.apiBaseUrl, apiBaseUrl)
            XCTAssertEqual(credentials.idToken, bearerToken)
            return CloudAccountSnapshot(
                userId: "linked-user",
                email: "user@example.com",
                workspaces: [expectedWorkspace]
            )
        }
        cloudSyncService.selectWorkspaceHandler = { apiBaseUrl, bearerToken, workspaceId in
            XCTAssertEqual(configuration.apiBaseUrl, apiBaseUrl)
            XCTAssertEqual(credentials.idToken, bearerToken)
            XCTAssertEqual(expectedWorkspace.workspaceId, workspaceId)
            return expectedWorkspace
        }
        let sessionConfiguration = URLSessionConfiguration.ephemeral
        sessionConfiguration.protocolClasses = [CloudSyncRunnerTestURLProtocol.self]
        let authSession = URLSession(configuration: sessionConfiguration)
        defer {
            authSession.invalidateAndCancel()
            CloudSyncRunnerTestURLProtocol.reset()
        }
        func makeStore() -> FlashcardsStore {
            self.makeRecoveryStore(
                userDefaults: userDefaults, encoder: encoder, decoder: decoder, database: database,
                credentialStore: credentialStore, guestCredentialStore: guestCredentialStore,
                guestCloudAuthService: GuestCloudAuthService(), cloudSyncService: cloudSyncService,
                authSession: authSession
            )
        }
        var store = makeStore()
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }
        let cloudSettings: CloudSettings = try XCTUnwrap(store.cloudSettings)
        var offlineCard: Card?
        if reason == .linkedCredentialsMissing {
            try credentialStore.saveCredentials(credentials: credentials)
            store.cloudRuntime.setActiveCloudSession(linkedSession: CloudLinkedSession(
                userId: "linked-user", workspaceId: workspace.workspaceId, email: "user@example.com",
                configurationMode: configuration.mode, apiBaseUrl: configuration.apiBaseUrl,
                authorization: .bearer(credentials.idToken)
            ))
            func refreshResponse(status: Int, body: String) {
                CloudSyncRunnerTestURLProtocol.requestHandler = { request in
                    let url = try XCTUnwrap(request.url)
                    XCTAssertEqual(url.path, "/api/refresh-token")
                    let response = try XCTUnwrap(HTTPURLResponse(
                        url: url, statusCode: status, httpVersion: nil, headerFields: nil
                    ))
                    return (response, Data(body.utf8))
                }
            }
            func unauthorizedSync() async throws {
                try await store.withAuthenticatedCloudSession { _ -> Void in
                    throw CloudSyncError.invalidResponse(
                        CloudApiErrorDetails(message: "Token expired", requestId: nil, code: "AUTH_UNAUTHORIZED", syncConflict: nil),
                        401
                    )
                }
            }

            refreshResponse(status: 200, body: #"{"ok":true,"idToken":"renewed","expiresIn":3600}"#)
            do {
                try await unauthorizedSync()
                XCTFail("Expected the repeated sync error to reach the caller")
            } catch let error as CloudSyncError {
                XCTAssertEqual(error.statusCode, 401)
            }
            XCTAssertEqual(try credentialStore.loadCredentials()?.idToken, "renewed")
            XCTAssertNil(store.cloudCredentialRecoveryState)
            XCTAssertEqual(try database.workspaceSettingsStore.loadCloudSettings(), cloudSettings)
            XCTAssertEqual(try self.loadOutboxCount(database: database), outboxCountBefore)

            refreshResponse(status: 401, body: #"{"error":"Sign in again.","code":"REFRESH_TOKEN_FAILED"}"#)
            do {
                try await unauthorizedSync()
                XCTFail("Expected the refresh rejection to reach the caller")
            } catch let error as CloudAuthError {
                XCTAssertEqual(error.statusCode, 401)
            }
            XCTAssertNil(try credentialStore.loadCredentials())
            XCTAssertEqual(try self.loadPersistedRecoveryState(userDefaults: userDefaults, decoder: decoder).linkedEmail, "user@example.com")
            XCTAssertEqual(store.presentedCredentialRecovery?.reason, reason)
            XCTAssertTrue(store.canStudyDuringCredentialRecovery)
            let filter = ReviewFilter.deck(deckId: deck.deckId)
            store.persistSelectedReviewFilter(reviewFilter: filter)
            store.shutdownForTests()
            store = makeStore()
            XCTAssertEqual(store.presentedCredentialRecovery?.reason, reason)
            try store.beginOfflineStudyDuringCredentialRecovery()
            await store.reviewRuntime.state.activeReviewLoadTask?.value
            await store.reviewRuntime.state.activeReviewCountsTask?.value
            XCTAssertEqual(store.selectedReviewFilter, filter)
            XCTAssertEqual(store.presentedReviewCard?.cardId, savedCard.cardId)
            XCTAssertEqual(store.displayedReviewDueCount, 1)
            XCTAssertNotNil(store.appliedReviewDueCutoff)
            XCTAssertNil(store.presentedCredentialRecovery)
            XCTAssertTrue(store.isCloudSyncBlocked)
            XCTAssertEqual(try self.loadOutboxCount(database: database), outboxCountBefore)
            XCTAssertEqual(try database.workspaceSettingsStore.loadCloudSettings(), cloudSettings)
            XCTAssertThrowsError(try store.validateCloudCredentialRecoveryUserBeforeIdentitySideEffects(
                userId: "different-user", email: "other@example.com", apiBaseUrl: configuration.apiBaseUrl
            ))
            try store.enqueueReviewSubmission(cardId: savedCard.cardId, rating: .good)
            await store.reviewRuntime.state.activeReviewProcessorTask?.value
            XCTAssertNil(store.reviewSubmissionFailure)
            XCTAssertEqual(try self.loadOutboxCount(database: database), outboxCountBefore + 1)
            XCTAssertEqual(0, cloudSyncService.runLinkedSyncCallCount)
            offlineCard = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
            store.beginCloudSignInAttempt(presentationContext: .standard(originSurface: .settings))
            XCTAssertNil(store.cloudSignInAttempt.credentialRecoveryPresentation)
        } else {
            try store.markCloudCredentialRecoveryRequired(
                reason: reason,
                cloudSettings: cloudSettings,
                configuration: configuration,
                detectedAt: Date(timeIntervalSince1970: 1_775_000_000)
            )
            XCTAssertFalse(store.canStudyDuringCredentialRecovery)
            store.beginCloudSignInAttempt(presentationContext: .credentialRecoveryGate)
        }

        let linkContext: CloudWorkspaceLinkContext = try await store.prepareCloudLink(
            verifiedContext: CloudVerifiedAuthContext(
                apiBaseUrl: configuration.apiBaseUrl,
                credentials: credentials
            )
        )
        XCTAssertNil(linkContext.guestUpgradeMode)
        XCTAssertEqual(.linkedCredentialRestore, linkContext.postAuthRecoveryRoute)
        XCTAssertEqual([expectedWorkspace], linkContext.workspaces)
        XCTAssertEqual(
            .autoLink(.existing(workspaceId: expectedWorkspace.workspaceId)),
            makeCloudWorkspacePostAuthRoute(linkContext: linkContext, pendingGuestUpgradeState: nil)
        )

        let reconciliation = offlineCard.map { _ in expectation(description: "Read onboarding after reconnect") }
        if let offlineCard, let reconciliation {
            cloudSyncService.runLinkedSyncHandler = { [weak store] session in
                let store = try XCTUnwrap(store)
                let generation = store.cloudRuntime.syncGeneration
                let acknowledged = [offlineCard.lastOperationId]
                try database.core.inTransaction {
                    try database.acknowledgeFirstCardAddition(operationIds: acknowledged, userId: session.userId)
                    try database.deleteOutboxEntries(operationIds: acknowledged)
                }
                XCTAssertTrue(try database.loadFirstCardAdditionOnboarding().needsServerReconciliation)
                do {
                    try await store.refreshCloudAccountContextIfActive()
                    XCTFail("Foreground refresh must not use the replacement session during recovery")
                } catch {
                    XCTAssertTrue(store.isCloudCredentialRecoveryValidation(error))
                }
                await store.syncCloudIfLinked(trigger: self.makeRecoverySyncTrigger())
                XCTAssertEqual(store.cloudRuntime.syncGeneration, generation)
                XCTAssertEqual(store.cloudRuntime.activeCloudSession(), session)
                return CloudSyncResult(
                    appliedPullChangeCount: 0, reviewScheduleImpactingPullChangeCount: 0,
                    changedEntityTypes: [], localIdRepairEntityTypes: [], acknowledgedOperationCount: 1,
                    acknowledgedReviewEventOperationCount: 0, acknowledgedReviewScheduleImpactingOperationCount: 0,
                    cleanedUpOperationCount: 0, cleanedUpReviewEventOperationCount: 0,
                    cleanedUpReviewScheduleImpactingOperationCount: 0, entitlement: nil
                )
            }
            cloudSyncService.fetchCloudAccountHandler = { [weak store] _, token in
                XCTAssertNil(try XCTUnwrap(store).cloudCredentialRecoveryState)
                XCTAssertEqual(token, credentials.idToken)
                var preferences = makeDefaultAccountPreferences()
                preferences.firstCardAdditionOnboardingSnapshot = try database.beginFirstCardAdditionOnboardingSnapshot()
                reconciliation.fulfill()
                return CloudAccountSnapshot(
                    userId: "linked-user", email: "user@example.com", workspaces: [expectedWorkspace], preferences: preferences
                )
            }
        }
        try await store.completeCloudLink(
            linkContext: linkContext,
            selection: .existing(workspaceId: expectedWorkspace.workspaceId)
        )

        if let reconciliation {
            await fulfillment(of: [reconciliation], timeout: 2)
            XCTAssertFalse(try database.loadFirstCardAdditionOnboarding().hasPendingServerRead)
        }
        XCTAssertEqual(offlineCard == nil ? 1 : 2, cloudSyncService.fetchCloudAccountCallCount)
        XCTAssertEqual(1, cloudSyncService.selectWorkspaceCallCount)
        XCTAssertEqual(0, cloudSyncService.createWorkspaceCallCount)
        XCTAssertEqual(1, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertNil(store.cloudCredentialRecoveryState)
        XCTAssertNil(userDefaults.data(forKey: cloudCredentialRecoveryStateUserDefaultsKey))
        XCTAssertEqual(credentials, try credentialStore.loadCredentials())
        let cloudSettingsAfterLink: CloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        XCTAssertEqual(.linked, cloudSettingsAfterLink.cloudState)
        XCTAssertEqual(Optional("linked-user"), cloudSettingsAfterLink.linkedUserId)
        XCTAssertEqual(Optional(workspace.workspaceId), cloudSettingsAfterLink.linkedWorkspaceId)
        XCTAssertEqual(Optional(workspace.workspaceId), cloudSettingsAfterLink.activeWorkspaceId)
        XCTAssertEqual(store.presentedCredentialRecovery?.reason, reason == .linkedCredentialsMissing ? nil : reason)
        store.endCloudSignInAttempt()
        XCTAssertNil(store.presentedCredentialRecovery)
        XCTAssertEqual(outboxCountBefore + (offlineCard == nil ? 0 : 1), try self.loadOutboxCount(database: database))
        if let offlineCard {
            let cards = try database.loadActiveCards(workspaceId: workspace.workspaceId)
            XCTAssertEqual(cards.first { $0.cardId == savedCard.cardId }?.reps, 1)
            XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { $0.cardId == offlineCard.cardId })
        }
        XCTAssertEqual(workspaceIdsBefore, try self.loadWorkspaceIds(database: database))
        XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { card in
            card.cardId == savedCard.cardId
        })
    }

    @MainActor
    func testDelayedAccountMismatchCannotAuthorizeSyncOrInvalidateReconnection() async throws {
        try await self.checkDelayedMismatch(delayed: .accountRefresh)
    }

    @MainActor
    func testDelayedSilentRestoreCannotConsumeReplacementSignIn() async throws {
        try await self.checkDelayedMismatch(delayed: .silentRestore)
    }

    private enum DelayedRequest { case accountRefresh, silentRestore }

    @MainActor
    private func checkDelayedMismatch(delayed: DelayedRequest) async throws {
        let suiteName = "delayed-account-ownership-\(UUID().uuidString)"
        let defaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder = JSONEncoder()
        let decoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"), userDefaults: defaults, encoder: encoder
        )
        let database = try self.makeDatabase()
        let workspace = try database.workspaceSettingsStore.loadWorkspace()
        let destination = CloudWorkspaceSummary(
            workspaceId: workspace.workspaceId, name: workspace.name, createdAt: workspace.createdAt, isSelected: true
        )
        try database.updateCloudSettings(
            cloudState: .linked, linkedUserId: "owner", linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId, linkedEmail: "owner@example.com"
        )
        _ = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let pending = try self.loadOutboxCount(database: database)
        try database.adoptFirstCardAdditionOnboarding(
            preferences: .legacy, userId: "owner", snapshot: database.beginFirstCardAdditionOnboardingSnapshot()
        )
        let credentials = self.makeCredentialStore(suiteName: suiteName, encoder: encoder, decoder: decoder)
        let guest = self.makeGuestCredentialStore(suiteName: suiteName, userDefaults: defaults, encoder: encoder, decoder: decoder)
        let service = GuestUpgradeDrainCloudSyncService()
        let store = self.makeRecoveryStore(
            userDefaults: defaults, encoder: encoder, decoder: decoder, database: database,
            credentialStore: credentials, guestCredentialStore: guest,
            guestCloudAuthService: GuestCloudAuthService(), cloudSyncService: service
        )
        defer {
            store.shutdownForTests()
            try? credentials.clearCredentials()
            try? guest.clearGuestSession()
            defaults.removePersistentDomain(forName: suiteName)
        }
        try credentials.saveCredentials(credentials: StoredCloudCredentials(
            refreshToken: "wrong-refresh", idToken: "wrong", idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        ))
        service.fetchCloudAccountHandler = { _, _ in throw URLError(.notConnectedToInternet) }
        do {
            _ = try await store.cloudSessionForAccountContextRefresh()
            XCTFail("Unverified credentials reached an account consumer")
        } catch let error as URLError {
            XCTAssertEqual(error.code, .notConnectedToInternet)
        }
        XCTAssertNil(store.cloudRuntime.activeCloudSession())
        XCTAssertNil(store.cloudCredentialRecoveryState)

        let started = expectation(description: "First account read is waiting")
        let delayedResponse = GuestUpgradeAsyncGate()
        let wrongAccount = CloudAccountSnapshot(userId: "other", email: "other@example.com", workspaces: [])
        service.fetchCloudAccountHandler = { _, token in
            XCTAssertEqual(token, "wrong")
            started.fulfill()
            await delayedResponse.wait()
            return wrongAccount
        }
        let trigger = self.makeRecoverySyncTrigger()
        let first = Task { @MainActor in
            switch delayed {
            case .accountRefresh:
                try await store.refreshCloudAccountContextIfActive()
            case .silentRestore:
                try await store.restoreCloudLinkFromStoredCredentials(trigger: trigger)
            }
        }
        await fulfillment(of: [started], timeout: 2)
        XCTAssertNil(store.cloudRuntime.activeCloudSession())
        service.fetchCloudAccountHandler = { _, _ in wrongAccount }
        switch delayed {
        case .accountRefresh:
            await store.syncCloudIfLinked(trigger: trigger)
        case .silentRestore:
            do {
                try await store.refreshCloudAccountContextIfActive()
                XCTFail("Expected the mismatched account to enter recovery")
            } catch {
                XCTAssertTrue(store.isCloudCredentialRecoveryValidation(error))
            }
        }
        XCTAssertTrue(service.runLinkedSyncAuthorizations.isEmpty)
        XCTAssertEqual(store.cloudCredentialRecoveryState?.reason, .linkedCredentialsMissing)
        XCTAssertEqual(try self.loadOutboxCount(database: database), pending)
        XCTAssertNil(try credentials.loadCredentials())

        let replacement = StoredCloudCredentials(
            refreshToken: "replacement-refresh", idToken: "replacement", idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        service.fetchCloudAccountHandler = { _, token in
            XCTAssertEqual(token, replacement.idToken)
            return CloudAccountSnapshot(userId: "owner", email: "owner@example.com", workspaces: [destination])
        }
        service.selectWorkspaceHandler = { _, _, _ in destination }
        let link = try await store.prepareCloudLink(verifiedContext: CloudVerifiedAuthContext(
            apiBaseUrl: store.currentCloudServiceConfiguration().apiBaseUrl, credentials: replacement
        ))
        let finished = expectation(description: "Replacement link completes before the stale response")
        let reconnect = Task { @MainActor in
            defer { finished.fulfill() }
            try await store.completeCloudLink(linkContext: link, selection: .existing(workspaceId: workspace.workspaceId))
        }
        await fulfillment(of: [finished], timeout: 2)
        let generation = store.cloudRuntime.syncGeneration
        await delayedResponse.open()
        try await reconnect.value
        do {
            try await first.value
            XCTFail("Expected stale account response to be cancelled")
        } catch is CancellationError {}
        XCTAssertEqual(store.cloudRuntime.syncGeneration, generation)
        XCTAssertEqual(store.cloudRuntime.activeCloudSession()?.authorization, .bearer(replacement.idToken))
        XCTAssertEqual(try self.loadOutboxCount(database: database), pending)
        XCTAssertNil(store.cloudCredentialRecoveryState)
        XCTAssertEqual(try credentials.loadCredentials(), replacement)
        XCTAssertEqual(service.runLinkedSyncAuthorizations, [.bearer(replacement.idToken)])
        let reads = service.fetchCloudAccountCallCount
        let warm = try await store.cloudSessionForAccountContextRefresh()
        XCTAssertEqual(warm?.authorization, .bearer(replacement.idToken))
        XCTAssertEqual(service.fetchCloudAccountCallCount, reads)
    }

    @MainActor
    func testSameWorkspaceCloudLinkRunsFreshSyncAfterCancelledActiveSync() async throws {
        let suiteName: String = "same-workspace-link-fresh-sync-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        let savedCard: Card = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let outboxCountBefore: Int = try self.loadOutboxCount(database: database)
        let workspaceIdsBefore: [String] = try self.loadWorkspaceIds(database: database)
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let configuration: CloudServiceConfiguration = try makeCustomCloudServiceConfiguration(
            customOrigin: "https://example.test"
        )
        let credentials: StoredCloudCredentials = StoredCloudCredentials(
            refreshToken: "refresh-token",
            idToken: "id-token",
            idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        let staleCredentials: StoredCloudCredentials = StoredCloudCredentials(
            refreshToken: "stale-refresh-token",
            idToken: "stale-id-token",
            idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        try credentialStore.saveCredentials(credentials: staleCredentials)
        let expectedWorkspace = CloudWorkspaceSummary(
            workspaceId: workspace.workspaceId,
            name: workspace.name,
            createdAt: workspace.createdAt,
            isSelected: true
        )
        let activeSyncStarted: XCTestExpectation = expectation(description: "active linked sync started")
        let freshRestoreSyncStarted: XCTestExpectation = expectation(description: "fresh restore sync started")
        let workspaceSelected: XCTestExpectation = expectation(description: "workspace selected")
        let allowActiveSyncCancellation = GuestUpgradeAsyncGate()
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        cloudSyncService.fetchCloudAccountHandler = { _, _ in
            CloudAccountSnapshot(userId: "linked-user", email: "user@example.com", workspaces: [expectedWorkspace])
        }
        var activeSyncSettled: Bool = false
        cloudSyncService.selectWorkspaceHandler = { apiBaseUrl, bearerToken, workspaceId in
            XCTAssertEqual(configuration.apiBaseUrl, apiBaseUrl)
            XCTAssertEqual(credentials.idToken, bearerToken)
            XCTAssertEqual(expectedWorkspace.workspaceId, workspaceId)
            workspaceSelected.fulfill()
            return expectedWorkspace
        }
        cloudSyncService.runLinkedSyncHandler = { _ in
            if cloudSyncService.runLinkedSyncCallCount == 1 {
                activeSyncStarted.fulfill()
                await allowActiveSyncCancellation.wait()
                activeSyncSettled = true
                throw CancellationError()
            }
            if cloudSyncService.runLinkedSyncCallCount == 2 {
                XCTAssertTrue(activeSyncSettled)
                freshRestoreSyncStarted.fulfill()
            }
            return .noChanges
        }
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: cloudSyncService
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }

        let staleLinkedSession = CloudLinkedSession(
            userId: "linked-user",
            workspaceId: workspace.workspaceId,
            email: "user@example.com",
            configurationMode: configuration.mode,
            apiBaseUrl: configuration.apiBaseUrl,
            authorization: .bearer("stale-id-token")
        )
        let activeSyncTask: Task<Void, Error> = Task { @MainActor in
            _ = try await store.runLinkedSync(linkedSession: staleLinkedSession)
        }
        await fulfillment(of: [activeSyncStarted], timeout: 2)

        let linkContext = CloudWorkspaceLinkContext(
            userId: "linked-user",
            email: "user@example.com",
            apiBaseUrl: configuration.apiBaseUrl,
            credentials: credentials,
            workspaces: [expectedWorkspace],
            preferences: makeDefaultAccountPreferences(),
            guestUpgradeMode: nil,
            demoOnlyDestinationWorkspaceId: nil,
            postAuthRecoveryRoute: .none
        )
        let completionTask: Task<Void, Error> = Task { @MainActor in
            try await store.completeCloudLink(
                linkContext: linkContext,
                selection: .existing(workspaceId: expectedWorkspace.workspaceId)
            )
        }
        await fulfillment(of: [workspaceSelected], timeout: 2)
        for _ in 0..<20 {
            if store.syncStatus == .syncing {
                break
            }
            await Task.yield()
        }

        XCTAssertEqual(.syncing, store.syncStatus)
        XCTAssertEqual([.bearer("stale-id-token")], cloudSyncService.runLinkedSyncAuthorizations)
        XCTAssertNotNil(store.cloudRuntime.state.activeCloudSyncTask)
        XCTAssertFalse(activeSyncSettled)
        await allowActiveSyncCancellation.open()
        do {
            try await activeSyncTask.value
            XCTFail("Expected the stale active sync to be cancelled.")
        } catch is CancellationError {
        } catch {
            XCTFail("Unexpected active sync error: \(Flashcards.errorMessage(error: error))")
        }
        await fulfillment(of: [freshRestoreSyncStarted], timeout: 2)
        try await completionTask.value

        XCTAssertEqual(1, cloudSyncService.selectWorkspaceCallCount)
        XCTAssertEqual(2, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertEqual(
            [.bearer("stale-id-token"), .bearer(credentials.idToken)],
            cloudSyncService.runLinkedSyncAuthorizations
        )
        XCTAssertNil(store.cloudCredentialRecoveryState)
        XCTAssertNil(userDefaults.data(forKey: cloudCredentialRecoveryStateUserDefaultsKey))
        XCTAssertEqual(credentials, try credentialStore.loadCredentials())
        XCTAssertEqual(outboxCountBefore, try self.loadOutboxCount(database: database))
        XCTAssertEqual(workspaceIdsBefore, try self.loadWorkspaceIds(database: database))
        XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { card in
            card.cardId == savedCard.cardId
        })
    }

    @MainActor
    func testLinkedRecoveryRejectsMissingExpectedWorkspaceBeforeWorkspaceSideEffects() async throws {
        let suiteName: String = "linked-recovery-missing-workspace-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        let savedCard: Card = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let outboxCountBefore: Int = try self.loadOutboxCount(database: database)
        let workspaceIdsBefore: [String] = try self.loadWorkspaceIds(database: database)
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let configuration: CloudServiceConfiguration = try makeCustomCloudServiceConfiguration(
            customOrigin: "https://example.test"
        )
        let credentials: StoredCloudCredentials = StoredCloudCredentials(
            refreshToken: "refresh-token",
            idToken: "id-token",
            idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        cloudSyncService.fetchCloudAccountHandler = { apiBaseUrl, bearerToken in
            XCTAssertEqual(configuration.apiBaseUrl, apiBaseUrl)
            XCTAssertEqual(credentials.idToken, bearerToken)
            return CloudAccountSnapshot(
                userId: "linked-user",
                email: "user@example.com",
                workspaces: [
                    CloudWorkspaceSummary(
                        workspaceId: "different-workspace",
                        name: "Other",
                        createdAt: "2026-04-01T00:00:00.000Z",
                        isSelected: true
                    )
                ]
            )
        }
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: cloudSyncService
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }
        let cloudSettings: CloudSettings = try XCTUnwrap(store.cloudSettings)
        try store.markCloudCredentialRecoveryRequired(
            reason: .linkedCredentialsMissing,
            cloudSettings: cloudSettings,
            configuration: configuration,
            detectedAt: Date(timeIntervalSince1970: 1_775_000_000)
        )

        do {
            _ = try await store.prepareCloudLink(
                verifiedContext: CloudVerifiedAuthContext(
                    apiBaseUrl: configuration.apiBaseUrl,
                    credentials: credentials
                )
            )
            XCTFail("Expected missing linked workspace to be rejected during recovery.")
        } catch let error as LocalStoreError {
            guard case .validation(let message) = error else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryWrongLinkedWorkspaceMessage(), message)
        } catch {
            XCTFail("Unexpected error: \(Flashcards.errorMessage(error: error))")
        }

        XCTAssertEqual(1, cloudSyncService.fetchCloudAccountCallCount)
        XCTAssertEqual(0, cloudSyncService.selectWorkspaceCallCount)
        XCTAssertEqual(0, cloudSyncService.createWorkspaceCallCount)
        XCTAssertEqual(0, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertEqual(outboxCountBefore, try self.loadOutboxCount(database: database))
        XCTAssertEqual(workspaceIdsBefore, try self.loadWorkspaceIds(database: database))
        XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { card in
            card.cardId == savedCard.cardId
        })
        XCTAssertNotNil(store.cloudCredentialRecoveryState)
        XCTAssertNotNil(userDefaults.data(forKey: cloudCredentialRecoveryStateUserDefaultsKey))
    }

    @MainActor
    func testLinkedRecoveryRejectsCreateNewWorkspaceBeforeSelectionSideEffect() async throws {
        let suiteName: String = "linked-recovery-wrong-workspace-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        let savedCard: Card = try self.saveRecoveryTestCard(database: database, workspaceId: workspace.workspaceId)
        let outboxCountBefore: Int = try self.loadOutboxCount(database: database)
        let workspaceIdsBefore: [String] = try self.loadWorkspaceIds(database: database)
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let configuration: CloudServiceConfiguration = try makeCustomCloudServiceConfiguration(
            customOrigin: "https://example.test"
        )
        let credentials: StoredCloudCredentials = StoredCloudCredentials(
            refreshToken: "refresh-token",
            idToken: "id-token",
            idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
        )
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: cloudSyncService
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }
        let cloudSettings: CloudSettings = try XCTUnwrap(store.cloudSettings)
        try store.markCloudCredentialRecoveryRequired(
            reason: .linkedCredentialsMissing,
            cloudSettings: cloudSettings,
            configuration: configuration,
            detectedAt: Date(timeIntervalSince1970: 1_775_000_000)
        )
        let linkContext = CloudWorkspaceLinkContext(
            userId: "linked-user",
            email: "user@example.com",
            apiBaseUrl: configuration.apiBaseUrl,
            credentials: credentials,
            workspaces: [
                CloudWorkspaceSummary(
                    workspaceId: "different-workspace",
                    name: "Other",
                    createdAt: "2026-04-01T00:00:00.000Z",
                    isSelected: true
                )
            ],
            preferences: makeDefaultAccountPreferences(),
            guestUpgradeMode: nil,
            demoOnlyDestinationWorkspaceId: nil,
            postAuthRecoveryRoute: .linkedCredentialRestore
        )

        do {
            try await store.completeCloudLink(
                linkContext: linkContext,
                selection: .createNew
            )
            XCTFail("Expected new linked workspace to be rejected during recovery.")
        } catch let error as LocalStoreError {
            guard case .validation(let message) = error else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryWrongLinkedWorkspaceMessage(), message)
        } catch {
            XCTFail("Unexpected error: \(Flashcards.errorMessage(error: error))")
        }

        XCTAssertEqual(0, cloudSyncService.selectWorkspaceCallCount)
        XCTAssertEqual(0, cloudSyncService.createWorkspaceCallCount)
        XCTAssertEqual(0, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertEqual(outboxCountBefore, try self.loadOutboxCount(database: database))
        XCTAssertEqual(workspaceIdsBefore, try self.loadWorkspaceIds(database: database))
        XCTAssertTrue(try database.loadActiveCards(workspaceId: workspace.workspaceId).contains { card in
            card.cardId == savedCard.cardId
        })
        XCTAssertNotNil(store.cloudCredentialRecoveryState)
        XCTAssertNotNil(userDefaults.data(forKey: cloudCredentialRecoveryStateUserDefaultsKey))
        XCTAssertBlockedSyncStatus(
            store.syncStatus,
            expectedReason: .linkedCredentialsMissing,
            file: #filePath,
            line: #line
        )
    }

    @MainActor
    func testLinkedRecoveryUsesEmailFallbackAndFailsClosedForWrongServer() throws {
        let suiteName: String = "linked-recovery-email-fallback-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: nil,
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let configuration: CloudServiceConfiguration = try makeCustomCloudServiceConfiguration(
            customOrigin: "https://example.test"
        )
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: GuestUpgradeDrainCloudSyncService()
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }
        let cloudSettings: CloudSettings = try XCTUnwrap(store.cloudSettings)
        try store.markCloudCredentialRecoveryRequired(
            reason: .linkedCredentialsMissing,
            cloudSettings: cloudSettings,
            configuration: configuration,
            detectedAt: Date(timeIntervalSince1970: 1_775_000_000)
        )

        XCTAssertNoThrow(try store.validateCloudCredentialRecoveryUserBeforeIdentitySideEffects(
            userId: "new-linked-user-id",
            email: "USER@example.com",
            apiBaseUrl: configuration.apiBaseUrl
        ))
        XCTAssertThrowsError(try store.validateCloudCredentialRecoveryUserBeforeIdentitySideEffects(
            userId: "new-linked-user-id",
            email: "other@example.com",
            apiBaseUrl: configuration.apiBaseUrl
        )) { error in
            guard let localStoreError = error as? LocalStoreError,
                case .validation(let message) = localStoreError else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryWrongLinkedAccountMessage(), message)
        }
        XCTAssertThrowsError(try store.validateCloudCredentialRecoveryUserBeforeIdentitySideEffects(
            userId: "new-linked-user-id",
            email: "user@example.com",
            apiBaseUrl: "https://api.other.test/v1"
        )) { error in
            guard let localStoreError = error as? LocalStoreError,
                case .validation(let message) = localStoreError else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryWrongLinkedAccountMessage(), message)
        }
    }

    @MainActor
    func testActiveRecoveryBlocksDirectCredentialUseAndLinkedSync() async throws {
        let suiteName: String = "active-recovery-blocks-direct-paths-\(UUID().uuidString)"
        let userDefaults: UserDefaults = try XCTUnwrap(UserDefaults(suiteName: suiteName))
        let encoder: JSONEncoder = JSONEncoder()
        let decoder: JSONDecoder = JSONDecoder()
        try saveCloudServerOverride(
            override: CloudServerOverride(customOrigin: "https://example.test"),
            userDefaults: userDefaults,
            encoder: encoder
        )
        let database: LocalDatabase = try self.makeDatabase()
        let workspace: Workspace = try database.workspaceSettingsStore.loadWorkspace()
        try database.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: "linked-user",
            linkedWorkspaceId: workspace.workspaceId,
            activeWorkspaceId: workspace.workspaceId,
            linkedEmail: "user@example.com"
        )
        let credentialStore: CloudCredentialStore = self.makeCredentialStore(
            suiteName: suiteName,
            encoder: encoder,
            decoder: decoder
        )
        try credentialStore.saveCredentials(
            credentials: StoredCloudCredentials(
                refreshToken: "refresh-token",
                idToken: "id-token",
                idTokenExpiresAt: "2099-01-01T00:00:00.000Z"
            )
        )
        let guestCredentialStore: GuestCloudCredentialStore = self.makeGuestCredentialStore(
            suiteName: suiteName,
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder
        )
        let cloudSyncService: GuestUpgradeDrainCloudSyncService = GuestUpgradeDrainCloudSyncService()
        let store: FlashcardsStore = self.makeRecoveryStore(
            userDefaults: userDefaults,
            encoder: encoder,
            decoder: decoder,
            database: database,
            credentialStore: credentialStore,
            guestCredentialStore: guestCredentialStore,
            guestCloudAuthService: GuestCloudAuthService(),
            cloudSyncService: cloudSyncService
        )
        defer {
            store.shutdownForTests()
            try? credentialStore.clearCredentials()
            try? guestCredentialStore.clearGuestSession()
            userDefaults.removePersistentDomain(forName: suiteName)
        }
        let configuration: CloudServiceConfiguration = try makeCustomCloudServiceConfiguration(
            customOrigin: "https://example.test"
        )
        let cloudSettings: CloudSettings = try XCTUnwrap(store.cloudSettings)
        try store.markCloudCredentialRecoveryRequired(
            reason: .linkedCredentialsMissing,
            cloudSettings: cloudSettings,
            configuration: configuration,
            detectedAt: Date(timeIntervalSince1970: 1_775_000_000)
        )

        try store.beginOfflineStudyDuringCredentialRecovery()
        _ = try database.createDeck(
            workspaceId: workspace.workspaceId,
            input: DeckEditorInput(name: "Offline", filterDefinition: buildDeckFilterDefinition(tags: ["offline"]))
        )
        let pending = try self.loadOutboxCount(database: database)
        XCTAssertGreaterThan(pending, 0)
        XCTAssertTrue(try database.prepareCloudServerDisconnect().checkpoints.isEmpty)
        do {
            try await store.resetToOfficialCloudServer()
            XCTFail("Server reset must preserve the linked owner during recovery")
        } catch {
            XCTAssertTrue(store.isCloudCredentialRecoveryValidation(error))
        }
        XCTAssertEqual(try database.workspaceSettingsStore.loadCloudSettings(), cloudSettings)
        XCTAssertEqual(try self.loadOutboxCount(database: database), pending)
        XCTAssertEqual(try store.currentCloudServiceConfiguration(), configuration)
        XCTAssertEqual(try self.loadPersistedRecoveryState(userDefaults: userDefaults, decoder: decoder), store.cloudCredentialRecoveryState)

        do {
            let _: String = try await store.withStoredAuthenticatedCredentials { _, _ in
                XCTFail("Expected active recovery to block credential use.")
                return "unexpected"
            }
            XCTFail("Expected active recovery to throw before returning credentials.")
        } catch let error as LocalStoreError {
            guard case .validation(let message) = error else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedCredentialsMissing), message)
        } catch {
            XCTFail("Unexpected error: \(Flashcards.errorMessage(error: error))")
        }

        do {
            _ = try await store.runLinkedSync(
                linkedSession: CloudLinkedSession(
                    userId: "linked-user",
                    workspaceId: workspace.workspaceId,
                    email: "user@example.com",
                    configurationMode: configuration.mode,
                    apiBaseUrl: configuration.apiBaseUrl,
                    authorization: .bearer("id-token")
                )
            )
            XCTFail("Expected active recovery to block linked sync.")
        } catch let error as LocalStoreError {
            guard case .validation(let message) = error else {
                XCTFail("Expected validation error, received \(Flashcards.errorMessage(error: error))")
                return
            }
            XCTAssertEqual(localizedCloudCredentialRecoveryBlockedMessage(reason: .linkedCredentialsMissing), message)
        } catch {
            XCTFail("Unexpected error: \(Flashcards.errorMessage(error: error))")
        }

        XCTAssertEqual(0, cloudSyncService.runLinkedSyncCallCount)
        XCTAssertBlockedSyncStatus(
            store.syncStatus,
            expectedReason: .linkedCredentialsMissing,
            file: #filePath,
            line: #line
        )
    }
}
