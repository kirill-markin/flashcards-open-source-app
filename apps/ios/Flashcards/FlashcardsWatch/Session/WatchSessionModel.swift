import Foundation
import Observation
import OSLog

private let watchSessionLogger: Logger = Logger(subsystem: appBundleIdentifier(), category: "watch_session")
private let pendingWatchAccountDeletionKey = "watch-pending-account-deletion"
private let watchReviewStyleKey = "watch-review-style"
let watchStringsTableName: String = "Watch"

struct WatchReviewStyle: Codable {
    let userId: String
    var accentColor: AccountAccentColor
    var accentTextColor: AccountAccentTextColor
    var access: WatchStyleAccess?
}

enum WatchSessionState: Equatable {
    case notConnected
    case connecting
    case syncing
    case ready
    /// The iPhone switched account or workspace while ratings made here failed to sync with a retryable
    /// error; the switch completes on a retry that delivers them or when the user discards them.
    case switchBlocked(unsyncedRatingCount: Int)
    case failed(message: String)
}

enum WatchSessionError: LocalizedError {
    case refreshTokenRejected(message: String)

    var errorDescription: String? {
        switch self {
        case .refreshTokenRejected(let message):
            return "The auth service rejected the stored refresh token: \(message)"
        }
    }
}

/// The account the watch is linked to: `app_local_settings` names it and the Keychain holds its tokens.
private struct WatchLinkedAccount: Equatable {
    let userId: String
    let workspaceId: String
    let email: String?
}

/// How one `syncNow()` call ended; a workspace switch reads it to decide whether the old outbox can
/// still be delivered.
enum WatchSyncOutcome {
    case succeeded
    /// No linked account or database to sync.
    case skipped
    case failed(Error)
}

private struct WatchSyncOperation {
    let id: UUID
    let task: Task<WatchSyncOutcome, Never>
}

private struct WatchCredentialRefresh {
    let revision: UUID
    let task: Task<CloudCredentialSnapshot, Error>
}

/**
 The watch is its own installation with its own workspace replica, signed in only through the
 iPhone's handoff and following the iPhone's workspace and Review filter.
 */
@Observable
@MainActor
final class WatchSessionModel {
    private(set) var state: WatchSessionState
    private(set) var reviewFilter: ReviewFilter
    private var savedReviewStyle: WatchReviewStyle?
    var reviewStyle: WatchReviewStyle? {
        self.savedReviewStyle?.access?.isAllowed == false ? nil : self.savedReviewStyle
    }
    private(set) var reviewRefreshVersion: Int
    private var sessionChangeId: UUID?
    private var isDeletingAccount = false
    var isRequestingHandoff: Bool { self.sessionChangeId != nil || self.isDeletingAccount }

    /// Nil only when the local database could not be opened; `state` then carries that error.
    @ObservationIgnored let database: LocalDatabase?
    @ObservationIgnored private let cloudSyncService: CloudSyncService?
    @ObservationIgnored private let credentialStore: CloudCredentialStore
    @ObservationIgnored private let cloudAuthService: CloudAuthService
    @ObservationIgnored private let connectivityClient: WatchConnectivityClient
    @ObservationIgnored private let userDefaults: UserDefaults
    @ObservationIgnored private var signOutOnlyHandoffId: UUID?
    @ObservationIgnored private var activeLinkedSession: CloudLinkedSession?
    @ObservationIgnored private var activeSync: WatchSyncOperation?
    @ObservationIgnored private var activeCredentialRefresh: WatchCredentialRefresh?
    @ObservationIgnored private var reviewHistoryTask: Task<Void, Never>?
    @ObservationIgnored private var pendingReviewHistory: (account: WatchLinkedAccount, history: ReviewHistoryPull)?
    @ObservationIgnored private var isResyncRequested: Bool
    /// The iPhone's account a blocked switch moves to.
    @ObservationIgnored private var blockedSwitchAccount: WatchHandoffSignedInAccount?

    init() {
        self.credentialStore = CloudCredentialStore()
        self.cloudAuthService = CloudAuthService()
        self.connectivityClient = WatchConnectivityClient()
        self.userDefaults = .standard
        self.activeLinkedSession = nil
        self.activeSync = nil
        self.isResyncRequested = false
        self.blockedSwitchAccount = nil
        self.reviewFilter = .allCards
        self.reviewRefreshVersion = 0

        let database: LocalDatabase
        do {
            // Opening never seeds the onboarding demo card: the watch only ever shows a linked workspace.
            database = try LocalDatabase()
        } catch {
            logWatchSessionFailure(event: "watch_database_open_failed", error: error)
            self.database = nil
            self.cloudSyncService = nil
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return
        }
        self.database = database
        self.cloudSyncService = CloudSyncService(database: database)
        self.state = .notConnected

        guard self.resumePendingAccountDeletion() else { return }
        do {
            guard let account = try self.loadStoredAccount() else {
                return
            }
            self.reviewFilter = self.loadStoredReviewFilter(workspaceId: account.workspaceId)
            self.loadStoredReviewStyle(userId: account.userId)
            self.state = try self.storedWorkspaceState(account: account)
            setWatchObservabilityIdentity(account: account)
        } catch {
            logWatchSessionFailure(event: "watch_stored_session_load_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
        }
    }

    func activateConnectivity() {
        self.connectivityClient.activate { [weak self] in
            guard let self else {
                return
            }
            switch self.state {
            case .notConnected, .failed:
                Task {
                    await self.refreshFromIPhone()
                }
            case .connecting, .syncing, .ready, .switchBlocked:
                return
            }
        }
    }

    /// The analytics client's credential, read without touching the network or the Keychain.
    func analyticsCredentials() -> AnalyticsCredentials? {
        guard !self.isDeletingAccount, let activeLinkedSession = self.activeLinkedSession else {
            return nil
        }

        return AnalyticsCredentials(
            apiBaseUrl: activeLinkedSession.apiBaseUrl,
            authorizationHeaderValue: activeLinkedSession.authorizationHeaderValue
        )
    }

    private func beginSessionChange() -> UUID {
        let id = UUID()
        self.sessionChangeId = id
        self.signOutOnlyHandoffId = nil
        return id
    }

    private func canSyncForHandoff(_ id: UUID) -> Bool {
        self.sessionChangeId == id && self.signOutOnlyHandoffId != id
    }

    private func finishSessionChange(_ id: UUID) {
        if self.sessionChangeId == id {
            self.sessionChangeId = nil
        }
    }

    /// Asks the iPhone for its account, applies the reply and syncs. An unreachable iPhone keeps the
    /// stored session, so the watch keeps reviewing offline.
    func refreshFromIPhone() async {
        guard self.database != nil, !self.isRequestingHandoff, self.resumePendingAccountDeletion() else {
            return
        }
        let handoffId = self.beginSessionChange()
        defer { self.finishSessionChange(handoffId) }

        let storedAccount: WatchLinkedAccount?
        do {
            storedAccount = try self.loadStoredAccount()
        } catch {
            logWatchSessionFailure(event: "watch_stored_session_load_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return
        }
        if storedAccount == nil {
            self.state = .connecting
        }

        let reply: WatchHandoffReply
        do {
            reply = try await self.connectivityClient.requestHandoff()
        } catch {
            guard self.canSyncForHandoff(handoffId) else { return }
            logWatchSessionFailure(event: "watch_handoff_failed", error: error)
            // The iPhone's last answer stays the target of a blocked switch.
            if let blockedSwitchAccount = self.blockedSwitchAccount {
                await self.applySignedInAccountAndSync(account: blockedSwitchAccount, handoffId: handoffId)
                return
            }
            guard storedAccount != nil else {
                self.state = watchSessionStateForHandoffFailure(error: error)
                return
            }
            await self.syncNow()
            return
        }

        guard self.sessionChangeId == handoffId else { return }
        switch reply {
        case .signedOut:
            // The wipe drops the outbox, so ratings made offline get one best-effort push first; it
            // also waits for a running sync that may be pushing them.
            do {
                if self.canSyncForHandoff(handoffId), try self.countOutboxEntries() > 0 {
                    await self.syncNow()
                }
            } catch {
                logWatchSessionFailure(event: "watch_outbox_count_failed", error: error)
            }
            await self.stopActiveSync(for: handoffId)
            guard self.sessionChangeId == handoffId else { return }
            if self.signOutOnlyHandoffId == handoffId {
                _ = self.resumePendingAccountDeletion()
            } else {
                self.signOutIfLinked(account: storedAccount, reason: "iphone_signed_out")
            }
        case .signedIn(let account):
            await self.applySignedInAccountAndSync(account: account, handoffId: handoffId)
        }
    }

    /// Drops the ratings a blocked switch waits for and completes the switch.
    func discardUnsyncedRatingsAndSwitch() async {
        guard let account = self.blockedSwitchAccount else {
            await self.refreshFromIPhone()
            return
        }
        guard self.isRequestingHandoff == false else {
            return
        }
        let handoffId = self.beginSessionChange()
        defer { self.finishSessionChange(handoffId) }

        await self.stopActiveSync(for: handoffId)
        guard self.canSyncForHandoff(handoffId) else { return }
        do {
            let cloudSettings = try self.requireDatabase().workspaceSettingsStore.loadCloudSettings()
            try self.linkSignedInAccount(
                account: account,
                cloudSettings: cloudSettings,
                outboxDropReason: "user_discarded_for_switch"
            )
        } catch {
            logWatchSessionFailure(event: "watch_handoff_apply_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return
        }
        await self.syncNow()
    }

    private func applySignedInAccountAndSync(account: WatchHandoffSignedInAccount, handoffId: UUID) async {
        let isApplied: Bool
        do {
            isApplied = try await self.applySignedInAccount(account: account, handoffId: handoffId)
        } catch {
            logWatchSessionFailure(event: "watch_handoff_apply_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return
        }
        guard isApplied, self.canSyncForHandoff(handoffId) else {
            return
        }
        await self.syncNow()
    }

    /// Runs one linked sync; a call during a running sync waits for it and one more run after it,
    /// and returns the outcome of the last run.
    @discardableResult
    func syncNow() async -> WatchSyncOutcome {
        guard !self.isDeletingAccount, self.userDefaults.object(forKey: pendingWatchAccountDeletionKey) == nil else {
            return .skipped
        }
        if let activeSync = self.activeSync {
            self.isResyncRequested = true
            return await activeSync.task.value
        }

        let operationId = UUID()
        let task = Task { @MainActor in
            let outcome = await self.runSyncLoop()
            if self.activeSync?.id == operationId {
                self.activeSync = nil
            }
            return outcome
        }
        self.activeSync = WatchSyncOperation(id: operationId, task: task)
        return await task.value
    }

    private func runSyncLoop() async -> WatchSyncOutcome {
        var outcome: WatchSyncOutcome
        repeat {
            self.isResyncRequested = false
            outcome = await self.runSyncOnce()
        } while self.isResyncRequested && Task.isCancelled == false
        return outcome
    }

    private func runSyncOnce() async -> WatchSyncOutcome {
        guard let database = self.database, let cloudSyncService = self.cloudSyncService else {
            return .skipped
        }

        let account: WatchLinkedAccount
        let hasHydratedWorkspace: Bool
        do {
            guard let storedAccount = try self.loadStoredAccount() else {
                return .skipped
            }
            account = storedAccount
            hasHydratedWorkspace = try database.hasHydratedHotState(workspaceId: account.workspaceId)
        } catch {
            logWatchSessionFailure(event: "watch_stored_session_load_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return .failed(error)
        }
        if hasHydratedWorkspace == false {
            self.setStateUnlessSwitchBlocked(state: .syncing)
        }

        do {
            try await self.runLinkedSyncWithStoredCredentials(account: account, cloudSyncService: cloudSyncService)
            try Task.checkCancellation()
            guard try self.loadStoredAccount() == account else {
                return .failed(CancellationError())
            }
            if try self.isWorkspaceUnavailable(account: account) {
                clearCloudCredentialRecoveryState(userDefaults: self.userDefaults)
            }
            self.reviewRefreshVersion += 1
            self.setStateUnlessSwitchBlocked(state: .ready)
            return .succeeded
        } catch {
            if isRequestCancellationError(error: error) {
                return .failed(error)
            }
            logWatchSessionFailure(event: "watch_sync_failed", error: error)
            if case WatchSessionError.refreshTokenRejected = error {
                self.signOut(reason: "refresh_token_rejected")
                return .failed(error)
            }
            do {
                try Task.checkCancellation()
                guard try self.loadStoredAccount() == account else {
                    return .failed(CancellationError())
                }
                if try database.workspaceSyncStateStore.pendingRemoteCardRefreshToken(workspaceId: account.workspaceId) != nil {
                    self.reviewRefreshVersion += 1
                }
            } catch {
                logWatchSessionFailure(event: "watch_review_refresh_scope_check_failed", error: error)
                return .failed(error)
            }
            self.setStateUnlessSwitchBlocked(
                state: self.stateAfterSyncFailure(error: error, account: account)
            )
            return .failed(error)
        }
    }

    func finishRemoteCardRefresh(workspaceId: String, token: String) throws {
        guard try self.loadStoredAccount()?.workspaceId == workspaceId else {
            throw CancellationError()
        }
        try self.requireDatabase().workspaceSyncStateStore.finishRemoteCardRefresh(workspaceId: workspaceId, token: token)
    }

    /// A blocked switch keeps its screen while syncs of the old workspace try to deliver its ratings.
    private func setStateUnlessSwitchBlocked(state: WatchSessionState) {
        if case .switchBlocked = self.state {
            return
        }
        self.state = state
    }

    private func isWorkspaceUnavailable(account: WatchLinkedAccount) throws -> Bool {
        guard let recovery = loadCloudCredentialRecoveryState(userDefaults: self.userDefaults, decoder: JSONDecoder()),
              recovery.reason == .linkedWorkspaceUnavailable,
              recovery.linkedUserId == account.userId, recovery.activeWorkspaceId == account.workspaceId else {
            return false
        }
        return try self.requireDatabase().workspaceSettingsStore.loadCloudSettings().installationId == recovery.installationId
    }

    private func storedWorkspaceState(account: WatchLinkedAccount) throws -> WatchSessionState {
        if try self.isWorkspaceUnavailable(account: account) {
            return .notConnected
        }
        return try self.requireDatabase().hasHydratedHotState(workspaceId: account.workspaceId) ? .ready : .syncing
    }

    private func stateAfterSyncFailure(error: Error, account: WatchLinkedAccount) -> WatchSessionState {
        do {
            let state = try self.storedWorkspaceState(account: account)
            return state == .syncing ? .failed(message: Flashcards.errorMessage(error: error)) : state
        } catch {
            logWatchSessionFailure(event: "watch_stored_session_load_failed", error: error)
            return .failed(message: Flashcards.errorMessage(error: error))
        }
    }

    private func runLinkedSyncWithStoredCredentials(
        account: WatchLinkedAccount,
        cloudSyncService: CloudSyncService
    ) async throws {
        let configuration = try self.loadOfficialCloudConfiguration()
        let credentials = try await self.validCredentials(account: account, configuration: configuration)
        do {
            try await self.runLinkedSync(
                account: account,
                credentials: credentials,
                configuration: configuration,
                cloudSyncService: cloudSyncService
            )
        } catch let error as CloudSyncError where error.statusCode == 401 {
            logWatchSessionFailure(event: "watch_sync_unauthorized_refreshing", error: error)
            let refreshedCredentials = try await self.credentialsAfterUnauthorized(
                account: account, configuration: configuration, rejectedToken: credentials.idToken
            )
            try await self.runLinkedSync(
                account: account,
                credentials: refreshedCredentials,
                configuration: configuration,
                cloudSyncService: cloudSyncService
            )
        }
    }

    private func runLinkedSync(
        account: WatchLinkedAccount,
        credentials: StoredCloudCredentials,
        configuration: CloudServiceConfiguration,
        cloudSyncService: CloudSyncService
    ) async throws {
        try Task.checkCancellation()
        let linkedSession = makeWatchLinkedSession(
            account: account,
            idToken: credentials.idToken,
            configuration: configuration
        )
        self.activeLinkedSession = linkedSession
        let result = try await cloudSyncService.runLinkedSync(linkedSession: linkedSession)
        try Task.checkCancellation()
        guard try self.loadStoredAccount() == account else { throw CancellationError() }
        if let entitlement = result.entitlement {
            var style = self.reviewStyleForUser(account.userId)
            style.access = WatchStyleAccess(isAllowed: entitlement.hasStyleAccess, observedAt: Date())
            self.saveReviewStyle(style)
        }
        guard let history = result.pendingHistory,
              try self.requireDatabase().hasLinkedHistoryOwner(scope: history.scope, session: linkedSession) else {
            throw CancellationError()
        }
        self.pendingReviewHistory = (account, history)
        guard self.reviewHistoryTask == nil else { return }
        self.reviewHistoryTask = Task(priority: .utility) { @MainActor [weak self] in
            while !Task.isCancelled, let next = self?.pendingReviewHistory {
                self?.pendingReviewHistory = nil
                do {
                    try await self?.pullReviewHistory(next.history, account: next.account)
                } catch {
                    if !Task.isCancelled && !isRequestCancellationError(error: error) {
                        logWatchSessionFailure(event: "watch_history_sync_failed", error: error)
                    }
                }
            }
            if !Task.isCancelled {
                self?.reviewHistoryTask = nil
            }
        }
    }

    private func pullReviewHistory(_ history: ReviewHistoryPull, account: WatchLinkedAccount) async throws {
        try Task.checkCancellation()
        guard try self.loadStoredAccount() == account, let session = self.activeLinkedSession,
              session.authorization == .bearer(try self.requireStoredCredentials().idToken) else {
            throw CancellationError()
        }
        do {
            try await self.pullReviewHistory(history, account: account, session: session)
        } catch let error as CloudSyncError where error.statusCode == 401 {
            try Task.checkCancellation()
            guard try self.loadStoredAccount() == account,
                  try self.requireDatabase().hasLinkedHistoryOwner(scope: history.scope, session: session) else {
                throw CancellationError()
            }
            let configuration = try self.loadOfficialCloudConfiguration()
            let credentials = try await self.credentialsAfterUnauthorized(
                account: account, configuration: configuration, rejectedToken: session.bearerToken
            )
            try Task.checkCancellation()
            guard try self.loadStoredAccount() == account, try self.requireStoredCredentials() == credentials else {
                throw CancellationError()
            }
            let refreshed = makeWatchLinkedSession(account: account, idToken: credentials.idToken, configuration: configuration)
            self.activeLinkedSession = refreshed
            try await self.pullReviewHistory(history, account: account, session: refreshed)
        }
    }

    private func pullReviewHistory(
        _ history: ReviewHistoryPull,
        account: WatchLinkedAccount,
        session: CloudLinkedSession
    ) async throws {
        let revision = self.credentialStore.revision
        do {
            // Watch Review reads the card schedule, which only the hot sync changes.
            try await history.pull(using: session, publishReviews: { _ in })
        } catch CloudSyncError.invalidResponse(let details, let statusCode)
            where (statusCode == 410 && details.code == "ACCOUNT_DELETED")
                || (statusCode == 404 && details.code == "WORKSPACE_NOT_FOUND") {
            let database = try self.requireDatabase()
            func checkOwner() throws {
                try history.checkRecoveryOwner(database: database, session: session)
                guard self.credentialStore.revision == revision, self.activeLinkedSession == session else {
                    throw CancellationError()
                }
                // A locked Keychain must not prevent recording a confirmed account deletion.
                if statusCode == 404, try self.loadStoredAccount() != account {
                    throw CancellationError()
                }
            }
            try checkOwner()
            if statusCode == 410 {
                // A pending iPhone sign-out can retry a failed wipe. A stale sign-in must not restore the account.
                self.signOutOnlyHandoffId = self.sessionChangeId
                self.isDeletingAccount = true
                defer { self.isDeletingAccount = false }
                self.state = .notConnected
                self.activeLinkedSession = nil
                self.blockedSwitchAccount = nil
                self.userDefaults.set(
                    ["installationId": history.scope.installationId, "userId": account.userId],
                    forKey: pendingWatchAccountDeletionKey
                )
                self.pendingReviewHistory = nil
                self.activeCredentialRefresh?.task.cancel()
                if let sync = self.activeSync {
                    sync.task.cancel()
                    _ = await sync.task.value
                    try history.checkRecoveryOwner(database: database, session: session)
                    guard self.credentialStore.revision == revision else { throw CancellationError() }
                }
                if self.resumePendingAccountDeletion() {
                    self.sessionChangeId = nil
                }
                return
            }
            while let sync = self.activeSync {
                _ = await sync.task.value
                try checkOwner()
            }
            // A newer hot sync already reached the workspace and queued its own history pull.
            guard self.pendingReviewHistory == nil else { return }
            // Keep ratings for the normal iPhone handoff and switch policy, including after a restart.
            self.setStateUnlessSwitchBlocked(state: .notConnected)
            try saveCloudCredentialRecoveryState(
                state: CloudCredentialRecoveryState(
                    reason: .linkedWorkspaceUnavailable, previousCloudState: .linked,
                    installationId: history.scope.installationId, linkedUserId: account.userId,
                    linkedWorkspaceId: account.workspaceId, activeWorkspaceId: account.workspaceId,
                    linkedEmail: account.email, configurationMode: session.configurationMode,
                    apiBaseUrl: session.apiBaseUrl, detectedAt: nowIsoTimestamp()
                ),
                userDefaults: self.userDefaults, encoder: JSONEncoder()
            )
            self.stopReviewHistory()
        }
    }

    private func stopReviewHistory() {
        self.reviewHistoryTask?.cancel()
        self.reviewHistoryTask = nil
        self.pendingReviewHistory = nil
    }

    private func validCredentials(
        account: WatchLinkedAccount,
        configuration: CloudServiceConfiguration
    ) async throws -> StoredCloudCredentials {
        let stored = try self.requireStoredCredentials()
        guard shouldRefreshCloudIdToken(idTokenExpiresAt: stored.idTokenExpiresAt, now: Date()) else {
            return stored
        }
        return try await self.refreshCredentials(stored: stored, account: account, configuration: configuration)
    }

    private func credentialsAfterUnauthorized(
        account: WatchLinkedAccount,
        configuration: CloudServiceConfiguration,
        rejectedToken: String
    ) async throws -> StoredCloudCredentials {
        try Task.checkCancellation()
        guard try self.loadStoredAccount() == account else { throw CancellationError() }
        let stored = try self.requireStoredCredentials()
        guard stored.idToken == rejectedToken else { return stored }
        return try await self.refreshCredentials(stored: stored, account: account, configuration: configuration)
    }

    private func refreshCredentials(
        stored: StoredCloudCredentials,
        account: WatchLinkedAccount,
        configuration: CloudServiceConfiguration
    ) async throws -> StoredCloudCredentials {
        try Task.checkCancellation()
        let revision = self.credentialStore.revision
        let task: Task<CloudCredentialSnapshot, Error>
        if let refresh = self.activeCredentialRefresh, refresh.revision == revision {
            task = refresh.task
        } else {
            // The refresh owns the write. Cancelling either reader must leave the other reader's result intact.
            task = Task { @MainActor in
                defer {
                    if self.activeCredentialRefresh?.revision == revision {
                        self.activeCredentialRefresh = nil
                    }
                }
                try Task.checkCancellation()
                let token = try await self.cloudAuthService.refreshIdToken(
                    refreshToken: stored.refreshToken,
                    authBaseUrl: configuration.authBaseUrl
                )
                try Task.checkCancellation()
                guard self.credentialStore.revision == revision, try self.loadStoredAccount() == account else {
                    throw CancellationError()
                }
                let updated = StoredCloudCredentials(
                    refreshToken: token.rotatedRefreshToken ?? stored.refreshToken,
                    idToken: token.idToken,
                    idTokenExpiresAt: token.idTokenExpiresAt
                )
                try self.credentialStore.saveCredentials(credentials: updated)
                return CloudCredentialSnapshot(credentials: updated, revision: self.credentialStore.revision)
            }
            self.activeCredentialRefresh = WatchCredentialRefresh(revision: revision, task: task)
        }

        let result = await task.result
        try Task.checkCancellation()
        guard try self.loadStoredAccount() == account else { throw CancellationError() }
        let refreshed: CloudCredentialSnapshot
        do {
            refreshed = try result.get()
        } catch let error as CloudAuthError where error.statusCode == 401 {
            guard self.credentialStore.revision == revision else { throw CancellationError() }
            throw WatchSessionError.refreshTokenRejected(message: Flashcards.errorMessage(error: error))
        }
        guard self.credentialStore.revision == refreshed.revision, let credentials = refreshed.credentials else {
            throw CancellationError()
        }
        return credentials
    }

    /// Returns false when the switch away from the linked workspace blocks on its unsynced changes.
    private func applySignedInAccount(account: WatchHandoffSignedInAccount, handoffId: UUID) async throws -> Bool {
        guard self.canSyncForHandoff(handoffId) else { return false }
        let database = try self.requireDatabase()
        var cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()

        if cloudSettings.cloudState == .linked && isWatchLinked(cloudSettings: cloudSettings, account: account) == false {
            // Leaving the workspace drops its outbox, so ratings made offline are pushed first, and the
            // switch waits only while a later sync could still deliver them.
            var flushOutcome: WatchSyncOutcome = .succeeded
            if try self.countOutboxEntries() > 0 {
                // Use newer iPhone tokens for the old outbox without invalidating an unchanged owner's history request.
                if cloudSettings.linkedUserId == account.linkedUserId,
                   try self.credentialStore.loadCredentials() != account.credentials {
                    try self.credentialStore.saveCredentials(credentials: account.credentials)
                }
                flushOutcome = await self.syncNow()
            }
            await self.stopActiveSync(for: handoffId)
            guard self.canSyncForHandoff(handoffId) else { return false }
            let pendingOutboxEntryCount = try self.countOutboxEntries()
            if pendingOutboxEntryCount > 0,
               case .failed(let error) = flushOutcome,
               isRetryableWatchSyncFailure(error: error) {
                watchSessionLogger.error(
                    "event=watch_account_switch_deferred pendingOutboxEntries=\(pendingOutboxEntryCount, privacy: .public) userChanged=\(String(cloudSettings.linkedUserId != account.linkedUserId), privacy: .public) error=\(Flashcards.errorMessage(error: error), privacy: .public)"
                )
                self.blockedSwitchAccount = account
                self.state = .switchBlocked(unsyncedRatingCount: try self.countUnsyncedRatings())
                return false
            }
            // A rejected refresh during the flush has already signed the watch out.
            cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        }

        try self.linkSignedInAccount(
            account: account,
            cloudSettings: cloudSettings,
            outboxDropReason: cloudSettings.linkedUserId != account.linkedUserId
                ? "linked_user_changed"
                : "workspace_changed"
        )
        return true
    }

    /// Links the watch to the handoff account; leaving a linked workspace drops its outbox, logged
    /// with `outboxDropReason`.
    private func linkSignedInAccount(
        account: WatchHandoffSignedInAccount,
        cloudSettings: CloudSettings,
        outboxDropReason: String
    ) throws {
        let database = try self.requireDatabase()
        let isLinkedToAccount = isWatchLinked(cloudSettings: cloudSettings, account: account)
        let isWorkspaceSwitch = !isLinkedToAccount && cloudSettings.cloudState == .linked
            && cloudSettings.linkedUserId == account.linkedUserId
        if cloudSettings.cloudState == .linked && cloudSettings.linkedUserId != account.linkedUserId {
            Analytics.reset()
            try self.wipeLocalState(reason: outboxDropReason)
            watchSessionLogger.log("event=watch_local_state_wiped reason=linked_user_changed")
        }

        if try !isLinkedToAccount || self.credentialStore.loadCredentials() != account.credentials {
            try self.credentialStore.saveCredentials(credentials: account.credentials)
        }
        let configuration = try self.loadOfficialCloudConfiguration()
        let linkedAccount = WatchLinkedAccount(
            userId: account.linkedUserId,
            workspaceId: account.workspaceId,
            email: account.email
        )
        if isLinkedToAccount == false {
            let localWorkspace = try database.workspaceSettingsStore.loadWorkspace()
            let droppedOutboxEntryCount = isWorkspaceSwitch ? self.countOutboxEntriesForDropLog() : nil
            // The watch holds no content of its own before it links (no demo card, no guest mode), so
            // the local shell is always replaced and the workspace bootstraps from the server.
            try database.migrateLocalWorkspaceToLinkedWorkspace(
                localWorkspaceId: localWorkspace.workspaceId,
                linkedSession: makeWatchLinkedSession(
                    account: linkedAccount,
                    idToken: account.credentials.idToken,
                    configuration: configuration
                ),
                remoteWorkspaceIsEmpty: false
            )
            if isWorkspaceSwitch {
                self.resetWorkspaceScopedState()
                logDroppedOutboxEntries(count: droppedOutboxEntryCount, reason: outboxDropReason)
                watchSessionLogger.log("event=watch_workspace_changed")
            }
            // The replica is empty until the sync below hydrates it.
            self.state = .syncing
            watchSessionLogger.log(
                "event=watch_linked userId=\(account.linkedUserId, privacy: .public) workspaceId=\(account.workspaceId, privacy: .public)"
            )
        } else if cloudSettings.linkedEmail != account.email {
            try database.updateCloudSettings(
                cloudState: .linked,
                linkedUserId: account.linkedUserId,
                linkedWorkspaceId: account.workspaceId,
                activeWorkspaceId: account.workspaceId,
                linkedEmail: account.email
            )
        }

        try saveWatchReviewFilter(
            persistedReviewFilter: account.reviewFilter,
            workspaceId: account.workspaceId,
            userDefaults: self.userDefaults
        )
        self.reviewFilter = try makeReviewFilter(persistedReviewFilter: account.reviewFilter)
        self.applyReviewStyle(account: account)
        setWatchObservabilityIdentity(account: linkedAccount)
        self.blockedSwitchAccount = nil
        // Returning to the still-linked workspace keeps it reviewable while its sync runs.
        if case .switchBlocked = self.state {
            self.state = try self.storedWorkspaceState(account: linkedAccount)
        }
    }

    // A failed database reset can leave the linked owner in SQLite after Keychain deletion succeeded.
    private func resumePendingAccountDeletion() -> Bool {
        guard let pending = self.userDefaults.object(forKey: pendingWatchAccountDeletionKey) else { return true }
        do {
            guard let owner = pending as? [String: String],
                  let installationId = owner["installationId"], !installationId.isEmpty,
                  let userId = owner["userId"], !userId.isEmpty else {
                throw LocalStoreError.validation("Invalid pending watch account deletion")
            }
            let database = try self.requireDatabase()
            let core = database.core
            // Reset can stop after dropping the schema or before inserting the new installation.
            let hasSettings = try core.tableExists(name: "app_local_settings")
                && core.scalarInt(sql: "SELECT COUNT(*) FROM app_local_settings WHERE settings_id = 1", values: []) == 1
            if !hasSettings {
                try LocalDatabaseMigrator(core: core).migrate()
                _ = try LocalDatabaseBootstrapper(core: core).ensureDefaultState()
            }
            let settings = try database.workspaceSettingsStore.loadCloudSettings()
            if settings.cloudState == .linked, settings.installationId == installationId, settings.linkedUserId == userId {
                // A restart can bootstrap a new installation before Retry can verify this owner again.
                self.resetAccountScopedState()
                guard self.signOut(reason: "account_deleted") else { return false }
            } else if !hasSettings, settings.cloudState == .disconnected {
                self.resetAccountScopedState()
                self.state = .notConnected
            }
            self.userDefaults.removeObject(forKey: pendingWatchAccountDeletionKey)
            return true
        } catch {
            logWatchSessionFailure(event: "watch_account_deletion_resume_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return false
        }
    }

    /// Skips the wipe when nothing is stored, so a watch whose iPhone stays signed out keeps its
    /// installation id across launches.
    private func signOutIfLinked(account: WatchLinkedAccount?, reason: String) {
        do {
            let cloudSettings = try self.requireDatabase().workspaceSettingsStore.loadCloudSettings()
            if let account, cloudSettings.cloudState == .linked {
                guard cloudSettings.linkedUserId == account.userId,
                      (cloudSettings.activeWorkspaceId ?? cloudSettings.linkedWorkspaceId) == account.workspaceId else {
                    return
                }
            }
            let hasStoredCredentials = try self.credentialStore.loadCredentials() != nil
            guard cloudSettings.cloudState != .disconnected || hasStoredCredentials else {
                self.state = .notConnected
                return
            }
        } catch {
            logWatchSessionFailure(event: "watch_stored_session_load_failed", error: error)
        }
        self.signOut(reason: reason)
    }

    @discardableResult
    private func signOut(reason: String) -> Bool {
        Analytics.reset()
        do {
            try self.wipeLocalState(reason: reason)
            self.state = .notConnected
            watchSessionLogger.log("event=watch_signed_out reason=\(reason, privacy: .public)")
            return true
        } catch {
            logWatchSessionFailure(event: "watch_sign_out_failed", error: error)
            self.state = .failed(message: Flashcards.errorMessage(error: error))
            return false
        }
    }

    /// Callers stop the active sync first unless they run inside it.
    private func wipeLocalState(reason: String) throws {
        self.stopReviewHistory()
        let database = try self.requireDatabase()
        let droppedOutboxEntryCount = self.countOutboxEntriesForDropLog()
        FlashcardsObservability.setIdentity(nil)
        try self.credentialStore.clearCredentials()
        try database.resetForAccountDeletion()
        self.resetAccountScopedState()
        logDroppedOutboxEntries(count: droppedOutboxEntryCount, reason: reason)
    }

    private func resetAccountScopedState() {
        self.resetWorkspaceScopedState()
        self.userDefaults.removeObject(forKey: watchReviewStyleKey)
        self.savedReviewStyle = nil
    }

    private func resetWorkspaceScopedState() {
        self.activeLinkedSession = nil
        self.blockedSwitchAccount = nil
        clearCloudCredentialRecoveryState(userDefaults: self.userDefaults)
        clearStoredReviewFilters(userDefaults: self.userDefaults)
        self.reviewFilter = .allCards
    }

    private func countOutboxEntries() throws -> Int {
        try self.requireDatabase().core.scalarInt(sql: "SELECT COUNT(*) FROM outbox", values: [])
    }

    /// Nil when the outbox cannot be read, so the caller still logs the drop and carries on.
    private func countOutboxEntriesForDropLog() -> Int? {
        do {
            return try self.countOutboxEntries()
        } catch {
            logWatchSessionFailure(event: "watch_outbox_count_failed", error: error)
            return nil
        }
    }

    /// A rating queues a review event and a card update, so ratings are counted by their review events.
    private func countUnsyncedRatings() throws -> Int {
        try self.requireDatabase().core.scalarInt(
            sql: "SELECT COUNT(*) FROM outbox WHERE entity_type = ?",
            values: [.text("review_event")]
        )
    }

    private func stopActiveSync(for handoffId: UUID) async {
        while self.sessionChangeId == handoffId {
            if self.isDeletingAccount, let history = self.reviewHistoryTask {
                await history.value
                continue
            }
            self.activeCredentialRefresh?.task.cancel()
            guard let activeSync = self.activeSync else {
                self.stopReviewHistory()
                return
            }
            activeSync.task.cancel()
            _ = await activeSync.task.value
        }
    }

    private func loadStoredAccount() throws -> WatchLinkedAccount? {
        let database = try self.requireDatabase()
        let cloudSettings = try database.workspaceSettingsStore.loadCloudSettings()
        guard cloudSettings.cloudState == .linked,
              let linkedUserId = cloudSettings.linkedUserId,
              let workspaceId = cloudSettings.activeWorkspaceId ?? cloudSettings.linkedWorkspaceId,
              try self.credentialStore.loadCredentials() != nil else {
            return nil
        }

        return WatchLinkedAccount(userId: linkedUserId, workspaceId: workspaceId, email: cloudSettings.linkedEmail)
    }

    private func loadStoredReviewStyle(userId: String) {
        guard let data = self.userDefaults.data(forKey: watchReviewStyleKey) else { return }
        do {
            let style = try JSONDecoder().decode(WatchReviewStyle.self, from: data)
            if style.userId == userId {
                self.savedReviewStyle = style
            }
        } catch {
            logWatchSessionFailure(event: "watch_review_style_load_failed", error: error)
            self.userDefaults.removeObject(forKey: watchReviewStyleKey)
        }
    }

    private func reviewStyleForUser(_ userId: String) -> WatchReviewStyle {
        if let style = self.savedReviewStyle, style.userId == userId { return style }
        return WatchReviewStyle(userId: userId, accentColor: .defaultColor, accentTextColor: .automatic, access: nil)
    }

    private func applyReviewStyle(account: WatchHandoffSignedInAccount) {
        var style = self.reviewStyleForUser(account.linkedUserId)
        // The phone may be handing off an older cached entitlement than the watch pulled directly.
        if let access = account.styleAccess, style.access.map({ $0.observedAt < access.observedAt }) ?? true {
            style.access = access
        }
        // On loss of access the phone sends defaults. Keep the saved colors for renewal.
        if account.styleAccess?.isAllowed != false, let accentColor = account.accentColor {
            style.accentColor = accentColor
            style.accentTextColor = account.accentTextColor ?? .automatic
        }
        self.saveReviewStyle(style)
    }

    private func saveReviewStyle(_ style: WatchReviewStyle) {
        self.savedReviewStyle = style
        do {
            self.userDefaults.set(try JSONEncoder().encode(style), forKey: watchReviewStyleKey)
        } catch {
            logWatchSessionFailure(event: "watch_review_style_save_failed", error: error)
            self.userDefaults.removeObject(forKey: watchReviewStyleKey)
        }
    }

    private func loadStoredReviewFilter(workspaceId: String) -> ReviewFilter {
        do {
            return try loadWatchReviewFilter(workspaceId: workspaceId, userDefaults: self.userDefaults)
        } catch {
            logWatchSessionFailure(event: "watch_review_filter_load_failed", error: error)
            self.userDefaults.removeObject(forKey: makeSelectedReviewFilterUserDefaultsKey(workspaceId: workspaceId))
            return .allCards
        }
    }

    private func requireStoredCredentials() throws -> StoredCloudCredentials {
        guard let storedCredentials = try self.credentialStore.loadCredentials() else {
            throw LocalStoreError.uninitialized("Watch cloud credentials are unavailable")
        }
        return storedCredentials
    }

    private func requireDatabase() throws -> LocalDatabase {
        guard let database = self.database else {
            throw LocalStoreError.uninitialized("Watch local database is unavailable")
        }
        return database
    }

    /// The handoff carries no server configuration, so the watch always talks to the official hosts.
    private func loadOfficialCloudConfiguration() throws -> CloudServiceConfiguration {
        try loadCloudServiceConfiguration(
            bundle: .main,
            userDefaults: self.userDefaults,
            decoder: makeFlashcardsRemoteJSONDecoder()
        )
    }
}

private func makeWatchLinkedSession(
    account: WatchLinkedAccount,
    idToken: String,
    configuration: CloudServiceConfiguration
) -> CloudLinkedSession {
    CloudLinkedSession(
        userId: account.userId,
        workspaceId: account.workspaceId,
        email: account.email,
        configurationMode: configuration.mode,
        apiBaseUrl: configuration.apiBaseUrl,
        authorization: .bearer(idToken)
    )
}

private func isWatchLinked(cloudSettings: CloudSettings, account: WatchHandoffSignedInAccount) -> Bool {
    cloudSettings.cloudState == .linked
        && cloudSettings.linkedUserId == account.linkedUserId
        && (cloudSettings.activeWorkspaceId ?? cloudSettings.linkedWorkspaceId) == account.workspaceId
}

private func setWatchObservabilityIdentity(account: WatchLinkedAccount) {
    FlashcardsObservability.setIdentity(
        ObservabilityIdentity(userId: account.userId, workspaceId: account.workspaceId, accountKind: .linked)
    )
}

private func watchSessionStateForHandoffFailure(error: Error) -> WatchSessionState {
    switch error {
    case WatchConnectivityClientError.iPhoneUnreachable, WatchConnectivityClientError.replyTimedOut:
        return .notConnected
    case is WatchHandoffContractError, WatchConnectivityClientError.replyDecodingFailed:
        return .failed(message: String(
            localized: "watch.session.update_required",
            table: watchStringsTableName,
            comment: "Apple Watch message when the iPhone and watch apps are on incompatible versions"
        ))
    default:
        return .failed(message: String(
            localized: "watch.session.open_iphone_app",
            table: watchStringsTableName,
            comment: "Apple Watch message asking the user to open the iPhone app so the watch can sign in"
        ))
    }
}

/// Only a failure a later sync can get past keeps a workspace switch waiting for the old outbox;
/// a rejection or a missing or forbidden old workspace never drains it.
private func isRetryableWatchSyncFailure(error: Error) -> Bool {
    if isRequestCancellationError(error: error) || flashcardsURLErrorCode(error: error, remainingDepth: 4) != nil {
        return true
    }
    let statusCode: Int?
    switch error {
    case let syncError as CloudSyncError:
        statusCode = syncError.statusCode
    case let authError as CloudAuthError:
        statusCode = authError.statusCode
    default:
        statusCode = nil
    }
    guard let statusCode else {
        return false
    }
    return statusCode == 429 || statusCode >= 500
}

/// A nil count means the outbox could not be read, so the drop is logged as unknown.
private func logDroppedOutboxEntries(count: Int?, reason: String) {
    guard count != 0 else {
        return
    }
    watchSessionLogger.error(
        "event=watch_outbox_dropped count=\(count.map(String.init) ?? "unknown", privacy: .public) reason=\(reason, privacy: .public)"
    )
}

private func logWatchSessionFailure(event: String, error: Error) {
    watchSessionLogger.error(
        "event=\(event, privacy: .public) error=\(Flashcards.errorMessage(error: error), privacy: .public) errorType=\(String(reflecting: type(of: error)), privacy: .public)"
    )
}
