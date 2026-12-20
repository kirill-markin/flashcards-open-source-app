import Foundation

/// Keep this value across overlays. A committed mode or selection change discards it and all its timers.
struct PracticeSession: Sendable {
    enum Action: Hashable, Sendable {
        case grade(ReviewRating)
        case later
    }

    struct Delays: Hashable, Sendable {
        let practiceAgainSeconds: Int
        let practiceHardSeconds: Int
        let practiceGoodSeconds: Int
        let practiceEasySeconds: Int
        let practiceLaterSeconds: Int

        static let defaults = Delays(
            practiceAgainSeconds: 60,
            practiceHardSeconds: 600,
            practiceGoodSeconds: 900,
            practiceEasySeconds: 1_200,
            practiceLaterSeconds: 1_500
        )

        func seconds(for action: Action) -> Int {
            switch action {
            case .grade(.again): self.practiceAgainSeconds
            case .grade(.hard): self.practiceHardSeconds
            case .grade(.good): self.practiceGoodSeconds
            case .grade(.easy): self.practiceEasySeconds
            case .later: self.practiceLaterSeconds
            }
        }
    }

    struct Presentation: Identifiable, Hashable, Sendable {
        let id = UUID().uuidString.lowercased()
        fileprivate(set) var card: Card
        fileprivate(set) var returnAt: Date?
        fileprivate(set) var shownAt: Date?
        fileprivate var turn: Int?
        fileprivate var isRestored = false

        var wasEarly: Bool {
            guard let shownAt, let returnAt else { return false }
            return shownAt < returnAt
        }
    }

    struct TurnRecovery: Sendable {
        let operationId: String
        fileprivate let cardId: String
        fileprivate var timer: PracticeReturn?
        fileprivate let wasCurrent: Bool
        fileprivate let wasReserved: Bool
    }

    struct Tap: Sendable {
        let presentation: Presentation
        let action: Action
        let occurredAt: Date
        let delaySeconds: Int
    }

    struct Page: Sendable {
        fileprivate let generation: UUID
        fileprivate let limit: Int
        fileprivate let head: [Presentation]
        fileprivate let unseen: [Card]
        fileprivate let after: PracticeCardKey?
        fileprivate let hasMoreUnseen: Bool
        fileprivate let repeats: [PracticeReturn]
        fileprivate let repeatCards: [String: Card]
        fileprivate let nextRepeat: PracticeReturn?

        // Either elapsed repeats or unseen cards can fill a gap when this page is applied.
        var preparationCards: [Card] {
            let ready = self.repeats.compactMap { self.repeatCards[$0.cardId] }
            return Array((self.head.map(\.card) + ready.prefix(2) + self.unseen).prefix(reviewSeedQueueSize))
        }
    }

    enum PreviewResult: Sendable {
        case scanning(PreviewCursor)
        case page(ReviewTimelinePage, next: PreviewCursor?)
    }

    struct PreviewCursor: Sendable {
        fileprivate let generation: UUID
        fileprivate let limit: Int
        fileprivate let now: Date
        fileprivate var ready: [Card]
        fileprivate var unseen: [Card]
        fileprivate var after: PracticeCardKey?
        fileprivate var hasMoreUnseen: Bool
        fileprivate var waiting: [Card]
        fileprivate var nextRepeat: PracticeReturn?

        fileprivate var hasMoreElapsed: Bool {
            self.nextRepeat.map { $0.returnAt <= self.now } ?? false
        }

        fileprivate var hasMoreCards: Bool {
            self.ready.count + self.unseen.count + self.waiting.count > self.limit
        }

        fileprivate var needsRead: Bool {
            (self.ready.count < self.limit || !self.hasMoreCards) && (self.hasMoreUnseen || self.nextRepeat != nil)
        }

        fileprivate mutating func collectRepeats(_ entries: [PracticeReturn], cards: [String: Card]) {
            for entry in entries {
                guard let card = cards[entry.cardId] else { continue }
                if entry.returnAt <= self.now {
                    self.ready.append(card)
                } else {
                    self.waiting.append(card)
                }
            }
        }

        fileprivate mutating func collectReadyCards() {
            guard self.hasMoreElapsed == false else { return }
            self.ready += self.unseen
            self.unseen = []
            if self.hasMoreUnseen == false {
                self.ready += self.waiting
                self.waiting = []
            }
        }
    }

    let sessionId = UUID().uuidString.lowercased()
    let workspaceId: String
    private(set) var resolvedReviewQuery: ResolvedReviewQuery
    private(set) var current: Presentation?
    private var reservedNext: Presentation?
    private(set) var isRevalidating = false
    private(set) var recoveryRevision = 0
    private var generation = UUID()
    private var turn = 0
    private var refillThreshold = reviewQueueReplenishmentThreshold
    private var after: PracticeCardKey?
    private var unseen: [Card] = []
    private var hasMoreUnseen = true
    private var timers = PracticeTimers()
    private var repeatCards: [String: Card] = [:]

    init(workspaceId: String, resolvedReviewQuery: ResolvedReviewQuery) {
        self.workspaceId = workspaceId
        self.resolvedReviewQuery = resolvedReviewQuery
    }

    private var hasRemainingCandidates: Bool {
        self.hasMoreUnseen || self.unseen.isEmpty == false || self.timers.count > 0
    }

    var preparationCards: [Card] {
        let pins = [self.current?.card, self.prepared?.card].compactMap { $0 }
        let repeats = self.timers.ordered(startingAt: nil).prefix(2).compactMap { self.repeatCards[$0.cardId] }
        return Array((pins + repeats + self.unseen).prefix(reviewSeedQueueSize))
    }

    var prepared: Presentation? {
        guard !self.isRevalidating else { return nil }
        // Keep a singleton's prepared ID across refreshes, but only offer it once the scan confirms it.
        if self.hasRemainingCandidates && self.reservedNext?.card.cardId == self.current?.card.cardId {
            return nil
        }
        return self.reservedNext
    }

    /// Recheck after each apply and advance. An empty batch can still move the cursor or retire timers.
    var needsRefill: Bool {
        (self.hasMoreUnseen && self.unseen.count <= self.refillThreshold)
            || (self.timers.count > self.repeatCards.count && self.repeatCards.count <= self.refillThreshold)
    }

    var isEmpty: Bool {
        self.current == nil && self.hasRemainingCandidates == false
    }

    /// A content change can add matches before the cursor. Reserve the existing head until revalidated.
    mutating func invalidateCandidates(resolvedReviewQuery: ResolvedReviewQuery) {
        self.generation = UUID()
        self.isRevalidating = true
        self.resolvedReviewQuery = resolvedReviewQuery
        self.after = nil
        self.hasMoreUnseen = true
        self.unseen = []
        self.repeatCards = [:]
    }

    mutating func apply(page: Page, now: Date) -> Bool {
        guard page.generation == self.generation else { return false }
        self.generation = UUID()
        self.isRevalidating = false
        let visible = self.current
        self.current = page.head.first
        if self.current?.id == visible?.id {
            self.current?.shownAt = visible?.shownAt
        }
        self.reservedNext = page.head.dropFirst().first
        self.refillThreshold = min(reviewQueueReplenishmentThreshold, page.limit - 1)
        self.unseen = page.unseen
        self.after = page.after
        self.hasMoreUnseen = page.hasMoreUnseen
        for entry in page.repeats where page.repeatCards[entry.cardId] == nil {
            self.timers.remove(entry)
        }
        self.repeatCards = page.repeatCards
        self.fillHead(now: now)
        return true
    }

    mutating func recordFirstVisibility(at now: Date) {
        if self.current?.shownAt == nil {
            self.current?.shownAt = now
        }
    }

    private func matchesSelection(_ card: Card) -> Bool {
        switch self.resolvedReviewQuery.queryDefinition {
        case .allCards: return true
        case .catalogImport(let importId): return card.belongsToImport(importId)
        case .deck(let definition): return matchesDeckFilterDefinition(filterDefinition: definition, card: card)
        case .tag(let tags), .studyTags(let tags):
            return cardMatchesResolvedReviewFilter(reviewFilter: .tags(tags: tags), decks: [], card: card)
        }
    }

    mutating func advance(presentationId: String, action: Action, delays: Delays, now: Date) -> Tap? {
        guard !self.isRevalidating, let current = self.current, current.id == presentationId else { return nil }
        // A sparse scan can still be looking for the next card. Consume this tap now.
        var next = self.prepared
        let delaySeconds = delays.seconds(for: action)
        precondition(delaySeconds > 0)
        let returnAt = now.addingTimeInterval(TimeInterval(delaySeconds))
        self.generation = UUID()
        self.turn += 1
        if current.isRestored && !self.matchesSelection(current.card) {
            if next?.card.cardId == current.card.cardId { next = nil }
        } else if next?.card.cardId == current.card.cardId {
            // Only one candidate. Its next presentation was prepared before the delay was known.
            next?.returnAt = returnAt
            next?.turn = self.turn
        } else {
            let id = current.card.cardId
            self.timers.insert(PracticeReturn(returnAt: returnAt, turn: self.turn, cardId: id))
            self.repeatCards[id] = current.card
            // Count only consecutive warm repeats. A newly scheduled distant card must not mask a gap.
            if self.timers.count > reviewSeedQueueSize || self.timers.count > self.repeatCards.count {
                let earliest = self.timers.ordered(startingAt: nil).prefix(reviewSeedQueueSize)
                let keep = Set(earliest.prefix { self.repeatCards[$0.cardId] != nil }.map(\.cardId))
                self.repeatCards = self.repeatCards.filter { keep.contains($0.key) }
            }
        }
        self.current = next
        self.reservedNext = nil
        self.fillHead(now: now)
        return Tap(presentation: current, action: action, occurredAt: now, delaySeconds: delaySeconds)
    }

    func recovery(operationId: UUID, cardId: String) -> TurnRecovery {
        let current = self.current?.card.cardId == cardId
        let reserved = self.reservedNext?.card.cardId == cardId
        let head = current ? self.current : reserved ? self.reservedNext : nil
        let timer: PracticeReturn?
        if let returnAt = head?.returnAt, let turn = head?.turn {
            timer = PracticeReturn(returnAt: returnAt, turn: turn, cardId: cardId)
        } else {
            timer = self.timers.timer(cardId: cardId)
        }
        return TurnRecovery(
            operationId: operationId.uuidString.lowercased(), cardId: cardId, timer: timer,
            wasCurrent: current, wasReserved: reserved
        )
    }

    mutating func reverseFailedTurn(_ operationId: String, turns: inout [TurnRecovery]) {
        guard let index = turns.firstIndex(where: { $0.operationId == operationId }) else { return }
        let failed = turns[index]
        // A later tap owns the live timer, but its Undo must skip the unsaved turn.
        if let next = turns.indices.dropFirst(index + 1).first(where: { turns[$0].cardId == failed.cardId }) {
            turns[next].timer = failed.timer
        }
        self.reverseRejectedTurns(turns, rejected: [operationId])
    }

    // Only the rejected suffix for each card can still own its timer. Refill from the new source
    // so that no cached text or selection membership is restored along with the deadline.
    mutating func reverseRejectedTurns(_ turns: [TurnRecovery], rejected: Set<String>) {
        self.recoveryRevision += 1
        var recoveries: [String: TurnRecovery] = [:]
        for turn in turns {
            if rejected.contains(turn.operationId) {
                if recoveries[turn.cardId] == nil { recoveries[turn.cardId] = turn }
            } else {
                recoveries[turn.cardId] = nil
            }
        }
        for (id, recovery) in recoveries {
            self.timers.remove(cardId: id)
            if self.current?.card.cardId == id, recovery.wasCurrent {
                self.current?.returnAt = recovery.timer?.returnAt
                self.current?.turn = recovery.timer?.turn
                self.current?.isRestored = false
                continue
            }
            if self.current?.card.cardId == id { self.current = nil }
            if let next = self.reservedNext, next.card.cardId == id, recovery.wasReserved {
                self.reservedNext = Presentation(
                    card: next.card, returnAt: recovery.timer?.returnAt, shownAt: nil, turn: recovery.timer?.turn
                )
                continue
            }
            if self.reservedNext?.card.cardId == id { self.reservedNext = nil }
            if let timer = recovery.timer { self.timers.insert(timer) }
        }
        self.invalidateCandidates(resolvedReviewQuery: self.resolvedReviewQuery)
    }

    mutating func restore(_ change: StudyChange, savedTurns: [TurnRecovery], now: Date) {
        let card = change.card
        let prior = savedTurns.first {
            change.entry.payload.sessionId == self.sessionId && $0.operationId == change.entry.actionId
        }?.timer
        self.generation = UUID()
        self.timers.remove(cardId: card.cardId)
        self.repeatCards.removeValue(forKey: card.cardId)
        self.unseen.removeAll { $0.cardId == card.cardId }
        // The displaced question becomes next. Put any third card back at its original priority.
        if var displaced = self.current, displaced.card.cardId != card.cardId,
           self.isRevalidating || !displaced.isRestored || self.matchesSelection(displaced.card) {
            if let next = self.reservedNext, next.card.cardId != card.cardId,
               next.card.cardId != displaced.card.cardId {
                if let deadline = next.returnAt, let turn = next.turn {
                    self.timers.insert(PracticeReturn(returnAt: deadline, turn: turn, cardId: next.card.cardId))
                    self.repeatCards[next.card.cardId] = next.card
                } else if !self.isRevalidating {
                    self.unseen.insert(next.card, at: 0)
                }
            }
            displaced.shownAt = nil
            displaced.isRestored = false
            self.reservedNext = displaced
        } else if self.reservedNext?.card.cardId == card.cardId {
            self.reservedNext = nil
        }
        self.current = Presentation(
            card: card, returnAt: prior?.returnAt, shownAt: nil, turn: prior?.turn, isRestored: true
        )
        self.fillHead(now: now)
    }

    private mutating func fillHead(now: Date) {
        guard !self.isRevalidating else { return }
        if self.current == nil {
            self.current = self.takeNext(now: now)
        }
        if self.prepared == nil, let next = self.takeNext(now: now) {
            self.reservedNext = next
        }
        if let current = self.current, self.reservedNext == nil, self.hasRemainingCandidates == false,
           !current.isRestored || self.matchesSelection(current.card) {
            self.reservedNext = Presentation(card: current.card, returnAt: nil, shownAt: nil)
        }
    }

    private mutating func takeNext(now: Date) -> Presentation? {
        if let first = self.timers.first,
           first.returnAt <= now || (self.unseen.isEmpty && self.hasMoreUnseen == false) {
            guard let card = self.repeatCards.removeValue(forKey: first.cardId) else { return nil }
            self.timers.remove(first)
            return Presentation(card: card, returnAt: first.returnAt, shownAt: nil, turn: first.turn)
        }
        guard self.unseen.isEmpty == false else { return nil }
        return Presentation(card: self.unseen.removeFirst(), returnAt: nil, shownAt: nil)
    }

    func preview(page: Page, now: Date) -> PreviewResult? {
        var seen = Set<String>()
        let head = page.head.map(\.card).filter { seen.insert($0.cardId).inserted }
        var cursor = PreviewCursor(
            generation: page.generation,
            limit: page.limit,
            now: now,
            ready: head,
            unseen: page.unseen,
            after: page.after,
            hasMoreUnseen: page.hasMoreUnseen,
            waiting: [],
            nextRepeat: page.nextRepeat
        )
        cursor.collectRepeats(page.repeats, cards: page.repeatCards)
        cursor.collectReadyCards()
        return self.preview(batch: cursor)
    }

    /// Check against the live generation after each await. Only an eligible lookahead proves another page.
    func preview(batch: PreviewCursor) -> PreviewResult? {
        guard batch.generation == self.generation else { return nil }
        if batch.needsRead { return .scanning(batch) }
        let page = ReviewTimelinePage(cards: Array(batch.ready.prefix(batch.limit)), hasMoreCards: batch.hasMoreCards)
        guard page.hasMoreCards else { return .page(page, next: nil) }
        var next = batch
        next.ready.removeFirst(page.cards.count)
        return .page(page, next: next)
    }
}

extension PracticeSession {
    func loadPage(databaseURL: URL, limit: Int) async throws -> Page {
        precondition((2...50).contains(limit))
        return try await self.withCardStore(databaseURL: databaseURL) { store in
            try self.readPage(store: store, limit: limit)
        }
    }

    func loadPreviewBatch(databaseURL: URL, after cursor: PreviewCursor) async throws -> PreviewCursor {
        guard cursor.generation == self.generation else { throw CancellationError() }
        guard cursor.needsRead else { return cursor }
        return try await self.withCardStore(databaseURL: databaseURL) { store in
            try self.readPreviewBatch(store: store, cursor: cursor)
        }
    }

    private func withCardStore<Result: Sendable>(
        databaseURL: URL,
        read: @escaping @Sendable (CardStore) throws -> Result
    ) async throws -> Result {
        let task = Task.detached(priority: .userInitiated) {
            try Task.checkCancellation()
            let core = try DatabaseCore(readOnlyDatabaseURL: databaseURL)
            let page = try core.inReadTransaction {
                try read(CardStore(core: core))
            }
            try core.close()
            try Task.checkCancellation()
            return page
        }
        return try await withTaskCancellationHandler {
            try await task.value
        } onCancel: {
            task.cancel()
        }
    }

    private func readCards(store: CardStore, ids: [String]) throws -> [String: Card] {
        try store.loadPracticeCards(
            workspaceId: self.workspaceId,
            reviewQueryDefinition: self.resolvedReviewQuery.queryDefinition,
            cardIds: ids
        )
    }

    private func readUnseenIds(
        store: CardStore,
        after: PracticeCardKey?,
        limit: Int
    ) throws -> (ids: [String], after: PracticeCardKey?, hasMore: Bool) {
        let keys = try store.loadPracticeCardKeys(
            workspaceId: self.workspaceId, query: self.resolvedReviewQuery.queryDefinition, after: after, limit: limit + 1
        )
        let scanned = keys.prefix(limit)
        let ids = scanned.map(\.cardId).filter { id in
            id != self.current?.card.cardId && id != self.reservedNext?.card.cardId && !self.timers.contains(cardId: id)
        }
        // The cursor covers skipped keys too, even if none of them match the filter.
        return (ids, scanned.last ?? after, keys.count > limit)
    }

    private func readPage(store: CardStore, limit: Int) throws -> Page {
        let head = [self.current, self.reservedNext].compactMap { $0 }
        let reserved = Set(head.map { $0.card.cardId })
        var unseenIds = self.unseen.map(\.cardId)
        var after = self.after
        var hasMoreUnseen = self.hasMoreUnseen
        let capacity = limit - unseenIds.count
        if hasMoreUnseen && capacity > 0 {
            let batch = try self.readUnseenIds(store: store, after: after, limit: capacity)
            unseenIds += batch.ids
            after = batch.after
            hasMoreUnseen = batch.hasMore
        }
        var cards = try self.readCards(store: store, ids: Array(reserved) + unseenIds)
        if let current, current.isRestored, cards[current.card.cardId] == nil,
           let card = try store.loadPracticeCards(
               workspaceId: self.workspaceId, reviewQueryDefinition: .allCards, cardIds: [current.card.cardId]
           )[current.card.cardId], self.resolvedReviewQuery.reviewFilter.allowsRestoredCard(card) {
            cards[current.card.cardId] = card
        }
        let refreshedHead = head.compactMap { presentation -> Presentation? in
            guard let card = cards[presentation.card.cardId] else { return nil }
            var refreshed = presentation
            refreshed.card = card
            return refreshed
        }

        let repeats = try self.readRepeats(store: store, startingAt: nil, limit: limit)
        return Page(
            generation: self.generation,
            limit: limit,
            head: refreshedHead,
            unseen: unseenIds.compactMap { cards[$0] },
            after: after,
            hasMoreUnseen: hasMoreUnseen,
            repeats: repeats.entries,
            repeatCards: repeats.cards,
            nextRepeat: repeats.next
        )
    }

    private func readRepeats(
        store: CardStore,
        startingAt first: PracticeReturn?,
        limit: Int
    ) throws -> (entries: [PracticeReturn], cards: [String: Card], next: PracticeReturn?) {
        try Task.checkCancellation()
        var iterator = self.timers.ordered(startingAt: first).makeIterator()
        var entries: [PracticeReturn] = []
        while entries.count < limit, let entry = iterator.next() {
            entries.append(entry)
        }
        let cards = try self.readCards(store: store, ids: entries.map(\.cardId))
        return (entries, cards, iterator.next())
    }

    private func readPreviewBatch(store: CardStore, cursor: PreviewCursor) throws -> PreviewCursor {
        var next = cursor
        if cursor.hasMoreElapsed == false && cursor.hasMoreUnseen {
            let batch = try self.readUnseenIds(store: store, after: cursor.after, limit: cursor.limit)
            let cards = try self.readCards(store: store, ids: batch.ids)
            next.unseen = batch.ids.compactMap { cards[$0] }
            next.after = batch.after
            next.hasMoreUnseen = batch.hasMore
        } else if let first = cursor.nextRepeat {
            let batch = try self.readRepeats(store: store, startingAt: first, limit: cursor.limit)
            next.nextRepeat = batch.next
            next.collectRepeats(batch.entries, cards: batch.cards)
        }
        next.collectReadyCards()
        return next
    }
}

private struct PracticeReturn: Comparable, Sendable {
    let returnAt: Date
    let turn: Int
    let cardId: String

    static func < (lhs: PracticeReturn, rhs: PracticeReturn) -> Bool {
        (lhs.returnAt, lhs.turn, lhs.cardId) < (rhs.returnAt, rhs.turn, rhs.cardId)
    }
}

private struct PracticeTimers: Sendable {
    private var byTime = PracticeTimerIndex<PracticeReturn>.empty
    private struct ByCard: Comparable, Sendable {
        let entry: PracticeReturn
        static func == (lhs: Self, rhs: Self) -> Bool { lhs.entry.cardId == rhs.entry.cardId }
        static func < (lhs: Self, rhs: Self) -> Bool { lhs.entry.cardId < rhs.entry.cardId }
    }

    private var byCardId = PracticeTimerIndex<ByCard>.empty
    private(set) var count = 0

    var first: PracticeReturn? { self.byTime.first }

    func contains(cardId: String) -> Bool {
        self.timer(cardId: cardId) != nil
    }

    func timer(cardId: String) -> PracticeReturn? {
        var node = self.byCardId
        while case let .node(left, key, right, _) = node {
            if key.entry.cardId == cardId { return key.entry }
            node = cardId < key.entry.cardId ? left : right
        }
        return nil
    }

    mutating func remove(cardId: String) {
        if let entry = self.timer(cardId: cardId) { self.remove(entry) }
    }

    mutating func insert(_ entry: PracticeReturn) {
        self.byCardId = self.byCardId.inserting(ByCard(entry: entry))
        self.byTime = self.byTime.inserting(entry)
        self.count += 1
    }

    mutating func remove(_ entry: PracticeReturn) {
        self.byCardId = self.byCardId.removing(ByCard(entry: entry))
        self.byTime = self.byTime.removing(entry)
        self.count -= 1
    }

    func ordered(startingAt first: PracticeReturn?) -> some Sequence<PracticeReturn> {
        self.byTime.ordered(startingAt: first)
    }
}

// Immutable AVL nodes let a tap share unchanged subtrees with in-flight reads.
private indirect enum PracticeTimerIndex<Key: Comparable & Sendable>: Sendable {
    case empty
    case node(Self, Key, Self, height: Int)

    var first: Key? {
        guard case let .node(left, key, _, _) = self else { return nil }
        return left.first ?? key
    }

    func ordered(startingAt first: Key?) -> some Sequence<Key> {
        sequence(state: (subtree: self, path: [(Key, Self)]())) { state -> Key? in
            while case let .node(left, key, right, _) = state.subtree {
                if let first, key < first {
                    state.subtree = right
                } else {
                    state.path.append((key, right))
                    state.subtree = left
                }
            }
            guard let (key, right) = state.path.popLast() else { return nil }
            state.subtree = right
            return key
        }
    }

    func inserting(_ key: Key) -> Self {
        guard case let .node(left, value, right, _) = self else {
            return .branch(.empty, key, .empty)
        }
        precondition(key != value)
        if key < value { return .balanced(left.inserting(key), value, right) }
        return .balanced(left, value, right.inserting(key))
    }

    func removing(_ key: Key) -> Self {
        guard case let .node(left, value, right, _) = self else {
            preconditionFailure("Missing practice timer")
        }
        if key < value { return .balanced(left.removing(key), value, right) }
        if key > value { return .balanced(left, value, right.removing(key)) }
        guard let successor = right.first else { return left }
        return .balanced(left, successor, right.removing(successor))
    }

    private var height: Int {
        guard case let .node(_, _, _, height) = self else { return 0 }
        return height
    }

    private static func branch(_ left: Self, _ key: Key, _ right: Self) -> Self {
        .node(left, key, right, height: 1 + max(left.height, right.height))
    }

    private static func balanced(_ left: Self, _ key: Key, _ right: Self) -> Self {
        if left.height > right.height + 1, case let .node(outer, pivot, inner, _) = left {
            if inner.height > outer.height, case let .node(a, middle, b, _) = inner {
                return .branch(.branch(outer, pivot, a), middle, .branch(b, key, right))
            }
            return .branch(outer, pivot, .branch(inner, key, right))
        }
        if right.height > left.height + 1, case let .node(inner, pivot, outer, _) = right {
            if inner.height > outer.height, case let .node(a, middle, b, _) = inner {
                return .branch(.branch(left, key, a), middle, .branch(b, pivot, outer))
            }
            return .branch(.branch(left, key, inner), pivot, outer)
        }
        return .branch(left, key, right)
    }
}
