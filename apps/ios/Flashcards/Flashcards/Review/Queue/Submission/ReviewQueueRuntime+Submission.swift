import Foundation

struct ReviewSubmissionRollbackValidationContext: Hashable {
    let currentWorkspaceId: String
    let cards: [Card]
    let decks: [Deck]
    let schedulerSettings: WorkspaceSchedulerSettings?
    let now: Date
    var resolvedQuery: ResolvedReviewQuery?
}

extension ReviewQueueRuntime {
    mutating func enqueueReviewSubmission(
        publishedState: ReviewQueuePublishedState,
        workspaceId: String,
        cardId: String,
        rating: ReviewRating,
        reviewContext: ReviewSubmissionContext,
        schedulerSettings: WorkspaceSchedulerSettings?
    ) throws -> ReviewQueuePublishedState {
        guard publishedState.pendingReviewCardIds.contains(cardId) == false else {
            throw LocalStoreError.validation("Review submission is already pending for this card")
        }
        guard let cardSnapshot = self.effectiveReviewQueue(publishedState: publishedState).first(where: { card in
            card.cardId == cardId
        }) else {
            throw LocalStoreError.validation("Review submission card is not available in the current review queue")
        }

        let request = ReviewSubmissionRequest(
            id: UUID().uuidString.lowercased(),
            workspaceId: workspaceId,
            cardId: cardId,
            reviewContext: reviewContext,
            reviewSessionSignature: self.makeReviewSubmissionSessionSignature(
                publishedState: publishedState,
                submittedCardId: cardId,
                schedulerSettings: schedulerSettings
            ),
            cardSnapshot: cardSnapshot,
            rating: rating,
            reviewedAtClient: nowIsoTimestamp(),
            reviewedTimeZone: TimeZone.current.identifier,
            sessionId: self.state.sessionId
        )
        self.state.pendingReviewRequests.append(request)
        return self.advanceReview(publishedState: publishedState, cardId: cardId, transitionId: request.id)
    }

    mutating func advanceReview(
        publishedState: ReviewQueuePublishedState, cardId: String, transitionId: String
    ) -> ReviewQueuePublishedState {
        self.state.lastTransitionId = transitionId
        self.state.pendingReviewTransitions[cardId] = (transitionId, nil)
        var pendingReviewCardIds = publishedState.pendingReviewCardIds
        pendingReviewCardIds.insert(cardId)
        return ReviewQueuePublishedState(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            reviewQueue: publishedState.reviewQueue,
            presentedReviewCard: self.resolvePresentedReviewCard(
                reviewQueue: publishedState.reviewQueue,
                pendingReviewCardIds: pendingReviewCardIds,
                preferredPresentedReviewCard: publishedState.presentedReviewCard
            ),
            reviewCounts: publishedState.reviewCounts,
            isReviewHeadLoading: publishedState.isReviewHeadLoading,
            isReviewCountsLoading: publishedState.isReviewCountsLoading,
            isReviewQueueChunkLoading: publishedState.isReviewQueueChunkLoading,
            pendingReviewCardIds: pendingReviewCardIds,
            reviewSubmissionFailure: nil
        )
    }

    mutating func startReviewProcessorIfNeeded() -> Bool {
        guard self.state.isReviewProcessorRunning == false else {
            return false
        }

        self.state.isReviewProcessorRunning = true
        return true
    }

    mutating func finishReviewProcessor() -> Bool {
        self.state.activeReviewProcessorTask = nil
        self.state.isReviewProcessorRunning = false
        return self.state.pendingReviewRequests.isEmpty == false
    }

    mutating func setActiveReviewProcessorTask(task: Task<Void, Never>) {
        self.state.activeReviewProcessorTask = task
    }

    mutating func dequeuePendingReviewRequest() -> ReviewSubmissionRequest? {
        guard self.state.pendingReviewRequests.isEmpty == false else {
            return nil
        }

        return self.state.pendingReviewRequests.removeFirst()
    }

    func reviewSubmissionExecutorUnavailableError() -> Error {
        LocalStoreError.uninitialized("Review submission executor is unavailable")
    }

    func reviewSubmissionRequestMatchesCurrentContext(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        self.didReviewSubmissionContextChange(
            publishedState: publishedState,
            request: request,
            validationContext: validationContext
        ) == false
    }

    func reviewSubmissionRequestMatchesCurrentSession(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        self.isStaleReviewSubmissionSession(
            publishedState: publishedState,
            request: request,
            validationContext: validationContext
        ) == false
    }

    func ownsReviewSubmission(_ request: ReviewSubmissionRequest) -> Bool {
        if let pendingId = self.state.pendingReviewTransitions[request.cardId]?.id {
            return pendingId == request.id
        }
        return request.sessionId == nil
    }

    mutating func completeReviewSubmission(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> ReviewQueuePublishedState {
        var pendingReviewCardIds = publishedState.pendingReviewCardIds
        guard self.ownsReviewSubmission(request) else { return publishedState }
        self.state.pendingReviewTransitions[request.cardId] = nil
        pendingReviewCardIds.remove(request.cardId)
        if self.didReviewSubmissionContextChange(
            publishedState: publishedState,
            request: request,
            validationContext: validationContext
        ) {
            return self.makeStaleReviewSubmissionState(
                publishedState: publishedState,
                pendingReviewCardIds: pendingReviewCardIds
            )
        }

        return ReviewQueuePublishedState(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            reviewQueue: publishedState.reviewQueue,
            presentedReviewCard: self.resolvePresentedReviewCard(
                reviewQueue: publishedState.reviewQueue,
                pendingReviewCardIds: pendingReviewCardIds,
                preferredPresentedReviewCard: publishedState.presentedReviewCard
            ),
            reviewCounts: publishedState.reviewCounts,
            isReviewHeadLoading: publishedState.isReviewHeadLoading,
            isReviewCountsLoading: publishedState.isReviewCountsLoading,
            isReviewQueueChunkLoading: publishedState.isReviewQueueChunkLoading,
            pendingReviewCardIds: pendingReviewCardIds,
            reviewSubmissionFailure: publishedState.reviewSubmissionFailure
        )
    }

    mutating func completeStaleReviewSubmission(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest
    ) -> ReviewQueuePublishedState {
        var pendingReviewCardIds = publishedState.pendingReviewCardIds
        guard self.ownsReviewSubmission(request) else { return publishedState }
        self.state.pendingReviewTransitions[request.cardId] = nil
        pendingReviewCardIds.remove(request.cardId)
        return self.makeStaleReviewSubmissionState(
            publishedState: publishedState,
            pendingReviewCardIds: pendingReviewCardIds
        )
    }

    mutating func failReviewSubmission(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        message: String,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> ReviewQueuePublishedState {
        var pendingReviewCardIds = publishedState.pendingReviewCardIds
        guard self.ownsReviewSubmission(request) else { return publishedState }
        pendingReviewCardIds.remove(request.cardId)
        if self.isStaleReviewSubmissionSession(
            publishedState: publishedState,
            request: request,
            validationContext: validationContext
        ) {
            return self.completeStaleReviewSubmission(publishedState: publishedState, request: request)
        }

        let rollbackCard = validationContext.flatMap { context in
            self.validReviewSubmissionRollbackCard(
                request: request,
                currentWorkspaceId: context.currentWorkspaceId,
                selectedReviewFilter: request.reviewContext.selectedReviewFilter,
                cards: context.cards,
                decks: context.decks,
                pendingReviewCardIds: pendingReviewCardIds,
                now: context.now
            )
        }
        return self.failReviewSubmission(
            publishedState: publishedState, cardId: request.cardId, transitionId: request.id,
            message: message, eligibleRollbackCard: rollbackCard
        )
    }

    mutating func failReviewSubmission(
        publishedState: ReviewQueuePublishedState,
        cardId: String,
        transitionId: String,
        message: String,
        eligibleRollbackCard: Card?,
        restorePresentation: Bool = true
    ) -> ReviewQueuePublishedState {
        if let pendingId = self.state.pendingReviewTransitions[cardId]?.id, pendingId != transitionId {
            return publishedState
        }
        self.state.pendingReviewTransitions[cardId] = nil
        var pendingReviewCardIds = publishedState.pendingReviewCardIds
        pendingReviewCardIds.remove(cardId)
        let retained = publishedState.presentedReviewCard.flatMap { $0.cardId == cardId ? nil : $0 }
        var nextReviewQueue = publishedState.reviewQueue.filter { $0.cardId != cardId }
        if let eligibleRollbackCard, !restorePresentation {
            nextReviewQueue.append(eligibleRollbackCard)
        } else if eligibleRollbackCard != nil, let retained {
            let nextCard = nextReviewQueue.first { $0.cardId == retained.cardId } ?? retained
            nextReviewQueue.removeAll { $0.cardId == nextCard.cardId }
            let firstVisible = nextReviewQueue.firstIndex { !pendingReviewCardIds.contains($0.cardId) }
            nextReviewQueue.insert(nextCard, at: firstVisible ?? nextReviewQueue.endIndex)
        }
        let presentedReviewCard = self.resolvePresentedReviewCard(
            reviewQueue: nextReviewQueue,
            pendingReviewCardIds: pendingReviewCardIds,
            preferredPresentedReviewCard: restorePresentation ? (eligibleRollbackCard ?? retained) : retained
        )
        return ReviewQueuePublishedState(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            reviewQueue: nextReviewQueue,
            presentedReviewCard: presentedReviewCard,
            reviewCounts: publishedState.reviewCounts,
            isReviewHeadLoading: publishedState.isReviewHeadLoading,
            isReviewCountsLoading: publishedState.isReviewCountsLoading,
            isReviewQueueChunkLoading: publishedState.isReviewQueueChunkLoading,
            pendingReviewCardIds: pendingReviewCardIds,
            reviewSubmissionFailure: ReviewSubmissionFailure(
                id: transitionId,
                message: message
            )
        )
    }

    private func makeReviewSubmissionSessionSignature(
        publishedState: ReviewQueuePublishedState,
        submittedCardId: String,
        schedulerSettings: WorkspaceSchedulerSettings?
    ) -> ReviewSessionSignature {
        var pendingReviewCardIds = publishedState.pendingReviewCardIds
        pendingReviewCardIds.insert(submittedCardId)
        let postSubmissionState = ReviewQueuePublishedState(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            reviewQueue: publishedState.reviewQueue,
            presentedReviewCard: self.resolvePresentedReviewCard(
                reviewQueue: publishedState.reviewQueue,
                pendingReviewCardIds: pendingReviewCardIds,
                preferredPresentedReviewCard: publishedState.presentedReviewCard
            ),
            reviewCounts: publishedState.reviewCounts,
            isReviewHeadLoading: publishedState.isReviewHeadLoading,
            isReviewCountsLoading: publishedState.isReviewCountsLoading,
            isReviewQueueChunkLoading: publishedState.isReviewQueueChunkLoading,
            pendingReviewCardIds: pendingReviewCardIds,
            reviewSubmissionFailure: publishedState.reviewSubmissionFailure
        )

        return makeReviewSessionSignature(
            selectedReviewFilter: postSubmissionState.selectedReviewFilter,
            reviewQueue: self.effectiveReviewQueue(publishedState: postSubmissionState),
            schedulerSettings: schedulerSettings,
            seedQueueSize: self.reviewSeedQueueSize
        )
    }

    /**
     Only a workspace, filter, resolved filter, or scheduler settings change counts. A queue that only
     reordered or gained cards, such as an `Again` card becoming due, does not: treating it as one reloads
     Review and replaces the shown card before it is rated (a blink).
     See docs/fsrs-scheduling-logic.md#non-blocking-review.
     */
    private func didReviewSubmissionContextChange(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        if let sessionId = request.sessionId, sessionId != self.state.sessionId {
            return true
        }
        if let validationContext, request.workspaceId != validationContext.currentWorkspaceId {
            return true
        }
        guard request.reviewContext.selectedReviewFilter == publishedState.selectedReviewFilter,
              request.reviewSessionSignature.selectedReviewFilter == publishedState.selectedReviewFilter else {
            return true
        }
        guard let validationContext else {
            return false
        }

        let currentSchedulerSettingsUpdatedAt = validationContext.schedulerSettings?.updatedAt ?? "no-scheduler-settings"
        guard request.reviewSessionSignature.schedulerSettingsUpdatedAt == currentSchedulerSettingsUpdatedAt else {
            return true
        }
        let currentReviewContext = validationContext.resolvedQuery.map {
            ReviewSubmissionContext(selectedReviewFilter: $0.reviewFilter, reviewQueryDefinition: $0.queryDefinition)
        } ?? makeReviewSubmissionContext(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            decks: validationContext.decks,
            cards: validationContext.cards
        )
        // Callers resolve tag names in different orders and letter cases (card order here, SQL order on the
        // watch), and the review filter ignores both, so only the set of tag keys counts.
        return makeTagOrderIndependentReviewSubmissionContext(context: currentReviewContext)
            != makeTagOrderIndependentReviewSubmissionContext(context: request.reviewContext)
    }

    private func isStaleReviewSubmissionSession(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        if self.didReviewSubmissionContextChange(
            publishedState: publishedState,
            request: request,
            validationContext: validationContext
        ) {
            return true
        }
        return self.reviewSubmissionSeedQueueMatchesCurrentState(
            publishedState: publishedState,
            request: request,
            validationContext: validationContext
        ) == false
    }

    private func reviewSubmissionSeedQueueMatchesCurrentState(
        publishedState: ReviewQueuePublishedState,
        request: ReviewSubmissionRequest,
        validationContext: ReviewSubmissionRollbackValidationContext?
    ) -> Bool {
        let currentSeedQueue = makeReviewSessionSignature(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            reviewQueue: self.effectiveReviewQueue(publishedState: publishedState),
            schedulerSettings: validationContext?.schedulerSettings,
            seedQueueSize: self.reviewSeedQueueSize
        ).seedQueue
        let comparableRequestSeedQueue = self.makeComparableReviewSubmissionSeedQueue(
            request: request,
            pendingReviewCardIds: publishedState.pendingReviewCardIds
        )
        guard comparableRequestSeedQueue.isEmpty == false else {
            return currentSeedQueue.isEmpty
        }
        return currentSeedQueue.starts(with: comparableRequestSeedQueue)
    }

    private func makeComparableReviewSubmissionSeedQueue(
        request: ReviewSubmissionRequest,
        pendingReviewCardIds: Set<String>
    ) -> [ReviewSessionCardSignature] {
        var ignoredPendingCardIds: Set<String> = pendingReviewCardIds
        ignoredPendingCardIds.remove(request.cardId)
        guard ignoredPendingCardIds.isEmpty == false else {
            return request.reviewSessionSignature.seedQueue
        }

        return request.reviewSessionSignature.seedQueue.filter { cardSignature in
            ignoredPendingCardIds.contains(cardSignature.cardId) == false
        }
    }

    private func makeStaleReviewSubmissionState(
        publishedState: ReviewQueuePublishedState,
        pendingReviewCardIds: Set<String>
    ) -> ReviewQueuePublishedState {
        ReviewQueuePublishedState(
            selectedReviewFilter: publishedState.selectedReviewFilter,
            reviewQueue: publishedState.reviewQueue,
            presentedReviewCard: publishedState.presentedReviewCard,
            reviewCounts: publishedState.reviewCounts,
            isReviewHeadLoading: publishedState.isReviewHeadLoading,
            isReviewCountsLoading: publishedState.isReviewCountsLoading,
            isReviewQueueChunkLoading: publishedState.isReviewQueueChunkLoading,
            pendingReviewCardIds: pendingReviewCardIds,
            reviewSubmissionFailure: publishedState.reviewSubmissionFailure
        )
    }

    private func validReviewSubmissionRollbackCard(
        request: ReviewSubmissionRequest,
        currentWorkspaceId: String,
        selectedReviewFilter: ReviewFilter,
        cards: [Card],
        decks: [Deck],
        pendingReviewCardIds: Set<String>,
        now: Date
    ) -> Card? {
        guard request.workspaceId == currentWorkspaceId else {
            return nil
        }
        guard pendingReviewCardIds.contains(request.cardId) == false else {
            return nil
        }
        guard let currentCard = cards.first(where: { card in
            card.cardId == request.cardId && card.workspaceId == currentWorkspaceId
        }) else {
            return nil
        }
        guard currentCard.isReviewable else {
            return nil
        }
        guard cardsMatchingReviewFilter(
            reviewFilter: selectedReviewFilter,
            decks: decks,
            cards: cards
        ).contains(where: { card in
            card.cardId == currentCard.cardId && card.workspaceId == currentWorkspaceId
        }) else {
            return nil
        }
        guard isActiveReviewOrderBucket(bucket: makeReviewOrderRank(card: currentCard, now: now).bucket) else {
            return nil
        }

        return currentCard
    }
}

private func makeTagOrderIndependentReviewSubmissionContext(context: ReviewSubmissionContext) -> ReviewSubmissionContext {
    // The review filter matches tags by `normalizeTagKey`. Scalar-exact deduplication and scalar order keep
    // NFC and NFD spellings distinct, as the byte-exact card_tags lookup does.
    func sortedTagKeys(tagNames: [String]) -> [String] {
        var seenTagKeyScalars = Set<[Unicode.Scalar]>()
        return tagNames.map(normalizeTagKey).filter { tagKey in
            seenTagKeyScalars.insert(Array(tagKey.unicodeScalars)).inserted
        }.sorted { leftTagKey, rightTagKey in
            leftTagKey.unicodeScalars.lexicographicallyPrecedes(rightTagKey.unicodeScalars)
        }
    }

    let selectedReviewFilter: ReviewFilter
    switch context.selectedReviewFilter {
    case .allCards, .deck, .catalogImport:
        selectedReviewFilter = context.selectedReviewFilter
    case .tags(let tags):
        selectedReviewFilter = .tags(tags: sortedTagKeys(tagNames: tags))
    }

    switch context.reviewQueryDefinition {
    case .allCards, .catalogImport:
        return ReviewSubmissionContext(
            selectedReviewFilter: selectedReviewFilter,
            reviewQueryDefinition: context.reviewQueryDefinition
        )
    case .deck(let filterDefinition):
        return ReviewSubmissionContext(
            selectedReviewFilter: selectedReviewFilter,
            reviewQueryDefinition: .deck(
                filterDefinition: DeckFilterDefinition(
                    version: filterDefinition.version,
                    tags: sortedTagKeys(tagNames: filterDefinition.tags)
                )
            )
        )
    case .tag(let names), .studyTags(let names):
        return ReviewSubmissionContext(
            selectedReviewFilter: selectedReviewFilter,
            reviewQueryDefinition: .tag(exactTagNames: sortedTagKeys(tagNames: names))
        )
    }
}
