import SwiftUI

struct LaterSettingsView: View {
    @Environment(FlashcardsStore.self) private var store: FlashcardsStore
    @FocusState private var focusedField: ReviewTimingDelay?
    @State private var drafts: [ReviewTimingDelay: ReviewDurationDraft] = [:]

    let hostTab: AppTab

    var body: some View {
        Form {
            Section {
                Toggle(
                    aiSettingsLocalized("settings.later.enabled", "Show the Later button"),
                    isOn: Binding(
                        get: { self.store.reviewTiming.reviewLaterEnabled },
                        set: { self.setLaterEnabled($0) }
                    )
                )
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("settings.later.enabled")
            }

            if self.store.reviewTiming.reviewLaterEnabled {
                Section(aiSettingsLocalized("settings.reviewDuration.section", "Delays")) {
                    self.durationField(.reviewLaterDelaySeconds)
                    self.durationField(.practiceLaterSeconds)
                }
            }
        }
        .nativeNavigationTitle(aiSettingsLocalized("settings.later.title", "Later"))
        .accessibilityIdentifier("settings.later.screen")
        .modifier(ReviewTimingSettingsPresentation(
            screen: .settingsLater,
            hostTab: self.hostTab,
            focusedField: self.$focusedField,
            drafts: self.$drafts
        ))
    }

    private func durationField(_ delay: ReviewTimingDelay) -> ReviewDurationField {
        ReviewDurationField(delay: delay, editor: .later, focusedField: self.$focusedField, draft: self.$drafts[delay])
    }

    private func setLaterEnabled(_ enabled: Bool) {
        guard enabled != self.store.reviewTiming.reviewLaterEnabled else { return }
        self.focusedField = nil
        do {
            try self.store.updateReviewTiming(.reviewLaterEnabled(enabled), editor: .later)
            Analytics.track(.reviewLaterToggled(enabled: enabled))
        } catch {
            self.store.presentReviewTimingFailure(error, action: .toggleLater)
        }
    }
}
