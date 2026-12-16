import SwiftUI

private let reviewCardsStringsTableName = "ReviewCards"

extension AnalyticsReviewMode {
    var navigationTitle: String {
        switch self {
        case .review: String(localized: "Review", table: reviewCardsStringsTableName)
        case .practice: self.studyTitle
        }
    }

    var studyTitle: String {
        switch self {
        case .review: String(localized: "review.mode.review.title", defaultValue: "Review", table: reviewCardsStringsTableName)
        case .practice: String(localized: "Practice", table: reviewCardsStringsTableName)
        }
    }

    fileprivate var studyDescription: String {
        switch self {
        case .review:
            String(
                localized: "review.mode.review.description",
                defaultValue: "Your ratings determine when you’ll see each card again.",
                table: reviewCardsStringsTableName
            )
        case .practice:
            String(
                localized: "review.mode.practice.description",
                defaultValue: "Repeat the selected cards without changing their schedule. Cards may return early.",
                table: reviewCardsStringsTableName
            )
        }
    }
}

struct ReviewOptionsView: View {
    private enum Destination: Hashable {
        case queue, later, practice

        var action: AnalyticsReviewMenuAction {
            switch self {
            case .queue: .queue
            case .later: .settingsLater
            case .practice: .settingsPractice
            }
        }
    }

    @Environment(\.dismiss) private var dismiss
    @Environment(FlashcardsStore.self) private var store
    @Environment(AppNavigationModel.self) private var navigation
    @Environment(ReviewScreenModel.self) private var reviewScreen
    @State private var path: [Destination] = []
    @Binding var selectedMode: AnalyticsReviewMode
    let filterTitle: String
    let leaderboardTitle: String?
    let openLeaderboard: () -> Void
    let availableTagSuggestions: [TagSuggestion]

    static var title: String {
        String(localized: "review.options.title", defaultValue: "Study options", table: reviewCardsStringsTableName)
    }

    var body: some View {
        NavigationStack(path: self.$path) {
            Form {
                self.modeSection
                self.queueSection
                self.advancedSection
            }
            .navigationTitle(Self.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(action: self.close) {
                        Image(systemName: "xmark")
                    }
                    .accessibilityIdentifier(UITestIdentifier.reviewOptionsCloseButton)
                    .accessibilityLabel(String(
                        localized: "review.options.close.accessibility_label", defaultValue: "Close and use the selected mode",
                        table: reviewCardsStringsTableName
                    ))
                }
            }
            .navigationDestination(for: Destination.self) { destination in
                switch destination {
                case .queue:
                    ReviewQueuePreviewScreen(
                        title: self.filterTitle,
                        mode: self.selectedMode,
                        availableTagSuggestions: self.availableTagSuggestions,
                        onEditWithAI: { card in
                            self.dismiss()
                            self.navigation.openAICardHandoff(card: card)
                        }
                    )
                case .later: LaterSettingsView(hostTab: .review)
                case .practice: PracticeSettingsView(hostTab: .review)
                }
            }
        }
        .macModalSheetNavigation()
        .interactiveDismissDisabled()
        .technicalErrorSheet(store: self.store)
        .onChange(of: self.path) { previous, current in
            if let destination = current.last {
                Analytics.track(.reviewMenuAction(mode: self.selectedMode, action: destination.action))
                if destination == .queue {
                    Analytics.track(.reviewQueueOpened(mode: self.selectedMode))
                }
            } else if previous.last == .queue {
                Analytics.track(.reviewQueueClosed(mode: self.selectedMode))
            }
        }
        .onChange(of: self.store.reviewTiming) {
            self.reviewScreen.prepareMode(self.selectedMode, in: self.store)
        }
    }

    private var modeSection: some View {
        let title = String(localized: "review.mode.title", defaultValue: "Study mode", table: reviewCardsStringsTableName)

        return Section {
            Picker(
                title,
                selection: Binding(get: { self.selectedMode }, set: self.selectMode)
            ) {
                Text(AnalyticsReviewMode.review.studyTitle)
                    .accessibilityIdentifier(UITestIdentifier.reviewModeReview)
                    .tag(AnalyticsReviewMode.review)
                Text(AnalyticsReviewMode.practice.studyTitle)
                    .accessibilityIdentifier(UITestIdentifier.reviewModePractice)
                    .tag(AnalyticsReviewMode.practice)
            }
            .pickerStyle(.segmented)
            .labelsHidden()
        } header: {
            Text(title)
                .textCase(nil)
        } footer: {
            Text(self.selectedMode.studyDescription)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    private var queueSection: some View {
        Section {
            NavigationLink(value: Destination.queue) {
                Label(String(localized: "Queue", table: reviewCardsStringsTableName), systemImage: "list.bullet")
            }
            .accessibilityLabel(String(
                localized: "review.queue.accessibility_label", defaultValue: "Show card queue",
                table: reviewCardsStringsTableName
            ))
            .accessibilityValue(self.selectedMode.studyTitle)
            .accessibilityIdentifier(UITestIdentifier.reviewQueueButton)

            if let leaderboardTitle {
                Button {
                    Analytics.track(.reviewMenuAction(mode: self.selectedMode, action: .leaderboard))
                    self.dismiss()
                    self.openLeaderboard()
                } label: {
                    Label(leaderboardTitle, systemImage: "trophy.fill")
                }
                .disabled(!self.store.reviewLeaderboardBadgeState.isInteractive)
                .accessibilityIdentifier(UITestIdentifier.reviewLeaderboardShortcut)
            }
        }
    }

    private var advancedSection: some View {
        Section(aiSettingsLocalized("settings.section.advanced", "Advanced")) {
            NavigationLink(value: Destination.later) {
                Label(aiSettingsLocalized("settings.later.title", "Later"), systemImage: "clock.arrow.circlepath")
            }
            .accessibilityIdentifier(UITestIdentifier.reviewLaterSettingsRow)
            NavigationLink(value: Destination.practice) {
                Label(aiSettingsLocalized("settings.practice.title", "Practice"), systemImage: "repeat")
            }
            .accessibilityIdentifier(UITestIdentifier.reviewPracticeSettingsRow)
        }
    }

    private func selectMode(_ mode: AnalyticsReviewMode) {
        Analytics.track(.reviewModeSelected(previousMode: self.selectedMode, mode: mode))
        self.selectedMode = mode
        self.reviewScreen.prepareMode(mode, in: self.store)
    }

    private func close() {
        let previous = self.reviewScreen.mode
        if self.selectedMode != previous {
            self.reviewScreen.commitMode(self.selectedMode, in: self.store)
            Analytics.track(.reviewModeChanged(previousMode: previous, mode: self.reviewScreen.mode))
        }
        self.dismiss()
    }
}
