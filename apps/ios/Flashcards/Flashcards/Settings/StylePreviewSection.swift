import SwiftUI

private extension UITestIdentifier {
    static let stylePreviewTimer = "stylePreview.timer"
    static let stylePreviewKeep = "stylePreview.keep"
    static let stylePreviewReset = "stylePreview.reset"
    static let stylePreviewKeepPrevious = "stylePreview.keepPrevious"
}

struct PremiumCrown: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(\.colorScheme) private var colorScheme
    let size: CGFloat

    var body: some View {
        if self.store.cloudEntitlement?.isKnownFree == true {
            Image(systemName: "crown.fill")
                .resizable()
                .scaledToFit()
                .frame(width: self.size, height: self.size)
                .foregroundStyle(AccountAccentColor(rgb: self.colorScheme == .dark ? 0xFFD047 : 0xB47B00).color)
                .accessibilityLabel(PremiumCopy.crownLabel)
        }
    }
}

extension AnalyticsStyleEntryPoint {
    var settingsTitle: String {
        switch self {
        case .theme: themeSettingsTitle()
        case .accentColor: accentColorSettingsTitle()
        case .accentTextColor: accentTextColorSettingsTitle()
        case .reviewAnimations: aiSettingsLocalized("settings.row.reviewAnimations", "Review Animations")
        case .aiChatSuggestions: aiSettingsLocalized("settings.row.aiChatSuggestions", "AI Chat Suggestions")
        case .appIcon: appIconSettingsTitle()
        }
    }

    fileprivate var keepEntryPoint: AnalyticsPaywallEntryPoint {
        switch self {
        case .theme: .theme
        case .accentColor: .accentColor
        case .accentTextColor: .accentTextColor
        case .reviewAnimations: .reviewAnimations
        case .aiChatSuggestions: .aiChatSuggestions
        case .appIcon: .appIcon
        }
    }
}

extension PremiumPresenter {
    func requestStylePreviewKeep(_ preview: StylePreview, setting: AnalyticsStyleEntryPoint?, store: FlashcardsStore) {
        guard preview == (store.activeStylePreview ?? store.expiredStylePreview),
              let entry = setting ?? preview.changedSettings.first, preview.changedSettings.contains(entry) else { return }
        do {
            let presentationId = self.present(
                reason: .premiumFeature(requiredTierRank: premiumTierRank),
                analyticsEntryPoint: entry.keepEntryPoint,
                entitlement: store.cloudEntitlement,
                identity: try store.appleSubscriptionIdentity()
            )
            Analytics.track(
                .stylePreviewKeepRequested(previewId: preview.id, presentationId: presentationId),
                screen: store.currentVisibleAnalyticsSurface
            )
        } catch {
            store.presentTechnicalError(error)
        }
    }
}

struct StylePreviewCountdown<Content: View>: View {
    let preview: StylePreview
    @ViewBuilder let content: (Int) -> Content

    var body: some View {
        let start = self.preview.expiresAt.addingTimeInterval(-TimeInterval(self.preview.remainingSeconds(at: .now)))
        TimelineView(.periodic(from: start, by: 1)) { context in
            self.content(self.preview.remainingSeconds(at: context.date))
        }
    }
}

struct StylePreviewSection: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(PremiumPresenter.self) private var presenter: PremiumPresenter
    let setting: AnalyticsStyleEntryPoint?

    var body: some View {
        if let preview = self.store.activeStylePreview, self.includesSetting(preview) {
            ActiveStylePreviewSection(preview: preview, keep: {
                self.presenter.requestStylePreviewKeep(preview, setting: self.setting, store: self.store)
            }, reset: {
                do {
                    try self.store.resetStylePreview()
                } catch {
                    self.store.presentTechnicalError(error)
                }
            })
        } else if let preview = self.store.expiredStylePreview, self.includesSetting(preview) {
            ExpiredStylePreviewSection(preview: preview) {
                self.presenter.requestStylePreviewKeep(preview, setting: self.setting, store: self.store)
            }
        }
    }

    private func includesSetting(_ preview: StylePreview) -> Bool {
        guard let setting else { return true }
        return preview.changedSettings.contains(setting)
    }
}

struct ActiveStylePreviewSection: View {
    let preview: StylePreview
    let keep: () -> Void
    let reset: () -> Void

    var body: some View {
        Section {
            VStack(alignment: .leading, spacing: 6) {
                StylePreviewCountdown(preview: preview) { seconds in
                    Text(PremiumCopy.previewTimer(remainingSeconds: seconds))
                        .font(.headline.monospacedDigit())
                        .accessibilityIdentifier(UITestIdentifier.stylePreviewTimer)
                        .accessibilityLabel(PremiumCopy.previewRemaining(remainingSeconds: seconds))
                        .accessibilityAddTraits(.updatesFrequently)
                }
                Text(PremiumCopy.previewExplanation)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
            Button(PremiumCopy.keepStyles, action: self.keep)
                .tint(Color.primary)
                .accessibilityIdentifier(UITestIdentifier.stylePreviewKeep)
            Button(PremiumCopy.restoreDefaults, action: self.reset)
                .tint(Color.primary)
                .accessibilityIdentifier(UITestIdentifier.stylePreviewReset)
        }
    }
}

struct ExpiredStylePreviewSection: View {
    let preview: StylePreview
    let keep: () -> Void

    var body: some View {
        Section {
            Text(PremiumCopy.defaultsRestored).font(.headline)
            if let theme = preview.theme {
                LabeledContent(AnalyticsStyleEntryPoint.theme.settingsTitle, value: theme.title)
            }
            if let color = preview.accentColor {
                LabeledContent(AnalyticsStyleEntryPoint.accentColor.settingsTitle, value: color.hex)
            }
            if let textColor = preview.accentTextColor {
                LabeledContent(accentTextColorSettingsTitle(), value: textColor.title)
            }
            if let enabled = preview.reviewReactionAnimationsEnabled {
                LabeledContent(AnalyticsStyleEntryPoint.reviewAnimations.settingsTitle, value: self.toggleValue(enabled))
            }
            if let enabled = preview.aiChatComposerSuggestionsEnabled {
                LabeledContent(AnalyticsStyleEntryPoint.aiChatSuggestions.settingsTitle, value: self.toggleValue(enabled))
            }
            if let icon = preview.appIcon {
                LabeledContent(AnalyticsStyleEntryPoint.appIcon.settingsTitle, value: icon.title)
            }
            Button(PremiumCopy.keepPrevious, action: self.keep)
                .tint(Color.primary)
                .accessibilityIdentifier(UITestIdentifier.stylePreviewKeepPrevious)
        }
    }

    private func toggleValue(_ enabled: Bool) -> String {
        enabled ? aiSettingsLocalized("common.on", "On") : aiSettingsLocalized("common.off", "Off")
    }
}
