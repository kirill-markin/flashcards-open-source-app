import Foundation
import Observation

@MainActor
struct CloudSyncOperationState {
    let id: String
    let linkedSession: CloudLinkedSession
    let task: Task<CloudSyncResult, Error>
}

struct CloudCredentialOwnership: Equatable {
    let configuration: CloudServiceConfiguration
    let revision: UUID
}

@MainActor
private struct CloudCredentialLookupState {
    let id: UUID
    let task: Task<CloudCredentialSnapshot, Error>
}

@MainActor
struct CloudCredentialRefreshState {
    let id: UUID
    let ownership: CloudCredentialOwnership
    let refreshToken: String
    let task: Task<CloudCredentialSnapshot, Error>
}

@MainActor
struct CloudSessionRuntimeState {
    var activeCloudSession: CloudLinkedSession?
    var activeCloudSyncTask: CloudSyncOperationState?
    var pendingCloudResync: Bool
    var activeCloudLinkTask: CloudLinkTransitionState?
    var activeWorkspaceCompletionTask: CloudWorkspaceCompletionState?
    var activeAIChatSessionPreparation: AIChatSessionPreparationState?
    var activeGuestCloudSessionPreparation: GuestCloudSessionPreparationState?
    var activeGuestCloudSessionCreation: GuestCloudSessionCreationState?
    var activeCloudCredentialRefresh: CloudCredentialRefreshState?
}

@MainActor
@Observable
final class CloudSessionRuntime {
    private let cloudAuthService: any CloudAuthServing
    private let cloudSyncService: (any CloudSyncServing)?
    private let credentialStore: any CredentialStoring
    @ObservationIgnored var onMediaSessionChange: ((CloudLinkedSession?) -> Void)?
    @ObservationIgnored private(set) var state: CloudSessionRuntimeState
    @ObservationIgnored private var credentialOwnershipRevision = UUID()
    @ObservationIgnored private var activeCloudCredentialLookup: CloudCredentialLookupState?
    @ObservationIgnored private var activeReviewHistoryTask: Task<Void, Never>?
    @ObservationIgnored private var pendingReviewHistory: (@MainActor () async -> Void)?
    private(set) var syncGeneration = UUID()
    private var linkRestorationGeneration: UUID?
    private var guestRestorationGeneration: UUID?
    private var workspaceSyncTransition: UUID? {
        didSet { self.onMediaSessionChange?(nil) }
    }
    @ObservationIgnored private(set) var workspaceIdPendingDeletion: String? = nil {
        didSet { self.onMediaSessionChange?(nil) }
    }

    var isRestoringSession: Bool {
        self.linkRestorationGeneration == self.syncGeneration
            || self.guestRestorationGeneration == self.syncGeneration
    }

    func mediaTransfersBlocked(workspaceId: String) -> Bool {
        self.workspaceSyncTransition != nil || self.workspaceIdPendingDeletion == workspaceId
    }

    init(
        cloudAuthService: any CloudAuthServing,
        cloudSyncService: (any CloudSyncServing)?,
        credentialStore: any CredentialStoring
    ) {
        self.cloudAuthService = cloudAuthService
        self.cloudSyncService = cloudSyncService
        self.credentialStore = credentialStore
        self.state = CloudSessionRuntimeState(
            activeCloudSession: nil,
            activeCloudSyncTask: nil,
            pendingCloudResync: false,
            activeCloudLinkTask: nil,
            activeWorkspaceCompletionTask: nil,
            activeAIChatSessionPreparation: nil,
            activeGuestCloudSessionPreparation: nil,
            activeGuestCloudSessionCreation: nil,
            activeCloudCredentialRefresh: nil
        )
    }

    func sendCode(email: String, configuration: CloudServiceConfiguration) async throws -> CloudSendCodeResult {
        try await self.cloudAuthService.sendCode(
            email: email,
            authBaseUrl: configuration.authBaseUrl
        )
    }

    func verifyCode(
        challenge: CloudOtpChallenge,
        code: String,
        configuration: CloudServiceConfiguration
    ) async throws -> CloudVerifiedAuthContext {
        let credentials = try await self.cloudAuthService.verifyCode(
            challenge: challenge,
            code: code,
            authBaseUrl: configuration.authBaseUrl
        )

        return CloudVerifiedAuthContext(
            apiBaseUrl: configuration.apiBaseUrl,
            credentials: credentials
        )
    }

    func fetchCloudAccount(
        verifiedContext: CloudVerifiedAuthContext
    ) async throws -> CloudAccountSnapshot {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.cloudSyncService)
        return try await cloudSyncService.fetchCloudAccount(
            apiBaseUrl: verifiedContext.apiBaseUrl,
            bearerToken: verifiedContext.credentials.idToken
        )
    }

    func selectOrCreateWorkspace(
        linkContext: CloudWorkspaceLinkContext,
        selection: CloudWorkspaceLinkSelection,
        localWorkspaceName: String
    ) async throws -> CloudWorkspaceSummary {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.cloudSyncService)

        switch selection {
        case .existing(let workspaceId):
            return try await cloudSyncService.selectWorkspace(
                apiBaseUrl: linkContext.apiBaseUrl,
                bearerToken: linkContext.credentials.idToken,
                workspaceId: workspaceId
            )
        case .createNew:
            return try await cloudSyncService.createWorkspace(
                apiBaseUrl: linkContext.apiBaseUrl,
                bearerToken: linkContext.credentials.idToken,
                name: localWorkspaceName
            )
        case .createNewNamed(let name):
            return try await cloudSyncService.createWorkspace(
                apiBaseUrl: linkContext.apiBaseUrl,
                bearerToken: linkContext.credentials.idToken,
                name: name
            )
        }
    }

    func saveCredentials(credentials: StoredCloudCredentials) throws {
        self.cancelReviewHistory()
        self.invalidateCloudCredentialRefresh()
        try self.credentialStore.saveCredentials(credentials: credentials)
    }

    func takeCredentialsForReset() throws -> StoredCloudCredentials? {
        // A refresh may have rotated the token remotely before its replacement reaches Keychain.
        guard self.state.activeCloudCredentialRefresh == nil else {
            throw LocalStoreError.validation("Credentials are refreshing. Retry the account or server change after refresh finishes.")
        }
        self.cancelReviewHistory()
        self.invalidateCloudCredentialRefresh()
        return try self.credentialStore.takeCredentialsForReset()
    }

    func clearCredentials() throws {
        self.cancelReviewHistory()
        self.invalidateCloudCredentialRefresh()
        try self.credentialStore.clearCredentials()
    }

    func loadCredentials() throws -> StoredCloudCredentials? {
        try self.credentialStore.loadCredentials()
    }

    func credentialOwnership(configuration: CloudServiceConfiguration) -> CloudCredentialOwnership {
        CloudCredentialOwnership(configuration: configuration, revision: self.credentialOwnershipRevision)
    }

    func checkCredentialOwnership(_ ownership: CloudCredentialOwnership) throws {
        try Task.checkCancellation()
        guard self.credentialOwnershipRevision == ownership.revision else {
            throw CancellationError()
        }
    }

    func loadCredentialSnapshot(ownership: CloudCredentialOwnership) async throws -> CloudCredentialSnapshot {
        try self.checkCredentialOwnership(ownership)
        while true {
            let lookup = self.activeCloudCredentialLookup ?? self.startCloudCredentialLookup()
            let result = await lookup.task.result
            try self.checkCredentialOwnership(ownership)
            let snapshot = try result.get()
            if self.credentialStore.revision == snapshot.revision {
                return snapshot
            }
        }
    }

    private func startCloudCredentialLookup() -> CloudCredentialLookupState {
        let id = UUID()
        let task = Task { @MainActor in
            defer {
                if self.activeCloudCredentialLookup?.id == id {
                    self.activeCloudCredentialLookup = nil
                }
            }
            return try await self.credentialStore.loadCredentialSnapshot()
        }
        let lookup = CloudCredentialLookupState(id: id, task: task)
        self.activeCloudCredentialLookup = lookup
        return lookup
    }

    func refreshCloudCredentials(
        forceRefresh: Bool,
        configuration: CloudServiceConfiguration,
        now: Date
    ) async throws -> StoredCloudCredentials {
        guard let credentials = try await self.refreshCloudCredentials(
            forceRefresh: forceRefresh,
            ownership: self.credentialOwnership(configuration: configuration),
            now: now,
            validateContext: {}
        ) else {
            throw LocalStoreError.uninitialized("Cloud credentials are unavailable")
        }
        return credentials
    }

    func refreshCloudCredentials(
        forceRefresh: Bool,
        ownership: CloudCredentialOwnership,
        now: Date,
        validateContext: @MainActor () throws -> Void
    ) async throws -> StoredCloudCredentials? {
        try self.checkCredentialOwnership(ownership)
        try validateContext()
        let snapshot = try await self.loadCredentialSnapshot(ownership: ownership)
        try validateContext()
        guard let credentials = snapshot.credentials else {
            return nil
        }
        guard forceRefresh || shouldRefreshCloudIdToken(idTokenExpiresAt: credentials.idTokenExpiresAt, now: now) else {
            return credentials
        }

        let task: Task<CloudCredentialSnapshot, Error>
        if let activeRefresh = self.state.activeCloudCredentialRefresh,
           activeRefresh.ownership == ownership,
           activeRefresh.refreshToken == credentials.refreshToken {
            task = activeRefresh.task
        } else {
            task = self.startCloudCredentialRefresh(
                credentials: credentials,
                expectedRevision: snapshot.revision,
                ownership: ownership
            )
        }
        let result = await task.result
        try self.checkCredentialOwnership(ownership)
        try validateContext()
        let refreshed = try result.get()
        guard self.credentialStore.revision == refreshed.revision else {
            throw CancellationError()
        }
        return refreshed.credentials
    }

    // The shared task owns durable rotation even if an individual caller stops waiting.
    private func startCloudCredentialRefresh(
        credentials: StoredCloudCredentials,
        expectedRevision: UUID,
        ownership: CloudCredentialOwnership
    ) -> Task<CloudCredentialSnapshot, Error> {
        let id = UUID()
        let task = Task { @MainActor in
            defer {
                if self.state.activeCloudCredentialRefresh?.id == id {
                    self.state.activeCloudCredentialRefresh = nil
                }
            }

            try self.checkCredentialOwnership(ownership)
            let refreshedToken = try await self.cloudAuthService.refreshIdToken(
                refreshToken: credentials.refreshToken,
                authBaseUrl: ownership.configuration.authBaseUrl
            )
            try self.checkCredentialOwnership(ownership)
            let updatedCredentials = StoredCloudCredentials(
                refreshToken: refreshedToken.rotatedRefreshToken ?? credentials.refreshToken,
                idToken: refreshedToken.idToken,
                idTokenExpiresAt: refreshedToken.idTokenExpiresAt
            )
            let revision = try await self.credentialStore.replaceCredentialsForRefresh(
                credentials: updatedCredentials,
                replacing: credentials,
                expectedRevision: expectedRevision
            )
            try self.checkCredentialOwnership(ownership)
            if self.credentialStore.revision == revision,
               let session = self.state.activeCloudSession,
               session.configurationMode == ownership.configuration.mode,
               session.apiBaseUrl == ownership.configuration.apiBaseUrl,
               session.authorization.isGuest == false {
                _ = try self.sessionWithUpdatedBearerToken(credentials: updatedCredentials)
            }
            return CloudCredentialSnapshot(credentials: updatedCredentials, revision: revision)
        }
        self.state.activeCloudCredentialRefresh = CloudCredentialRefreshState(
            id: id,
            ownership: ownership,
            refreshToken: credentials.refreshToken,
            task: task
        )
        return task
    }

    private func invalidateCloudCredentialRefresh() {
        self.credentialOwnershipRevision = UUID()
        self.activeCloudCredentialLookup?.task.cancel()
        self.activeCloudCredentialLookup = nil
        self.state.activeCloudCredentialRefresh?.task.cancel()
        self.state.activeCloudCredentialRefresh = nil
    }

    func prepareAuthenticatedCloudSessionForAI(
        restoreCloudLink: @escaping @MainActor () async throws -> Void,
        resolveSession: @escaping @MainActor () async throws -> CloudLinkedSession
    ) async throws -> CloudLinkedSession {
        if let activePreparation = self.state.activeAIChatSessionPreparation {
            return try await activePreparation.task.value
        }

        let needsRestore = self.state.activeCloudSession == nil
        let preparation = AIChatSessionPreparationState(
            id: UUID().uuidString.lowercased(),
            task: Task { @MainActor in
                if needsRestore {
                    try await restoreCloudLink()
                }

                return try await resolveSession()
            }
        )
        self.state.activeAIChatSessionPreparation = preparation

        do {
            let session = try await preparation.task.value
            if self.state.activeAIChatSessionPreparation?.id == preparation.id {
                self.state.activeAIChatSessionPreparation = nil
            }
            return session
        } catch {
            if self.state.activeAIChatSessionPreparation?.id == preparation.id {
                self.state.activeAIChatSessionPreparation = nil
            }
            throw error
        }
    }

    func prepareGuestCloudSession(
        operation: @escaping @MainActor () async throws -> GuestCloudSessionRestoreResult
    ) async throws -> GuestCloudSessionRestoreResult {
        if let activePreparation = self.state.activeGuestCloudSessionPreparation {
            return try await activePreparation.task.value
        }

        let preparation = GuestCloudSessionPreparationState(
            id: UUID().uuidString.lowercased(),
            task: Task { @MainActor in
                try await operation()
            }
        )
        self.state.activeGuestCloudSessionPreparation = preparation
        self.guestRestorationGeneration = self.syncGeneration
        defer {
            if self.state.activeGuestCloudSessionPreparation?.id == preparation.id {
                self.state.activeGuestCloudSessionPreparation = nil
                self.guestRestorationGeneration = nil
            }
        }
        return try await preparation.task.value
    }

    /**
     * The single gate every guest session creation on this install enters.
     *
     * Two creations running at once carry the same persisted idempotency key, and the second one
     * rotates the session the first one created: the same guest user and workspace come back, but the
     * token that was already stored is revoked. A caller that arrives while a creation is in flight
     * therefore joins it and receives that one session instead of starting a second creation.
     */
    func createGuestCloudSession(
        operation: @escaping @MainActor () async throws -> StoredGuestCloudSession
    ) async throws -> StoredGuestCloudSession {
        if let activeCreation = self.state.activeGuestCloudSessionCreation {
            return try await activeCreation.task.value
        }

        let creation = GuestCloudSessionCreationState(
            id: UUID().uuidString.lowercased(),
            task: Task { @MainActor in
                try await operation()
            }
        )
        self.state.activeGuestCloudSessionCreation = creation

        do {
            let createdGuestSession = try await creation.task.value
            if self.state.activeGuestCloudSessionCreation?.id == creation.id {
                self.state.activeGuestCloudSessionCreation = nil
            }
            return createdGuestSession
        } catch {
            if self.state.activeGuestCloudSessionCreation?.id == creation.id {
                self.state.activeGuestCloudSessionCreation = nil
            }
            throw error
        }
    }

    func runCloudLinkTransition(
        operation: @escaping @MainActor () async throws -> Void
    ) async throws {
        if let activeCloudLinkTask = self.state.activeCloudLinkTask {
            try await activeCloudLinkTask.task.value
            return
        }

        let linkTransition = CloudLinkTransitionState(
            id: UUID().uuidString.lowercased(),
            task: Task { @MainActor in
                // The same head window `runWorkspaceCompletion` guards below, and it matters more
                // here: a body of this task can reach a workspace write with nothing suspending in
                // front of it, and for such a write this read is the only one it gets.
                try Task.checkCancellation()
                return try await operation()
            }
        )
        self.state.activeCloudLinkTask = linkTransition
        self.linkRestorationGeneration = self.syncGeneration
        defer {
            if self.state.activeCloudLinkTask?.id == linkTransition.id {
                self.state.activeCloudLinkTask = nil
                self.linkRestorationGeneration = nil
            }
        }
        try await linkTransition.task.value
    }

    func runWorkspaceCompletion(
        operation: @escaping @MainActor () async throws -> CloudWorkspaceSummary
    ) async throws -> CloudWorkspaceSummary {
        if let activeWorkspaceCompletionTask = self.state.activeWorkspaceCompletionTask {
            let generation = self.syncGeneration
            do {
                return try await activeWorkspaceCompletionTask.task.value
            } catch is GuestUpgradeDraftBindingRequired {
                // Recovery stopped before migration. Only one waiting sign-in may take over its checkpoint.
                try self.checkSyncGeneration(generation)
                if let current = self.state.activeWorkspaceCompletionTask, current.id != activeWorkspaceCompletionTask.id {
                    return try await current.task.value
                }
            }
        }

        let workspaceCompletion = CloudWorkspaceCompletionState(
            id: UUID().uuidString.lowercased(),
            task: Task { @MainActor in
                // Cancellation has two windows here, and only one of them is an await. This is the
                // other one: a cancel that lands between creating this task and its first scheduled
                // run leaves the body starting from the top with `Task.isCancelled` already true and
                // no suspension left to rethrow at. The bodies re-check it after their own awaits.
                try Task.checkCancellation()
                return try await operation()
            }
        )
        self.state.activeWorkspaceCompletionTask = workspaceCompletion

        do {
            let workspace = try await workspaceCompletion.task.value
            if self.state.activeWorkspaceCompletionTask?.id == workspaceCompletion.id {
                self.state.activeWorkspaceCompletionTask = nil
            }
            return workspace
        } catch {
            if self.state.activeWorkspaceCompletionTask?.id == workspaceCompletion.id {
                self.state.activeWorkspaceCompletionTask = nil
            }
            throw error
        }
    }

    func waitForActiveCloudLinkTransitionIfNeeded() async throws -> Bool {
        guard let activeCloudLinkTask = self.state.activeCloudLinkTask else {
            return false
        }

        try await activeCloudLinkTask.task.value
        return true
    }

    func waitForActiveCloudCompletionIfNeeded() async throws -> Bool {
        if let activeWorkspaceCompletionTask = self.state.activeWorkspaceCompletionTask {
            _ = try await activeWorkspaceCompletionTask.task.value
            return true
        }

        if let activeCloudLinkTask = self.state.activeCloudLinkTask {
            try await activeCloudLinkTask.task.value
            return true
        }

        return false
    }

    func storedLinkedSession(
        cloudSettings: CloudSettings?,
        configuration: CloudServiceConfiguration,
        bearerToken: String
    ) throws -> CloudLinkedSession {
        guard let cloudSettings else {
            throw LocalStoreError.uninitialized("Cloud settings are unavailable")
        }
        guard cloudSettings.cloudState == .linked else {
            throw LocalStoreError.uninitialized("Cloud account is not linked")
        }
        guard let linkedUserId = cloudSettings.linkedUserId, linkedUserId.isEmpty == false else {
            throw LocalStoreError.uninitialized("Linked user is unavailable")
        }
        let activeWorkspaceId = cloudSettings.activeWorkspaceId ?? cloudSettings.linkedWorkspaceId
        guard let activeWorkspaceId, activeWorkspaceId.isEmpty == false else {
            throw LocalStoreError.uninitialized("Linked workspace is unavailable")
        }

        let linkedSession = CloudLinkedSession(
            userId: linkedUserId,
            workspaceId: activeWorkspaceId,
            email: cloudSettings.linkedEmail,
            configurationMode: configuration.mode,
            apiBaseUrl: configuration.apiBaseUrl,
            authorization: .bearer(bearerToken)
        )
        self.setActiveCloudSession(linkedSession: linkedSession)
        return linkedSession
    }

    func sessionWithUpdatedBearerToken(
        credentials: StoredCloudCredentials
    ) throws -> CloudLinkedSession {
        guard let activeCloudSession = self.state.activeCloudSession else {
            throw LocalStoreError.uninitialized("Cloud session is unavailable")
        }

        let nextSession = CloudLinkedSession(
            userId: activeCloudSession.userId,
            workspaceId: activeCloudSession.workspaceId,
            email: activeCloudSession.email,
            configurationMode: activeCloudSession.configurationMode,
            apiBaseUrl: activeCloudSession.apiBaseUrl,
            authorization: .bearer(credentials.idToken)
        )
        self.state.activeCloudSession = nextSession
        setObservabilityIdentity(linkedSession: nextSession)
        return nextSession
    }

    func setActiveCloudSession(linkedSession: CloudLinkedSession) {
        if let current = self.state.activeCloudSession,
           cloudLinkedSessionsMatchStableContext(current, linkedSession) == false {
            if current.authorization.isGuest == false,
               cloudLinkedSessionsMatchCredentialContext(current, linkedSession) == false {
                self.invalidateCloudCredentialRefresh()
            }
            self.syncGeneration = UUID()
            self.cancelAndClearActiveCloudSyncTask(stage: "clear_active_sync_task_session_changed")
        }
        let previous = self.state.activeCloudSession
        self.state.activeCloudSession = linkedSession
        if previous.map({ cloudLinkedSessionsMatchStableContext($0, linkedSession) }) != true {
            self.onMediaSessionChange?(previous)
        }
        setObservabilityIdentity(linkedSession: linkedSession)
    }

    private func clearActiveSession() {
        let previous = self.state.activeCloudSession
        self.state.activeCloudSession = nil
        if let previous { self.onMediaSessionChange?(previous) }
    }

    func clearActiveCloudSessionIfMatchingStableContext(linkedSession: CloudLinkedSession) {
        guard let activeCloudSession = self.state.activeCloudSession else {
            return
        }
        guard cloudLinkedSessionsMatchStableContext(activeCloudSession, linkedSession) else {
            return
        }

        self.cancelReviewHistory()
        self.clearActiveSession()
        FlashcardsObservability.setIdentity(nil)
    }

    var hasQueuedReviewHistory: Bool {
        self.pendingReviewHistory != nil
    }

    // One drain per session. A newer hot sync can unblock ordinary rows and supplies the latest credentials.
    func scheduleReviewHistory(_ operation: @escaping @MainActor () async -> Void) {
        self.pendingReviewHistory = operation
        guard self.activeReviewHistoryTask == nil else { return }
        self.activeReviewHistoryTask = Task(priority: .utility) { @MainActor [weak self] in
            while !Task.isCancelled, let next = self?.pendingReviewHistory {
                self?.pendingReviewHistory = nil
                await next()
            }
            if !Task.isCancelled {
                self?.activeReviewHistoryTask = nil
            }
        }
    }

    private func cancelReviewHistory() {
        self.activeReviewHistoryTask?.cancel()
        self.activeReviewHistoryTask = nil
        self.pendingReviewHistory = nil
    }

    func runLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.cloudSyncService)
        return try await self.runCloudSyncTask(linkedSession: linkedSession) {
            try self.throwIfWorkspaceDeletionBlocksSync(linkedSession: linkedSession)
            return try await cloudSyncService.runLinkedSync(linkedSession: linkedSession)
        }
    }

    func runGuestLocalRecoveryLinkedSync(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.cloudSyncService)
        return try await self.runCloudSyncTask(linkedSession: linkedSession) {
            try self.throwIfWorkspaceDeletionBlocksSync(linkedSession: linkedSession)
            return try await cloudSyncService.runGuestLocalRecoveryLinkedSync(linkedSession: linkedSession)
        }
    }

    func runFreshLinkedSyncAfterActiveSyncSettles(linkedSession: CloudLinkedSession) async throws -> CloudSyncResult {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.cloudSyncService)
        return try await self.runFreshCloudSyncAfterActiveSyncSettles(linkedSession: linkedSession) {
            try self.throwIfWorkspaceDeletionBlocksSync(linkedSession: linkedSession)
            return try await cloudSyncService.runLinkedSync(linkedSession: linkedSession)
        }
    }

    func runFreshGuestLocalRecoveryLinkedSyncAfterActiveSyncSettles(
        linkedSession: CloudLinkedSession
    ) async throws -> CloudSyncResult {
        let cloudSyncService = try requireCloudSyncService(cloudSyncService: self.cloudSyncService)
        return try await self.runFreshCloudSyncAfterActiveSyncSettles(linkedSession: linkedSession) {
            try self.throwIfWorkspaceDeletionBlocksSync(linkedSession: linkedSession)
            return try await cloudSyncService.runGuestLocalRecoveryLinkedSync(linkedSession: linkedSession)
        }
    }

    func checkCurrentLinkedSyncSession(linkedSession: CloudLinkedSession) throws {
        try Task.checkCancellation()
        guard let activeSession = self.state.activeCloudSession,
              cloudLinkedSessionsMatchStableContext(activeSession, linkedSession) else {
            throw CancellationError()
        }
    }

    func isCurrentSyncGeneration(_ generation: UUID) -> Bool {
        self.syncGeneration == generation && self.workspaceSyncTransition == nil
    }

    func checkSyncGeneration(_ generation: UUID) throws {
        try Task.checkCancellation()
        guard self.isCurrentSyncGeneration(generation) else {
            throw CancellationError()
        }
    }

    private func runFreshCloudSyncAfterActiveSyncSettles(
        linkedSession: CloudLinkedSession,
        operation: @escaping @MainActor () async throws -> CloudSyncResult
    ) async throws -> CloudSyncResult {
        let generation = self.syncGeneration
        try self.checkSyncGeneration(generation)
        try self.checkCurrentLinkedSyncSession(linkedSession: linkedSession)
        await self.waitForActiveCloudSyncToSettle(while: {
            self.isCurrentSyncGeneration(generation) && Task.isCancelled == false
        })
        try self.checkCurrentLinkedSyncSession(linkedSession: linkedSession)
        return try await self.startCloudSyncTask(linkedSession: linkedSession, generation: generation, operation: operation)
    }

    private func runCloudSyncTask(
        linkedSession: CloudLinkedSession,
        operation: @escaping @MainActor () async throws -> CloudSyncResult
    ) async throws -> CloudSyncResult {
        let generation = self.syncGeneration
        try self.checkSyncGeneration(generation)
        if let activeSession = self.state.activeCloudSession,
           cloudLinkedSessionsMatchStableContext(activeSession, linkedSession) == false {
            throw CancellationError()
        }
        if let activeCloudSyncTask = self.state.activeCloudSyncTask {
            guard cloudLinkedSessionsMatchStableContext(activeCloudSyncTask.linkedSession, linkedSession) else {
                throw CancellationError()
            }
            self.state.pendingCloudResync = true
            let startedAt = Date()
            self.addCloudSyncRuntimeBreadcrumb(
                stage: "wait_active_sync",
                phase: .start,
                startedAt: nil,
                hadActiveTask: true,
                pendingResync: self.state.pendingCloudResync,
                waitOutcome: nil,
                syncResult: nil,
                error: nil
            )
            do {
                let syncResult = try await activeCloudSyncTask.task.value
                try self.checkSyncGeneration(generation)
                self.addCloudSyncRuntimeBreadcrumb(
                    stage: "wait_active_sync",
                    phase: .success,
                    startedAt: startedAt,
                    hadActiveTask: true,
                    pendingResync: self.state.pendingCloudResync,
                    waitOutcome: "success",
                    syncResult: syncResult,
                    error: nil
                )
                return syncResult
            } catch {
                self.addCloudSyncRuntimeBreadcrumb(
                    stage: "wait_active_sync",
                    phase: .failure,
                    startedAt: startedAt,
                    hadActiveTask: true,
                    pendingResync: self.state.pendingCloudResync,
                    waitOutcome: isRequestCancellationError(error: error) ? "cancellation" : "failure",
                    syncResult: nil,
                    error: error
                )
                throw error
            }
        }

        return try await self.startCloudSyncTask(linkedSession: linkedSession, generation: generation, operation: operation)
    }

    private func startCloudSyncTask(
        linkedSession: CloudLinkedSession,
        generation: UUID,
        operation: @escaping @MainActor () async throws -> CloudSyncResult
    ) async throws -> CloudSyncResult {
        try self.checkSyncGeneration(generation)
        let startedAt = Date()
        self.addCloudSyncRuntimeBreadcrumb(
            stage: "start_active_sync_task",
            phase: .start,
            startedAt: nil,
            hadActiveTask: self.state.activeCloudSyncTask != nil,
            pendingResync: self.state.pendingCloudResync,
            waitOutcome: nil,
            syncResult: nil,
            error: nil
        )
        let syncOperation = CloudSyncOperationState(
            id: UUID().uuidString.lowercased(),
            linkedSession: linkedSession,
            task: Task { @MainActor in
                try await self.runCloudSyncLoop(generation: generation, operation: operation)
            }
        )
        self.state.activeCloudSyncTask = syncOperation

        do {
            let syncResult = try await syncOperation.task.value
            try self.checkSyncGeneration(generation)
            self.addCloudSyncRuntimeBreadcrumb(
                stage: "start_active_sync_task",
                phase: .success,
                startedAt: startedAt,
                hadActiveTask: true,
                pendingResync: self.state.pendingCloudResync,
                waitOutcome: nil,
                syncResult: syncResult,
                error: nil
            )
            self.clearActiveCloudSyncTaskIfCurrent(id: syncOperation.id)
            return syncResult
        } catch {
            self.addCloudSyncRuntimeBreadcrumb(
                stage: "start_active_sync_task",
                phase: .failure,
                startedAt: startedAt,
                hadActiveTask: true,
                pendingResync: self.state.pendingCloudResync,
                waitOutcome: isRequestCancellationError(error: error) ? "cancellation" : "failure",
                syncResult: nil,
                error: error
            )
            self.clearActiveCloudSyncTaskIfCurrent(id: syncOperation.id)
            throw error
        }
    }

    private func runCloudSyncLoop(
        generation: UUID,
        operation: @escaping @MainActor () async throws -> CloudSyncResult
    ) async throws -> CloudSyncResult {
        var accumulatedResult = CloudSyncResult.noChanges
        while true {
            try self.checkSyncGeneration(generation)
            self.state.pendingCloudResync = false
            let syncResult = try await operation()
            try self.checkSyncGeneration(generation)
            accumulatedResult = accumulatedResult.merging(syncResult)

            if self.state.pendingCloudResync == false {
                break
            }
        }

        accumulatedResult.pendingHistory?.syncGeneration = generation
        return accumulatedResult
    }

    func waitForActiveCloudSyncToSettle() async {
        await self.waitForActiveCloudSyncToSettle(while: { true })
    }

    private func waitForActiveCloudSyncToSettle(while shouldWait: () -> Bool) async {
        while shouldWait(), let activeCloudSyncTask = self.state.activeCloudSyncTask {
            let startedAt = Date()
            self.addCloudSyncRuntimeBreadcrumb(
                stage: "wait_active_sync_to_settle",
                phase: .start,
                startedAt: nil,
                hadActiveTask: true,
                pendingResync: self.state.pendingCloudResync,
                waitOutcome: nil,
                syncResult: nil,
                error: nil
            )
            do {
                let syncResult = try await activeCloudSyncTask.task.value
                self.addCloudSyncRuntimeBreadcrumb(
                    stage: "wait_active_sync_to_settle",
                    phase: .success,
                    startedAt: startedAt,
                    hadActiveTask: true,
                    pendingResync: self.state.pendingCloudResync,
                    waitOutcome: "success",
                    syncResult: syncResult,
                    error: nil
                )
            } catch {
                if isRequestCancellationError(error: error) {
                    self.addCloudSyncRuntimeBreadcrumb(
                        stage: "wait_active_sync_to_settle",
                        phase: .success,
                        startedAt: startedAt,
                        hadActiveTask: true,
                        pendingResync: self.state.pendingCloudResync,
                        waitOutcome: "cancellation",
                        syncResult: nil,
                        error: nil
                    )
                    self.clearActiveCloudSyncTaskIfCurrent(id: activeCloudSyncTask.id)
                    continue
                }
                self.addCloudSyncRuntimeBreadcrumb(
                    stage: "wait_active_sync_to_settle",
                    phase: .success,
                    startedAt: startedAt,
                    hadActiveTask: true,
                    pendingResync: self.state.pendingCloudResync,
                    waitOutcome: "swallowed_error",
                    syncResult: nil,
                    error: error
                )
                FlashcardsObservability.addBreadcrumb(
                    .cloudRetry(
                        CloudRetryObservation(
                            action: "active_sync_settled_before_fresh_sync",
                            scope: IOSObservationScope(
                                feature: .cloudSync,
                                userId: self.state.activeCloudSession?.userId,
                                workspaceId: self.state.activeCloudSession?.workspaceId,
                                requestId: nil,
                                clientRequestId: nil,
                                sessionId: nil,
                                runId: nil,
                                cloudState: nil,
                                configurationMode: self.state.activeCloudSession?.configurationMode
                            ),
                            attempt: 1,
                            maxAttempts: 1,
                            apiBaseUrl: self.state.activeCloudSession?.apiBaseUrl,
                            messageSummary: Flashcards.errorMessage(error: error),
                            transportDiagnostics: makeIOSNetworkTransportDiagnostics(
                                error: error,
                                httpMethod: nil,
                                endpointPath: nil,
                                apiBaseUrl: self.state.activeCloudSession?.apiBaseUrl
                            )
                        )
                    )
                )
            }
            self.clearActiveCloudSyncTaskIfCurrent(id: activeCloudSyncTask.id)
        }
    }

    private func clearActiveCloudSyncTaskIfCurrent(id: String) {
        guard self.state.activeCloudSyncTask?.id == id else {
            return
        }

        self.addCloudSyncRuntimeBreadcrumb(
            stage: "clear_active_sync_task",
            phase: .success,
            startedAt: nil,
            hadActiveTask: true,
            pendingResync: self.state.pendingCloudResync,
            waitOutcome: nil,
            syncResult: nil,
            error: nil
        )
        self.state.activeCloudSyncTask = nil
        self.state.pendingCloudResync = false
    }

    private func cancelAndClearActiveCloudSyncTask(stage: String) {
        self.cancelReviewHistory()
        guard let activeCloudSyncTask = self.state.activeCloudSyncTask else {
            self.state.pendingCloudResync = false
            return
        }

        activeCloudSyncTask.task.cancel()
        self.addCloudSyncRuntimeBreadcrumb(
            stage: stage,
            phase: .success,
            startedAt: nil,
            hadActiveTask: true,
            pendingResync: self.state.pendingCloudResync,
            waitOutcome: "cancellation",
            syncResult: nil,
            error: nil
        )
        self.state.activeCloudSyncTask = nil
        self.state.pendingCloudResync = false
    }

    private func addCloudSyncRuntimeBreadcrumb(
        stage: String,
        phase: ForegroundOperationPhase,
        startedAt: Date?,
        hadActiveTask: Bool?,
        pendingResync: Bool?,
        waitOutcome: String?,
        syncResult: CloudSyncResult?,
        error: Error?
    ) {
        let activeCloudSession = self.state.activeCloudSession
        let durationMilliseconds = startedAt.map { startDate in
            iosObservationDurationMilliseconds(startedAt: startDate, finishedAt: Date())
        }
        let cloudState: CloudAccountState?
        if let activeCloudSession {
            cloudState = activeCloudSession.authorization.isGuest ? .guest : .linked
        } else {
            cloudState = nil
        }
        FlashcardsObservability.addBreadcrumb(
            .foregroundOperation(
                ForegroundOperationObservation(
                    scope: IOSObservationScope(
                        feature: .cloudSync,
                        userId: activeCloudSession?.userId,
                        workspaceId: activeCloudSession?.workspaceId,
                        requestId: nil,
                        clientRequestId: nil,
                        sessionId: nil,
                        runId: nil,
                        cloudState: cloudState,
                        configurationMode: activeCloudSession?.configurationMode
                    ),
                    action: .cloudSync,
                    phase: phase,
                    durationMilliseconds: durationMilliseconds,
                    operationStage: stage,
                    operationTrigger: nil,
                    selectedTab: nil,
                    scenePhase: nil,
                    isStartupReady: nil,
                    isRecoveryGateActive: nil,
                    cardCount: nil,
                    deckCount: nil,
                    pendingOutboxOperationCount: nil,
                    reviewQueueCount: nil,
                    reviewDueCount: nil,
                    reviewNewCount: nil,
                    reviewPendingCount: nil,
                    reviewTotalCount: nil,
                    reviewFilterKind: nil,
                    reviewRefreshMode: nil,
                    reviewLoadKind: nil,
                    progressSummaryRefreshNeeded: nil,
                    progressSeriesRefreshNeeded: nil,
                    progressReviewScheduleRefreshNeeded: nil,
                    progressLeaderboardRefreshNeeded: nil,
                    progressStreakLeaderboardRefreshNeeded: nil,
                    cloudSyncBlocked: nil,
                    cloudSyncExtendsFastPolling: nil,
                    cloudSyncUsesImmediateStartDebounce: nil,
                    cloudSyncImmediateStartSkipped: nil,
                    cloudSyncSkipReason: nil,
                    cloudSyncHadActiveTask: hadActiveTask,
                    cloudSyncPendingResync: pendingResync,
                    cloudSyncWaitOutcome: waitOutcome,
                    cloudSyncAcknowledgedOperationCount: syncResult?.acknowledgedOperationCount,
                    cloudSyncAppliedPullChangeCount: syncResult?.appliedPullChangeCount,
                    cloudSyncChangedEntityTypeCount: syncResult?.changedEntityTypes.count,
                    cloudSyncLocalIdRepairEntityTypeCount: syncResult?.localIdRepairEntityTypes.count,
                    cloudSyncReviewScheduleImpactingPullChangeCount: syncResult?.reviewScheduleImpactingPullChangeCount,
                    cloudSyncAcknowledgedReviewEventOperationCount: syncResult?.acknowledgedReviewEventOperationCount,
                    cloudSyncAcknowledgedReviewScheduleImpactingOperationCount: syncResult?.acknowledgedReviewScheduleImpactingOperationCount,
                    cloudSyncCleanedUpOperationCount: syncResult?.cleanedUpOperationCount,
                    cloudSyncCleanedUpReviewScheduleImpactingOperationCount: syncResult?.cleanedUpReviewScheduleImpactingOperationCount,
                    cloudSyncCleanedUpReviewEventOperationCount: syncResult?.cleanedUpReviewEventOperationCount,
                    notificationKind: nil,
                    notificationAuthorizationStatus: nil,
                    notificationPendingBeforeTotalCount: nil,
                    notificationPendingBeforeReviewCount: nil,
                    notificationPendingBeforeStrictCount: nil,
                    notificationPendingBeforeOtherCount: nil,
                    notificationPendingAfterTotalCount: nil,
                    notificationPendingAfterReviewCount: nil,
                    notificationPendingAfterStrictCount: nil,
                    notificationPendingAfterOtherCount: nil,
                    notificationDeliveredBeforeCount: nil,
                    notificationDeliveredRemovedCount: nil,
                    notificationPlannedCount: nil,
                    notificationAttemptedCount: nil,
                    notificationAcceptedCount: nil,
                    notificationReadbackCompleted: nil,
                    notificationReadbackAttemptCount: nil,
                    errorSummary: error.map { operationError in Flashcards.errorMessage(error: operationError) }
                )
            )
        )
    }

    func isCloudAuthorizationError(_ error: Error) -> Bool {
        if let syncError = error as? CloudSyncError, syncError.statusCode == 401 {
            return true
        }

        if let authError = error as? CloudAuthError, authError.statusCode == 401 {
            return true
        }

        return false
    }

    func isCloudAccountDeletedError(_ error: Error) -> Bool {
        if let syncError = error as? CloudSyncError {
            switch syncError {
            case .invalidResponse(let details, let statusCode):
                return statusCode == 410 && details.code == "ACCOUNT_DELETED"
            case .invalidBaseUrl:
                return false
            }
        }

        return false
    }

    func disconnectSession() {
        self.cancelReviewHistory()
        self.syncGeneration = UUID()
        self.workspaceSyncTransition = nil
        self.clearActiveSession()
        FlashcardsObservability.setIdentity(nil)
    }

    func beginWorkspaceDeletion(workspaceId: String) throws {
        guard self.workspaceIdPendingDeletion == nil else {
            throw LocalStoreError.validation("Workspace deletion is already in progress")
        }
        self.workspaceIdPendingDeletion = workspaceId
    }

    func endWorkspaceDeletion(workspaceId: String) {
        if self.workspaceIdPendingDeletion == workspaceId {
            self.workspaceIdPendingDeletion = nil
        }
    }

    func throwIfWorkspaceDeletionBlocksSync(linkedSession: CloudLinkedSession) throws {
        if self.workspaceIdPendingDeletion == linkedSession.workspaceId {
            throw CancellationError()
        }
    }

    func cancelActiveCloudSyncForWorkspaceDeletion() async throws {
        self.cancelReviewHistory()
        guard let activeCloudSyncTask = self.state.activeCloudSyncTask else {
            return
        }
        activeCloudSyncTask.task.cancel()
        defer {
            self.clearActiveCloudSyncTaskIfCurrent(id: activeCloudSyncTask.id)
        }
        do {
            _ = try await activeCloudSyncTask.task.value
        } catch {
            let cancellationError: Error = (error as? CloudSyncLocalIdRepairFailure)?.underlyingError ?? error
            if isRequestCancellationError(error: cancellationError) == false {
                throw error
            }
        }
    }

    func beginWorkspaceSyncTransition() -> UUID {
        self.syncGeneration = UUID()
        self.workspaceSyncTransition = self.syncGeneration
        self.cancelForWorkspaceSwitch()
        return self.syncGeneration
    }

    func checkWorkspaceSyncTransition(_ transition: UUID) throws {
        try Task.checkCancellation()
        guard self.workspaceSyncTransition == transition else {
            throw CancellationError()
        }
    }

    func endWorkspaceSyncTransition(_ transition: UUID) {
        if self.workspaceSyncTransition == transition {
            self.workspaceSyncTransition = nil
        }
    }

    func cancelForWorkspaceSwitch() {
        self.cancelAndClearActiveCloudSyncTask(stage: "clear_active_sync_task_workspace_switch")
        self.state.activeAIChatSessionPreparation?.task.cancel()
        self.state.activeAIChatSessionPreparation = nil
        self.state.activeGuestCloudSessionPreparation?.task.cancel()
        self.state.activeGuestCloudSessionPreparation = nil
        self.guestRestorationGeneration = nil
        self.state.activeGuestCloudSessionCreation?.task.cancel()
        self.state.activeGuestCloudSessionCreation = nil
        // The credential refresh belongs to the identity, which a workspace switch keeps, so it runs
        // on: cancelling it would lose a refresh token Cognito may already have rotated, and keeping
        // the slot lets callers after the switch join it instead of resending the same token.
    }

    /**
     * Every caller abandons the identity the cancelled work is authenticated as, so a workspace
     * completion in flight must stop here rather than finish its credential and workspace writes
     * against an account the person has just left.
     *
     * The workspace completion and the cloud link transition it wraps are separate unstructured
     * tasks, so cancelling the outer one does not reach the inner one and both need their own line.
     *
     * Cancelling is only half of it. Callers reset local state synchronously right after this, so a
     * body whose await has already resumed is queued to run immediately with cancellation set, and
     * one parked in a continuation that takes no cancellation handler never observes the cancel at
     * all. The obligation that makes this call effective therefore lives in the bodies, not here:
     * every identity side effect in them must have a `Task.checkCancellation()` ahead of it with no
     * suspension in between, the task head counting as the first such read. A write moved behind a
     * new await needs its own read, and a write that relies on its callers reaching it with nothing
     * suspended in between has to say so where it is written.
     *
     * Where such a read may go is bounded too. The workspace completion and the link transition
     * are cancelled nowhere else, so only inside those two does a cancel mean an abandoned identity
     * and nothing else. A read in code the other slots also reach, as `refreshCloudCredentials`
     * above is, needs its own justification: it is allowed only where a cancel arriving from
     * `cancelForWorkspaceSwitch` abandons that same work anyway, so throwing there costs nothing.
     * The same bound ends a body at the reset it performs on itself: past that the cancel is its
     * own and benign, so the read belongs before the reset, or behind the early return that
     * follows it.
     */
    func cancelForAccountDeletion() {
        self.syncGeneration = UUID()
        self.workspaceSyncTransition = nil
        self.state.activeWorkspaceCompletionTask?.task.cancel()
        self.state.activeWorkspaceCompletionTask = nil
        self.state.activeCloudLinkTask?.task.cancel()
        self.state.activeCloudLinkTask = nil
        self.linkRestorationGeneration = nil
        self.cancelAndClearActiveCloudSyncTask(stage: "clear_active_sync_task_account_deletion")
        self.state.activeAIChatSessionPreparation?.task.cancel()
        self.state.activeAIChatSessionPreparation = nil
        self.state.activeGuestCloudSessionPreparation?.task.cancel()
        self.state.activeGuestCloudSessionPreparation = nil
        self.guestRestorationGeneration = nil
        self.state.activeGuestCloudSessionCreation?.task.cancel()
        self.state.activeGuestCloudSessionCreation = nil
        self.invalidateCloudCredentialRefresh()
        self.clearActiveSession()
        self.cloudAuthService.resetChallengeSession()
        FlashcardsObservability.setIdentity(nil)
    }

    func activeCloudSession() -> CloudLinkedSession? {
        self.state.activeCloudSession
    }
}

func cloudLinkedSessionsMatchStableContext(
    _ lhs: CloudLinkedSession,
    _ rhs: CloudLinkedSession
) -> Bool {
    lhs.workspaceId == rhs.workspaceId && cloudLinkedSessionsMatchCredentialContext(lhs, rhs)
}

private func cloudLinkedSessionsMatchCredentialContext(
    _ lhs: CloudLinkedSession,
    _ rhs: CloudLinkedSession
) -> Bool {
    lhs.userId == rhs.userId
        && lhs.configurationMode == rhs.configurationMode
        && lhs.apiBaseUrl == rhs.apiBaseUrl
        && lhs.authorization.isGuest == rhs.authorization.isGuest
}

private func setObservabilityIdentity(linkedSession: CloudLinkedSession) {
    let accountKind: ObservabilityAccountKind = linkedSession.authorization.isGuest ? .guest : .linked
    FlashcardsObservability.setIdentity(
        ObservabilityIdentity(
            userId: linkedSession.userId,
            workspaceId: linkedSession.workspaceId,
            accountKind: accountKind
        )
    )
}
