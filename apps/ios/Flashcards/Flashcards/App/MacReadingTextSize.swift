#if targetEnvironment(macCatalyst)
import SwiftUI
import UIKit

private let macReadingTextLevelUserDefaultsKey: String = "mac-reading-text-level-percent"
private let macReadingTextIndicatorDuration: Duration = .seconds(2)

enum MacReadingTextLevel: Int, CaseIterable, Identifiable {
    case percent80 = 80
    case percent90 = 90
    case percent100 = 100
    case percent110 = 110
    case percent125 = 125
    case percent150 = 150
    case percent175 = 175
    case percent200 = 200

    static let standard: MacReadingTextLevel = .percent100

    var id: Int { self.rawValue }

    var scale: CGFloat { CGFloat(self.rawValue) / 100 }

    var title: String { self.rawValue.formatted(.percent) }

    var larger: MacReadingTextLevel? {
        Self.allCases.first { $0.rawValue > self.rawValue }
    }

    var smaller: MacReadingTextLevel? {
        Self.allCases.last { $0.rawValue < self.rawValue }
    }
}

/// The text size of this app install, shared by every window.
@MainActor
@Observable
final class MacReadingTextSize {
    private(set) var level: MacReadingTextLevel
    private(set) var isIndicatorVisible: Bool = false
    @ObservationIgnored private let userDefaults: UserDefaults
    @ObservationIgnored private var indicatorDismissal: Task<Void, Never>?

    init(userDefaults: UserDefaults) {
        self.userDefaults = userDefaults
        self.level = MacReadingTextLevel(rawValue: userDefaults.integer(forKey: macReadingTextLevelUserDefaultsKey)) ?? .standard
    }

    func select(_ level: MacReadingTextLevel) {
        self.level = level
        self.userDefaults.set(level.rawValue, forKey: macReadingTextLevelUserDefaultsKey)
    }

    /// For commands, whose result can be off screen.
    func selectShowingIndicator(_ level: MacReadingTextLevel) {
        self.select(level)
        UIAccessibility.post(notification: .announcement, argument: level.title)
        self.isIndicatorVisible = true
        self.indicatorDismissal?.cancel()
        self.indicatorDismissal = Task {
            do {
                try await Task.sleep(for: macReadingTextIndicatorDuration)
            } catch {
                return
            }
            self.isIndicatorVisible = false
        }
    }
}

struct MacReadingTextSizeScope: ViewModifier {
    @Environment(MacReadingTextSize.self) private var textSize: MacReadingTextSize

    func body(content: Content) -> some View {
        content.environment(\.readingTextScale, self.textSize.level.scale)
    }
}

struct MacReadingTextSizeIndicator: View {
    @Environment(MacReadingTextSize.self) private var textSize: MacReadingTextSize

    var body: some View {
        ZStack {
            if self.textSize.isIndicatorVisible {
                Text(self.textSize.level.title)
                    .font(.title3.weight(.semibold).monospacedDigit())
                    .padding(.horizontal, 18)
                    .padding(.vertical, 10)
                    .background(.regularMaterial, in: Capsule())
                    .overlay(Capsule().stroke(Color.primary.opacity(0.08), lineWidth: 1))
                    .shadow(color: Color.black.opacity(0.08), radius: 18, y: 8)
                    .padding(.top, 8)
                    .transition(.opacity)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .animation(.easeOut(duration: 0.2), value: self.textSize.isIndicatorVisible)
        .allowsHitTesting(false)
        // The change itself posts a VoiceOver announcement.
        .accessibilityHidden(true)
    }
}
#endif
