import SwiftUI
import UIKit

func appIconSettingsTitle() -> String {
    aiSettingsLocalized("settings.appIcon.title", "App Icon")
}

struct AppIconSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore

    var body: some View {
        List {
            Section {
                ForEach(AppIconOption.allCases) { option in
                    Button {
                        self.selectAppIcon(option: option)
                    } label: {
                        HStack(spacing: 12) {
                            Image(option.previewImageName)
                                .resizable()
                                .scaledToFit()
                                .frame(width: 40, height: 40)
                                .accessibilityHidden(true)
                            Text(option.title)
                                .foregroundStyle(Color.primary)
                            if option != .default { PremiumCrown(size: 16) }
                            Spacer()
                            if self.store.effectiveAppIcon == option {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                    .accessibilityAddTraits(self.store.effectiveAppIcon == option ? [.isSelected] : [])
                    .accessibilityIdentifier(UITestIdentifier.appIconOptionPrefix + option.rawValue)
                }
            } footer: {
                Text(aiSettingsLocalized(
                    "settings.appIcon.systemAlertNote",
                    "iOS confirms each icon change with an alert."
                ))
            }
            .disabled(!UIApplication.shared.supportsAlternateIcons)

            StylePreviewSection(setting: .appIcon)
        }
        .listStyle(.insetGrouped)
        .accessibilityIdentifier(UITestIdentifier.appIconSettingsScreen)
        .nativeNavigationTitle(appIconSettingsTitle())
    }

    private func selectAppIcon(option: AppIconOption) {
        do {
            try self.store.updateAppIconSelection(option: option)
        } catch {
            self.store.presentTechnicalError(error)
        }
    }
}

#Preview {
    NavigationStack {
        AppIconSettingsView()
            .environment(FlashcardsStore())
            .environment(PremiumPresenter())
    }
}
