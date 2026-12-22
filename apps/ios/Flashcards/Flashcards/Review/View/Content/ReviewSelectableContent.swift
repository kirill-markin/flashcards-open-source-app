import Foundation
import SwiftUI
import UIKit

struct ReviewSelectableContent {
    let attributedText: NSAttributedString
    let didFailRenderingFormula: Bool
}

@MainActor
func makeReviewSelectableContent(
    content: ReviewRenderedContent,
    surfaceStyle: ReviewCardSurfaceStyle,
    environment: EnvironmentValues,
    textFont: UIFont? = nil,
    textColor: UIColor = .label
) throws -> ReviewSelectableContent {
    let font = textFont ?? UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: surfaceStyle == .front ? 18 : 17))
    let result = NSMutableAttributedString()
    var hasFormulaRenderingFailure = false
    let appearance = UITraitCollection(userInterfaceStyle: environment.colorScheme == .dark ? .dark : .light)
    let markdownFormulaColor = reviewMathRenderableColor(UIColor.label.resolvedColor(with: appearance))

    func appendBlockAttachment(view: AnyView, text: String, accessibility: ReviewContentAttachmentAccessibility, attributes: [NSAttributedString.Key: Any], to destination: NSMutableAttributedString) {
        let value = NSMutableAttributedString(attachment: ReviewContentAttachment(
            content: .hosted(AnyView(view.transformEnvironment(\.self) { hostedEnvironment in
                // The hosting controller derives these from its own window and accessibility state.
                let accessibilityEnabled = hostedEnvironment.accessibilityEnabled
                let legibilityWeight = hostedEnvironment.legibilityWeight
                hostedEnvironment = environment
                hostedEnvironment.accessibilityEnabled = accessibilityEnabled
                hostedEnvironment.legibilityWeight = legibilityWeight
            })),
            copyText: text,
            accessibility: accessibility
        ))
        value.addAttributes(attributes, range: NSRange(location: 0, length: value.length))
        destination.append(value)
    }

    func appendInlineFormula(
        _ formula: ReviewFormulaContent,
        fontSize: CGFloat,
        color: UIColor,
        attributes: [NSAttributedString.Key: Any],
        to destination: NSMutableAttributedString
    ) -> Bool {
        let entry = reviewInlineMathImageEntry(
            formula: formula, fontSize: fontSize, color: color, displayScale: environment.displayScale
        )
        let attachment = ReviewInlineMathAttachment(image: entry.image, formula: formula)
        destination.append(NSAttributedString(attachment: attachment, attributes: attributes))
        return entry.didFailRendering
    }

    func appendFormulaRenderingFailure() {
        hasFormulaRenderingFailure = true
        result.append(NSAttributedString(
            string: "\n" + String(localized: "Formula couldn't be rendered. Check the LaTeX syntax.", table: "ReviewCards"),
            attributes: [.font: UIFont.preferredFont(forTextStyle: .caption1), .foregroundColor: UIColor.systemRed]
        ))
    }

    func appendMarkdown(_ markdown: ReviewMarkdownContent, formulas: [ReviewInlineMathReference]) throws {
        let parsed = try markdown.parsed()
        let source = parsed.source
        let value = parsed.value
        let hasNativeBreaks = value.runs.contains { run in
            run.presentationIntent?.components.contains(where: { $0.kind == .thematicBreak }) == true
        }
        // Recover breaks only on Foundation runtimes that omit their nodes; source positions exclude code.
        let occupiedLines = Set(value.runs.flatMap { run -> [Int] in
            guard run.presentationIntent?.components.contains(where: { $0.kind == .thematicBreak }) != true,
                  let position = run.markdownSourcePosition else { return [] }
            return Array(position.startLine...position.endLine)
        })
        var breaks = hasNativeBreaks ? [] : source.components(separatedBy: "\n").enumerated().compactMap { index, line -> Int? in
            let marker = line.replacingOccurrences(of: ">", with: "").filter { $0.isWhitespace == false }
            guard occupiedLines.contains(index + 1) == false, marker.count >= 3,
                  let first = marker.first, "*-_".contains(first), marker.allSatisfy({ $0 == first }) else { return nil }
            return index + 1
        }
        var previousBlock: Int?
        var listItemFirstBlocks: [Int: Int] = [:]
        var table: ReviewSelectableTableContent?
        var previousAttributes: [NSAttributedString.Key: Any] = [:]
        let codeBlocks = value.runs.reduce(into: [Int: String]()) { blocks, run in
            guard let block = run.presentationIntent?.components.first(where: {
                if case .codeBlock = $0.kind { return true }
                return false
            }) else { return }
            blocks[block.identity, default: ""] += String(value[run.range].characters)
        }
        var renderedCodeBlocks: Set<Int> = []
        let galleries = Dictionary(uniqueKeysWithValues: reviewMarkdownGalleryParagraphs(markdown: value).map { paragraph in
            (paragraph.identity, paragraph.images)
        })
        var renderedGalleries: Set<Int> = []

        func outermostList(_ components: [PresentationIntent.IntentType]) -> PresentationIntent.IntentType? {
            components.last { $0.kind == .unorderedList || $0.kind == .orderedList }
        }

        // Paragraph spacing applies per text line, and a hard break ends a line inside its block.
        let listLastLines = value.runs.reduce(into: [Int: (block: Int, start: AttributedString.Index)]()) { lines, run in
            let components = run.presentationIntent?.components ?? []
            guard let block = components.first, let list = outermostList(components) else { return }
            if run.inlinePresentationIntent?.contains(.lineBreak) == true {
                lines[list.identity] = (block.identity, run.range.upperBound)
            } else if lines[list.identity]?.block != block.identity {
                lines[list.identity] = (block.identity, run.range.lowerBound)
            }
        }

        func appendTable() {
            guard let tableContent = table else { return }
            if previousBlock != nil {
                result.append(NSAttributedString(string: "\n", attributes: previousAttributes))
            }
            #if targetEnvironment(macCatalyst)
            result.append(NSAttributedString(attachment: ReviewContentAttachment(
                content: .table(tableContent.rows),
                copyText: tableContent.copyText,
                accessibility: .text(tableContent.copyText)
            )))
            #else
            appendBlockAttachment(
                view: AnyView(ReviewSelectableTable(rows: tableContent.rows)),
                text: tableContent.copyText,
                accessibility: .text(tableContent.copyText),
                attributes: [:],
                to: result
            )
            #endif
            result.append(NSAttributedString(string: "\n"))
            table = nil
            previousBlock = nil
            previousAttributes = [:]
        }

        func appendBreak() {
            if result.length > 0 { result.append(NSAttributedString(string: "\n", attributes: previousAttributes)) }
            appendBlockAttachment(view: AnyView(Divider().padding(.vertical, 16)), text: "---", accessibility: .text("---"), attributes: [:], to: result)
            previousBlock = nil
            previousAttributes = [:]
        }
        var didFailRenderingFormula = false
        for run in value.runs {
            let components = run.presentationIntent?.components ?? []
            let tableIntent = components.first { if case .table = $0.kind { return true }; return false }
            if table?.identity != tableIntent?.identity { appendTable() }
            while let line = breaks.first, let startLine = run.markdownSourcePosition?.startLine, line < startLine {
                appendBreak()
                result.append(NSAttributedString(string: "\n"))
                breaks.removeFirst()
            }
            if components.contains(where: { $0.kind == .thematicBreak }) {
                appendBreak()
                result.append(NSAttributedString(string: "\n"))
                continue
            }
            let block = components.first
            var destination = result
            var tableAlignment: NSTextAlignment?
            var isTableHeader = false
            if let tableIntent, case .table(let columns) = tableIntent.kind,
               let cell = components.first(where: { if case .tableCell = $0.kind { return true }; return false }),
               case .tableCell(let column) = cell.kind {
                let row = components.compactMap { component -> Int? in
                    switch component.kind {
                    case .tableHeaderRow: return 0
                    case .tableRow(let index): return index
                    default: return nil
                    }
                }.first ?? 0
                var currentTable = table ?? ReviewSelectableTableContent(identity: tableIntent.identity, columns: columns)
                destination = currentTable.cell(row: row, column: column)
                table = currentTable
                switch columns[column].alignment {
                case .left: tableAlignment = .left
                case .center: tableAlignment = .center
                case .right: tableAlignment = .right
                @unknown default: tableAlignment = .natural
                }
                isTableHeader = components.contains { $0.kind == .tableHeaderRow }
            }
            var listMarker: String?
            if tableIntent == nil, let block, block.identity != previousBlock {
                if previousBlock != nil {
                    result.append(NSAttributedString(string: "\n", attributes: previousAttributes))
                }
                if let item = components.first(where: { if case .listItem = $0.kind { return true }; return false }),
                   case .listItem(let ordinal) = item.kind, listItemFirstBlocks[item.identity] == nil {
                    let ordered = components.contains { if case .orderedList = $0.kind { return true }; return false }
                    listMarker = ordered ? "\(ordinal). " : "• "
                    listItemFirstBlocks[item.identity] = block.identity
                }
                previousBlock = block.identity
            }

            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = 3
            paragraph.paragraphSpacing = 10
            let isListLastLine = outermostList(components).flatMap { listLastLines[$0.identity] }
                .map { run.range.lowerBound >= $0.start } ?? false
            var pointSize = font.pointSize
            var traits: UIFontDescriptor.SymbolicTraits = []
            for component in components {
                switch component.kind {
                case .header(let level):
                    pointSize *= [1.5, 1.3, 1.15, 1, 0.95, 0.9][min(max(level - 1, 0), 5)]
                    traits.insert(.traitBold)
                case .blockQuote:
                    paragraph.headIndent += 16
                    paragraph.firstLineHeadIndent += 16
                case .listItem:
                    paragraph.headIndent += 18
                    if listItemFirstBlocks[component.identity] != block?.identity {
                        paragraph.firstLineHeadIndent += 18
                    }
                    if isListLastLine == false { paragraph.paragraphSpacing = 4 }
                default:
                    break
                }
            }
            if let tableAlignment {
                paragraph.alignment = tableAlignment
                paragraph.paragraphSpacing = 0
            }
            if isTableHeader { traits.insert(.traitBold) }
            let codeBlock = components.first(where: {
                if case .codeBlock = $0.kind { return true }
                return false
            })
            let inline = run.inlinePresentationIntent ?? []
            if inline.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
            if inline.contains(.emphasized) { traits.insert(.traitItalic) }
            let isCode = codeBlock == nil && inline.contains(.code)
            let baseFont = isCode ? UIFont.monospacedSystemFont(ofSize: pointSize * 0.88, weight: .regular) : UIFont.systemFont(ofSize: pointSize)
            let styledFont = baseFont.fontDescriptor.withSymbolicTraits(traits).map { UIFont(descriptor: $0, size: baseFont.pointSize) } ?? baseFont
            var attributes: [NSAttributedString.Key: Any] = [.font: styledFont, .foregroundColor: UIColor.label, .paragraphStyle: paragraph]
            if isCode { attributes[.backgroundColor] = UIColor.secondarySystemBackground }
            if inline.contains(.strikethrough) { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
            if let link = run.link { attributes[.link] = link }
            if let listMarker {
                destination.append(NSAttributedString(
                    string: listMarker,
                    attributes: [.font: font, .foregroundColor: UIColor.label, .paragraphStyle: paragraph]
                ))
            }
            if let codeBlock, let code = codeBlocks[codeBlock.identity] {
                guard renderedCodeBlocks.insert(codeBlock.identity).inserted else { continue }
                appendBlockAttachment(
                    view: AnyView(ReviewSelectableCodeBlock(
                        code: code,
                        font: UIFont.monospacedSystemFont(ofSize: font.pointSize * 0.88, weight: .regular)
                    )),
                    text: code,
                    accessibility: .text(code),
                    attributes: attributes,
                    to: destination
                )
                previousAttributes = attributes
                continue
            }

            previousAttributes = attributes
            if let block, let images = galleries[block.identity] {
                if renderedGalleries.insert(block.identity).inserted {
                    appendBlockAttachment(
                        view: AnyView(ReviewImageGalleryGrid(cells: images.map { makeReviewLinkedImageCell(url: $0.url) })),
                        text: images.map { reviewMediaCopyText(item: .linked(url: $0.url, label: $0.label)) }.joined(separator: " "),
                        accessibility: .image(label: reviewMediaAccessibilityLabel(labels: images.map(\.label))),
                        attributes: attributes,
                        to: destination
                    )
                }
                continue
            }
            let text = String(value[run.range].characters)
            if let url = run.imageURL {
                if let formula = formulas.first(where: { $0.source == url.absoluteString }) {
                    let failed = appendInlineFormula(
                        formula.formula, fontSize: font.pointSize, color: markdownFormulaColor,
                        attributes: attributes, to: destination
                    )
                    didFailRenderingFormula = didFailRenderingFormula || failed
                } else {
                    appendBlockAttachment(view: makeReviewLinkedImageCell(url: url), text: text, accessibility: .image(label: reviewMarkdownImageLabel(altText: text)), attributes: attributes, to: destination)
                }
                continue
            }

            destination.append(NSAttributedString(string: text, attributes: attributes))
        }
        appendTable()
        for _ in breaks { appendBreak() }
        if didFailRenderingFormula {
            appendFormulaRenderingFailure()
        }
    }

    switch content {
    case .mathText(let blocks):
        let textFont = textFont ?? font
        let formulaColor = reviewMathRenderableColor(textColor.resolvedColor(with: appearance))
        let attributes: [NSAttributedString.Key: Any] = [.font: textFont, .foregroundColor: textColor]
        var didFailRenderingFormula = false
        for block in blocks {
            switch block {
            case .markdown(let source):
                result.append(NSAttributedString(string: source, attributes: attributes))
            case .formula(let formula):
                if formula.continuesParagraph {
                    let failed = appendInlineFormula(
                        formula, fontSize: textFont.pointSize, color: formulaColor, attributes: attributes, to: result
                    )
                    didFailRenderingFormula = didFailRenderingFormula || failed
                } else {
                    appendBlockAttachment(
                        view: AnyView(ReviewMathFormulaView(formula: formula, surfaceStyle: surfaceStyle, textFontSize: textFont.pointSize, textColor: Color(uiColor: formulaColor))),
                        text: formula.originalSource, accessibility: .text(formula.originalSource), attributes: attributes, to: result
                    )
                }
            }
        }
        if didFailRenderingFormula {
            appendFormulaRenderingFailure()
        }
    case .shortPlain(let text):
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        let style: UIFont.TextStyle = surfaceStyle == .front ? .title2 : .title3
        let base = UIFont.preferredFont(forTextStyle: style)
        let titleFont = UIFont.systemFont(ofSize: base.pointSize, weight: surfaceStyle == .front ? .semibold : .medium)
        result.append(NSAttributedString(string: text, attributes: [.font: titleFont, .foregroundColor: UIColor.label, .paragraphStyle: paragraph]))
    case .paragraphPlain(let text):
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 3
        result.append(NSAttributedString(string: text, attributes: [.font: UIFont.preferredFont(forTextStyle: .body), .foregroundColor: UIColor.label, .paragraphStyle: paragraph]))
    case .markdown(let markdown):
        try appendMarkdown(markdown, formulas: [])
    case .managedMarkdown(let managed):
        for (index, block) in managed.blocks.enumerated() {
            if index > 0 { result.append(NSAttributedString(string: "\n")) }
            switch block {
            case .markdown(let markdown, let formulas):
                try appendMarkdown(markdown, formulas: formulas)
            case .formula(let formula):
                appendBlockAttachment(view: AnyView(ReviewMathFormulaView(formula: formula, surfaceStyle: surfaceStyle, rendering: ReviewFormulaState())), text: formula.originalSource, accessibility: .text(formula.originalSource), attributes: [:], to: result)
            case .managedMedia(let reference):
                appendBlockAttachment(view: makeReviewManagedMediaCell(reference: reference, surfaceStyle: surfaceStyle), text: reviewMediaCopyText(item: .managed(reference)), accessibility: reviewManagedMediaAccessibility(reference: reference), attributes: [:], to: result)
            case .mediaGallery(let items):
                let cells = items.map { item -> AnyView in
                    switch item {
                    case .managed(let reference):
                        return makeReviewManagedMediaCell(reference: reference, surfaceStyle: surfaceStyle)
                    case .linked(let url, _):
                        return makeReviewLinkedImageCell(url: url)
                    }
                }
                let copyText = items.map(reviewMediaCopyText(item:)).filter { $0.isEmpty == false }.joined(separator: " ")
                let labels = items.map { item -> String? in
                    switch item {
                    case .managed(let reference):
                        return reference.label
                    case .linked(_, let label):
                        return label
                    }
                }
                appendBlockAttachment(view: AnyView(ReviewImageGalleryGrid(cells: cells)), text: copyText, accessibility: .image(label: reviewMediaAccessibilityLabel(labels: labels)), attributes: [:], to: result)
            }
        }
    }
    return ReviewSelectableContent(attributedText: result, didFailRenderingFormula: hasFormulaRenderingFailure)
}

@MainActor
private func makeReviewManagedMediaCell(reference: ReviewManagedMediaReference, surfaceStyle: ReviewCardSurfaceStyle) -> AnyView {
    AnyView(ReviewManagedMediaView(reference: reference, surfaceStyle: surfaceStyle, retainedState: ReviewManagedMediaState()))
}

@MainActor
private func makeReviewLinkedImageCell(url: URL) -> AnyView {
    AnyView(ReviewLinkedImageView(state: ReviewLinkedImageState(url: url)))
}

/// Copies what a reader saw, as a browser copies an `<img>`: a managed asset copies its description or nothing,
/// never its internal id; a linked image without a description copies its URL.
private func reviewMediaCopyText(item: ReviewMediaGalleryItem) -> String {
    switch item {
    case .managed(let reference):
        return reference.label ?? ""
    case .linked(let url, let label):
        return label ?? url.absoluteString
    }
}

/// Link syntax may point at audio, video or a file, so only image syntax is announced as an image.
private func reviewManagedMediaAccessibility(reference: ReviewManagedMediaReference) -> ReviewContentAttachmentAccessibility {
    if reference.isImageSyntax {
        return .image(label: reference.label)
    }
    return .text(reference.label ?? String(localized: "Attachment", table: "ReviewCards"))
}

/// A gallery reads the descriptions its images have; with none, VoiceOver announces it as an image.
private func reviewMediaAccessibilityLabel(labels: [String?]) -> String? {
    let descriptions = labels.compactMap { $0 }
    return descriptions.isEmpty ? nil : descriptions.joined(separator: " ")
}
