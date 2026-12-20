import Foundation

private func loadStoredTagNames(database: LocalDatabase, workspaceId: String) throws -> [String] {
    try database.cardStore.loadStoredTagNames(workspaceId: workspaceId)
}

extension LocalDatabase {
    func loadBootstrapSnapshot() throws -> AppBootstrapSnapshot {
        let workspace = try self.workspaceSettingsStore.loadWorkspace()
        return AppBootstrapSnapshot(
            workspace: workspace,
            userSettings: try self.workspaceSettingsStore.loadUserSettings(),
            schedulerSettings: try self.workspaceSettingsStore.loadWorkspaceSchedulerSettings(workspaceId: workspace.workspaceId),
            cloudSettings: try self.workspaceSettingsStore.loadCloudSettings()
        )
    }

    func loadCachedWorkspaces() throws -> [Workspace] {
        try self.workspaceSettingsStore.loadCachedWorkspaces()
    }

    func loadActiveCards(workspaceId: String) throws -> [Card] {
        try self.cardStore.loadCards(workspaceId: workspaceId)
    }

    func loadActiveCard(workspaceId: String, cardId: String) throws -> Card {
        try self.cardStore.loadCard(workspaceId: workspaceId, cardId: cardId)
    }

    func loadActiveCardCount(workspaceId: String) throws -> Int {
        try self.cardStore.loadActiveCardCount(workspaceId: workspaceId)
    }

    func loadReviewEventCount() throws -> Int {
        try self.core.scalarInt(sql: "SELECT COUNT(*) FROM personal_review_events", values: [])
    }

    func hasReviewEvent(workspaceId: String, start: Date, end: Date) throws -> Bool {
        try self.core.scalarInt(
            sql: """
            SELECT EXISTS(
                SELECT 1
                FROM effective_review_events
                WHERE workspace_id = ? AND reviewed_at_client >= ? AND reviewed_at_client < ?
            )
            """,
            values: [
                .text(workspaceId),
                .text(formatIsoTimestamp(date: start)),
                .text(formatIsoTimestamp(date: end))
            ]
        ) == 1
    }

    func loadActiveDecks(workspaceId: String) throws -> [Deck] {
        try self.deckStore.loadDecks(workspaceId: workspaceId)
    }

    func loadResolvedReviewQuery(
        workspaceId: String,
        reviewFilter: ReviewFilter
    ) throws -> ResolvedReviewQuery {
        switch reviewFilter {
        case .catalogImport(let importId, _):
            return ResolvedReviewQuery(reviewFilter: reviewFilter, queryDefinition: .catalogImport(importId: importId))
        case .allCards:
            return ResolvedReviewQuery(
                reviewFilter: .allCards,
                queryDefinition: .allCards
            )
        case .deck(let deckId):
            guard let deck = try self.loadOptionalDeck(workspaceId: workspaceId, deckId: deckId) else {
                return ResolvedReviewQuery(
                    reviewFilter: .allCards,
                    queryDefinition: .allCards
                )
            }
            let storedTagNames: [String]
            if deck.filterDefinition.tags.isEmpty {
                storedTagNames = []
            } else {
                storedTagNames = try loadStoredTagNames(database: self, workspaceId: workspaceId)
            }

            return ResolvedReviewQuery(
                reviewFilter: .deck(deckId: deckId),
                queryDefinition: .deck(
                    filterDefinition: resolveDeckFilterDefinitionTagNames(
                        filterDefinition: deck.filterDefinition,
                        storedTagNames: storedTagNames
                    )
                )
            )
        case .tags(let tags):
            let storedTagNames = try loadStoredTagNames(database: self, workspaceId: workspaceId)
            return resolveTagsReviewQuery(
                requestedTags: tags,
                storedTagNames: storedTagNames
            )
        }
    }

    func loadReviewCounts(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date
    ) throws -> ReviewCounts {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.cardStore.loadReviewCounts(scope: scope, reviewQueryDefinition: reviewQueryDefinition)
        }
    }

    func loadWorkspaceReviewDueBadgeSnapshot(workspaceId: String, now: Date) throws -> ReviewDueBadgeSnapshot {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.cardStore.loadWorkspaceReviewDueBadgeSnapshot(scope: scope)
        }
    }

    func loadWorkspaceReviewNewCount(workspaceId: String) throws -> Int {
        try self.loadWorkspaceReviewNewCount(workspaceId: workspaceId, now: Date())
    }

    func loadWorkspaceReviewNewCount(workspaceId: String, now: Date) throws -> Int {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.cardStore.loadWorkspaceReviewNewCount(scope: scope)
        }
    }

    func loadWorkspaceReviewDueAdvance(workspaceId: String, countedThrough: Date, now: Date) throws -> Int {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: countedThrough) { previous in
            try self.cardStore.loadWorkspaceReviewDueAdvance(previous: previous, now: now)
        }
    }

    func loadReviewUpcomingDueDates(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int
    ) throws -> [Date] {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.cardStore.loadReviewUpcomingDueDates(scope: scope, reviewQueryDefinition: reviewQueryDefinition, limit: limit)
        }
    }

    func loadReviewDueCounts(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        intervalBoundaries: [Date]
    ) throws -> [Int] {
        try self.cardStore.loadReviewDueCounts(
            workspaceId: workspaceId,
            reviewQueryDefinition: reviewQueryDefinition,
            intervalBoundaries: intervalBoundaries
        )
    }

    func loadReviewTimelinePage(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int,
        offset: Int
    ) throws -> ReviewTimelinePage {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.cardStore.loadReviewTimelinePage(
                scope: scope,
                reviewQueryDefinition: reviewQueryDefinition,
                limit: limit,
                offset: offset
            )
        }
    }

    func loadReviewTimelinePage(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int,
        sourceVersion: Int,
        after cursor: ReviewTimelineCursor?
    ) throws -> (page: ReviewTimelinePage, next: ReviewTimelineCursor?) {
        let evaluatedAt = cursor?.evaluatedAt ?? now
        if let cursor {
            guard cursor.workspaceId == workspaceId, cursor.queryDefinition == reviewQueryDefinition,
                  cursor.sourceVersion == sourceVersion, now >= evaluatedAt else {
                throw CancellationError()
            }
            if let expiry = cursor.expiresAt, epochMillis(date: now) >= epochMillis(date: expiry) {
                throw CancellationError()
            }
        }
        return try self.cardStore.withReviewRead(workspaceId: workspaceId, now: evaluatedAt) { scope in
            if let cursor, cursor.ownerId != scope.ownerId {
                throw CancellationError()
            }
            let offset = cursor?.offset ?? 0
            let page = try self.cardStore.loadReviewTimelinePage(
                scope: scope,
                reviewQueryDefinition: reviewQueryDefinition,
                limit: limit,
                offset: offset
            )
            guard page.hasMoreCards else { return (page, nil) }
            let expiresAt: Date?
            if let cursor {
                expiresAt = cursor.expiresAt
            } else {
                expiresAt = try self.cardStore.loadReviewTimelineExpiry(scope: scope, reviewQueryDefinition: reviewQueryDefinition)
            }
            let next = ReviewTimelineCursor(
                workspaceId: workspaceId,
                ownerId: scope.ownerId,
                queryDefinition: reviewQueryDefinition,
                sourceVersion: sourceVersion,
                evaluatedAt: evaluatedAt,
                expiresAt: expiresAt,
                offset: offset + page.cards.count
            )
            return (page, next)
        }
    }

    func loadEligibleReviewCard(
        workspaceId: String,
        cardId: String,
        reviewFilter: ReviewFilter,
        now: Date
    ) throws -> (card: Card, resolvedReviewQuery: ResolvedReviewQuery)? {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            let resolvedReviewQuery = try self.loadResolvedReviewQuery(
                workspaceId: workspaceId,
                reviewFilter: reviewFilter
            )
            guard isMissingDeckReviewFilterFallback(
                requestedReviewFilter: reviewFilter,
                resolvedReviewFilter: resolvedReviewQuery.reviewFilter
            ) == false, let card = try self.cardStore.loadEligibleReviewCards(
                scope: scope,
                cardIds: [cardId],
                reviewQueryDefinition: resolvedReviewQuery.queryDefinition
            )[cardId] else {
                return nil
            }
            return (card: card, resolvedReviewQuery: resolvedReviewQuery)
        }
    }

    func loadEligibleReviewCards(
        workspaceId: String,
        cardIds: Set<String>,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date
    ) throws -> [String: Card] {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.cardStore.loadEligibleReviewCards(
                scope: scope,
                cardIds: cardIds,
                reviewQueryDefinition: reviewQueryDefinition
            )
        }
    }

    func loadReviewHead(
        workspaceId: String,
        resolvedReviewFilter: ReviewFilter,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int
    ) throws -> ReviewHeadLoadState {
        try self.cardStore.loadReviewHead(
            workspaceId: workspaceId,
            resolvedReviewFilter: resolvedReviewFilter,
            reviewQueryDefinition: reviewQueryDefinition,
            now: now,
            limit: limit
        )
    }

    func loadReviewQueueChunk(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int,
        excludedCardIds: Set<String>
    ) throws -> ReviewQueueChunkLoadState {
        try self.cardStore.loadReviewQueueChunk(
            workspaceId: workspaceId,
            reviewQueryDefinition: reviewQueryDefinition,
            now: now,
            limit: limit,
            excludedCardIds: excludedCardIds
        )
    }

    func loadReviewQueueWindow(
        workspaceId: String,
        reviewQueryDefinition: ReviewQueryDefinition,
        now: Date,
        limit: Int
    ) throws -> ReviewQueueWindowLoadState {
        try self.cardStore.loadReviewQueueWindow(
            workspaceId: workspaceId,
            reviewQueryDefinition: reviewQueryDefinition,
            now: now,
            limit: limit
        )
    }

    func hasAppWideReviewEvent(start: Date, end: Date) throws -> Bool {
        try self.cardStore.hasAppWideReviewEvent(start: start, end: end)
    }

    func hasAppWideReviewEvent(before: Date) throws -> Bool {
        try self.cardStore.hasAppWideReviewEvent(before: before)
    }

    func loadAppWideReviewEventCount(start: Date, end: Date) throws -> Int {
        try self.cardStore.loadAppWideReviewEventCount(start: start, end: end)
    }

    func loadAppWideReviewDayCount(timeZone: TimeZone, dayStartHour: Int) throws -> Int {
        try self.cardStore.loadAppWideReviewDayCount(timeZone: timeZone, dayStartHour: dayStartHour)
    }

    func loadCardsListSnapshot(
        workspaceId: String,
        searchText: String,
        filter: CardFilter?
    ) throws -> CardsListSnapshot {
        try self.cardStore.loadCardsListSnapshot(
            workspaceId: workspaceId,
            searchText: searchText,
            filter: filter
        )
    }

    func loadDecksListSnapshot(
        workspaceId: String,
        now: Date
    ) throws -> DecksListSnapshot {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            try self.loadDecksListSnapshot(scope: scope)
        }
    }

    private func loadDecksListSnapshot(scope: ReviewReadScope) throws -> DecksListSnapshot {
        let workspaceId = scope.workspaceId
        let decks = try self.deckStore.loadDecks(workspaceId: workspaceId)
        let allCardsStats = try self.cardStore.loadDeckCardStats(
            scope: scope,
            filterDefinition: DeckFilterDefinition(version: 2, tags: [])
        )
        let hasDeckTagFilters = decks.contains { deck in
            deck.filterDefinition.tags.isEmpty == false
        }
        let storedTagNames: [String]
        if hasDeckTagFilters {
            storedTagNames = try loadStoredTagNames(database: self, workspaceId: workspaceId)
        } else {
            storedTagNames = []
        }
        let deckSummaries = try decks.map { deck in
            try Task.checkCancellation()
            let filterDefinition = resolveDeckFilterDefinitionTagNames(
                filterDefinition: deck.filterDefinition,
                storedTagNames: storedTagNames
            )
            let stats = try self.cardStore.loadDeckCardStats(
                scope: scope,
                filterDefinition: filterDefinition
            )
            return DeckSummary(
                deckId: deck.deckId,
                name: deck.name,
                filterDefinition: deck.filterDefinition,
                createdAt: deck.createdAt,
                totalCards: stats.totalCards,
                dueCards: stats.dueCards,
                newCards: stats.newCards,
                reviewedCards: stats.reviewedCards
            )
        }

        return DecksListSnapshot(
            deckSummaries: deckSummaries,
            allCardsStats: allCardsStats
        )
    }

    func loadDeck(workspaceId: String, deckId: String) throws -> Deck {
        try self.deckStore.loadDeck(workspaceId: workspaceId, deckId: deckId)
    }

    func loadOptionalDeck(workspaceId: String, deckId: String) throws -> Deck? {
        let deck = try self.deckStore.loadOptionalDeckIncludingDeleted(workspaceId: workspaceId, deckId: deckId)
        guard let deck, deck.deletedAt == nil else {
            return nil
        }

        return deck
    }

    func loadWorkspaceTagsSummary(workspaceId: String) throws -> WorkspaceTagsSummary {
        try self.cardStore.loadWorkspaceTagsSummary(workspaceId: workspaceId)
    }

    func loadTagDetailSnapshot(
        workspaceId: String,
        tag: String,
        now: Date
    ) throws -> (stats: DeckCardStats, cards: [Card]) {
        try self.cardStore.withReviewRead(workspaceId: workspaceId, now: now) { scope in
            let storedTagNames = try loadStoredTagNames(database: self, workspaceId: workspaceId)
            let filterDefinition = resolveDeckFilterDefinitionTagNames(
                filterDefinition: buildDeckFilterDefinition(tags: [tag]),
                storedTagNames: storedTagNames
            )
            try Task.checkCancellation()
            let stats = try self.cardStore.loadDeckCardStats(
                scope: scope,
                filterDefinition: filterDefinition
            )
            try Task.checkCancellation()
            let cards = try self.cardStore.loadCardsMatchingDeck(
                workspaceId: workspaceId,
                filterDefinition: filterDefinition
            )
            return (stats: stats, cards: cards)
        }
    }

    func loadCardsMatchingDeck(
        workspaceId: String,
        filterDefinition: DeckFilterDefinition
    ) throws -> [Card] {
        let storedTagNames: [String]
        if filterDefinition.tags.isEmpty {
            storedTagNames = []
        } else {
            storedTagNames = try loadStoredTagNames(database: self, workspaceId: workspaceId)
        }
        let resolvedFilterDefinition = resolveDeckFilterDefinitionTagNames(
            filterDefinition: filterDefinition,
            storedTagNames: storedTagNames
        )
        return try self.cardStore.loadCardsMatchingDeck(
            workspaceId: workspaceId,
            filterDefinition: resolvedFilterDefinition
        )
    }

    func isSafeForAuthenticatedSilentRestore() throws -> Bool {
        let bootstrapSnapshot = try self.loadBootstrapSnapshot()
        let workspaces = try self.loadCachedWorkspaces()
        guard workspaces.count == 1 else {
            return false
        }
        guard bootstrapSnapshot.userSettings.userId == "local-user" else {
            return false
        }

        let workspaceId = bootstrapSnapshot.workspace.workspaceId
        let activeCardCount = try self.loadActiveCardCount(workspaceId: workspaceId)
        guard activeCardCount == 0 else {
            return false
        }

        let activeDeckCount = try self.loadActiveDecks(workspaceId: workspaceId).count
        guard activeDeckCount == 0 else {
            return false
        }

        let reviewEventCount = try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM review_events WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        guard reviewEventCount == 0 else {
            return false
        }

        let outboxEntryCount = try self.core.scalarInt(
            sql: "SELECT COUNT(*) FROM outbox WHERE workspace_id = ?",
            values: [.text(workspaceId)]
        )
        return outboxEntryCount == 0
    }
}
