import SwiftUI

struct PremiumOfferHeading: View {
    let title: String
    let subtitle: String?

    var body: some View {
        VStack(spacing: 8) {
            Text(self.title)
                .font(.title.bold())
                .accessibilityAddTraits(.isHeader)
            if let subtitle {
                Text(subtitle)
                    .font(.subheadline)
                    .foregroundStyle(.secondary)
            }
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
    }
}

struct PremiumOfferIntro: View {
    let product: AppleStoreProduct
    let messageLimit: Int?
    let offersStyles: Bool
    let ownsStyles: Bool
    let isChatResult: Bool
    let selection: StylePreview?
    let example: PremiumCardExample

    private var title: String {
        if self.product == .styles { return self.selection == nil ? PremiumCopy.stylesTitle : PremiumCopy.keepStyles }
        if self.ownsStyles { return PremiumCopy.moreAI }
        return self.isChatResult ? PremiumCopy.lectureTitle : PremiumCopy.notesTitle
    }

    private var subtitle: String? {
        if self.product == .styles { return self.selection == nil ? styleSettingNames() : PremiumCopy.allStyles }
        guard let messageLimit else { return nil }
        let limit = PremiumCopy.messageLimit(messageLimit)
        return self.offersStyles ? limit + "\n" + PremiumCopy.stylesIncluded : limit
    }

    var body: some View {
        VStack(spacing: 10) {
            if self.product == .styles || self.selection != nil {
                self.example
            } else {
                Image(decorative: "PremiumOrange")
                    .resizable()
                    .scaledToFit()
                    .frame(maxWidth: 310)
                    .padding(.vertical, -10)
                    .background {
                        RadialGradient(
                            colors: [AccountAccentColor.defaultColor.color.opacity(0.13), .clear],
                            center: .center, startRadius: 0, endRadius: 174
                        )
                        .padding(-70)
                    }
                    .accessibilityHidden(true)
            }
            PremiumOfferHeading(title: self.title, subtitle: self.subtitle)
            if let selection {
                VStack(spacing: 8) {
                    Text(PremiumCopy.styleSelection).font(.headline)
                    PremiumStyleChoices(selection: selection)
                }
                .padding()
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 16))
            }
            if self.ownsStyles {
                Label(PremiumCopy.stylesPurchased, systemImage: "checkmark.circle")
                    .font(.subheadline)
            }
        }
        .padding(.top, 8)
    }
}

struct PremiumLimitIntro: View {
    let draft: String?
    let premiumLimit: Int?

    var body: some View {
        if let draft, !draft.isEmpty {
            Text(verbatim: draft)
                .font(.subheadline)
                .lineLimit(3)
                .padding(14)
                .background(AccountAccentColor.defaultColor.color.opacity(0.16), in: .rect(cornerRadius: 16))
                .padding(.leading, 32)
                .frame(maxWidth: .infinity, alignment: .trailing)
                .privacySensitive()
        }
        PremiumOfferHeading(title: PremiumCopy.resumeChat, subtitle: self.premiumLimit.map(PremiumCopy.messageHint))
    }
}

struct PremiumLimitUsage: View {
    let used: Int
    let limit: Int?
    let remaining: Int?
    let reset: Date

    var body: some View {
        VStack(spacing: 8) {
            if self.remaining == 0 {
                Text(premiumAILimitTitle())
                    .fontWeight(.semibold)
                    .multilineTextAlignment(.center)
            }
            LabeledContent(PremiumCopy.messagesUsed) {
                Text(self.limit.map { self.used.formatted() + " / " + $0.formatted() } ?? self.used.formatted())
                    .foregroundStyle(Color.primary)
            }
            .accessibilityIdentifier(UITestIdentifier.premiumLimitMessage)
            if let limit, limit > 0, self.remaining != nil {
                ProgressView(value: Double(min(self.used, limit)), total: Double(limit))
                    .tint(AccountAccentColor.defaultColor.color)
                    .accessibilityHidden(true)
            }
            PremiumMessageUsage(remaining: self.remaining, monthEndsAt: self.reset)
        }
        .font(.subheadline)
        .padding()
        .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 16))
    }
}
