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
            try shellStore.ensureSyncStateExists(workspaceId: workspace.workspaceId)
            try shellStore.updateAccountWorkspaceReference(workspaceId: workspace.workspaceId)
            try self.workspaceSettingsStore.updateCloudSettings(
                cloudState: .linked,
                linkedUserId: linkedSession.userId,
                linkedWorkspaceId: workspace.workspaceId,
                activeWorkspaceId: workspace.workspaceId,
                linkedEmail: linkedSession.email
            )
        }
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

    /**
     Switches local storage after backend guest-upgrade completion.

     Backend completion only merges guest cloud state that was already synced,
     so this path never migrates pending guest outbox rows into the linked
     workspace. Remaining local hydration comes from ordinary linked sync.
     */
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
            if localWorkspaceId == workspace.workspaceId {
                let settings = try self.workspaceSettingsStore.loadCloudSettings()
                if settings.cloudState == .guest && settings.linkedUserId != linkedSession.userId {
                    let previousScope = try ReviewModeScope(workspaceId: localWorkspaceId, cloudSettings: settings)
                    try ReviewModeStore(core: self.core, scope: previousScope).clearReviewModes()
                }
                try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
                try shellStore.updateAccountWorkspaceReference(workspaceId: workspace.workspaceId)
            } else {
                try shellStore.assertNoPendingOutboxEntriesBeforeGuestWorkspaceDelete(workspaceId: localWorkspaceId)
                try shellStore.deleteWorkspaceIfExists(workspaceId: workspace.workspaceId)
                try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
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
