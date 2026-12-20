import Foundation

private struct WorkspacePackageCloudContext {
    let session: CloudLinkedSession
    let workspaceId: String
}

@MainActor
extension FlashcardsStore {
    func workspaceOperationGuidanceMessage(error: Error) -> String? {
        if isRequestCancellationError(error: error) {
            return nil
        }
        if isRetryableNetworkTransportFailure(error: error) {
            return aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
        }
        return self.blockedCloudIdentityConflictMessage(error: error)
    }

    func shouldPresentWorkspaceOperationTechnicalError(error: Error) -> Bool {
        if isRequestCancellationError(error: error) {
            return false
        }

        if self.workspaceOperationGuidanceMessage(error: error) != nil {
            return false
        }

        return true
    }

    private func captureWorkspaceCloudSyncFailureIfNeeded(error: Error, trigger: CloudSyncTrigger, action: String) -> Bool {
        guard let linkedSession = self.cloudRuntime.activeCloudSession() else {
            return false
        }
        return self.captureCloudSyncFailureIfNeeded(
            error: error,
            linkedSession: linkedSession,
            fallbackCloudState: self.cloudSettings?.cloudState,
            trigger: trigger,
            action: action
        )
    }

    func listAgentApiKeys() async throws -> (connections: [AgentApiKeyConnection], instructions: String) {
        return try await self.withAuthenticatedCloudSession { session in
            let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            return try await cloudSyncService.listAgentApiKeys(
                apiBaseUrl: session.apiBaseUrl,
                bearerToken: session.bearerToken
            )
        }
    }

    func revokeAgentApiKey(connectionId: String) async throws -> (connection: AgentApiKeyConnection, instructions: String) {
        return try await self.withAuthenticatedCloudSession { session in
            let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            return try await cloudSyncService.revokeAgentApiKey(
                apiBaseUrl: session.apiBaseUrl,
                bearerToken: session.bearerToken,
                connectionId: connectionId
            )
        }
    }

    func listLinkedWorkspaces() async throws -> [CloudWorkspaceSummary] {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace switching is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        return try await self.withAuthenticatedCloudSession { session in
            let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            let account = try await cloudSyncService.fetchCloudAccount(
                apiBaseUrl: session.apiBaseUrl,
                bearerToken: session.bearerToken
            )
            self.applyCloudAccountPreferences(account: account)
            return account.workspaces
        }
    }

    func switchLinkedWorkspace(selection: CloudWorkspaceLinkSelection) async throws {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace switching is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        guard let originalSession = self.cloudRuntime.activeCloudSession() else {
            throw LocalStoreError.uninitialized("Cloud session is unavailable")
        }
        let currentWorkspaceId = self.workspace?.workspaceId
        let originalSyncGeneration = self.cloudRuntime.syncGeneration
        let selectedWorkspace = try await self.withCurrentCloudSession(
            linkedSession: originalSession,
            syncGeneration: originalSyncGeneration
        ) { session in
            let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            switch selection {
            case .existing(let workspaceId):
                return try await cloudSyncService.selectWorkspace(
                    apiBaseUrl: session.apiBaseUrl,
                    bearerToken: session.bearerToken,
                    workspaceId: workspaceId
                )
            case .createNew:
                throw LocalStoreError.validation("Creating a linked workspace from Settings requires a workspace name")
            case .createNewNamed(let name):
                return try await cloudSyncService.createWorkspace(
                    apiBaseUrl: session.apiBaseUrl,
                    bearerToken: session.bearerToken,
                    name: name
                )
            }
        }

        try self.cloudRuntime.checkSyncGeneration(originalSyncGeneration)
        try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: originalSession)
        if currentWorkspaceId == selectedWorkspace.workspaceId {
            let database = try requireLocalDatabase(database: self.database)
            let membership = try ProgressWorkspaceMembership.read(core: database.core, userId: originalSession.userId)
            if membership.retired.contains(selectedWorkspace.workspaceId) {
                try database.switchActiveWorkspace(workspace: selectedWorkspace, linkedSession: originalSession)
                self.handleProgressContextDidChange(now: Date())
            }
            return
        }

        let activeSession: CloudLinkedSession
        let transition = self.cloudRuntime.beginWorkspaceSyncTransition()
        do {
            defer { self.cloudRuntime.endWorkspaceSyncTransition(transition) }
            try await self.prepareWorkspaceScopedStateForSwitch(
                nextWorkspaceId: selectedWorkspace.workspaceId,
                transition: transition
            )
            try self.cloudRuntime.checkWorkspaceSyncTransition(transition)
            try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: originalSession)
            guard let currentSession = self.cloudRuntime.activeCloudSession() else {
                throw CancellationError()
            }
            activeSession = CloudLinkedSession(
                userId: currentSession.userId,
                workspaceId: selectedWorkspace.workspaceId,
                email: currentSession.email,
                configurationMode: currentSession.configurationMode,
                apiBaseUrl: currentSession.apiBaseUrl,
                authorization: currentSession.authorization
            )
            let database = try requireLocalDatabase(database: self.database)
            try database.switchActiveWorkspace(
                workspace: selectedWorkspace,
                linkedSession: activeSession
            )
            self.reviewPresentationResetRevision += 1
            self.cloudRuntime.setActiveCloudSession(linkedSession: activeSession)
            try self.reload()
        }

        let syncGeneration = self.cloudRuntime.syncGeneration
        self.syncStatus = .syncing
        do {
            let syncResult = try await self.withCurrentCloudSession(
                linkedSession: activeSession,
                syncGeneration: syncGeneration
            ) { refreshedSession in
                self.cloudRuntime.setActiveCloudSession(linkedSession: refreshedSession)
                return try await self.runLinkedSync(linkedSession: refreshedSession)
            }
            try await self.applyCurrentLinkedSyncResult(
                syncResult: syncResult,
                linkedSession: activeSession,
                syncGeneration: syncGeneration,
                now: Date(),
                trigger: trigger
            )
        } catch {
            guard self.cloudRuntime.isCurrentSyncGeneration(syncGeneration) else {
                throw CancellationError()
            }
            let didCapture = self.captureWorkspaceCloudSyncFailureIfNeeded(
                error: error,
                trigger: trigger,
                action: "switch_workspace_sync"
            )
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error)
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    func renameCurrentWorkspace(name: String) async throws {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace rename is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        let trimmedName = name.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedName.isEmpty {
            throw LocalStoreError.validation("Workspace name is required")
        }

        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        let renamedWorkspace = try await self.withAuthenticatedCloudSession { session in
            let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            return try await cloudSyncService.renameWorkspace(
                apiBaseUrl: session.apiBaseUrl,
                bearerToken: session.bearerToken,
                workspaceId: workspaceId,
                name: trimmedName
            )
        }

        let database = try requireLocalDatabase(database: self.database)
        _ = try database.updateWorkspaceName(workspaceId: workspaceId, name: renamedWorkspace.name)
        try self.reload()
        self.globalErrorMessage = ""
    }

    func loadCurrentWorkspaceDeletePreview() async throws -> CloudWorkspaceDeletePreview {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace deletion is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        return try await self.withAuthenticatedCloudSession { session in
            let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
            return try await cloudSyncService.loadWorkspaceDeletePreview(
                apiBaseUrl: session.apiBaseUrl,
                bearerToken: session.bearerToken,
                workspaceId: workspaceId
            )
        }
    }

    func loadCurrentWorkspaceResetProgressPreview() async throws -> CloudWorkspaceResetProgressPreview {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace progress reset is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        let preview: CloudWorkspaceResetProgressPreview
        do {
            preview = try await self.withAuthenticatedCloudSession { session in
                let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
                let syncResult = try await self.runLinkedSync(linkedSession: session)
                let now = Date()
                try await self.applySyncResultWithoutBlockingReset(
                    syncResult: syncResult,
                    now: now,
                    trigger: trigger
                )
                return try await cloudSyncService.loadWorkspaceResetProgressPreview(
                    apiBaseUrl: session.apiBaseUrl,
                    bearerToken: session.bearerToken,
                    workspaceId: workspaceId
                )
            }
        } catch {
            let didCapture = self.captureWorkspaceCloudSyncFailureIfNeeded(
                error: error,
                trigger: trigger,
                action: "load_workspace_reset_progress_preview"
            )
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }

        guard preview.confirmationText == workspaceResetProgressConfirmationText else {
            throw LocalStoreError.validation("Workspace progress reset confirmation phrase did not match the expected value")
        }

        return preview
    }

    func previewCurrentWorkspacePackageExport(
        workspaceId: String,
        request: WorkspacePackageExportRequest
    ) async throws -> WorkspacePackageExportPreviewResponse {
        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        let syncGeneration = self.cloudRuntime.syncGeneration
        var exportContext = try await self.prepareWorkspacePackageExportCloudContext(
            expectedWorkspaceId: workspaceId,
            syncGeneration: syncGeneration,
            trigger: trigger
        )
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        try Task.checkCancellation()
        let previousSyncStatus = self.syncStatus
        self.syncStatus = .syncing

        do {
            let syncResult = try await self.withCurrentCloudSession(
                linkedSession: exportContext.session,
                syncGeneration: syncGeneration
            ) { session in
                try await self.runLinkedSync(linkedSession: session)
            }
            try await self.applyCurrentLinkedSyncResult(
                syncResult: syncResult,
                linkedSession: exportContext.session,
                syncGeneration: syncGeneration,
                now: Date(),
                trigger: trigger
            )
            if let error = syncResult.deferredGuestContentFailure {
                throw error
            }
            exportContext = try await self.prepareWorkspacePackageExportCloudContext(
                expectedWorkspaceId: workspaceId,
                syncGeneration: syncGeneration,
                trigger: trigger
            )
            let validateRequest = self.workspacePackageExportRequestValidator(
                session: exportContext.session,
                syncGeneration: syncGeneration
            )
            let preview = try await cloudSyncService.previewWorkspacePackageExport(
                apiBaseUrl: exportContext.session.apiBaseUrl,
                authorizationHeader: exportContext.session.authorizationHeaderValue,
                workspaceId: exportContext.workspaceId,
                request: request,
                validateRequest: validateRequest
            )
            try validateRequest()
            self.globalErrorMessage = ""
            return preview
        } catch {
            guard self.cloudRuntime.isCurrentSyncGeneration(syncGeneration),
                  self.workspace?.workspaceId == workspaceId else {
                throw error
            }
            if isRequestCancellationError(error: error) {
                if self.syncStatus == .syncing {
                    self.syncStatus = previousSyncStatus
                }
                throw error
            }
            try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: exportContext.session)
            let didCapture = self.captureCloudSyncFailureIfNeeded(
                error: error,
                linkedSession: exportContext.session,
                fallbackCloudState: self.cloudSettings?.cloudState,
                trigger: trigger,
                action: "workspace_package_export_preview"
            )
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error, trigger: trigger)
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    func exportCurrentWorkspacePackage(
        workspaceId: String,
        syncGeneration: UUID,
        format: WorkspacePackageExportFormat,
        request: WorkspacePackageExportRequest
    ) async throws -> WorkspacePackageExportDownloadResponse {
        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        let exportContext = try await self.prepareWorkspacePackageExportCloudContext(
            expectedWorkspaceId: workspaceId,
            syncGeneration: syncGeneration,
            trigger: trigger
        )
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)

        do {
            var session = exportContext.session
            if format == .anki, request.includeStudyProgress == true {
                if case .blocked(let message) = self.syncStatus {
                    throw LocalStoreError.validation(message)
                }
                session = try await self.withCurrentCloudSession(
                    linkedSession: session,
                    syncGeneration: syncGeneration
                ) { currentSession in
                    let syncResult = try await self.runFreshLinkedSyncAfterActiveSyncSettles(linkedSession: currentSession)
                    try await self.applyCurrentLinkedSyncResult(
                        syncResult: syncResult,
                        linkedSession: currentSession,
                        syncGeneration: syncGeneration,
                        now: Date(),
                        trigger: trigger
                    )
                    if let error = syncResult.deferredGuestContentFailure {
                        throw error
                    }
                    return currentSession
                }
            }
            let validateRequest = self.workspacePackageExportRequestValidator(
                session: session,
                syncGeneration: syncGeneration
            )
            let response = try await cloudSyncService.exportWorkspacePackage(
                apiBaseUrl: session.apiBaseUrl,
                authorizationHeader: session.authorizationHeaderValue,
                workspaceId: exportContext.workspaceId,
                format: format,
                request: request,
                validateRequest: validateRequest
            )
            do {
                try validateRequest()
            } catch {
                if case .file(let fileURL) = response {
                    try FileManager.default.removeItem(at: fileURL.deletingLastPathComponent())
                }
                throw error
            }
            self.globalErrorMessage = ""
            return response
        } catch {
            guard self.cloudRuntime.isCurrentSyncGeneration(syncGeneration),
                  self.workspace?.workspaceId == workspaceId,
                  isRequestCancellationError(error: error) == false else {
                throw error
            }
            try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: exportContext.session)
            if format == .anki, workspaceAnkiExportSelectionIsEmpty(error: error) {
                self.globalErrorMessage = ""
                throw error
            }
            let didCapture = self.captureCloudSyncFailureIfNeeded(
                error: error,
                linkedSession: exportContext.session,
                fallbackCloudState: self.cloudSettings?.cloudState,
                trigger: trigger,
                action: "workspace_package_export"
            )
            self.globalErrorMessage = workspacePackageExportFailureMessage(error: error, format: format)
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    func previewCurrentWorkspacePackageImport(packageBytes: Data) async throws -> WorkspacePackageImportPreviewResponse {
        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        let importContext = try await self.prepareWorkspacePackageImportCloudContext(trigger: trigger)
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        return try await cloudSyncService.previewWorkspacePackageImport(
            apiBaseUrl: importContext.session.apiBaseUrl,
            authorizationHeader: importContext.session.authorizationHeaderValue,
            workspaceId: importContext.workspaceId,
            packageBytes: packageBytes
        )
    }

    func confirmCurrentWorkspacePackageImport(
        packageBytes: Data,
        options: WorkspacePackageImportConfirmOptions
    ) async throws -> WorkspacePackageImportConfirmResponse {
        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        var importContext = try await self.prepareWorkspacePackageImportCloudContext(trigger: trigger)
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
        self.syncStatus = .syncing

        do {
            let preConfirmSyncResult = try await self.runLinkedSyncPreservingSessionContext(
                linkedSession: importContext.session
            )
            try await self.applySyncResultWithoutBlockingReset(
                syncResult: preConfirmSyncResult,
                now: Date(),
                trigger: trigger
            )
            if let error = preConfirmSyncResult.guestFirstCardAdditionAdoptionFailure {
                throw error
            }
            importContext = try await self.prepareWorkspacePackageImportCloudContext(trigger: trigger)
            self.syncStatus = .syncing

            let response = try await cloudSyncService.confirmWorkspacePackageImport(
                apiBaseUrl: importContext.session.apiBaseUrl,
                authorizationHeader: importContext.session.authorizationHeaderValue,
                workspaceId: importContext.workspaceId,
                packageBytes: packageBytes,
                options: options
            )
            if response.summary.cardCount > 0 {
                self.refreshFirstCardAdditionOnboardingAfterCloudWrite(session: importContext.session)
            }
            let postConfirmSyncResult = try await self.runLinkedSyncPreservingSessionContext(
                linkedSession: importContext.session
            )
            try await self.applySyncResultWithoutBlockingReset(
                syncResult: postConfirmSyncResult,
                now: Date(),
                trigger: trigger
            )
            return response
        } catch {
            let didCapture = self.captureCloudSyncFailureIfNeeded(
                error: error,
                linkedSession: importContext.session,
                fallbackCloudState: self.cloudSettings?.cloudState,
                trigger: trigger,
                action: "workspace_package_import"
            )
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error, trigger: trigger)
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    func deleteCurrentWorkspace(confirmationText: String) async throws {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace deletion is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        let localWorkspaceId = try requireWorkspaceId(workspace: self.workspace)
        try self.cloudRuntime.beginWorkspaceDeletion(workspaceId: localWorkspaceId)
        defer {
            self.cloudRuntime.endWorkspaceDeletion(workspaceId: localWorkspaceId)
        }
        self.syncStatus = .syncing

        do {
            try await self.cloudRuntime.cancelActiveCloudSyncForWorkspaceDeletion()
            try Task.checkCancellation()
            try self.throwIfCloudCredentialRecoveryRequired()
            self.cloudRuntime.cancelForWorkspaceSwitch()
            let deleteResult = try await self.withAuthenticatedCloudSession { session in
                try Task.checkCancellation()
                let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
                let response = try await cloudSyncService.deleteWorkspace(
                    apiBaseUrl: session.apiBaseUrl,
                    bearerToken: session.bearerToken,
                    workspaceId: localWorkspaceId,
                    confirmationText: confirmationText
                )
                guard response.ok,
                    response.deletedWorkspaceId == localWorkspaceId,
                    response.workspace.workspaceId != localWorkspaceId else {
                    throw LocalStoreError.validation("Workspace deletion did not confirm the deleted workspace and its replacement")
                }
                return (session, response)
            }

            let replacementSession = CloudLinkedSession(
                userId: deleteResult.0.userId,
                workspaceId: deleteResult.1.workspace.workspaceId,
                email: deleteResult.0.email,
                configurationMode: deleteResult.0.configurationMode,
                apiBaseUrl: deleteResult.0.apiBaseUrl,
                authorization: deleteResult.0.authorization
            )
            let database = try requireLocalDatabase(database: self.database)
            await self.prepareWorkspaceScopedStateForSwitch(nextWorkspaceId: replacementSession.workspaceId)
            try database.replaceLocalWorkspaceAfterRemoteDelete(
                localWorkspaceId: localWorkspaceId,
                replacementWorkspace: deleteResult.1.workspace,
                linkedSession: replacementSession
            )
            self.cloudRuntime.setActiveCloudSession(linkedSession: replacementSession)
            try self.reload()
            self.cloudRuntime.endWorkspaceDeletion(workspaceId: localWorkspaceId)
            try Task.checkCancellation()
            let syncResult = try await self.runLinkedSync(linkedSession: replacementSession)
            try await self.applySyncResultWithoutBlockingReset(
                syncResult: syncResult,
                now: Date(),
                trigger: trigger
            )
        } catch {
            let didCapture = self.captureWorkspaceCloudSyncFailureIfNeeded(
                error: error,
                trigger: trigger,
                action: "delete_workspace_sync"
            )
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error)
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    func resetCurrentWorkspaceProgress(confirmationText: String) async throws {
        guard self.cloudSettings?.cloudState == .linked else {
            throw LocalStoreError.validation("Workspace progress reset is available only for linked cloud workspaces")
        }

        let trigger = self.technicalErrorModalCloudSyncTrigger(now: Date())
        if self.cloudRuntime.activeCloudSession() == nil {
            try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
        }

        let localWorkspaceId = try requireWorkspaceId(workspace: self.workspace)
        self.syncStatus = .syncing

        do {
            let resetResult = try await self.withAuthenticatedCloudSession { session in
                let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.dependencies.cloudSyncService)
                let syncResult = try await self.runLinkedSync(linkedSession: session)
                let now = Date()
                try await self.applySyncResultWithoutBlockingReset(
                    syncResult: syncResult,
                    now: now,
                    trigger: trigger
                )
                let response = try await cloudSyncService.resetWorkspaceProgress(
                    apiBaseUrl: session.apiBaseUrl,
                    bearerToken: session.bearerToken,
                    workspaceId: localWorkspaceId,
                    confirmationText: confirmationText
                )
                return (session, response)
            }

            if resetResult.1.ok && self.workspace?.workspaceId == localWorkspaceId {
                self.reviewPresentationResetRevision += 1
            }
            let syncResult = try await self.runLinkedSync(linkedSession: resetResult.0)
            try await self.applySyncResultWithoutBlockingReset(
                syncResult: syncResult,
                now: Date(),
                trigger: trigger
            )
            self.globalErrorMessage = ""

            if resetResult.1.ok == false {
                throw LocalStoreError.validation("Workspace progress reset did not return ok=true")
            }
        } catch {
            let didCapture = self.captureWorkspaceCloudSyncFailureIfNeeded(
                error: error,
                trigger: trigger,
                action: "reset_workspace_progress_sync"
            )
            self.syncStatus = self.transitionSyncStatusForCloudFailure(error: error)
            self.globalErrorMessage = Flashcards.errorMessage(error: error)
            throw didCapture ? markTechnicalErrorObserved(error: error) : error
        }
    }

    private func prepareWorkspacePackageImportCloudContext(
        trigger: CloudSyncTrigger
    ) async throws -> WorkspacePackageCloudContext {
        let session: CloudLinkedSession
        switch self.cloudSettings?.cloudState {
        case .linked:
            if self.cloudRuntime.activeCloudSession() == nil {
                try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
            }
            session = try await self.withAuthenticatedCloudSession { cloudSession in
                cloudSession
            }
        case .guest:
            let restoreResult = try await self.restoreGuestCloudSessionIfNeeded(trigger: trigger)
            session = restoreResult.session
        case .disconnected, .linkingReady, nil:
            throw LocalStoreError.validation(
                aiSettingsLocalized(
                    "settings.workspace.import.cloudRequired",
                    "Media ZIP import requires a cloud account in this version."
                )
            )
        }

        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        guard workspaceId == session.workspaceId else {
            throw LocalStoreError.validation(
                "Workspace package import requires the current workspace to match the active cloud session."
            )
        }

        return WorkspacePackageCloudContext(session: session, workspaceId: workspaceId)
    }

    private func workspacePackageExportRequestValidator(
        session: CloudLinkedSession,
        syncGeneration: UUID
    ) -> CloudRequestValidator {
        {
            try self.cloudRuntime.checkSyncGeneration(syncGeneration)
            try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: session)
            guard self.workspace?.workspaceId == session.workspaceId else {
                throw CancellationError()
            }
            if session.authorization.isGuest {
                let database = try requireLocalDatabase(database: self.database)
                if try database.guestFirstCardAdditionAdoption(session: session) != nil,
                   try !database.outboxStore.pendingUserAdditions(
                       workspaceId: session.workspaceId,
                       installationId: database.workspaceSettingsStore.loadCloudSettings().installationId,
                       operationIds: nil
                   ).isEmpty {
                    throw GuestFirstCardAdditionAdoptionError.requestFailed(
                        "Sync the cards in this workspace before exporting."
                    )
                }
            }
        }
    }

    private func prepareWorkspacePackageExportCloudContext(
        expectedWorkspaceId: String,
        syncGeneration: UUID,
        trigger: CloudSyncTrigger
    ) async throws -> WorkspacePackageCloudContext {
        try self.cloudRuntime.checkSyncGeneration(syncGeneration)
        let session: CloudLinkedSession
        switch self.cloudSettings?.cloudState {
        case .linked:
            if self.cloudRuntime.activeCloudSession() == nil {
                try await self.restoreCloudLinkFromStoredCredentials(trigger: trigger)
            }
            try self.cloudRuntime.checkSyncGeneration(syncGeneration)
            guard let activeSession = self.cloudRuntime.activeCloudSession() else {
                throw LocalStoreError.uninitialized("Cloud session is unavailable")
            }
            session = try await self.withCurrentCloudSession(
                linkedSession: activeSession,
                syncGeneration: syncGeneration
            ) { cloudSession in
                cloudSession
            }
        case .guest:
            let restoreResult = try await self.restoreGuestCloudSessionIfNeeded(trigger: trigger)
            session = restoreResult.session
        case .disconnected, .linkingReady, nil:
            throw LocalStoreError.validation(
                aiSettingsLocalized(
                    "settings.workspace.export.cloudRequired",
                    "Media package export requires a cloud account in this version."
                )
            )
        }

        try self.cloudRuntime.checkSyncGeneration(syncGeneration)
        try self.cloudRuntime.checkCurrentLinkedSyncSession(linkedSession: session)
        let workspaceId = try requireWorkspaceId(workspace: self.workspace)
        guard workspaceId == session.workspaceId, workspaceId == expectedWorkspaceId else {
            throw LocalStoreError.validation(
                "Workspace package export requires the selected workspace to stay active in the cloud session."
            )
        }

        return WorkspacePackageCloudContext(session: session, workspaceId: workspaceId)
    }
}
