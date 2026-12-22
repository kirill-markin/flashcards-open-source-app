import SwiftUI

struct AIChatSuggestionsSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    var body: some View {
        List {
            Section {
                AccountPreferenceToggle(
                    title: aiSettingsLocalized(
                        "settings.aiChatSuggestions.toggle",
                        "Show composer suggestions"
                    ),
                    isEnabled: self.store.effectiveAIChatComposerSuggestionsEnabled,
                    accessibilityIdentifier: UITestIdentifier.aiChatSuggestionsSettingsToggle,
                    save: self.store.updateAIChatComposerSuggestionsEnabled
                )

                Text(
                    aiSettingsLocalized(
                        "settings.aiChatSuggestions.description",
                        "When this is off, AI chat does not show suggested prompts above the composer."
                    )
                )
                .foregroundStyle(.secondary)
            }

            StylePreviewSection(setting: .aiChatSuggestions)
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.aiChatSuggestionsSettingsScreen)
        .nativeNavigationTitle(aiSettingsLocalized("settings.aiChatSuggestions.title", "AI Chat Suggestions"))
    }
}

#Preview {
    NavigationStack {
        AIChatSuggestionsSettingsView()
            .environment(FlashcardsStore())
            .environment(PremiumPresenter())
    }
}
