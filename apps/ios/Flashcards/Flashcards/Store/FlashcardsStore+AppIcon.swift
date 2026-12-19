import Foundation
import UIKit

private let appIconSelectionUserDefaultsKey: String = "app-icon-selection"

/// Home Screen icons. A new icon is one more case, its `.icon` document listed in
/// `ASSETCATALOG_COMPILER_ALTERNATE_APPICON_NAMES`, and a preview image set.
enum AppIconOption: String, CaseIterable, Codable, Identifiable, Sendable {
    case `default` = "default"
    case light = "light"

    var id: String {
        self.rawValue
    }

    var alternateIconName: String? {
        switch self {
        case .default:
            return nil
        case .light:
            return "AppIcon-Light"
        }
    }

    var previewImageName: String {
        switch self {
        case .default:
            return "AppIconPreviewDefault"
        case .light:
            return "AppIconPreviewLight"
        }
    }

    var title: String {
        switch self {
        case .default:
            return aiSettingsLocalized("settings.appIcon.default", "Default")
        case .light:
            return aiSettingsLocalized("settings.appIcon.light", "Light")
        }
    }
}

func loadAppIconSelection(userDefaults: UserDefaults) -> AppIconOption {
    guard let rawValue = userDefaults.string(forKey: appIconSelectionUserDefaultsKey) else {
        return .default
    }

    // An unknown value was written by a newer build whose icon this build does not ship.
    return AppIconOption(rawValue: rawValue) ?? .default
}

extension FlashcardsStore {
    var effectiveAppIcon: AppIconOption {
        self.activeStylePreview?.appIcon ?? (self.canCustomizeStyle ? self.appIconSelection : .default)
    }

    func updateAppIconSelection(option: AppIconOption) throws -> Void {
        guard self.canCustomizeStyle else {
            guard UIApplication.shared.supportsAlternateIcons else { return }
            try self.editStylePreview { $0.appIcon = option == .default ? nil : option }
            self.applyEffectiveAppIcon()
            return
        }
        try self.acknowledgePaidStyleEdit(\.appIcon)
        self.storeAppIconSelection(option: option)
    }

    func storeAppIconSelection(option: AppIconOption) -> Void {
        self.appIconSelection = option
        self.userDefaults.set(option.rawValue, forKey: appIconSelectionUserDefaultsKey)
        self.applyEffectiveAppIcon()
    }

    // iOS presents a system alert even when the change only restores the default.
    func applyEffectiveAppIcon() -> Void {
        guard !self.isAppIconChangeInFlight else { return }
        self.isAppIconChangeInFlight = true
        Task { @MainActor in
            let app = UIApplication.shared
            let target = self.effectiveAppIcon
            defer {
                self.isAppIconChangeInFlight = false
                if target != self.effectiveAppIcon { self.applyEffectiveAppIcon() }
            }
            guard app.supportsAlternateIcons, app.applicationState == .active,
                  app.connectedScenes.contains(where: { $0.activationState == .foregroundActive }),
                  self.currentVisibleTab != .review,
                  app.alternateIconName != target.alternateIconName else { return }
            do {
                try await app.setAlternateIconName(target.alternateIconName)
                guard app.alternateIconName == target.alternateIconName else {
                    throw LocalStoreError.validation(
                        "The system kept \(app.alternateIconName ?? "the default icon") after requesting \(target.rawValue)"
                    )
                }
            } catch {
                FlashcardsObservability.captureSilentFailure(
                    error: error,
                    scope: IOSObservationScope(
                        feature: .appIcon,
                        userId: self.cloudSettings?.linkedUserId,
                        workspaceId: self.workspace?.workspaceId,
                        requestId: nil,
                        clientRequestId: nil,
                        sessionId: nil,
                        runId: nil,
                        cloudState: self.cloudSettings?.cloudState,
                        configurationMode: try? self.currentCloudServiceConfiguration().mode
                    ),
                    action: "app_icon_apply",
                    stage: "set_alternate_icon_name_\(target.rawValue)",
                    statusCode: nil,
                    backendCode: nil,
                    requestId: nil
                )
            }
        }
    }
}
