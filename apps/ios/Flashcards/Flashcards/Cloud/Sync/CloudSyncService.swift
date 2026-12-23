import Foundation

enum CloudSyncError: LocalizedError {
    case invalidBaseUrl(String)
    case invalidResponse(CloudApiErrorDetails, Int)

    var errorDescription: String? {
        switch self {
        case .invalidBaseUrl:
            return "Cloud sync is unavailable. Check the app configuration."
        case .invalidResponse(let details, _):
            return appendCloudRequestIdReference(
                message: details.message,
                requestId: details.requestId
            )
        }
    }

    var statusCode: Int? {
        switch self {
        case .invalidResponse(_, let statusCode):
            return statusCode
        case .invalidBaseUrl:
            return nil
        }
    }
}

struct CloudAccountSnapshot: Hashable {
    let userId: String
    let identity: CloudAccountIdentity
    let email: String?
    let workspaces: [CloudWorkspaceSummary]
    let preferences: AccountPreferences

    init(
        userId: String,
        email: String?,
        workspaces: [CloudWorkspaceSummary],
        preferences: AccountPreferences
    ) {
        self.init(
            userId: userId,
            identity: CloudAccountIdentity(originalUserId: userId, canonicalAccountId: nil, linkedAccountIds: nil),
            email: email,
            workspaces: workspaces,
            preferences: preferences
        )
    }

    init(
        userId: String,
        identity: CloudAccountIdentity,
        email: String?,
        workspaces: [CloudWorkspaceSummary],
        preferences: AccountPreferences
    ) {
        self.userId = userId
        self.identity = identity
        self.email = email
        self.workspaces = workspaces
        self.preferences = preferences
    }

    init(
        userId: String,
        email: String?,
        workspaces: [CloudWorkspaceSummary]
    ) {
        self.init(
            userId: userId,
            email: email,
            workspaces: workspaces,
            preferences: makeDefaultAccountPreferences()
        )
    }
}

struct CloudAccountContext: Hashable, Sendable {
    let userId: String
    let identity: CloudAccountIdentity
    let email: String?
    let preferences: AccountPreferences
    let aiChatSuggestionsRevision: String?
    let reviewPrompts: ReviewPromptRemoteConfigJSON?

    init(userId: String, email: String?, preferences: AccountPreferences) {
        self.init(
            userId: userId,
            identity: CloudAccountIdentity(originalUserId: userId, canonicalAccountId: nil, linkedAccountIds: nil),
            email: email,
            preferences: preferences,
            aiChatSuggestionsRevision: nil,
            reviewPrompts: nil
        )
    }

    init(
        userId: String,
        identity: CloudAccountIdentity,
        email: String?,
        preferences: AccountPreferences,
        aiChatSuggestionsRevision: String?,
        reviewPrompts: ReviewPromptRemoteConfigJSON?
    ) {
        self.userId = userId
        self.identity = identity
        self.email = email
        self.preferences = preferences
        self.aiChatSuggestionsRevision = aiChatSuggestionsRevision
        self.reviewPrompts = reviewPrompts
    }
}

private struct AccountPreferenceSnapshot {
    let requestSettings: CloudSettings
    let firstReview: String
    let firstCardAddition: FirstCardAdditionOnboardingSnapshot
    let requestedAt: ContinuousClock.Instant
}

private func makeCloudAccountContext(
    meResponse: MeResponse,
    cloudSettings: CloudSettings,
    snapshotGenerations: AccountPreferenceSnapshot
) -> CloudAccountContext {
    let identity = CloudAccountIdentity(
        originalUserId: meResponse.userId,
        canonicalAccountId: meResponse.canonicalAccountId,
        linkedAccountIds: meResponse.linkedAccountIds
    )
    var preferences = AccountPreferences(
        reviewReactionAnimationsEnabled: meResponse.preferences.reviewReactionAnimationsEnabled,
        aiChatSuggestionsEnabled: meResponse.preferences.aiChatSuggestionsEnabled,
        productAnalyticsEnabled: meResponse.preferences.productAnalyticsEnabled,
        accentColor: meResponse.preferences.accentColor,
        accentTextColor: meResponse.preferences.accentTextColor,
        theme: meResponse.preferences.theme,
        followSystemAppearance: meResponse.preferences.followSystemAppearance,
        firstReviewOnboardingCompleted: meResponse.preferences.firstReviewOnboardingCompleted,
        firstCardAdditionOnboarding: meResponse.preferences.firstCardAdditionOnboarding
    )
    preferences.reviewTiming = meResponse.preferences.reviewTiming
    preferences.recordSnapshotTimes(requestedAt: snapshotGenerations.requestedAt, patch: nil)
    preferences.firstReviewOnboardingSnapshotGeneration = snapshotGenerations.firstReview
    preferences.firstCardAdditionOnboardingSnapshot = snapshotGenerations.firstCardAddition
    return CloudAccountContext(
        userId: identity.localContinuityUserId(cloudSettings: cloudSettings),
        identity: identity,
        email: meResponse.profile.email,
        preferences: preferences,
        aiChatSuggestionsRevision: meResponse.preferences.aiChatSuggestionsRevision,
        reviewPrompts: meResponse.reviewPrompts
    )
}

final class CloudSyncService: @unchecked Sendable {
    private let database: LocalDatabase
    private let transport: CloudSyncTransport
    private let packageTransport: CloudWorkspacePackageTransport
    private let successfulSyncObserver: CloudSyncRunner.SuccessfulSyncObserver?

    init(
        database: LocalDatabase,
        session: URLSession = .shared,
        successfulSyncObserver: CloudSyncRunner.SuccessfulSyncObserver? = nil
    ) {
        self.database = database
        self.transport = CloudSyncTransport(session: session)
        self.packageTransport = CloudWorkspacePackageTransport(session: session)
        self.successfulSyncObserver = successfulSyncObserver
    }

    @MainActor
    private func beginAccountPreferenceSnapshot() throws -> AccountPreferenceSnapshot {
        try AccountPreferenceSnapshot(
            requestSettings: self.database.workspaceSettingsStore.loadCloudSettings(),
            firstReview: self.database.readFirstReviewOnboardingGeneration(),
            firstCardAddition: self.database.beginFirstCardAdditionOnboardingSnapshot(),
            requestedAt: .now
        )
    }

    func fetchCloudAccountContext(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> CloudAccountContext {
        let snapshotGenerations = try await self.beginAccountPreferenceSnapshot()
        let meResponse: MeResponse = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me",
            method: "GET",
            body: Optional<String>.none
        )
        return try self.verifiedAccountContext(
            meResponse: meResponse, apiBaseUrl: apiBaseUrl, authorizationHeader: authorizationHeader,
            snapshotGenerations: snapshotGenerations
        )
    }

    private func verifiedAccountContext(
        meResponse: MeResponse, apiBaseUrl: String, authorizationHeader: String,
        snapshotGenerations: AccountPreferenceSnapshot
    ) throws -> CloudAccountContext {
        let settings = try self.database.workspaceSettingsStore.loadCloudSettings()
        let context = makeCloudAccountContext(
            meResponse: meResponse, cloudSettings: settings, snapshotGenerations: snapshotGenerations
        )
        let requestSettings = snapshotGenerations.requestSettings
        if authorizationHeader.hasPrefix("Bearer "), settings.cloudState == .linked, requestSettings.cloudState == .linked,
           settings.installationId == requestSettings.installationId, settings.linkedUserId == requestSettings.linkedUserId,
           settings.linkedUserId == context.userId {
            try self.database.recordVerifiedDeferralOwner(
                identity: context.identity, localUserId: context.userId, installationId: settings.installationId,
                apiBaseUrl: apiBaseUrl, requestedAt: snapshotGenerations.requestedAt
            )
        }
        return context
    }

    func fetchCloudAccount(apiBaseUrl: String, bearerToken: String) async throws -> CloudAccountSnapshot {
        try await self.fetchCloudAccount(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)"
        )
    }

    func fetchCloudAccount(apiBaseUrl: String, authorizationHeader: String) async throws -> CloudAccountSnapshot {
        let snapshotGenerations = try await self.beginAccountPreferenceSnapshot()
        logCloudFlowPhase(phase: .workspaceList, outcome: "start")
        async let meResponseTask: MeResponse = self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me",
            method: "GET",
            body: Optional<String>.none
        )
        async let workspacesResponseTask = self.transport.listWorkspaces(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader
        )

        let meResponse = try await meResponseTask
        let workspacesResponse = try await workspacesResponseTask
        let selectedWorkspaceId = meResponse.selectedWorkspaceId
        let accountContext = try self.verifiedAccountContext(
            meResponse: meResponse, apiBaseUrl: apiBaseUrl, authorizationHeader: authorizationHeader,
            snapshotGenerations: snapshotGenerations
        )
        let workspaces = workspacesResponse.map { workspace in
            CloudWorkspaceSummary(
                workspaceId: workspace.workspaceId,
                name: workspace.name,
                createdAt: workspace.createdAt,
                isSelected: workspace.workspaceId == selectedWorkspaceId,
                isVisible: workspace.isVisible
            )
        }

        let snapshot = CloudAccountSnapshot(
            userId: accountContext.userId,
            identity: accountContext.identity,
            email: accountContext.email,
            workspaces: workspaces,
            preferences: accountContext.preferences
        )
        logCloudFlowPhase(
            phase: .workspaceList,
            outcome: "success",
            changesCount: workspaces.count
        )
        return snapshot
    }

    func updateAccountPreferences(
        apiBaseUrl: String,
        authorizationHeader: String,
        patch: AccountPreferencesPatchRequest
    ) async throws -> AccountPreferences {
        let snapshotGenerations = try await self.beginAccountPreferenceSnapshot()
        let response: UpdateAccountPreferencesResponse = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me/preferences",
            method: "PATCH",
            body: patch
        )
        var preferences = response.preferences
        preferences.recordSnapshotTimes(requestedAt: snapshotGenerations.requestedAt, patch: patch)
        preferences.firstReviewOnboardingSnapshotGeneration = snapshotGenerations.firstReview
        preferences.firstCardAdditionOnboardingSnapshot = snapshotGenerations.firstCardAddition
        return preferences
    }

    func loadProgressSummary(
        apiBaseUrl: String,
        authorizationHeader: String,
        timeZone: String
    ) async throws -> UserProgressSummary {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: try self.transport.progressSummaryPath(timeZone: timeZone),
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadProgressSeries(
        apiBaseUrl: String,
        authorizationHeader: String,
        timeZone: String,
        from: String,
        to: String
    ) async throws -> UserProgressSeries {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: try self.transport.progressSeriesPath(timeZone: timeZone, from: from, to: to),
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadProgressReviewSchedule(
        apiBaseUrl: String,
        authorizationHeader: String,
        timeZone: String
    ) async throws -> UserReviewSchedule {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: try self.transport.progressReviewSchedulePath(timeZone: timeZone),
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadProgressLeaderboard(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> UserProgressLeaderboard {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me/progress/leaderboard",
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadProgressStreakLeaderboard(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> UserProgressStreakLeaderboard {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me/progress/leaderboards/streak",
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadProgressLeaderboardProfile(
        apiBaseUrl: String,
        authorizationHeader: String,
        publicProfileId: String
    ) async throws -> UserProgressLeaderboardProfile {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: try self.transport.progressLeaderboardProfilePath(publicProfileId: publicProfileId),
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadMediaAssetDownloadURL(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        mediaAssetId: String
    ) async throws -> MediaAssetDownloadURLResponse {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: try self.transport.mediaAssetDownloadURLPath(workspaceId: workspaceId, mediaAssetId: mediaAssetId),
            method: "GET",
            body: Optional<String>.none
        )
    }

    func createMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        request: MediaAssetUploadSessionCreateRequest
    ) async throws -> MediaAssetUploadSessionCreateResponse {
        try await self.transport.createMediaAssetUploadSession(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            requestBody: request
        )
    }

    func loadMediaAssetUploadPartURLs(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String,
        request: MediaAssetUploadPartURLsRequest
    ) async throws -> MediaAssetUploadPartURLsResponse {
        try await self.transport.loadMediaAssetUploadPartURLs(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            sessionId: sessionId,
            requestBody: request
        )
    }

    func completeMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String,
        request: MediaAssetUploadSessionCompleteRequest
    ) async throws -> MediaAssetUploadSessionCompleteResponse {
        try await self.transport.completeMediaAssetUploadSession(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            sessionId: sessionId,
            requestBody: request
        )
    }

    func abortMediaAssetUploadSession(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        sessionId: String
    ) async throws -> MediaAssetUploadSessionAbortResponse {
        try await self.transport.abortMediaAssetUploadSession(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            sessionId: sessionId
        )
    }

    func uploadMediaAssetPart(
        partURL: MediaAssetUploadPartURL,
        body: Data
    ) async throws -> String {
        try await self.transport.uploadMediaAssetPart(partURL: partURL, body: body)
    }

    func previewWorkspacePackageExport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        request: WorkspacePackageExportRequest,
        validateRequest: @escaping CloudRequestValidator
    ) async throws -> WorkspacePackageExportPreviewResponse {
        try await self.packageTransport.previewWorkspacePackageExport(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            requestBody: request,
            validateRequest: validateRequest
        )
    }

    func exportWorkspacePackage(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        format: WorkspacePackageExportFormat,
        request: WorkspacePackageExportRequest,
        validateRequest: @escaping CloudRequestValidator
    ) async throws -> WorkspacePackageExportDownloadResponse {
        try await self.packageTransport.exportWorkspacePackage(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            format: format,
            requestBody: request,
            validateRequest: validateRequest
        )
    }

    func previewWorkspacePackageImport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageBytes: Data
    ) async throws -> WorkspacePackageImportPreviewResponse {
        try await self.packageTransport.previewWorkspacePackageImport(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            packageBytes: packageBytes
        )
    }

    func confirmWorkspacePackageImport(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageBytes: Data,
        options: WorkspacePackageImportConfirmOptions
    ) async throws -> WorkspacePackageImportConfirmResponse {
        try await self.packageTransport.confirmWorkspacePackageImport(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            workspaceId: workspaceId,
            packageBytes: packageBytes,
            options: options
        )
    }

    func loadCommunityPublicProfile(
        apiBaseUrl: String,
        authorizationHeader: String
    ) async throws -> CommunityPublicProfile {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me/community/profile",
            method: "GET",
            body: Optional<String>.none
        )
    }

    func updateCommunityLeaderboardParticipation(
        apiBaseUrl: String,
        authorizationHeader: String,
        isEnabled: Bool
    ) async throws -> CommunityPublicProfile {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/me/community/profile",
            method: "PATCH",
            body: CommunityProfilePatchRequest(leaderboardParticipationEnabled: isEnabled)
        )
    }

    func createFriendInvitation(
        apiBaseUrl: String,
        bearerToken: String,
        inviteeDisplayName: String
    ) async throws -> FriendInvitationCreateResponse {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/me/community/friend-invitations",
            method: "POST",
            body: FriendInvitationCreateRequest(inviteeDisplayName: inviteeDisplayName)
        )
    }

    func recordFeedbackPromptEvent(
        apiBaseUrl: String,
        authorizationHeader: String,
        request: FeedbackPromptEventRequest
    ) async throws -> FeedbackState {
        let response: FeedbackStateEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/feedback/prompt-events",
            method: "POST",
            body: request
        )
        return response.feedbackState
    }

    func submitFeedback(
        apiBaseUrl: String,
        authorizationHeader: String,
        request: FeedbackSubmissionRequest
    ) async throws -> FeedbackState {
        let response: FeedbackStateEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/feedback/submissions",
            method: "POST",
            body: request
        )
        return response.feedbackState
    }

    func loadCatalogPackageInstallContext(
        apiBaseUrl: String,
        authorizationHeader: String,
        packageVersionId: String
    ) async throws -> CatalogPackageInstallContext {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/catalog/package-versions/\(packageVersionId)/install-context",
            method: "GET",
            body: Optional<String>.none
        )
    }

    func installCatalogPackageVersion(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        packageVersionId: String,
        request: CatalogPackageInstallRequest
    ) async throws -> CatalogPackageInstallResponse {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/workspaces/\(workspaceId)/catalog/package-versions/\(packageVersionId)/install",
            method: "POST",
            body: request
        )
    }

    func createWorkspace(apiBaseUrl: String, bearerToken: String, name: String) async throws -> CloudWorkspaceSummary {
        logCloudFlowPhase(phase: .workspaceCreate, outcome: "start", selection: "create_new")
        let response: WorkspaceEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces",
            method: "POST",
            body: CreateWorkspaceRequest(name: name)
        )

        logCloudFlowPhase(
            phase: .workspaceCreate,
            outcome: "success",
            workspaceId: response.workspace.workspaceId,
            selection: "create_new"
        )
        return response.workspace
    }

    func renameWorkspace(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String,
        name: String
    ) async throws -> CloudWorkspaceSummary {
        let response: WorkspaceEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces/\(workspaceId)/rename",
            method: "POST",
            body: CreateWorkspaceRequest(name: name)
        )
        return response.workspace
    }

    func loadWorkspaceDeletePreview(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String
    ) async throws -> CloudWorkspaceDeletePreview {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces/\(workspaceId)/delete-preview",
            method: "GET",
            body: Optional<String>.none
        )
    }

    func loadWorkspaceResetProgressPreview(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String
    ) async throws -> CloudWorkspaceResetProgressPreview {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces/\(workspaceId)/reset-progress-preview",
            method: "GET",
            body: Optional<String>.none
        )
    }

    func deleteWorkspace(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String,
        confirmationText: String
    ) async throws -> CloudWorkspaceDeleteResult {
        try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces/\(workspaceId)/delete",
            method: "POST",
            body: DeleteAccountRequest(confirmationText: confirmationText)
        )
    }

    func resetWorkspaceProgress(
        apiBaseUrl: String,
        bearerToken: String,
        workspaceId: String,
        confirmationText: String
    ) async throws -> CloudWorkspaceResetProgressResult {
        let response: CloudWorkspaceResetProgressResult = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces/\(workspaceId)/reset-progress",
            method: "POST",
            body: DeleteAccountRequest(confirmationText: confirmationText)
        )

        if response.ok == false {
            throw LocalStoreError.validation("Workspace progress reset did not return ok=true")
        }

        return response
    }

    #if !os(watchOS)
    func loadCardMaintenancePreview(
        session: CloudLinkedSession,
        scope: CardMaintenanceScope
    ) async throws -> CardMaintenancePreviewResponse {
        do {
            return try await self.transport.request(
                apiBaseUrl: session.apiBaseUrl,
                authorizationHeader: session.authorizationHeaderValue,
                path: "/workspaces/\(scope.workspaceId)/card-maintenance/preview",
                method: "POST",
                body: CardMaintenancePreviewRequest(kind: scope.kind, target: scope.target)
            )
        } catch CloudSyncError.invalidResponse(let details, 404) where details.code == "CARD_MAINTENANCE_TARGET_NOT_FOUND" {
            throw CardMaintenanceError.targetNotFound
        }
    }

    func executeCardMaintenance(
        session: CloudLinkedSession,
        preview: CardMaintenancePreview,
        confirmationText: String
    ) async throws -> CardMaintenanceExecuteResponse {
        let scope = preview.scope
        do {
            return try await self.transport.request(
                apiBaseUrl: session.apiBaseUrl,
                authorizationHeader: session.authorizationHeaderValue,
                path: "/workspaces/\(scope.workspaceId)/card-maintenance/execute",
                method: "POST",
                body: CardMaintenanceExecuteRequest(
                    kind: scope.kind,
                    target: scope.target,
                    confirmationText: confirmationText,
                    previewFingerprint: preview.response.previewFingerprint
                )
            )
        } catch CloudSyncError.invalidResponse(let details, 409) where details.code == "CARD_MAINTENANCE_PREVIEW_CHANGED" {
            throw CardMaintenanceError.previewChanged
        } catch CloudSyncError.invalidResponse(let details, 400) where details.code == "CARD_MAINTENANCE_CONFIRMATION_INVALID" {
            throw CardMaintenanceError.confirmationInvalid
        }
    }

    func reconcileCardMaintenance(
        session: CloudLinkedSession,
        previewFingerprint: String
    ) async throws -> CardMaintenanceReconcileResponse {
        try await self.transport.request(
            apiBaseUrl: session.apiBaseUrl,
            authorizationHeader: session.authorizationHeaderValue,
            path: "/workspaces/\(session.workspaceId)/card-maintenance/reconcile",
            method: "POST",
            body: CardMaintenanceReconcileRequest(previewFingerprint: previewFingerprint)
        )
    }
    #endif

    func selectWorkspace(apiBaseUrl: String, bearerToken: String, workspaceId: String) async throws -> CloudWorkspaceSummary {
        logCloudFlowPhase(
            phase: .workspaceSelect,
            outcome: "start",
            workspaceId: workspaceId,
            selection: "existing"
        )
        let response: WorkspaceEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/workspaces/\(workspaceId)/select",
            method: "POST",
            body: Optional<String>.none
        )

        logCloudFlowPhase(
            phase: .workspaceSelect,
            outcome: "success",
            workspaceId: response.workspace.workspaceId,
            selection: "existing"
        )
        return response.workspace
    }

    /// Loads the long-lived bot connections associated with the signed-in user.
    func listAgentApiKeys(apiBaseUrl: String, bearerToken: String) async throws -> ([AgentApiKeyConnection], String) {
        var connections: [AgentApiKeyConnection] = []
        var nextCursor: String? = nil
        var instructions: String = ""

        repeat {
            let response: AgentApiKeyConnectionsEnvelope = try await self.transport.request(
                apiBaseUrl: apiBaseUrl,
                authorizationHeader: "Bearer \(bearerToken)",
                path: self.transport.paginatedPath(basePath: "/agent-api-keys", cursor: nextCursor),
                method: "GET",
                body: Optional<String>.none
            )
            connections.append(contentsOf: response.connections)
            instructions = response.instructions
            nextCursor = response.nextCursor
        } while nextCursor != nil

        return (connections, instructions)
    }

    /// Revokes one long-lived bot connection immediately by its connection identifier.
    func revokeAgentApiKey(apiBaseUrl: String, bearerToken: String, connectionId: String) async throws -> (AgentApiKeyConnection, String) {
        let response: AgentApiKeyRevokeEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/agent-api-keys/\(connectionId)/revoke",
            method: "POST",
            body: Optional<String>.none
        )
        return (response.connection, response.instructions)
    }

    func verifyReviewTransfer(session: CloudLinkedSession, snapshot: CloudServerDisconnectSnapshot) async throws {
        let identity: CloudAccountIdentity = try await transport.request(
            apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue,
            path: "/me", method: "GET", body: Optional<String>.none
        )
        guard identity.localContinuityUserId(cloudSettings: snapshot.settings) == session.userId else {
            throw LocalStoreError.validation("Sign in to the original account before transferring Review history.")
        }
        let limit = 500
        for (workspaceId, checkpoint) in snapshot.checkpoints {
            try Task.checkCancellation()
            let syncBasePath = "/workspaces/\(workspaceId)/sync"
            let history: RemoteReviewHistoryPullResponseEnvelope = try await transport.request(
                apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue,
                path: "\(syncBasePath)/review-history/pull", method: "POST",
                body: ReviewHistoryPullRequest(
                    installationId: snapshot.settings.installationId, platform: "ios", appVersion: transport.appVersion(),
                    osName: currentClientOsName(), deviceType: currentClientDeviceType(),
                    isAutomation: AutomationRun.current.isAutomation, isTestDistribution: TestDistribution.isTestDistribution,
                    afterReviewSequenceId: checkpoint.reviewSequenceId, afterPracticeSequenceId: nil, limit: 1
                )
            )
            guard history.reviewEvents.isEmpty, !history.hasMore, history.nextReviewSequenceId == checkpoint.reviewSequenceId else {
                throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: "Sync outstanding Review history before switching servers")
            }
            var cursor: Int64 = 0
            while true {
                try Task.checkCancellation()
                let request = StudyPullRequest(
                    practiceOwnerId: try ReviewModeScope.linkedOwnerId(userId: session.userId),
                    stackGeneration: 0, afterCancellationSequenceId: cursor
                )
                let envelope = try await CloudSyncRunner.loadHotPullPage(
                    linkedSession: session, installationId: snapshot.settings.installationId,
                    syncBasePath: syncBasePath, transport: transport,
                    afterHotChangeId: checkpoint.hotChangeId, study: request, limit: limit
                )
                guard envelope.changes.isEmpty, !envelope.hasMore, envelope.nextHotChangeId == checkpoint.hotChangeId else {
                    throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: "Sync outstanding card changes before switching servers")
                }
                guard let page = envelope.study else {
                    throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: "Source server did not return cancellations")
                }
                try page.validate(request: request, limit: limit)
                if let cancelled = page.cancellations.first(where: { $0.kind == .reviewRating }) {
                    throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: "Cancelled Review answer \(cancelled.actionId)")
                }
                guard page.cancellationsHaveMore else { break }
                cursor = page.nextCancellationSequenceId
            }
        }
    }

    func isWorkspaceEmptyForBootstrap(
        apiBaseUrl: String,
        authorizationHeader: String,
        workspaceId: String,
        installationId: String
    ) async throws -> Bool {
        try await loadBootstrapProbe(
            apiBaseUrl: apiBaseUrl, authorizationHeader: authorizationHeader,
            workspaceId: workspaceId, installationId: installationId
        ) != nil
    }

    func loadEmptyWorkspaceScheduler(session: CloudLinkedSession, installationId: String) async throws -> WorkspaceSchedulerSettings {
        guard let scheduler = try await loadBootstrapProbe(
            apiBaseUrl: session.apiBaseUrl, authorizationHeader: session.authorizationHeaderValue,
            workspaceId: session.workspaceId, installationId: installationId
        ) else { throw StudyTransferError.needsEmptyWorkspace }
        return scheduler
    }

    private func loadBootstrapProbe(
        apiBaseUrl: String, authorizationHeader: String, workspaceId: String, installationId: String
    ) async throws -> WorkspaceSchedulerSettings? {
        let page: RemoteBootstrapPullResponseEnvelope = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: authorizationHeader,
            path: "/workspaces/\(workspaceId)/sync/bootstrap",
            method: "POST",
            body: BootstrapPullRequest(
                mode: "pull",
                installationId: installationId,
                platform: "ios",
                appVersion: self.transport.appVersion(),
                osName: currentClientOsName(),
                deviceType: currentClientDeviceType(),
                isAutomation: AutomationRun.current.isAutomation,
                isTestDistribution: TestDistribution.isTestDistribution,
                cursor: nil,
                limit: 1,
                includeMediaAssets: true
            )
        )
        // Emptiness and the page are separate reads. Only the scheduler fits in an empty workspace.
        guard page.remoteIsEmpty else { return nil }
        guard !page.hasMore, page.nextCursor == nil, page.entries.count == 1,
              let entry = page.entries.first, entry.action == .upsert,
              entry.entityType == .workspaceSchedulerSettings, entry.entityId == workspaceId,
              case .workspaceSchedulerSettings(let payload) = entry.payload else {
            throw StudyTransferError.incompatibleHistory(
                workspaceId: workspaceId, reason: "Inconsistent empty workspace probe. Retry the link."
            )
        }
        return CloudSyncMapper.makeWorkspaceSchedulerSettings(payload: payload)
    }

    func deleteAccount(apiBaseUrl: String, bearerToken: String, confirmationText: String) async throws {
        let response: DeleteAccountResponse = try await self.transport.request(
            apiBaseUrl: apiBaseUrl,
            authorizationHeader: "Bearer \(bearerToken)",
            path: "/me/delete",
            method: "POST",
            body: DeleteAccountRequest(confirmationText: confirmationText)
        )

        if response.ok == false {
            throw LocalStoreError.validation("Cloud account deletion did not return ok=true")
        }
    }

    func runLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        try await CloudSyncRunner(
            database: self.database,
            transport: self.transport,
            successfulSyncObserver: self.successfulSyncObserver
        ).runLinkedHotSync(linkedSession: linkedSession)
    }

    func runGuestLocalRecoveryLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        let runner = CloudSyncRunner(
            database: self.database,
            transport: self.transport,
            successfulSyncObserver: self.successfulSyncObserver
        )
        try runner.markLegacyGuestLocalReviewHistoryImportIfNeeded(workspaceId: linkedSession.workspaceId)
        return try await runner.runLinkedHotSync(linkedSession: linkedSession)
    }
}
