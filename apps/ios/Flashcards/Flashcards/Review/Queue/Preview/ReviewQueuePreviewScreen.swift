import SwiftUI

private let reviewCardsStringsTableName: String = "ReviewCards"

private let reviewQueuePreviewPageSize = 50

private struct ReviewQueuePreviewSource: Hashable {
    let scope: ReviewStudyScope?
    let query: ResolvedReviewQuery?
    let sourceVersion: Int
    let localReadVersion: Int
    let scheduleVersion: Int
    let dueCutoff: Date?
    let pendingCardIds: Set<String>
    let practiceSessionId: String?
    let restoredOperationId: UUID?
    let currentCardId: String?
    let preparedCardId: String?
}

private enum ReviewQueuePreviewCursor {
    case review(ReviewTimelineCursor, pinnedCardIds: Set<String>, hasSeparator: Bool)
    case practice(PracticeSession.PreviewCursor)
}

private struct ReviewQueuePreviewLoadRequest: Equatable {
    let source: ReviewQueuePreviewSource
    let token: UUID?
}

struct ReviewQueuePreviewScreen: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(FlashcardsStore.self) private var store
    @Environment(ReviewScreenModel.self) private var reviewScreen

    let title: String
    let mode: AnalyticsReviewMode
    let availableTagSuggestions: [TagSuggestion]
    let onEditWithAI: (AIChatCardReference) -> Void

    @State private var items: [ReviewQueuePreviewItem] = []
    @State private var loadedSource: ReviewQueuePreviewSource?
    @State private var next: ReviewQueuePreviewCursor?
    @State private var errorMessage: String?
    @State private var loadToken: UUID? = UUID()
    @State private var visibleItemId: String?
    @State private var editedCard: Card?
    @State private var aiHandoff: AIChatCardReference?

    private var source: ReviewQueuePreviewSource {
        let session = self.mode == .practice ? self.reviewScreen.currentPracticeSession(in: self.store) : nil
        let queue = self.mode == .review ? self.store.effectiveReviewQueue : []
        return ReviewQueuePreviewSource(
            scope: self.store.reviewStudyScope,
            query: self.store.reviewRuntime.state.resolvedReviewQuery,
            sourceVersion: self.store.reviewRuntime.currentReviewSourceVersion(),
            localReadVersion: self.store.localReadVersion,
            scheduleVersion: self.store.reviewScheduleVersion,
            dueCutoff: self.mode == .review ? self.store.appliedReviewDueCutoff : nil,
            pendingCardIds: self.mode == .review ? self.store.pendingReviewCardIds : [],
            practiceSessionId: session?.sessionId,
            restoredOperationId: self.store.restoredReviewCard?.operationId,
            currentCardId: currentReviewCard(reviewQueue: queue)?.cardId ?? session?.current?.card.cardId,
            preparedCardId: nextReviewCard(reviewQueue: queue)?.cardId
        )
    }

    var body: some View {
        let source = self.source
        let request = ReviewQueuePreviewLoadRequest(source: source, token: self.loadToken)
        let isRefreshing = source != self.loadedSource
        let keepsVisibleItems = source.scope == self.loadedSource?.scope && !self.items.isEmpty
        ScrollView {
            if (isRefreshing && !keepsVisibleItems) || (self.loadToken != nil && self.items.isEmpty) {
                VStack {
                    ProgressView()
                        .controlSize(.large)
                        .padding(.bottom, 12)
                    Text(String(localized: "Loading queue", table: reviewCardsStringsTableName))
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 120)
            } else if self.items.isEmpty && self.errorMessage == nil {
                ContentUnavailableView(
                    String(localized: "No Matching Cards", table: reviewCardsStringsTableName),
                    systemImage: "tray",
                    description: Text(String(localized: "This review filter does not include any cards yet.", table: reviewCardsStringsTableName))
                )
                .padding(.top, 120)
            } else {
                ReadableContentLayout(
                    maxWidth: flashcardsReadableContentMaxWidth,
                    horizontalPadding: 20
                ) {
                    LazyVStack(alignment: .leading, spacing: 12) {
                        if let errorMessage = self.errorMessage {
                            ReviewQueuePreviewErrorCard(
                                message: errorMessage,
                                onRetry: {
                                    self.retryLoad()
                                },
                                onClose: {
                                    self.dismiss()
                                }
                            )
                        }

                        ForEach(self.items) { item in
                            switch item {
                            case .separator:
                                ReviewQueueSectionSeparator()
                            case .card(let card, let isCurrent):
                                let row = ReviewQueuePreviewCardRow(card: card, isCurrent: isCurrent, mode: self.mode)
                                Button {
                                    self.openEditor(cardId: card.cardId)
                                } label: {
                                    row
                                }
                                .buttonStyle(.plain)
                                .accessibilityLabel(self.editorAccessibilityLabel(card: card))
                                .accessibilityValue(row.accessibilityMetadata)
                                .accessibilityIdentifier("review.queue.card.\(card.cardId)")
                            }
                        }

                        if !isRefreshing && self.next != nil && self.errorMessage == nil {
                            HStack {
                                Spacer()
                                ProgressView()
                                    .controlSize(.small)
                                Spacer()
                            }
                            .padding(.vertical, 8)
                            .onAppear { self.loadToken = UUID() }
                            .id(self.items.count)
                        }
                    }
                    .scrollTargetLayout()
                }
                .padding(.vertical, 20)
            }
        }
        .scrollPosition(id: self.$visibleItemId)
        .background(.thinMaterial)
        .navigationTitle(title)
        .navigationBarTitleDisplayMode(.inline)
        .sheet(item: self.$editedCard, onDismiss: self.editorDidDismiss) { card in
            ReviewCardEditor(
                card: card,
                scope: self.store.reviewStudyScope,
                availableTagSuggestions: self.availableTagSuggestions,
                onEditWithAI: { self.aiHandoff = $0 }
            )
        }
        .task(id: request) {
            guard request.token != nil || source != self.loadedSource else { return }
            if self.mode == .practice, self.reviewScreen.currentPracticeSession(in: self.store) == nil {
                self.reviewScreen.preparePractice(in: self.store)
                guard self.source == source else { return }
            }
            await self.loadPage(source: source)
        }
    }

    private func loadPage(source: ReviewQueuePreviewSource) async {
        do {
            guard let scope = source.scope, let query = source.query, scope.filter == query.reviewFilter else {
                throw LocalStoreError.uninitialized("Review queue is unavailable")
            }
            let refreshing = self.loadedSource != source
            let minimumCount = refreshing && self.loadedSource?.scope == source.scope ? self.items.count : 0
            var items: [ReviewQueuePreviewItem] = refreshing ? [] : self.items
            var next = refreshing ? nil : self.next
            let previousCount = items.count
            repeat {
                let visible: [ReviewQueuePreviewItem]
                switch self.mode {
                case .review:
                    (visible, next) = try await loadReviewPreviewPage(
                        scope: scope, query: query.queryDefinition, source: source, after: next
                    )
                case .practice:
                    let result = try await self.loadPracticePage(scope: scope, after: next)
                    visible = result.page.cards.map { .card($0, isCurrent: $0.cardId == source.currentCardId) }
                    next = result.next.map(ReviewQueuePreviewCursor.practice)
                }
                try Task.checkCancellation()
                guard self.source == source else { throw CancellationError() }
                items.append(contentsOf: visible)
            } while items.count < minimumCount && next != nil

            self.items = items
            self.next = next
            self.loadedSource = source
            self.errorMessage = nil
            self.loadToken = items.count == previousCount && next != nil ? UUID() : nil
        } catch is CancellationError {
            if !Task.isCancelled { self.retryLoad() }
        } catch {
            guard !Task.isCancelled, self.source == source else { return }
            if self.loadedSource?.scope != source.scope {
                self.items = []
                self.next = nil
            }
            trackReviewActionFailure(.openQueue(mode: self.mode), error: error)
            self.loadedSource = source
            self.errorMessage = Flashcards.errorMessage(error: error)
            self.loadToken = nil
        }
    }

    private func loadPracticePage(
        scope: ReviewStudyScope, after previous: ReviewQueuePreviewCursor?
    ) async throws -> (page: ReviewTimelinePage, next: PracticeSession.PreviewCursor?) {
        guard let session = self.reviewScreen.currentPracticeSession(in: self.store) else {
            throw LocalStoreError.uninitialized("Practice queue is unavailable")
        }
        var result: PracticeSession.PreviewResult?
        if case .practice(let cursor) = previous {
            result = session.preview(batch: cursor)
        } else {
            let page = try await session.loadPage(databaseURL: scope.databaseURL, limit: reviewQueuePreviewPageSize)
            result = self.reviewScreen.currentPracticeSession(in: self.store)?.preview(page: page, now: Date())
        }
        while case .scanning(let cursor) = result {
            try Task.checkCancellation()
            guard let current = self.reviewScreen.currentPracticeSession(in: self.store) else { throw CancellationError() }
            let batch = try await current.loadPreviewBatch(databaseURL: scope.databaseURL, after: cursor)
            result = self.reviewScreen.currentPracticeSession(in: self.store)?.preview(batch: batch)
        }
        guard case .page(let page, let next) = result else { throw CancellationError() }
        return (page, next)
    }

    private func retryLoad() {
        self.loadedSource = nil
        self.loadToken = UUID()
    }

    private func openEditor(cardId: String) {
        do {
            let context = try requireLocalMutationContext(database: self.store.database, workspace: self.store.workspace)
            self.editedCard = try context.database.loadActiveCard(workspaceId: context.workspaceId, cardId: cardId)
        } catch {
            self.store.presentTechnicalError(error)
        }
    }

    private func editorAccessibilityLabel(card: Card) -> String {
        let text = makeReviewPreviewText(text: card.frontText).text
        return text.isEmpty ? String(localized: "Edit card", table: reviewCardsStringsTableName) : text
    }

    private func editorDidDismiss() {
        reviewCardEditorDidDismiss()
        if let card = self.aiHandoff {
            self.aiHandoff = nil
            self.onEditWithAI(card)
        }
    }
}

@concurrent
private func loadReviewPreviewPage(
    scope: ReviewStudyScope, query: ReviewQueryDefinition, source: ReviewQueuePreviewSource,
    after previous: ReviewQueuePreviewCursor?
) async throws -> (items: [ReviewQueuePreviewItem], next: ReviewQueuePreviewCursor?) {
    try Task.checkCancellation()
    let database = try LocalDatabase(readOnlyDatabaseURL: scope.databaseURL)
    let result = try database.core.inReadTransaction {
        let settings = try database.workspaceSettingsStore.loadCloudSettings()
        guard settings.installationId == scope.installationId, settings.linkedUserId == scope.userId,
              try database.workspaceSettingsStore.loadWorkspace().workspaceId == scope.workspaceId else {
            throw LocalStoreError.validation("Review owner changed for workspace \(scope.workspaceId)")
        }
        let now = Date()
        let cursor: ReviewTimelineCursor?
        let pinnedCardIds: Set<String>
        var hasSeparator: Bool
        var items: [ReviewQueuePreviewItem] = []
        if case .review(let timeline, let pins, let separated) = previous {
            cursor = timeline
            pinnedCardIds = pins
            hasSeparator = separated
        } else {
            cursor = nil
            hasSeparator = false
            let ids = [source.currentCardId, source.preparedCardId].compactMap { $0 }
            var pins = try database.loadEligibleReviewCards(
                workspaceId: scope.workspaceId, cardIds: Set(ids).subtracting(source.pendingCardIds),
                reviewQueryDefinition: query, now: now
            )
            if let operationId = source.restoredOperationId, let id = source.currentCardId,
               !source.pendingCardIds.contains(id) {
                pins[id] = try database.loadRestoredReviewCard(
                    workspaceId: scope.workspaceId, cardId: id, filter: scope.filter, operationId: operationId, now: now
                )
            }
            pinnedCardIds = Set(pins.keys)
            items = ids.compactMap { pins[$0] }.map { .card($0, isCurrent: $0.cardId == source.currentCardId) }
        }
        let result = try database.loadReviewTimelinePage(
            workspaceId: scope.workspaceId, reviewQueryDefinition: query, now: now,
            limit: reviewQueuePreviewPageSize - items.count, sourceVersion: source.sourceVersion, after: cursor
        )
        let cutoffMillis = epochMillis(date: cursor?.evaluatedAt ?? now)
        let excluded = source.pendingCardIds.union(pinnedCardIds)
        for card in result.page.cards where !excluded.contains(card.cardId) {
            if !hasSeparator, let dueAt = card.dueAt,
               parseStrictIsoTimestampEpochMillis(value: dueAt).map({ $0 <= cutoffMillis }) != true {
                items.append(.separator)
                hasSeparator = true
            }
            items.append(.card(card, isCurrent: false))
        }
        let next = result.next.map {
            ReviewQueuePreviewCursor.review($0, pinnedCardIds: pinnedCardIds, hasSeparator: hasSeparator)
        }
        return (items, next)
    }
    try database.close()
    return result
}

private enum ReviewQueuePreviewItem: Identifiable, Hashable {
    case card(Card, isCurrent: Bool)
    case separator

    var id: String {
        switch self {
        case .card(let card, _):
            return card.cardId
        case .separator:
            return "review-queue-separator"
        }
    }
}

private struct ReviewQueuePreviewErrorCard: View {
    let message: String
    let onRetry: () -> Void
    let onClose: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(String(localized: "Queue couldn't be loaded", table: reviewCardsStringsTableName))
                .font(.headline)

            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)

            HStack(spacing: 12) {
                Button(String(localized: "Retry", table: reviewCardsStringsTableName)) {
                    self.onRetry()
                }

                Button(String(localized: "Close", table: reviewCardsStringsTableName)) {
                    self.onClose()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    }
}

private struct ReviewQueuePreviewCardRow: View {
    let card: Card
    let isCurrent: Bool
    let mode: AnalyticsReviewMode

    private var currentLabel: String {
        String(localized: "Current", table: reviewCardsStringsTableName)
    }

    private var tagsLabel: String {
        self.card.tags.isEmpty ? localizedNoTagsLabel() : formatTags(tags: self.card.tags)
    }

    var accessibilityMetadata: String {
        var values: [String] = []
        if self.isCurrent { values.append(self.currentLabel) }
        if self.mode == .review { values.append(localizedDueDateLabel(value: self.card.dueAt)) }
        values.append(self.tagsLabel)
        return values.joined(separator: ", ")
    }

    var body: some View {
        let frontPreview = makeReviewPreviewText(text: card.frontText)
        VStack(alignment: .leading, spacing: 12) {
            HStack(alignment: .top, spacing: 12) {
                MathContentText(text: frontPreview.text, textStyle: .headline, weight: .semibold, parsedBlocks: frontPreview.mathBlocks)
                    .frame(maxWidth: .infinity, alignment: .leading)

                if isCurrent {
                    Text(self.currentLabel)
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(.tint)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 4)
                        .background(
                            Capsule(style: .continuous)
                                .fill(.dimAccent)
                        )
                }
            }

            HStack(spacing: 12) {
                if self.mode == .review {
                    Label(localizedDueDateLabel(value: card.dueAt), systemImage: "clock")
                }
                Label(self.tagsLabel, systemImage: "tag")
            }
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 20, style: .continuous)
                .stroke(
                    .tint.opacity(isCurrent ? 0.35 : 0),
                    lineWidth: 1
                )
        }
        .contentShape(.interaction, .rect(cornerRadius: 20))
    }
}

private struct ReviewQueueSectionSeparator: View {
    var body: some View {
        HStack(spacing: 12) {
            Rectangle()
                .fill(Color.secondary.opacity(0.35))
                .frame(height: 1)

            Text(String(localized: "Later", table: reviewCardsStringsTableName))
                .font(.caption.weight(.semibold))
                .foregroundStyle(.secondary)

            Rectangle()
                .fill(Color.secondary.opacity(0.35))
                .frame(height: 1)
        }
        .padding(.vertical, 8)
    }
}

private func localizedDueDateLabel(value: String?) -> String {
    guard let value else {
        return String(localized: "New", table: reviewCardsStringsTableName)
    }

    guard let date = parseIsoTimestamp(value: value) else {
        return value
    }

    return date.formatted(date: .abbreviated, time: .shortened)
}
