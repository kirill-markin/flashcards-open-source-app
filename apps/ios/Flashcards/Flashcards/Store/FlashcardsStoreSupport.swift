import Foundation

@MainActor
protocol CloudAuthServing {
    func sendCode(email: String, authBaseUrl: String) async throws -> CloudSendCodeResult
    func verifyCode(
        challenge: CloudOtpChallenge,
        code: String,
        authBaseUrl: String
    ) async throws -> StoredCloudCredentials
    func refreshIdToken(refreshToken: String, authBaseUrl: String) async throws -> CloudIdentityToken
    func resetChallengeSession()
}

@MainActor
protocol CloudSyncServing {
    func fetchCloudAccountContext(apiBaseUrl: String, authorizationHeader: String) async throws -> CloudAccountContext
    func fetchCloudAccount(apiBaseUrl: String, bearerToken: String) async throws -> CloudAccountSnapshot
    func fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String) async throws -> CloudAccountSnapshot
    func updateAccountPreferences(
        apiBaseUrl: String,
        authorizationHeader: String,
        patch: AccountPreferencesPatchRequest
    ) async throws -> AccountPreferences
    func loadProgressSummary(
        apiBaseUrl: String,
        authorizationHeader: String,
        timeZone: String
    ) async throws -> UserProgressSummary
    func loadProgressSeries(
        apiBaseUrl: String,
        authorizationHeader: String,
        timeZone: String,
        from: String,
        to: String
    ) async throws -> UserProgressSeries
    func loadProgressReviewSchedule(
        apiBaseUrl: String,
        authorizationHeader: String,
        timeZone: String
    ) async throws -> UserReviewSchedule
    func loadProgressLeaderboard(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> UserProgressLeaderboard
    func loadProgressStreakLeaderboard(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> UserProgressStreakLeaderboard
    func loadProgressLeaderboardProfile(
        apiBaseUrl: String,
        authorizationHeader: String,
        publicProfileId: String
    ) async throws -> UserProgressLeaderboardProfile
    func loadCommunityPublicProfile(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> CommunityPublicProfile
    func updateCommunityLeaderboardParticipation(
        apiBaseUrl: String,
        authorizationHeader: String,
        isEnabled: Bool
    ) async throws -> CommunityPublicProfile
    func createFriendInvitation(
        apiBaseUrl: String,
        bearerToken: String,
        inviteeDisplayName: String
    ) async throws -> FriendInvitationCreateResponse
    func recordFeedbackPromptEvent(
        apiBaseUrl: String,
        authorizationHeader: String,
        request: FeedbackPromptEventRequest
    ) async throws -> FeedbackState
    func submitFeedback(
        apiBaseUrl: String,
        authorizationHeader: String,
        request: FeedbackSubmissionRequest
    ) async throws -> FeedbackState
    func loadCatalogPackageInstallContext(
        apiBaseUrl: String,
        authorizationHeader: String,
        packageVersionId: String
    ) async throws -> CatalogPackageInstallContext
    func installCatalogPackageVersion(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageVersionId: String,
        request: CatalogPackageInstallRequest
    ) async throws -> CatalogPackageInstallResponse
    func createWorkspace(apiBaseUrl: String, bearerToken: String, name: String) async throws -> CloudWorkspaceSummary
    func renameWorkspace(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String,
        name: String
    ) async throws -> CloudWorkspaceSummary
    func loadWorkspaceDeletePreview(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String
    ) async throws -> CloudWorkspaceDeletePreview
    func loadWorkspaceResetProgressPreview(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String
    ) async throws -> CloudWorkspaceResetProgressPreview
    func deleteWorkspace(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String,
        confirmationText: String
    ) async throws -> CloudWorkspaceDeleteResult
    func resetWorkspaceProgress(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String,
        confirmationText: String
    ) async throws -> CloudWorkspaceResetProgressResult
    func loadCardMaintenancePreview(
        session: CloudLinkedSession,
        scope: CardMaintenanceScope
    ) async throws -> CardMaintenancePreviewResponse
    func executeCardMaintenance(
        session: CloudLinkedSession,
        preview: CardMaintenancePreview,
        confirmationText: String
    ) async throws -> CardMaintenanceExecuteResponse
    func reconcileCardMaintenance(
        session: CloudLinkedSession,
        previewFingerprint: String
    ) async throws -> CardMaintenanceReconcileResponse
    func selectWorkspace(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String
    ) async throws -> CloudWorkspaceSummary
    func listAgentApiKeys(
        apiBaseUrl: String,
        bearerToken: String
    ) async throws -> ([AgentApiKeyConnection], String)
    func revokeAgentApiKey(
        apiBaseUrl: String,
        bearerToken: String,
        connectionId: String
    ) async throws -> (AgentApiKeyConnection, String)
    func verifyReviewTransfer(session: CloudLinkedSession, snapshot: CloudServerDisconnectSnapshot) async throws
    func loadEmptyWorkspaceScheduler(session: CloudLinkedSession, installationId: String) async throws -> WorkspaceSchedulerSettings
    func isWorkspaceEmptyForBootstrap(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        installationId: String
    ) async throws -> Bool
    func deleteAccount(apiBaseUrl: String, bearerToken: String, confirmationText: String) async throws
    func runLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult
    func runGuestLocalRecoveryLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult
    func loadMediaAssetDownloadURL(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        mediaAssetId: String
    ) async throws -> MediaAssetDownloadURLResponse
    func createMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        request: MediaAssetUploadSessionCreateRequest
    ) async throws -> MediaAssetUploadSessionCreateResponse
    func loadMediaAssetUploadPartURLs(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String,
        request: MediaAssetUploadPartURLsRequest
    ) async throws -> MediaAssetUploadPartURLsResponse
    func completeMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String,
        request: MediaAssetUploadSessionCompleteRequest
    ) async throws -> MediaAssetUploadSessionCompleteResponse
    func abortMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String
    ) async throws -> MediaAssetUploadSessionAbortResponse
    func uploadMediaAssetPart(
        partURL: MediaAssetUploadPartURL,
        body: Data
    ) async throws -> String
    func previewWorkspacePackageExport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        request: WorkspacePackageExportRequest,
        validateRequest: @escaping CloudRequestValidator
    ) async throws -> WorkspacePackageExportPreviewResponse
    func exportWorkspacePackage(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        format: WorkspacePackageExportFormat,
        request: WorkspacePackageExportRequest,
        validateRequest: @escaping CloudRequestValidator
    ) async throws -> WorkspacePackageExportDownloadResponse
    func previewWorkspacePackageImport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageBytes: Data
    ) async throws -> WorkspacePackageImportPreviewResponse
    func confirmWorkspacePackageImport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageBytes: Data,
        options: WorkspacePackageImportConfirmOptions
    ) async throws -> WorkspacePackageImportConfirmResponse
}

@MainActor
extension CloudSyncServing {
    func loadEmptyWorkspaceScheduler(session: CloudLinkedSession, installationId: String) async throws -> WorkspaceSchedulerSettings {
        throw LocalStoreError.validation("This service cannot verify the destination scheduler for guest recovery.")
    }

    func verifyReviewTransfer(session: CloudLinkedSession, snapshot: CloudServerDisconnectSnapshot) async throws {
        throw LocalStoreError.validation("This service cannot verify Review cancellations before a server change.")
    }

    func loadCardMaintenancePreview(
        session: CloudLinkedSession,
        scope: CardMaintenanceScope
    ) async throws -> CardMaintenancePreviewResponse {
        throw LocalStoreError.validation("Card maintenance preview is unavailable")
    }

    func executeCardMaintenance(
        session: CloudLinkedSession,
        preview: CardMaintenancePreview,
        confirmationText: String
    ) async throws -> CardMaintenanceExecuteResponse {
        throw LocalStoreError.validation("Card maintenance execution is unavailable")
    }

    func reconcileCardMaintenance(
        session: CloudLinkedSession,
        previewFingerprint: String
    ) async throws -> CardMaintenanceReconcileResponse {
        throw LocalStoreError.validation("Card maintenance reconciliation is unavailable")
    }

    func fetchCloudAccountContext(apiBaseUrl: String, authorizationHeader: String) async throws -> CloudAccountContext {
        let account = try await self.fetchCloudAccount(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader
        )
        return CloudAccountContext(
            userId: account.userId,
            identity: account.identity,
            email: account.email,
            preferences: account.preferences,
            aiChatSuggestionsRevision: nil,
            reviewPrompts: nil
        )
    }

    func fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String) async throws -> CloudAccountSnapshot {
        let bearerPrefix = "Bearer "
        guard authorizationHeader.hasPrefix(bearerPrefix) else {
            throw LocalStoreError.validation("Cloud account fetch is unavailable for this authorization transport")
        }

        let bearerToken = String(authorizationHeader.dropFirst(bearerPrefix.count))
        return try await self.fetchCloudAccount(apiBaseUrl: apiBaseUrl, bearerToken: bearerToken)
    }

    func updateAccountPreferences(
        apiBaseUrl: String,
        authorizationHeader: String,
        patch: AccountPreferencesPatchRequest
    ) async throws -> AccountPreferences {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = patch
        throw LocalStoreError.validation("Account preferences update is unavailable")
    }

    func loadMediaAssetDownloadURL(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        mediaAssetId: String
    ) async throws -> MediaAssetDownloadURLResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = mediaAssetId
        throw LocalStoreError.validation("Media asset download URL loading is unavailable")
    }

    func createMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        request: MediaAssetUploadSessionCreateRequest
    ) async throws -> MediaAssetUploadSessionCreateResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = request
        throw LocalStoreError.validation("Media asset upload session creation is unavailable")
    }

    func loadMediaAssetUploadPartURLs(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String,
        request: MediaAssetUploadPartURLsRequest
    ) async throws -> MediaAssetUploadPartURLsResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = sessionId
        _ = request
        throw LocalStoreError.validation("Media asset upload part URL loading is unavailable")
    }

    func completeMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String,
        request: MediaAssetUploadSessionCompleteRequest
    ) async throws -> MediaAssetUploadSessionCompleteResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = sessionId
        _ = request
        throw LocalStoreError.validation("Media asset upload session completion is unavailable")
    }

    func abortMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String
    ) async throws -> MediaAssetUploadSessionAbortResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = sessionId
        throw LocalStoreError.validation("Media asset upload session abort is unavailable")
    }

    func uploadMediaAssetPart(
        partURL: MediaAssetUploadPartURL,
        body: Data
    ) async throws -> String {
        _ = partURL
        _ = body
        throw LocalStoreError.validation("Media asset upload part PUT is unavailable")
    }

    func previewWorkspacePackageExport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        request: WorkspacePackageExportRequest,
        validateRequest: @escaping CloudRequestValidator
    ) async throws -> WorkspacePackageExportPreviewResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = request
        try validateRequest()
        throw LocalStoreError.validation("Workspace package export preview is unavailable")
    }

    func exportWorkspacePackage(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        format: WorkspacePackageExportFormat,
        request: WorkspacePackageExportRequest,
        validateRequest: @escaping CloudRequestValidator
    ) async throws -> WorkspacePackageExportDownloadResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = format
        _ = request
        try validateRequest()
        throw LocalStoreError.validation("Workspace package export is unavailable")
    }

    func previewWorkspacePackageImport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageBytes: Data
    ) async throws -> WorkspacePackageImportPreviewResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = packageBytes
        throw LocalStoreError.validation("Workspace package import preview is unavailable")
    }

    func confirmWorkspacePackageImport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageBytes: Data,
        options: WorkspacePackageImportConfirmOptions
    ) async throws -> WorkspacePackageImportConfirmResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = packageBytes
        _ = options
        throw LocalStoreError.validation("Workspace package import is unavailable")
    }

    func createFriendInvitation(
        apiBaseUrl: String,
        bearerToken: String,
        inviteeDisplayName: String
    ) async throws -> FriendInvitationCreateResponse {
        _ = apiBaseUrl
        _ = bearerToken
        _ = inviteeDisplayName
        throw LocalStoreError.validation("Friend invitation creation is unavailable")
    }

    func loadCatalogPackageInstallContext(
        apiBaseUrl: String,
        authorizationHeader: String,
        packageVersionId: String
    ) async throws -> CatalogPackageInstallContext {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = packageVersionId
        throw LocalStoreError.validation("Catalog install context is unavailable")
    }

    func installCatalogPackageVersion(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageVersionId: String,
        request: CatalogPackageInstallRequest
    ) async throws -> CatalogPackageInstallResponse {
        _ = apiBaseUrl
        _ = authorizationHeader
        _ = workspaceId
        _ = packageVersionId
        _ = request
        throw LocalStoreError.validation("Catalog install is unavailable")
    }
}

@MainActor
protocol CredentialStoring: Sendable {
    var revision: UUID { get }
    nonisolated func loadCredentials() throws -> StoredCloudCredentials?
    func loadCredentialSnapshot() async throws -> CloudCredentialSnapshot
    func replaceCredentialsForRefresh(
        credentials: StoredCloudCredentials,
        replacing expectedCredentials: StoredCloudCredentials,
        expectedRevision: UUID
    ) async throws -> UUID
    func saveCredentials(credentials: StoredCloudCredentials) throws
    func clearCredentials() throws
    func takeCredentialsForReset() throws -> StoredCloudCredentials?
}

@MainActor
protocol GuestCredentialStoring: Sendable {
    var revision: UUID { get }
    nonisolated func discoverGuestSession(cloudState: CloudAccountState?) throws -> GuestCloudSessionDiscovery
    func resolveGuestSession(record: GuestCloudSessionRecord?) throws -> StoredGuestCloudSession?
    func loadGuestSession() throws -> StoredGuestCloudSession?
    func saveGuestSession(session: StoredGuestCloudSession) throws
    func clearGuestSession() throws
    func loadGuestSessionCreationIdempotencyKey() throws -> String?
    func saveGuestSessionCreationIdempotencyKey(idempotencyKey: String) throws
    func clearGuestSessionCreationIdempotencyKey() throws
    func loadAnalyticsOnlyGuestToken() throws -> String?
    func saveAnalyticsOnlyGuestToken(guestToken: String) throws
    func clearAnalyticsOnlyGuestToken() throws
    func clearAnalyticsOnlyGuestToken(sidecar: StoredGuestCloudSessionSidecar?) throws
}

@MainActor
protocol GuestCloudAuthServing {
    func createGuestSession(
        apiBaseUrl: String,
        configurationMode: CloudServiceConfigurationMode,
        idempotencyKey: String?
    ) async throws -> StoredGuestCloudSession
    func deleteGuestSession(
        apiBaseUrl: String,
        guestToken: String
    ) async throws
    func linkGuestAnalyticsIdentity(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String
    ) async throws
    func prepareGuestUpgrade(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String
    ) async throws -> CloudGuestUpgradePreparation
    func completeGuestUpgrade(
        apiBaseUrl: String,
        bearerToken: String,
        guestToken: String,
        selection: CloudGuestUpgradeSelection,
        supportsDroppedEntities: Bool,
        guestWorkspaceSyncedAndOutboxDrained: Bool
    ) async throws -> GuestUpgradeCompleteEnvelope
}

@MainActor
protocol CloudServiceConfigurationValidating {
    func validate(configuration: CloudServiceConfiguration) async throws
}

@MainActor
extension CloudAuthService: CloudAuthServing {}
@MainActor
extension CloudSyncService: CloudSyncServing {}
extension CloudCredentialStore: CredentialStoring {}
extension GuestCloudCredentialStore: GuestCredentialStoring {}
@MainActor
extension GuestCloudAuthService: GuestCloudAuthServing {}
extension CloudServiceConfigurationValidator: CloudServiceConfigurationValidating {}

struct AIChatSessionPreparationState {
    let id: String
    let task: Task<CloudLinkedSession, Error>
}

struct GuestCloudSessionRestoreResult {
    let session: CloudLinkedSession
    let didRunSync: Bool
}

struct GuestCloudSessionPreparationState {
    let id: String
    let task: Task<GuestCloudSessionRestoreResult, Error>
}

struct GuestCloudSessionCreationState {
    let id: String
    let task: Task<StoredGuestCloudSession, Error>
}

struct CloudLinkTransitionState {
    let id: String
    let task: Task<Void, Error>
}

struct CloudWorkspaceCompletionState {
    let id: String
    let task: Task<CloudWorkspaceSummary, Error>
}

struct FlashcardsStoreDependencies {
    let cloudAuthService: any CloudAuthServing
    let cloudSyncService: (any CloudSyncServing)?
    let credentialStore: any CredentialStoring
    let guestCloudAuthService: any GuestCloudAuthServing
    let guestCredentialStore: any GuestCredentialStoring
    let reviewSubmissionExecutor: ReviewSubmissionExecuting?
    let reviewHeadLoader: ReviewHeadLoader
    let reviewCountsLoader: ReviewCountsLoader
    let reviewQueueChunkLoader: ReviewQueueChunkLoader
    let reviewQueueWindowLoader: ReviewQueueWindowLoader
    let reviewTimelinePageLoader: ReviewTimelinePageLoader
}

struct LocalMutationContext {
    let database: LocalDatabase
    let workspaceId: String
}

func applyingCardMutation(cards: [Card], card: Card) -> [Card] {
    let remainingCards = cards.filter { existingCard in
        existingCard.cardId != card.cardId
    }

    if card.deletedAt != nil {
        return remainingCards
    }

    return [card] + remainingCards
}

func applyingDeckMutation(decks: [Deck], deck: Deck) -> [Deck] {
    let remainingDecks = decks.filter { existingDeck in
        existingDeck.deckId != deck.deckId
    }

    if deck.deletedAt != nil {
        return remainingDecks
    }

    return [deck] + remainingDecks
}

func requireLocalDatabase(database: LocalDatabase?) throws -> LocalDatabase {
    guard let database else {
        throw LocalStoreError.uninitialized("Local database is unavailable")
    }

    return database
}

func requireWorkspaceId(workspace: Workspace?) throws -> String {
    guard let workspaceId = workspace?.workspaceId else {
        throw LocalStoreError.uninitialized("Workspace is unavailable")
    }

    return workspaceId
}

func requireLocalMutationContext(database: LocalDatabase?, workspace: Workspace?) throws -> LocalMutationContext {
    LocalMutationContext(
        database: try requireLocalDatabase(database: database),
        workspaceId: try requireWorkspaceId(workspace: workspace)
    )
}

func requireCloudSyncService(cloudSyncService: (any CloudSyncServing)?) throws -> any CloudSyncServing {
    guard let cloudSyncService else {
        throw LocalStoreError.uninitialized("Cloud sync service is unavailable")
    }

    return cloudSyncService
}

func requireCloudSettings(cloudSettings: CloudSettings?) throws -> CloudSettings {
    guard let cloudSettings else {
        throw LocalStoreError.uninitialized("Cloud settings are unavailable")
    }

    return cloudSettings
}

func requireCustomOrigin(configuration: CloudServiceConfiguration) throws -> String {
    guard let customOrigin = configuration.customOrigin, customOrigin.isEmpty == false else {
        throw LocalStoreError.validation("Custom server origin is unavailable")
    }

    return customOrigin
}
