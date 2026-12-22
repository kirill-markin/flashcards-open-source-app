import MarkdownUI
import OSLog
import RaTeX
import SwiftUI
import UIKit

private let reviewMathFormulaLogger: Logger = Logger(
    subsystem: appBundleIdentifier(),
    category: "review_math"
)
private let reviewMathFormulaColor: Color = Color(
    .sRGB,
    red: 254.0 / 255.0,
    green: 254.0 / 255.0,
    blue: 254.0 / 255.0,
    opacity: 1.0
)

// Formula colors are literals because RaTeX rejects a resolved dynamic color that lands outside [0, 1].
private func reviewMathDefaultFormulaColor(colorScheme: ColorScheme) -> Color {
    colorScheme == .dark ? reviewMathFormulaColor : Color(.sRGB, red: 0, green: 0, blue: 0, opacity: 1)
}

enum ReviewCardSurfaceStyle {
    case front
    case back
}

@MainActor
private func makeReviewMarkdownTheme(surfaceStyle: ReviewCardSurfaceStyle) -> Theme {
    Theme.gitHub
        .text {
            ForegroundColor(reviewMarkdownTextColor(surfaceStyle: surfaceStyle))
            BackgroundColor(nil)
            FontSize(reviewMarkdownTextFontSize(surfaceStyle: surfaceStyle))
        }
        .code {
            FontFamilyVariant(.monospaced)
            FontSize(.em(0.88))
            ForegroundColor(reviewMarkdownInlineCodeTextColor(surfaceStyle: surfaceStyle))
            BackgroundColor(reviewMarkdownInlineCodeBackgroundColor(surfaceStyle: surfaceStyle))
        }
        .heading1 { configuration in
            configuration.label
                .relativeLineSpacing(.em(0.1))
                .markdownMargin(top: 0, bottom: 14)
                .markdownTextStyle {
                    FontWeight(.bold)
                    FontSize(.em(1.5))
                }
        }
        .heading2 { configuration in
            configuration.label
                .relativeLineSpacing(.em(0.1))
                .markdownMargin(top: 0, bottom: 14)
                .markdownTextStyle {
                    FontWeight(.bold)
                    FontSize(.em(1.3))
                }
        }
        .heading3 { configuration in
            configuration.label
                .relativeLineSpacing(.em(0.1))
                .markdownMargin(top: 0, bottom: 12)
                .markdownTextStyle {
                    FontWeight(.semibold)
                    FontSize(.em(1.15))
                }
        }
        .heading4 { configuration in
            configuration.label
                .markdownMargin(top: 0, bottom: 12)
                .markdownTextStyle {
                    FontWeight(.semibold)
                }
        }
        .heading5 { configuration in
            configuration.label
                .markdownMargin(top: 0, bottom: 10)
                .markdownTextStyle {
                    FontWeight(.semibold)
                    FontSize(.em(0.95))
                }
        }
        .heading6 { configuration in
            configuration.label
                .markdownMargin(top: 0, bottom: 10)
                .markdownTextStyle {
                    FontWeight(.semibold)
                    FontSize(.em(0.9))
                    ForegroundColor(reviewMarkdownSecondaryTextColor(surfaceStyle: surfaceStyle))
                }
        }
        .paragraph { configuration in
            configuration.label
                .fixedSize(horizontal: false, vertical: true)
                .relativeLineSpacing(.em(0.2))
                .markdownMargin(top: 0, bottom: 14)
        }
        .blockquote { configuration in
            HStack(alignment: .top, spacing: 12) {
                RoundedRectangle(cornerRadius: 6)
                    .fill(reviewMarkdownBorderColor(surfaceStyle: surfaceStyle))
                    .frame(width: 4)

                configuration.label
                    .fixedSize(horizontal: false, vertical: true)
                    .markdownTextStyle {
                        ForegroundColor(reviewMarkdownTextColor(surfaceStyle: surfaceStyle))
                    }
            }
            .padding(.vertical, 2)
        }
        .codeBlock { configuration in
            ScrollView(.horizontal, showsIndicators: false) {
                configuration.label
                    .fixedSize(horizontal: false, vertical: true)
                    .relativeLineSpacing(.em(0.2))
                    .markdownTextStyle {
                        FontFamilyVariant(.monospaced)
                        FontSize(.em(0.88))
                        ForegroundColor(reviewMarkdownTextColor(surfaceStyle: surfaceStyle))
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
            }
            .background(reviewMarkdownCodeBlockBackgroundColor(surfaceStyle: surfaceStyle))
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .stroke(reviewMarkdownBorderColor(surfaceStyle: surfaceStyle), lineWidth: 1)
            }
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .markdownMargin(top: 0, bottom: 14)
        }
        .listItem { configuration in
            configuration.label
                .fixedSize(horizontal: false, vertical: true)
                .markdownMargin(top: .em(0.22))
        }
        .table { configuration in
            configuration.label
                .fixedSize(horizontal: false, vertical: true)
                .markdownTableBorderStyle(.init(color: reviewMarkdownBorderColor(surfaceStyle: surfaceStyle)))
                .markdownTableBackgroundStyle(
                    .alternatingRows(
                        reviewMarkdownTablePrimaryBackgroundColor(surfaceStyle: surfaceStyle),
                        reviewMarkdownTableSecondaryBackgroundColor(surfaceStyle: surfaceStyle)
                    )
                )
                .markdownMargin(top: 0, bottom: 14)
        }
        .tableCell { configuration in
            configuration.label
                .markdownTextStyle {
                    if configuration.row == 0 {
                        FontWeight(.semibold)
                    }

                    BackgroundColor(nil)
                }
                .fixedSize(horizontal: false, vertical: true)
                .padding(.vertical, 6)
                .padding(.horizontal, 10)
                .relativeLineSpacing(.em(0.2))
        }
        .thematicBreak {
            Divider()
                .overlay(reviewMarkdownBorderColor(surfaceStyle: surfaceStyle))
                .markdownMargin(top: 16, bottom: 16)
        }
}

private func reviewMarkdownTextFontSize(surfaceStyle: ReviewCardSurfaceStyle) -> CGFloat {
    switch surfaceStyle {
    case .front:
        return 18
    case .back:
        return 17
    }
}

private func reviewMarkdownTextColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return Color.primary
    case .back:
        return Color(uiColor: .label)
    }
}

private func reviewMarkdownSecondaryTextColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return Color.secondary
    case .back:
        return Color(uiColor: .secondaryLabel)
    }
}

private func reviewMarkdownInlineCodeTextColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return Color.primary
    case .back:
        return Color(uiColor: .label)
    }
}

// The front surface is a translucent material: white overlays lift it in Dark, black ones in Light.
private func reviewMarkdownFrontOverlayColor(darkWhiteOpacity: CGFloat, lightBlackOpacity: CGFloat) -> Color {
    themeAdaptiveColor(
        light: UIColor.black.withAlphaComponent(lightBlackOpacity),
        dark: UIColor.white.withAlphaComponent(darkWhiteOpacity)
    )
}

private func reviewMarkdownInlineCodeBackgroundColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return reviewMarkdownFrontOverlayColor(darkWhiteOpacity: 0.4, lightBlackOpacity: 0.06)
    case .back:
        return Color(uiColor: .systemBackground)
    }
}

private func reviewMarkdownCodeBlockBackgroundColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return reviewMarkdownFrontOverlayColor(darkWhiteOpacity: 0.3, lightBlackOpacity: 0.05)
    case .back:
        return Color(uiColor: .systemBackground)
    }
}

private func reviewMarkdownTablePrimaryBackgroundColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return Color.clear
    case .back:
        return Color.primary.opacity(0.06)
    }
}

private func reviewMarkdownTableSecondaryBackgroundColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return reviewMarkdownFrontOverlayColor(darkWhiteOpacity: 0.22, lightBlackOpacity: 0.03)
    case .back:
        return Color.primary.opacity(0.03)
    }
}

private func reviewMarkdownBorderColor(surfaceStyle: ReviewCardSurfaceStyle) -> Color {
    switch surfaceStyle {
    case .front:
        return reviewMarkdownFrontOverlayColor(darkWhiteOpacity: 0.35, lightBlackOpacity: 0.12)
    case .back:
        return Color(uiColor: .separator)
    }
}

/// Makes a `UIColor` safe to hand to RaTeX as a formula colour.
///
/// Do not simplify this clamp away. RaTeX's FFI validates red, green, blue, and alpha against
/// `[0, 1]` strictly and rejects the whole formula otherwise, while a dynamic SwiftUI `Color`
/// resolved through `UIColor` can come back a colour-space-conversion rounding step outside that
/// range: an observed `red == 1.0000001` made every inline formula fail with `invalid color.r`.
func reviewMathRenderableColor(_ color: UIColor) -> UIColor {
    // RaTeX rejects a non-finite component too, and `min`/`max` propagate `NaN`.
    func clamped(_ value: CGFloat) -> CGFloat {
        value.isFinite ? min(max(value, 0), 1) : 0
    }

    var red: CGFloat = 0
    var green: CGFloat = 0
    var blue: CGFloat = 0
    var alpha: CGFloat = 0
    // A pattern colour, or one in a colour space `getRed` cannot convert, leaves the components
    // undefined, so the display formula colour — a literal safely inside `[0, 1]` — stands in
    // rather than unvalidated garbage reaching RaTeX.
    guard color.getRed(&red, green: &green, blue: &blue, alpha: &alpha) else {
        return UIColor(reviewMathFormulaColor)
    }

    return UIColor(
        red: clamped(red),
        green: clamped(green),
        blue: clamped(blue),
        alpha: clamped(alpha)
    )
}

struct ReviewMarkdownText: View {
    let markdownContent: MarkdownContent
    let surfaceStyle: ReviewCardSurfaceStyle
    let inlineMath: [ReviewInlineMathReference]

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.displayScale) private var displayScale
    // Rasterized formulas must match the surrounding Markdown text, so both sizes come from
    // `reviewMarkdownTextFontSize`. The theme applies it as an absolute `FontSize`, while
    // `@ScaledMetric` additionally scales it with Dynamic Type.
    @ScaledMetric(relativeTo: .body)
    private var frontInlineFormulaFontSize: CGFloat = reviewMarkdownTextFontSize(surfaceStyle: .front)
    @ScaledMetric(relativeTo: .body)
    private var backInlineFormulaFontSize: CGFloat = reviewMarkdownTextFontSize(surfaceStyle: .back)

    init(
        markdownContent: MarkdownContent,
        surfaceStyle: ReviewCardSurfaceStyle,
        inlineMath: [ReviewInlineMathReference] = []
    ) {
        self.markdownContent = markdownContent
        self.surfaceStyle = surfaceStyle
        self.inlineMath = inlineMath
    }

    private var inlineFormulaFontSize: CGFloat {
        switch self.surfaceStyle {
        case .front:
            return self.frontInlineFormulaFontSize
        case .back:
            return self.backInlineFormulaFontSize
        }
    }

    private var inlineFormulaColor: UIColor {
        reviewMathRenderableColor(
            UIColor(reviewMarkdownTextColor(surfaceStyle: self.surfaceStyle)).resolvedColor(
                with: UITraitCollection { traits in
                    traits.userInterfaceStyle = self.colorScheme == .dark ? .dark : .light
                }
            )
        )
    }

    // Inline formulas are rasterized, so the rendered Markdown must be rebuilt whenever the
    // appearance, the Dynamic Type size, or the screen scale changes. The formula sources are
    // folded in as well so that moving to a card whose only difference is the formula content
    // cannot reuse the previous card's view identity and its cached inline images.
    private var inlineFormulaRenderIdentity: String {
        let sources = self.inlineMath.map(\.source).joined(separator: ",")
        return "\(self.colorScheme)-\(self.inlineFormulaFontSize)-\(self.displayScale)-\(sources)"
    }

    private var localizedRenderError: String {
        String(
            localized: "Formula couldn't be rendered. Check the LaTeX syntax.",
            table: "ReviewCards"
        )
    }

    var body: some View {
        let rendering = makeReviewInlineMathRendering(
            references: self.inlineMath,
            fontSize: self.inlineFormulaFontSize,
            color: self.inlineFormulaColor,
            displayScale: self.displayScale
        )

        VStack(alignment: .leading, spacing: 6) {
            Markdown(self.markdownContent)
                .markdownTheme(makeReviewMarkdownTheme(surfaceStyle: self.surfaceStyle))
                .markdownInlineImageProvider(ReviewMathInlineImageProvider(images: rendering.images))
                .markdownImageProvider(ReviewMathBlockImageProvider(images: rendering.images))
                .frame(maxWidth: .infinity, alignment: .topLeading)
                .id(self.inlineFormulaRenderIdentity)

            if rendering.didFailRendering {
                Label(self.localizedRenderError, systemImage: "exclamationmark.triangle")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}

struct ReviewMathFormulaView: View {
    let formula: ReviewFormulaContent
    let surfaceStyle: ReviewCardSurfaceStyle
    /// Already includes `readingTextScale`.
    var textFontSize: CGFloat? = nil
    var textColor: Color? = nil

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.readingTextScale) private var readingTextScale
    @ScaledMetric(relativeTo: .body) private var formulaFontSize: CGFloat = 18
    @State private var rendering: ReviewFormulaState

    init(formula: ReviewFormulaContent, surfaceStyle: ReviewCardSurfaceStyle, textFontSize: CGFloat? = nil, textColor: Color? = nil) {
        self.init(formula: formula, surfaceStyle: surfaceStyle, rendering: ReviewFormulaState())
        self.textFontSize = textFontSize
        self.textColor = textColor
    }

    init(formula: ReviewFormulaContent, surfaceStyle: ReviewCardSurfaceStyle, rendering: ReviewFormulaState) {
        self.formula = formula
        self.surfaceStyle = surfaceStyle
        self._rendering = State(initialValue: rendering)
    }

    private var sourceFont: Font {
        if let textFontSize { return .system(size: textFontSize, design: .monospaced) }
        guard self.readingTextScale != 1 else { return .body.monospaced() }
        return .system(size: UIFont.preferredFont(forTextStyle: .body).pointSize * self.readingTextScale, design: .monospaced)
    }

    private var renderFailed: Bool {
        get { self.rendering.renderFailed }
        nonmutating set { self.rendering.renderFailed = newValue }
    }

    private var localizedRenderError: String {
        String(
            localized: "Formula couldn't be rendered. Check the LaTeX syntax.",
            table: "ReviewCards"
        )
    }

    var body: some View {
        Group {
            if self.renderFailed {
                VStack(alignment: .leading, spacing: 6) {
                    Text(self.formula.originalSource)
                        .font(self.sourceFont)
                        .foregroundStyle(self.textColor ?? reviewMarkdownTextColor(surfaceStyle: self.surfaceStyle))
                        .fixedSize(horizontal: false, vertical: true)

                    Label(
                        self.localizedRenderError,
                        systemImage: "exclamationmark.triangle"
                    )
                    .font(.caption)
                    .foregroundStyle(.red)
                }
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(self.formula.latex)
                .accessibilityValue(self.localizedRenderError)
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    RaTeXFormula(
                        latex: self.formula.latex,
                        fontSize: self.textFontSize ?? self.formulaFontSize * self.readingTextScale,
                        displayMode: true,
                        color: self.textColor ?? reviewMathDefaultFormulaColor(colorScheme: self.colorScheme),
                        onError: { error in
                            reviewMathFormulaLogger.error(
                                "Review formula rendering failed. latex=\(self.formula.latex, privacy: .private(mask: .hash)) error=\(error.localizedDescription, privacy: .public)"
                            )
                            Task { @MainActor in
                                self.renderFailed = true
                            }
                        },
                        onLayout: nil
                    )
                    .fixedSize(horizontal: true, vertical: true)
                    .padding(.vertical, 2)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(self.formula.latex)
                }
                .scrollPosition(self.$rendering.scrollPosition)
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
    }
}
