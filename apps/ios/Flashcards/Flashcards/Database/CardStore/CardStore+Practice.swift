import Foundation

struct PracticeCardKey: Sendable {
    let createdAt: String
    let cardId: String
}

extension CardStore {
    // Limit raw workspace keys before filtering so even a sparse selection has a bounded scan.
    func loadPracticeCardKeys(
        workspaceId: String,
        query: ReviewQueryDefinition,
        after: PracticeCardKey?,
        limit: Int
    ) throws -> [PracticeCardKey] {
        precondition(limit > 0)
        if case .catalogImport = query {
            let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: query)
            let cursor = after == nil ? "" : " AND (created_at, card_id) > (?, ?)"
            let values: [SQLiteValue] = after.map { [.text($0.createdAt), .text($0.cardId)] } ?? []
            return try self.core.query(
                sql: """
                SELECT created_at, card_id FROM cards INDEXED BY idx_cards_workspace_import_created
                WHERE workspace_id = ? AND \(cardStoreReviewableSQL)\(filter.clause)\(cursor)
                ORDER BY created_at, card_id LIMIT ?
                """,
                values: [.text(workspaceId)] + filter.values + values + [.integer(Int64(limit))]
            ) { statement in
                PracticeCardKey(
                    createdAt: DatabaseCore.columnText(statement: statement, index: 0),
                    cardId: DatabaseCore.columnText(statement: statement, index: 1)
                )
            }
        }
        var keys: [PracticeCardKey] = []
        if let after {
            keys = try self.loadPracticeTimestampKeys(
                workspaceId: workspaceId,
                range: ReviewQuerySQL(
                    clause: "created_at = ? AND card_id > ?",
                    values: [.text(after.createdAt), .text(after.cardId)]
                ),
                limit: limit
            )
        }

        // The index runs backwards for timestamps and forwards for IDs within each timestamp.
        var previous = after?.createdAt
        while keys.count < limit {
            try Task.checkCancellation()
            let cursor = previous == nil ? "" : " AND created_at > ?"
            let values: [SQLiteValue] = previous.map { [.text($0)] } ?? []
            let group = try self.loadPracticeTimestampKeys(
                workspaceId: workspaceId,
                range: ReviewQuerySQL(
                    clause: """
                    created_at = (
                        SELECT created_at FROM cards INDEXED BY idx_cards_workspace_created_at
                        WHERE workspace_id = ?\(cursor)
                        ORDER BY created_at ASC LIMIT 1
                    )
                    """,
                    values: [.text(workspaceId)] + values
                ),
                limit: limit - keys.count
            )
            guard let last = group.last else { break }
            keys += group
            previous = last.createdAt
        }
        return keys
    }

    private func loadPracticeTimestampKeys(
        workspaceId: String,
        range: ReviewQuerySQL,
        limit: Int
    ) throws -> [PracticeCardKey] {
        try self.core.query(
            sql: """
            SELECT created_at, card_id
            FROM cards INDEXED BY idx_cards_workspace_created_at
            WHERE workspace_id = ? AND \(range.clause)
            ORDER BY card_id ASC
            LIMIT ?
            """,
            values: [.text(workspaceId)] + range.values + [.integer(Int64(limit))]
        ) { statement in
            PracticeCardKey(
                createdAt: DatabaseCore.columnText(statement: statement, index: 0),
                cardId: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }
    }

    func loadPracticeCards(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        cardIds: [String]
    ) throws -> [String: Card] {
        guard cardIds.isEmpty == false else {
            return [:]
        }
        let scope = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        let placeholders = Array(repeating: "(?)", count: cardIds.count).joined(separator: ", ")
        // Keep the bounded ID list as the outer loop, even when the workspace is large.
        let cards = try self.core.query(
            sql: """
            WITH requested(id) AS (VALUES \(placeholders))
            SELECT \(cardStoreSelectColumnsSQL)
            FROM requested CROSS JOIN cards
            WHERE card_id = requested.id AND workspace_id = ?
                AND \(cardStoreReviewableSQL)\(scope.clause)
            """,
            values: cardIds.map(SQLiteValue.text) + [.text(workspaceId)] + scope.values
        ) { statement in
            try self.mapCard(statement: statement)
        }
        return Dictionary(uniqueKeysWithValues: cards.map { ($0.cardId, $0) })
    }
}
