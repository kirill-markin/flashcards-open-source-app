import SwiftUI

enum TestPreviewGroup: String, CaseIterable, Sendable {
    case aiChat, premium, styles

    var title: String {
        switch self {
        case .aiChat: aiSettingsLocalized("settings.test.aiChat", "AI Chat")
        case .premium: premiumOfferTitle()
        case .styles: aiSettingsLocalized("settings.test.styles", "Styles")
        }
    }

    var symbol: String {
        switch self {
        case .aiChat: "bubble.left.and.bubble.right"
        case .premium: "crown"
        case .styles: "paintpalette"
        }
    }

    var scenarios: [TestPreviewScenario] {
        switch self {
        case .aiChat: [.oneLeft, .guestLimit, .freeLimit, .premiumLimit, .cardsReady]
        case .premium: [.trial, .noTrial, .stylesUpgrade, .subscription]
        case .styles: [.activeStyles, .expiredStyles, .buyStyles]
        }
    }
}

enum TestPreviewScenario: String, Identifiable {
    case oneLeft, guestLimit, freeLimit, premiumLimit, cardsReady
    case trial, noTrial, stylesUpgrade, subscription
    case activeStyles, expiredStyles, buyStyles

    var id: String { self.rawValue }

    var label: (title: String, detail: String) {
        switch self {
        case .oneLeft:
            (PremiumCopy.oneMessageLeft, aiSettingsLocalized("premium.offer.view", "View Premium"))
        case .guestLimit:
            (localizedCloudAccountStateTitle(.guest), premiumAILimitTitle())
        case .freeLimit:
            (aiSettingsLocalized("settings.test.freeAccount", "Free account"), premiumAILimitTitle())
        case .premiumLimit:
            (premiumOfferTitle(), premiumAILimitTitle())
        case .cardsReady:
            (PremiumCopy.cardsReady(count: TestOfferSample.cards), PremiumCopy.messageHint(TestOfferSample.premiumLimit))
        case .trial:
            (
                aiSettingsLocalized("settings.subscription.status.trial", "Free trial"),
                aiSettingsLocalized("premium.offer.startSevenDayTrial", "Start 7-day free trial")
            )
        case .noTrial:
            (aiSettingsLocalized("settings.test.noTrial", "Without a free trial"), TestOfferSample.standard.terms)
        case .stylesUpgrade:
            (PremiumCopy.stylesPurchased, PremiumCopy.moreAI)
        case .subscription:
            (aiSettingsLocalized("settings.subscription.title", "Subscription"), TestOfferSample.activeStatus)
        case .activeStyles:
            (PremiumCopy.previewTimer(remainingSeconds: 300), PremiumCopy.keepStyles)
        case .expiredStyles:
            (PremiumCopy.defaultsRestored, PremiumCopy.keepPrevious)
        case .buyStyles:
            (PremiumCopy.stylesTitle, PremiumCopy.stylesTerms)
        }
    }
}

struct TestPreviewList: View {
    let group: TestPreviewGroup
    @State private var selected: TestPreviewScenario?

    var body: some View {
        List(self.group.scenarios) { scenario in
            let label = scenario.label
            Button {
                self.selected = scenario
            } label: {
                VStack(alignment: .leading, spacing: 4) {
                    Text(label.title).foregroundStyle(Color.primary)
                    Text(label.detail).font(.subheadline).foregroundStyle(Color.secondary)
                }
                .multilineTextAlignment(.leading)
            }
            .accessibilityIdentifier(UITestIdentifier.testPreviewRowPrefix + scenario.id)
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(self.group.title)
        .sheet(item: self.$selected) { scenario in
            switch scenario {
            case .oneLeft, .guestLimit, .freeLimit, .premiumLimit, .cardsReady:
                TestChatPreview(scenario: scenario)
            case .subscription:
                TestSubscriptionPreview()
            case .activeStyles, .expiredStyles:
                TestStylesPreview(scenario: scenario)
            case .trial, .noTrial, .stylesUpgrade, .buyStyles:
                TestOfferPreview(scenario: scenario, selection: nil, sample: TestOfferSample(now: .now))
            }
        }
    }
}

private struct TestChatPreview: View {
    @Environment(\.dismiss) private var dismiss
    let scenario: TestPreviewScenario
    @State private var showsOffer = false
    @State private var sample = TestOfferSample(now: .now)

    private func message(role: AIChatRole, text: String) -> some View {
        AIChatMessageRow(
            message: AIChatMessage(
                id: role.rawValue, role: role, content: [.text(text)], timestamp: self.sample.timestamp,
                isError: false, errorCode: nil, isStopped: false, cursor: nil, itemId: nil, completedAt: nil
            ),
            isRunActive: false, repairStatus: nil, showsTypingIndicator: false, disclosures: [:],
            onSetDisclosure: { _, _ in }, onExpandContent: {}, onOpenAccountStatus: {}
        )
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    let draft = aiSettingsLocalized("settings.test.samplePrompt", "Create 5 cards about derivatives.")
                    if self.scenario == .cardsReady {
                        self.message(role: .user, text: draft)
                        AIChatCardResultView(
                            count: TestOfferSample.cards, premiumLimit: TestOfferSample.premiumLimit,
                            startReview: { self.dismiss() }, openPremium: { self.showsOffer = true }, hintVisible: {}
                        )
                    } else {
                        self.message(role: .user, text: "f(x) = x²   f′(x) = ?")
                        self.message(role: .assistant, text: "f′(x) = 2x")
                        VStack(alignment: .leading, spacing: 4) {
                            if self.scenario == .oneLeft {
                                AIChatOneLeftNotice(openPremium: { self.showsOffer = true })
                            } else {
                                AIChatLimitNotice(reset: self.sample.reset, openLimit: { self.showsOffer = true })
                            }
                        }
                        .font(.footnote)
                        .aiChatComposerNoticeBackground()
                        Text(draft)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding()
                            .nativeTextInputBackground(cornerRadius: 20, isInteractive: false)
                            .accessibilityIdentifier("testSettings.chat.draft")
                    }
                }
                .frame(maxWidth: 600, alignment: .leading)
                .padding()
            }
            .navigationTitle(TestPreviewGroup.aiChat.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { PremiumCloseToolbar { self.dismiss() } }
        }
        .macModalSheetNavigation()
        .sheet(isPresented: self.$showsOffer) {
            TestOfferPreview(scenario: self.scenario, selection: nil, sample: self.sample)
        }
    }
}

private struct TestStylesPreview: View {
    @Environment(\.dismiss) private var dismiss
    @State private var selection: StylePreview
    @State private var showsOffer = false

    init(scenario: TestPreviewScenario) {
        var selection = StylePreview(now: scenario == .activeStyles ? .now : .distantPast)
        selection.theme = .light
        selection.accentColor = AccountAccentColor(rgb: 0x4D8DFF)
        self._selection = State(initialValue: selection)
    }

    var body: some View {
        NavigationStack {
            TimelineView(.explicit([Date.now, self.selection.expiresAt].sorted())) { context in
                List {
                    if context.date < self.selection.expiresAt {
                        ActiveStylePreviewSection(
                            preview: self.selection, keep: { self.showsOffer = true }, reset: { self.dismiss() }
                        )
                        PremiumCardExample(sample: self.selection)
                    } else {
                        ExpiredStylePreviewSection(preview: self.selection) { self.showsOffer = true }
                    }
                }
                .listStyle(.insetGrouped)
            }
            .navigationTitle(TestPreviewGroup.styles.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { PremiumCloseToolbar { self.dismiss() } }
        }
        .macModalSheetNavigation()
        .sheet(isPresented: self.$showsOffer) {
            TestOfferPreview(scenario: .buyStyles, selection: self.selection, sample: TestOfferSample(now: .now))
        }
    }
}

private struct TestSubscriptionPreview: View {
    @Environment(\.dismiss) private var dismiss
    @State private var sample = TestOfferSample(now: .now)

    var body: some View {
        NavigationStack {
            List {
                Section {
                    PremiumPlanDetails(
                        plan: premiumOfferTitle(), status: TestOfferSample.activeStatus,
                        end: CloudEntitlementEndPresentation(
                            title: aiSettingsLocalized("settings.subscription.renews", "Renews"),
                            value: self.sample.renewal.formatted(date: .long, time: .omitted)
                        )
                    )
                    PremiumMessageUsage(remaining: TestOfferSample.premiumLimit - 24, monthEndsAt: self.sample.reset)
                }
                Section {
                    LabeledContent("App Store") {
                        Text(aiSettingsLocalizedFormat("premium.apple.monthlyProduct", "%@ · Monthly", premiumOfferTitle()))
                    }
                    AppleSubscriptionButtons(isRestoreDisabled: true, restore: {}, manage: {}).disabled(true)
                }
            }
            .listStyle(.insetGrouped)
            .navigationTitle(premiumOfferTitle())
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { PremiumCloseToolbar { self.dismiss() } }
        }
        .macModalSheetNavigation()
    }
}
