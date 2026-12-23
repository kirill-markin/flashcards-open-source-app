import SwiftUI

struct ReviewAnimationsSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    var body: some View {
        List {
            Section {
                AccountPreferenceToggle(
                    title: aiSettingsLocalized(
                        "settings.reviewAnimations.toggle",
                        "Show animations after rating a card"
                    ),
                    isEnabled: self.store.effectiveReviewReactionAnimationsEnabled,
                    accessibilityIdentifier: UITestIdentifier.reviewAnimationsSettingsToggle,
                    save: self.store.updateReviewReactionAnimationsEnabled
                )
            } footer: {
                Text(
                    aiSettingsLocalized(
                        "settings.reviewAnimations.lowPowerMode.footer",
                        "Low Power Mode temporarily disables review animations without changing this setting."
                    )
                )
            }

            StylePreviewSection(setting: .reviewAnimations)
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.reviewAnimationsSettingsScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.reviewAnimations.title", "Review Animations"))
    }
}

#Preview {
    NavigationStack {
        ReviewAnimationsSettingsView()
            .environment(FlashcardsStore())
            .environment(PremiumPresenter())
    }
}
