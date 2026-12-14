import Foundation

typealias ReviewHeadLoader = @Sendable (
    _ databaseURL: URL,
    _ workspaceId: String,
    _ resolvedReviewFilter: ReviewFilter,
    _ reviewQueryDefinition: ReviewQueryDefinition,
    _ now: Date,
    _ seedQueueSize: Int
) async throws -> ReviewHeadLoadState

typealias ReviewCountsLoader = @Sendable (
    _ databaseURL: URL,
    _ workspaceId: String,
    _ reviewQueryDefinition: ReviewQueryDefinition,
    _ now: Date
) async throws -> ReviewCounts

typealias ReviewQueueChunkLoader = @Sendable (
    _ databaseURL: URL,
    _ workspaceId: String,
    _ reviewQueryDefinition: ReviewQueryDefinition,
    _ excludedCardIds: Set<String>,
    _ now: Date,
    _ chunkSize: Int
) async throws -> ReviewQueueChunkLoadState

typealias ReviewQueueWindowLoader = @Sendable (
    _ databaseURL: URL,
    _ workspaceId: String,
    _ reviewQueryDefinition: ReviewQueryDefinition,
    _ now: Date,
    _ limit: Int
) async throws -> ReviewQueueWindowLoadState

typealias ReviewTimelinePageLoader = @Sendable (
    _ databaseURL: URL,
    _ workspaceId: String,
    _ reviewQueryDefinition: ReviewQueryDefinition,
    _ now: Date,
    _ limit: Int,
    _ offset: Int
) async throws -> ReviewTimelinePage

let reviewSeedQueueSize: Int = 8
let reviewQueueReplenishmentThreshold: Int = 4

struct LoadedBootstrapSnapshot: Sendable {
    let snapshot: AppBootstrapSnapshot
    let cards: [Card]
    let decks: [Deck]
}

private func withTemporaryLocalLoaderDatabase<Result>(
    databaseURL: URL,
    operation: (LocalDatabase) throws -> Result
) throws -> Result {
    try withTemporaryLocalLoaderDatabase(
        database: LocalDatabase(databaseURL: databaseURL),
        operation: operation
    )
}

private func withTemporaryLocalLoaderDatabase<Result>(
    database: LocalDatabase,
    operation: (LocalDatabase) throws -> Result
) throws -> Result {
    let result: Result
    do {
        result = try operation(database)
    } catch {
        let operationError = error
        do {
            try database.close()
        } catch {
            throw LocalStoreError.database(
                "Failed to close temporary local loader database at \(database.databaseURL.path) after operation error: \(operationError.localizedDescription). Close error: \(error.localizedDescription)"
            )
        }
        throw operationError
    }

    try database.close()
    return result
}

func defaultBootstrapSnapshotLoader(
    databaseURL: URL
) async throws -> LoadedBootstrapSnapshot {
    try await Task.detached(priority: .userInitiated) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.core.inReadTransaction {
                let snapshot = try database.loadBootstrapSnapshot()
                return LoadedBootstrapSnapshot(
                    snapshot: snapshot,
                    cards: try database.loadActiveCards(workspaceId: snapshot.workspace.workspaceId),
                    decks: try database.loadActiveDecks(workspaceId: snapshot.workspace.workspaceId)
                )
            }
        }
    }.value
}

func loadActiveCardInBackground(
    databaseURL: URL,
    workspaceId: String,
    cardId: String
) async throws -> Card {
    try await Task.detached(priority: .userInitiated) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadActiveCard(workspaceId: workspaceId, cardId: cardId)
        }
    }.value
}

func defaultReviewHeadLoader(
    databaseURL: URL,
    workspaceId: String,
    resolvedReviewFilter: ReviewFilter,
    reviewQueryDefinition: ReviewQueryDefinition,
    now: Date,
    seedQueueSize: Int
) async throws -> ReviewHeadLoadState {
    try await Task.detached(priority: .userInitiated) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadReviewHead(
                workspaceId: workspaceId,
                resolvedReviewFilter: resolvedReviewFilter,
                reviewQueryDefinition: reviewQueryDefinition,
                now: now,
                limit: seedQueueSize
            )
        }
    }.value
}

func defaultReviewCountsLoader(
    databaseURL: URL,
    workspaceId: String,
    reviewQueryDefinition: ReviewQueryDefinition,
    now: Date
) async throws -> ReviewCounts {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadReviewCounts(
                workspaceId: workspaceId,
                reviewQueryDefinition: reviewQueryDefinition,
                now: now
            )
        }
    }.value
}

func loadNextReviewDueAtInBackground(
    databaseURL: URL,
    workspaceId: String,
    reviewQueryDefinition: ReviewQueryDefinition,
    now: Date
) async throws -> Date? {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadReviewUpcomingDueDates(
                workspaceId: workspaceId,
                reviewQueryDefinition: reviewQueryDefinition,
                now: now,
                limit: 1
            ).first
        }
    }.value
}

func loadWorkspaceReviewDueInBackground(
    databaseURL: URL,
    workspaceId: String,
    previous: WorkspaceReviewDueState?,
    now: Date
) async throws -> ReviewDueBadgeSnapshot {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            guard let previous else {
                return try database.loadWorkspaceReviewDueBadgeSnapshot(workspaceId: workspaceId, now: now)
            }
            return try database.core.inReadTransaction {
                let newlyDueCount = try database.loadWorkspaceReviewDueAdvance(
                    workspaceId: workspaceId,
                    countedThrough: previous.countedThrough,
                    now: now
                )
                let nextDueAt = try database.loadReviewUpcomingDueDates(
                    workspaceId: workspaceId,
                    reviewQueryDefinition: .allCards,
                    now: now,
                    limit: 1
                ).first
                return ReviewDueBadgeSnapshot(dueCount: previous.count + newlyDueCount, nextDueAt: nextDueAt)
            }
        }
    }.value
}

#if !targetEnvironment(macCatalyst)
struct WidgetSnapshotDatabaseRead: Sendable {
    let dueCount: Int
    let newCount: Int
    let upcomingDueAt: [Date]
    let upcomingDueDayCounts: [Int]
    let reviewHeadCards: [Card]
    let presentedReviewCard: Card?
}

func loadWidgetSnapshotDatabaseReadInBackground(
    databaseURL: URL,
    workspaceId: String,
    reviewFilter: ReviewFilter,
    presentedReviewCardId: String?,
    reviewHeadLimit: Int,
    upcomingDueLimit: Int,
    upcomingDueDayBoundaries: [Date],
    now: Date
) async throws -> WidgetSnapshotDatabaseRead {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            // The ready count and the future due times must partition the same read snapshot.
            try database.core.inReadTransaction {
                let resolvedReviewQuery = try database.loadResolvedReviewQuery(
                    workspaceId: workspaceId,
                    reviewFilter: reviewFilter
                )
                let reviewHeadCards = try database.loadReviewHead(
                    workspaceId: workspaceId,
                    resolvedReviewFilter: resolvedReviewQuery.reviewFilter,
                    reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                    now: now,
                    limit: reviewHeadLimit
                ).seedReviewQueue
                let presentedReviewCard = try presentedReviewCardId.flatMap { cardId in
                    try database.cardStore.loadEligibleReviewCard(
                        workspaceId: workspaceId,
                        cardId: cardId,
                        reviewQueryDefinition: resolvedReviewQuery.queryDefinition,
                        now: now
                    )
                }
                return WidgetSnapshotDatabaseRead(
                    dueCount: try database.loadWorkspaceReviewDueBadgeSnapshot(workspaceId: workspaceId, now: now).dueCount,
                    newCount: try database.loadWorkspaceReviewNewCount(workspaceId: workspaceId),
                    upcomingDueAt: try database.loadReviewUpcomingDueDates(
                        workspaceId: workspaceId,
                        reviewQueryDefinition: .allCards,
                        now: now,
                        limit: upcomingDueLimit
                    ),
                    upcomingDueDayCounts: try database.loadReviewDueCounts(
                        workspaceId: workspaceId,
                        reviewQueryDefinition: .allCards,
                        intervalBoundaries: upcomingDueDayBoundaries
                    ),
                    reviewHeadCards: reviewHeadCards,
                    presentedReviewCard: presentedReviewCard
                )
            }
        }
    }.value
}
#endif

func defaultReviewQueueChunkLoader(
    databaseURL: URL,
    workspaceId: String,
    reviewQueryDefinition: ReviewQueryDefinition,
    excludedCardIds: Set<String>,
    now: Date,
    chunkSize: Int
) async throws -> ReviewQueueChunkLoadState {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadReviewQueueChunk(
                workspaceId: workspaceId,
                reviewQueryDefinition: reviewQueryDefinition,
                now: now,
                limit: chunkSize,
                excludedCardIds: excludedCardIds
            )
        }
    }.value
}

func defaultReviewQueueWindowLoader(
    databaseURL: URL,
    workspaceId: String,
    reviewQueryDefinition: ReviewQueryDefinition,
    now: Date,
    limit: Int
) async throws -> ReviewQueueWindowLoadState {
    return try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadReviewQueueWindow(
                workspaceId: workspaceId,
                reviewQueryDefinition: reviewQueryDefinition,
                now: now,
                limit: limit
            )
        }
    }.value
}

func defaultReviewTimelinePageLoader(
    databaseURL: URL,
    workspaceId: String,
    reviewQueryDefinition: ReviewQueryDefinition,
    now: Date,
    limit: Int,
    offset: Int
) async throws -> ReviewTimelinePage {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.loadReviewTimelinePage(
                workspaceId: workspaceId,
                reviewQueryDefinition: reviewQueryDefinition,
                now: now,
                limit: limit,
                offset: offset
            )
        }
    }.value
}

func loadProgressReviewedAtClientSourcesInBackground(
    databaseURL: URL,
    workspaceIds: [String],
    installationId: String?
) async throws -> ProgressReviewedAtClientSources {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.core.inReadTransaction {
                try readProgressReviewedAtClientSources(
                    database: database,
                    workspaceIds: workspaceIds,
                    installationId: installationId
                )
            }
        }
    }.value
}

func loadPendingCardMaintenanceRefreshInBackground(
    databaseURL: URL,
    workspaceId: String
) async -> Result<PendingCardMaintenanceRefresh?, Error> {
    let task = Task.detached(priority: .utility) { () throws -> PendingCardMaintenanceRefresh? in
        try Task.checkCancellation()
        let core = try DatabaseCore(readOnlyDatabaseURL: databaseURL)
        let pending = try OutboxStore(core: core).pendingCardMaintenanceRefresh(workspaceId: workspaceId)
        try core.close()
        return pending
    }
    return await withTaskCancellationHandler {
        await task.result
    } onCancel: {
        task.cancel()
    }
}

func loadWorkspaceTagCountInBackground(
    databaseURL: URL,
    workspaceId: String
) async throws -> Int {
    try Task.checkCancellation()
    return try await Task.detached(priority: .utility) {
        let core = try DatabaseCore(readOnlyDatabaseURL: databaseURL)
        let count = try CardStore(core: core).loadWorkspaceTagCount(workspaceId: workspaceId)
        try core.close()
        return count
    }.value
}

struct LibraryReadSource: Equatable {
    let workspaceId: String?
    let databaseIdentity: ObjectIdentifier?
}

extension FlashcardsStore {
    var libraryReadSource: LibraryReadSource {
        LibraryReadSource(
            workspaceId: self.workspace?.workspaceId,
            databaseIdentity: self.database.map(ObjectIdentifier.init)
        )
    }
}

enum DeckDetailSnapshot: Sendable {
    case allCards(stats: DeckCardStats, cards: [Card])
    case deck(deckItem: DeckListItem, cards: [Card])
}

struct LoadedDeckDetailSnapshot: Sendable {
    let detail: DeckDetailSnapshot?
    let tagSuggestions: [TagSuggestion]
}

typealias TagDetailSnapshot = (stats: DeckCardStats, cards: [Card])

private func loadLibrarySnapshotInBackground<Result: Sendable>(
    databaseURL: URL,
    priority: TaskPriority,
    operation: @escaping @Sendable (LocalDatabase) throws -> Result
) async throws -> Result {
    let task = Task.detached(priority: priority) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(
            database: LocalDatabase(readOnlyDatabaseURL: databaseURL)
        ) { database in
            let snapshot = try operation(database)
            try Task.checkCancellation()
            return snapshot
        }
    }
    return try await withTaskCancellationHandler {
        try await task.value
    } onCancel: {
        task.cancel()
    }
}

func loadWorkspaceTagsSummaryInBackground(
    databaseURL: URL,
    workspaceId: String
) async throws -> WorkspaceTagsSummary {
    try await Task.detached(priority: .utility) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(databaseURL: databaseURL) { database in
            try database.core.inReadTransaction {
                try database.loadWorkspaceTagsSummary(workspaceId: workspaceId)
            }
        }
    }.value
}

func loadLibraryTagsSummaryInBackground(
    databaseURL: URL,
    workspaceId: String
) async throws -> WorkspaceTagsSummary {
    try await loadLibrarySnapshotInBackground(databaseURL: databaseURL, priority: .utility) { database in
        try database.core.inReadTransaction {
            try database.loadWorkspaceTagsSummary(workspaceId: workspaceId)
        }
    }
}

func loadDeckDetailSnapshotInBackground(
    databaseURL: URL,
    workspaceId: String,
    destination: DeckScreenDestination,
    now: Date
) async throws -> LoadedDeckDetailSnapshot {
    try await loadLibrarySnapshotInBackground(databaseURL: databaseURL, priority: .userInitiated) { database in
        try database.core.inReadTransaction {
            let tagsSummary = try database.loadWorkspaceTagsSummary(workspaceId: workspaceId)
            try Task.checkCancellation()

            let detail: DeckDetailSnapshot?
            switch destination {
            case .allCards:
                let cards = try database.loadCardsMatchingDeck(
                    workspaceId: workspaceId,
                    filterDefinition: DeckFilterDefinition(version: 2, tags: [])
                )
                try Task.checkCancellation()
                detail = .allCards(stats: makeDeckCardStats(cards: cards, now: now), cards: cards)
            case .deck(let deckId):
                if let deck = try database.loadOptionalDeck(workspaceId: workspaceId, deckId: deckId) {
                    let cards = try database.loadCardsMatchingDeck(
                        workspaceId: workspaceId,
                        filterDefinition: deck.filterDefinition
                    )
                    try Task.checkCancellation()
                    detail = .deck(deckItem: makeDeckListItem(deck: deck, cards: cards, now: now), cards: cards)
                } else {
                    detail = nil
                }
            }

            return LoadedDeckDetailSnapshot(
                detail: detail,
                tagSuggestions: tagsSummary.tags.map { tagSummary in
                    TagSuggestion(tag: tagSummary.tag, countState: .ready(cardsCount: tagSummary.cardsCount))
                }
            )
        }
    }
}

func loadTagDetailSnapshotInBackground(
    databaseURL: URL,
    workspaceId: String,
    tag: String,
    now: Date
) async throws -> TagDetailSnapshot {
    try await loadLibrarySnapshotInBackground(databaseURL: databaseURL, priority: .userInitiated) { database in
        try database.loadTagDetailSnapshot(workspaceId: workspaceId, tag: tag, now: now)
    }
}

func loadDecksListSnapshotInBackground(
    databaseURL: URL,
    workspaceId: String,
    now: Date
) async throws -> (snapshot: DecksListSnapshot, tagsSummary: WorkspaceTagsSummary) {
    let task = Task.detached(priority: .userInitiated) {
        try Task.checkCancellation()
        return try withTemporaryLocalLoaderDatabase(
            database: LocalDatabase(readOnlyDatabaseURL: databaseURL)
        ) { database in
            try database.core.inReadTransaction {
                let snapshot = try database.loadDecksListSnapshot(workspaceId: workspaceId, now: now)
                try Task.checkCancellation()
                let tagsSummary = try database.loadWorkspaceTagsSummary(workspaceId: workspaceId)
                try Task.checkCancellation()
                return (snapshot: snapshot, tagsSummary: tagsSummary)
            }
        }
    }
    return try await withTaskCancellationHandler {
        try await task.value
    } onCancel: {
        task.cancel()
    }
}
