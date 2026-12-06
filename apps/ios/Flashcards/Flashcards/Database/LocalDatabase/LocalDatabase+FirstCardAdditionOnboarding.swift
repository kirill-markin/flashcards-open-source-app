import Foundation

struct FirstCardAdditionOnboardingSnapshot: Hashable, Sendable {
    let ownerUserId: String?
    let generation: String
    let sequence: Int64
}

struct FirstCardAdditionOnboardingState {
    let ownerUserId: String?
    let completed: Bool?
    let resetAt: String?
    let pendingCreationOperationId: String?
    let acknowledgedCreationAt: String?
    let needsServerReconciliation: Bool
    let needsServerRefresh: Bool
    let serverSupportsPreference: Bool?

    var hasPendingServerRead: Bool {
        self.needsServerReconciliation || self.needsServerRefresh
    }

    var hasQualifyingAcknowledgedCreation: Bool {
        guard let acknowledgedCreationAt else { return self.needsServerReconciliation }
        return cardAdditionQualifies(createdAt: acknowledgedCreationAt, resetAt: self.resetAt)
    }

    var displayedCompletion: Bool? {
        if self.pendingCreationOperationId != nil || self.hasQualifyingAcknowledgedCreation {
            return true
        }
        return self.completed
    }
}

struct GuestFirstCardAdditionAdoption: Hashable, Sendable {
    let payload: GuestFirstCardAdditionAdoptionRequest
    let clockSkewAt: String?
}

extension LocalDatabase {
    func loadFirstCardAdditionOnboarding() throws -> FirstCardAdditionOnboardingState {
        let cloud = try self.workspaceSettingsStore.loadCloudSettings()
        let owner = cloud.linkedUserId.map(SQLiteValue.text) ?? .null
        try self.core.execute(
            sql: """
            INSERT INTO first_card_addition_onboarding (settings_id, owner_user_id, completed, generation)
            VALUES (1, ?, CASE WHEN ? IS NULL THEN 0 END, ?)
            ON CONFLICT(settings_id) DO UPDATE SET owner_user_id = excluded.owner_user_id,
                completed = excluded.completed, pending_creation_operation_id = NULL, acknowledged_creation_at = NULL,
                needs_server_reconciliation = 0, needs_server_refresh = 0, server_supports_preference = NULL,
                local_reset_at = NULL, guest_adoption_completed = NULL, guest_adoption_reset_at = NULL,
                guest_adoption_clock_skew_at = NULL, guest_adoption_api_base_url = NULL,
                generation = excluded.generation, applied_snapshot_sequence = 0
            WHERE first_card_addition_onboarding.owner_user_id IS NOT excluded.owner_user_id
            """,
            values: [owner, owner, .text(UUID().uuidString)]
        )
        try self.core.execute(
            sql: """
            UPDATE first_card_addition_onboarding SET pending_creation_operation_id = NULL, generation = ?
            WHERE settings_id = 1 AND pending_creation_operation_id IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM outbox WHERE operation_id = pending_creation_operation_id)
            """,
            values: [.text(UUID().uuidString)]
        )
        return try self.readFirstCardAdditionOnboarding()
    }

    private func readFirstCardAdditionOnboarding() throws -> FirstCardAdditionOnboardingState {
        let rows = try self.core.query(
            sql: """
            SELECT owner_user_id, completed, pending_creation_operation_id,
                needs_server_reconciliation, needs_server_refresh, server_supports_preference, local_reset_at,
                acknowledged_creation_at
            FROM first_card_addition_onboarding WHERE settings_id = 1
            """,
            values: []
        ) { statement in
            FirstCardAdditionOnboardingState(
                ownerUserId: DatabaseCore.columnOptionalText(statement: statement, index: 0),
                completed: DatabaseCore.columnOptionalInt(statement: statement, index: 1).map { $0 == 1 },
                resetAt: DatabaseCore.columnOptionalText(statement: statement, index: 6),
                pendingCreationOperationId: DatabaseCore.columnOptionalText(statement: statement, index: 2),
                acknowledgedCreationAt: DatabaseCore.columnOptionalText(statement: statement, index: 7),
                needsServerReconciliation: DatabaseCore.columnInt64(statement: statement, index: 3) == 1,
                needsServerRefresh: DatabaseCore.columnInt64(statement: statement, index: 4) == 1,
                serverSupportsPreference: DatabaseCore.columnOptionalInt(statement: statement, index: 5).map { $0 == 1 }
            )
        }
        guard let state = rows.first else {
            throw LocalStoreError.database("First card addition onboarding state is unavailable")
        }
        return state
    }

    func bindLocalFirstCardAdditionOnboardingToCloudOwner(session: CloudLinkedSession) throws {
        if session.authorization.isGuest {
            try self.core.execute(
                sql: """
                UPDATE first_card_addition_onboarding SET owner_user_id = ?, generation = ?,
                    guest_adoption_api_base_url = CASE WHEN guest_adoption_completed IS NOT NULL THEN ? END,
                    completed = guest_adoption_completed
                WHERE settings_id = 1 AND owner_user_id IS NULL
                """,
                values: [.text(session.userId), .text(UUID().uuidString), .text(session.apiBaseUrl)]
            )
        } else {
            try self.core.execute(
                sql: """
                UPDATE first_card_addition_onboarding SET owner_user_id = ?, generation = ?, completed = NULL,
                    local_reset_at = NULL, guest_adoption_completed = NULL, guest_adoption_reset_at = NULL,
                    guest_adoption_clock_skew_at = NULL, guest_adoption_api_base_url = NULL
                WHERE settings_id = 1 AND owner_user_id IS NULL
                """,
                values: [.text(session.userId), .text(UUID().uuidString)]
            )
        }
    }

    func hasPendingOfflineFirstCardAdditionAdoption() throws -> Bool {
        let state = try self.loadFirstCardAdditionOnboarding()
        guard state.ownerUserId == nil else { return false }
        return try self.core.scalarInt(
            sql: """
            SELECT EXISTS(SELECT 1 FROM first_card_addition_onboarding
                WHERE settings_id = 1 AND owner_user_id IS NULL AND guest_adoption_completed IS NOT NULL)
            """,
            values: []
        ) == 1
    }

    func guestFirstCardAdditionAdoption(session: CloudLinkedSession) throws -> GuestFirstCardAdditionAdoption? {
        let cloud = try self.workspaceSettingsStore.loadCloudSettings()
        guard session.authorization.isGuest, cloud.cloudState == .guest, cloud.linkedUserId == session.userId,
              cloud.activeWorkspaceId == session.workspaceId else { return nil }
        let apiBaseUrls = equivalentStoredCloudApiBaseUrls(apiBaseUrl: session.apiBaseUrl, mode: session.configurationMode)
        return try self.core.query(
            sql: """
            SELECT guest_adoption_completed, guest_adoption_reset_at, guest_adoption_clock_skew_at
            FROM first_card_addition_onboarding WHERE settings_id = 1 AND owner_user_id = ?
                AND guest_adoption_api_base_url IN (SELECT value FROM json_each(?))
                AND guest_adoption_completed IS NOT NULL
            """,
            values: [.text(session.userId), .text(try self.core.encodeJsonString(value: apiBaseUrls))]
        ) { statement in
            GuestFirstCardAdditionAdoption(
                payload: GuestFirstCardAdditionAdoptionRequest(
                    completed: DatabaseCore.columnInt64(statement: statement, index: 0) == 1,
                    resetAt: DatabaseCore.columnOptionalText(statement: statement, index: 1)
                ),
                clockSkewAt: DatabaseCore.columnOptionalText(statement: statement, index: 2)
            )
        }.first
    }

    func rememberGuestFirstCardAdditionAdoptionClockSkew(
        adoption: GuestFirstCardAdditionAdoption, session: CloudLinkedSession
    ) throws {
        try self.core.inTransaction {
            guard try self.guestFirstCardAdditionAdoption(session: session) == adoption else { throw CancellationError() }
            try self.core.execute(
                sql: "UPDATE first_card_addition_onboarding SET guest_adoption_clock_skew_at = ? WHERE settings_id = 1",
                values: [.text(nowIsoTimestamp())]
            )
        }
    }

    func acknowledgeGuestFirstCardAdditionAdoption(
        adoption: GuestFirstCardAdditionAdoption, preferences: FirstCardAdditionOnboardingPreferences,
        session: CloudLinkedSession, snapshot: FirstCardAdditionOnboardingSnapshot
    ) throws {
        try self.core.inTransaction {
            guard try self.guestFirstCardAdditionAdoption(session: session) == adoption,
                  snapshot.ownerUserId == session.userId else { throw CancellationError() }
            guard let completed = preferences.completed, preferences.includesResetAt else {
                throw LocalStoreError.validation("Guest first card addition onboarding response is missing its completion or reset")
            }

            let state = try self.readFirstCardAdditionOnboarding()
            let qualifyingAck = state.acknowledgedCreationAt.flatMap { createdAt in
                cardAdditionQualifies(createdAt: createdAt, resetAt: preferences.resetAt) ? createdAt : nil
            }
            // A newer account read may already have observed a cloud Settings decision.
            let applied = try self.core.query(
                sql: """
                UPDATE first_card_addition_onboarding SET
                    completed = ?, local_reset_at = ?, server_supports_preference = 1,
                    acknowledged_creation_at = ?, needs_server_reconciliation = ?, applied_snapshot_sequence = ?
                WHERE settings_id = 1 AND applied_snapshot_sequence < ?
                RETURNING settings_id
                """,
                values: [
                    .integer(completed ? 1 : 0), preferences.resetAt.map(SQLiteValue.text) ?? .null,
                    qualifyingAck.map(SQLiteValue.text) ?? .null, .integer(qualifyingAck == nil ? 0 : 1),
                    .integer(snapshot.sequence), .integer(snapshot.sequence)
                ]
            ) { DatabaseCore.columnInt64(statement: $0, index: 0) }
            try self.core.execute(
                sql: """
                UPDATE first_card_addition_onboarding SET
                    guest_adoption_completed = NULL, guest_adoption_reset_at = NULL,
                    guest_adoption_clock_skew_at = NULL, guest_adoption_api_base_url = NULL,
                    needs_server_refresh = 1, generation = ?
                WHERE settings_id = 1
                """,
                values: [.text(UUID().uuidString)]
            )
            if !applied.isEmpty {
                try self.reselectPendingFirstCardAddition(resetAt: preferences.resetAt)
            }
        }
    }

    func recordFirstCardAddition(operationId: String, createdAt: String) throws {
        let state = try self.loadFirstCardAdditionOnboarding()
        guard state.completed != true || state.pendingCreationOperationId != nil || state.needsServerReconciliation,
              cardAdditionQualifies(createdAt: createdAt, resetAt: state.resetAt) else { return }
        if let pendingOperationId = state.pendingCreationOperationId,
           let pendingCreatedAt = try self.core.scalarOptionalText(
               sql: "SELECT (SELECT json_extract(payload_json, '$.createdAt') FROM outbox WHERE operation_id = ?)",
               values: [.text(pendingOperationId)]
           ),
           let pendingTimestamp = cardAdditionTimestampMicros(pendingCreatedAt),
           let timestamp = cardAdditionTimestampMicros(createdAt),
           pendingTimestamp > timestamp {
            return
        }
        try self.core.execute(
            sql: """
            UPDATE first_card_addition_onboarding SET pending_creation_operation_id = ?, generation = ?
            WHERE settings_id = 1
            """,
            values: [.text(operationId), .text(UUID().uuidString)]
        )
    }

    func acknowledgeFirstCardAddition(operationIds: [String], userId: String) throws {
        guard !operationIds.isEmpty else { return }
        let cloud = try self.workspaceSettingsStore.loadCloudSettings()
        guard cloud.linkedUserId == userId else { return }
        let additions = try self.outboxStore.pendingUserAdditions(
            workspaceId: nil, installationId: cloud.installationId, operationIds: operationIds
        )
        guard let latest = additions.max(by: {
            (cardAdditionTimestampMicros($0.createdAt) ?? Int64.min)
                < (cardAdditionTimestampMicros($1.createdAt) ?? Int64.min)
        }) else { return }
        let state = try self.loadFirstCardAdditionOnboarding()
        guard state.ownerUserId == userId, let latestTimestamp = cardAdditionTimestampMicros(latest.createdAt) else {
            return
        }
        let previousTimestamp = state.acknowledgedCreationAt.flatMap(cardAdditionTimestampMicros) ?? Int64.min
        let acknowledgedAt = latestTimestamp > previousTimestamp ? latest.createdAt : state.acknowledgedCreationAt
        try self.core.execute(
            sql: """
            UPDATE first_card_addition_onboarding SET
                pending_creation_operation_id = CASE WHEN pending_creation_operation_id NOT IN (
                    SELECT value FROM json_each(?)
                ) THEN pending_creation_operation_id END,
                acknowledged_creation_at = ?, needs_server_reconciliation = 1, generation = ?
            WHERE settings_id = 1 AND owner_user_id = ?
            """,
            values: [
                .text(try self.core.encodeJsonString(value: additions.map(\.operationId))),
                acknowledgedAt.map(SQLiteValue.text) ?? .null, .text(UUID().uuidString), .text(userId)
            ]
        )
    }

    func recordFirstCardAdditionOnboardingRefresh(userId: String) throws {
        try self.core.execute(
            sql: """
            UPDATE first_card_addition_onboarding SET needs_server_refresh = 1, generation = ?
            WHERE settings_id = 1 AND owner_user_id = ?
            """,
            values: [.text(UUID().uuidString), .text(userId)]
        )
    }

    func recordFirstCardAdditionOnboardingRefreshForPulledCards(userId: String) throws {
        let state = try self.loadFirstCardAdditionOnboarding()
        guard state.ownerUserId == userId, state.completed != true, state.serverSupportsPreference != false else {
            return
        }
        try self.recordFirstCardAdditionOnboardingRefresh(userId: userId)
    }

    func beginFirstCardAdditionOnboardingSnapshot() throws -> FirstCardAdditionOnboardingSnapshot {
        try self.core.inTransaction {
            _ = try self.loadFirstCardAdditionOnboarding()
            let snapshots = try self.core.query(
                sql: """
                UPDATE first_card_addition_onboarding SET snapshot_sequence = snapshot_sequence + 1
                WHERE settings_id = 1 RETURNING owner_user_id, generation, snapshot_sequence
                """,
                values: []
            ) { statement in
                FirstCardAdditionOnboardingSnapshot(
                    ownerUserId: DatabaseCore.columnOptionalText(statement: statement, index: 0),
                    generation: DatabaseCore.columnText(statement: statement, index: 1),
                    sequence: DatabaseCore.columnInt64(statement: statement, index: 2)
                )
            }
            guard let snapshot = snapshots.first else {
                throw LocalStoreError.database("First card addition onboarding snapshot is unavailable")
            }
            return snapshot
        }
    }

    func adoptFirstCardAdditionOnboarding(
        preferences: FirstCardAdditionOnboardingPreferences, userId: String, snapshot: FirstCardAdditionOnboardingSnapshot
    ) throws {
        try self.core.inTransaction {
            let state = try self.loadFirstCardAdditionOnboarding()
            // Only applied reads advance the watermark. Local writes invalidate prior generations.
            // A supported read without a cutoff can precede guest adoption and cannot settle it.
            let applied = try self.core.query(
                sql: """
                UPDATE first_card_addition_onboarding SET
                    completed = COALESCE(?, CASE WHEN ? THEN 1 ELSE completed END),
                    local_reset_at = CASE WHEN ? THEN ? ELSE local_reset_at END,
                    server_supports_preference = ?, acknowledged_creation_at = NULL,
                    needs_server_reconciliation = 0, needs_server_refresh = 0,
                    applied_snapshot_sequence = ?, snapshot_sequence = MAX(snapshot_sequence, ?)
                WHERE settings_id = 1 AND owner_user_id = ? AND applied_snapshot_sequence < ?
                    AND (guest_adoption_completed IS NULL OR NOT ? OR ? IS NOT NULL)
                    AND (generation = ? OR (owner_user_id IS NOT ? AND completed IS NULL
                        AND needs_server_reconciliation = 0 AND needs_server_refresh = 0
                        AND applied_snapshot_sequence = 0))
                RETURNING settings_id
                """,
                values: [
                    preferences.completed.map { .integer($0 ? 1 : 0) } ?? .null,
                    .integer(state.hasQualifyingAcknowledgedCreation ? 1 : 0),
                    .integer(preferences.includesResetAt ? 1 : 0), preferences.resetAt.map(SQLiteValue.text) ?? .null,
                    .integer(preferences.completed == nil ? 0 : 1),
                    .integer(snapshot.sequence), .integer(snapshot.sequence), .text(userId),
                    .integer(snapshot.sequence),
                    .integer(preferences.includesResetAt ? 1 : 0), preferences.resetAt.map(SQLiteValue.text) ?? .null,
                    .text(snapshot.generation), snapshot.ownerUserId.map(SQLiteValue.text) ?? .null
                ]
            ) { DatabaseCore.columnInt64(statement: $0, index: 0) }
            if !applied.isEmpty, preferences.includesResetAt, state.resetAt != preferences.resetAt {
                try self.reselectPendingFirstCardAddition(resetAt: preferences.resetAt)
            }
        }
    }

    func storeOfflineFirstCardAdditionOnboardingSettings(completed: Bool) throws {
        let state = try self.loadFirstCardAdditionOnboarding()
        guard state.ownerUserId == nil else { throw CancellationError() }
        let resetAt = completed ? state.resetAt : nowIsoTimestamp()
        try self.core.execute(
            sql: """
            UPDATE first_card_addition_onboarding SET
                completed = ?, local_reset_at = ?, guest_adoption_completed = ?, guest_adoption_reset_at = ?,
                guest_adoption_clock_skew_at = NULL, acknowledged_creation_at = NULL,
                needs_server_reconciliation = 0, generation = ?
            WHERE settings_id = 1 AND owner_user_id IS NULL
            """,
            values: [
                .integer(completed ? 1 : 0), resetAt.map(SQLiteValue.text) ?? .null,
                .integer(completed ? 1 : 0), resetAt.map(SQLiteValue.text) ?? .null, .text(UUID().uuidString)
            ]
        )
        try self.reselectPendingFirstCardAddition(resetAt: resetAt)
    }

    func storeCloudFirstCardAdditionOnboardingSettings(
        preferences: FirstCardAdditionOnboardingPreferences,
        previousState: FirstCardAdditionOnboardingState,
        snapshot: FirstCardAdditionOnboardingSnapshot
    ) throws {
        try self.core.inTransaction {
            let state = try self.loadFirstCardAdditionOnboarding()
            guard let owner = previousState.ownerUserId, state.ownerUserId == owner,
                  snapshot.ownerUserId == owner, let completed = preferences.completed else {
                throw CancellationError()
            }
            let qualifyingAck = state.acknowledgedCreationAt.flatMap { createdAt in
                preferences.includesResetAt && cardAdditionQualifies(createdAt: createdAt, resetAt: preferences.resetAt)
                    ? createdAt : nil
            }
            let applied = try self.core.query(
                sql: """
                UPDATE first_card_addition_onboarding SET completed = ?, generation = ?,
                    local_reset_at = CASE WHEN ? THEN ? ELSE local_reset_at END,
                    pending_creation_operation_id = CASE WHEN ? OR pending_creation_operation_id IS NOT ?
                        THEN pending_creation_operation_id END,
                    needs_server_refresh = MAX(needs_server_refresh, needs_server_reconciliation),
                    acknowledged_creation_at = ?, needs_server_reconciliation = ?, applied_snapshot_sequence = ?
                WHERE settings_id = 1 AND owner_user_id = ? AND applied_snapshot_sequence < ?
                RETURNING settings_id
                """,
                values: [
                    .integer(completed ? 1 : 0), .text(UUID().uuidString),
                    .integer(preferences.includesResetAt ? 1 : 0), preferences.resetAt.map(SQLiteValue.text) ?? .null,
                    .integer(preferences.includesResetAt ? 1 : 0),
                    previousState.pendingCreationOperationId.map(SQLiteValue.text) ?? .null,
                    qualifyingAck.map(SQLiteValue.text) ?? .null, .integer(qualifyingAck == nil ? 0 : 1),
                    .integer(snapshot.sequence), .text(owner), .integer(snapshot.sequence)
                ]
            ) { DatabaseCore.columnInt64(statement: $0, index: 0) }
            if !applied.isEmpty, preferences.includesResetAt {
                try self.reselectPendingFirstCardAddition(resetAt: preferences.resetAt)
            }
        }
    }

    private func reselectPendingFirstCardAddition(resetAt: String?) throws {
        let cloud = try self.workspaceSettingsStore.loadCloudSettings()
        // The identity reset clears workspace caches and rotates the installation ID.
        let pending = try self.outboxStore.pendingUserAdditions(
            workspaceId: nil, installationId: cloud.installationId, operationIds: nil
        ).max {
            (cardAdditionTimestampMicros($0.createdAt) ?? Int64.min)
                < (cardAdditionTimestampMicros($1.createdAt) ?? Int64.min)
        }
        let operationId = pending.flatMap { addition in
            cardAdditionQualifies(createdAt: addition.createdAt, resetAt: resetAt) ? addition.operationId : nil
        }
        try self.core.execute(
            sql: "UPDATE first_card_addition_onboarding SET pending_creation_operation_id = ? WHERE settings_id = 1",
            values: [operationId.map(SQLiteValue.text) ?? .null]
        )
    }
}
