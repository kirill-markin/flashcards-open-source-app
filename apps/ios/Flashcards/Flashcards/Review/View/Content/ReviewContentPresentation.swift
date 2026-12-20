import Foundation
// `MarkdownUI` pulls in `NetworkImage` transitively:
// https://github.com/gonzalezreal/NetworkImage
// The package is relatively niche, but it is maintained by the same author as `MarkdownUI`,
// which is why we accept it as part of the iOS markdown rendering stack.
import MarkdownUI
import OSLog

/*
 Keep review content presentation heuristics aligned with:
 - apps/web/src/screens/review/components/card/reviewContentPresentation.ts
 - apps/web/src/screens/review/components/card/ReviewCardSide.tsx (image galleries)
 - apps/android/feature/review/src/main/java/com/flashcardsopensourceapp/feature/review/presentation/ReviewContentParser.kt
 */

enum ReviewContentPresentationMode: Equatable {
    case shortPlain
    case paragraphPlain
    case markdown
}

enum ReviewRenderedContent {
    case shortPlain(String)
    case paragraphPlain(String)
    case markdown(ReviewMarkdownContent)
    case managedMarkdown(ReviewManagedMarkdownContent)
    /// Native text surfaces keep their literal prose and render only accepted math.
    case mathText([ReviewMathBlock])
}

struct ReviewManagedMarkdownContent {
    let blocks: [ReviewManagedMarkdownBlock]

    init(blocks: [ReviewManagedMarkdownBlock]) {
        self.blocks = blocks
    }
}

enum ReviewManagedMarkdownBlock {
    /// A Markdown fragment together with only the accepted inline formulas it references.
    case markdown(ReviewMarkdownContent, inlineMath: [ReviewInlineMathReference])
    case formula(ReviewFormulaContent)
    case managedMedia(ReviewManagedMediaReference)
    /// A top-level gallery paragraph with at least one managed image; other galleries stay Markdown.
    case mediaGallery([ReviewMediaGalleryItem])
}

enum ReviewMediaGalleryItem {
    case managed(ReviewManagedMediaReference)
    case linked(url: URL, label: String?)
}

/// An accepted inline formula together with the `fcmath:` source that addresses it from the
/// Markdown fragment it lives in.
struct ReviewInlineMathReference {
    let source: String
    let formula: ReviewFormulaContent
}

struct ReviewManagedMediaReference: Hashable {
    let mediaAssetId: String
    let state: ManagedMediaAssetReferenceState
    let label: String?
    let isImageSyntax: Bool

    init(
        mediaAssetId: String,
        state: ManagedMediaAssetReferenceState,
        label: String?,
        isImageSyntax: Bool
    ) {
        self.mediaAssetId = mediaAssetId
        self.state = state
        self.label = label
        self.isImageSyntax = isImageSyntax
    }
}

private let reviewCardsStringsTableName: String = "ReviewCards"
private let reviewContentMarkdownExpressions: [NSRegularExpression] = [
    makeReviewContentRegularExpression(pattern: #"^\s{0,3}#{1,6}\s+\S"#),
    makeReviewContentRegularExpression(pattern: #"^\s{0,3}>\s+\S"#),
    makeReviewContentRegularExpression(pattern: #"^\s{0,3}[-*+]\s+\S"#),
    makeReviewContentRegularExpression(pattern: #"^\s{0,3}\d+\.\s+\S"#),
    makeReviewContentRegularExpression(pattern: #"^\s{0,3}(?:```|~~~)"#),
    makeReviewContentRegularExpression(pattern: #"!?\[[^\]]*\]\([^)]+\)"#),
    makeReviewContentRegularExpression(pattern: #"^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$"#),
    makeReviewContentRegularExpression(pattern: #"^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$"#)
]
private let reviewContentHeadingExpression = makeReviewContentRegularExpression(pattern: #"^\s{0,3}#{1,6}\s+"#)
private let reviewContentBlockquoteExpression = makeReviewContentRegularExpression(pattern: #"^\s{0,3}>\s?"#)
private let reviewContentUnorderedListExpression = makeReviewContentRegularExpression(pattern: #"^\s{0,3}[-*+]\s+"#)
private let reviewContentOrderedListExpression = makeReviewContentRegularExpression(pattern: #"^\s{0,3}\d+\.\s+"#)
private let reviewContentThematicBreakExpression = makeReviewContentRegularExpression(pattern: #"^\s{0,3}(?:-{3,}|\*{3,}|_{3,})\s*$"#)
private let reviewContentTableSeparatorExpression = makeReviewContentRegularExpression(pattern: #"^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?\s*$"#)
// Web filenames can contain a literal opening bracket. A new image opener always starts its own label.
private let reviewManagedMediaReferenceExpression = makeReviewContentRegularExpression(
    pattern: #"(!)?\[((?:[^\\\[\]]|\\.|(?<!!)\[)*+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"#
)
private let reviewManagedLabelEscapeExpression = makeReviewContentRegularExpression(pattern: #"\\([\\\]])"#)

func classifyReviewContentPresentation(text: String) -> ReviewContentPresentationMode {
    let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)

    if trimmedText.contains("`") {
        return .markdown
    }

    if hasStrongMarkdownCue(text: trimmedText) || hasInlineMarkdownFormatting(text: trimmedText) {
        return .markdown
    }

    switch extractReviewMathBlocks(text: text) {
    case .literalMarkdown, .segmented:
        return .markdown
    case .none:
        break
    }

    return fitsReviewShortPlainLayout(trimmedText: trimmedText) ? .shortPlain : .paragraphPlain
}

enum ReviewMarkdownContent {
    case source(MarkdownContent)
    case prepared(Result<Parsed, Error>)

    struct Parsed {
        let source: String
        let value: AttributedString
    }

    func parsed() throws -> Parsed {
        switch self {
        case .source(let markdown):
            let source = markdown.renderMarkdown()
            let value = try AttributedString(
                markdown: source, options: .init(interpretedSyntax: .full, appliesSourcePositionAttributes: true)
            )
            return Parsed(source: source, value: value)
        case .prepared(let result):
            return try result.get()
        }
    }
}

private func makeReviewMarkdownContent(text: String) -> ReviewMarkdownContent {
    .source(MarkdownContent(text))
}

// Prepare only the final fragments of Review faces. Other text surfaces parse on demand.
func makePreparedReviewContent(text: String) -> ReviewRenderedContent {
    let content = makeReviewRenderedContent(text: text)
    switch content {
    case .markdown(let markdown):
        return .markdown(.prepared(Result { try markdown.parsed() }))
    case .managedMarkdown(let managed):
        let blocks = managed.blocks.map { block -> ReviewManagedMarkdownBlock in
            guard case .markdown(let markdown, let formulas) = block else { return block }
            return .markdown(.prepared(Result { try markdown.parsed() }), inlineMath: formulas)
        }
        return .managedMarkdown(ReviewManagedMarkdownContent(blocks: blocks))
    case .shortPlain, .paragraphPlain, .mathText:
        return content
    }
}

func makeReviewRenderedContent(text: String) -> ReviewRenderedContent {
    switch extractReviewMathBlocks(text: text) {
    case .segmented(let mathBlocks):
        return .managedMarkdown(makeReviewSegmentedMarkdownContent(mathBlocks: mathBlocks))
    case .literalMarkdown:
        if let managedMarkdownContent = makeReviewManagedMarkdownContent(text: text) {
            return .managedMarkdown(managedMarkdownContent)
        }
        return .markdown(makeReviewMarkdownContent(text: text))
    case .none:
        break
    }

    if let managedMarkdownContent = makeReviewManagedMarkdownContent(text: text) {
        return .managedMarkdown(managedMarkdownContent)
    }

    switch classifyReviewContentPresentation(text: text) {
    case .shortPlain:
        return .shortPlain(normalizeReviewPlainTextEscapedDollars(text: text))
    case .paragraphPlain:
        return .paragraphPlain(normalizeReviewPlainTextEscapedDollars(text: text))
    case .markdown:
        return .markdown(makeReviewMarkdownContent(text: text))
    }
}

/// Card content for body-text surfaces outside Review: plain text keeps the body style instead of
/// the centered card-face title that `makeReviewRenderedContent` gives short text.
func makeReviewProseRenderedContent(text: String) -> ReviewRenderedContent {
    let content = makeReviewRenderedContent(text: text)
    switch content {
    case .shortPlain, .paragraphPlain:
        return .markdown(makeReviewMarkdownContent(text: text))
    case .markdown, .managedMarkdown, .mathText:
        return content
    }
}

func parseManagedMediaAssetId(reference: String) -> String? {
    managedMediaAssetId(reference: reference)
}

func makeReviewSpeakableText(text: String) -> String {
    let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedText.isEmpty {
        return ""
    }

    switch extractReviewMathBlocks(text: text) {
    case .segmented(let mathBlocks):
        var preservesNextOpeningBlockPrefix = false
        var speakableSegments: [String] = []
        for block in mathBlocks {
            switch block {
            case .markdown(let source):
                let segment = makeReviewSpeakableTextWithoutMath(
                    text: source,
                    preservesOpeningBlockPrefix: preservesNextOpeningBlockPrefix
                )
                if segment.isEmpty == false {
                    speakableSegments.append(segment)
                }
                preservesNextOpeningBlockPrefix = false
            case .formula(let formula):
                if formula.latex.isEmpty == false {
                    speakableSegments.append(formula.latex)
                }
                preservesNextOpeningBlockPrefix = formula.continuesParagraph
            }
        }
        return speakableSegments.joined(separator: "\n")
    case .literalMarkdown:
        return makeReviewSpeakableTextWithoutMath(
            text: text,
            preservesOpeningBlockPrefix: false
        )
    case .none:
        if classifyReviewContentPresentation(text: text) != .markdown,
           reviewMediaCodeRanges(text: text).isEmpty {
            let plainText = normalizeReviewPlainTextEscapedDollars(text: text)
            return normalizeReviewSpeakableLines(lines: plainText.components(separatedBy: .newlines))
        }
        return makeReviewSpeakableTextWithoutMath(
            text: text,
            preservesOpeningBlockPrefix: false
        )
    }
}

private func makeReviewSpeakableTextWithoutMath(
    text: String,
    preservesOpeningBlockPrefix: Bool
) -> String {
    let source = text.replacingOccurrences(of: "\r\n", with: "\n")
    let codeRanges = reviewMediaCodeRanges(text: source)
    return makeReviewTextLinesWithoutMath(
        text: source,
        preservesOpeningBlockPrefix: preservesOpeningBlockPrefix,
        normalizeInlineText: { line, offset in
            normalizeReviewSpeakableInlineText(text: line, lineStart: offset, codeRanges: codeRanges)
        },
        normalizeFencedCodeLine: { _ in "" }
    ).joined(separator: "\n")
}

/// Card text for one-line previews. `mathBlocks` are the segments of `text`; every accepted formula keeps
/// its delimiters and continues the line, so `MathContentText(parsedBlocks:)` renders it inline.
struct ReviewPreviewText {
    let text: String
    let mathBlocks: [ReviewMathBlock]
}

/// Readable one-line card text: Markdown gives way to the text it shows, and an image to its alt text;
/// images without alt text show the localized image label once, only on a side with no other text.
func makeReviewPreviewText(text: String) -> ReviewPreviewText {
    var parts: [ReviewMathBlock] = []

    switch extractReviewMathBlocks(text: text) {
    case .segmented(let mathBlocks):
        var preservesNextOpeningBlockPrefix = false
        for block in mathBlocks {
            switch block {
            case .markdown(let source):
                parts.append(.markdown(makeReviewPreviewMarkdownText(
                    text: source,
                    preservesOpeningBlockPrefix: preservesNextOpeningBlockPrefix
                )))
                preservesNextOpeningBlockPrefix = false
            case .formula(let formula):
                parts.append(.formula(ReviewFormulaContent(
                    originalSource: formula.continuesParagraph
                        ? formula.originalSource
                        : formula.originalSource.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression),
                    latex: formula.latex,
                    continuesParagraph: true
                )))
                preservesNextOpeningBlockPrefix = formula.continuesParagraph
            }
        }
    case .literalMarkdown:
        parts.append(.markdown(makeReviewPreviewMarkdownText(text: text, preservesOpeningBlockPrefix: false)))
    case .none:
        if classifyReviewContentPresentation(text: text) == .markdown {
            parts.append(.markdown(makeReviewPreviewMarkdownText(text: text, preservesOpeningBlockPrefix: false)))
        } else {
            parts.append(.markdown(normalizeReviewPlainTextEscapedDollars(text: text)))
        }
    }

    return makeReviewPreviewText(parts: parts)
}

private func makeReviewPreviewMarkdownText(text: String, preservesOpeningBlockPrefix: Bool) -> String {
    let previewText = makeReviewTextLinesWithoutMath(
        text: replacingReviewTableRowPipes(text: text),
        preservesOpeningBlockPrefix: preservesOpeningBlockPrefix,
        normalizeInlineText: { line, _ in normalizeReviewPreviewInlineMarkdown(text: line) },
        normalizeFencedCodeLine: { line in line.trimmingCharacters(in: .whitespaces) }
    ).joined(separator: " ")
    // Keeps the space that separates this segment from an adjacent inline formula.
    let leadingSpace = text.first?.isWhitespace == true ? " " : ""
    let trailingSpace = text.last?.isWhitespace == true ? " " : ""
    return leadingSpace + previewText + trailingSpace
}

/// Joins adjacent text, collapses whitespace to single spaces, and trims the line's ends.
private func makeReviewPreviewText(parts: [ReviewMathBlock]) -> ReviewPreviewText {
    var mergedParts: [ReviewMathBlock] = []
    for part in parts {
        if case .markdown(let value) = part, case .markdown(let previousValue) = mergedParts.last {
            mergedParts[mergedParts.count - 1] = .markdown(previousValue + value)
        } else {
            mergedParts.append(part)
        }
    }

    let resolvedParts: [ReviewMathBlock] = mergedParts.map { part in
        guard case .markdown(let value) = part else {
            return part
        }
        return .markdown(resolvingReviewPreviewImageAltTexts(text: value))
    }
    let hasText = resolvedParts.contains { part in
        guard case .markdown(let value) = part else {
            return true
        }
        return value.contains { character in
            character != reviewPreviewEmptyImageAltText && character.isWhitespace == false
        }
    }
    let emptyImageAltText = hasText ? " " : String(localized: "cards.preview.image", table: reviewCardsStringsTableName)

    let mathBlocks: [ReviewMathBlock] = resolvedParts.enumerated().compactMap { index, part in
        guard case .markdown(let value) = part else {
            return part
        }

        var previewValue = value
            .replacingOccurrences(of: reviewPreviewEmptyImageAltTextAtPunctuationPattern, with: "", options: .regularExpression)
            .replacingOccurrences(
                of: reviewPreviewEmptyImageAltTextRunPattern,
                with: NSRegularExpression.escapedTemplate(for: emptyImageAltText),
                options: .regularExpression
            )
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        if index == 0 {
            previewValue = String(previewValue.drop(while: \.isWhitespace))
        }
        if index == mergedParts.count - 1 {
            previewValue = String(previewValue.reversed().drop(while: \.isWhitespace).reversed())
        }
        return previewValue.isEmpty ? nil : .markdown(previewValue)
    }

    return ReviewPreviewText(text: mathBlocks.map(\.source).joined(), mathBlocks: mathBlocks)
}

/// Marks an image's alt text in a preview line until `resolvingReviewPreviewImageAltTexts` compares it with its neighbours.
private let reviewPreviewImageAltTextStart: Character = "\u{E004}"
private let reviewPreviewImageAltTextEnd: Character = "\u{E005}"
/// Stands in for an image's empty alt text in a preview line until the whole side is known.
private let reviewPreviewEmptyImageAltText: Character = "\u{E006}"
/// An empty alt text keeps the words around it apart but adds no space against punctuation.
private let reviewPreviewEmptyImageAltTextAtPunctuationPattern =
    #"\#(reviewPreviewEmptyImageAltText)+(?=[\p{Pe}\p{Pf}\p{Po}])|(?<=[\p{Ps}\p{Pi}])\#(reviewPreviewEmptyImageAltText)+"#
/// Adjacent empty alt texts stand in once, so a side of images alone reads the image label once.
private let reviewPreviewEmptyImageAltTextRunPattern =
    #"\#(reviewPreviewEmptyImageAltText)(?:\s*\#(reviewPreviewEmptyImageAltText))*"#

/// An alt text gives way when it repeats the text right before or after it, up to the neighbouring
/// image, formula, or side end, so a prompt followed by its own image reads once.
private func resolvingReviewPreviewImageAltTexts(text: String) -> String {
    var pieces: [String] = []
    var remainingText = Substring(text)
    while let altTextStart = remainingText.firstIndex(of: reviewPreviewImageAltTextStart),
          let altTextEnd = remainingText[altTextStart...].firstIndex(of: reviewPreviewImageAltTextEnd) {
        pieces.append(String(remainingText[..<altTextStart]))
        pieces.append(String(remainingText[remainingText.index(after: altTextStart)..<altTextEnd]))
        remainingText = remainingText[remainingText.index(after: altTextEnd)...]
    }
    pieces.append(String(remainingText))

    let normalizedPiece: (Int) -> String = { index in
        pieces[index]
            .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }
    // Pieces alternate text and alt text, so every alt text sits at an odd index between two texts.
    return pieces.indices.map { index in
        guard index.isMultiple(of: 2) == false else {
            return pieces[index]
        }
        let altText = normalizedPiece(index)
        return altText == normalizedPiece(index - 1) || altText == normalizedPiece(index + 1) ? "" : pieces[index]
    }.joined()
}

/// Swaps the cell pipes of Markdown table rows for spaces; a pipe anywhere else is card text.
/// A table row is the header line above a table separator, a line below it before the next blank line,
/// or a line that starts and ends with a pipe.
private func replacingReviewTableRowPipes(text: String) -> String {
    let lines = text.split(omittingEmptySubsequences: false, whereSeparator: \.isNewline).map(String.init)
    var fencedLineIndexes = Set<Int>()
    var activeFence: ReviewMathFence? = nil
    for (lineIndex, line) in lines.enumerated() {
        if let openingFence = activeFence {
            fencedLineIndexes.insert(lineIndex)
            if reviewMathFenceCloses(line: line, openingFence: openingFence) {
                activeFence = nil
            }
        } else if let openingFence = reviewMathFence(line: line) {
            fencedLineIndexes.insert(lineIndex)
            activeFence = openingFence
        }
    }

    let isTableSeparator: (Int) -> Bool = { lineIndex in
        reviewContentTableSeparatorExpression.matches(lines[lineIndex])
    }
    let isTextLine: (Int) -> Bool = { lineIndex in
        fencedLineIndexes.contains(lineIndex) == false
            && lines[lineIndex].trimmingCharacters(in: .whitespaces).isEmpty == false
            && isTableSeparator(lineIndex) == false
    }

    var tableRowIndexes = Set<Int>()
    for lineIndex in lines.indices where fencedLineIndexes.contains(lineIndex) == false {
        let trimmedLine = lines[lineIndex].trimmingCharacters(in: .whitespaces)
        if isTableSeparator(lineIndex) {
            if lineIndex > 0 && isTextLine(lineIndex - 1) {
                tableRowIndexes.insert(lineIndex - 1)
            }
            var rowIndex = lineIndex + 1
            while rowIndex < lines.count && isTextLine(rowIndex) {
                tableRowIndexes.insert(rowIndex)
                rowIndex += 1
            }
        } else if trimmedLine.count > 1 && trimmedLine.hasPrefix("|") && trimmedLine.hasSuffix("|") {
            tableRowIndexes.insert(lineIndex)
        }
    }

    if tableRowIndexes.isEmpty {
        return text
    }

    return lines.enumerated().map { lineIndex, line in
        tableRowIndexes.contains(lineIndex) ? line.replacingOccurrences(of: "|", with: " ") : line
    }.joined(separator: "\n")
}

private let reviewPreviewEmptyImageAltTextExpression = makeReviewContentRegularExpression(pattern: #"!\[[ \t]*\]\("#)

private func normalizeReviewPreviewInlineMarkdown(text: String) -> String {
    let labeledText = reviewPreviewEmptyImageAltTextExpression.replacingMatches(
        in: text,
        with: NSRegularExpression.escapedTemplate(for: "![\(reviewPreviewEmptyImageAltText)](")
    )

    let markdown: AttributedString
    do {
        markdown = try AttributedString(
            markdown: labeledText,
            options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        )
    } catch {
        // Card text must never break a list row, so this line keeps its Markdown source.
        reviewContentPresentationLogger.error(
            "Review preview Markdown parse failed. error=\(error.localizedDescription, privacy: .public)"
        )
        return normalizeReviewPreviewInlineText(text: labeledText)
    }

    let markedText = markdown.runs[\.imageURL].map { imageURL, range in
        let runText = String(markdown[range].characters)
        return imageURL == nil
            ? runText
            : String(reviewPreviewImageAltTextStart) + runText + String(reviewPreviewImageAltTextEnd)
    }.joined()
    return normalizeReviewPreviewInlineText(text: markedText)
}

private func normalizeReviewPreviewInlineText(text: String) -> String {
    reviewSpeakableTextReplacingManagedMediaReferences(text: text, lineStart: 0, codeRanges: reviewMediaCodeRanges(text: text))
        .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

/// Non-empty text lines without fence or block-level Markdown markers; code inside a fence goes through
/// `normalizeFencedCodeLine`, every other line through `normalizeInlineText`.
private func makeReviewTextLinesWithoutMath(
    text: String,
    preservesOpeningBlockPrefix: Bool,
    normalizeInlineText: (String, Int) -> String,
    normalizeFencedCodeLine: (String) -> String
) -> [String] {
    let isMarkdown = classifyReviewContentPresentation(text: text) == .markdown

    var activeFence: ReviewMathFence? = nil
    var normalizedLines: [String] = []

    var lineStart = 0
    for (lineIndex, line) in text.components(separatedBy: .newlines).enumerated() {
        defer { lineStart += line.utf16.count + 1 }
        if let openingFence = activeFence {
            if reviewMathFenceCloses(line: line, openingFence: openingFence) {
                activeFence = nil
            } else {
                let codeLine = normalizeFencedCodeLine(line)
                if codeLine.isEmpty == false {
                    normalizedLines.append(codeLine)
                }
            }

            continue
        }

        if let openingFence = reviewMathFence(line: line) {
            activeFence = openingFence
            continue
        }

        let inlineText = !isMarkdown || (preservesOpeningBlockPrefix && lineIndex == 0)
            ? line
            : removingReviewMarkdownBlockPrefix(line: line)
        guard !inlineText.isEmpty else { continue }
        let offset = (line as NSString).range(of: inlineText, options: .literal).location
        let normalizedLine = normalizeInlineText(inlineText, lineStart + offset)
        if normalizedLine.isEmpty == false {
            normalizedLines.append(normalizedLine)
        }
    }

    return normalizedLines
}

/// Private scheme for accepted inline formulas routed through the Markdown inline image path.
/// It never reaches card storage, and managed media parsing ignores it because
/// `managedMediaAssetId(reference:)` requires the `fcasset:` prefix.
let reviewInlineMathImageScheme = "fcmath"

/// ASCII punctuation, which CommonMark lets a backslash escape back to the literal character.
/// Escaping all of it keeps a LaTeX alt text from breaking out of the `![alt](url)` syntax.
private let reviewMarkdownEscapableCharacters: Set<Character> = Set(##"!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~"##)

/// The reference is content-derived so that two cards whose only difference is the formula parse
/// to different inline nodes. Equal nodes would keep MarkdownUI's view identity, its cached
/// `inlineImages` state, and its `.task(id:)`, and the previous card's formula would keep showing.
private func reviewInlineMathImageSource(index: Int, latex: String) -> String {
    "\(reviewInlineMathImageScheme):\(index)-\(reviewInlineMathDigest(latex: latex))"
}

/// FNV-1a over UTF-8. Deterministic across process launches, unlike Swift's seeded `Hasher`.
private func reviewInlineMathDigest(latex: String) -> String {
    var hash: UInt64 = 0xcbf2_9ce4_8422_2325
    for byte in latex.utf8 {
        hash ^= UInt64(byte)
        hash = hash &* 0x0000_0100_0000_01b3
    }

    let hexDigest = String(hash, radix: 16)
    return String(repeating: "0", count: max(0, 16 - hexDigest.count)) + hexDigest
}

/// The alt text carries the LaTeX because a paragraph holding nothing but the formula reaches
/// MarkdownUI's `ImageView`, which overrides the image label with `.accessibilityLabel(alt)`.
private func makeReviewInlineMathImageReference(source: String, latex: String) -> String {
    "![\(reviewMarkdownEscapedAltText(text: latex))](\(source))"
}

private func reviewMarkdownEscapedAltText(text: String) -> String {
    var escapedText = ""
    escapedText.reserveCapacity(text.count * 2)

    for character in text {
        if reviewMarkdownEscapableCharacters.contains(character) {
            escapedText.append("\\")
        }
        escapedText.append(character)
    }

    return escapedText
}

private func makeReviewSegmentedMarkdownContent(
    mathBlocks: [ReviewMathBlock]
) -> ReviewManagedMarkdownContent {
    var blocks: [ReviewManagedMarkdownBlock] = []
    var inlineMath: [ReviewInlineMathReference] = []
    var pendingMarkdown = ""

    func flushPendingMarkdown() {
        let markdownText = pendingMarkdown
        pendingMarkdown = ""
        guard markdownText.isEmpty == false else {
            return
        }

        if let managedMarkdownContent = makeReviewManagedMarkdownContent(
            text: markdownText,
            inlineMath: inlineMath
        ) {
            blocks.append(contentsOf: managedMarkdownContent.blocks)
        } else {
            appendReviewMarkdownBlock(text: markdownText, inlineMath: inlineMath, blocks: &blocks)
        }
    }

    for mathBlock in mathBlocks {
        switch mathBlock {
        case .markdown(let text):
            pendingMarkdown += text
        case .formula(let formula) where formula.continuesParagraph:
            // An accepted inline formula stays inside its paragraph as an inline image reference.
            let source = reviewInlineMathImageSource(index: inlineMath.count, latex: formula.latex)
            pendingMarkdown += makeReviewInlineMathImageReference(source: source, latex: formula.latex)
            inlineMath.append(ReviewInlineMathReference(source: source, formula: formula))
        case .formula(let formula):
            flushPendingMarkdown()
            blocks.append(.formula(formula))
        }
    }
    flushPendingMarkdown()

    return ReviewManagedMarkdownContent(blocks: blocks)
}

/// Each Markdown block gets only the formulas its own fragment addresses, so a render failure is
/// reported once, under the block that actually holds the broken formula.
private func reviewInlineMathReferences(
    text: String,
    inlineMath: [ReviewInlineMathReference]
) -> [ReviewInlineMathReference] {
    guard inlineMath.isEmpty == false else {
        return []
    }

    return inlineMath.filter { reference in
        text.contains(reference.source)
    }
}

private func hasStrongMarkdownCue(text: String) -> Bool {
    let fullRange = NSRange(text.startIndex..<text.endIndex, in: text)
    return reviewContentMarkdownExpressions.contains { expression in
        expression.firstMatch(in: text, options: [], range: fullRange) != nil
    }
}

private func hasInlineMarkdownFormatting(text: String) -> Bool {
    guard text.contains(where: { "*_~".contains($0) }) else {
        return false
    }

    // MarkdownUI exposes semantic HTML rather than its syntax tree. Raw HTML is omitted and
    // literal text is escaped, so these tags identify formatting accepted by the renderer.
    let html = MarkdownContent(text).renderHTML()
    return html.contains("<em>") || html.contains("<strong>") || html.contains("<del>")
}

private func removingReviewMarkdownBlockPrefix(line: String) -> String {
    let trimmedLine = line.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedLine.isEmpty {
        return ""
    }

    if reviewContentThematicBreakExpression.matches(trimmedLine) || reviewContentTableSeparatorExpression.matches(trimmedLine) {
        return ""
    }

    let withoutHeading = reviewContentHeadingExpression.replacingMatches(in: trimmedLine, with: "")
    let withoutQuote = reviewContentBlockquoteExpression.replacingMatches(in: withoutHeading, with: "")
    let withoutUnorderedList = reviewContentUnorderedListExpression.replacingMatches(in: withoutQuote, with: "")
    return reviewContentOrderedListExpression.replacingMatches(in: withoutUnorderedList, with: "")
}

private func normalizeReviewSpeakableLines(lines: [String]) -> String {
    lines.map { line in
        normalizeReviewSpeakableInlineText(text: line, lineStart: 0, codeRanges: [])
    }.filter { line in
        line.isEmpty == false
    }.joined(separator: "\n")
}

private func normalizeReviewSpeakableInlineText(text: String, lineStart: Int, codeRanges: [NSRange]) -> String {
    reviewSpeakableTextReplacingManagedMediaReferences(text: text, lineStart: lineStart, codeRanges: codeRanges)
        .replacingOccurrences(of: "`", with: "")
        .replacingOccurrences(of: "|", with: " ")
        .replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

private func makeReviewManagedMarkdownContent(
    text: String,
    inlineMath: [ReviewInlineMathReference] = []
) -> ReviewManagedMarkdownContent? {
    var activeFence: ReviewMathFence? = nil
    var pendingMarkdownLines: [String] = []
    var blocks: [ReviewManagedMarkdownBlock] = []
    var didFindManagedMedia = false
    let galleries = reviewManagedMarkdownGalleries(text: text)
    let codeRanges = reviewMediaCodeRanges(text: text.replacingOccurrences(of: "\r\n", with: "\n"))
    var lineStart = 0
    var galleryEndLine = 0

    for (lineIndex, line) in reviewMarkdownSourceLines(text: text).enumerated() {
        defer { lineStart += line.utf16.count + 1 }
        let lineNumber = lineIndex + 1
        if lineNumber <= galleryEndLine {
            continue
        }

        if let openingFence = activeFence {
            pendingMarkdownLines.append(line)
            if reviewMathFenceCloses(line: line, openingFence: openingFence) {
                activeFence = nil
            }
            continue
        }

        if let openingFence = reviewMathFence(line: line) {
            activeFence = openingFence
            pendingMarkdownLines.append(line)
            continue
        }

        if let gallery = galleries[lineNumber] {
            appendReviewPendingMarkdownBlocks(
                lines: &pendingMarkdownLines,
                inlineMath: inlineMath,
                blocks: &blocks
            )
            blocks.append(.mediaGallery(gallery.items))
            didFindManagedMedia = true
            galleryEndLine = gallery.endLine
            continue
        }

        let lineBlocks = splitReviewManagedMediaLine(
            line: line,
            matches: reviewManagedMediaMatches(line: line, lineStart: lineStart, codeRanges: codeRanges),
            inlineMath: inlineMath
        )
        if lineBlocks.contains(where: { block in
            if case .managedMedia = block {
                return true
            }
            return false
        }) == false {
            pendingMarkdownLines.append(line)
            continue
        }

        appendReviewPendingMarkdownBlocks(
            lines: &pendingMarkdownLines,
            inlineMath: inlineMath,
            blocks: &blocks
        )
        blocks.append(contentsOf: lineBlocks)
        didFindManagedMedia = true
    }

    appendReviewPendingMarkdownBlocks(
        lines: &pendingMarkdownLines,
        inlineMath: inlineMath,
        blocks: &blocks
    )
    guard didFindManagedMedia else {
        return nil
    }

    return ReviewManagedMarkdownContent(blocks: blocks)
}

/// Splits at the line endings CommonMark recognizes, so line numbers match Foundation's source positions.
private func reviewMarkdownSourceLines(text: String) -> [String] {
    text.split(omittingEmptySubsequences: false) { character in
        character == "\n" || character == "\r" || character == "\r\n"
    }.map(String.init)
}

/// An image of a gallery paragraph, as docs/review-markdown-rendering.md "Image galleries" defines it.
struct ReviewMarkdownGalleryImage {
    let url: URL
    let label: String?
    let sourceLines: ClosedRange<Int>?
}

struct ReviewMarkdownGalleryParagraph {
    let identity: Int
    let isTopLevel: Bool
    let images: [ReviewMarkdownGalleryImage]
}

/// Paragraphs whose only content is two or more images separated by spaces, tabs, or soft line breaks.
/// A hard break, a linked or emphasized image, or an inline formula keeps the paragraph as it is.
func reviewMarkdownGalleryParagraphs(markdown: AttributedString) -> [ReviewMarkdownGalleryParagraph] {
    var paragraphs: [ReviewMarkdownGalleryParagraph] = []
    var currentParagraph: PresentationIntent.IntentType?
    var currentIsTopLevel = false
    var currentImages: [ReviewMarkdownGalleryImage] = []
    var isCurrentGalleryCandidate = false

    func finishParagraph() {
        if let currentParagraph, isCurrentGalleryCandidate, currentImages.count >= 2 {
            paragraphs.append(ReviewMarkdownGalleryParagraph(
                identity: currentParagraph.identity,
                isTopLevel: currentIsTopLevel,
                images: currentImages
            ))
        }
        currentParagraph = nil
        currentImages = []
    }

    for run in markdown.runs {
        let components = run.presentationIntent?.components ?? []
        guard let paragraph = components.first, paragraph.kind == .paragraph else {
            finishParagraph()
            continue
        }
        if currentParagraph?.identity != paragraph.identity {
            finishParagraph()
            currentParagraph = paragraph
            currentIsTopLevel = components.count == 1
            isCurrentGalleryCandidate = true
        }
        guard isCurrentGalleryCandidate else {
            continue
        }

        let text = String(markdown[run.range].characters)
        let inlineIntent = run.inlinePresentationIntent ?? []
        if let url = run.imageURL, run.link == nil, inlineIntent.isEmpty, url.scheme != reviewInlineMathImageScheme {
            currentImages.append(ReviewMarkdownGalleryImage(
                url: url,
                label: reviewMarkdownImageLabel(altText: text),
                sourceLines: run.markdownSourcePosition.map { position in position.startLine...position.endLine }
            ))
        } else if run.imageURL != nil || run.link != nil || (inlineIntent.isEmpty == false && inlineIntent != .softBreak)
                    || text.contains(where: { character in character != " " && character != "\t" }) {
            isCurrentGalleryCandidate = false
        }
    }
    finishParagraph()

    return paragraphs
}

private let reviewContentPresentationLogger: Logger = Logger(
    subsystem: appBundleIdentifier(),
    category: "review_content"
)

/// Foundation renders an image without alt text as this character and reports no source position for it.
private let reviewMarkdownEmptyImageAltText = "\u{FFFC}"

/// The description of a rendered Markdown image, nil for an image without alt text.
func reviewMarkdownImageLabel(altText: String) -> String? {
    let label = altText.trimmingCharacters(in: .whitespacesAndNewlines)
    return label.isEmpty || label == reviewMarkdownEmptyImageAltText ? nil : label
}

private struct ReviewManagedMarkdownGallery {
    let endLine: Int
    let items: [ReviewMediaGalleryItem]
}

/// Top-level gallery paragraphs holding at least one managed image, keyed by their first source line.
private func reviewManagedMarkdownGalleries(text: String) -> [Int: ReviewManagedMarkdownGallery] {
    guard text.range(of: managedMediaAssetReferenceSchemePrefix, options: .caseInsensitive) != nil else {
        return [:]
    }

    // Giving empty alt texts the character Foundation shows for them anyway makes every image report its line.
    let positionedText = text.replacingOccurrences(of: "![]", with: "![\(reviewMarkdownEmptyImageAltText)]")
    let markdown: AttributedString
    do {
        markdown = try AttributedString(
            markdown: positionedText,
            options: .init(interpretedSyntax: .full, appliesSourcePositionAttributes: true)
        )
    } catch {
        // Card text must never crash review, so this side keeps per-line rendering without galleries.
        reviewContentPresentationLogger.error(
            "Review Markdown gallery parse failed. error=\(error.localizedDescription, privacy: .public)"
        )
        return [:]
    }

    var galleries: [Int: ReviewManagedMarkdownGallery] = [:]
    for paragraph in reviewMarkdownGalleryParagraphs(markdown: markdown) where paragraph.isTopLevel {
        let items = paragraph.images.map(reviewMediaGalleryItem(image:))
        guard items.contains(where: { item in
            if case .managed = item {
                return true
            }
            return false
        }) else {
            continue
        }
        // Alt text Foundation renders empty, such as a lone line break, has no source line; keep per-line rendering.
        guard let firstLines = paragraph.images.first?.sourceLines,
              let lastLines = paragraph.images.last?.sourceLines else {
            continue
        }

        galleries[firstLines.lowerBound] = ReviewManagedMarkdownGallery(endLine: lastLines.upperBound, items: items)
    }

    return galleries
}

private func reviewMediaGalleryItem(image: ReviewMarkdownGalleryImage) -> ReviewMediaGalleryItem {
    let reference = image.url.absoluteString
    guard let mediaAssetId = parseManagedMediaAssetId(reference: reference),
          let state = managedMediaAssetReferenceState(reference: reference) else {
        return .linked(url: image.url, label: image.label)
    }

    return .managed(ReviewManagedMediaReference(
        mediaAssetId: mediaAssetId,
        state: state,
        label: image.label,
        isImageSyntax: true
    ))
}

private func splitReviewManagedMediaLine(
    line: String,
    matches: [NSTextCheckingResult],
    inlineMath: [ReviewInlineMathReference]
) -> [ReviewManagedMarkdownBlock] {
    guard matches.isEmpty == false else {
        return makeReviewMarkdownOnlyBlocks(text: line, inlineMath: inlineMath)
    }

    var blocks: [ReviewManagedMarkdownBlock] = []
    var currentIndex = line.startIndex
    var didFindManagedMedia = false

    for match in matches {
        guard let urlRange = Range(match.range(at: 3), in: line) else {
            continue
        }
        let rawReference = String(line[urlRange])
        guard let mediaAssetId = parseManagedMediaAssetId(reference: rawReference),
              let state = managedMediaAssetReferenceState(reference: rawReference),
              let matchRange = Range(match.range, in: line) else {
            continue
        }

        let precedingText = String(line[currentIndex..<matchRange.lowerBound])
        appendReviewMarkdownBlock(text: precedingText, inlineMath: inlineMath, blocks: &blocks)

        let label = reviewManagedMediaLabel(line: line, match: match)
        let isImageSyntax = match.range(at: 1).location != NSNotFound
        blocks.append(
            .managedMedia(
                ReviewManagedMediaReference(
                    mediaAssetId: mediaAssetId,
                    state: state,
                    label: label,
                    isImageSyntax: isImageSyntax
                )
            )
        )
        currentIndex = matchRange.upperBound
        didFindManagedMedia = true
    }

    guard didFindManagedMedia else {
        return makeReviewMarkdownOnlyBlocks(text: line, inlineMath: inlineMath)
    }

    appendReviewMarkdownBlock(
        text: String(line[currentIndex..<line.endIndex]),
        inlineMath: inlineMath,
        blocks: &blocks
    )
    return blocks
}

private func makeReviewMarkdownOnlyBlocks(
    text: String,
    inlineMath: [ReviewInlineMathReference]
) -> [ReviewManagedMarkdownBlock] {
    [
        .markdown(
            makeReviewMarkdownContent(text: text),
            inlineMath: reviewInlineMathReferences(text: text, inlineMath: inlineMath)
        )
    ]
}

private func appendReviewPendingMarkdownBlocks(
    lines: inout [String],
    inlineMath: [ReviewInlineMathReference],
    blocks: inout [ReviewManagedMarkdownBlock]
) {
    let markdownText = lines.joined(separator: "\n")
    lines.removeAll()
    appendReviewMarkdownBlock(text: markdownText, inlineMath: inlineMath, blocks: &blocks)
}

private func appendReviewMarkdownBlock(
    text: String,
    inlineMath: [ReviewInlineMathReference],
    blocks: inout [ReviewManagedMarkdownBlock]
) {
    guard text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false else {
        return
    }

    blocks.append(
        .markdown(
            makeReviewMarkdownContent(text: text),
            inlineMath: reviewInlineMathReferences(text: text, inlineMath: inlineMath)
        )
    )
}

private func reviewMediaCodeRanges(text: String) -> [NSRange] {
    guard text.contains(#"\]"#), text.localizedCaseInsensitiveContains(managedMediaAssetReferenceSchemePrefix) else {
        return []
    }
    let fullRange = NSRange(text.startIndex..<text.endIndex, in: text)
    do {
        let markdown = try AttributedString(
            markdown: text, options: .init(interpretedSyntax: .full, appliesSourcePositionAttributes: true)
        )
        return markdown.runs.compactMap { run in
            let codeBlock = run.presentationIntent?.components.contains { component in
                if case .codeBlock = component.kind { return true }
                return false
            } == true
            guard codeBlock || run.inlinePresentationIntent?.contains(.code) == true else { return nil }
            guard let position = run.markdownSourcePosition,
                  let range = Range<String.Index>(position, in: text) else {
                reviewContentPresentationLogger.error("Review Markdown code position unavailable")
                return fullRange
            }
            return NSRange(range, in: text)
        }
    } catch {
        reviewContentPresentationLogger.error("Review Markdown code parse failed. error=\(error.localizedDescription, privacy: .public)")
        return [fullRange]
    }
}

private func reviewManagedMediaMatches(line: String, lineStart: Int, codeRanges: [NSRange]) -> [NSTextCheckingResult] {
    let fullRange = NSRange(line.startIndex..<line.endIndex, in: line)
    guard line.contains(#"\]"#) else {
        return reviewManagedMediaReferenceExpression.matches(in: line, range: fullRange)
    }
    var matches: [NSTextCheckingResult] = []
    var offset = 0
    while offset < fullRange.length {
        let remaining = NSRange(location: offset, length: fullRange.length - offset)
        guard let match = reviewManagedMediaReferenceExpression.firstMatch(in: line, range: remaining) else { break }
        if let label = Range(match.range(at: 2), in: line),
           let escapedClose = line[label].range(of: #"\]"#) {
            let start = lineStart + match.range.location
            let close = lineStart + escapedClose.lowerBound.utf16Offset(in: line)
            if let code = codeRanges.first(where: { NSLocationInRange(start, $0) || NSLocationInRange(close, $0) }) {
                // Keep later, independently recognized references in the same span.
                offset = min(NSMaxRange(code), close + 2) - lineStart
                continue
            }
            // A plain link following an escaped closing bracket has its own opener.
            if match.range(at: 1).location == NSNotFound,
               let nextLink = line[escapedClose.upperBound..<label.upperBound].firstIndex(of: "[") {
                offset = nextLink.utf16Offset(in: line)
                continue
            }
        }
        matches.append(match)
        offset = NSMaxRange(match.range)
    }
    return matches
}

private func reviewManagedMediaLabel(line: String, match: NSTextCheckingResult) -> String? {
    guard let labelRange = Range(match.range(at: 2), in: line) else {
        return nil
    }

    let label = reviewManagedLabelEscapeExpression.replacingMatches(in: String(line[labelRange]), with: "$1")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return label.isEmpty ? nil : label
}

private func reviewSpeakableTextReplacingManagedMediaReferences(
    text: String,
    lineStart: Int,
    codeRanges: [NSRange]
) -> String {
    let matches = reviewManagedMediaMatches(line: text, lineStart: lineStart, codeRanges: codeRanges).reversed()
    var output = text

    for match in matches {
        guard let urlRange = Range(match.range(at: 3), in: output) else {
            continue
        }
        let rawReference = String(output[urlRange])
        guard parseManagedMediaAssetId(reference: rawReference) != nil,
              managedMediaAssetReferenceState(reference: rawReference) != nil,
              let matchRange = Range(match.range, in: output) else {
            continue
        }

        let label = reviewManagedMediaLabel(line: output, match: match) ?? ""
        output.replaceSubrange(matchRange, with: label)
    }

    return output
}
