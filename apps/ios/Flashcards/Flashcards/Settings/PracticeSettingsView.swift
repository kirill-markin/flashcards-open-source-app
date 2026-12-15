import SwiftUI

struct PracticeSettingsView: View {
    @FocusState private var focusedField: ReviewTimingDelay?
    @State private var drafts: [ReviewTimingDelay: ReviewDurationDraft] = [:]

    let hostTab: AppTab

    var body: some View {
        Form {
            Section(aiSettingsLocalized("settings.reviewDuration.section", "Delays")) {
                self.durationField(.practiceAgainSeconds)
                self.durationField(.practiceHardSeconds)
                self.durationField(.practiceGoodSeconds)
                self.durationField(.practiceEasySeconds)
                self.durationField(.practiceLaterSeconds)
            }
        }
        .nativeNavigationTitle(aiSettingsLocalized("settings.practice.title", "Practice"))
        .accessibilityIdentifier("settings.practice.screen")
        .modifier(ReviewTimingSettingsPresentation(
            screen: .settingsPractice,
            hostTab: self.hostTab,
            focusedField: self.$focusedField,
            drafts: self.$drafts
        ))
    }

    private func durationField(_ delay: ReviewTimingDelay) -> ReviewDurationField {
        ReviewDurationField(delay: delay, editor: .practice, focusedField: self.$focusedField, draft: self.$drafts[delay])
    }
}
