import SwiftUI

private let thirdPartyNoticesUrl: String = "https://github.com/kirill-markin/flashcards-open-source-app/blob/main/THIRD_PARTY_NOTICES.md"

struct AccountOpenSourceView: View {
    var body: some View {
        List {
            Section(aiSettingsLocalized("settings.account.openSource.section.openSource", "Open Source")) {
                Text(
                    aiSettingsLocalized(
                        "settings.account.openSource.description",
                        "This app and the backend are fully open source. You can inspect the code, use the MIT license, and run the full stack on your own servers."
                    )
                )
                    .foregroundStyle(.secondary)
            }

            Section(aiSettingsLocalized("settings.account.openSource.section.links", "Links")) {
                if let repositoryUrl = URL(string: flashcardsRepositoryUrl) {
                    Link(destination: repositoryUrl) {
                        SettingsNavigationRow(
                            title: aiSettingsLocalized("settings.account.openSource.repository", "GitHub Repository (MIT License)"),
                            value: aiSettingsLocalized("common.open", "Open"),
                            systemImage: "arrow.up.forward.square",
                            attentionCount: nil
                        )
                    }
                }
            }

            Section(aiSettingsLocalized("settings.account.openSource.section.selfHosting", "Self-Hosting")) {
                Text(
                    aiSettingsLocalized(
                        "settings.account.openSource.selfHosting",
                        "If you need your own backend, you can deploy the same open-source stack yourself and point this app to your domain from Advanced > Server."
                    )
                )
                    .foregroundStyle(.secondary)
            }

            Section(aiSettingsLocalized("settings.account.openSource.section.thirdPartyNotices", "Third-Party Notices")) {
                Text(
                    aiSettingsLocalized(
                        "settings.account.openSource.thirdPartyNotice",
                        "Lottie runtimes use MIT and Apache 2.0 licenses."
                    )
                )
                    .foregroundStyle(.secondary)

                if let noticesUrl = URL(string: thirdPartyNoticesUrl) {
                    Link(destination: noticesUrl) {
                        SettingsNavigationRow(
                            title: aiSettingsLocalized("settings.account.openSource.thirdPartyNoticeFull", "Full Third-Party Notices"),
                            value: aiSettingsLocalized("common.open", "Open"),
                            systemImage: "arrow.up.forward.square",
                            attentionCount: nil
                        )
                    }
                }
            }
        }
        .listStyle(.insetGrouped)
        .nativeNavigationTitle(aiSettingsLocalized("settings.account.openSource.title", "Open Source"))
    }
}

#Preview {
    NavigationStack {
        AccountOpenSourceView()
    }
}
