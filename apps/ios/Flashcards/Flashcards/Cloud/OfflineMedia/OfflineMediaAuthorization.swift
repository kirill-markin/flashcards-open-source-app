import Foundation

struct OfflineMediaOwnerMismatch: Error {}

struct OfflineMediaOwner: Codable, Equatable, Sendable {
    let userId: String
    let workspaceId: String
    let guest: Bool
    let mode: CloudServiceConfigurationMode
    let apiBaseUrl: String

    func matches(_ settings: CloudSettings) -> Bool {
        settings.linkedUserId == userId && (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == workspaceId
            && settings.cloudState == (guest ? .guest : .linked)
    }

    func matches(_ session: CloudLinkedSession) -> Bool {
        session.workspaceId == workspaceId && session.userId == userId && session.authorization.isGuest == guest
            && session.apiBaseUrl == apiBaseUrl && session.configurationMode == mode
    }
}

@MainActor
extension FlashcardsStore {
    var mediaOwner: OfflineMediaOwner? {
        guard cloudCredentialRecoveryState == nil, customGuestWorkspacePauseState == nil,
              let settings = cloudSettings, let userId = settings.linkedUserId,
              let workspaceId = workspace?.workspaceId,
              !cloudRuntime.mediaTransfersBlocked(workspaceId: workspaceId) else { return nil }
        do {
            let config = try currentCloudServiceConfiguration()
            let owner = OfflineMediaOwner(
                userId: userId, workspaceId: workspaceId, guest: settings.cloudState == .guest,
                mode: config.mode, apiBaseUrl: config.apiBaseUrl
            )
            guard owner.matches(settings) else { return nil }
            if let session = cloudRuntime.activeCloudSession(), !owner.matches(session) { return nil }
            return owner
        } catch {
            offlineMediaLogger.error("Media context unavailable code=\((error as NSError).code)")
            return nil
        }
    }

    // A background URLSession launch has no scene startup. Only restore the existing identity.
    func restoreMediaSession(owner: OfflineMediaOwner) async throws {
        let generation = cloudRuntime.syncGeneration
        func checkContext() throws {
            try cloudRuntime.checkSyncGeneration(generation)
            guard mediaOwner == owner else { throw CancellationError() }
        }
        try checkContext()
        guard cloudRuntime.activeCloudSession() == nil else { return }
        if owner.guest {
            guard let guest = try loadUsableGuestSessionForCurrentConfiguration() else {
                throw ReviewManagedMediaUnavailableReason.temporary
            }
            guard guest.userId == owner.userId, guest.workspaceId == owner.workspaceId,
                  guest.configurationMode == owner.mode, guest.apiBaseUrl == owner.apiBaseUrl else {
                throw OfflineMediaOwnerMismatch()
            }
            cloudRuntime.setActiveCloudSession(linkedSession: CloudLinkedSession(
                userId: guest.userId, workspaceId: guest.workspaceId, email: nil,
                configurationMode: guest.configurationMode, apiBaseUrl: guest.apiBaseUrl,
                authorization: .guest(guest.guestToken)
            ))
        } else {
            try await withStoredAuthenticatedCredentials(validateContext: checkContext) { credentials, configuration in
                let account = try await self.cloudRuntime.fetchCloudAccount(
                    verifiedContext: CloudVerifiedAuthContext(apiBaseUrl: configuration.apiBaseUrl, credentials: credentials)
                )
                try checkContext()
                guard account.userId == owner.userId else { throw OfflineMediaOwnerMismatch() }
                if self.cloudRuntime.activeCloudSession() == nil {
                    _ = try self.cloudRuntime.storedLinkedSession(
                        cloudSettings: self.cloudSettings, configuration: configuration, bearerToken: credentials.idToken
                    )
                }
            }
        }
    }

    func mediaDownloadURL(asset: MediaAsset) async throws -> (url: URL, expiresAt: Date) {
        guard let service = dependencies.cloudSyncService, let session = cloudRuntime.activeCloudSession(),
              session.workspaceId == asset.workspaceId else { throw ReviewManagedMediaUnavailableReason.temporary }

        func checkContext() throws {
            try cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: session)
            try cloudRuntime.throwIfWorkspaceDeletionBlocksSync(linkedSession: session)
            guard workspace?.workspaceId == session.workspaceId, cloudCredentialRecoveryState == nil,
                  customGuestWorkspacePauseState == nil else { throw CancellationError() }
        }

        func authorize(header: String) async throws -> MediaAssetDownloadURLResponse {
            try checkContext()
            do {
                return try await service.loadMediaAssetDownloadURL(
                    apiBaseUrl: session.apiBaseUrl, authorizationHeader: header,
                    workspaceId: session.workspaceId, mediaAssetId: asset.mediaAssetId
                )
            } catch {
                try checkContext()
                let source = technicalErrorPresentationSource(error: error)
                if case CloudSyncError.invalidResponse(let details, 404) = source,
                   details.code == "WORKSPACE_NOT_FOUND" {
                    try enterCustomGuestWorkspacePauseIfNeeded(error: source, linkedSession: session, detectedAt: Date())
                    _ = try await enterLinkedWorkspaceUnavailableRecoveryIfNeeded(
                        error: source, linkedSession: session, detectedAt: Date(), validateContext: checkContext
                    )
                }
                throw error
            }
        }

        let response: MediaAssetDownloadURLResponse
        if session.authorization.isGuest {
            response = try await authorize(header: session.authorizationHeaderValue)
        } else {
            // Refresh expired credentials without letting a background transfer sign the user out.
            response = try await withStoredAuthenticatedCredentials(validateContext: checkContext) { credentials, configuration in
                guard configuration.mode == session.configurationMode, configuration.apiBaseUrl == session.apiBaseUrl,
                      self.cloudRuntime.activeCloudSession()?.authorization == .bearer(credentials.idToken)
                else { throw CancellationError() }
                return try await authorize(header: CloudAuthorization.bearer(credentials.idToken).headerValue)
            }
        }
        try checkContext()
        guard response.mediaAsset.workspaceId == asset.workspaceId,
              response.mediaAsset.mediaAssetId == asset.mediaAssetId,
              response.mediaAsset.deletedAt == nil,
              response.mediaAsset.sha256.lowercased() == asset.sha256.lowercased(),
              response.mediaAsset.sizeBytes == asset.sizeBytes,
              response.download.method.uppercased() == "GET",
              let url = URL(string: response.download.url), url.scheme == "https", url.host != nil,
              let expiresAt = parseIsoTimestamp(value: response.download.expiresAt), expiresAt > Date() else {
            throw ReviewManagedMediaUnavailableReason.temporary
        }
        return (url, expiresAt)
    }
}
