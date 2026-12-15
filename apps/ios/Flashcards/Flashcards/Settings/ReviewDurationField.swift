import SwiftUI

struct ReviewTimingSettingsPresentation: ViewModifier {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(AppNavigationModel.self) private var navigation: AppNavigationModel
    @Environment(\.scenePhase) private var scenePhase: ScenePhase

    let screen: AnalyticsSurface
    let hostTab: AppTab
    let focusedField: FocusState<ReviewTimingDelay?>.Binding
    @Binding var drafts: [ReviewTimingDelay: ReviewDurationDraft]

    private var isVisible: Bool {
        guard self.navigation.selectedTab == self.hostTab else { return false }
        return self.hostTab != .settings || self.navigation.visibleSettingsAnalyticsSurface == self.screen
    }

    func body(content: Content) -> some View {
        content
            .nativeBottomBar(alignment: .trailing) {
                if self.focusedField.wrappedValue != nil {
                    Button(aiSettingsLocalized("common.done", "Done")) {
                        self.focusedField.wrappedValue = nil
                    }
                    .nativeActionButtonStyle()
                    .padding(.horizontal, 16)
                    .padding(.vertical, 8)
                }
            }
            .onChange(of: self.isVisible, initial: true) { _, visible in
                if visible {
                    Analytics.trackScreenViewed(self.screen)
                } else {
                    self.focusedField.wrappedValue = nil
                }
            }
            .onChange(of: self.store.reviewDurationOwner) {
                self.drafts.removeAll()
            }
            .onChange(of: self.scenePhase) { _, phase in
                if phase == .background {
                    self.focusedField.wrappedValue = nil
                }
            }
            .onDisappear {
                self.focusedField.wrappedValue = nil
                if self.navigation.selectedTab == self.hostTab,
                   self.hostTab == .review || self.navigation.visibleSettingsAnalyticsSurface == .settings {
                    Analytics.trackScreenViewedOnDismiss(of: self.screen, restoring: analyticsSurface(tab: self.hostTab))
                }
            }
    }
}

struct ReviewDurationField: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @Environment(\.locale) private var locale: Locale
    let delay: ReviewTimingDelay
    let editor: ReviewTimingEditor
    let focusedField: FocusState<ReviewTimingDelay?>.Binding
    @Binding var draft: ReviewDurationDraft?

    private var control: AnalyticsReviewTimingControl {
        self.editor.control(for: self.delay)
    }

    private var unit: ReviewDurationUnit {
        self.delay == .reviewLaterDelaySeconds ? .hours : .minutes
    }

    private var name: String {
        switch self.control {
        case .reviewLater: aiSettingsLocalized("settings.later.review", "Review")
        case .practiceLaterInLaterSettings: aiSettingsLocalized("settings.practice.title", "Practice")
        case .practiceAgain: localizedReviewRatingTitle(rating: .again)
        case .practiceHard: localizedReviewRatingTitle(rating: .hard)
        case .practiceGood: localizedReviewRatingTitle(rating: .good)
        case .practiceEasy: localizedReviewRatingTitle(rating: .easy)
        case .practiceLaterInPracticeSettings: aiSettingsLocalized("settings.later.title", "Later")
        }
    }

    private var title: String {
        switch self.unit {
        case .hours: aiSettingsLocalizedFormat("settings.reviewDuration.hours", "%@ (hours)", self.name)
        case .minutes: aiSettingsLocalizedFormat("settings.reviewDuration.minutes", "%@ (minutes)", self.name)
        }
    }

    private var seconds: Int {
        self.store.reviewTiming[keyPath: self.delay.keyPath]
    }

    private var accessibleDuration: String {
        let units: Set<Duration.UnitsFormatStyle.Unit> = self.unit == .hours
            ? [.hours, .minutes, .seconds] : [.minutes, .seconds]
        return Duration.seconds(self.seconds).formatted(.units(allowed: units, width: .wide).locale(self.locale))
    }

    private var text: Binding<String> {
        Binding(
            get: { self.draft?.text ?? self.unit.formatted(seconds: self.seconds, locale: self.locale) },
            set: { text in
                self.draft = ReviewDurationDraft(text: text, owner: self.store.reviewDurationOwner)
            }
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(self.title)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityHidden(true)

            TextField("", text: self.text, prompt: Text(self.unit.clockText(seconds: self.seconds, locale: self.locale)))
                .keyboardType(.numbersAndPunctuation)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused(self.focusedField, equals: self.delay)
                .submitLabel(.done)
                .onSubmit { self.focusedField.wrappedValue = nil }
                .accessibilityLabel(self.title)
                .accessibilityHint(self.draft?.validationError?.message ?? "")
                .accessibilityValue(
                    self.accessibleDuration,
                    isEnabled: self.draft == nil && self.focusedField.wrappedValue != self.delay
                )
                .accessibilityIdentifier("settings.reviewTiming.\(self.delay.rawValue)")
                .frame(minHeight: appMinimumTouchTarget)

            if let validationError = self.draft?.validationError {
                Text(validationError.message)
                    .font(.footnote)
                    .foregroundStyle(.red)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .onChange(of: self.focusedField.wrappedValue) { previous, _ in
            if previous == self.delay {
                self.saveDraft()
            }
        }
        .onDisappear {
            self.saveDraft()
        }
    }

    private func saveDraft() {
        guard let draft, draft.owner == self.store.reviewDurationOwner, draft.validationError == nil else { return }
        let seconds: Int
        do {
            seconds = try self.unit.parse(draft.text, locale: self.locale)
        } catch {
            self.draft?.validationError = error
            Analytics.track(.reviewTimingInvalid(control: self.control))
            return
        }

        self.draft = nil
        guard seconds != self.seconds else { return }
        do {
            try self.store.updateReviewTiming(.delay(self.delay, seconds: seconds), editor: self.editor)
            Analytics.track(.reviewTimingSaved(control: self.control, delaySeconds: seconds))
        } catch {
            self.store.presentReviewTimingFailure(error, action: .saveTiming(control: self.control))
        }
    }
}

private struct ReviewDurationOwner: Equatable {
    let account: String?
    let installation: String?
    let server: UUID
}

struct ReviewDurationDraft {
    let text: String
    fileprivate let owner: ReviewDurationOwner
    fileprivate var validationError: ReviewDurationError?
}

private enum ReviewDurationUnit: Int {
    case hours = 3_600
    case minutes = 60

    // Whole seconds need at most four decimal places in hours if the decimal terminates.
    // Use H:MM:SS or M:SS for the rest so even one second round-trips exactly.
    private static let scale = 10_000

    func formatted(seconds: Int, locale: Locale) -> String {
        if (seconds * Self.scale).isMultiple(of: self.rawValue) {
            let value = Decimal(seconds) / Decimal(self.rawValue)
            return value.formatted(.number.grouping(.never).precision(.fractionLength(0...4)).locale(locale))
        }
        return self.clockText(seconds: seconds, locale: locale)
    }

    func clockText(seconds: Int, locale: Locale) -> String {
        let leading = (seconds / self.rawValue).formatted(.number.grouping(.never).locale(locale))
        let remainder = self == .hours ? [seconds / 60 % 60, seconds % 60] : [seconds % 60]
        let parts = remainder.map { $0.formatted(.number.precision(.integerLength(2)).locale(locale)) }
        return ([leading] + parts).joined(separator: ":")
    }

    func parse(_ text: String, locale: Locale) throws(ReviewDurationError) -> Int {
        var normalized = ""
        for character in text.trimmingCharacters(in: .whitespacesAndNewlines) {
            if character.unicodeScalars.count == 1, character.unicodeScalars.first?.properties.numericType == .decimal,
               let digit = character.wholeNumberValue {
                normalized += String(digit)
            } else if String(character) == locale.decimalSeparator {
                normalized.append(".")
            } else if character == ":" {
                normalized.append(":")
            } else {
                throw .invalid
            }
        }

        let seconds = try normalized.contains(":")
            ? self.clockSeconds(normalized)
            : self.decimalSeconds(normalized)
        guard seconds > 0 else { throw .invalid }
        guard ReviewTimingPreferences.validSeconds.contains(seconds) else { throw .tooLong }
        return seconds
    }

    private func decimalSeconds(_ text: String) throws(ReviewDurationError) -> Int {
        let parts = text.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count <= 2, parts.last?.isEmpty == false else { throw .invalid }
        let fraction = parts.count == 2 ? parts[1] : ""
        guard fraction.dropFirst(4).allSatisfy({ $0 == "0" }) else { throw .invalid }
        let digits = parts[0] + (fraction.prefix(4) + "0000").prefix(4)
        guard let scaled = Int(digits),
              scaled <= ReviewTimingPreferences.validSeconds.upperBound * Self.scale / self.rawValue else {
            throw .tooLong
        }
        let scaledSeconds = scaled * self.rawValue
        guard scaledSeconds.isMultiple(of: Self.scale) else { throw .invalid }
        return scaledSeconds / Self.scale
    }

    private func clockSeconds(_ text: String) throws(ReviewDurationError) -> Int {
        let parts = text.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == (self == .hours ? 3 : 2), !parts[0].isEmpty, !text.contains(".") else {
            throw .invalid
        }
        guard var seconds = Int(parts[0]), seconds <= ReviewTimingPreferences.validSeconds.upperBound / self.rawValue else {
            throw .tooLong
        }
        for part in parts.dropFirst() {
            guard part.count == 2, let value = Int(part), value < 60 else { throw .invalid }
            seconds = seconds * 60 + value
        }
        return seconds
    }
}

private enum ReviewDurationError: Error {
    case invalid
    case tooLong

    var message: String {
        switch self {
        case .invalid:
            aiSettingsLocalized(
                "settings.reviewDuration.invalid",
                "Enter a positive duration that equals a whole number of seconds."
            )
        case .tooLong:
            aiSettingsLocalized("settings.reviewDuration.tooLong", "Enter a shorter delay.")
        }
    }
}

@MainActor
extension FlashcardsStore {
    fileprivate var reviewDurationOwner: ReviewDurationOwner {
        ReviewDurationOwner(
            account: self.accountPreferencesIdentityKey,
            installation: self.cloudSettings?.installationId,
            server: self.cloudServerIdentityRevision
        )
    }

    func presentReviewTimingFailure(_ error: Error, action: AnalyticsReviewAction) {
        let reason: AnalyticsReviewActionFailureReason
        switch technicalErrorPresentationSource(error: error) {
        case LocalStoreError.storageFull:
            reason = .storageFull
        case LocalStoreError.uninitialized, is PendingGuestUpgradeLocalMutationError:
            reason = .unavailable
        default:
            reason = .storageError
        }
        Analytics.track(.reviewActionFailed(action: action, reason: reason))
        self.presentTechnicalError(error)
    }
}
