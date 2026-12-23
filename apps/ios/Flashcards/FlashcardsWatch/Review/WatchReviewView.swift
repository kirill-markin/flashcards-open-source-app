import SwiftUI

private let reviewCardsStringsTableName: String = "ReviewCards"

/// The signed-in screen: one Review session per appearance, so leaving `.ready` drops it with its cards.
struct WatchReviewView: View {
    let session: WatchSessionModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var model: WatchReviewModel?

    var body: some View {
        NavigationStack {
            Group {
                if let model = self.model {
                    WatchReviewSessionView(model: model, style: self.session.reviewStyle)
                } else {
                    ProgressView()
                }
            }
        }
        .onAppear {
            guard self.model == nil else {
                return
            }
            guard let database = self.session.database else {
                preconditionFailure("The watch session is ready only with an open local database")
            }
            let model = WatchReviewModel(
                session: self.session,
                databaseURL: database.databaseURL,
                reviewFilter: self.session.reviewFilter
            )
            model.start()
            self.model = model
        }
        .onDisappear {
            self.model?.stop()
            self.model = nil
        }
        .onChange(of: self.session.reviewFilter) { _, reviewFilter in
            self.model?.selectReviewFilter(reviewFilter: reviewFilter)
        }
        .onChange(of: self.session.reviewRefreshVersion) {
            self.model?.refreshKeepingShownCard()
        }
        .onChange(of: self.scenePhase) { _, newPhase in
            if newPhase == .active {
                self.model?.refreshKeepingShownCard()
            }
        }
    }
}

private struct WatchReviewSessionView: View {
    let model: WatchReviewModel
    let style: WatchReviewStyle?

    var body: some View {
        let accent = self.style?.accentColor ?? .defaultColor
        Group {
            if let card = self.model.presentedCard {
                WatchReviewCardView(
                    model: self.model,
                    card: card,
                    accent: accent,
                    accentTextColor: self.style?.accentTextColor ?? .automatic
                )
                // A new card starts at the top instead of the previous card's scroll position.
                .id(card.cardId)
            } else if case .failed(let message) = self.model.loadState {
                WatchReviewFailureView(
                    message: message,
                    submissionFailure: self.model.reviewState.reviewSubmissionFailure,
                    onRetry: self.model.retry
                )
            } else if self.model.isQueueExhausted {
                WatchReviewAllDoneView(
                    nextDueAt: self.model.nextDueAt,
                    submissionFailure: self.model.reviewState.reviewSubmissionFailure
                )
                .tint(accent.adjustedForContrast(against: AccountAccentColor(rgb: 0), minimumRatio: 3).color)
            } else {
                VStack(spacing: 8) {
                    WatchReviewSubmissionFailureText(failure: self.model.reviewState.reviewSubmissionFailure)
                        .multilineTextAlignment(.center)
                    ProgressView()
                }
            }
        }
    }
}

private struct WatchReviewCardView: View {
    private enum ScrollTarget: Hashable {
        case answer
    }

    let model: WatchReviewModel
    let card: Card
    let accent: AccountAccentColor
    let accentTextColor: AccountAccentTextColor

    var body: some View {
        let frontText = makeWatchReviewCardSideText(markdown: self.card.frontText)
        let backText = makeWatchReviewCardSideText(markdown: self.card.backText)

        ScrollViewReader { proxy in
            ScrollView {
                VStack(alignment: .leading, spacing: 8) {
                    WatchReviewSubmissionFailureText(failure: self.model.reviewState.reviewSubmissionFailure)
                    WatchReviewCardSideView(sideText: frontText, font: .headline)
                    if self.model.isAnswerRevealed {
                        Divider()
                        VStack(alignment: .leading, spacing: 8) {
                            WatchReviewCardSideView(sideText: backText, font: .body)
                        }
                        .id(ScrollTarget.answer)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
            .safeAreaBar(edge: .bottom, spacing: 4) {
                if self.model.isAnswerRevealed {
                    WatchReviewRatingButtons(onRate: self.model.rate)
                } else {
                    Button {
                        self.model.revealAnswer()
                    } label: {
                        Text(String(localized: "Show answer", table: reviewCardsStringsTableName))
                            .fontWeight(.semibold)
                            .foregroundStyle(self.accentTextColor.resolved(on: self.accent).color)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(self.accent.color)
                    .handGestureShortcut(.primaryAction)
                }
            }
            .onChange(of: self.model.isAnswerRevealed) { _, isAnswerRevealed in
                if isAnswerRevealed {
                    proxy.scrollTo(ScrollTarget.answer, anchor: .top)
                }
            }
        }
    }
}

private struct WatchReviewCardSideView: View {
    let sideText: WatchReviewCardSideText
    let font: Font

    var body: some View {
        if self.sideText.text.isEmpty == false {
            Text(self.sideText.text)
                .font(self.font)
                .multilineTextAlignment(self.sideText.isShortPlain ? .center : .leading)
                .frame(maxWidth: self.sideText.isShortPlain ? .infinity : nil)
        }
        if self.sideText.hasOmittedContent {
            Label(
                String(
                    localized: "watch.review.open_on_iphone",
                    table: watchStringsTableName,
                    comment: "Apple Watch note under a card side whose image or formula the watch cannot show"
                ),
                systemImage: "iphone"
            )
            .font(.footnote)
            .foregroundStyle(.secondary)
        }
    }
}

private struct WatchReviewRatingButtons: View {
    let onRate: (ReviewRating) -> Void

    var body: some View {
        Grid(horizontalSpacing: 4, verticalSpacing: 4) {
            GridRow {
                self.ratingButton(rating: .again)
                self.ratingButton(rating: .hard)
            }
            GridRow {
                self.ratingButton(rating: .good)
                self.ratingButton(rating: .easy)
            }
        }
        .buttonStyle(.plain)
    }

    private func ratingButton(rating: ReviewRating) -> some View {
        Button {
            self.onRate(rating)
        } label: {
            Text(localizedReviewRatingTitle(rating: rating))
                .font(.footnote.weight(.semibold))
                .lineLimit(1)
                .minimumScaleFactor(0.7)
                .padding(.horizontal, 4)
                .frame(maxWidth: .infinity, minHeight: 40)
                .background(.quaternary, in: Capsule())
                .contentShape(Rectangle())
        }
    }
}

/// A rating that was not saved; shown in every state, since its card may not come back.
private struct WatchReviewSubmissionFailureText: View {
    let failure: ReviewSubmissionFailure?

    var body: some View {
        if let failure = self.failure {
            Text(failure.message)
                .font(.footnote)
                .foregroundStyle(.red)
        }
    }
}

private struct WatchReviewAllDoneView: View {
    let nextDueAt: Date?
    let submissionFailure: ReviewSubmissionFailure?

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                WatchReviewSubmissionFailureText(failure: self.submissionFailure)
                    .multilineTextAlignment(.center)
                Image(systemName: "checkmark.circle")
                    .font(.title2)
                    .foregroundStyle(.tint)
                Text(String(
                    localized: "watch.review.all_done",
                    table: watchStringsTableName,
                    comment: "Apple Watch Review title when no card is due"
                ))
                .font(.headline)
                if let nextDueAt = self.nextDueAt {
                    Text(String(
                        localized: "watch.review.next_card_due \(nextDueAt.formatted(.relative(presentation: .named)))",
                        table: watchStringsTableName,
                        comment: "Apple Watch note with when the next card is due, for example: Next card in 5 minutes"
                    ))
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                }
            }
            .frame(maxWidth: .infinity)
        }
    }
}

private struct WatchReviewFailureView: View {
    let message: String
    let submissionFailure: ReviewSubmissionFailure?
    let onRetry: () -> Void

    var body: some View {
        ScrollView {
            VStack(spacing: 8) {
                WatchReviewSubmissionFailureText(failure: self.submissionFailure)
                    .multilineTextAlignment(.center)
                Text(self.message)
                    .font(.footnote)
                    .multilineTextAlignment(.center)
                Button(String(localized: "Retry", table: reviewCardsStringsTableName), action: self.onRetry)
            }
        }
    }
}
