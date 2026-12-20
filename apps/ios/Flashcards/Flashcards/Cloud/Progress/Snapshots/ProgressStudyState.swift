import Foundation

struct ProgressStudyState: Equatable {
    struct Pending: Equatable {
        let operationId: String
        let predecessor: String?
        let occurredAt: String
        let timeZone: String
    }

    var serverRevision: UUID?
    var membership = ProgressWorkspaceMembership(revision: nil, retired: [])
    var revisions: [String: String] = [:]
    var cursors: [String: Int64] = [:]
    var pending: [String: Pending] = [:]

    // After another answer today, removing only today's answers leaves exactly the same active dates.
    func onlyUndidToday(since previous: Self, today: String) throws -> Bool {
        guard serverRevision == previous.serverRevision, membership == previous.membership,
              revisions == previous.revisions, cursors == previous.cursors, pending != previous.pending,
              previous.pending.keys.allSatisfy({ pending[$0] != nil }) else { return false }
        for (workspace, undo) in pending where previous.pending[workspace] != undo {
            guard undo.predecessor == previous.pending[workspace]?.operationId else { return false }
            guard let date = parseIsoTimestamp(value: undo.occurredAt) else {
                throw LocalStoreError.validation("Invalid Undo target timestamp for \(undo.operationId): \(undo.occurredAt)")
            }
            let calendar = try makeProgressStoreCalendar(timeZone: progressTimeZone(identifier: undo.timeZone))
            guard progressLocalDateStringForStore(date: date, calendar: calendar) == today else { return false }
        }
        return true
    }

    static func read(
        database: LocalDatabase, membership: ProgressWorkspaceMembership,
        serverRevision: UUID, serverOrigin: String?
    ) throws -> (Self, Set<StudyHistoryRefresh>, [String]) {
        try database.core.inReadTransaction {
            let settings = try database.workspaceSettingsStore.loadCloudSettings()
            var state = Self(serverRevision: serverRevision)
            state.revisions["server"] = serverOrigin
            let revision = try ProgressWorkspaceMembership.currentRevision(core: database.core, userId: settings.linkedUserId)
            state.membership = revision == membership.revision ? membership
                : try ProgressWorkspaceMembership.read(core: database.core, userId: settings.linkedUserId)
            // All persisted reports and owner-wide activity must expire together, including after rejoining.
            state.revisions["membership"] = revision
            var refreshes = Set<StudyHistoryRefresh>()
            let workspaceIds = try state.membership.workspaceIds(store: database.workspaceSettingsStore)
            for workspaceId in workspaceIds {
                let scope = try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings)
                let row = try database.core.query(
                    sql: """
                    SELECT s.cursor, COALESCE(s.refresh_token, r.revision), s.refresh_token
                    FROM study_state s LEFT JOIN study_progress_revisions r USING (workspace_id, owner_id)
                    WHERE s.workspace_id = ? AND s.owner_id = ?
                    """, values: scope.bindings
                ) {
                    (cursor: DatabaseCore.columnInt64(statement: $0, index: 0),
                     revision: DatabaseCore.columnOptionalText(statement: $0, index: 1),
                     token: DatabaseCore.columnOptionalText(statement: $0, index: 2))
                }.first
                if let row {
                    if row.cursor > 0 { state.cursors[scope.workspaceId] = row.cursor }
                    state.revisions[scope.workspaceId] = row.revision
                    if let token = row.token { refreshes.insert(StudyHistoryRefresh(scope: scope, token: token)) }
                }
                // Only a new Undo changes the tail. Retirement also advances the durable refresh token.
                let pending = try database.core.query(
                    sql: """
                    SELECT operation_id, json_extract(payload_json, '$.entry.occurredAt'),
                           json_extract(payload_json, '$.entry.payload.timeZone')
                    FROM outbox WHERE workspace_id = ? AND entity_type = 'study_undo'
                    AND json_extract(payload_json, '$.ownerId') = ?
                    AND json_extract(payload_json, '$.entry.payload.rating') IS NOT NULL
                    ORDER BY rowid DESC LIMIT 2
                    """, values: scope.bindings
                ) {
                    (id: DatabaseCore.columnText(statement: $0, index: 0),
                     occurredAt: DatabaseCore.columnText(statement: $0, index: 1),
                     timeZone: DatabaseCore.columnText(statement: $0, index: 2))
                }
                if let latest = pending.first {
                    state.pending[scope.workspaceId] = Pending(
                        operationId: latest.id, predecessor: pending.dropFirst().first?.id,
                        occurredAt: latest.occurredAt, timeZone: latest.timeZone
                    )
                }
            }
            return (state, refreshes, workspaceIds)
        }
    }
}

extension ProgressWorkspaceMembership {
    func includes(_ workspaceId: String) -> Bool {
        !retired.contains(workspaceId)
    }

    func workspaceIds(store: WorkspaceSettingsStore) throws -> [String] {
        try store.loadCachedWorkspaces().map(\.workspaceId).filter(includes)
    }
}

extension LocalDatabase {
    func observedProgressCoverage(userId: String) throws -> [String: Int64] {
        let ownerId = try ReviewModeScope.linkedOwnerId(userId: userId)
        let rows = try core.query(
            sql: """
            SELECT workspace_id, MAX(cancellation_sequence) FROM study_progress_observations
            WHERE owner_id = ? GROUP BY workspace_id
            """, values: [.text(ownerId)]
        ) { (DatabaseCore.columnText(statement: $0, index: 0), DatabaseCore.columnInt64(statement: $0, index: 1)) }
        return Dictionary(uniqueKeysWithValues: rows)
    }

    func undispatchedStudyOperations() throws -> Set<String> {
        Set(try core.query(
            sql: """
            SELECT operation_id FROM outbox WHERE entity_type IN ('study_action', 'study_undo')
            AND NOT EXISTS (SELECT 1 FROM study_progress_dispatch d WHERE d.operation_id = outbox.operation_id)
            """, values: []
        ) { DatabaseCore.columnText(statement: $0, index: 0) })
    }
}

extension Array where Element == ProgressReviewHistoryWatermark {
    var cancellationCoverage: [String: Int64] {
        Dictionary(uniqueKeysWithValues: compactMap {
            $0.cancellationSequenceId > 0 ? ($0.workspaceId, $0.cancellationSequenceId) : nil
        })
    }
}

@MainActor
extension FlashcardsStore {
    func progressStudyDidUndo(_ change: LocalStudyUndo) {
        do {
            guard self.localDatabaseURL == change.databaseURL, let settings = self.cloudSettings,
                  try ReviewModeScope(workspaceId: change.owner.scope.workspaceId, cloudSettings: settings) == change.owner.scope else {
                return
            }
            _ = try self.prepareProgressScope(now: Date())
            self.scheduleDeferredProgressRefresh()
        } catch {
            self.presentTechnicalError(error)
            self.replaceProgressErrorMessage(message: localizedProgressUnavailableErrorMessage())
        }
    }

    // A previous process may have applied the page without reaching sync completion.
    func finishPublishedStudyRefreshes() throws {
        for refresh in self.progressStudyRefreshes {
            try self.finishProgressStudyRefresh(refresh)
        }
    }

    func finishProgressStudyRefresh(_ refresh: StudyHistoryRefresh) throws {
        guard self.progressStudyRefreshes.contains(refresh), let database = self.database,
              try database.reviewModeScope(workspaceId: refresh.scope.workspaceId) == refresh.scope else { return }
        try database.finishStudyHistoryRefresh(refresh)
        self.progressStudyRefreshes.remove(refresh)
    }

    func resetStudyProjections() {
        self.progressReviewedAtClientCache?.practice.load?.cancel()
        self.progressReviewedAtClientCache?.practice.request = nil
        self.progressReviewedAtClientCache?.practice.projection = nil
        self.progressReviewedAtClientCache?.practice.answeredToday = nil
        self.progressReviewedAtClientCache?.practice.regradeSource = nil
        self.progressReviewedAtClientRevision += 1
        self.applyProgressSnapshot(snapshot: nil)
    }

    // A summary and a series may finish in either order. Never union activity across an Undo.
    func observeProgressCoverage(
        _ marks: [ProgressReviewHistoryWatermark], generatedAt: String?, priorCoverage: [String: Int64],
        reportMembership: ProgressReportMembership
    ) throws {
        let membership = reportMembership.membership
        let retired = reportMembership.retired
        let coverage = marks.cancellationCoverage
        guard reportMembership.observation == self.progressMembershipObservation,
              membership == self.progressStudyState.membership,
              self.progressCancellationCoverage.allSatisfy({
                  retired.contains($0.key) || coverage[$0.key, default: 0] >= $0.value
              }) else {
            throw CancellationError()
        }
        var changedEvidence = false
        guard let database else { throw CancellationError() }
        let time = try generatedAt.map { SQLiteValue.integer(try progressReportTimestamp($0)) } ?? .null
        try database.core.inTransaction {
            try database.core.requireStableCloudServer()
            let settings = try database.workspaceSettingsStore.loadCloudSettings()
            guard settings.linkedUserId == self.progressObservedScopeKey?.linkedUserId,
                  settings.cloudState == self.progressObservedScopeKey?.cloudState,
                  settings.installationId == self.cloudSettings?.installationId,
                  let userId = settings.linkedUserId,
                  try ProgressWorkspaceMembership.currentRevision(core: database.core, userId: userId) == membership.revision
            else { throw CancellationError() }
            if retired != membership.retired {
                try membership.replace(core: database.core, userId: userId, retired: retired)
            } else if let revision = membership.revision, generatedAt != nil {
                // Only a request begun after the membership change can bound its commit.
                changedEvidence = try database.core.execute(
                    sql: """
                    UPDATE study_progress_membership SET retirement_confirmed_by = ?
                    WHERE owner_id = ? AND revision = ? AND retirement_confirmed_by IS NULL
                    """, values: [time, .text(try ReviewModeScope.linkedOwnerId(userId: userId)), .text(revision)]
                ) > 0
            }
            for mark in marks where mark.cancellationSequenceId > 0 {
                let scope = try ReviewModeScope(workspaceId: mark.workspaceId, cloudSettings: settings)
                // Report generation precedes its database read. Only a cursor known before
                // the request proves those cancellations had committed by generation time.
                let known = min(mark.cancellationSequenceId, priorCoverage[mark.workspaceId, default: 0])
                let changes = try database.core.execute(
                    sql: """
                    INSERT INTO study_progress_observations(workspace_id, owner_id, cancellation_sequence, first_seen)
                    VALUES (:workspace, :owner, :current, NULL), (:workspace, :owner, :known, :time)
                    ON CONFLICT(owner_id, workspace_id, cancellation_sequence) DO UPDATE SET first_seen = excluded.first_seen
                    WHERE excluded.first_seen IS NOT NULL AND (first_seen IS NULL OR first_seen > excluded.first_seen)
                    """, values: scope.bindings + [.integer(mark.cancellationSequenceId), .integer(known), time]
                )
                if changes > 0 && known > 0 { changedEvidence = true }
            }
        }
        // Even a zero cursor confirms membership and supersedes older account requests.
        self.progressMembershipObservation += 1
        self.progressMembershipConfirmation = nil
        if retired != membership.retired {
            // Restart all consumers under the new scope, including requests already in flight.
            _ = try self.prepareProgressScope(now: Date())
            self.scheduleDeferredProgressRefresh()
            throw CancellationError()
        }
        guard coverage != self.progressCancellationCoverage else {
            // A read already in flight may have missed the observation, even with no cache yet.
            if changedEvidence {
                self.progressReviewedAtClientRevision += 1
                return
            }
            guard let sources = self.progressReviewedAtClientCache?.sources else { return }
            if !sources.undos.isEmpty || !sources.pendingReviewEvents.isEmpty,
               try database.undispatchedStudyOperations() != sources.undispatchedStudyOperations {
                self.progressReviewedAtClientRevision += 1
            }
            return
        }
        self.progressCancellationCoverage = coverage
        if self.progressReviewScheduleServerBaseCache?.serverBase.reviewHistoryWatermarks.cancellationCoverage != coverage {
            self.progressReviewScheduleServerBaseCache = nil
            self.progressReviewScheduleLocalRevision += 1
            if let key = self.progressObservedScopeKey {
                let schedule = reviewScheduleScopeKey(seriesScopeKey: key)
                self.progressReviewScheduleInvalidatedScopeKeys.insert(schedule)
                self.removePersistedReviewScheduleServerBase(scopeKey: schedule)
            }
        }
        if self.progressSummaryServerBaseCache?.serverBase.reviewHistoryWatermarks.cancellationCoverage != coverage {
            self.progressSummaryServerBaseCache = nil
        }
        if self.progressSeriesServerBaseCache?.serverBase.reviewHistoryWatermarks.cancellationCoverage != coverage {
            self.progressSeriesServerBaseCache = nil
        }
        self.resetStudyProjections()
    }

    func preloadObservedProgress() async throws {
        guard try await self.preloadProgressReviewedAtClientSourcesOffMain(now: Date()),
              self.isCurrentProgressPostSyncContext else { throw CancellationError() }
        if let key = self.progressObservedScopeKey,
           self.progressLeaderboardSnapshot == nil || self.progressLeaderboardPublishedClientRevision != self.progressReviewedAtClientRevision {
            self.publishProgressLeaderboardSnapshotIsolatingErrors(
                scopeKey: self.currentProgressLeaderboardScopeKey(seriesScopeKey: key), now: Date()
            )
        }
    }
}
