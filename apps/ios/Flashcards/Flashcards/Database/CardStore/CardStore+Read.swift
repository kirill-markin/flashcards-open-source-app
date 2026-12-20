import Foundation

extension CardStore {
    func loadCards(workspaceId: String) throws -> [Card] {
        let cards = try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL
            ORDER BY created_at DESC, card_id ASC
            """,
            values: [.text(workspaceId)]
        ) { statement in
            try self.mapCard(statement: statement)
        }

        var repairedCards: [Card] = []
        for card in cards {
            repairedCards.append(try self.validateOrResetLoadedCard(workspaceId: workspaceId, card: card))
        }

        return repairedCards
    }

    func loadActiveCardCount(workspaceId: String) throws -> Int {
        let counts = try self.core.query(
            sql: """
            SELECT COUNT(*)
            FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL
            """,
            values: [.text(workspaceId)]
        ) { statement in
            Int(DatabaseCore.columnInt64(statement: statement, index: 0))
        }

        return counts.first ?? 0
    }

    func loadReviewSchedule(
        workspaceIds: [String],
        timeZone: String,
        referenceLocalDate: String
    ) throws -> UserReviewSchedule {
        let workspacePredicate = try makeCardStoreWorkspacePredicate(workspaceIds: workspaceIds)
        let resolvedTimeZone = try progressTimeZone(identifier: timeZone)
        let boundaries = try makeReviewScheduleBucketBoundaries(
            referenceLocalDate: referenceLocalDate,
            timeZone: resolvedTimeZone
        )
        let invalidScheduledCardCount = try self.loadActiveReviewScheduleCardCount(
            workspacePredicate: workspacePredicate,
            bucketClause: "due_at IS NOT NULL AND due_at_millis IS NULL",
            bucketValues: []
        )
        guard invalidScheduledCardCount == 0 else {
            throw LocalStoreError.validation(
                """
                Review schedule cannot bucket \(invalidScheduledCardCount) active cards with due_at but no due_at_millis \
                for workspaces \(workspaceIds.sorted().joined(separator: ",")).
                """
            )
        }

        let bucketCountsByKey: [ReviewScheduleBucketKey: Int] = [
            .new: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NULL",
                bucketValues: []
            ),
            .today: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis IS NOT NULL AND due_at_millis < ?",
                bucketValues: [.integer(boundaries.startOfTomorrowMillis)]
            ),
            .days1To7: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis >= ? AND due_at_millis < ?",
                bucketValues: [
                    .integer(boundaries.startOfTomorrowMillis),
                    .integer(boundaries.startOfDay8Millis),
                ]
            ),
            .days8To30: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis >= ? AND due_at_millis < ?",
                bucketValues: [
                    .integer(boundaries.startOfDay8Millis),
                    .integer(boundaries.startOfDay31Millis),
                ]
            ),
            .days31To90: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis >= ? AND due_at_millis < ?",
                bucketValues: [
                    .integer(boundaries.startOfDay31Millis),
                    .integer(boundaries.startOfDay91Millis),
                ]
            ),
            .days91To360: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis >= ? AND due_at_millis < ?",
                bucketValues: [
                    .integer(boundaries.startOfDay91Millis),
                    .integer(boundaries.startOfDay361Millis),
                ]
            ),
            .years1To2: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis >= ? AND due_at_millis < ?",
                bucketValues: [
                    .integer(boundaries.startOfDay361Millis),
                    .integer(boundaries.startOfDay721Millis),
                ]
            ),
            .later: try self.loadActiveReviewScheduleCardCount(
                workspacePredicate: workspacePredicate,
                bucketClause: "due_at IS NOT NULL AND due_at_millis >= ?",
                bucketValues: [.integer(boundaries.startOfDay721Millis)]
            ),
        ]
        let buckets = ReviewScheduleBucketKey.stableOrder.map { bucketKey in
            ReviewScheduleBucket(
                key: bucketKey,
                count: bucketCountsByKey[bucketKey] ?? 0
            )
        }
        let totalCards = buckets.reduce(0) { partialResult, bucket in
            partialResult + bucket.count
        }
        let schedule = makeReviewSchedule(
            timeZone: timeZone,
            generatedAt: nil,
            reviewHistoryWatermarks: [],
            totalCards: totalCards,
            buckets: buckets
        )
        try validateReviewSchedule(
            schedule: schedule,
            scopeKey: ReviewScheduleScopeKey(
                cloudState: nil,
                linkedUserId: nil,
                workspaceMembershipKey: workspaceIds.sorted().joined(separator: ","),
                timeZone: timeZone,
                referenceLocalDate: referenceLocalDate
            )
        )
        return schedule
    }

    func loadCardsIncludingDeleted(workspaceId: String) throws -> [Card] {
        try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ?
            ORDER BY created_at DESC, card_id ASC
            """,
            values: [.text(workspaceId)]
        ) { statement in
            try self.mapCard(statement: statement)
        }
    }

    func loadCard(workspaceId: String, cardId: String) throws -> Card {
        let cards = try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND card_id = ? AND deleted_at IS NULL
            LIMIT 1
            """,
            values: [
                .text(workspaceId),
                .text(cardId)
            ]
        ) { statement in
            try self.mapCard(statement: statement)
        }

        guard let card = cards.first else {
            throw LocalStoreError.notFound("Card not found")
        }

        return try self.validateOrResetLoadedCard(workspaceId: workspaceId, card: card)
    }

    func loadCardIncludingDeleted(workspaceId: String, cardId: String) throws -> Card {
        let cards = try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND card_id = ?
            LIMIT 1
            """,
            values: [
                .text(workspaceId),
                .text(cardId)
            ]
        ) { statement in
            try self.mapCard(statement: statement)
        }

        guard let card = cards.first else {
            throw LocalStoreError.notFound("Card not found")
        }

        return card
    }

    func loadOptionalCardIncludingDeleted(workspaceId: String, cardId: String) throws -> Card? {
        let cards = try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND card_id = ?
            LIMIT 1
            """,
            values: [
                .text(workspaceId),
                .text(cardId)
            ]
        ) { statement in
            try self.mapCard(statement: statement)
        }

        return cards.first
    }

    func loadReviewEvents(workspaceId: String) throws -> [ReviewEvent] {
        try self.core.query(
            sql: """
            SELECT review_event_id, workspace_id, card_id, replica_id, client_event_id, rating, reviewed_at_client, reviewed_time_zone, reviewed_at_server
            FROM review_events
            WHERE workspace_id = ?
            ORDER BY reviewed_at_server DESC
            """,
            values: [.text(workspaceId)]
        ) { statement in
            let rawRating = Int(DatabaseCore.columnInt64(statement: statement, index: 5))
            guard let rating = ReviewRating(rawValue: rawRating) else {
                throw LocalStoreError.database("Stored review rating is invalid: \(rawRating)")
            }

            return ReviewEvent(
                reviewEventId: DatabaseCore.columnText(statement: statement, index: 0),
                workspaceId: DatabaseCore.columnText(statement: statement, index: 1),
                cardId: DatabaseCore.columnText(statement: statement, index: 2),
                replicaId: DatabaseCore.columnText(statement: statement, index: 3),
                clientEventId: DatabaseCore.columnText(statement: statement, index: 4),
                rating: rating,
                reviewedAtClient: DatabaseCore.columnText(statement: statement, index: 6),
                reviewedTimeZone: DatabaseCore.columnOptionalText(statement: statement, index: 7),
                reviewedAtServer: DatabaseCore.columnText(statement: statement, index: 8)
            )
        }
    }

    func hasAppWideReviewEvent(start: Date, end: Date) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1
                FROM personal_review_events
                WHERE reviewed_at_client >= ? AND reviewed_at_client < ?
            )
            """,
            values: [
                .text(formatIsoTimestamp(date: start)),
                .text(formatIsoTimestamp(date: end))
            ]
        ) == 1
    }

    func hasAppWideReviewEvent(before: Date) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1
                FROM personal_review_events
                WHERE reviewed_at_client < ?
            )
            """,
            values: [
                .text(formatIsoTimestamp(date: before))
            ]
        ) == 1
    }

    func loadAppWideReviewEventCount(start: Date, end: Date) throws -> Int {
        try self.core.scalarInt(
            sql: """
            SELECT COUNT(*)
            FROM personal_review_events
            WHERE reviewed_at_client >= ? AND reviewed_at_client < ?
            """,
            values: [
                .text(formatIsoTimestamp(date: start)),
                .text(formatIsoTimestamp(date: end))
            ]
        )
    }

    /// A review's day is the local date of its wall-clock time minus `dayStartHour` hours. SQLite
    /// shifts a timestamp only by a fixed offset, so the history is split wherever the zone's UTC
    /// offset changes and each part is dated with its own offset.
    func loadAppWideReviewDayCount(timeZone: TimeZone, dayStartHour: Int) throws -> Int {
        let bounds = try self.core.query(
            sql: "SELECT MIN(reviewed_at_client), MAX(reviewed_at_client) FROM personal_review_events",
            values: []
        ) { statement in
            (
                earliest: DatabaseCore.columnOptionalText(statement: statement, index: 0),
                latest: DatabaseCore.columnOptionalText(statement: statement, index: 1)
            )
        }
        guard let earliestValue = bounds.first?.earliest, let latestValue = bounds.first?.latest else {
            return 0
        }
        guard let earliestReviewedAt = parseIsoTimestamp(value: earliestValue),
              let latestReviewedAt = parseIsoTimestamp(value: latestValue) else {
            throw LocalStoreError.database(
                "Review event timestamps are not ISO-8601: earliest=\(earliestValue) latest=\(latestValue)"
            )
        }

        let historyEnd = latestReviewedAt.addingTimeInterval(1)
        var localDates: Set<String> = []
        var periodStart = earliestReviewedAt
        while periodStart < historyEnd {
            let nextTransition = timeZone.nextDaylightSavingTimeTransition(after: periodStart)
            let periodEnd = min(nextTransition ?? historyEnd, historyEnd)
            let periodLocalDates = try self.core.query(
                sql: """
                SELECT DISTINCT date(reviewed_at_client, ?, ?)
                FROM personal_review_events
                WHERE reviewed_at_client >= ? AND reviewed_at_client < ?
                """,
                values: [
                    .text("\(timeZone.secondsFromGMT(for: periodStart)) seconds"),
                    .text("-\(dayStartHour) hours"),
                    .text(formatIsoTimestamp(date: periodStart)),
                    .text(formatIsoTimestamp(date: periodEnd))
                ]
            ) { statement in
                DatabaseCore.columnText(statement: statement, index: 0)
            }
            localDates.formUnion(periodLocalDates)
            periodStart = periodEnd
        }

        return localDates.count
    }

    private func loadDeferredReviewCounts(
        scope: ReviewReadScope,
        filter: ReviewQuerySQL
    ) throws -> (due: Int, new: Int) {
        guard let held = scope.deferredCards(matching: filter) else { return (0, 0) }
        let rows = try self.core.query(
            sql: """
            SELECT COUNT(*), COUNT(*) FILTER (WHERE \(cardStoreActiveReviewNewEligibilitySQL))
            \(held.clause) AND \(cardStoreActiveReviewDueEligibilitySQL)
            """,
            values: held.values + [.integer(scope.nowMillis)]
        ) { statement in
            (
                due: Int(DatabaseCore.columnInt64(statement: statement, index: 0)),
                new: Int(DatabaseCore.columnInt64(statement: statement, index: 1))
            )
        }
        guard let counts = rows.first else {
            throw LocalStoreError.database("Expected deferred review counts query to return one row")
        }
        return counts
    }

    func loadReviewCounts(
        scope: ReviewReadScope,
        reviewQueryDefinition: ReviewQueryDefinition
    ) throws -> ReviewCounts {
        let querySQL = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        let deferred = try self.loadDeferredReviewCounts(scope: scope, filter: querySQL)

        let counts = try self.core.query(
            sql: """
            SELECT
                COUNT(*) AS total_count,
                COALESCE(
                    SUM(
                        CASE
                            WHEN \(cardStoreActiveReviewDueEligibilitySQL) THEN 1
                            ELSE 0
                        END
                    ),
                    0
                ) AS due_count
            FROM cards
            WHERE workspace_id = ? AND \(cardStoreReviewableSQL)\(querySQL.clause)
            """,
            values: [.integer(scope.nowMillis), .text(scope.workspaceId)] + querySQL.values
        ) { statement in
            ReviewCounts(
                dueCount: Int(DatabaseCore.columnInt64(statement: statement, index: 1)) - deferred.due,
                totalCount: Int(DatabaseCore.columnInt64(statement: statement, index: 0))
            )
        }

        guard let reviewCounts = counts.first else {
            throw LocalStoreError.database("Expected review counts query to return one row")
        }

        return reviewCounts
    }

    func loadWorkspaceReviewDueBadgeSnapshot(scope: ReviewReadScope) throws -> ReviewDueBadgeSnapshot {
        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: .allCards)
        let deferred = try self.loadDeferredReviewCounts(scope: scope, filter: filter)
        let next = scope.upcomingDates(matching: filter, limit: 1)
        let snapshots = try self.core.query(
            sql: """
            SELECT
                (SELECT COUNT(*) FROM cards INDEXED BY idx_cards_workspace_new_due_active
                 WHERE workspace_id = ? AND \(cardStoreReviewableSQL) AND \(cardStoreActiveReviewNewEligibilitySQL))
                +
                (SELECT COUNT(*) FROM cards INDEXED BY idx_cards_workspace_due_millis_active
                 WHERE workspace_id = ? AND \(cardStoreReviewableSQL) AND \(cardStoreActiveReviewScheduledDueEligibilitySQL)),
                (\(next.clause))
            """,
            values: [.text(scope.workspaceId), .text(scope.workspaceId), .integer(scope.nowMillis)] + next.values
        ) { statement in
            ReviewDueBadgeSnapshot(
                dueCount: Int(DatabaseCore.columnInt64(statement: statement, index: 0)) - deferred.due,
                nextDueAt: DatabaseCore.columnOptionalInt(statement: statement, index: 1).map { nextDueAtMillis in
                    Date(timeIntervalSince1970: TimeInterval(nextDueAtMillis) / 1_000)
                }
            )
        }

        guard let snapshot = snapshots.first else {
            throw LocalStoreError.database("Expected review due badge query to return one row")
        }

        return snapshot
    }

    func loadWorkspaceReviewNewCount(scope: ReviewReadScope) throws -> Int {
        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: .allCards)
        let deferred = try self.loadDeferredReviewCounts(scope: scope, filter: filter)
        return try self.core.scalarInt(
            sql: """
            SELECT COUNT(*) FROM cards INDEXED BY idx_cards_workspace_new_due_active
            WHERE workspace_id = ? AND \(cardStoreReviewableSQL) AND \(cardStoreActiveReviewNewEligibilitySQL)
            """,
            values: [.text(scope.workspaceId)]
        ) - deferred.new
    }

    func loadWorkspaceReviewDueAdvance(
        previous: ReviewReadScope,
        now: Date
    ) throws -> Int {
        let nowMillis = epochMillis(date: now)
        let scheduled = try self.core.scalarInt(
            sql: """
            SELECT COUNT(*) FROM cards INDEXED BY idx_cards_workspace_due_millis_active
            WHERE workspace_id = ? AND \(cardStoreReviewableSQL) AND due_at IS NOT NULL
                AND due_at_millis > ? AND due_at_millis <= ?
            """,
            values: [.text(previous.workspaceId), .integer(previous.nowMillis), .integer(nowMillis)]
        )
        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: .allCards)
        guard let held = previous.deferredCards(matching: filter) else { return scheduled }
        // The badge already subtracted holds at the previous cutoff. Add that
        // adjustment back and subtract the still-held subset at this cutoff.
        let adjustment = try self.core.scalarInt(
            sql: """
            SELECT COUNT(*) FILTER (WHERE due_at IS NULL OR due_at_millis <= ?)
                - COUNT(*) FILTER (WHERE d.deferred_until_millis > ?)
            \(held.clause) AND \(cardStoreActiveReviewDueEligibilitySQL)
            """,
            values: [.integer(previous.nowMillis), .integer(nowMillis)] + held.values + [.integer(nowMillis)]
        )
        return scheduled + adjustment
    }

    /// Due times strictly after `now`, ascending, with one entry per card so equal times keep their count.
    func loadReviewUpcomingDueDates(
        scope: ReviewReadScope,
        reviewQueryDefinition: ReviewQueryDefinition,
        limit: Int
    ) throws -> [Date] {
        precondition(limit > 0, "Upcoming due dates limit must be greater than zero")

        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        let query = scope.upcomingDates(matching: filter, limit: limit)
        return try self.core.query(sql: query.clause, values: query.values) { statement in
            Date(timeIntervalSince1970: TimeInterval(DatabaseCore.columnInt64(statement: statement, index: 0)) / 1_000)
        }
    }

    /// Counts cards due in each interval `[intervalBoundaries[i], intervalBoundaries[i + 1])`; new cards have no due
    /// time and are never counted.
    func loadReviewDueCounts(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        intervalBoundaries: [Date]
    ) throws -> [Int] {
        precondition(intervalBoundaries.count >= 2, "Review due count intervals need at least two boundaries")

        let querySQL = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        let boundaryMillis = intervalBoundaries.map { boundary in epochMillis(date: boundary) }
        let intervalCount = boundaryMillis.count - 1
        let countColumnsSQL = Array(
            repeating: "COALESCE(SUM(CASE WHEN due_at_millis >= ? AND due_at_millis < ? THEN 1 ELSE 0 END), 0)",
            count: intervalCount
        ).joined(separator: ",\n    ")
        let countColumnValues: [SQLiteValue] = (0 ..< intervalCount).flatMap { index in
            [SQLiteValue.integer(boundaryMillis[index]), SQLiteValue.integer(boundaryMillis[index + 1])]
        }

        let rows = try self.core.query(
            sql: """
            SELECT
                \(countColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND \(cardStoreReviewableSQL) AND due_at IS NOT NULL
                AND due_at_millis >= ? AND due_at_millis < ?\(querySQL.clause)
            """,
            values: countColumnValues
                + [
                    .text(workspaceId),
                    .integer(boundaryMillis[0]),
                    .integer(boundaryMillis[intervalCount]),
                ]
                + querySQL.values
        ) { statement in
            (0 ..< intervalCount).map { index in
                Int(DatabaseCore.columnInt64(statement: statement, index: Int32(index)))
            }
        }

        guard let counts = rows.first else {
            throw LocalStoreError.database("Expected review due counts query to return one row")
        }

        return counts
    }

    func loadEligibleReviewCard(
        workspaceId: String,
        cardId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date
    ) throws -> Card? {
        try self.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.loadEligibleReviewCards(scope: scope, cardIds: [cardId], reviewQueryDefinition: reviewQueryDefinition)[cardId]
        }
    }

    func loadEligibleReviewCards(
        scope: ReviewReadScope,
        cardIds: Set<String>,
        reviewQueryDefinition: ReviewQueryDefinition
    ) throws -> [String: Card] {
        guard !cardIds.isEmpty else { return [:] }
        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        let querySQL = scope.excludingDeferredCards(from: filter)
        let placeholders = Array(repeating: "(?)", count: cardIds.count).joined(separator: ", ")
        let cards = try self.core.query(
            sql: """
            WITH requested(id) AS (VALUES \(placeholders))
            SELECT \(cardStoreSelectColumnsSQL)
            FROM requested CROSS JOIN cards
            WHERE card_id = requested.id AND workspace_id = ? AND deleted_at IS NULL
                AND \(cardStoreActiveReviewDueEligibilitySQL)\(querySQL.clause)
            """,
            values: cardIds.map(SQLiteValue.text) + [.text(scope.workspaceId), .integer(scope.nowMillis)] + querySQL.values
        ) { statement in
            try self.mapCard(statement: statement)
        }
        return Dictionary(uniqueKeysWithValues: cards.map { ($0.cardId, $0) })
    }

    func loadReviewHead(
        workspaceId: String,
        resolvedReviewFilter: ReviewFilter,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int
    ) throws -> ReviewHeadLoadState {
        precondition(limit > 0, "Review head limit must be greater than zero")

        let pageRows = try self.loadReviewQueueRows(
            workspaceId: workspaceId,
            reviewQueryDefinition: reviewQueryDefinition,
            now: now,
            limit: limit,
            excludedCardIds: []
        )

        return ReviewHeadLoadState(
            resolvedReviewFilter: resolvedReviewFilter,
            seedReviewQueue: Array(pageRows.prefix(limit)),
            hasMoreCards: pageRows.count > limit
        )
    }

    func loadReviewQueueChunk(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int,
        excludedCardIds: Set<String>
    ) throws -> ReviewQueueChunkLoadState {
        precondition(limit > 0, "Review queue chunk limit must be greater than zero")

        let pageRows = try self.loadReviewQueueRows(
            workspaceId: workspaceId,
            reviewQueryDefinition: reviewQueryDefinition,
            now: now,
            limit: limit,
            excludedCardIds: excludedCardIds
        )

        return ReviewQueueChunkLoadState(
            reviewQueueChunk: Array(pageRows.prefix(limit)),
            hasMoreCards: pageRows.count > limit
        )
    }

    func loadReviewQueueWindow(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int
    ) throws -> ReviewQueueWindowLoadState {
        precondition(limit > 0, "Review queue window limit must be greater than zero")

        let pageRows = try self.loadReviewQueueRows(
            workspaceId: workspaceId,
            reviewQueryDefinition: reviewQueryDefinition,
            now: now,
            limit: limit,
            excludedCardIds: []
        )

        return ReviewQueueWindowLoadState(
            reviewQueue: Array(pageRows.prefix(limit)),
            hasMoreCards: pageRows.count > limit
        )
    }

    func loadReviewTimelineExpiry(
        scope: ReviewReadScope,
        reviewQueryDefinition: ReviewQueryDefinition
    ) throws -> Date? {
        let nextDueAt = try self.loadReviewUpcomingDueDates(
            scope: scope,
            reviewQueryDefinition: reviewQueryDefinition,
            limit: 1
        ).first
        // A held future card can rejoin the preview before it becomes due.
        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        guard let held = scope.deferredCards(matching: filter) else { return nextDueAt }
        let firstExpiry = try self.core.query(
            sql: """
            SELECT d.deferred_until_millis \(held.clause)
            ORDER BY d.deferred_until_millis LIMIT 1
            """,
            values: held.values
        ) { statement in
            Date(timeIntervalSince1970: TimeInterval(DatabaseCore.columnInt64(statement: statement, index: 0)) / 1_000)
        }.first
        return [firstExpiry, nextDueAt].compactMap { $0 }.min()
    }

    func loadReviewTimelinePage(
        scope: ReviewReadScope,
        reviewQueryDefinition: ReviewQueryDefinition,
        limit: Int,
        offset: Int
    ) throws -> ReviewTimelinePage {
        precondition(limit > 0, "Review timeline page limit must be greater than zero")
        precondition(offset >= 0, "Review timeline page offset must not be negative")

        let filter = try self.makeReviewQuerySQL(reviewQueryDefinition: reviewQueryDefinition)
        let querySQL = scope.excludingDeferredCards(from: filter)
        let nowMillis = scope.nowMillis
        let cutoffMillis = scope.recentCutoffMillis
        let pageRows = try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND \(cardStoreReviewableSQL)\(querySQL.clause)
            ORDER BY
                CASE
                    WHEN due_at IS NULL THEN 2
                    WHEN due_at_millis IS NULL THEN 4
                    WHEN due_at_millis <= ?
                        AND fsrs_last_reviewed_at_millis IS NOT NULL
                        AND fsrs_last_reviewed_at_millis >= ?
                        AND fsrs_last_reviewed_at_millis <= ? THEN 0
                    WHEN due_at_millis <= ? THEN 1
                    ELSE 3
                END ASC,
                due_at_millis ASC,
                created_at ASC,
                card_id ASC
            LIMIT ? OFFSET ?
            """,
            values: [.text(scope.workspaceId)] + querySQL.values + [
                .integer(nowMillis),
                .integer(cutoffMillis),
                .integer(nowMillis),
                .integer(nowMillis),
                .integer(Int64(limit + 1)),
                .integer(Int64(offset))
            ]
        ) { statement in
            try self.mapCard(statement: statement)
        }

        return ReviewTimelinePage(
            cards: Array(pageRows.prefix(limit)),
            hasMoreCards: pageRows.count > limit
        )
    }

    /**
     Loads the current cards screen snapshot directly from SQLite so the UI can
     search and filter without hydrating the full workspace into memory first.
     */
    func loadCardsListSnapshot(
        workspaceId: String,
        searchText: String,
        filter: CardFilter?
    ) throws -> CardsListSnapshot {
        let storedTagNames: [String]
        if let filter, filter.tags.isEmpty == false {
            storedTagNames = try self.loadStoredTagNames(workspaceId: workspaceId)
        } else {
            storedTagNames = []
        }
        let querySQL = try self.makeCardsListQuerySQL(
            searchText: searchText,
            filter: filter,
            storedTagNames: storedTagNames
        )
        let cards = try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL\(querySQL.clause)
            ORDER BY updated_at DESC, card_id ASC
            """,
            values: [.text(workspaceId)] + querySQL.values
        ) { statement in
            try self.mapCard(statement: statement)
        }

        return CardsListSnapshot(
            cards: cards,
            totalCount: cards.count
        )
    }

    /**
     Returns the normalized tag counters used by settings and tag browsing
     screens without scanning all card rows in SwiftUI.
     */
    func loadWorkspaceTagsSummary(workspaceId: String) throws -> WorkspaceTagsSummary {
        let storedCardTags = try self.core.query(
            sql: """
            SELECT card_id, tag
            FROM card_tags
            WHERE workspace_id = ?
            ORDER BY tag COLLATE NOCASE ASC, tag ASC
            """,
            values: [.text(workspaceId)]
        ) { statement in
            StoredCardTag(
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                tag: DatabaseCore.columnText(statement: statement, index: 1)
            )
        }
        let tags = makeWorkspaceTagSummaries(storedCardTags: storedCardTags).sorted { leftTag, rightTag in
            let comparison = leftTag.tag.localizedCaseInsensitiveCompare(rightTag.tag)
            if comparison != .orderedSame {
                return comparison == .orderedAscending
            }

            return leftTag.tag < rightTag.tag
        }
        let totalCards = try self.core.scalarInt(
            sql: """
            SELECT COUNT(*)
            FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL
            """,
            values: [.text(workspaceId)]
        )

        return WorkspaceTagsSummary(tags: tags, totalCards: totalCards)
    }

    #if !os(watchOS)
    func loadFirstUseTagConfirmations(
        workspaceId: String,
        candidates: [String: ConfirmedRecentTagBadgeCandidate]
    ) throws -> [String: Date] {
        let cardPlaceholders = candidates.keys.map { _ in "?" }.joined(separator: ", ")
        let attributedTags = try self.core.query(
            sql: """
            SELECT card_tags.card_id, card_tags.tag,
                CASE WHEN cards.created_at = cards.client_updated_at THEN cards.created_at END
            FROM card_tags JOIN cards
                ON cards.workspace_id = card_tags.workspace_id AND cards.card_id = card_tags.card_id
            WHERE card_tags.workspace_id = ? AND card_tags.card_id IN (\(cardPlaceholders))
                AND cards.deleted_at IS NULL
            """,
            values: [.text(workspaceId)] + candidates.keys.map(SQLiteValue.text)
        ) { statement in
            (
                cardId: DatabaseCore.columnText(statement: statement, index: 0),
                tag: DatabaseCore.columnText(statement: statement, index: 1),
                creationSnapshotTimestamp: DatabaseCore.columnOptionalText(statement: statement, index: 2)
            )
        }
        var attributedCardIdsByTagKey: [String: Set<String>] = [:]
        var firstUseConfirmations: [String: Date] = [:]
        for tag in attributedTags {
            let key = normalizeTagKey(tag: tag.tag)
            guard key.isEmpty == false, let candidate = candidates[tag.cardId] else {
                continue
            }
            let confirmedAt: Date
            switch candidate.candidate {
            case .createdCard:
                // After a newer snapshot, the insert receipt can no longer identify these tags.
                guard let timestamp = tag.creationSnapshotTimestamp else { continue }
                guard let createdAt = parseIsoTimestamp(value: timestamp) else {
                    throw LocalStoreError.database(
                        "Invalid creation timestamp for chat-inserted card \(tag.cardId): \(timestamp)"
                    )
                }
                confirmedAt = min(candidate.confirmedAt, createdAt)
            case .addedTagKeys(let keys):
                guard keys.contains(key) else {
                    continue
                }
                confirmedAt = candidate.confirmedAt
            }
            attributedCardIdsByTagKey[key, default: []].insert(tag.cardId)
            firstUseConfirmations[key] = min(firstUseConfirmations[key] ?? confirmedAt, confirmedAt)
        }

        // SQLite's NOCASE misses spellings that the app's Unicode normalization treats as equal.
        guard !firstUseConfirmations.isEmpty else { return [:] }
        for storedTag in try self.loadStoredTagNames(workspaceId: workspaceId) {
            let key = normalizeTagKey(tag: storedTag)
            guard firstUseConfirmations[key] != nil, let attributedCardIds = attributedCardIdsByTagKey[key] else {
                continue
            }
            let attributedPlaceholders = attributedCardIds.map { _ in "?" }.joined(separator: ", ")
            let otherCard = try self.core.query(
                sql: """
                SELECT 1
                FROM card_tags
                WHERE workspace_id = ? AND tag = ? AND card_id NOT IN (\(attributedPlaceholders))
                LIMIT 1
                """,
                values: [.text(workspaceId), .text(storedTag)] + attributedCardIds.map(SQLiteValue.text)
            ) { _ in true }
            if otherCard.isEmpty == false {
                firstUseConfirmations[key] = nil
            }
        }
        return firstUseConfirmations
    }
    #endif

    func loadWorkspaceTagCount(workspaceId: String) throws -> Int {
        let storedTagNames = try self.loadStoredTagNames(workspaceId: workspaceId)
        let tagKeys = storedTagNames.lazy.map(normalizeTagKey).filter { $0.isEmpty == false }
        return Set(tagKeys).count
    }

    func loadStoredTagNames(workspaceId: String) throws -> [String] {
        try self.core.query(
            sql: """
            SELECT DISTINCT tag
            FROM card_tags
            WHERE workspace_id = ?
            ORDER BY tag COLLATE NOCASE ASC, tag ASC
            """,
            values: [.text(workspaceId)]
        ) { statement in
            DatabaseCore.columnText(statement: statement, index: 0)
        }
    }

    func loadDeckCardStats(
        scope: ReviewReadScope,
        filterDefinition: DeckFilterDefinition
    ) throws -> DeckCardStats {
        let querySQL = try self.makeDeckStatsQuerySQL(filterDefinition: filterDefinition)
        let deferred = try self.loadDeferredReviewCounts(scope: scope, filter: querySQL)
        let rows = try self.core.query(
            sql: """
            SELECT
                COUNT(*) AS total_count,
                COALESCE(
                    SUM(
                        CASE
                            WHEN \(cardStoreActiveReviewDueEligibilitySQL) THEN 1
                            ELSE 0
                        END
                    ),
                    0
                ) AS due_count,
                COALESCE(
                    SUM(
                        CASE
                            WHEN reps = 0 AND lapses = 0 THEN 1
                            ELSE 0
                        END
                    ),
                    0
                ) AS new_count,
                COALESCE(
                    SUM(
                        CASE
                            WHEN reps > 0 OR lapses > 0 THEN 1
                            ELSE 0
                        END
                    ),
                    0
                ) AS reviewed_count
            FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL\(querySQL.clause)
            """,
            values: [.integer(scope.nowMillis), .text(scope.workspaceId)] + querySQL.values
        ) { statement in
            DeckCardStats(
                totalCards: Int(DatabaseCore.columnInt64(statement: statement, index: 0)),
                dueCards: Int(DatabaseCore.columnInt64(statement: statement, index: 1)) - deferred.due,
                newCards: Int(DatabaseCore.columnInt64(statement: statement, index: 2)),
                reviewedCards: Int(DatabaseCore.columnInt64(statement: statement, index: 3))
            )
        }

        guard let deckCardStats = rows.first else {
            throw LocalStoreError.database("Expected deck stats query to return one row")
        }

        return deckCardStats
    }

    func loadCardsMatchingDeck(
        workspaceId: String,
        filterDefinition: DeckFilterDefinition
    ) throws -> [Card] {
        let querySQL = try self.makeDeckStatsQuerySQL(filterDefinition: filterDefinition)
        return try self.core.query(
            sql: """
            SELECT
            \(cardStoreSelectColumnsSQL)
            FROM cards
            WHERE workspace_id = ? AND deleted_at IS NULL\(querySQL.clause)
            ORDER BY created_at DESC, card_id ASC
            """,
            values: [.text(workspaceId)] + querySQL.values
        ) { statement in
            try self.mapCard(statement: statement)
        }
    }

    private func loadActiveReviewScheduleCardCount(
        workspacePredicate: CardStoreWorkspacePredicate,
        bucketClause: String,
        bucketValues: [SQLiteValue]
    ) throws -> Int {
        try self.core.scalarInt(
            sql: """
            SELECT COUNT(*)
            FROM cards
            WHERE \(workspacePredicate.clause)
                AND \(cardStoreReviewableSQL)
                AND \(bucketClause)
            """,
            values: workspacePredicate.values + bucketValues
        )
    }
}

private struct CardStoreWorkspacePredicate {
    let clause: String
    let values: [SQLiteValue]
}

private func makeCardStoreWorkspacePredicate(workspaceIds: [String]) throws -> CardStoreWorkspacePredicate {
    let sortedWorkspaceIds = workspaceIds.sorted()
    guard sortedWorkspaceIds.isEmpty == false else {
        throw LocalStoreError.validation("Review schedule requires at least one workspace")
    }

    return CardStoreWorkspacePredicate(
        clause: "workspace_id IN (\(Array(repeating: "?", count: sortedWorkspaceIds.count).joined(separator: ", ")))",
        values: sortedWorkspaceIds.map(SQLiteValue.text)
    )
}
