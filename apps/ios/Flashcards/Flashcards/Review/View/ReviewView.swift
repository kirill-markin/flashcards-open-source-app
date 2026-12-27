import SwiftUI
import UIKit

private let reviewCardsStringsTableName: String = "ReviewCards"
private let reviewBottomBarHorizontalPadding: CGFloat = 20
private let reviewCardContentHorizontalPadding: CGFloat = 20
private let reviewBottomBarTopPadding: CGFloat = 8
private let reviewBottomBarBottomPadding: CGFloat = 8
private let reviewBottomBarButtonSpacing: CGFloat = 10
#if targetEnvironment(macCatalyst)
private let reviewStudyActionSpacing: CGFloat = 0
#else
private let reviewStudyActionSpacing: CGFloat = reviewBottomBarButtonSpacing
#endif
private let reviewOnboardingGuideClearance: CGFloat = 60
private let reviewToolbarBadgeSpacing: CGFloat = 4
private let reviewStylePreviewIdentifier = "review.stylePreview"
private let reviewAnswerButtonMinHeight: CGFloat = appMinimumTouchTarget
private let showAnswerButtonMinHeight: CGFloat = 56
let emptyBackTextPlaceholder: String = String(localized: "No back text", table: reviewCardsStringsTableName)

struct ReviewView: View {
    let appOpenPaywall: AppOpenPaywallOpportunity
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.locale) private var locale
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.tabBarPlacement) private var tabBarPlacement
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var colorScheme: ColorScheme
    @Environment(\.isKeyboardDocked) private var isKeyboardDocked
    @Environment(\.scenePhase) var scenePhase
    @Environment(\.isLowPowerModeEnabled) var isLowPowerModeEnabled: Bool
    @Environment(FlashcardsStore.self) var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(PremiumPresenter.self) var premiumPresenter: PremiumPresenter
    @Environment(ReviewScreenModel.self) var reviewScreen: ReviewScreenModel
    @State private var isTextInputEditing: Bool = false

    @StateObject private var reviewSpeechController = ReviewSpeechController()
    @State private var textSelection: ReviewCardTextSelection? = nil
    @State private var reviewCardSideCopyRequest: ReviewCardSideCopyRequest? = nil
    @State var isReviewScreenVisible: Bool = false
    @State private var reviewReactionPlayback = ReviewReactionPlaybackModel()
    /// Resets on touch-up and on cancellation, which skips `onEnded`.
    @GestureState var isReviewReactionTouchDown: Bool = false
    @State private var isReviewOptionsPresented = false
    @State private var reviewOptionsMode: AnalyticsReviewMode = .review
    @AccessibilityFocusState private var isReviewOptionsFocused: Bool
    @AccessibilityFocusState private var isShowAnswerFocused: Bool
    @State private var editedCard: Card?
    @State var screenErrorMessage: String = ""
    @State private var reviewFilterEditSession = ReviewFilterEditSession()
    @State private var reviewFilterButtonFrame: CGRect = .zero
    @State private var reviewTagFilterRequest: ReviewTagFilterRequest? = nil
    #if targetEnvironment(macCatalyst)
    @State private var macReviewFilterOpenRequest: UUID? = nil
    #endif

    private var availableTagSuggestions: [TagSuggestion] {
        (self.reviewScreen.tagSummaries(in: self.store) ?? []).map { tagSummary in
            TagSuggestion(
                tag: tagSummary.tag,
                countState: .ready(cardsCount: tagSummary.cardsCount)
            )
        }
    }

    private var selectedReviewFilterTitle: String {
        self.reviewFilterTitle(reviewFilter: store.selectedReviewFilter)
    }

    private var reviewFilterScope: ReviewFilterEditSession.Scope {
        ReviewFilterEditSession.Scope(
            workspaceId: self.store.workspace?.workspaceId,
            appliedFilter: self.store.selectedReviewFilter
        )
    }

    private var reviewFilterButtonTitle: String {
        self.reviewFilterTitle(reviewFilter: self.reviewFilterEditSession.displayedFilter(in: self.reviewFilterScope))
    }

    private func reviewFilterTitle(reviewFilter: ReviewFilter) -> String {
        switch reviewFilter {
        case .allCards:
            return localizedAllCardsLabel()
        case .deck(let deckId):
            return store.decks.first(where: { deck in
                deck.deckId == deckId
            })?.name ?? localizedAllCardsLabel()
        case .catalogImport(_, let title):
            return title
        case .tags(let tags):
            return localizedReviewTagsFilterTitle(tags: tags)
        }
    }

    var areReviewReactionAnimationsEnabled: Bool {
        store.effectiveReviewReactionAnimationsEnabled && self.isLowPowerModeEnabled == false
    }

    private func reviewReactionContext() -> ReviewReactionPlaybackContext {
        ReviewReactionPlaybackContext(
            areAnimationsEnabled: self.areReviewReactionAnimationsEnabled,
            scenePhase: self.scenePhase,
            isTouchDown: self.isReviewReactionTouchDown
        )
    }

    private var currentCard: Card? {
        self.reviewScreen.presentedCard(in: self.store)
    }

    private var shouldShowReviewLoader: Bool {
        guard self.currentCard == nil else { return false }
        if self.reviewScreen.mode == .practice {
            return self.reviewScreen.currentPracticeSession(in: self.store)?.isEmpty != true
        }
        return self.store.workspace == nil || self.store.isReviewHeadLoading || self.store.isReviewQueueChunkLoading
    }

    private var usesPairedReviewSpacing: Bool {
        UIDevice.current.userInterfaceIdiom == .pad
            && self.horizontalSizeClass == .regular
            && self.navigation.isAICompanionPaneOpen
    }

    /// Beside the side chat its controls lead the shared bar, so Review's trail it.
    private var usesPairedReviewToolbar: Bool {
        #if targetEnvironment(macCatalyst)
        false
        #else
        self.usesPairedReviewSpacing
        #endif
    }

    /// A floating tab bar leaves the shared row little room, so the filter shows only its icon there.
    private var usesCompactCompanionToolbar: Bool {
        self.usesPairedReviewToolbar
            && self.navigation.selectedTab == .review
            && self.tabBarPlacement == .topBar
    }

    private var showsLeaderboardInOptions: Bool {
        #if targetEnvironment(macCatalyst)
        false
        #else
        self.horizontalSizeClass == .compact || self.usesCompactCompanionToolbar
            || self.dynamicTypeSize.isAccessibilitySize || self.store.activeStylePreview != nil
        #endif
    }

    private var usesEarlyIOS26CardLayoutWorkaround: Bool {
        #if !targetEnvironment(macCatalyst)
        if #available(iOS 26.1, *) {
            return false
        }
        // iOS 26.0.x can hang while laying out the card during a tab switch.
        if #available(iOS 26.0, *), UIDevice.current.userInterfaceIdiom == .phone {
            return true
        }
        #endif
        return false
    }

    private var nativeReviewContent: some View {
        ZStack {
            Group {
                if self.store.workspace == nil && self.store.globalErrorMessage.isEmpty == false {
                    CopyableErrorMessageView(message: self.store.globalErrorMessage)
                        .padding()
                } else if self.shouldShowReviewLoader {
                    reviewLoadingView
                } else if let currentCard {
                    if let key = self.reviewPresentationKey, let state = self.displayedRevealState(card: currentCard) {
                        let isCurrent = state.id == self.revealPolicy.stateId(card: currentCard)
                        activeCardView(card: isCurrent ? currentCard : state.card, key: key, preparedRevealState: state)
                            .disabled(!isCurrent)
                            .onChange(of: state.id, initial: true) {
                                if key == self.reviewPresentationKey {
                                    self.reviewScreen.visibleReveal = (key, state)
                                }
                            }
                            .id(key)
                    } else {
                        reviewLoadingView
                    }
                } else {
                    emptyStateView
                        .onAppear {
                            FlashcardsObservability.discardReviewNextCardVisibleSpan()
                        }
                }
            }

            ReviewReactionPlaybackLayer(
                model: self.reviewReactionPlayback,
                context: self.reviewReactionContext
            )
        }
        .accessibilityIdentifier(UITestIdentifier.reviewScreen)
        .onChange(of: [self.usesPairedReviewToolbar, self.usesCompactCompanionToolbar]) { _, _ in
            self.finishReviewFiltering()
        }
        .onChange(of: self.reviewFilterEditSession.isPresented) { _, _ in
            if self.reviewFilterEditSession.isPresented == false {
                self.finishReviewFiltering()
            }
        }
        .onChange(of: self.reviewFilterScope) { _, _ in
            self.reviewFilterEditSession.discardIfScopeChanged(to: self.reviewFilterScope)
        }
        .onChange(of: store.workspace?.workspaceId) { _, _ in
            self.textSelection = nil
        }
        .onChange(of: store.selectedReviewFilter, initial: true) { previousFilter, filter in
            if previousFilter != filter {
                self.textSelection = nil
                self.reviewSpeechController.stopSpeech()
            }
            // The model outlives this view, so a filter changed while Review was off screen resets it here.
            if self.reviewScreen.presentedReviewFilter != filter {
                self.reviewScreen.presentedReviewFilter = filter
                self.reviewScreen.endPresentation()
            }
        }
        .onChange(of: self.canPresentSavedReviewPrompt, initial: true) { wasAvailable, isAvailable in
            if wasAvailable && !isAvailable {
                let busy = self.store.hasSystemPromptForPaywall || self.premiumPresenter.request != nil
                self.appOpenPaywall.close(reason: busy ? .otherPrompt : .interrupted)
            }
            self.store.isSavedReviewPromptSurfaceAvailable = isAvailable
        }
        .onChange(of: self.isTextInputEditing || self.isKeyboardDocked, initial: true) { _, isEditing in
            if isEditing { self.appOpenPaywall.close(reason: .interaction) }
        }
        .onChange(of: store.savedReviewPromptOpportunity) { _, opportunity in
            guard let opportunity else { return }
            Task { @MainActor in
                await self.presentPromptAfterSavedReview(opportunity: opportunity)
            }
        }
        .onChange(of: store.reviewPresentationResetRevision, initial: true) { previousRevision, revision in
            if previousRevision != revision {
                self.textSelection = nil
                self.reviewSpeechController.stopSpeech()
            }
            // Same as the filter reset: a reset made while Review was off screen applies on recreation.
            if self.reviewScreen.presentedReviewPresentationResetRevision != revision {
                self.reviewScreen.presentedReviewPresentationResetRevision = revision
                self.reviewScreen.endPresentation()
                self.reviewScreen.lastPresentedReviewCardId = self.currentCard?.cardId
                self.reviewScreen.lastPresentedReviewWorkspaceId = self.store.workspace?.workspaceId
            }
        }
        .animation(self.reduceMotion ? nil : .smooth(duration: 0.35), value: self.navigation.isAICompanionVisible)
        .nativeNavigationTitle(self.usesPairedReviewToolbar ? "" : self.reviewScreen.mode.navigationTitle)
        .safeAreaInset(edge: .top, spacing: 0) {
            if self.usesPairedReviewToolbar && self.reviewScreen.mode == .practice {
                Label(self.reviewScreen.mode.studyTitle, systemImage: "repeat")
                    .font(.subheadline.weight(.semibold))
                    .padding(.vertical, 4)
            }
        }
        // Keep iPad's shared tab/toolbar row stable when a card handoff focuses AI.
        // Switching from a large title can retain its empty band after keyboard dismissal.
        .navigationBarTitleDisplayMode(UIDevice.current.userInterfaceIdiom == .pad || self.dynamicTypeSize.isAccessibilitySize ? .inline : .automatic)
        .onAppear {
            self.isReviewScreenVisible = true
            self.reviewReactionPlayback.appear(context: self.reviewReactionContext)
        }
        .onChange(of: self.areReviewReactionAnimationsEnabled) { _, _ in
            self.reviewReactionPlayback.enablementChanged(context: self.reviewReactionContext)
        }
        .onChange(of: self.scenePhase) { _, _ in
            self.reviewReactionPlayback.scenePhaseChanged(context: self.reviewReactionContext)
        }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didReceiveMemoryWarningNotification)) { _ in
            self.reviewReactionPlayback.receiveMemoryWarning(context: self.reviewReactionContext)
        }
        .onChange(of: self.reviewPresentationKey, initial: true) { previous, key in
            if previous != key || self.textSelection?.cardId != key?.cardId {
                self.textSelection = nil
            }
            self.reviewSpeechController.stopSpeech()
            self.reviewScreen.reconcileReviewPresentation(in: self.store)
        }
        .onChange(of: self.shouldShowReviewLoader) { _, isLoading in
            if !isLoading { self.reviewScreen.reconcileReviewPresentation(in: self.store) }
        }
        .onDisappear {
            self.textSelection = nil
            self.isReviewScreenVisible = false
            self.appOpenPaywall.close(reason: .interrupted)
            self.store.isSavedReviewPromptSurfaceAvailable = false
            self.reviewSpeechController.stopSpeech()
            self.reviewReactionPlayback.disappear(context: self.reviewReactionContext)
        }
        // Study options can warm both modes. Only the presented window owns download priority.
        .onChange(
            of: self.reviewScreen.preparedWindow.mediaPriorityIds(scope: self.store.reviewStudyScope), initial: true
        ) { _, ids in
            self.store.offlineMedia.prioritize(ids)
        }
        .task(id: self.store.studyHistoryKey) {
            await self.reviewScreen.observeStudyHistory(in: self.store)
        }
        .task(id: self.reviewPreparationKey) {
            self.refreshPreparedRevealStates()
        }
        .task(id: self.store.reviewTagReadKey) {
            await self.reviewScreen.refreshTags(in: self.store)
        }
        .nativeBottomBar(alignment: .center, floatsOverContent: true) {
            reviewBottomAccessory
        }
    }

    private var reviewContentWithOnboarding: some View {
        self.nativeReviewContent
        #if !targetEnvironment(macCatalyst)
        .background {
            // The presenter must outlive replacements of the toolbar/header control.
            GeometryReader { geometry in
                Color.clear
                    .popover(
                        isPresented: self.$reviewFilterEditSession.isPresented,
                        attachmentAnchor: .rect(.rect(self.reviewFilterButtonFrame.offsetBy(
                            dx: -geometry.frame(in: .global).minX,
                            dy: -geometry.frame(in: .global).minY
                        )))
                    ) {
                        ReviewFilterPopover(
                            reviewFilter: self.$reviewFilterEditSession.draft,
                            decks: store.decks,
                            reviewScreen: self.reviewScreen,
                            store: self.store,
                            onEditDecks: self.dismissReviewFilterPopoverAndOpenDecks,
                            onSingleChoice: self.dismissReviewFilterPopover
                        )
                        .presentationCompactAdaptation(.popover)
                    }
            }
        }
        #endif
        .overlayPreferenceValue(ReviewOnboardingAnchors.self) { anchors in
            GeometryReader { geometry in
                if let guideTarget = self.visibleOnboardingTarget, let anchor = anchors[guideTarget] {
                    let target = geometry[anchor]
                    if target.width > 0, target.height > 0,
                       CGRect(origin: .zero, size: geometry.size).contains(target) {
                        let arrowTop: CGFloat = switch guideTarget {
                        case .showAnswer: 0
                        case .rating: max(0, target.minY - reviewOnboardingGuideClearance)
                        case .createWithAI: max(0, target.minY - self.cardAdditionGuideClearance)
                        }
                        ReviewOnboardingOverlay(
                            target: target, size: geometry.size,
                            arrowTop: arrowTop,
                            accent: self.store.displayedAccountAccentColor(colorScheme: self.colorScheme),
                            animates: self.reduceMotion == false && self.isLowPowerModeEnabled == false
                        )
                    }
                }
            }
            .allowsHitTesting(false)
            .accessibilityHidden(true)
        }
        #if targetEnvironment(macCatalyst)
        .catalystReviewShortcutHintOverlay()
        #endif
        .background {
            ReviewTextEditingObserver(isEditing: self.$isTextInputEditing)
        }
        .reviewKeyCommandActions(self.reviewKeyboardActions)
        .ignoresSafeArea(UIDevice.current.userInterfaceIdiom == .pad || self.navigation.canPresentAICompanion == false || self.isKeyboardDocked ? [] : .keyboard, edges: .bottom)
        .simultaneousGesture(
            DragGesture(minimumDistance: 0)
                .updating(self.$isReviewReactionTouchDown) { _, isTouchDown, _ in
                    isTouchDown = true
                }
                .onChanged { _ in
                    self.reviewReactionPlayback.dismissActiveReviewReactions(
                        reason: "interaction", context: self.reviewReactionContext
                    )
                }
        )
        .onChange(of: self.isReviewReactionTouchDown) { _, isTouchDown in
            if isTouchDown == false {
                self.reviewReactionPlayback.resumeReviewReactionPreparation(context: self.reviewReactionContext)
            }
        }
        #if targetEnvironment(macCatalyst)
        .background {
            let toolbar = self.macReviewToolbar
            if let preview = self.store.activeStylePreview {
                StylePreviewCountdown(preview: preview) { seconds in
                    Color.clear.macToolbarContribution(self.addingPreview(to: toolbar, preview: preview, seconds: seconds))
                }
            } else {
                Color.clear.macToolbarContribution(toolbar)
            }
        }
        #endif
        .toolbar {
            #if !targetEnvironment(macCatalyst)
            AICompanionToolbarItem()
            if self.usesPairedReviewToolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    reviewFilterMenu
                }
                if #available(iOS 26.0, *) {
                    // The filter keeps its own glass, apart from the badges, as it does without the side chat.
                    ToolbarSpacer(.fixed, placement: .topBarTrailing)
                }
            } else {
                ToolbarItem(placement: .topBarLeading) {
                    reviewFilterMenu
                }
            }
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let preview = self.store.activeStylePreview {
                    StylePreviewCountdown(preview: preview) { seconds in
                        Button {
                            self.appOpenPaywall.close(reason: .interaction)
                            self.premiumPresenter.requestStylePreviewKeep(preview, setting: nil, store: self.store)
                        } label: {
                            Text(PremiumCopy.previewTime(remainingSeconds: seconds))
                                .font(.subheadline.monospacedDigit())
                                .foregroundStyle(Color.primary)
                                .lineLimit(1)
                        }
                        .tint(Color.primary)
                        .accessibilityIdentifier(reviewStylePreviewIdentifier)
                        .accessibilityLabel(PremiumCopy.keepStyles)
                        .accessibilityValue(PremiumCopy.previewRemaining(remainingSeconds: seconds))
                        .accessibilityAddTraits(.updatesFrequently)
                    }
                } else if !self.showsLeaderboardInOptions {
                    reviewLeaderboardButton
                }
                reviewProgressBadgeButton
                reviewOptionsButton
            }
            #endif
        }
    }

    #if targetEnvironment(macCatalyst)
    private func addingPreview(to toolbar: MacToolbarContribution, preview: StylePreview, seconds: Int) -> MacToolbarContribution {
        let action = MacToolbarAction(
            identifier: reviewStylePreviewIdentifier, symbol: "", label: PremiumCopy.keepStyles,
            title: PremiumCopy.previewTime(remainingSeconds: seconds),
            value: PremiumCopy.previewRemaining(remainingSeconds: seconds),
            perform: { _ in
                self.appOpenPaywall.close(reason: .interaction)
                self.premiumPresenter.requestStylePreviewKeep(preview, setting: nil, store: self.store)
            }
        )
        var result = toolbar
        result.trailing.insert(MacToolbarGroup(identifier: reviewStylePreviewIdentifier, actions: [action]), at: 0)
        return result
    }

    private var macReviewToolbar: MacToolbarContribution {
        let streak = self.store.reviewProgressBadgeState
        let badge = makeReviewProgressBadgePresentation(badgeState: streak)
        let leaderboard = self.store.reviewLeaderboardBadgeState
        var actions: [MacToolbarAction] = []
        actions.append(MacToolbarAction(
            identifier: UITestIdentifier.reviewLeaderboardShortcut, symbol: "trophy.fill",
            label: self.reviewLeaderboardButtonAccessibilityLabel(badgeState: leaderboard),
            symbolColor: UIColor(Color.yellow),
            title: leaderboard.rank?.formatted(),
            value: self.reviewLeaderboardButtonAccessibilityValue(badgeState: leaderboard),
            isEnabled: leaderboard.isInteractive,
            perform: { _ in self.openProgressWithPresentationBreadcrumb(target: .leaderboard, entryPoint: .leaderboardBadge) }
        ))
        actions.append(MacToolbarAction(
            identifier: UITestIdentifier.reviewProgressBadge, symbol: badge.iconSystemName,
            label: formatReviewProgressBadgeAccessibilityLabel(badgeState: streak),
            symbolColor: streak.hasReviewedToday ? UIColor(self.store.displayedAccountAccentColor(colorScheme: self.colorScheme).color) : nil,
            title: formatReviewProgressBadgeValue(badgeState: streak),
            value: self.reviewProgressBadgeAccessibilityValue(badgeState: streak),
            isEnabled: streak.isInteractive,
            perform: { _ in self.openProgressWithPresentationBreadcrumb(target: .streak, entryPoint: .streakBadge) }
        ))
        let options = MacToolbarAction(
            identifier: UITestIdentifier.reviewOptionsButton, symbol: "ellipsis",
            label: ReviewOptionsView.title,
            value: self.reviewScreen.mode.studyTitle,
            perform: { context in
                self.openReviewOptions()
                let popover = context.presentPopover(isPresented: self.$isReviewOptionsPresented) {
                    self.reviewOptions
                        .environment(self.store)
                        .environment(self.navigation)
                        .environment(self.reviewScreen)
                        .environment(\.locale, self.locale)
                        .tint(self.store.displayedAccountAccentColor(colorScheme: self.colorScheme).color)
                        .frame(width: 440, height: 560)
                }
                popover.isModalInPresentation = true
            }
        )
        let dueCount = self.store.displayedReviewDueCount
        let dueLabel = makeReviewDueBadgeLabel(dueCount: dueCount)
        let filterTitle: String
        if #available(macCatalyst 26.0, *) {
            filterTitle = self.reviewFilterButtonTitle
        } else {
            filterTitle = [self.reviewFilterButtonTitle, dueLabel].compactMap { $0 }.joined(separator: " ")
        }
        let filter = MacToolbarAction(
            identifier: UITestIdentifier.reviewFilterMenu, symbol: "line.3.horizontal.decrease", label: self.reviewFilterButtonTitle,
            title: filterTitle,
            value: dueLabel,
            badgeCount: dueCount > 0 ? dueCount : nil,
            toolTip: String(
                format: String(localized: "Filter: %@ (F)", table: reviewCardsStringsTableName),
                locale: Locale.current,
                self.reviewFilterButtonTitle
            ),
            activationRequest: self.macReviewFilterOpenRequest.map { id in
                MacToolbarActivationRequest(id: id, onHandled: {
                    if self.macReviewFilterOpenRequest == id {
                        self.macReviewFilterOpenRequest = nil
                    }
                })
            },
            perform: { context in
                self.beginReviewFiltering()
                context.presentPopover(isPresented: self.$reviewFilterEditSession.isPresented) {
                    ReviewFilterPopover(
                        reviewFilter: self.$reviewFilterEditSession.draft, decks: self.store.decks,
                        reviewScreen: self.reviewScreen,
                        store: self.store,
                        onEditDecks: self.dismissReviewFilterPopoverAndOpenDecks,
                        onSingleChoice: self.dismissReviewFilterPopover
                    )
                    .environment(\.locale, self.locale)
                    .tint(self.store.displayedAccountAccentColor(colorScheme: self.colorScheme).color)
                }
            }
        )
        return MacToolbarContribution(
            tab: .review,
            leading: [MacToolbarGroup(identifier: "nibomo.reviewFilter", actions: [filter])],
            trailing: [
                MacToolbarGroup(identifier: "nibomo.reviewActions", actions: actions, usesSharedBezel: true),
                MacToolbarGroup(identifier: "nibomo.reviewOptions", actions: [options])
            ]
        )
    }
    #endif

    private var reviewContentWithSheets: some View {
        self.reviewContentWithOnboarding
        #if !targetEnvironment(macCatalyst)
        .sheet(isPresented: self.$isReviewOptionsPresented) {
            self.reviewOptions
        }
        #endif
        .onChange(of: self.isReviewOptionsPresented) { _, isPresented in
            guard !isPresented else { return }
            Analytics.track(.reviewMenuClosed(mode: self.reviewOptionsMode))
            if self.reviewScreen.mode == .review, self.reviewScreen.practiceSession != nil {
                self.reviewScreen.endPractice(reason: .modeChanged)
            }
            #if !targetEnvironment(macCatalyst)
            if self.navigation.selectedTab == .review { self.isReviewOptionsFocused = true }
            #endif
        }
        .sheet(item: self.$textSelection) { selection in
            ReviewCardTextSelectionSheet(selection: selection)
        }
        .sheet(item: self.$editedCard, onDismiss: reviewCardEditorDidDismiss) { card in
            ReviewCardEditor(
                card: card,
                scope: self.store.reviewStudyScope,
                availableTagSuggestions: self.availableTagSuggestions,
                onEditWithAI: { self.navigation.openAICardHandoff(card: $0) }
            )
        }
    }

    var body: some View {
        self.reviewContentWithSheets
        .disabled(self.reviewScreen.undoInFlight != nil)
        .alert(
            String(localized: "review.undo.title", defaultValue: "Undo", table: reviewCardsStringsTableName),
            isPresented: Binding(
                get: {
                    self.isReviewSelectedAndUnobstructed && self.reviewScreen.currentUndoFailure(in: self.store) != nil
                },
                set: { if !$0 { self.reviewScreen.dismissUndoFailure() } }
            )
        ) {
            Button(String(localized: "OK", table: reviewCardsStringsTableName), role: .cancel) {}
        } message: {
            Text(self.reviewScreen.currentUndoFailure(in: self.store)?.message ?? "")
        }
        .alert(
            StudyRejectionSummary.title,
            isPresented: Binding(
                get: { self.visibleStudyRejections != nil },
                set: { _ in }
            ),
            presenting: self.visibleStudyRejections
        ) { issues in
            Button(String(localized: "OK", table: reviewCardsStringsTableName), role: .cancel) {
                self.store.dismissStudyRejections(issues)
            }
        } message: { issues in
            if !issues.summary.details.isEmpty {
                Text(issues.summary.details)
            }
        }
        .alert(
            String(localized: "Review wasn't saved", table: reviewCardsStringsTableName),
            isPresented: Binding(
                get: {
                    store.reviewSubmissionFailure != nil
                },
                set: { isPresented in
                    if isPresented == false {
                        store.dismissReviewSubmissionFailure()
                    }
                }
            )
        ) {
            Button(String(localized: "OK", table: reviewCardsStringsTableName), role: .cancel) {
                store.dismissReviewSubmissionFailure()
            }
        } message: {
            Text(store.reviewSubmissionFailure?.message ?? "")
        }
        .reviewNotificationPrePromptAlert(
            isPresented: Binding(
                get: {
                    store.isReviewNotificationPrePromptPresented
                },
                set: { isPresented in
                    if isPresented == false {
                        store.dismissReviewNotificationPrePrompt(markDismissed: false)
                    }
                }
            ),
            permissionStatus: store.reviewNotificationPrePromptPermissionStatus,
            onNotNow: {
                store.dismissReviewNotificationPrePrompt(markDismissed: true)
            },
            onContinue: {
                store.continueReviewNotificationPrePrompt()
            }
        )
        .reviewHardReminderAlert(
            isPresented: Binding(
                get: {
                    store.isReviewHardReminderPresented
                },
                set: { isPresented in
                    if isPresented == false {
                        store.dismissReviewHardReminder()
                    }
                }
            ),
            onOK: {
                store.dismissReviewHardReminder()
            }
        )
        .alert(
            String(
                localized: "review.tag_filter_alert.title",
                defaultValue: "Review filter",
                table: reviewCardsStringsTableName,
                comment: "Title of the alert shown after tapping a tag chip on the Review card"
            ),
            isPresented: Binding(
                get: {
                    self.reviewTagFilterRequest != nil
                },
                set: { isPresented in
                    if isPresented == false {
                        self.reviewTagFilterRequest = nil
                    }
                }
            ),
            presenting: self.reviewTagFilterRequest
        ) { request in
            self.reviewTagFilterAlertActions(request: request)
        } message: { request in
            Text(reviewTagFilterAlertMessage(request: request))
        }
        .onChange(of: store.workspace?.workspaceId) { _, _ in
            self.reviewTagFilterRequest = nil
        }
        .environment(self.reviewScreen.preparedImageCache)
    }

    @ViewBuilder
    private func reviewTagFilterAlertActions(request: ReviewTagFilterRequest) -> some View {
        if request.isRequestedTagFilterSelected {
            Button(String(localized: "OK", table: reviewCardsStringsTableName), role: .cancel) {}
        } else {
            Button(String(localized: "Cancel", table: reviewCardsStringsTableName), role: .cancel) {}
                .accessibilityIdentifier(UITestIdentifier.reviewTagFilterCancelButton)
            Button(
                String(
                    localized: "review.tag_filter_alert.change_filter",
                    defaultValue: "Change filter",
                    table: reviewCardsStringsTableName,
                    comment: "Alert button that switches the review filter to the tapped tag"
                )
            ) {
                self.applyReviewFilter(makeReviewTagsFilter(tags: [request.tag]))
            }
        }
    }

    /// The toolbar names a multi-tag filter by its count, so the alert names its tags instead, joined
    /// as "a, b, or c" because the filter matches cards with any of them.
    private var reviewTagFilterCurrentFilterTitle: String {
        guard case .tags(let tags) = store.selectedReviewFilter, tags.isEmpty == false else {
            return self.selectedReviewFilterTitle
        }

        return tags.formatted(.list(type: .or))
    }

    private func requestReviewTagFilter(tag: String) {
        self.reviewTagFilterRequest = ReviewTagFilterRequest(
            tag: tag,
            currentFilterTitle: self.reviewTagFilterCurrentFilterTitle,
            // The filter id compares normalized tag keys, so a case or whitespace variant still matches.
            isRequestedTagFilterSelected: store.selectedReviewFilter.id == makeReviewTagsFilter(tags: [tag]).id
        )
    }

    private var reviewFilterMenu: some View {
        let dueLabel = makeReviewDueBadgeLabel(dueCount: self.store.displayedReviewDueCount)
        let usesNativeBadge: Bool
        if #available(iOS 26.0, *) {
            usesNativeBadge = true
        } else {
            usesNativeBadge = false
        }
        let inlineDueLabel = usesNativeBadge ? nil : dueLabel
        let compactFilter = self.usesCompactCompanionToolbar || (self.store.activeStylePreview != nil
            && (self.horizontalSizeClass == .compact || self.dynamicTypeSize.isAccessibilitySize))
        let accessibilityValue = [
            compactFilter ? self.reviewFilterButtonTitle : nil,
            dueLabel
        ].compactMap { $0 }.joined(separator: ", ")

        return Group {
            Button(action: self.beginReviewFiltering) {
                if compactFilter && inlineDueLabel == nil {
                    Image(systemName: "line.3.horizontal.decrease")
                        .foregroundStyle(Color.primary)
                } else {
                    HStack(spacing: 4) {
                        if compactFilter {
                            Image(systemName: "line.3.horizontal.decrease")
                        } else {
                            Text(self.reviewFilterButtonTitle)
                                .lineLimit(1)
                                .truncationMode(.tail)
                                .frame(maxWidth: self.horizontalSizeClass == .compact ? 120 : 180, alignment: .leading)
                        }
                        if let inlineDueLabel {
                            Text(verbatim: inlineDueLabel)
                                .monospacedDigit()
                                .fixedSize()
                        }
                        if compactFilter == false {
                            Image(systemName: "chevron.down")
                                .font(.caption.weight(.semibold))
                        }
                    }
                    .foregroundStyle(Color.primary)
                    .fixedSize(horizontal: true, vertical: false)
                    .contentShape(Rectangle())
                }
            }
            .tint(Color.primary)
            .labelStyle(.titleAndIcon)
            .accessibilityIdentifier(UITestIdentifier.reviewFilterMenu)
            .accessibilityLabel(compactFilter
                ? String(localized: "Filters", table: reviewCardsStringsTableName)
                : self.reviewFilterButtonTitle)
            .accessibilityValue(accessibilityValue)
        }
        #if !targetEnvironment(macCatalyst)
        .onGeometryChange(for: CGRect.self) { geometry in
            geometry.frame(in: .global)
        } action: { frame in
            self.reviewFilterButtonFrame = frame
        }
        .badge(usesNativeBadge ? dueLabel.map(Text.init(verbatim:)) : nil)
        #endif
    }

    private func finishReviewFiltering() {
        if let candidate = self.reviewFilterEditSession.finish(in: self.reviewFilterScope) {
            self.applyReviewFilter(candidate)
        }
    }

    private func applyReviewFilter(_ filter: ReviewFilter) {
        let kind: AnalyticsReviewFilterKind? = switch filter {
        case .allCards: .allCards
        case .deck: .deck
        case .tags: .tags
        case .catalogImport: nil
        }
        if let kind {
            Analytics.track(.reviewFilterSelected(kind: kind), screen: .review)
        }
        self.store.selectReviewFilter(reviewFilter: filter)
    }

    private func dismissReviewFilterPopover() {
        self.reviewFilterEditSession.isPresented = false
    }

    private func dismissReviewFilterPopoverAndOpenDecks() {
        self.finishReviewFiltering()
        self.navigation.openLibrary(destination: .decks)
    }

    private func openLibraryTags() {
        self.navigation.openLibrary(destination: .tags)
    }

    private var reviewLoadingView: some View {
        VStack {
            Spacer()
            ProgressView()
                .controlSize(.large)
                .accessibilityLabel(String(localized: "Loading review queue", table: reviewCardsStringsTableName))
            Spacer()
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    private func initialCardScrollPosition(cardId: String) -> ScrollPosition? {
        guard self.usesEarlyIOS26CardLayoutWorkaround, self.reviewScreen.widgetAnswerScrollRequest == nil else {
            return nil
        }

        // Seed the position before the first layout so mounting the card does not request a second scroll.
        if let offset = self.reviewScreen.cardScrollOffset, offset.cardId == cardId {
            if offset.y > 0 {
                return ScrollPosition(idType: ReviewCardScrollTarget.self, y: offset.y)
            }
        } else if self.reviewScreen.isAnswerVisible {
            return ScrollPosition(id: ReviewCardScrollTarget.back, anchor: .top)
        }
        return ScrollPosition(idType: ReviewCardScrollTarget.self)
    }

    private func activeCardView(card: Card, key: ReviewPresentationKey, preparedRevealState: PreparedReviewRevealState) -> some View {
        ReviewCardScrollView(
            cardId: card.cardId,
            isAnswerVisible: self.reviewScreen.isAnswerVisible,
            widgetAnswerScrollRequest: self.reviewScreen.widgetAnswerScrollRequest,
            initialPosition: self.initialCardScrollPosition(cardId: card.cardId)
        ) { measureWidgetAnswerFrame in
            ReadableContentLayout(
                maxWidth: flashcardsReadableContentMaxWidth,
                horizontalPadding: reviewCardContentHorizontalPadding
            ) {
                self.activeCardContentView(
                    card: card, key: key,
                    preparedRevealState: preparedRevealState,
                    measureWidgetAnswerFrame: measureWidgetAnswerFrame
                )
                    .padding(.vertical, 20)
                    .background(ReviewOutsideTextTapReceiver())
                    .macToolbarScrollSurface("review")
            }
        }
    }

    private func beginReviewFiltering() {
        self.appOpenPaywall.close(reason: .interaction)
        self.reviewFilterEditSession.open(in: self.reviewFilterScope)
    }

    private func activeCardContentView(
        card: Card, key: ReviewPresentationKey,
        preparedRevealState: PreparedReviewRevealState,
        measureWidgetAnswerFrame: @escaping (ReviewWidgetAnswerFrame?) -> Void
    ) -> some View {
        return VStack(alignment: .leading, spacing: 20) {
            if screenErrorMessage.isEmpty == false {
                Text(screenErrorMessage)
                    .foregroundStyle(.red)
            }

            ReviewCardTagChipRow(
                tags: card.tags,
                leadingBleed: reviewCardContentHorizontalPadding,
                // Compact width runs the chips to the screen edge; regular width stops them at the card edge.
                trailingBleed: self.horizontalSizeClass == .compact ? reviewCardContentHorizontalPadding : 0,
                onOpenTags: self.openLibraryTags,
                onSelectTag: self.requestReviewTagFilter(tag:)
            )
            .font(.subheadline)
            .foregroundStyle(.secondary)
            // A new card starts its chips from the first tag.
            .id(card.cardId)

            ReviewCardSideView(
                label: String(localized: "Front", table: reviewCardsStringsTableName),
                content: preparedRevealState.frontContent,
                sourceText: card.frontText,
                cardId: card.cardId,
                onSelectText: {
                    self.openReviewTextSelection(card: card, key: key, side: .front)
                },
                repetitionCount: card.reps,
                isSpeechPlaying: self.reviewSpeechController.activeSide == .front,
                onToggleSpeech: {
                    self.toggleSpeech(for: key, side: .front, sourceText: card.frontText)
                },
                showsSpeechButton: preparedRevealState.frontSpeakableText.isEmpty == false,
                onEdit: {
                    guard key == self.reviewPresentationKey else { return }
                    self.editedCard = card
                },
                showsAiButton: false,
                aiButtonAccentColor: self.store.displayedAccountAccentColor(colorScheme: self.colorScheme),
                onOpenAi: {},
                surfaceStyle: .front,
                showsShortcutHints: UIDevice.current.userInterfaceIdiom == .pad && self.reviewScreen.isAnswerVisible == false,
                copyRequest: self.reviewCardSideCopyRequest
            )
            .onAppear {
                guard key == self.reviewPresentationKey else { return }
                FlashcardsObservability.finishReviewNextCardVisibleSpan(
                    shownCardId: key.presentationId,
                    hasImages: reviewRenderedContentHasImages(content: preparedRevealState.frontContent)
                )
            }
            .onChange(of: self.isVisibleQuestion(key), initial: true) { _, visible in
                if visible {
                    self.reviewScreen.recordVisibleQuestion(key, at: Date(), in: self.store)
                }
            }
            .id(card.cardId)
            .id(ReviewCardScrollTarget.front)

            if self.reviewScreen.isAnswerVisible {
                ReviewCardSideView(
                    label: String(localized: "Back", table: reviewCardsStringsTableName),
                    content: preparedRevealState.backContent,
                    sourceText: card.backText,
                    cardId: card.cardId,
                    onSelectText: {
                        self.openReviewTextSelection(card: card, key: key, side: .back)
                    },
                    repetitionCount: nil,
                    isSpeechPlaying: self.reviewSpeechController.activeSide == .back,
                    onToggleSpeech: {
                        self.toggleSpeech(for: key, side: .back, sourceText: card.backText)
                    },
                    showsSpeechButton: preparedRevealState.backSpeakableText.isEmpty == false,
                    onEdit: {
                        guard key == self.reviewPresentationKey else { return }
                        self.editedCard = card
                    },
                    showsAiButton: true,
                    aiButtonAccentColor: self.store.displayedAccountAccentColor(colorScheme: self.colorScheme),
                    onOpenAi: {
                        guard key == self.reviewPresentationKey else { return }
                        Analytics.track(.reviewCardAIRequested, screen: .review)
                        self.navigation.openAICardHandoff(card: makeAIChatCardReference(card: card))
                    },
                    surfaceStyle: .back,
                    showsShortcutHints: UIDevice.current.userInterfaceIdiom == .pad,
                    copyRequest: self.reviewCardSideCopyRequest
                )
                .id(card.cardId)
                .id(ReviewCardScrollTarget.back)
                .onGeometryChange(for: ReviewWidgetAnswerFrame?.self) { [request = self.reviewScreen.widgetAnswerScrollRequest] geometry in
                    request.map {
                        ReviewWidgetAnswerFrame(request: $0, rect: geometry.frame(in: .named(ReviewCardScrollSpace.content)))
                    }
                } action: { frame in
                    measureWidgetAnswerFrame(frame)
                }
            }

            if self.reviewScreen.isAnswerVisible, let reviewActionErrorMessage = preparedRevealState.reviewAnswerOptionsErrorMessage {
                Text(reviewActionErrorMessage)
                    .foregroundStyle(.red)
            }

            if self.reviewScreen.isAnswerVisible, self.dynamicTypeSize.isAccessibilitySize {
                reviewAnswerControls(key: key, options: preparedRevealState.reviewAnswerGridOptions)
            }
        }
        .scrollTargetLayout()
    }

    private var studyUndoTarget: StudyUndoTarget? {
        self.reviewScreen.undoInFlight ?? self.reviewScreen.undoTarget(in: self.store)
    }

    @ViewBuilder
    private func reviewBottomBar(key: ReviewPresentationKey, preparedRevealState: PreparedReviewRevealState) -> some View {
        if self.reviewScreen.isAnswerVisible {
            reviewAnswerControls(key: key, options: preparedRevealState.reviewAnswerGridOptions)
        } else {
            VStack(spacing: reviewStudyActionSpacing) {
                self.reviewStudyActions(undo: self.studyUndoTarget, laterKey: self.store.reviewTiming.reviewLaterEnabled ? key : nil)
                self.showAnswerButton(for: key)
            }
        }
    }

    private var reviewBottomAccessory: some View {
        Group {
            if self.currentCard == nil, let target = self.studyUndoTarget {
                reviewBottomBarContainer {
                    self.reviewStudyActions(undo: target, laterKey: nil)
                }
            } else if self.shouldShowReviewLoader {
                EmptyView()
            } else if !(self.reviewScreen.isAnswerVisible && self.dynamicTypeSize.isAccessibilitySize),
                      let currentCard, let key = self.reviewPresentationKey,
                      let state = self.displayedRevealState(card: currentCard) {
                let isPositioningWidgetAnswer = self.reviewScreen.widgetAnswerScrollRequest != nil
                reviewBottomBarContainer {
                    reviewBottomBar(key: key, preparedRevealState: state)
                        .disabled(state.id != self.revealPolicy.stateId(card: currentCard))
                        .id(key)
                }
                .opacity(isPositioningWidgetAnswer ? 0 : 1)
                .allowsHitTesting(!isPositioningWidgetAnswer)
                .accessibilityHidden(isPositioningWidgetAnswer)
            }
        }
    }

    private var reviewOptionsButton: some View {
        Button(action: self.openReviewOptions) {
            Label(ReviewOptionsView.title, systemImage: "ellipsis")
        }
        .labelStyle(.iconOnly)
        .accessibilityIdentifier(UITestIdentifier.reviewOptionsButton)
        .accessibilityValue(self.reviewScreen.mode.studyTitle)
        .accessibilityFocused(self.$isReviewOptionsFocused)
    }

    private func openReviewOptions() {
        self.appOpenPaywall.close(reason: .interaction)
        guard !self.isReviewOptionsPresented else { return }
        self.reviewSpeechController.stopSpeech()
        self.reviewReactionPlayback.dismissActiveReviewReactions(reason: "interaction", context: self.reviewReactionContext)
        self.reviewOptionsMode = self.reviewScreen.mode
        self.isReviewOptionsPresented = true
        Analytics.track(.reviewMenuOpened(mode: self.reviewScreen.mode))
    }

    private var reviewOptions: some View {
        ReviewOptionsView(
            selectedMode: self.$reviewOptionsMode,
            filterTitle: self.selectedReviewFilterTitle,
            leaderboardTitle: self.showsLeaderboardInOptions
                ? self.reviewLeaderboardButtonAccessibilityLabel(badgeState: self.store.reviewLeaderboardBadgeState) : nil,
            openLeaderboard: { self.openProgressWithPresentationBreadcrumb(target: .leaderboard, entryPoint: .reviewMenu) },
            availableTagSuggestions: self.availableTagSuggestions
        )
    }

    @MainActor
    private func openProgressWithPresentationBreadcrumb(
        target: ProgressPresentationTarget,
        entryPoint: AnalyticsNavigationEntryPoint
    ) {
        self.navigation.trackNavigationSelection(from: self.navigation.selectedTab, to: .progress, entryPoint: entryPoint)
        self.appOpenPaywall.close(reason: .interaction)
        prepareVisibleTabForPresentationWithBreadcrumb(
            store: self.store,
            selectedTab: .progress,
            librarySurface: self.navigation.visibleLibraryAnalyticsSurface,
            previousTab: self.navigation.selectedTab,
            scenePhase: self.scenePhase,
            isStartupReady: nil,
            isRecoveryGateActive: self.store.cloudCredentialRecoveryState != nil,
            now: Date()
        )
        self.navigation.openProgress(target: target)
    }

    private var reviewProgressBadgeButton: some View {
        let badgeState = self.store.reviewProgressBadgeState
        let badgePresentation = makeReviewProgressBadgePresentation(badgeState: badgeState)

        return Button {
            self.openProgressWithPresentationBreadcrumb(target: .streak, entryPoint: .streakBadge)
        } label: {
            HStack(spacing: reviewToolbarBadgeSpacing) {
                Image(systemName: badgePresentation.iconSystemName)
                    .foregroundStyle(self.reviewProgressBadgeToolbarIconColor(badgeState: badgeState))
                Text(formatReviewProgressBadgeValue(badgeState: badgeState))
                    .foregroundStyle(Color.primary)
                    .monospacedDigit()
                    .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
            .contentShape(Rectangle())
        }
        .disabled(badgeState.isInteractive == false)
        .labelStyle(.titleAndIcon)
        .accessibilityIdentifier(UITestIdentifier.reviewProgressBadge)
        .accessibilityLabel(formatReviewProgressBadgeAccessibilityLabel(badgeState: badgeState))
        .accessibilityValue(self.reviewProgressBadgeAccessibilityValue(badgeState: badgeState))
    }

    private func reviewProgressBadgeToolbarIconColor(badgeState: ReviewProgressBadgeState) -> Color {
        if badgeState.hasReviewedToday {
            return .accentColor
        }

        return .primary
    }

    private var reviewLeaderboardButton: some View {
        let badgeState = self.store.reviewLeaderboardBadgeState

        return Button {
            self.openProgressWithPresentationBreadcrumb(target: .leaderboard, entryPoint: .leaderboardBadge)
        } label: {
            Group {
                if let rank = badgeState.rank {
                    HStack(spacing: reviewToolbarBadgeSpacing) {
                        Image(systemName: "trophy.fill")
                            .foregroundStyle(Color.yellow)
                        Text(rank.formatted())
                            .foregroundStyle(Color.primary)
                            .monospacedDigit()
                            .lineLimit(1)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                } else {
                    Image(systemName: "trophy.fill")
                        .foregroundStyle(Color.yellow)
                }
            }
            .contentShape(Rectangle())
        }
        .labelStyle(.titleAndIcon)
        .disabled(badgeState.isInteractive == false)
        .accessibilityIdentifier(UITestIdentifier.reviewLeaderboardShortcut)
        .accessibilityLabel(self.reviewLeaderboardButtonAccessibilityLabel(badgeState: badgeState))
        .accessibilityValue(self.reviewLeaderboardButtonAccessibilityValue(badgeState: badgeState))
    }

    private var reviewLeaderboardButtonTitle: String {
        String(
            localized: "review.leaderboard_shortcut.accessibility_label",
            defaultValue: "Open leaderboard",
            table: reviewCardsStringsTableName,
            comment: "Accessibility label for the Review toolbar shortcut that opens the Progress leaderboard"
        )
    }

    private func reviewLeaderboardButtonAccessibilityLabel(badgeState: ReviewLeaderboardBadgeState) -> String {
        guard let rank = badgeState.rank else {
            return self.reviewLeaderboardButtonTitle
        }

        let localizedFormat = String(
            localized: "review.leaderboard_shortcut.accessibility_label_ranked",
            defaultValue: "Open leaderboard. Best rank %@.",
            table: reviewCardsStringsTableName,
            comment: "Accessibility label for the Review toolbar leaderboard shortcut when the user's best rank is known"
        )
        return String(format: localizedFormat, locale: Locale.current, rank.formatted())
    }

    private func reviewLeaderboardButtonAccessibilityValue(badgeState: ReviewLeaderboardBadgeState) -> String {
        guard AutomationRun.current.isUITestLaunch else { return "" }
        let rankValue = badgeState.rank.map { rank in
            "\(rank)"
        } ?? "nil"
        let windowKeyValue = badgeState.windowKey?.rawValue ?? "nil"
        return [
            "rank=\(rankValue)",
            "windowKey=\(windowKeyValue)"
        ].joined(separator: ";")
    }

    private func reviewProgressBadgeAccessibilityValue(badgeState: ReviewProgressBadgeState) -> String {
        guard AutomationRun.current.isUITestLaunch else { return "" }
        let components: [String] = [
            "streakDays=\(badgeState.streakDays)",
            "hasReviewedToday=\(badgeState.hasReviewedToday ? "true" : "false")"
        ]
        return components.joined(separator: ";")
    }

    private func reviewBottomBarContainer<Content: View>(
        @ViewBuilder content: () -> Content
    ) -> some View {
        ReadableContentLayout(
            maxWidth: flashcardsReadableContentMaxWidth,
            horizontalPadding: reviewBottomBarHorizontalPadding
        ) {
            content()
                .padding(.top, reviewBottomBarTopPadding)
                #if targetEnvironment(macCatalyst)
                .padding(.bottom, 32)
                #else
                .padding(.bottom, self.usesPairedReviewSpacing ? 4 : reviewBottomBarBottomPadding)
                #endif
        }
    }

    private func openReviewTextSelection(card: Card, key: ReviewPresentationKey, side: ReviewCardSurfaceStyle) {
        guard key == self.reviewPresentationKey else { return }
        guard side == .front || self.reviewScreen.isAnswerVisible else { return }
        let sourceText = side == .front ? card.frontText : card.backText
        self.textSelection = ReviewCardTextSelection(
            id: UUID(),
            cardId: card.cardId,
            title: side == .front
                ? String(localized: "Front", table: reviewCardsStringsTableName)
                : String(localized: "Back", table: reviewCardsStringsTableName),
            text: Result { try reviewCardSideCopyText(sourceText: sourceText) }
        )
    }

    private func isVisibleQuestion(_ key: ReviewPresentationKey) -> Bool {
        self.isReviewContentVisible && !self.reviewScreen.isAnswerVisible
            && self.reviewScreen.ownsInput(key, in: self.store)
    }

    var canPresentSavedReviewPrompt: Bool {
        self.reviewScreen.mode == .review && self.isReviewContentVisible
            && self.reviewScreen.undoInFlight == nil && self.visibleStudyRejections == nil
            && self.reviewScreen.currentUndoFailure(in: self.store) == nil
    }

    private var isReviewContentVisible: Bool {
        self.isReviewScreenVisible && self.isReviewSelectedAndUnobstructed
    }

    private var visibleStudyRejections: StudyRejections? {
        guard self.isReviewSelectedAndUnobstructed, self.reviewScreen.currentUndoFailure(in: self.store) == nil,
              self.reviewScreen.undoInFlight == nil else { return nil }
        return self.store.currentStudyRejections
    }

    private var isReviewSelectedAndUnobstructed: Bool {
        self.navigation.selectedTab == .review
            && self.scenePhase == .active
            && self.editedCard == nil
            && self.textSelection == nil
            && !self.isReviewOptionsPresented
            && self.reviewFilterEditSession.isPresented == false
            && self.reviewTagFilterRequest == nil
            && self.store.reviewSubmissionFailure == nil
            && self.store.isReviewHardReminderPresented == false
            && self.store.isReviewNotificationPrePromptPresented == false
            && self.store.isGuestSignInAfterReviewPromptPresented == false
            && self.store.activeCloudSignInSheetCount == 0
            && self.store.feedbackPresentation == nil
            && self.store.presentedTechnicalError == nil
            && self.store.accountDeletionState == .hidden
            && self.store.accountDeletionSuccessMessage == nil
            && self.premiumPresenter.request == nil
    }

    private var visibleOnboardingTarget: ReviewOnboardingTarget? {
        guard self.canPresentSavedReviewPrompt else { return nil }
        if self.currentCard != nil, self.shouldShowReviewLoader == false,
           self.store.firstReviewOnboardingCompleted == false {
            return self.reviewScreen.isAnswerVisible ? .rating(.again) : .showAnswer
        }
        if self.isSettledEmptyReview, self.store.firstCardAdditionOnboardingCompleted == false,
           self.navigation.isAIChatVisible == false,
           self.navigation.reviewKeyboardBlockingPresentationIDs.isEmpty {
            return .createWithAI
        }
        return nil
    }

    private var canUseReviewKeyboardShortcuts: Bool {
        #if targetEnvironment(macCatalyst)
        // Opening a presentation in the AI pane can fire Review's onDisappear with both columns still on screen.
        let isReviewKeyboardSurfaceVisible = self.isReviewSelectedAndUnobstructed
        #else
        guard self.reviewScreen.mode == .practice || self.store.pendingReviewCardIds.isEmpty else { return false }
        let isReviewKeyboardSurfaceVisible = self.isReviewContentVisible
        #endif
        return UIDevice.current.userInterfaceIdiom == .pad
            && isReviewKeyboardSurfaceVisible
            && self.visibleStudyRejections == nil
            && self.reviewScreen.currentUndoFailure(in: self.store) == nil
            && self.reviewScreen.undoInFlight == nil
            && !self.isTextInputEditing
            && !self.shouldShowReviewLoader
            && self.reviewScreen.widgetAnswerScrollRequest == nil
            && self.navigation.reviewKeyboardBlockingPresentationIDs.isEmpty
    }

    private var reviewKeyboardActions: ReviewKeyboardActions? {
        guard self.canUseReviewKeyboardShortcuts else {
            return nil
        }
        guard let card = self.currentCard else {
            return ReviewKeyboardActions(
                revealAnswer: nil,
                rate: nil,
                activeSide: .front,
                isActiveSideSpeaking: false,
                toggleSpeech: nil,
                copy: nil,
                openFilter: self.keyboardOpenFilter
            )
        }
        guard let key = self.reviewPresentationKey, self.reviewScreen.ownsInput(key, in: self.store),
              let revealState = self.displayedRevealState(card: card),
              revealState.id == self.revealPolicy.stateId(card: card) else { return nil }
        if self.reviewScreen.isAnswerVisible == false {
            let revealAnswer: @MainActor () -> Void = {
                guard self.canUseReviewKeyboardShortcuts, key == self.reviewPresentationKey else { return }
                self.reviewReactionPlayback.dismissActiveReviewReactions(
                    reason: "interaction", context: self.reviewReactionContext
                )
                self.reviewScreen.revealAnswer(for: key, in: self.store)
            }
            let toggleSpeech: (@MainActor () -> Void)? = self.keyboardToggleSpeech(
                key: key, side: .front, sourceText: card.frontText, speakableText: revealState.frontSpeakableText
            )
            let copy: @MainActor () -> Void = self.keyboardCopy(key: key, side: .front)
            return ReviewKeyboardActions(
                revealAnswer: revealAnswer,
                rate: nil,
                activeSide: .front,
                isActiveSideSpeaking: self.reviewSpeechController.activeSide == .front,
                toggleSpeech: toggleSpeech,
                copy: copy,
                openFilter: self.keyboardOpenFilter
            )
        }
        let rate: (@MainActor (ReviewRating) -> Void)? = self.keyboardRate(
            key: key, answerGridOptions: revealState.reviewAnswerGridOptions
        )
        let toggleSpeech: (@MainActor () -> Void)? = self.keyboardToggleSpeech(
            key: key, side: .back, sourceText: card.backText, speakableText: revealState.backSpeakableText
        )
        let copy: @MainActor () -> Void = self.keyboardCopy(key: key, side: .back)
        return ReviewKeyboardActions(
            revealAnswer: nil,
            rate: rate,
            activeSide: .back,
            isActiveSideSpeaking: self.reviewSpeechController.activeSide == .back,
            toggleSpeech: toggleSpeech,
            copy: copy,
            openFilter: self.keyboardOpenFilter
        )
    }

    /// Opens the filter as its button does; on Mac through the toolbar item, so the popover anchors there.
    private var keyboardOpenFilter: @MainActor () -> Void {
        #if targetEnvironment(macCatalyst)
        return {
            self.appOpenPaywall.close(reason: .interaction)
            self.macReviewFilterOpenRequest = UUID()
        }
        #else
        return self.beginReviewFiltering
        #endif
    }

    /// Nil until the rating buttons are ready, matching the grid they mirror.
    private func keyboardRate(
        key: ReviewPresentationKey,
        answerGridOptions: ReviewAnswerGridOptions?
    ) -> (@MainActor (ReviewRating) -> Void)? {
        guard answerGridOptions != nil else { return nil }
        return { rating in
            guard self.canUseReviewKeyboardShortcuts, key == self.reviewPresentationKey else { return }
            self.reviewReactionPlayback.dismissActiveReviewReactions(
                reason: "interaction", context: self.reviewReactionContext
            )
            self.rateReviewCard(for: key, rating: rating)
        }
    }

    /// Nil when the side has nothing to speak, matching the hidden speech button.
    private func keyboardToggleSpeech(
        key: ReviewPresentationKey,
        side: ReviewSpeechSide,
        sourceText: String,
        speakableText: String
    ) -> (@MainActor () -> Void)? {
        guard speakableText.isEmpty == false else { return nil }
        return {
            guard self.canUseReviewKeyboardShortcuts, key == self.reviewPresentationKey else { return }
            self.reviewReactionPlayback.dismissActiveReviewReactions(
                reason: "interaction", context: self.reviewReactionContext
            )
            self.toggleSpeech(for: key, side: side, sourceText: sourceText)
        }
    }

    /// The side's own copy button action runs it, so the key gives the same feedback as a click.
    private func keyboardCopy(key: ReviewPresentationKey, side: ReviewCardSurfaceStyle) -> @MainActor () -> Void {
        return {
            guard self.canUseReviewKeyboardShortcuts, key == self.reviewPresentationKey else { return }
            self.reviewReactionPlayback.dismissActiveReviewReactions(
                reason: "interaction", context: self.reviewReactionContext
            )
            guard side == .front || self.reviewScreen.isAnswerVisible else { return }
            self.reviewCardSideCopyRequest = ReviewCardSideCopyRequest(id: UUID(), side: side)
        }
    }

    private func rateReviewCard(for key: ReviewPresentationKey, rating: ReviewRating) {
        guard self.reviewScreen.canPerform(.grade(rating), for: key, in: self.store) else { return }
        let isReactionScheduled: Bool = self.reviewReactionPlayback.scheduleReviewReaction(
            rating: rating, context: self.reviewReactionContext
        )
        // Tap-to-next-card time; non-blocking review plans read it as their before/after number.
        FlashcardsObservability.startReviewNextCardVisibleSpan(ratedCardId: key.presentationId, reactionPlayed: isReactionScheduled)
        self.performReviewAction(.grade(rating), for: key)
    }

    private func reviewAnswerControls(key: ReviewPresentationKey, options: ReviewAnswerGridOptions?) -> some View {
        let spacing: CGFloat = self.visibleOnboardingTarget == .rating(.again) ? reviewOnboardingGuideClearance : reviewStudyActionSpacing
        return VStack(alignment: .leading, spacing: spacing) {
            ReviewStudyButton(
                title: String(localized: "review.back.title", defaultValue: "Back", table: reviewCardsStringsTableName),
                systemImage: "arrow.backward",
                accessibilityLabel: String(
                    localized: "review.back.accessibility_label", defaultValue: "Hide answer",
                    table: reviewCardsStringsTableName
                ),
                identifier: UITestIdentifier.reviewBackButton
            ) {
                guard self.reviewScreen.hideAnswer(for: key, in: self.store) else { return }
                if self.reviewSpeechController.activeSide == .back { self.reviewSpeechController.stopSpeech() }
                self.isShowAnswerFocused = true
            }
            if let options {
                reviewAnswerButtonsGrid(key: key, options: options)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder
    private func reviewStudyActions(undo: StudyUndoTarget?, laterKey: ReviewPresentationKey?) -> some View {
        if undo != nil || laterKey != nil {
            let actions = HStack {
                if self.reviewScreen.undoInFlight != nil {
                    ProgressView()
                        .frame(minWidth: appMinimumTouchTarget, minHeight: appMinimumTouchTarget)
                        .accessibilityLabel(String(
                            localized: "review.undo.accessibility_label", defaultValue: "Undo last rating or deferral",
                            table: reviewCardsStringsTableName
                        ))
                } else if let undo {
                    ReviewStudyButton(
                        title: String(localized: "review.undo.title", defaultValue: "Undo", table: reviewCardsStringsTableName),
                        systemImage: "arrow.uturn.backward",
                        accessibilityLabel: String(
                            localized: "review.undo.accessibility_label", defaultValue: "Undo last rating or deferral",
                            table: reviewCardsStringsTableName
                        ),
                        identifier: UITestIdentifier.reviewUndoButton
                    ) {
                        self.reviewSpeechController.stopSpeech()
                        self.screenErrorMessage = ""
                        Analytics.track(.reviewUndoRequested, screen: .review)
                        self.reviewScreen.undo(undo, in: self.store)
                    }
                }
                Spacer(minLength: reviewBottomBarButtonSpacing)
                if let laterKey {
                    ReviewStudyButton(
                        title: String(localized: "Later", table: reviewCardsStringsTableName),
                        systemImage: "clock.arrow.circlepath",
                        accessibilityLabel: String(
                            localized: "review.later.accessibility_label", defaultValue: "Show this card later",
                            table: reviewCardsStringsTableName
                        ),
                        identifier: UITestIdentifier.reviewLaterButton
                    ) {
                        self.performReviewAction(.later, for: laterKey)
                    }
                    .disabled(!self.reviewScreen.canPerform(.later, for: laterKey, in: self.store))
                }
            }
            ViewThatFits(in: .horizontal) {
                actions.labelStyle(.titleAndIcon)
                actions.labelStyle(.iconOnly)
            }
        }
    }

    private func showAnswerButton(for key: ReviewPresentationKey) -> some View {
        Button {
            self.reviewScreen.revealAnswer(for: key, in: self.store)
        } label: {
            Label(String(localized: "Show answer", table: reviewCardsStringsTableName), systemImage: "eye")
                .fontWeight(.semibold)
                .frame(maxWidth: .infinity)
                .frame(minHeight: showAnswerButtonMinHeight)
                .accentButtonLabel()
        }
        .nativeProminentActionButtonStyle()
        .disabled(!self.reviewScreen.ownsInput(key, in: self.store))
        .accessibilityIdentifier(UITestIdentifier.reviewShowAnswerButton)
        .accessibilityFocused(self.$isShowAnswerFocused)
        #if targetEnvironment(macCatalyst)
        .catalystReviewShortcutHint(key: String(localized: "Space / Enter", table: reviewCardsStringsTableName))
        #else
        .reviewCardsShortcutHelp(key: String(localized: "Space", table: reviewCardsStringsTableName))
        #endif
        .anchorPreference(key: ReviewOnboardingAnchors.self, value: .bounds) {
            [.showAnswer: $0]
        }
    }

    @ViewBuilder
    private func reviewAnswerButtonsGrid(key: ReviewPresentationKey, options: ReviewAnswerGridOptions) -> some View {
        if self.dynamicTypeSize.isAccessibilitySize {
            VStack(spacing: reviewBottomBarButtonSpacing) {
                reviewAnswerButton(key: key, option: options.again)
                reviewAnswerButton(key: key, option: options.hard)
                reviewAnswerButton(key: key, option: options.good)
                reviewAnswerButton(key: key, option: options.easy)
            }
        } else {
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .top, spacing: reviewBottomBarButtonSpacing) {
                    reviewAnswerButton(key: key, option: options.again)
                    reviewAnswerButton(key: key, option: options.hard)
                    reviewAnswerButton(key: key, option: options.good)
                    reviewAnswerButton(key: key, option: options.easy)
                }
                .frame(minWidth: 600)

                HStack(alignment: .top, spacing: reviewBottomBarButtonSpacing) {
                    VStack(spacing: reviewBottomBarButtonSpacing) {
                        reviewAnswerButton(key: key, option: options.again)
                        reviewAnswerButton(key: key, option: options.good)
                    }

                    VStack(spacing: reviewBottomBarButtonSpacing) {
                        reviewAnswerButton(key: key, option: options.hard)
                        reviewAnswerButton(key: key, option: options.easy)
                    }
                }
            }
        }
    }

    private func reviewAnswerButton(key: ReviewPresentationKey, option: ReviewAnswerOption) -> some View {
        Button {
            self.rateReviewCard(for: key, rating: option.rating)
        } label: {
            VStack(alignment: .center, spacing: 4) {
                HStack(spacing: 8) {
                    Image(systemName: option.rating.symbolName)
                        .font(.headline)

                    Text(localizedReviewRatingTitle(rating: option.rating))
                        .fontWeight(.semibold)
                        .multilineTextAlignment(.center)
                }

                Text(option.intervalDescription)
                    .font(.caption2)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: .infinity, alignment: .center)
            }
            .frame(maxWidth: .infinity, minHeight: reviewAnswerButtonMinHeight, alignment: .center)
            .accentButtonLabel()
        }
        .nativeProminentActionButtonStyle()
        .disabled(!self.reviewScreen.canPerform(.grade(option.rating), for: key, in: self.store))
        .accessibilityIdentifier(reviewAnswerButtonIdentifier(rating: option.rating))
        #if targetEnvironment(macCatalyst)
        .catalystReviewShortcutHint(key: String(option.rating.rawValue + 1))
        #else
        .reviewCardsShortcutHelp(key: String(option.rating.rawValue + 1))
        #endif
        .anchorPreference(key: ReviewOnboardingAnchors.self, value: .bounds) {
            [.rating(option.rating): $0]
        }
    }

    var isSettledEmptyReview: Bool {
        self.reviewScreen.mode == .review && self.currentCard == nil
            && self.shouldShowReviewLoader == false
            && self.store.appliedReviewLoadState == .settled
            && self.store.appliedReviewDueCutoff != nil
            && self.store.pendingReviewCardIds.isEmpty
            && self.store.reviewCounts.dueCount == 0
    }

    private var reviewEmptyWorkspaceDueCount: Int? {
        guard self.isSettledEmptyReview,
              self.store.selectedReviewFilter != .allCards,
              let due = self.store.workspaceReviewDue,
              due.workspaceId == self.store.workspace?.workspaceId,
              due.reviewDueSourceVersion == self.store.reviewDueSourceVersion,
              due.count > 0 else {
            return nil
        }
        return due.count
    }

    private var reviewEmptyTitle: String {
        if self.store.cards.isEmpty {
            return String(localized: "No cards yet", table: reviewCardsStringsTableName)
        }
        if self.reviewScreen.mode == .practice {
            return String(localized: "No Matching Cards", table: reviewCardsStringsTableName)
        }
        if self.store.selectedReviewFilter == .allCards {
            return String(localized: "Nothing due", table: reviewCardsStringsTableName)
        }
        return String(
            localized: "Nothing due in \(self.selectedReviewFilterTitle)",
            table: reviewCardsStringsTableName,
            comment: "Review is empty for the selected deck or tag filter."
        )
    }

    private var cardAdditionGuideClearance: CGFloat {
        self.visibleOnboardingTarget == .createWithAI && self.reviewEmptyWorkspaceDueCount == nil ? reviewOnboardingGuideClearance : 0
    }

    private var emptyStateView: some View {
        ScrollView {
            ContentUnavailableView {
                Label(self.reviewEmptyTitle, systemImage: self.store.cards.isEmpty || self.reviewScreen.mode == .practice ? "tray" : "checkmark.circle")
            } description: {
                if self.isSettledEmptyReview, let nextDueAt = self.store.nextDueAtForSelectedReviewFilter {
                    TimelineView(.everyMinute) { context in
                        if nextDueAt > context.date {
                            let relativeTime = nextDueAt.formatted(.relative(presentation: .named).locale(self.locale))
                            Text(String(
                                localized: "Next card \(relativeTime)",
                                table: reviewCardsStringsTableName,
                                comment: "When the next card in the selected Review scope is due."
                            ))
                        }
                    }
                }
            } actions: {
                VStack(spacing: 8) {
                    if let dueCount = self.reviewEmptyWorkspaceDueCount {
                        let count = dueCount.formatted(.number.locale(self.locale))
                        self.reviewEmptyAction(
                            title: String(
                                localized: "Review all cards · \(count) due",
                                table: reviewCardsStringsTableName,
                                comment: "Clear the selected Review filter and show the total due cards in the workspace."
                            ),
                            systemImage: "rectangle.stack",
                            identifier: UITestIdentifier.reviewEmptyAllCardsButton
                        ) {
                            guard self.reviewEmptyWorkspaceDueCount != nil else {
                                return
                            }
                            self.applyReviewFilter(.allCards)
                        }
                    }

                    self.reviewEmptyCreateWithAIButton

                    self.reviewEmptyAction(
                        title: String(localized: "Browse public decks", table: reviewCardsStringsTableName),
                        systemImage: LibrarySection.deckCatalog.systemImage,
                        identifier: UITestIdentifier.reviewEmptyBrowsePublicDecksButton
                    ) {
                        Analytics.track(.catalogOpened(entryPoint: .review), screen: .review)
                        self.navigation.openLibrary(destination: .deckCatalog)
                    }

                    self.reviewEmptyAction(
                        title: String(localized: "Create card manually", table: reviewCardsStringsTableName),
                        systemImage: "plus",
                        identifier: UITestIdentifier.reviewEmptyCreateManuallyButton
                    ) {
                        Analytics.track(.cardCreateStarted(entryPoint: .review), screen: .review)
                        self.navigation.openCardCreation()
                    }
                }
                .frame(maxWidth: 360)
                .padding(.top, self.cardAdditionGuideClearance)
            }
            .frame(maxWidth: .infinity)
            .macToolbarScrollSurface("review")
        }
        .defaultScrollAnchor(.center, for: .alignment)
    }

    private var reviewEmptyCreateWithAIButton: some View {
        self.reviewEmptyAction(
            title: String(localized: "Create cards with AI", table: reviewCardsStringsTableName),
            systemImage: "sparkles",
            identifier: UITestIdentifier.reviewEmptyCreateWithAIButton
        ) {
            Analytics.track(.cardCreateStarted(entryPoint: .ai), screen: .review)
            self.navigation.openAICardCreation()
        }
        .anchorPreference(key: ReviewOnboardingAnchors.self, value: .bounds) {
            [.createWithAI: $0]
        }
    }

    private func reviewEmptyAction(
        title: String,
        systemImage: String,
        identifier: String,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            self.appOpenPaywall.close(reason: .interaction)
            action()
        } label: {
            Label(title, systemImage: systemImage)
                .font(.body)
                .multilineTextAlignment(.center)
                .frame(maxWidth: .infinity, minHeight: appMinimumTouchTarget)
        }
        .nativeActionButtonStyle()
        .accessibilityIdentifier(identifier)
    }

    private func toggleSpeech(for key: ReviewPresentationKey, side: ReviewSpeechSide, sourceText: String) {
        guard key == self.reviewPresentationKey else { return }
        guard side == .front || self.reviewScreen.isAnswerVisible else { return }
        let fallbackLanguageTag = Locale.autoupdatingCurrent.identifier.replacingOccurrences(of: "_", with: "-")
        let store = self.store
        let screen = self.reviewScreen
        self.reviewSpeechController.toggleSpeech(
            side: side,
            sourceText: sourceText,
            fallbackLanguageTag: fallbackLanguageTag,
            onError: { errorMessage in
                guard key == screen.presentationKey(in: store) else { return }
                store.enqueueTransientBanner(
                    banner: makeReviewSpeechUnavailableBanner(message: errorMessage)
                )
            }
        )
    }

}

private struct ReviewStudyButton: View {
    let title: String
    let systemImage: String
    let accessibilityLabel: String
    let identifier: String
    let action: () -> Void

    var body: some View {
        Button(action: self.action) {
            Label(self.title, systemImage: self.systemImage)
                .font(.subheadline)
                .foregroundStyle(.primary)
                .background {
                    Color(uiColor: .systemBackground)
                        .padding(-2)
                        .blur(radius: 3)
                        .allowsHitTesting(false)
                }
                .frame(minWidth: appMinimumTouchTarget, minHeight: appMinimumTouchTarget)
                .contentShape(Rectangle())
        }
        .nativeInlineActionButtonStyle()
        .tint(.primary)
        .accessibilityIdentifier(self.identifier)
        .accessibilityLabel(self.accessibilityLabel)
    }
}

private func reviewAnswerButtonIdentifier(rating: ReviewRating) -> String {
    if rating == .good {
        return UITestIdentifier.reviewRateGoodButton
    }

    return "review.rating.\(rating.rawValue)"
}

private func reviewRenderedContentHasImages(content: ReviewRenderedContent) -> Bool {
    guard case .managedMarkdown(let managedContent) = content else {
        return false
    }

    return managedContent.blocks.contains { block in
        switch block {
        case .managedMedia(let reference):
            return reference.isImageSyntax
        case .mediaGallery:
            return true
        case .markdown, .formula:
            return false
        }
    }
}

private func reviewTagFilterAlertMessage(request: ReviewTagFilterRequest) -> String {
    if request.isRequestedTagFilterSelected {
        let localizedFormat = String(
            localized: "review.tag_filter_alert.already_selected_message",
            defaultValue: "You’re already reviewing cards tagged “%@”.",
            table: reviewCardsStringsTableName,
            comment: "Alert message after tapping the tag chip that is already the review filter. %@ is the tag."
        )
        return String(format: localizedFormat, locale: Locale.current, request.tag)
    }

    let localizedFormat = String(
        localized: "review.tag_filter_alert.change_message",
        defaultValue: "You’re reviewing “%@”. Review only cards tagged “%@” instead?",
        table: reviewCardsStringsTableName,
        comment: "Alert message asking before switching the review filter to a tapped tag. The first %@ is the current review filter, the second %@ is the tag."
    )
    return String(format: localizedFormat, locale: Locale.current, request.currentFilterTitle, request.tag)
}

#Preview {
    NavigationStack {
        ReviewView(appOpenPaywall: AppOpenPaywallOpportunity())
            .environment(FlashcardsStore())
            .environment(AppNavigationModel())
            .environment(PremiumPresenter())
            .environment(ReviewScreenModel())
    }
}

/// Tapping outside the card text clears its selection.
private struct ReviewOutsideTextTapReceiver: UIViewRepresentable {
    func makeUIView(context: Context) -> ReviewOutsideTextTapView {
        let view = ReviewOutsideTextTapView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: ReviewOutsideTextTapView, context: Context) {}

    static func dismantleUIView(_ view: ReviewOutsideTextTapView, coordinator: Void) {
        view.removeOutsideTapGesture()
    }
}

private final class ReviewOutsideTextTapView: UIView, UIGestureRecognizerDelegate {
    private lazy var outsideTap = UITapGestureRecognizer(target: self, action: #selector(self.clearTextSelection))

    override func didMoveToWindow() {
        super.didMoveToWindow()
        self.removeOutsideTapGesture()
        guard self.window != nil else { return }
        var ancestor = self.superview
        while let view = ancestor {
            if view is UIScrollView {
                self.outsideTap.cancelsTouchesInView = false
                self.outsideTap.delegate = self
                view.addGestureRecognizer(self.outsideTap)
                break
            }
            ancestor = view.superview
        }
    }

    func removeOutsideTapGesture() {
        self.outsideTap.view?.removeGestureRecognizer(self.outsideTap)
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
        var ancestor = touch.view
        while let view = ancestor {
            if view is UITextInput || view is UIControl { return false }
            if view === gestureRecognizer.view { break }
            ancestor = view.superview
        }
        return true
    }

    func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer) -> Bool {
        true
    }

    @objc private func clearTextSelection() {
        func resignSelection(in view: UIView) {
            if let selector = view as? ReviewSelectionTextView, selector.isFirstResponder {
                selector.resignFirstResponder()
            }
            for child in view.subviews { resignSelection(in: child) }
        }
        if let surface = self.outsideTap.view { resignSelection(in: surface) }
    }
}
