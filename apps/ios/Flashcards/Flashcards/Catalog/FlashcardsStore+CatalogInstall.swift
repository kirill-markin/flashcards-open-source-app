import Foundation

/// The install routes answered that this deck version left the catalog.
enum CatalogDeckInstallError: LocalizedError {
    case deckUnavailable(packageVersionId: String, underlyingError: Error)

    var errorDescription: String? {
        switch self {
        case .deckUnavailable(let packageVersionId, let underlyingError):
            return "Catalog package version \(packageVersionId) is no longer available to install: \(errorMessage(error: underlyingError))"
        }
    }
}

@MainActor
extension FlashcardsStore {
    /// Installs a public deck version into the current workspace with the default options, unless
    /// that workspace already holds the package, then syncs so its cards are local before Review.
    /// A person without a cloud session gets a guest one, the same way AI chat does.
    func installCatalogDeckIntoCurrentWorkspace(
        packageVersionId: String,
        onStage: (AnalyticsCatalogInstallStage) -> Void
    ) async throws {
        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        let session = try await self.cloudSessionForCatalogInstall(trigger: trigger)
        onStage(.preview)
        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        guard workspaceId == session.workspaceId else {
            throw LocalStoreError.validation(
                "Catalog install requires the current workspace to match the active cloud session. workspaceId=\(workspaceId) sessionWorkspaceId=\(session.workspaceId)"
            )
        }
        guard let installationId = self.cloudSettings?.installationId else {
            throw LocalStoreError.uninitialized("Catalog install requires cloud settings with an installation id")
        }
        let replicaId = try workspacePackageImportReplicaId(workspaceId: workspaceId, installationId: installationId)

        var didStartSync = false
        do {
            try await self.withCloudSessionPreservingStableContext(linkedSession: session) { refreshedSession in
                onStage(.preview)
                let installContext = try await withCatalogDeckUnavailableMapping(packageVersionId: packageVersionId) {
                    try await cloudSyncService.loadCatalogPackageInstallContext(
                        apiBaseUrl: refreshedSession.apiBaseUrl,
                        authorizationHeader: refreshedSession.authorizationHeaderValue,
                        packageVersionId: packageVersionId
                    )
                }
                guard let workspaceContext = installContext.workspaces.first(where: { $0.workspaceId == workspaceId }) else {
                    throw LocalStoreError.validation(
                        "Catalog install context does not list the current workspace. workspaceId=\(workspaceId) packageVersionId=\(packageVersionId)"
                    )
                }
                if workspaceContext.previousInstall != nil {
                    return
                }

                onStage(.preinstallSync)
                if refreshedSession.authorization.isGuest,
                   try requireLocalDatabase(database: self.database)
                    .guestFirstCardAdditionAdoption(session: refreshedSession) != nil {
                    let result = try await self.runFreshLinkedSyncAfterActiveSyncSettles(linkedSession: refreshedSession)
                    try await self.applySyncResultWithoutBlockingReset(syncResult: result, now: Date(), trigger: trigger)
                    if let error = result.guestFirstCardAdditionAdoptionFailure {
                        throw error
                    }
                    try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: refreshedSession)
                }
                onStage(.install)
                let installId = UUID().uuidString.lowercased()
                let installedAt = formatIsoTimestamp(date: Date())
                let response = try await withCatalogDeckUnavailableMapping(packageVersionId: packageVersionId) {
                    try await cloudSyncService.installCatalogPackageVersion(
                        apiBaseUrl: refreshedSession.apiBaseUrl,
                        authorizationHeader: refreshedSession.authorizationHeaderValue,
                        workspaceId: workspaceId,
                        packageVersionId: packageVersionId,
                        request: CatalogPackageInstallRequest(
                            installId: installId,
                            installedAt: installedAt,
                            clientUpdatedAt: installedAt,
                            lastModifiedByReplicaId: replicaId,
                            operationIdPrefix: installId,
                            addImportTag: false,
                            removeTags: []
                        )
                    )
                }
                guard response.summary.installId == installId else {
                    throw LocalStoreError.validation(
                        "Catalog install returned install \(response.summary.installId), but the request sent \(installId). packageVersionId=\(packageVersionId)"
                    )
                }
                if response.summary.cardCount > 0 {
                    self.refreshFirstCardAdditionOnboardingAfterCloudWrite(session: refreshedSession)
                }
            }

            onStage(.postinstallSync)
            self.syncStatus = .syncing
            didStartSync = true
            // A sync already running may have pulled before the install, so this waits for a new one.
            let syncResult = try await self.withCloudSessionPreservingStableContext(linkedSession: session) { refreshedSession in
                try await self.runFreshLinkedSyncAfterActiveSyncSettles(linkedSession: refreshedSession)
            }
            try await self.applySyncResultWithoutBlockingReset(syncResult: syncResult, now: Date(), trigger: trigger)
        } catch {
            if isRequestCancellationError(error: error) {
                if didStartSync {
                    self.syncStatus = .idle
                }
                throw error
            }
            if didStartSync {
                self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error, trigger: trigger)
            }
            if error is CatalogDeckInstallError {
                throw error
            }
            let didCapture = self.captureCloudSyncFailureIfNeeded(
                error: error,
                linkedSession: session,
                fallbackCloudState: self.cloudSettings?.cloudState,
                trigger: trigger,
                action: "catalog_deck_install"
            )
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    func catalogInstallFailureReason(error: Error, stage: AnalyticsCatalogInstallStage) -> AnalyticsCatalogInstallFailureReason {
        let source = technicalErrorPresentationSource(error: error)
        if source is CatalogDeckInstallError { return .packageUnavailable }
        if isRequestCancellationError(error: source) { return .cancelled }
        if let code = flashcardsURLErrorCode(error: source, remainingDepth: 4) {
            switch code {
            case .notConnectedToInternet, .dataNotAllowed, .internationalRoamingOff: return .offline
            case .timedOut: return .timeout
            default: return .networkError
            }
        }

        let diagnostics = CloudSyncFailurePolicy.diagnostics(error: source)
        if diagnostics.backendCode == "WORKSPACE_NOT_FOUND" || diagnostics.backendCode == "WORKSPACE_SELECTION_REQUIRED" {
            return .workspaceUnavailable
        }
        if let status = diagnostics.statusCode {
            switch status {
            case 401, 403: return .unauthorized
            case 408, 504: return .timeout
            case 409: return .conflict
            case 429: return .rateLimited
            case 507: return .storageError
            case 500...: return .serverError
            default: return .contractError
            }
        }

        switch source {
        case LocalStoreError.database, LocalStoreError.storageFull:
            return .storageError
        case LocalStoreError.validation(let message):
            if self.cloudCredentialRecoveryState?.reason == .linkedWorkspaceUnavailable,
               self.isCloudCredentialRecoveryValidation(source) {
                return .workspaceUnavailable
            }
            if self.isCustomGuestWorkspacePaused, message == localizedCustomGuestWorkspacePauseMessage() {
                return .workspaceUnavailable
            }
            return stage == .preview ? .workspaceUnavailable : .contractError
        case LocalStoreError.uninitialized, LocalStoreError.notFound:
            return stage == .preview ? .workspaceUnavailable : .contractError
        case is DecodingError, is EncodingError, is CloudConfigurationError, is CloudSyncError, is CloudAuthError, is GuestCloudAuthError:
            return .contractError
        default:
            return .serverError
        }
    }

    private func cloudSessionForCatalogInstall(trigger: CloudSyncTrigger) async throws -> CloudLinkedSession {
        try self.throwIfCloudCredentialRecoveryRequired()
        try self.throwIfCustomGuestWorkspacePaused()
        if case .blocked(let message) = self.syncStatus {
            throw LocalStoreError.validation(message)
        }
        if self.cloudSettings?.cloudState == .linked {
            return try await self.prepareAuthenticatedCloudSessionForAI()
        }

        return try await self.restoreGuestCloudSessionIfNeeded(trigger: trigger).session
    }
}

/// Only the install routes can report the deck itself gone; every other failure stays raw.
@MainActor
private func withCatalogDeckUnavailableMapping<Result>(
    packageVersionId: String,
    operation: () async throws -> Result
) async throws -> Result {
    do {
        return try await operation()
    } catch {
        if isCatalogDeckUnavailableError(error: error) {
            throw CatalogDeckInstallError.deckUnavailable(packageVersionId: packageVersionId, underlyingError: error)
        }
        throw error
    }
}
