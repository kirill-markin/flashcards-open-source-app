import Foundation
import SQLite3

let cardStoreSelectColumnsSQL: String = """
    card_id,
    workspace_id,
    front_text,
    back_text,
    card_type,
    metadata_json,
    tags_json,
    due_at,
    created_at,
    reps,
    lapses,
    fsrs_card_state,
    fsrs_step_index,
    fsrs_stability,
    fsrs_difficulty,
    fsrs_last_reviewed_at,
    fsrs_scheduled_days,
    client_updated_at,
    last_modified_by_replica_id,
    last_operation_id,
    updated_at,
    deleted_at,
    status
"""

let cardImportIdSQL = "json_extract(metadata_json, '$.source.importId')"
let cardStoreActiveReviewNewEligibilitySQL = "due_at IS NULL"
let cardStoreActiveReviewScheduledDueEligibilitySQL = """
due_at IS NOT NULL
AND due_at_millis IS NOT NULL
AND due_at_millis <= ?
"""
let cardStoreReviewableSQL = "deleted_at IS NULL AND status = 'active'"
let cardStoreActiveReviewDueEligibilitySQL = """
status = 'active' AND (\(cardStoreActiveReviewNewEligibilitySQL) OR (\(cardStoreActiveReviewScheduledDueEligibilitySQL)))
"""

let cardStoreActiveDueBucketOrderSQL: String = "due_at_millis ASC, created_at ASC, card_id ASC"

// A canonical hold can be newer than locally winning content. Check the
// operation too because a pending replacement can inherit the remote ID.
let reviewDeferralMatchesCardSQL = """
    d.workspace_id = cards.workspace_id AND d.card_id = cards.card_id
    AND d.fsrs_last_reviewed_at_millis IS cards.fsrs_last_reviewed_at_millis
    AND CASE
        WHEN d.maintenance_revision = COALESCE(json_extract(cards.metadata_json, '$.maintenanceRevision'), 0) THEN 1
        WHEN cards.last_modified_by_replica_id = ?
            AND d.maintenance_revision < json_extract(cards.metadata_json, '$.maintenanceRevision') THEN 0
        WHEN d.deferral_id IS NOT NULL AND d.last_modified_by_replica_id <> ?
            AND NOT EXISTS (
                SELECT 1 FROM outbox
                WHERE operation_id = d.last_operation_id AND workspace_id = d.workspace_id
                    AND entity_type = 'review_deferral' AND entity_id = d.card_id
            ) THEN 1
        WHEN d.maintenance_revision > COALESCE(json_extract(cards.metadata_json, '$.maintenanceRevision'), 0)
            THEN d.fsrs_last_reviewed_at_millis IS NULL AND d.last_modified_by_replica_id = ?
        ELSE cards.fsrs_last_reviewed_at_millis IS NOT NULL OR (
            cards.last_modified_by_replica_id = ?
            AND d.maintenance_revision + 1 = json_extract(cards.metadata_json, '$.maintenanceRevision')
        )
    END
    """

struct ReviewReadScope {
    let workspaceId: String
    let ownerId: String?
    let nowMillis: Int64
    private let deferrals: ReviewQuerySQL?

    var hasUnexpiredDeferrals: Bool { self.deferrals != nil }

    var recentCutoffMillis: Int64 {
        self.nowMillis - Int64(recentDuePriorityWindow * 1_000)
    }

    fileprivate init(core: DatabaseCore, workspaceId: String, now: Date) throws {
        self.workspaceId = workspaceId
        self.nowMillis = epochMillis(date: now)
        let settings = try WorkspaceSettingsStore(core: core).loadCloudSettings()
        // An email-only link during account recovery cannot identify a private owner.
        if (settings.cloudState == .linked || settings.cloudState == .guest) && settings.linkedUserId?.isEmpty != false {
            self.ownerId = nil
            self.deferrals = nil
            return
        }
        let scope = try ReviewModeScope(workspaceId: workspaceId, cloudSettings: settings)
        self.ownerId = scope.ownerId
        let active = ReviewQuerySQL(
            clause: """
            d.workspace_id = ? AND d.owner_id = ? AND d.deleted_at_millis IS NULL
                AND d.deferred_until_millis > ?
            """,
            values: scope.bindings + [.integer(self.nowMillis)]
        )
        let hasDeferrals = try core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1 FROM review_deferrals AS d INDEXED BY idx_review_deferrals_active_expiry
                WHERE \(active.clause)
            )
            """,
            values: active.values
        )
        guard hasDeferrals == 1 else {
            self.deferrals = nil
            return
        }
        self.deferrals = ReviewQuerySQL(
            clause: "\(active.clause) AND \(reviewDeferralMatchesCardSQL)",
            values: active.values + scope.deferralBasisBindings
        )
    }

    func excludingDeferredCards(from filter: ReviewQuerySQL) -> ReviewQuerySQL {
        guard let deferrals else { return filter }
        return ReviewQuerySQL(
            clause: """
            \(filter.clause) AND NOT EXISTS (
                SELECT 1 FROM review_deferrals AS d
                WHERE \(deferrals.clause)
            )
            """,
            values: filter.values + deferrals.values,
            queueIndexes: filter.queueIndexes
        )
    }

    // CROSS JOIN keeps the sparse expiry range on the outside of the card primary-key lookup.
    func deferredCards(matching filter: ReviewQuerySQL) -> ReviewQuerySQL? {
        guard let deferrals else { return nil }
        return ReviewQuerySQL(
            clause: """
            FROM review_deferrals AS d INDEXED BY idx_review_deferrals_active_expiry CROSS JOIN cards
            WHERE \(deferrals.clause)
                AND \(cardStoreReviewableSQL)\(filter.clause)
            """,
            values: deferrals.values + filter.values
        )
    }

    func upcomingDates(matching filter: ReviewQuerySQL, limit: Int) -> ReviewQuerySQL {
        var sql = """
        SELECT due_at_millis AS available_at
        FROM cards INDEXED BY \(filter.queueIndexes?.due ?? "idx_cards_workspace_due_millis_active")
        WHERE workspace_id = ? AND \(cardStoreReviewableSQL) AND due_at IS NOT NULL AND due_at_millis > ?\(filter.clause)
        """
        var values = [SQLiteValue.text(self.workspaceId), .integer(self.nowMillis)] + filter.values

        if let deferrals, let held = self.deferredCards(matching: filter) {
            // Merge two ordered index ranges. A hold ending before the ordinary
            // due time stays in the first range, so no card occurs in both.
            sql += """

                AND NOT EXISTS (
                    SELECT 1 FROM review_deferrals AS d
                    WHERE \(deferrals.clause)
                        AND d.deferred_until_millis > cards.due_at_millis
                )
            UNION ALL
            SELECT d.deferred_until_millis AS available_at
            \(held.clause)
                AND (cards.due_at IS NULL OR cards.due_at_millis < d.deferred_until_millis)
            """
            values += deferrals.values + held.values
        }
        return ReviewQuerySQL(
            clause: sql + "\nORDER BY available_at ASC LIMIT ?",
            values: values + [.integer(Int64(limit))]
        )
    }
}

private enum ActiveReviewQueueSQLBucket {
    case recentDue(cutoffMillis: Int64, nowMillis: Int64)
    case oldDue(cutoffMillis: Int64, nowMillis: Int64)
    case new
}

private func makeActiveReviewQueueBucketSQL(bucket: ActiveReviewQueueSQLBucket) -> ReviewQuerySQL {
    switch bucket {
    case .recentDue(let cutoffMillis, let nowMillis):
        return ReviewQuerySQL(
            clause: """
             AND due_at IS NOT NULL
             AND due_at_millis IS NOT NULL
             AND due_at_millis <= ?
             AND fsrs_last_reviewed_at_millis IS NOT NULL
             AND fsrs_last_reviewed_at_millis >= ?
             AND fsrs_last_reviewed_at_millis <= ?
            """,
            values: [
                .integer(nowMillis),
                .integer(cutoffMillis),
                .integer(nowMillis)
            ]
        )
    case .oldDue(let cutoffMillis, let nowMillis):
        return ReviewQuerySQL(
            clause: """
             AND due_at IS NOT NULL
             AND due_at_millis IS NOT NULL
             AND due_at_millis <= ?
             AND (
                fsrs_last_reviewed_at_millis IS NULL
                OR fsrs_last_reviewed_at_millis < ?
                OR fsrs_last_reviewed_at_millis > ?
             )
            """,
            values: [
                .integer(nowMillis),
                .integer(cutoffMillis),
                .integer(nowMillis)
            ]
        )
    case .new:
        return ReviewQuerySQL(
            clause: " AND \(cardStoreActiveReviewNewEligibilitySQL)",
            values: []
        )
    }
}

private func makeActiveReviewQueueBucketOrderSQL(bucket: ActiveReviewQueueSQLBucket) -> String {
    switch bucket {
    case .recentDue, .oldDue:
        return cardStoreActiveDueBucketOrderSQL
    case .new:
        return "created_at ASC, card_id ASC"
    }
}

private func makeActiveReviewQueueBucketTableSQL(bucket: ActiveReviewQueueSQLBucket, query: ReviewQuerySQL) -> String {
    if let indexes = query.queueIndexes {
        switch bucket {
        case .recentDue: return "cards INDEXED BY \(indexes.recentDue)"
        case .oldDue: return "cards INDEXED BY \(indexes.due)"
        case .new: return "cards INDEXED BY \(indexes.new)"
        }
    }
    switch bucket {
    case .recentDue:
        return "cards INDEXED BY idx_cards_workspace_fsrs_last_reviewed_millis_due_active"
    case .oldDue:
        return "cards INDEXED BY idx_cards_workspace_due_millis_active"
    case .new:
        return "cards INDEXED BY idx_cards_workspace_new_due_active"
    }
}

// SQLite compares UTF-8 bytes. Match Swift String equality for canonically equivalent spellings.
private func studyTagKey(_ tag: String) -> String {
    normalizeTagKey(tag: tag).precomposedStringWithCanonicalMapping
}

extension CardStore {
    // Undo carries only the selection. Normalize each candidate's indexed tags during background reads.
    private func registerStudyTagKey() throws {
        let result = sqlite3_create_function_v2(
            self.core.connection, "study_tag_key", 1, SQLITE_UTF8 | SQLITE_DETERMINISTIC, nil,
            { context, _, arguments in
                guard let text = sqlite3_value_text(arguments?[0]) else {
                    sqlite3_result_error(context, "Missing stored study tag", -1)
                    return
                }
                sqlite3_result_text(context, studyTagKey(String(cString: text)), -1, sqliteTransient)
            }, nil, nil, nil
        )
        guard result == SQLITE_OK else {
            throw LocalStoreError.database("Cannot register study_tag_key: \(String(cString: sqlite3_errmsg(self.core.connection)))")
        }
    }

    func withReviewRead<Result>(
        workspaceId: String,
        now: Date,
        _ read: (ReviewReadScope) throws -> Result
    ) throws -> Result {
        func load() throws -> Result {
            try read(ReviewReadScope(core: self.core, workspaceId: workspaceId, now: now))
        }

        // Watch, widget and library snapshots already own a read transaction.
        if sqlite3_get_autocommit(self.core.connection) == 0 {
            return try load()
        }
        return try self.core.inReadTransaction(load)
    }

    func makeReviewQuerySQL(reviewQueryDefinition: ReviewQueryDefinition) throws -> ReviewQuerySQL {
        switch reviewQueryDefinition {
        case .allCards:
            return ReviewQuerySQL(clause: "", values: [])
        case .catalogImport(let importId):
            return ReviewQuerySQL(
                clause: " AND \(cardImportIdSQL) = ?",
                values: [.text(importId.rawValue)],
                queueIndexes: (
                    recentDue: "idx_cards_workspace_import_recent_due",
                    due: "idx_cards_workspace_import_due",
                    new: "idx_cards_workspace_import_new"
                )
            )
        case .tag(let names), .studyTags(let names):
            let expression: String
            let values: [String]
            if case .studyTags = reviewQueryDefinition {
                try self.registerStudyTagKey()
                expression = "study_tag_key(card_tags.tag)"
                values = names.map(studyTagKey).filter { !$0.isEmpty }
            } else {
                expression = "card_tags.tag"
                values = names
            }
            if values.isEmpty {
                return ReviewQuerySQL(clause: " AND 0 = 1", values: [])
            }
            let tagPlaceholders = Array(repeating: "?", count: values.count).joined(separator: ", ")
            return ReviewQuerySQL(
                clause: """
                 AND EXISTS (
                    SELECT 1
                    FROM card_tags
                    WHERE card_tags.workspace_id = cards.workspace_id
                        AND card_tags.card_id = cards.card_id
                        AND \(expression) IN (\(tagPlaceholders))
                )
                """,
                values: values.map(SQLiteValue.text)
            )
        case .deck(let filterDefinition):
            var predicates: [String] = []
            var values: [SQLiteValue] = []

            if filterDefinition.tags.isEmpty == false {
                let tagPlaceholders = Array(
                    repeating: "?",
                    count: filterDefinition.tags.count
                ).joined(separator: ", ")
                predicates.append(
                    """
                    EXISTS (
                        SELECT 1
                        FROM card_tags
                        WHERE card_tags.workspace_id = cards.workspace_id
                            AND card_tags.card_id = cards.card_id
                            AND card_tags.tag IN (\(tagPlaceholders))
                    )
                    """
                )
                values.append(contentsOf: filterDefinition.tags.map { tag in
                    .text(tag)
                })
            }

            guard predicates.isEmpty == false else {
                return ReviewQuerySQL(clause: "", values: [])
            }

            return ReviewQuerySQL(
                clause: " AND " + predicates.joined(separator: " AND "),
                values: values
            )
        }
    }

    func makeCardsListQuerySQL(
        searchText: String,
        filter: CardFilter?,
        storedTagNames: [String]
    ) throws -> ReviewQuerySQL {
        var predicates: [String] = []
        var values: [SQLiteValue] = []
        let normalizedSearchText = searchText.trimmingCharacters(in: .whitespacesAndNewlines)

        if normalizedSearchText.isEmpty == false {
            predicates.append("(LOWER(front_text) LIKE ? OR LOWER(back_text) LIKE ?)")
            let pattern = "%\(normalizedSearchText.lowercased())%"
            values.append(.text(pattern))
            values.append(.text(pattern))
        }

        if let filter, filter.tags.isEmpty == false {
            let exactTagNames = resolveExactStoredTagNames(
                requestedTagNames: filter.tags,
                storedTagNames: storedTagNames
            )
            guard exactTagNames.isEmpty == false else {
                predicates.append("0 = 1")
                return ReviewQuerySQL(
                    clause: " AND " + predicates.joined(separator: " AND "),
                    values: values
                )
            }

            let tagPlaceholders = Array(repeating: "?", count: exactTagNames.count).joined(separator: ", ")
            predicates.append(
                """
                EXISTS (
                    SELECT 1
                    FROM card_tags
                    WHERE card_tags.workspace_id = cards.workspace_id
                        AND card_tags.card_id = cards.card_id
                        AND card_tags.tag IN (\(tagPlaceholders))
                )
                """
            )
            values.append(contentsOf: exactTagNames.map { tag in
                .text(tag)
            })
        }

        guard predicates.isEmpty == false else {
            return ReviewQuerySQL(clause: "", values: [])
        }

        return ReviewQuerySQL(
            clause: " AND " + predicates.joined(separator: " AND "),
            values: values
        )
    }

    func makeDeckStatsQuerySQL(filterDefinition: DeckFilterDefinition) throws -> ReviewQuerySQL {
        var predicates: [String] = []
        var values: [SQLiteValue] = []

        if filterDefinition.tags.isEmpty == false {
            let tagPlaceholders = Array(repeating: "?", count: filterDefinition.tags.count).joined(separator: ", ")
            predicates.append(
                """
                EXISTS (
                    SELECT 1
                    FROM card_tags
                    WHERE card_tags.workspace_id = cards.workspace_id
                        AND card_tags.card_id = cards.card_id
                        AND card_tags.tag IN (\(tagPlaceholders))
                )
                """
            )
            values.append(contentsOf: filterDefinition.tags.map { tag in
                .text(tag)
            })
        }

        guard predicates.isEmpty == false else {
            return ReviewQuerySQL(clause: "", values: [])
        }

        return ReviewQuerySQL(
            clause: " AND " + predicates.joined(separator: " AND "),
            values: values
        )
    }

    func loadReviewQueueRows(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int,
        excludedCardIds: Set<String>
    ) throws -> [Card] {
        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        return try self.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.loadReviewBuckets(
                scope: scope,
                querySQL: scope.excludingDeferredCards(from: filter),
                limit: limit,
                excludedCardIds: excludedCardIds
            )
        }
    }

    private func loadReviewBuckets(
        scope: ReviewReadScope,
        querySQL: ReviewQuerySQL,
        limit: Int,
        excludedCardIds: Set<String>
    ) throws -> [Card] {
        let excludedCardIdsClause: String
        let excludedCardValues: [SQLiteValue]
        if excludedCardIds.isEmpty {
            excludedCardIdsClause = ""
            excludedCardValues = []
        } else {
            let placeholders = Array(repeating: "?", count: excludedCardIds.count).joined(separator: ", ")
            excludedCardIdsClause = " AND card_id NOT IN (\(placeholders))"
            excludedCardValues = excludedCardIds.sorted().map(SQLiteValue.text)
        }

        let targetLimit = limit + 1
        let nowMillis = scope.nowMillis
        let cutoffMillis = scope.recentCutoffMillis
        var rows: [Card] = []

        for bucket in [
            ActiveReviewQueueSQLBucket.recentDue(
                cutoffMillis: cutoffMillis,
                nowMillis: nowMillis
            ),
            ActiveReviewQueueSQLBucket.oldDue(
                cutoffMillis: cutoffMillis,
                nowMillis: nowMillis
            ),
            ActiveReviewQueueSQLBucket.new
        ] {
            let remainingLimit = targetLimit - rows.count
            guard remainingLimit > 0 else {
                break
            }

            rows += try self.loadActiveReviewQueueBucketRows(
                workspaceId: scope.workspaceId,
                querySQL: querySQL,
                excludedCardIdsClause: excludedCardIdsClause,
                excludedCardValues: excludedCardValues,
                bucket: bucket,
                limit: remainingLimit
            )
        }

        return rows
    }

    private func loadActiveReviewQueueBucketRows(
        workspaceId: String,
        querySQL: ReviewQuerySQL,
        excludedCardIdsClause: String,
        excludedCardValues: [SQLiteValue],
        bucket: ActiveReviewQueueSQLBucket,
        limit: Int
    ) throws -> [Card] {
        let bucketSQL = makeActiveReviewQueueBucketSQL(bucket: bucket)
        return try self.loadActiveReviewQueueRowsMatchingBucketSQL(
            workspaceId: workspaceId,
            querySQL: querySQL,
            excludedCardIdsClause: excludedCardIdsClause,
            excludedCardValues: excludedCardValues,
            bucketSQL: bucketSQL,
            tableSQL: makeActiveReviewQueueBucketTableSQL(bucket: bucket, query: querySQL),
            orderSQL: makeActiveReviewQueueBucketOrderSQL(bucket: bucket),
            limit: limit
        )
    }

    private func loadActiveReviewQueueRowsMatchingBucketSQL(
        workspaceId: String,
        querySQL: ReviewQuerySQL,
        excludedCardIdsClause: String,
        excludedCardValues: [SQLiteValue],
        bucketSQL: ReviewQuerySQL,
        tableSQL: String,
        orderSQL: String,
        limit: Int
    ) throws -> [Card] {
        return try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM \(tableSQL)
            WHERE workspace_id = ?
                AND \(cardStoreReviewableSQL)\(bucketSQL.clause)\(querySQL.clause)\(excludedCardIdsClause)
            ORDER BY \(orderSQL)
            LIMIT ?
            """,
            values: [
                .text(workspaceId)
            ] + bucketSQL.values + querySQL.values + excludedCardValues + [
                .integer(Int64(limit))
            ]
        ) { statement in
            try self.mapCard(statement: statement)
        }
    }
}
