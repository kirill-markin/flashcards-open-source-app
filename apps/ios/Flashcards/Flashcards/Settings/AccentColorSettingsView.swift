import SwiftUI

func accentColorSettingsTitle() -> String {
    aiSettingsLocalized("settings.accentColor.title", "Accent color")
}

private struct AccentColorPreset: Identifiable {
    let name: String
    let color: AccountAccentColor

    var id: String { self.color.hex }
}

private func accentColorPresets() -> [AccentColorPreset] {
    [
        AccentColorPreset(name: aiSettingsLocalized("settings.accentColor.default", "Default"), color: .defaultColor),
        AccentColorPreset(name: aiSettingsLocalized("settings.accentColor.blue", "Blue"), color: AccountAccentColor(rgb: 0x4D8DFF)),
        AccentColorPreset(name: aiSettingsLocalized("settings.accentColor.purple", "Purple"), color: AccountAccentColor(rgb: 0xA78BFA)),
        AccentColorPreset(name: aiSettingsLocalized("settings.accentColor.pink", "Pink"), color: AccountAccentColor(rgb: 0xF472B6)),
        AccentColorPreset(name: aiSettingsLocalized("settings.accentColor.teal", "Teal"), color: AccountAccentColor(rgb: 0x2DD4BF)),
        AccentColorPreset(name: aiSettingsLocalized("settings.accentColor.gold", "Gold"), color: AccountAccentColor(rgb: 0xEAB308))
    ]
}

struct AccentColorSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(\.colorScheme) private var colorScheme: ColorScheme

    @State private var incompleteHex: String?
    @State private var guidanceMessage: String = ""
    @State private var isPreparingAccount: Bool = false
    @State private var accountPreparationError: String?
    @State private var accountPreparationAttempt: Int = 0

    private var isUnavailable: Bool {
        self.isPreparingAccount || self.store.canPersistAccountPreferences == false
    }

    var body: some View {
        List {
            Section {
                ForEach(accentColorPresets()) { preset in
                    Button {
                        self.selectColor(preset.color)
                    } label: {
                        HStack {
                            Circle()
                                .fill(preset.color.displayed(colorScheme: self.colorScheme).color)
                                .frame(width: 24, height: 24)
                            Text(preset.name)
                                .foregroundStyle(Color.primary)
                            if preset.color != .defaultColor { PremiumCrown(size: 16) }
                            Spacer()
                            if self.store.selectedAccountAccentColor == preset.color {
                                Image(systemName: "checkmark")
                                    .foregroundStyle(.tint)
                            }
                        }
                    }
                    .accessibilityValue(preset.color.hex)
                    .accessibilityAddTraits(self.store.selectedAccountAccentColor == preset.color ? [.isSelected] : [])
                    .accessibilityIdentifier(UITestIdentifier.accentColorPresetPrefix + preset.color.hex)
                }
            }
            .disabled(self.isUnavailable)

            Section {
                ColorPicker(selection: self.customColorBinding, supportsOpacity: false) {
                    HStack {
                        Text(aiSettingsLocalized("settings.accentColor.custom", "Custom color"))
                            .foregroundStyle(Color.primary)
                        PremiumCrown(size: 16)
                        if self.isCustomSelected {
                            Image(systemName: "checkmark")
                                .foregroundStyle(.tint)
                        }
                        if self.store.pendingAccentColor != nil {
                            ProgressView()
                        }
                    }
                }
                .accessibilityValue(self.store.selectedAccountAccentColor.hex)
                .accessibilityAddTraits(self.isCustomSelected ? [.isSelected] : [])
                .accessibilityIdentifier(UITestIdentifier.accentColorPicker)

                TextField(text: self.hexTextBinding) {
                    Text(verbatim: "HEX (#RRGGBB)")
                }
                .foregroundStyle(Color.primary)
                .font(.body.monospaced())
                .textInputAutocapitalization(.characters)
                .autocorrectionDisabled()
                .accessibilityIdentifier(UITestIdentifier.accentColorHexField)
            }
            .disabled(self.isUnavailable)

            if self.guidanceMessage.isEmpty == false {
                Section {
                    Text(self.guidanceMessage)
                        .foregroundStyle(.secondary)
                }
            }

            if self.store.selectedAccountAccentTextColor != .automatic {
                AccentTextColorPreviewSection()
            }

            if self.isPreparingAccount {
                Section {
                    ProgressView(aiSettingsLocalized("common.loading", "Loading..."))
                }
            }
            if let accountPreparationError {
                Section {
                    Text(accountPreparationError).foregroundStyle(.red)
                    Button(aiSettingsLocalized("common.retry", "Retry")) {
                        self.accountPreparationAttempt += 1
                    }
                    .disabled(self.isPreparingAccount)
                }
            }

            StylePreviewSection(setting: .accentColor)
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(accentColorSettingsTitle())
        .accessibilityIdentifier(UITestIdentifier.accentColorSettingsScreen)
        .task(id: self.accountPreparationAttempt) {
            self.accountPreparationError = nil
            if !self.store.canPersistAccountPreferences {
                self.isPreparingAccount = true
                defer { self.isPreparingAccount = false }
                do {
                    _ = try await self.store.prepareAppleSubscriptionIdentity()
                } catch {
                    guard !Task.isCancelled, !isRequestCancellationError(error: error) else { return }
                    self.accountPreparationError = aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
                        + "\n" + error.localizedDescription
                    return
                }
            }
            do {
                try await self.store.refreshCloudAccountContextIfActive()
            } catch {
                self.handleFailure(error)
            }
        }
        .onChange(of: self.store.accountPreferencesIdentityKey) { _, _ in
            self.guidanceMessage = ""
            self.incompleteHex = nil
        }
    }

    private var isCustomSelected: Bool {
        accentColorPresets().contains { $0.color == self.store.selectedAccountAccentColor } == false
    }

    private var hexTextBinding: Binding<String> {
        Binding(
            get: { self.incompleteHex ?? self.store.selectedAccountAccentColor.hex },
            set: { hex in
                guard let color = AccountAccentColor(hex: hex) else {
                    self.incompleteHex = hex
                    self.guidanceMessage = aiSettingsLocalized(
                        "settings.accentColor.invalidHex",
                        "Enter a color as #RRGGBB, with six hexadecimal digits."
                    )
                    return
                }
                self.selectColor(color)
            }
        )
    }

    private var customColorBinding: Binding<CGColor> {
        Binding(
            get: {
                let rgb = self.store.selectedAccountAccentColor.rgb
                return CGColor(
                    srgbRed: CGFloat((rgb >> 16) & 0xFF) / 255,
                    green: CGFloat((rgb >> 8) & 0xFF) / 255,
                    blue: CGFloat(rgb & 0xFF) / 255,
                    alpha: 1
                )
            },
            set: { color in
                guard let space = CGColorSpace(name: CGColorSpace.sRGB),
                      let converted = color.converted(to: space, intent: .defaultIntent, options: nil),
                      let components = converted.components, components.count == 4 else {
                    self.store.presentTechnicalError(LocalStoreError.validation("The selected color could not be converted to sRGB"))
                    return
                }
                let red = UInt32((min(1, max(0, components[0])) * 255).rounded())
                let green = UInt32((min(1, max(0, components[1])) * 255).rounded())
                let blue = UInt32((min(1, max(0, components[2])) * 255).rounded())
                self.selectColor(AccountAccentColor(rgb: red << 16 | green << 8 | blue))
            }
        )
    }

    private func selectColor(_ color: AccountAccentColor) {
        guard self.isUnavailable == false else { return }
        self.guidanceMessage = ""
        self.incompleteHex = nil
        do {
            try self.store.selectAccentColor(color)
        } catch {
            self.handleFailure(error)
        }
    }

    private func handleFailure(_ error: Error) {
        if isRequestCancellationError(error: error) { return }
        if isRetryableNetworkTransportFailure(error: error) {
            self.guidanceMessage = aiSettingsLocalized("settings.sync.failed.generic", "Sync failed")
        } else if let message = self.store.blockedCloudIdentityConflictMessage(error: error) {
            self.guidanceMessage = message
        } else {
            self.store.presentTechnicalError(error)
        }
    }
}
