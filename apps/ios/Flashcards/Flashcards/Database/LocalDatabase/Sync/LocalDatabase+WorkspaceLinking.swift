import Foundation

enum StudySyncRecoveryError: LocalizedError {
    case guestDestinationChanged(workspaceId: String)
    case unverifiedSchedulerDelivery(operationId: String, workspaceId: String)

    var errorDescription: String? {
        switch self {
        case .guestDestinationChanged:
            return aiSettingsLocalized(
                "settings.account.cloudSignIn.guestLocalRecovery.destinationChanged",
                "The recovery workspace has changed. Your local data is safe. Send the technical details to support."
            )
        case .unverifiedSchedulerDelivery:
            return aiSettingsLocalized(
                "settings.sync.schedulerDeliveryUnknown",
                "We can’t verify whether your scheduler settings synced. Your changes are saved locally. Send the technical details to support."
            )
        }
    }
}

enum StudyTransferError: LocalizedError {
    case unverifiedDelivery(operationId: String, workspaceId: String)
    case incompatibleHistory(workspaceId: String, reason: String)
    case needsEmptyWorkspace

    var errorDescription: String? {
        switch self {
        case .unverifiedDelivery(let operationId, let workspaceId):
            return "Study operation \(operationId) may already be on the server. Restore access to workspace \(workspaceId) and sync before transferring. Local answers are preserved."
        case .incompatibleHistory(let workspaceId, let reason):
            return "Cannot transfer study history for \(workspaceId): \(reason). Keep the original workspace and restore access to sync. Local answers are preserved."
        case .needsEmptyWorkspace:
            return "Choose an empty workspace to transfer local study changes."
        }
    }
}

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

    func bindSharedReviewHistory(workspaceId: String, ownerId: String) throws {
        try core.requireReviewModeTransaction()
        try core.execute(
            sql: """
            UPDATE study_local_actions SET owner_id = ? WHERE workspace_id = :workspace AND rejected = 1
                AND EXISTS (SELECT 1 FROM review_events r
                    WHERE r.workspace_id = :workspace AND r.review_event_id = study_local_actions.action_id)
            """, values: [.text(ownerId), .text(workspaceId)]
        )
        try core.execute(
            sql: """
            INSERT INTO study_cancellations(workspace_id, owner_id, action_id, kind)
            SELECT workspace_id, ?, action_id, kind FROM study_cancellations
            WHERE workspace_id = ? AND kind = 'review_rating'
            ON CONFLICT(workspace_id, owner_id, action_id) DO NOTHING
            """, values: [.text(ownerId), .text(workspaceId)]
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
            let settings = try workspaceSettingsStore.loadCloudSettings()
            guard settings.cloudState == .linked, settings.linkedUserId == linkedSession.userId,
                  workspace.workspaceId == linkedSession.workspaceId, !linkedSession.authorization.isGuest else {
                throw CancellationError()
            }
            try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
            try self.activateLinkedWorkspace(
                workspaceId: workspace.workspaceId, linkedSession: linkedSession, shellStore: shellStore
            )
        }
    }

    private func activateLinkedWorkspace(
        workspaceId: String, linkedSession: CloudLinkedSession, shellStore: WorkspaceShellStore
    ) throws {
        let membership = try ProgressWorkspaceMembership.read(core: core, userId: linkedSession.userId)
        if membership.retired.contains(workspaceId) {
            try membership.replace(
                core: core, userId: linkedSession.userId, retired: membership.retired.subtracting([workspaceId])
            )
        }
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

    func requireStudyWorkSynced() throws {
        for workspace in try workspaceSettingsStore.loadCachedWorkspaces() {
            try requireNoPendingStudy(workspaceId: workspace.workspaceId)
        }
    }

    private static let transferableStudyAttempts = """
        (\(OutboxStore.unprocessedDispatchHistory) AND (o.attempt_count = 0 OR :guest = 1))
        """

    // Before the first link, no client could push this installation's local outbox.
    // Disconnecting a previously linked workspace clears its content outbox.
    private static let freshOfflineSchedulerEdit = """
        (attempt_count = 0 AND last_error IS NULL AND json_type(payload_json, '$.dispatched') IS NULL
         AND json_type(payload_json, '$.unprocessedAttempts') IS NULL
         AND EXISTS (
             SELECT 1 FROM app_local_settings a JOIN sync_state s ON s.workspace_id = a.active_workspace_id
             WHERE a.settings_id = 1 AND a.cloud_state = 'disconnected' AND a.installation_id = o.installation_id
               AND a.linked_user_id IS NULL AND a.linked_workspace_id IS NULL AND a.linked_email IS NULL
               AND s.workspace_id = o.workspace_id AND s.last_applied_hot_change_id = 0
               AND s.last_applied_review_sequence_id = 0 AND s.has_hydrated_hot_state = 0
               AND s.has_hydrated_review_history = 0 AND s.pending_review_history_import = 0
               AND s.review_schedule_acknowledgement_token IS NULL
         ))
        """

    private func requireUndispatchedStudyWrites(scope: ReviewModeScope, cloudState: CloudAccountState) throws {
        if let operation = try core.scalarOptionalText(
            sql: """
            SELECT (SELECT operation_id FROM outbox o WHERE workspace_id = :workspace AND (
                (entity_type IN ('study_action', 'study_undo') AND
                    (json_extract(payload_json, '$.ownerId') IS NOT :owner OR installation_id != :installation
                        OR NOT \(Self.transferableStudyAttempts)))
                OR (entity_type = 'workspace_scheduler_settings' AND
                    (installation_id != :installation OR entity_id != :workspace OR operation_type != 'upsert'
                        OR NOT (\(OutboxStore.unprocessedDispatchHistory) OR \(Self.freshOfflineSchedulerEdit))))
            ) LIMIT 1)
            """, values: scope.bindings + [.text(scope.installationId), .integer(cloudState == .guest ? 1 : 0)]
        ) {
            throw StudyTransferError.unverifiedDelivery(operationId: operation, workspaceId: scope.workspaceId)
        }
    }

    // History import cannot represent cancellations or acknowledged operation dependencies.
    func requireTransferableStudyHistory(workspaceId: String) throws {
        let settings = try workspaceSettingsStore.loadCloudSettings()
        let scope = try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings)
        try requireUndispatchedStudyWrites(scope: scope, cloudState: settings.cloudState)
        try requireImportableStudyState(workspaceId: workspaceId)
        if let attempt = try core.scalarOptionalText(
            sql: """
            SELECT (SELECT p.attempt_id FROM practice_answers p
                WHERE p.workspace_id = :workspace AND p.owner_id = :owner AND (
                    p.practice_sequence_id IS NOT NULL OR p.answered_at_server_millis IS NOT NULL OR NOT EXISTS (
                        SELECT 1 FROM outbox o WHERE o.workspace_id = :workspace AND o.installation_id = ?
                          AND o.entity_id = p.attempt_id AND o.operation_type = 'append'
                          AND ((o.entity_type = 'study_action' AND o.operation_id = p.attempt_id
                                AND \(Self.transferableStudyAttempts)
                                AND json_extract(o.payload_json, '$.ownerId') = :owner
                                AND json_extract(o.payload_json, '$.entry.payload.kind') = 'practice_rating'
                                AND json_extract(o.payload_json, '$.entry.payload.cardId') = p.card_id)
                            OR (o.entity_type = 'practice_answer' AND o.attempt_count = 0 AND ? = 1
                                AND json_extract(o.payload_json, '$.cardId') = p.card_id))
                    )
                ) LIMIT 1)
            """, values: scope.bindings + [
                .text(scope.installationId), .integer(settings.cloudState == .guest ? 1 : 0),
                .integer(settings.linkedUserId == nil ? 1 : 0)
            ]
        ) {
            throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: "Practice answer \(attempt) may already belong to another workspace")
        }
        if settings.linkedUserId != nil, try hasImportableReviews(workspaceId: workspaceId) {
            throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: "Cannot verify Review cancellations without the source session")
        }
    }

    func hasImportableReviews(workspaceId: String) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS(SELECT 1 FROM review_events WHERE workspace_id = :workspace
                AND review_event_id NOT IN (SELECT action_id FROM nonimportable_study_answers WHERE workspace_id = :workspace))
            """, values: [.text(workspaceId)]
        ) == 1
    }

    func requireImportableStudyState(workspaceId: String) throws {
        if let conflict = try core.scalarOptionalText(
            sql: """
            SELECT (
                SELECT 'cancelled answer ' || action_id FROM study_cancellations
                WHERE workspace_id = :workspace AND kind IN ('review_rating', 'practice_rating')
                UNION ALL
                SELECT 'rejected Practice answer ' || a.action_id FROM study_local_actions a
                JOIN practice_answers p ON p.attempt_id = a.action_id AND p.workspace_id = a.workspace_id
                WHERE a.workspace_id = :workspace AND a.rejected = 1
                UNION ALL
                SELECT 'unreconciled card ' || card_id FROM study_repairs
                WHERE workspace_id = :workspace AND (predecessor IS NOT NULL OR reason IS NOT NULL)
                UNION ALL
                SELECT 'undelivered rejection ' || issue_id FROM study_rejections WHERE workspace_id = :workspace
                UNION ALL
                SELECT 'external study dependency ' || operation_id FROM outbox o
                WHERE workspace_id = :workspace AND entity_type IN ('study_action', 'study_undo')
                  AND ((entity_type = 'study_undo' AND NOT EXISTS (
                      SELECT 1 FROM outbox a WHERE a.workspace_id = :workspace AND a.operation_id = o.entity_id
                        AND a.entity_type = 'study_action' AND a.rowid < o.rowid
                  )) OR (json_extract(payload_json, '$.dependsOnOperationId') IS NOT NULL AND NOT EXISTS (
                      SELECT 1 FROM outbox a WHERE a.workspace_id = :workspace
                        AND a.operation_id = json_extract(o.payload_json, '$.dependsOnOperationId')
                        AND a.entity_type IN ('study_action', 'study_undo') AND a.rowid < o.rowid
                  )))
                LIMIT 1
            )
            """, values: [.text(workspaceId)]
        ) {
            throw StudyTransferError.incompatibleHistory(workspaceId: workspaceId, reason: conflict)
        }
    }

    private static let pendingStudyWritePredicate = """
        (entity_type IN ('study_action', 'study_undo')
            OR (entity_type = 'practice_answer' AND operation_type = 'append'))
        """

    func requireNoPendingStudy(workspaceId: String) throws {
        if let id = try core.scalarOptionalText(
            sql: """
            SELECT (SELECT operation_id FROM outbox WHERE workspace_id = :workspace
                AND \(Self.pendingStudyWritePredicate)
                UNION ALL
                SELECT COALESCE(predecessor, card_id) FROM study_repairs WHERE workspace_id = :workspace
                    AND (predecessor IS NOT NULL OR reason IS NOT NULL)
                UNION ALL
                SELECT issue_id FROM study_rejections WHERE workspace_id = :workspace
                LIMIT 1)
            """, values: [.text(workspaceId)]
        ) {
            throw LocalStoreError.validation("Sync pending study operation \(id) before replacing workspace \(workspaceId)")
        }
    }

    func requireOtherWorkspacesReplaceable(localWorkspaceId: String) throws {
        for cached in try workspaceSettingsStore.loadCachedWorkspaces() where cached.workspaceId != localWorkspaceId {
            try requireNoPendingStudy(workspaceId: cached.workspaceId)
        }
    }

    func requireGuestRecoveryStudyTransfer(localWorkspaceId: String) throws {
        try requireOtherWorkspacesReplaceable(localWorkspaceId: localWorkspaceId)
        try requireTransferableStudyHistory(workspaceId: localWorkspaceId)
    }

    private static let pendingStudyLinkPredicate = """
        (\(pendingStudyWritePredicate) OR entity_type = 'workspace_scheduler_settings')
        """

    func hasStudyLinkConstraints(workspaceId: String) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS (SELECT 1 FROM outbox WHERE workspace_id = :workspace
                AND \(Self.pendingStudyLinkPredicate))
                OR EXISTS (SELECT 1 FROM practice_answers WHERE workspace_id = :workspace)
                OR EXISTS (SELECT 1 FROM study_rejections WHERE workspace_id = :workspace)
                OR EXISTS (SELECT 1 FROM study_repairs WHERE workspace_id = :workspace)
                OR EXISTS (SELECT 1 FROM study_cancellations WHERE workspace_id = :workspace)
                OR EXISTS (SELECT 1 FROM study_local_actions WHERE workspace_id = :workspace AND rejected = 1)
            """, values: [.text(workspaceId)]
        ) == 1
    }

    func requireReplaceableStudyWorkspace(workspaceId: String) throws {
        if try workspaceSettingsStore.loadCloudSettings().linkedUserId == nil,
           try core.scalarInt(
               sql: """
               SELECT EXISTS(SELECT 1 FROM outbox WHERE workspace_id = ?
                   AND \(Self.pendingStudyLinkPredicate))
               """,
               values: [.text(workspaceId)]
           ) == 1 {
            try requireTransferableStudyHistory(workspaceId: workspaceId)
            throw StudyTransferError.needsEmptyWorkspace
        }
        try requireNoPendingStudy(workspaceId: workspaceId)
    }

    private func requireCurrentWorkspace(_ workspaceId: String) throws {
        guard try workspaceSettingsStore.loadWorkspace().workspaceId == workspaceId else {
            throw CancellationError()
        }
    }

    func hasPendingSchedulerReplay(workspaceId: String) throws -> Bool {
        try hasPendingStudyRating(workspaceId: workspaceId) || hasPendingSchedulerSettings(workspaceId: workspaceId)
    }

    func hasLegacySchedulerSettings(workspaceId: String) throws -> Bool {
        try core.scalarInt(
            sql: """
            SELECT EXISTS(SELECT 1 FROM outbox WHERE workspace_id = ? AND entity_type = 'workspace_scheduler_settings'
                AND json_type(payload_json, '$.dispatched') IS NULL)
            """, values: [.text(workspaceId)]
        ) == 1
    }

    private func prepareSchedulerTransfer(
        localWorkspaceId: String, destinationWorkspaceId: String, remote: WorkspaceSchedulerSettings?
    ) throws {
        let settings = try workspaceSettingsStore.loadCloudSettings()
        if settings.cloudState == .guest {
            guard try hasPendingSchedulerReplay(workspaceId: localWorkspaceId) else { return }
        } else {
            guard try hasLegacySchedulerSettings(workspaceId: localWorkspaceId) else { return }
        }
        guard let remote, remote.isUntouchedSeed(workspaceId: destinationWorkspaceId) else {
            throw StudyTransferError.needsEmptyWorkspace
        }
        // Persist the proof before the fork removes the disconnected source identity.
        try core.execute(
            sql: """
            UPDATE outbox AS o SET payload_json = json_set(payload_json, '$.dispatched', json('false'))
            WHERE workspace_id = ? AND entity_type = 'workspace_scheduler_settings' AND \(Self.freshOfflineSchedulerEdit)
            """, values: [.text(localWorkspaceId)]
        )
        let destination = try ReviewModeScope(workspaceId: destinationWorkspaceId, cloudSettings: settings)
        let baseline = try prepareSeededScheduler(localWorkspaceId: localWorkspaceId, scope: destination, remote: remote)
        var replay = try BootstrapSchedulerReplay(scope: destination, canonical: baseline ?? remote)
        try replay.validate(loadOutboxEntries(workspaceId: localWorkspaceId, limit: Int.max))
    }

    func migrateLocalWorkspaceToLinkedWorkspace(
        localWorkspaceId: String,
        linkedSession: CloudLinkedSession,
        remoteWorkspaceIsEmpty: Bool
    ) throws {
        try migrateLocalWorkspaceToLinkedWorkspace(
            localWorkspaceId: localWorkspaceId, linkedSession: linkedSession,
            remoteWorkspaceIsEmpty: remoteWorkspaceIsEmpty, destinationScheduler: nil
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
        remoteWorkspaceIsEmpty: Bool,
        destinationScheduler: WorkspaceSchedulerSettings?,
        userDefaults: UserDefaults = .standard
    ) throws {
        if localWorkspaceId == linkedSession.workspaceId {
            try self.core.inTransaction {
                try requireCurrentWorkspace(localWorkspaceId)
                let settings = try self.workspaceSettingsStore.loadCloudSettings()
                if settings.linkedUserId != linkedSession.userId,
                   settings.linkedUserId != nil || (!remoteWorkspaceIsEmpty && !linkedSession.authorization.isGuest) {
                    try requireReplaceableStudyWorkspace(workspaceId: localWorkspaceId)
                }
                if remoteWorkspaceIsEmpty || linkedSession.authorization.isGuest {
                    if settings.linkedUserId == nil {
                        let source = try ReviewModeScope(workspaceId: localWorkspaceId, cloudSettings: settings)
                        try requireUndispatchedStudyWrites(scope: source, cloudState: settings.cloudState)
                        try prepareSchedulerTransfer(
                            localWorkspaceId: localWorkspaceId, destinationWorkspaceId: linkedSession.workspaceId,
                            remote: destinationScheduler
                        )
                        try self.bindReviewModes(source: source, session: linkedSession)
                    }
                    try self.bindLocalFirstCardAdditionOnboardingToCloudOwner(session: linkedSession)
                }
                if settings.linkedUserId != linkedSession.userId {
                    try bindSharedReviewHistory(
                        workspaceId: localWorkspaceId, ownerId: ReviewModeScope.linkedOwnerId(userId: linkedSession.userId)
                    )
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
            try requireCurrentWorkspace(localWorkspaceId)
            try requireOtherWorkspacesReplaceable(localWorkspaceId: localWorkspaceId)
            if remoteWorkspaceIsEmpty {
                try requireTransferableStudyHistory(workspaceId: localWorkspaceId)
                try prepareSchedulerTransfer(
                    localWorkspaceId: localWorkspaceId, destinationWorkspaceId: linkedSession.workspaceId, remote: destinationScheduler
                )
                let staged = try self.stageReviewModesForLink(
                    localWorkspaceId: localWorkspaceId, session: linkedSession, userDefaults: userDefaults
                )
                if staged == nil { try requireNoPendingStudy(workspaceId: localWorkspaceId) }
                try workspaceForker.preserveLocalDataForEmptyRemoteWorkspace(
                    sourceWorkspaceId: localWorkspaceId,
                    destinationWorkspaceId: linkedSession.workspaceId
                )
                try bindSharedReviewHistory(
                    workspaceId: linkedSession.workspaceId, ownerId: ReviewModeScope.linkedOwnerId(userId: linkedSession.userId)
                )
                if let staged {
                    try self.bindReviewModes(source: staged, session: linkedSession)
                }
            } else {
                try requireReplaceableStudyWorkspace(workspaceId: localWorkspaceId)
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

    private func stageReviewModesForLink(
        localWorkspaceId: String, session: CloudLinkedSession, userDefaults: UserDefaults
    ) throws -> ReviewModeScope? {
        let settings = try self.workspaceSettingsStore.loadCloudSettings()
        if settings.linkedUserId != nil {
            // An empty workspace alone does not establish continuity with a signed-in guest.
            guard settings.cloudState == .guest, !session.authorization.isGuest,
                  let recovery = loadCloudCredentialRecoveryState(userDefaults: userDefaults, decoder: self.core.decoder),
                  recovery.reason == .guestSessionMissing else { return nil }
            let hosts = equivalentStoredCloudApiBaseUrls(apiBaseUrl: session.apiBaseUrl, mode: session.configurationMode)
            guard recovery.previousCloudState == .guest,
                  recovery.installationId == settings.installationId,
                  recovery.linkedUserId == settings.linkedUserId,
                  (recovery.activeWorkspaceId ?? recovery.linkedWorkspaceId) == localWorkspaceId,
                  (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == localWorkspaceId,
                  recovery.configurationMode == session.configurationMode, hosts.contains(recovery.apiBaseUrl),
                  let checkpoint = try loadGuestLocalRecoveryWorkspaceCheckpoint(userDefaults: userDefaults, decoder: self.core.decoder),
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

    func recordDiscardedGuestDemo(guest: PendingGuestUpgradeGuestIdentityState, droppedCardIds: [String]) throws {
        try core.inTransaction {
            let settings = try workspaceSettingsStore.loadCloudSettings()
            guard settings.cloudState == .guest, settings.linkedUserId == guest.userId,
                  (settings.activeWorkspaceId ?? settings.linkedWorkspaceId) == guest.workspaceId else {
                throw LocalStoreError.validation("Cannot verify the original guest workspace for demo discard")
            }
            let ownerId = try ReviewModeScope.linkedOwnerId(userId: guest.userId)
            for cardId in droppedCardIds {
                // A rejected Review keeps its ID even if a later workspace fork remaps its parent.
                let marked = try core.execute(
                    sql: """
                    INSERT INTO discarded_guest_demo_reviews(review_event_id)
                    SELECT r.review_event_id FROM review_events r
                    JOIN study_local_actions a ON a.workspace_id = r.workspace_id AND a.action_id = r.review_event_id
                    JOIN cards c ON c.workspace_id = r.workspace_id AND c.card_id = r.card_id
                    WHERE r.workspace_id = ? AND r.card_id = ? AND a.owner_id = ? AND a.rejected = 1
                        AND c.deleted_at IS NULL
                    """, values: [.text(guest.workspaceId), .text(cardId), .text(ownerId)]
                )
                guard marked > 0 else { continue }
                try core.execute(
                    sql: "UPDATE cards SET deleted_at = ? WHERE workspace_id = ? AND card_id = ?",
                    values: [.text(nowIsoTimestamp()), .text(guest.workspaceId), .text(cardId)]
                )
                try cardStore.replaceCardTagsReadModel(workspaceId: guest.workspaceId, cardId: cardId, tags: [])
            }
        }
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

    private func moveRejectedGuestStudyAnswers(source: ReviewModeScope, session: CloudLinkedSession) throws {
        try core.requireReviewModeTransaction()
        let destination = [SQLiteValue.text(session.workspaceId), .text(try ReviewModeScope.linkedOwnerId(userId: session.userId))]
        try core.execute(
            sql: """
            UPDATE practice_answers SET workspace_id = ?, owner_id = ?
            WHERE workspace_id = :source AND owner_id = :guest AND attempt_id IN (
                SELECT action_id FROM study_local_actions WHERE workspace_id = :source AND owner_id = :guest AND rejected = 1
            )
            """, values: destination + source.bindings
        )
        if session.workspaceId != source.workspaceId {
            let move = [SQLiteValue.text(session.workspaceId)] + source.bindings
            try core.execute(
                sql: """
                UPDATE review_events SET workspace_id = ?
                WHERE workspace_id = :source AND review_event_id IN (
                    SELECT action_id FROM study_local_actions WHERE workspace_id = :source AND owner_id = ? AND rejected = 1
                )
                """, values: move
            )
            // Deleting the guest shell would cascade through cards to the moved Review events.
            for table in ["cards", "card_tags"] {
                try core.execute(
                    sql: """
                    UPDATE \(table) SET workspace_id = :destination WHERE workspace_id = ?
                        AND card_id IN (SELECT card_id FROM review_events WHERE workspace_id = :destination)
                    """, values: [.text(session.workspaceId), .text(source.workspaceId)]
                )
            }
        }
        try core.execute(
            sql: """
            UPDATE study_local_actions SET workspace_id = :destination, owner_id = :owner
            WHERE workspace_id = ? AND owner_id = ? AND rejected = 1 AND action_id IN (
                SELECT review_event_id FROM review_events WHERE workspace_id = :destination
                UNION ALL
                SELECT attempt_id FROM practice_answers WHERE workspace_id = :destination AND owner_id = :owner
            )
            """, values: destination + source.bindings
        )
    }

    // Verified guest merges preserve action IDs. Keep exclusions available while
    // the destination replays the server's newly assigned cancellation sequences.
    func copyGuestStudyCancellations(source: ReviewModeScope, session: CloudLinkedSession) throws {
        try core.requireReviewModeTransaction()
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: session.userId)
        try core.execute(
            sql: """
            INSERT INTO study_cancellations(workspace_id, owner_id, action_id, kind)
            SELECT ?, ?, action_id, kind FROM study_cancellations
            WHERE workspace_id = ? AND (owner_id = ? OR kind = 'review_rating')
            ON CONFLICT(workspace_id, owner_id, action_id) DO NOTHING
            """, values: [.text(session.workspaceId), .text(ownerId)] + source.bindings
        )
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
            try requireOtherWorkspacesReplaceable(localWorkspaceId: localWorkspaceId)
            if localWorkspaceId == workspace.workspaceId {
                if settings.cloudState == .guest && settings.linkedUserId != linkedSession.userId {
                    try requireNoPendingStudy(workspaceId: localWorkspaceId)
                    let previousScope = try ReviewModeScope(workspaceId: localWorkspaceId, cloudSettings: settings)
                    try self.moveRejectedGuestPracticeAnswers(
                        localWorkspaceId: localWorkspaceId, linkedSession: linkedSession, settings: settings
                    )
                    try moveRejectedGuestStudyAnswers(source: previousScope, session: linkedSession)
                    try copyGuestStudyCancellations(source: previousScope, session: linkedSession)
                    try bindSharedReviewHistory(
                        workspaceId: localWorkspaceId, ownerId: ReviewModeScope.linkedOwnerId(userId: linkedSession.userId)
                    )
                    try ReviewModeStore(core: self.core, scope: previousScope).clearReviewModes()
                }
                try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
                try shellStore.updateAccountWorkspaceReference(workspaceId: workspace.workspaceId)
            } else {
                try requireNoPendingStudy(workspaceId: localWorkspaceId)
                try shellStore.assertNoPendingOutboxEntriesBeforeGuestWorkspaceDelete(workspaceId: localWorkspaceId)
                try shellStore.deleteWorkspaceIfExists(workspaceId: workspace.workspaceId)
                try shellStore.ensureLinkedWorkspaceShell(workspace: workspace)
                if settings.cloudState == .guest {
                    let source = try ReviewModeScope(workspaceId: localWorkspaceId, cloudSettings: settings)
                    try moveRejectedGuestStudyAnswers(source: source, session: linkedSession)
                    try copyGuestStudyCancellations(source: source, session: linkedSession)
                }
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
            let settings = try workspaceSettingsStore.loadCloudSettings()
            guard settings.cloudState == .linked, settings.linkedUserId == linkedSession.userId,
                  linkedSession.workspaceId == replacementWorkspace.workspaceId,
                  replacementWorkspace.workspaceId != localWorkspaceId else { throw CancellationError() }
            try requireCurrentWorkspace(localWorkspaceId)
            try shellStore.ensureLinkedWorkspaceShell(workspace: replacementWorkspace)
            try activateLinkedWorkspace(
                workspaceId: replacementWorkspace.workspaceId, linkedSession: linkedSession, shellStore: shellStore
            )
            try shellStore.deleteWorkspaceIfExists(workspaceId: localWorkspaceId)
            let membership = try ProgressWorkspaceMembership.read(core: core, userId: linkedSession.userId)
            try membership.replace(
                core: core, userId: linkedSession.userId,
                retired: membership.retired.union([localWorkspaceId])
            )
        }
    }

    func resetForAccountDeletion() throws {
        try self.core.resetForAccountDeletion(validate: {}, clearIdentity: {})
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

// A workspace shell can outlive access or be absent while the account still has access.
struct ProgressWorkspaceMembership: Equatable {
    let revision: String?
    let retired: Set<String>

    static func currentRevision(core: DatabaseCore, userId: String?) throws -> String? {
        guard let userId else { return nil }
        return try core.scalarOptionalText(
            sql: "SELECT (SELECT revision FROM study_progress_membership WHERE owner_id = ?)",
            values: [.text(try ReviewModeScope.linkedOwnerId(userId: userId))]
        )
    }

    static func read(core: DatabaseCore, userId: String?) throws -> Self {
        let initial = Self(revision: nil, retired: [])
        guard let userId else { return initial }
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: userId)
        return try core.query(
            sql: "SELECT revision, retired_json FROM study_progress_membership WHERE owner_id = ?",
            values: [.text(ownerId)]
        ) { statement in
            let json = DatabaseCore.columnText(statement: statement, index: 1)
            return Self(
                revision: DatabaseCore.columnText(statement: statement, index: 0),
                retired: try core.decoder.decode(Set<String>.self, from: Data(json.utf8))
            )
        }.first ?? initial
    }

    func replace(core: DatabaseCore, userId: String, retired: Set<String>) throws {
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: userId)
        let removed = retired.subtracting(self.retired)
        // A rejoin can restore the shell before its cancellation pull catches up.
        // Keep observations across retirement and filter them at read time.
        try core.execute(
            sql: """
            INSERT INTO study_progress_membership(owner_id, revision, retired_json) VALUES (?, ?, ?)
            ON CONFLICT(owner_id) DO UPDATE SET revision = excluded.revision, retired_json = excluded.retired_json,
                retirement_confirmed_by = CASE WHEN ? THEN NULL ELSE retirement_confirmed_by END
            """, values: [
                .text(ownerId), .text(UUID().uuidString), .text(try core.encodeJsonString(value: retired)),
                .integer(removed.isEmpty ? 0 : 1)
            ]
        )
    }
}
