import SwiftUI

struct AIChatSuggestionsSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    var body: some View {
        List {
            Section {
                Toggle(
                    aiSettingsLocalized(
                        "settings.aiChatSuggestions.toggle",
                        "Show composer suggestions"
                    ),
                    isOn: Binding(
                        get: {
                            store.effectiveAIChatComposerSuggestionsEnabled
                        },
                        set: { isEnabled in
                            self.selectAIChatSuggestionsEnabled(isEnabled: isEnabled)
                        }
                    )
                )
                .accessibilityIdentifier(UITestIdentifier.aiChatSuggestionsSettingsToggle)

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

    private func selectAIChatSuggestionsEnabled(isEnabled: Bool) {
        do {
            try store.updateAIChatComposerSuggestionsEnabled(isEnabled: isEnabled)
        } catch {
            self.store.presentTechnicalError(error)
        }
    }
}

#Preview {
    NavigationStack {
        AIChatSuggestionsSettingsView()
            .environment(FlashcardsStore())
            .environment(PremiumPresenter())
    }
}
