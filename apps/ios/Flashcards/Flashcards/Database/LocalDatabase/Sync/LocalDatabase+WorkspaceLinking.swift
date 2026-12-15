import Foundation

struct PublicSyncConflictReIdRecovery: Hashable {
    let entityType: SyncEntityType
    let sourceEntityId: String
    let replacementEntityId: String
}

extension LocalDatabase {
    func updateCloudSettings(
        cloudState: CloudAccountState,
        linkedUserId: String?,
        linkedWorkspaceId: String?,
        activeWorkspaceId: String?,
        linkedEmail: String?
    ) throws {
        try self.workspaceSettingsStore.updateCloudSettings(
            cloudState: cloudState,
            linkedUserId: linkedUserId,
            linkedWorkspaceId: linkedWorkspaceId,
            activeWorkspaceId: activeWorkspaceId,
            linkedEmail: linkedEmail
        )
    }

    func updateWorkspaceName(workspaceId: String, name: String) throws -> Workspace {
        try self.workspaceSettingsStore.updateWorkspaceName(workspaceId: workspaceId, name: name)
    }

    func switchActiveWorkspace(
        workspace: CloudWorkspaceSummary,
        linkedSession: CloudLinkedSession
    ) throws {
        let shellStore = self.makeWorkspaceShellStore()
        try self.core.inTransaction {
            try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
            try self.activateLinkedWorkspace(
                workspaceId: workspace.workspaceId, linkedSession: linkedSession, shellStore: shellStore
            )
        }
    }

    private func activateLinkedWorkspace(
        workspaceId: String, linkedSession: CloudLinkedSession, shellStore: WorkspaceShellStore
    ) throws {
        try shellStore.ensureSyncStateExists(workspaceId: workspaceId)
        try shellStore.updateAccountWorkspaceReference(workspaceId: workspaceId)
        try self.workspaceSettingsStore.updateCloudSettings(
            cloudState: .linked,
            linkedUserId: linkedSession.userId,
            linkedWorkspaceId: workspaceId,
            activeWorkspaceId: workspaceId,
            linkedEmail: linkedSession.email
        )
    }

    /**
     Migrates the current local workspace shell into a linked workspace target.

     `sync_state` belongs to the remote workspace identity, not to whichever
     local rows currently happen to exist on device. When the workspace id
     changes we therefore never carry hot/review cursors across. For an empty
     remote workspace we preserve local cards/decks/reviews and recreate fresh
     sync state. For a non-empty remote workspace we discard the old local shell
     and rehydrate from the server.
     */
    func migrateLocalWorkspaceToLinkedWorkspace(
        localWorkspaceId: String,
        linkedSession: CloudLinkedSession,
        remoteWorkspaceIsEmpty: Bool
    ) throws {
        if localWorkspaceId == linkedSession.workspaceId {
            try self.core.inTransaction {
                if remoteWorkspaceIsEmpty || linkedSession.authorization.isGuest {
                    let settings = try self.workspaceSettingsStore.loadCloudSettings()
                    if settings.linkedUserId == nil {
                        let source = try ReviewModeScope(workspaceId: localWorkspaceId, cloudSettings: settings)
                        try self.bindReviewModes(source: source, session: linkedSession)
                    }
                    try self.bindLocalFirstCardAdditionOnboardingToCloudOwner(session: linkedSession)
                }
                try self.updateCloudSettings(
                    cloudState: linkedSession.authorization.isGuest ? .guest : .linked,
                    linkedUserId: linkedSession.userId,
                    linkedWorkspaceId: linkedSession.workspaceId,
                    activeWorkspaceId: linkedSession.workspaceId,
                    linkedEmail: linkedSession.email
                )
            }
            return
        }

        let shellStore = self.makeWorkspaceShellStore()
        let workspaceForker = self.makeWorkspaceForker(shellStore: shellStore)
        try self.core.inTransaction {
            if remoteWorkspaceIsEmpty {
                let staged = try self.stageReviewModesForLink(localWorkspaceId: localWorkspaceId, session: linkedSession)
                try workspaceForker.preserveLocalDataForEmptyRemoteWorkspace(
                    sourceWorkspaceId: localWorkspaceId,
                    destinationWorkspaceId: linkedSession.workspaceId
                )
                if let staged {
                    try self.bindReviewModes(source: staged, session: linkedSession)
                }
            } else {
                try workspaceForker.replaceLocalShellForNonEmptyRemoteWorkspace(
                    sourceWorkspaceId: localWorkspaceId,
                    destinationWorkspaceId: linkedSession.workspaceId
                )
            }

            if remoteWorkspaceIsEmpty || linkedSession.authorization.isGuest {
                try self.bindLocalFirstCardAdditionOnboardingToCloudOwner(session: linkedSession)
            }
            try shellStore.deleteOtherWorkspaces(exceptWorkspaceId: linkedSession.workspaceId)
            try shellStore.assertSingleWorkspaceInvariant(expectedWorkspaceId: linkedSession.workspaceId)
            try self.workspaceSettingsStore.updateCloudSettings(
                cloudState: linkedSession.authorization.isGuest ? .guest : .linked,
                linkedUserId: linkedSession.userId,
                linkedWorkspaceId: linkedSession.workspaceId,
                activeWorkspaceId: linkedSession.workspaceId,
                linkedEmail: linkedSession.email
            )
        }
    }

    private func stageReviewModesForLink(localWorkspaceId: String, session: CloudLinkedSession) throws -> ReviewModeScope? {
        let settings = try self.workspaceSettingsStore.loadCloudSettings()
        if settings.linkedUserId != nil {
            // An empty workspace alone does not establish continuity with a signed-in guest.
            guard settings.cloudState == .guest, !session.authorization.isGuest,
                  let recovery = loadCloudCredentialRecoveryState(userDefaults: .standard, decoder: self.core.decoder),
                  recovery.reason == .guestSessionMissing else { return nil }
            let hosts = equivalentStoredCloudApiBaseUrls(apiBaseUrl: session.apiBaseUrl, mode: session.configurationMode)
            guard recovery.previousCloudState == .guest,
                  recovery.installationId == settings.installationId,
                  recovery.linkedUserId == settings.linkedUserId,
                  (recovery.activeWorkspaceId ?? recovery.linkedWorkspaceId) == localWorkspaceId,
                  (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == localWorkspaceId,
                  recovery.configurationMode == session.configurationMode, hosts.contains(recovery.apiBaseUrl),
                  let checkpoint = try loadGuestLocalRecoveryWorkspaceCheckpoint(userDefaults: .standard, decoder: self.core.decoder),
                  checkpoint.recoveryDetectedAt == recovery.detectedAt,
                  checkpoint.userId == session.userId, checkpoint.workspace.workspaceId == session.workspaceId,
                  checkpoint.configurationMode == session.configurationMode, hosts.contains(checkpoint.apiBaseUrl) else {
                throw LocalStoreError.validation("Guest recovery does not match the local owner or destination workspace")
            }
        }
        return try self.stageReviewModesForFork(
            sourceWorkspaceId: localWorkspaceId, destinationWorkspaceId: session.workspaceId, settings: settings
        )
    }

    func bindRejectedGuestPracticeAnswers(
        guest: PendingGuestUpgradeGuestIdentityState, linkedUserId: String
    ) throws {
        let guestOwner = try ReviewModeScope.linkedOwnerId(userId: guest.userId)
        let linkedOwner = try ReviewModeScope.linkedOwnerId(userId: linkedUserId)
        try self.core.execute(
            sql: """
            UPDATE practice_answers SET owner_id = ?
            WHERE workspace_id = :workspace AND owner_id = ? AND attempt_id IN (
                SELECT entity_id FROM outbox
                WHERE workspace_id = :workspace AND \(OutboxStore.rejectedPracticePredicate)
                    AND installation_id = (SELECT installation_id FROM app_local_settings WHERE settings_id = 1)
            )
            """,
            values: [.text(linkedOwner), .text(guest.workspaceId), .text(guestOwner)]
        )
    }

    // Only the verified local failures are absent from the server's transferred history.
    private func moveRejectedGuestPracticeAnswers(
        localWorkspaceId: String, linkedSession: CloudLinkedSession, settings: CloudSettings
    ) throws {
        let moved = try self.core.execute(
            sql: """
            UPDATE outbox SET workspace_id = ?
            WHERE workspace_id = ? AND \(OutboxStore.rejectedPracticePredicate)
            """,
            values: [.text(linkedSession.workspaceId), .text(localWorkspaceId)]
        )
        guard moved > 0 else { return }
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: linkedSession.userId)
        guard settings.cloudState == .guest, !linkedSession.authorization.isGuest,
              (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == localWorkspaceId,
              try self.core.execute(
                sql: """
                UPDATE practice_answers SET workspace_id = :destination
                WHERE workspace_id = ? AND owner_id = ? AND attempt_id IN (
                    SELECT entity_id FROM outbox WHERE workspace_id = :destination AND installation_id = ?
                        AND \(OutboxStore.rejectedPracticePredicate)
                )
                """,
                values: [.text(linkedSession.workspaceId), .text(localWorkspaceId), .text(ownerId), .text(settings.installationId)]
              ) == moved else {
            throw LocalStoreError.validation("Guest upgrade cannot verify the owner of rejected Practice answers")
        }
    }

    func switchGuestUpgradeToLinkedWorkspaceFromRemote(
        localWorkspaceId: String,
        linkedSession: CloudLinkedSession,
        workspace: CloudWorkspaceSummary
    ) throws {
        guard linkedSession.workspaceId == workspace.workspaceId else {
            throw LocalStoreError.database(
                "Guest upgrade linked session workspace does not match selected workspace: session=\(linkedSession.workspaceId) selected=\(workspace.workspaceId)"
            )
        }

        let shellStore = self.makeWorkspaceShellStore()
        try self.core.inTransaction {
            let settings = try self.workspaceSettingsStore.loadCloudSettings()
            guard !linkedSession.authorization.isGuest, !linkedSession.userId.isEmpty, !workspace.workspaceId.isEmpty,
                  (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == localWorkspaceId else {
                throw LocalStoreError.validation("Guest upgrade cannot verify the account or current workspace")
            }
            // The completed checkpoint survives a failed first sync, even after a workspace switch.
            if settings.cloudState == .linked {
                guard settings.linkedUserId == linkedSession.userId else {
                    throw LocalStoreError.validation("Guest upgrade must resume with the original linked account")
                }
                let cached = try self.workspaceSettingsStore.loadCachedWorkspaces()
                guard cached.contains(where: { $0.workspaceId == workspace.workspaceId }) else {
                    throw LocalStoreError.validation("Guest upgrade destination \(workspace.workspaceId) is missing on this device")
                }
                try self.activateLinkedWorkspace(
                    workspaceId: workspace.workspaceId, linkedSession: linkedSession, shellStore: shellStore
                )
                return
            }
            if localWorkspaceId == workspace.workspaceId {
                if settings.cloudState == .guest && settings.linkedUserId != linkedSession.userId {
                    let previousScope = try ReviewModeScope(workspaceId: localWorkspaceId, cloudSettings: settings)
                    try self.moveRejectedGuestPracticeAnswers(
                        localWorkspaceId: localWorkspaceId, linkedSession: linkedSession, settings: settings
                    )
                    try ReviewModeStore(core: self.core, scope: previousScope).clearReviewModes()
                }
                try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
                try shellStore.updateAccountWorkspaceReference(workspaceId: workspace.workspaceId)
            } else {
                try shellStore.assertNoPendingOutboxEntriesBeforeGuestWorkspaceDelete(workspaceId: localWorkspaceId)
                try shellStore.deleteWorkspaceIfExists(workspaceId: workspace.workspaceId)
                try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
                try self.moveRejectedGuestPracticeAnswers(
                    localWorkspaceId: localWorkspaceId, linkedSession: linkedSession, settings: settings
                )
                try shellStore.resetSyncState(workspaceId: workspace.workspaceId)
                try shellStore.updateAccountWorkspaceReference(workspaceId: workspace.workspaceId)
                try shellStore.deleteWorkspaceIfExists(workspaceId: localWorkspaceId)
            }
            try shellStore.deleteOtherWorkspaces(exceptWorkspaceId: workspace.workspaceId)
            try shellStore.assertSingleWorkspaceInvariant(expectedWorkspaceId: workspace.workspaceId)
            try self.workspaceSettingsStore.updateCloudSettings(
                cloudState: .linked,
                linkedUserId: linkedSession.userId,
                linkedWorkspaceId: workspace.workspaceId,
                activeWorkspaceId: workspace.workspaceId,
                linkedEmail: linkedSession.email
            )
            _ = try self.loadFirstCardAdditionOnboarding()
            try self.recordFirstCardAdditionOnboardingRefresh(userId: linkedSession.userId)
        }
    }

    func repairLocalIdForPublicSyncConflict(
        workspaceId: String,
        syncConflict: CloudSyncConflictDetails
    ) throws -> PublicSyncConflictReIdRecovery {
        try PublicSyncConflictRepairer.validateRecoverable(syncConflict: syncConflict)

        let repairer = self.makePublicSyncConflictRepairer()
        return try self.core.inTransaction {
            try repairer.repairLocalIdForPublicSyncConflict(
                workspaceId: workspaceId,
                syncConflict: syncConflict
            )
        }
    }

    func replaceLocalWorkspaceAfterRemoteDelete(
        localWorkspaceId: String,
        replacementWorkspace: CloudWorkspaceSummary,
        linkedSession: CloudLinkedSession
    ) throws {
        let shellStore = self.makeWorkspaceShellStore()
        try self.core.inTransaction {
            try shellStore.deleteWorkspaceIfExists(workspaceId: replacementWorkspace.workspaceId)
            try shellStore.ensureLinkedWorkspaceShell(workspace: replacementWorkspace)
            try shellStore.resetSyncState(workspaceId: replacementWorkspace.workspaceId)
            try shellStore.updateAccountWorkspaceReference(workspaceId: replacementWorkspace.workspaceId)
            try shellStore.deleteWorkspaceIfExists(workspaceId: localWorkspaceId)
            try shellStore.deleteOtherWorkspaces(exceptWorkspaceId: replacementWorkspace.workspaceId)
            try shellStore.assertSingleWorkspaceInvariant(expectedWorkspaceId: replacementWorkspace.workspaceId)
            try self.workspaceSettingsStore.updateCloudSettings(
                cloudState: .linked,
                linkedUserId: linkedSession.userId,
                linkedWorkspaceId: replacementWorkspace.workspaceId,
                activeWorkspaceId: replacementWorkspace.workspaceId,
                linkedEmail: linkedSession.email
            )
        }
    }

    func resetForAccountDeletion() throws {
        try self.core.resetForAccountDeletion()
    }

    private func makeWorkspaceShellStore() -> WorkspaceShellStore {
        WorkspaceShellStore(
            core: self.core,
            workspaceSettingsStore: self.workspaceSettingsStore,
            workspaceSyncStateStore: self.workspaceSyncStateStore
        )
    }

    private func makeWorkspaceForker(shellStore: WorkspaceShellStore) -> WorkspaceForker {
        WorkspaceForker(
            core: self.core,
            workspaceSettingsStore: self.workspaceSettingsStore,
            shellStore: shellStore,
            mediaTransferStore: self.mediaTransferStore,
            outboxRewriter: self.makeWorkspaceOutboxRewriter()
        )
    }

    private func makePublicSyncConflictRepairer() -> PublicSyncConflictRepairer {
        PublicSyncConflictRepairer(
            core: self.core,
            outboxRewriter: self.makeWorkspaceOutboxRewriter()
        )
    }

    private func makeWorkspaceOutboxRewriter() -> WorkspaceOutboxRewriter {
        WorkspaceOutboxRewriter(core: self.core)
    }
}
