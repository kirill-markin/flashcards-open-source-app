import SwiftUI

struct PreparedReviewRevealState {
    let id: String
    let card: Card
    let frontContent: ReviewRenderedContent
    let backContent: ReviewRenderedContent
    let frontSpeakableText: String
    let backSpeakableText: String
    let reviewAnswerGridOptions: ReviewAnswerGridOptions?
    let reviewAnswerOptionsErrorMessage: String?
}

struct PreparedReviewRevealStatePreparation {
    let state: PreparedReviewRevealState
    let technicalError: Error?
}

enum ReviewRevealPolicy: Hashable, Sendable {
    case review(WorkspaceSchedulerSettings?)
    case practice(PracticeSession.Delays)

    func stateId(card: Card) -> String {
        let version = "\(card.workspaceId)|\(card.cardId)|\(card.updatedAt)|\(card.lastOperationId)"
        switch self {
        case .review(let settings):
            // Local grades and Undo preserve the content revision.
            let schedule = "\(card.reps)|\(card.fsrsLastReviewedAt ?? "")|\(card.dueAt ?? "")"
            return "\(version)|review|\(schedule)|\(settings?.updatedAt ?? "no-scheduler-settings")"
        case .practice(let delays):
            let seconds = ReviewRating.allCases.map { String(delays.seconds(for: .grade($0))) }
            return "\(version)|practice|\(seconds.joined(separator: ","))"
        }
    }

    func options(card: Card, now: Date) throws -> ReviewAnswerGridOptions {
        switch self {
        case .review(let settings):
            guard let settings else { throw ReviewViewError.schedulerSettingsUnavailable }
            return try ReviewAnswerGridOptions(options: makeReviewAnswerOptions(card: card, schedulerSettings: settings, now: now))
        case .practice(let delays):
            return try ReviewAnswerGridOptions(options: ReviewRating.allCases.map { rating in
                let seconds = delays.seconds(for: .grade(rating))
                let interval = Duration.seconds(seconds).formatted(.units(allowed: [.minutes, .seconds], width: .wide))
                return ReviewAnswerOption(
                    rating: rating,
                    intervalDescription: String(
                        format: String(localized: "in %@", table: "ReviewCards"), locale: Locale.current, interval
                    )
                )
            })
        }
    }
}

// Parsed Markdown is transferred once to the main actor, never shared across actors.
@concurrent
func prepareReviewReveals(
    cards: [Card], policy: ReviewRevealPolicy, now: Date
) async -> sending [PreparedReviewRevealStatePreparation] {
    var prepared: [PreparedReviewRevealStatePreparation] = []
    for card in cards {
        if Task.isCancelled { break }
        let id = policy.stateId(card: card)
        if prepared.contains(where: { $0.state.id == id }) { continue }
        let options: ReviewAnswerGridOptions?
        let technicalError: Error?
        do {
            options = try policy.options(card: card, now: now)
            technicalError = nil
        } catch {
            options = nil
            technicalError = error
        }
        prepared.append(PreparedReviewRevealStatePreparation(
            state: PreparedReviewRevealState(
                id: id, card: card,
                frontContent: makePreparedReviewContent(text: card.frontText),
                backContent: makePreparedReviewContent(text: card.backText.isEmpty ? emptyBackTextPlaceholder : card.backText),
                frontSpeakableText: makeReviewSpeakableText(text: card.frontText),
                backSpeakableText: makeReviewSpeakableText(text: card.backText),
                reviewAnswerGridOptions: options,
                reviewAnswerOptionsErrorMessage: technicalError == nil ? nil : localizedReviewActionUnavailableMessage()
            ),
            technicalError: technicalError
        ))
    }
    return prepared
}

@MainActor
@Observable
final class ReviewPreparedWindow {
    let images = ReviewPreparedImageCache()
    private var scope: ReviewStudyScope?
    private var mediaIds: [String] = []
    private var prepared: [PreparedReviewRevealStatePreparation] = []
    @ObservationIgnored private var request: [String] = []
    @ObservationIgnored private var task: Task<Void, Never>?

    func clear() {
        self.task?.cancel()
        self.images.cancelPendingImages()
        self.task = nil
        self.request = []
        self.mediaIds = []
        self.prepared = []
        self.images.releaseImagesOutside(sides: [])
        self.scope = nil
    }

    func mediaPriorityIds(scope: ReviewStudyScope?) -> [String] {
        self.scope == scope ? self.mediaIds : []
    }

    func state(id: String, scope: ReviewStudyScope?) -> PreparedReviewRevealState? {
        guard self.scope == scope else { return nil }
        return self.prepared.first { $0.state.id == id }?.state
    }

    func prepareMissing(
        cards: [Card], policy: ReviewRevealPolicy, scope: ReviewStudyScope
    ) async -> [PreparedReviewRevealStatePreparation] {
        let missing = cards.filter { self.state(id: policy.stateId(card: $0), scope: scope) == nil }
        guard !missing.isEmpty else { return [] }
        return await prepareReviewReveals(cards: missing, policy: policy, now: Date())
    }

    func prepare(
        cards: [Card], policy: ReviewRevealPolicy, scope: ReviewStudyScope, store: FlashcardsStore,
        seed: [PreparedReviewRevealStatePreparation]
    ) {
        if self.scope != scope {
            self.clear()
            self.scope = scope
        }
        let ids = cards.map(policy.stateId)
        guard ids != self.request || !seed.isEmpty else { return }
        self.request = ids
        self.task?.cancel()
        self.images.cancelPendingImages()
        let cached = seed + self.prepared + store.preparedReviewHead
        self.prepared = ids.compactMap { id in cached.first { $0.state.id == id } }
        self.task = Task { @MainActor in
            let head = Array(cards.prefix(2))
            let loaded = await self.prepareMissing(cards: head, policy: policy, scope: scope)
            guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
            if !loaded.isEmpty { self.prepared += loaded }
            if let id = ids.first, let error = self.prepared.first(where: { $0.state.id == id })?.technicalError {
                store.presentTechnicalError(error)
            }

            self.warmImages(cards: head, policy: policy, scope: scope, store: store)
            let tail = await self.prepareMissing(cards: Array(cards.dropFirst(2)), policy: policy, scope: scope)
            guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
            if !tail.isEmpty { self.prepared += tail }
        }
    }

    private func warmImages(
        cards: [Card], policy: ReviewRevealPolicy, scope: ReviewStudyScope, store: FlashcardsStore
    ) {
        guard !Task.isCancelled, store.reviewStudyScope == scope else { return }
        var sides: [ReviewImagePreparationSide] = []
        for card in cards {
            guard let state = self.state(id: policy.stateId(card: card), scope: scope) else { continue }
            sides.append(ReviewImagePreparationSide(cardId: card.cardId, content: state.frontContent))
            sides.append(ReviewImagePreparationSide(cardId: card.cardId, content: state.backContent))
        }
        self.images.retainPreparedImages(for: sides)
        self.images.releaseImagesOutside(sides: sides)
        self.mediaIds = self.images.prepareReviewImages(for: sides, store: store)
    }
}

private func localizedReviewActionUnavailableMessage() -> String {
    String(localized: "Review actions are unavailable. Try again later.", table: "ReviewCards")
}

struct ReviewAnswerGridOptions {
    let easy: ReviewAnswerOption
    let good: ReviewAnswerOption
    let hard: ReviewAnswerOption
    let again: ReviewAnswerOption

    init(options: [ReviewAnswerOption]) throws {
        guard let easyOption = options.first(where: { option in
            option.rating == .easy
        }) else {
            throw ReviewViewError.missingReviewAnswerOption(.easy)
        }
        guard let goodOption = options.first(where: { option in
            option.rating == .good
        }) else {
            throw ReviewViewError.missingReviewAnswerOption(.good)
        }
        guard let hardOption = options.first(where: { option in
            option.rating == .hard
        }) else {
            throw ReviewViewError.missingReviewAnswerOption(.hard)
        }
        guard let againOption = options.first(where: { option in
            option.rating == .again
        }) else {
            throw ReviewViewError.missingReviewAnswerOption(.again)
        }

        self.easy = easyOption
        self.good = goodOption
        self.hard = hardOption
        self.again = againOption
    }
}

enum ReviewViewError: LocalizedError {
    case schedulerSettingsUnavailable
    case missingReviewAnswerOption(ReviewRating)

    var errorDescription: String? {
        switch self {
        case .schedulerSettingsUnavailable:
            return "Scheduler settings are unavailable"
        case .missingReviewAnswerOption(let rating):
            return "Missing review answer option for \(rating.title)"
        }
    }
}
