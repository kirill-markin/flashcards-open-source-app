import SwiftUI

struct PremiumPrimaryButton: View {
    @Environment(\.colorScheme) private var scheme
    let title: String
    let inProgress: Bool
    let action: () -> Void

    var body: some View {
        let accent = AccountAccentColor.defaultColor.displayed(colorScheme: self.scheme)
        Button(action: self.action) {
            HStack {
                Text(self.title)
                    .font(.headline)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity)
                if self.inProgress { ProgressView().tint(accent.contrastingForegroundColor) }
            }
            .accentButtonLabel()
        }
        .nativeProminentActionButtonStyle()
        .controlSize(.large)
        .tint(accent.color)
        .environment(\.appAccentForeground, accent.contrastingForegroundColor)
    }
}

struct PremiumPurchaseSection: View {
    @Environment(\.colorScheme) private var scheme
    let product: AppleStoreProduct
    let options: PremiumPriceOptions
    let isBusy: Bool
    let isPurchasing: Bool
    let checkoutBlocked: Bool
    @Binding var choice: PremiumOfferChoice
    let purchase: () -> Void
    let onPriceVisibility: (AppleStoreProduct, Bool) -> Void

    private var accent: Color { AccountAccentColor.defaultColor.displayed(colorScheme: self.scheme).color }
    private var accentText: Color {
        let surface = AccountAccentColor(rgb: self.scheme == .dark ? 0x56372B : 0xF5D4C1)
        return AccountAccentColor.defaultColor.adjustedForContrast(against: surface, minimumRatio: 4.5).color
    }

    var body: some View {
        let price = self.options[self.product]
        VStack(spacing: 14) {
            if self.product == .styles, let price {
                LabeledContent(PremiumCopy.stylesTitle) {
                    self.priceLabel(price, product: .styles)
                        .accessibilityIdentifier(UITestIdentifier.premiumPrice)
                }
                .font(.subheadline.weight(.medium))
                .padding()
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 16))
            } else if let price, self.options.annual == nil || self.options.monthly == nil {
                VStack(spacing: 4) {
                    self.priceLabel(price, product: self.product)
                        .accessibilityIdentifier(UITestIdentifier.premiumPrice)
                    if self.product == .annual, let comparison = self.options.comparison {
                        Text(comparison.equivalent).font(.caption).foregroundStyle(.secondary)
                    }
                }
                .padding()
                .frame(maxWidth: .infinity)
                .background(Color(uiColor: .secondarySystemGroupedBackground), in: .rect(cornerRadius: 16))
            } else if self.product != .styles && self.options.hasSubscription {
                VStack(spacing: 8) {
                    if let annual = self.options.annual { self.periodButton(.annual, price: annual) }
                    if let monthly = self.options.monthly { self.periodButton(.monthly, price: monthly) }
                }
            }
            if let price {
                self.paymentTerms(price)
                PremiumPrimaryButton(title: price.action, inProgress: self.isPurchasing, action: self.purchase)
                    .disabled(self.checkoutBlocked)
                    .accessibilityIdentifier(UITestIdentifier.premiumPurchaseButton)
            }
            if self.product != .styles, let styles = self.options.styles {
                Button(PremiumCopy.stylesOnly + " · " + styles.price) { self.choice.wantsStyles = true }
                    .accessibilityIdentifier("premium.showStyles")
                    .disabled(self.isBusy)
            } else if self.product == .styles && self.options.hasSubscription {
                Button {
                    self.choice.wantsStyles = false
                } label: {
                    VStack(spacing: 4) {
                        Text(aiSettingsLocalized("premium.offer.view", "View Premium"))
                        Text(PremiumCopy.stylesIncluded).foregroundStyle(Color.secondary).fontWeight(.regular)
                    }
                }
                .disabled(self.isBusy)
                .accessibilityIdentifier("premium.showSubscription")
            }
        }
        .font(.footnote.weight(.semibold))
        .multilineTextAlignment(.center)
        .tint(self.accentText)
    }

    private func paymentTerms(_ price: PremiumPriceText) -> some View {
        VStack(spacing: 6) {
            if let firstCharge = price.annualFirstCharge {
                VStack(alignment: .leading, spacing: 8) {
                    self.trialStep(symbol: "lock.open", title: price.terms, detail: nil)
                        .background(alignment: .bottomLeading) {
                            Rectangle()
                                .fill(self.accent.opacity(0.35))
                                .frame(width: 2, height: 8)
                                .padding(.leading, 14)
                                .offset(y: 8)
                        }
                    self.trialStep(
                        symbol: "calendar", title: firstCharge,
                        detail: aiSettingsLocalized("premium.apple.cancelBefore", "To avoid a charge, cancel at least 24 hours before the trial ends.")
                    )
                }
                .multilineTextAlignment(.leading)
            } else {
                Text(price.terms)
            }
            if self.product != .styles {
                Text(aiSettingsLocalized("premium.apple.renewal", "Auto-renews. Manage or cancel in App Store subscriptions."))
                    .font(.caption)
                    .foregroundStyle(.secondary)
            }
        }
    }

    private func trialStep(symbol: String, title: String, detail: String?) -> some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: symbol)
                .foregroundStyle(self.accentText)
                .frame(minWidth: 30, minHeight: 30)
                .background(self.accent.opacity(0.10), in: Circle())
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                if let detail { Text(detail).fontWeight(.regular).foregroundStyle(.secondary) }
            }
            .frame(minHeight: 30)
        }
        .accessibilityElement(children: .combine)
    }

    private func priceLabel(_ price: PremiumPriceText, product: AppleStoreProduct) -> some View {
        Text(price.price)
            .font(.headline)
            .foregroundStyle(Color.primary)
            .onScrollVisibilityChange(threshold: 0.5) { self.onPriceVisibility(product, $0) }
            .onDisappear { self.onPriceVisibility(product, false) }
            .id(product)
    }

    private func periodButton(_ period: AnalyticsSubscriptionPeriod, price: PremiumPriceText) -> some View {
        let selected = self.product.period == period
        let shape = RoundedRectangle(cornerRadius: 16)
        return Button {
            self.choice.wantsStyles = false
            self.choice.period = period
        } label: {
            HStack(spacing: 10) {
                Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                    .font(.body)
                    .foregroundStyle(selected ? self.accent : Color.secondary)
                    .accessibilityHidden(true)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: 8) {
                        self.periodName(period)
                        Spacer(minLength: 0)
                        self.cost(period, price: price, alignment: .trailing)
                    }
                    VStack(alignment: .leading, spacing: 5) {
                        self.periodName(period)
                        self.cost(period, price: price, alignment: .leading)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .multilineTextAlignment(.leading)
            .padding(14)
            .background(selected ? self.accent.opacity(0.10) : Color(uiColor: .secondarySystemGroupedBackground), in: shape)
            .overlay(shape.strokeBorder(selected ? self.accent : Color(uiColor: .separator), lineWidth: selected ? 1.5 : 0.5))
            .contentShape(shape)
        }
        .buttonStyle(.plain)
        .disabled(self.isBusy)
        .accessibilityAddTraits(selected ? .isSelected : [])
        .accessibilityIdentifier("premium.period." + period.rawValue)
    }

    private func periodName(_ period: AnalyticsSubscriptionPeriod) -> some View {
        let name = period == .annual ? PremiumCopy.annual : PremiumCopy.monthly
        return ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                Text(name)
                if period == .annual { self.savings }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(name)
                if period == .annual { self.savings }
            }
        }
        .font(.subheadline.weight(.semibold))
    }

    @ViewBuilder private var savings: some View {
        if let savings = self.options.comparison?.savings {
            Text(savings)
                .font(.caption2.bold())
                .foregroundStyle(self.accentText)
                .padding(.horizontal, 6)
                .padding(.vertical, 4)
                .background(self.accent.opacity(0.12), in: .rect(cornerRadius: 6))
        }
    }

    private func cost(_ period: AnalyticsSubscriptionPeriod, price: PremiumPriceText, alignment: HorizontalAlignment) -> some View {
        VStack(alignment: alignment, spacing: 3) {
            self.priceLabel(price, product: period == .annual ? .annual : .monthly)
            if period == .annual, let comparison = self.options.comparison {
                Text(comparison.equivalent).font(.caption).foregroundStyle(.secondary)
            }
        }
    }
}
