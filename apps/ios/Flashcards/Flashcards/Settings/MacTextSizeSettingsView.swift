#if targetEnvironment(macCatalyst)
import SwiftUI

func macTextSizeSettingsTitle() -> String {
    aiSettingsLocalized("settings.textSize.title", "Text size")
}

struct MacTextSizeSettingsView: View {
    @Environment(MacReadingTextSize.self) private var textSize: MacReadingTextSize

    var body: some View {
        List {
            Section {
                ForEach(MacReadingTextLevel.allCases) { level in
                    Button {
                        self.textSize.select(level)
                    } label: {
                        HStack {
                            Text(level.title)
                                .monospacedDigit()
                                .foregroundStyle(Color.primary)
                            Spacer()
                            if self.textSize.level == level {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                    .accessibilityAddTraits(self.textSize.level == level ? [.isSelected] : [])
                    .accessibilityIdentifier(UITestIdentifier.textSizeOptionPrefix + String(level.rawValue))
                }
            } footer: {
                Text(aiSettingsLocalized(
                    "settings.textSize.footer",
                    "Changes the text of cards in Review and of messages in AI chat."
                ))
            }

            Section {
                Button(String(localized: "mac.text_size.default", table: "Foundation")) {
                    self.textSize.select(.standard)
                }
                .disabled(self.textSize.level == .standard)
                .accessibilityIdentifier(UITestIdentifier.textSizeResetButton)
            }
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.textSizeSettingsScreen)
        .nativeNavigationTitle(macTextSizeSettingsTitle())
    }
}

#Preview {
    NavigationStack {
        MacTextSizeSettingsView()
            .environment(MacReadingTextSize(userDefaults: .standard))
    }
}
#endif
