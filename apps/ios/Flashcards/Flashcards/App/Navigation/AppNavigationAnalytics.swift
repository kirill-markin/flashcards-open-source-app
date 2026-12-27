import SwiftUI

extension AppNavigationModel {
    func visibleAnalyticsSurface(tab: AppTab) -> AnalyticsSurface {
        switch tab {
        case .library: self.visibleLibraryAnalyticsSurface
        case .settings: self.visibleSettingsAnalyticsSurface
        case .ai: self.visibleAIAnalyticsSurface
        default: analyticsSurface(tab: tab)
        }
    }

    var visibleAIAnalyticsSurface: AnalyticsSurface {
        guard !self.aiPath.isEmpty else { return .ai }
        var instructionsPath = self.aiPath
        instructionsPath.removeLast()
        instructionsPath.append(AIChatCustomInstructionsRoute())
        return self.aiPath == instructionsPath ? .settingsChatInstructions : .ai
    }

    // Catalyst's NavigationPath exposes equality but not its last destination.
    private static let settingsAnalyticsPaths: [(SettingsNavigationPath, AnalyticsSurface)] = {
        let pages: [(SettingsNavigationDestination, AnalyticsSurface)] = [
            (.subscription, .settingsSubscription),
            (.currentWorkspace, .settingsCurrentWorkspace),
            (.chatCustomInstructions, .settingsChatInstructions),
            (.theme, .settingsTheme),
            (.accentColor, .settingsAccentColor),
            (.accentTextColor, .settingsAccentTextColor),
            (.reviewAnimations, .settingsReviewAnimations),
            (.aiChatSuggestions, .settingsAIChatSuggestions),
            (.appIcon, .settingsAppIcon),
            (.ownOpenAIKey, .settingsOwnOpenAIKey),
            (.leaderboardParticipation, .settingsLeaderboardParticipation),
            (.productAnalytics, .settingsAnalytics),
            (.offlineMedia, .settingsOfflineMedia),
            (.language, .settingsLanguage),
            (.feedback, .settingsFeedback),
            (.device, .settingsDevice),
            (.access, .settingsAccess),
            (.accessPermissionDetail(.camera), .settingsAccessCamera),
            (.accessPermissionDetail(.microphone), .settingsAccessMicrophone),
            (.accessPermissionDetail(.photos), .settingsAccessPhotoLibrary),
            (.notifications, .settingsNotifications),
            (.later, .settingsLater),
            (.practice, .settingsPractice),
            (.workspaceScheduler, .settingsScheduling),
            (.accountStatus, .settingsAccount),
            (.accountLegal, .settingsLegal),
            (.accountSupport, .settingsSupport),
            (.accountOpenSource, .settingsOpenSource),
            (.accountServer, .settingsServer),
            (.accountAgentConnections, .settingsAgentConnections),
            (.accountDangerZone, .settingsDangerZone),
            (.resetStudyProgress, .settingsResetStudyProgress),
            (.deleteCurrentWorkspace, .settingsDeleteCurrentWorkspace)
        ]
        let paths = pages.map { destination, surface in
            (SettingsNavigationPath(makeSettingsNavigationPath(destination: destination)), surface)
        }
        return paths + [
            (SettingsNavigationPath([SettingsNavigationDestination.offlineMedia, .accountStatus]), .settingsAccount),
            (SettingsNavigationPath([SettingsNavigationDestination.accountStatus, .accountServer]), .settingsServer),
            (SettingsNavigationPath([SettingsNavigationDestination.offlineMedia, .accountStatus, .accountServer]), .settingsServer)
        ]
    }()

    var visibleSettingsAnalyticsSurface: AnalyticsSurface {
        let path = self.settingsPath
        guard !path.isEmpty else { return .settings }
        #if targetEnvironment(macCatalyst)
        if path == SettingsNavigationPath([SettingsNavigationDestination.textSize]) { return .settingsTextSize }
        #endif
        return Self.settingsAnalyticsPaths.first { $0.0 == path }?.1 ?? .settings
    }

    // Only NavigationStack writes through this binding. Programmatic routes set libraryPath directly.
    var libraryLinkPath: LibraryNavigationPath {
        get { self.libraryPath }
        set {
            if newValue.count == self.libraryPath.count + 1, let destination = self.transferDestination(in: newValue) {
                self.trackLibraryTransferSelection(destination, from: .library)
            }
            self.libraryPath = newValue
        }
    }

    private func transferDestination(in path: LibraryNavigationPath) -> LibraryNavigationDestination? {
        #if targetEnvironment(macCatalyst)
        guard path.count == 1 else { return nil }
        let destinations: [LibraryNavigationDestination]
        switch self.librarySection {
        case .importData:
            destinations = [.importFormat(.nibomo), .importFormat(.spreadsheet)]
                + AIImportSource.allCases.map { .importFormat(.aiImport($0)) }
        case .exportData:
            destinations = [.exportFormat(.nibomo), .exportFormat(.anki)]
        default:
            return nil
        }
        return destinations.first { path == LibraryNavigationPath([$0]) }
        #else
        return path.last
        #endif
    }

    func trackLibraryTransferSelection(_ destination: LibraryNavigationDestination, from tab: AppTab) {
        switch destination {
        case .importData:
            Analytics.track(.importOpened, screen: self.visibleAnalyticsSurface(tab: tab))
        case .exportData:
            Analytics.track(.exportOpened, screen: self.visibleAnalyticsSurface(tab: tab))
        case .importFormat(let source):
            Analytics.track(.importSourceSelected(source: source), screen: .libraryImport)
        case .exportFormat(let format):
            Analytics.track(.exportFormatSelected(format: format), screen: .libraryExport)
        default:
            break
        }
    }

    var visibleLibraryAnalyticsSurface: AnalyticsSurface {
        #if targetEnvironment(macCatalyst)
        let root = self.librarySection?.destination
        let isRoot = self.libraryPath.isEmpty
        #else
        let root = self.libraryPath.first
        let isRoot = self.libraryPath.count == 1
        #endif
        switch root {
        case .cards: return .cards
        case .tags, .tagDetail: return .tags
        case .decks: return isRoot ? .decks : .deckDetail
        case .deckDetail: return .deckDetail
        case .deckCatalog: return isRoot ? .catalog : .catalogDeck
        case .catalogDeck: return .catalogDeck
        case .importData, .importFormat:
            if root == .importData && isRoot { return .libraryImport }
            if self.libraryPageIs(.importFormat(.nibomo)) { return .libraryImportNibomo }
            if self.libraryPageIs(.importFormat(.spreadsheet)) { return .libraryImportSpreadsheet }
            return .libraryImportSource
        case .exportData, .exportFormat:
            if root == .exportData && isRoot { return .libraryExport }
            return self.libraryPageIs(.exportFormat(.anki)) ? .libraryExportAnki : .libraryExportNibomo
        case nil: return .library
        }
    }

    private func libraryPageIs(_ destination: LibraryNavigationDestination) -> Bool {
        #if targetEnvironment(macCatalyst)
        self.libraryPath == LibraryNavigationPath([destination])
        #else
        self.libraryPath.last == destination
        #endif
    }
}
