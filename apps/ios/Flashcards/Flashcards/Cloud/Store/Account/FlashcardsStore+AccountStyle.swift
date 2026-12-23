import SwiftUI

struct CompanionAccent: Hashable {
    let color: AccountAccentColor
    let textColor: AccountAccentTextColor
}

@MainActor
extension FlashcardsStore {
    var canCustomizeStyle: Bool {
        self.cloudEntitlement?.hasStyleAccess ?? true
    }

    var savedCompanionAccent: CompanionAccent {
        guard self.canCustomizeStyle else {
            return CompanionAccent(color: .defaultColor, textColor: .automatic)
        }
        return CompanionAccent(color: self.accountPreferences.accentColor, textColor: self.accountPreferences.accentTextColor)
    }

    var effectiveAccountAccentColor: AccountAccentColor {
        guard self.canCustomizeStyle else { return .defaultColor }
        if let pending = self.pendingAccentColor, pending.identityKey == self.accountPreferencesIdentityKey {
            return pending.color
        }
        return self.displayedStylePreview?.accentColor ?? self.accountPreferences.accentColor
    }

    var selectedAccountAccentColor: AccountAccentColor {
        self.activeStylePreview?.accentColor ?? self.effectiveAccountAccentColor
    }

    func displayedAccountAccentColor(colorScheme: ColorScheme) -> AccountAccentColor {
        self.selectedAccountAccentColor.displayed(colorScheme: colorScheme)
    }

    var effectiveAccountAccentTextColor: AccountAccentTextColor {
        guard self.canCustomizeStyle else { return .automatic }
        if let pending = self.pendingAccentTextColor, pending.identityKey == self.accountPreferencesIdentityKey {
            return pending.color
        }
        return self.displayedStylePreview?.accentTextColor ?? self.accountPreferences.accentTextColor
    }

    var selectedAccountAccentTextColor: AccountAccentTextColor {
        self.activeStylePreview?.accentTextColor ?? self.effectiveAccountAccentTextColor
    }

    var effectiveAccountThemeSelection: AccountThemeSelection {
        if let theme = self.displayedStylePreview?.theme { return theme }
        guard self.canCustomizeStyle else { return .defaultSelection }
        return AccountThemeSelection(
            theme: self.accountPreferences.theme,
            followSystemAppearance: self.accountPreferences.followSystemAppearance
        )
    }
}
