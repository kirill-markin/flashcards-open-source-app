package com.flashcardsopensourceapp.feature.review

import com.flashcardsopensourceapp.core.ui.content.InlineMathFormula
import com.flashcardsopensourceapp.core.ui.content.MathBlock
import com.flashcardsopensourceapp.core.ui.content.MathBlockExtraction
import com.flashcardsopensourceapp.core.ui.content.countInlineMathMarkers
import com.flashcardsopensourceapp.core.ui.content.extractMathBlocks
import com.flashcardsopensourceapp.core.ui.content.hasShortReviewTextShape
import com.flashcardsopensourceapp.core.ui.content.inlineMathMarker
import com.flashcardsopensourceapp.core.ui.content.inlineMathTag
import com.flashcardsopensourceapp.core.ui.content.isMarkdownFenceClosingLine
import com.flashcardsopensourceapp.core.ui.content.markdownFenceMarker
import com.flashcardsopensourceapp.core.ui.content.markdownHorizontalRuleRegex
import com.flashcardsopensourceapp.core.ui.content.markdownTableDelimiterRegex
import com.flashcardsopensourceapp.core.ui.content.parseReviewMarkdownTree
import com.flashcardsopensourceapp.core.ui.content.removeInlineMathMarkers
import com.flashcardsopensourceapp.data.local.model.media.ManagedMediaReference
import com.flashcardsopensourceapp.data.local.model.media.MediaAsset
import com.flashcardsopensourceapp.data.local.model.media.parseManagedMediaReference
import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.MarkdownTokenTypes
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.flavours.gfm.GFMElementTypes

/*
 Keep review content presentation heuristics aligned with:
 - apps/web/src/screens/review/components/card/reviewContentPresentation.ts
 - apps/ios/Flashcards/Flashcards/Review/View/Content/ReviewContentPresentation.swift
 */

internal val reviewHeadingRegex: Regex = Regex(pattern = """^\s{0,3}(#{1,6})\s+(.+?)\s*$""")
internal val reviewQuoteRegex: Regex = Regex(pattern = """^\s{0,3}>\s?(.*)$""")
internal val reviewBulletRegex: Regex = Regex(pattern = """^\s{0,3}[-*+]\s+(.+?)\s*$""")
internal val reviewOrderedListRegex: Regex = Regex(pattern = """^\s{0,3}\d+\.\s+(.+?)\s*$""")
// Web filenames can contain a literal opening bracket. A new image opener always starts its own label.
private val reviewManagedMediaReferenceRegex: Regex = Regex(
    pattern = """(!)?\[((?:[^\\\[\]]|\\.|(?<!!)\[)*+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)"""
)
private val reviewManagedLabelEscapeRegex = Regex("""\\([\\\]])""")
private val reviewMarkdownLinkOrImageRegex: Regex = Regex(
    pattern = """!?\[[^\]]*]\([^)]+\)"""
)
private data class ReviewManagedMediaMatch(
    val range: IntRange,
    val reference: ReviewManagedMediaReference
)
private data class ReviewManagedMediaSegment(
    val range: IntRange,
    val block: ReviewManagedMarkdownBlock
)

fun classifyReviewContentPresentation(text: String): ReviewContentPresentationMode {
    val trimmedText: String = text.trim()

    if (trimmedText.contains('`')) {
        return ReviewContentPresentationMode.RICH
    }
    if (hasStrongRichCue(text = trimmedText) || hasInlineMarkdownFormatting(text = trimmedText)) {
        return ReviewContentPresentationMode.RICH
    }
    return if (hasShortReviewTextShape(text = trimmedText)) {
        ReviewContentPresentationMode.SHORT_PLAIN
    } else {
        ReviewContentPresentationMode.PARAGRAPH_PLAIN
    }
}

internal fun prepareReviewContent(
    text: String,
    mediaAssetsById: Map<String, MediaAsset>
): PreparedReviewContent {
    // An accepted inline formula stands in as one marker character, so a marker the card text
    // already holds would consume a formula slot. Removing it once, before segmentation, keeps
    // every offset that segmentation, rendering and speech derive from this text consistent.
    val sanitizedText: String = removeInlineMathMarkers(text = text)
    val mathExtraction: MathBlockExtraction = extractMathBlocks(
        markdown = sanitizedText
    )
    val renderedContent: ReviewRenderedContent = makeReviewRenderedContent(
        text = sanitizedText,
        mediaAssetsById = mediaAssetsById,
        mathBlocks = mathExtraction.blocks,
        requiresMarkdownRendering = mathExtraction.requiresMarkdownRendering
    )
    return PreparedReviewContent(
        renderedContent = renderedContent,
        speakableText = makeReviewSpeakableText(mathBlocks = mathExtraction.blocks)
    )
}

private fun makeReviewRenderedContent(
    text: String,
    mediaAssetsById: Map<String, MediaAsset>,
    mathBlocks: List<MathBlock>,
    requiresMarkdownRendering: Boolean
): ReviewRenderedContent {
    if (mathBlocks.any { block -> block is MathBlock.Formula }) {
        return makeReviewMathMarkdownContent(
            mathBlocks = mathBlocks,
            mediaAssetsById = mediaAssetsById
        )
    }

    val managedMarkdown: ReviewRenderedContent.ManagedMarkdown? = makeReviewManagedMarkdownContent(
        text = text,
        inlineFormulas = emptyList(),
        mediaAssetsById = mediaAssetsById
    )
    if (managedMarkdown != null) {
        // Managed media keeps the segmented renderer authoritative; V1 does not rebuild document-wide reference context.
        return managedMarkdown
    }
    if (requiresMarkdownRendering) {
        return ReviewRenderedContent.Markdown(markdown = text)
    }

    val plainText: String = (mathBlocks.single() as MathBlock.Markdown).normalizedMarkdown
    return when (classifyReviewContentPresentation(text = text)) {
        ReviewContentPresentationMode.SHORT_PLAIN -> ReviewRenderedContent.ShortPlain(text = plainText)
        ReviewContentPresentationMode.PARAGRAPH_PLAIN -> {
            ReviewRenderedContent.ParagraphPlain(text = plainText)
        }
        ReviewContentPresentationMode.RICH -> ReviewRenderedContent.Markdown(markdown = text)
    }
}

private fun makeReviewMathMarkdownContent(
    mathBlocks: List<MathBlock>,
    mediaAssetsById: Map<String, MediaAsset>
): ReviewRenderedContent.ManagedMarkdown {
    return ReviewRenderedContent.ManagedMarkdown(
        blocks = reviewMathMarkdownBlocks(
            mathBlocks = mathBlocks,
            markdownBlocks = { markdown, inlineFormulas ->
                reviewManagedMarkdownBlocks(
                    text = markdown,
                    inlineFormulas = inlineFormulas,
                    mediaAssetsById = mediaAssetsById
                )
            }
        )
    )
}

/** Markdown that is not a card side has no card media, so it splits only at display formulas. */
internal fun makeReviewDocumentMarkdownBlocks(text: String): List<ReviewManagedMarkdownBlock> {
    return reviewMathMarkdownBlocks(
        mathBlocks = extractMathBlocks(markdown = removeInlineMathMarkers(text = text)).blocks,
        markdownBlocks = { markdown, inlineFormulas ->
            if (markdown.isBlank()) {
                emptyList()
            } else {
                listOf(
                    ReviewManagedMarkdownBlock.Markdown(
                        markdown = markdown,
                        inlineFormulas = inlineFormulas
                    )
                )
            }
        }
    )
}

private fun reviewMathMarkdownBlocks(
    mathBlocks: List<MathBlock>,
    markdownBlocks: (String, List<InlineMathFormula>) -> List<ReviewManagedMarkdownBlock>
): List<ReviewManagedMarkdownBlock> {
    val renderedBlocks: MutableList<ReviewManagedMarkdownBlock> = mutableListOf()
    val pendingMarkdown: StringBuilder = StringBuilder()
    val pendingFormulas: MutableList<InlineMathFormula> = mutableListOf()
    var inlineFormulaIndex: Int = 0

    fun flushPendingMarkdown() {
        renderedBlocks.addAll(
            elements = markdownBlocks(pendingMarkdown.toString(), pendingFormulas.toList())
        )
        pendingMarkdown.clear()
        pendingFormulas.clear()
    }

    mathBlocks.forEach { block ->
        when (block) {
            is MathBlock.Markdown -> pendingMarkdown.append(block.markdown)

            // An accepted inline span stays inside its paragraph, standing in as one marker
            // character; only display math is its own top-level block.
            is MathBlock.Formula -> if (block.continuesParagraph) {
                pendingFormulas.add(
                    element = InlineMathFormula(
                        tag = inlineMathTag(index = inlineFormulaIndex),
                        source = block.source,
                        delimitedSource = block.delimitedSource
                    )
                )
                inlineFormulaIndex += 1
                pendingMarkdown.append(inlineMathMarker)
            } else {
                flushPendingMarkdown()
                renderedBlocks.add(
                    element = ReviewManagedMarkdownBlock.Formula(
                        source = block.source,
                        delimitedSource = block.delimitedSource
                    )
                )
            }
        }
    }
    flushPendingMarkdown()

    return renderedBlocks.toList()
}

private fun reviewManagedMarkdownBlocks(
    text: String,
    inlineFormulas: List<InlineMathFormula>,
    mediaAssetsById: Map<String, MediaAsset>
): List<ReviewManagedMarkdownBlock> {
    // Markdown fragments render without the gallery override, so galleries are split out here.
    return reviewSegmentedMarkdownBlocks(
        text = text,
        inlineFormulas = inlineFormulas,
        segments = groupReviewManagedMediaMatches(
            text = text,
            matches = findReviewManagedMediaMatches(
                text = text,
                mediaAssetsById = mediaAssetsById
            )
        )
    )
}

private fun hasInlineMarkdownFormatting(text: String): Boolean {
    if (text.none { character -> character in "*_~" }) {
        return false
    }

    return hasInlineMarkdownFormattingNode(node = parseReviewMarkdownTree(markdown = text))
}

private fun hasInlineMarkdownFormattingNode(node: ASTNode): Boolean {
    return node.type == MarkdownElementTypes.EMPH
        || node.type == MarkdownElementTypes.STRONG
        || node.type == GFMElementTypes.STRIKETHROUGH
        || node.children.any { child -> hasInlineMarkdownFormattingNode(node = child) }
}

private fun hasStrongRichCue(text: String): Boolean {
    if (text.isBlank()) {
        return false
    }
    if (reviewMarkdownLinkOrImageRegex.containsMatchIn(input = text)) {
        return true
    }

    return text.lineSequence().any { line ->
        reviewHeadingRegex.matches(line)
            || reviewQuoteRegex.matches(line)
            || reviewBulletRegex.matches(line)
            || reviewOrderedListRegex.matches(line)
            || markdownFenceMarker(line = line) != null
            || markdownHorizontalRuleRegex.matches(line)
            || markdownTableDelimiterRegex.matches(line)
    }
}

internal fun parseReviewManagedMediaAssetId(reference: String): String? {
    return parseManagedMediaReference(reference = reference)?.mediaAssetId
}

private fun makeReviewManagedMarkdownContent(
    text: String,
    inlineFormulas: List<InlineMathFormula>,
    mediaAssetsById: Map<String, MediaAsset>
): ReviewRenderedContent.ManagedMarkdown? {
    val matches: List<ReviewManagedMediaMatch> = findReviewManagedMediaMatches(
        text = text,
        mediaAssetsById = mediaAssetsById
    )
    if (matches.isEmpty()) {
        return null
    }

    return ReviewRenderedContent.ManagedMarkdown(
        blocks = reviewSegmentedMarkdownBlocks(
            text = text,
            inlineFormulas = inlineFormulas,
            segments = groupReviewManagedMediaMatches(
                text = text,
                matches = matches
            )
        )
    )
}

private fun reviewSegmentedMarkdownBlocks(
    text: String,
    inlineFormulas: List<InlineMathFormula>,
    segments: List<ReviewManagedMediaSegment>
): List<ReviewManagedMarkdownBlock> {
    var currentIndex: Int = 0
    var formulaIndex: Int = 0
    return buildList {
        segments.forEach { segment ->
            val precedingMarkdown: String = text.substring(
                startIndex = currentIndex,
                endIndex = segment.range.first
            )
            val precedingFormulaCount: Int = countInlineMathMarkers(text = precedingMarkdown)
            if (precedingMarkdown.isNotBlank()) {
                add(
                    ReviewManagedMarkdownBlock.Markdown(
                        markdown = precedingMarkdown,
                        inlineFormulas = inlineFormulas.subList(
                            fromIndex = formulaIndex,
                            toIndex = formulaIndex + precedingFormulaCount
                        )
                    )
                )
            }
            formulaIndex += precedingFormulaCount
            add(segment.block)
            currentIndex = segment.range.last + 1
        }

        val trailingMarkdown: String = text.substring(startIndex = currentIndex)
        if (trailingMarkdown.isNotBlank()) {
            add(
                ReviewManagedMarkdownBlock.Markdown(
                    markdown = trailingMarkdown,
                    inlineFormulas = inlineFormulas.subList(
                        fromIndex = formulaIndex,
                        toIndex = inlineFormulas.size
                    )
                )
            )
        }
    }
}

/**
 * Each gallery paragraph becomes one gallery, whatever its images; every other reference stays its
 * own block.
 */
private fun groupReviewManagedMediaMatches(
    text: String,
    matches: List<ReviewManagedMediaMatch>
): List<ReviewManagedMediaSegment> {
    // A same-length line-ending rewrite keeps parser offsets equal to offsets in [text].
    val parserText: String = text
        .replace(oldValue = "\r\n", newValue = " \n")
        .replace(oldChar = '\r', newChar = '\n')
    val matchesByRange: Map<IntRange, ReviewManagedMediaMatch> = matches.associateBy(ReviewManagedMediaMatch::range)
    val markdownTree: ASTNode = parseReviewMarkdownTree(markdown = parserText)
    val gallerySegments: List<ReviewManagedMediaSegment> = reviewMarkdownParagraphNodes(
        node = markdownTree
    ).mapNotNull { paragraph ->
        val imageNodes: List<ASTNode> = reviewImageGalleryImageNodes(
            paragraph = paragraph,
            markdown = parserText
        ) ?: return@mapNotNull null
        val items: List<ReviewImageGalleryItem> = imageNodes.map { imageNode ->
            val match: ReviewManagedMediaMatch? = matchesByRange[imageNode.startOffset until imageNode.endOffset]
            if (match != null) {
                ReviewImageGalleryItem.Managed(reference = match.reference)
            } else {
                ReviewImageGalleryItem.Linked(
                    markdown = text.substring(startIndex = imageNode.startOffset, endIndex = imageNode.endOffset)
                )
            }
        }
        if (items.any { item ->
                item is ReviewImageGalleryItem.Managed &&
                    item.reference.mediaAsset?.mimeType?.startsWith("audio/", ignoreCase = true) == true
            }
        ) {
            return@mapNotNull null
        }
        // Splitting cuts a nested paragraph out of its list or quote, which managed references do anyway;
        // a nested paragraph of linked images stays in its Markdown fragment.
        if (paragraph.parent != markdownTree && items.none { item -> item is ReviewImageGalleryItem.Managed }) {
            return@mapNotNull null
        }
        ReviewManagedMediaSegment(
            range = imageNodes.first().startOffset until imageNodes.last().endOffset,
            block = ReviewManagedMarkdownBlock.ImageGallery(items = items)
        )
    }
    val singleSegments: List<ReviewManagedMediaSegment> = matches
        .filter { match -> gallerySegments.none { segment -> match.range.first in segment.range } }
        .map { match ->
            ReviewManagedMediaSegment(
                range = match.range,
                block = ReviewManagedMarkdownBlock.ManagedMedia(reference = match.reference)
            )
        }

    return (gallerySegments + singleSegments).sortedBy { segment -> segment.range.first }
}

/**
 * The images of a paragraph that renders as an image gallery (docs/review-markdown-rendering.md
 * "Image galleries"), or null for any other paragraph.
 */
internal fun reviewImageGalleryImageNodes(paragraph: ASTNode, markdown: CharSequence): List<ASTNode>? {
    val imageNodes: List<ASTNode> = paragraph.children.filter { child ->
        child.type == MarkdownElementTypes.IMAGE
    }
    // A blockquote marker continues the paragraph on its next line; a hard break keeps images stacked.
    val hasOnlySoftSeparators: Boolean = paragraph.children.all { child ->
        child.type == MarkdownElementTypes.IMAGE ||
            child.type == MarkdownTokenTypes.BLOCK_QUOTE ||
            (child.type != MarkdownTokenTypes.HARD_LINE_BREAK &&
                markdown.subSequence(startIndex = child.startOffset, endIndex = child.endOffset).isBlank())
    }
    return if (imageNodes.size > 1 && hasOnlySoftSeparators) imageNodes else null
}

private fun reviewMarkdownParagraphNodes(node: ASTNode): List<ASTNode> {
    if (node.type == MarkdownElementTypes.PARAGRAPH) {
        return listOf(node)
    }
    return node.children.flatMap { child -> reviewMarkdownParagraphNodes(node = child) }
}

internal fun reviewMediaCodeRanges(text: String): List<IntRange> {
    if ("\\]" !in text || !text.contains("fcasset:", ignoreCase = true)) return emptyList()
    return buildList {
        fun visit(node: ASTNode) {
            when (node.type) {
                MarkdownElementTypes.CODE_FENCE, MarkdownElementTypes.CODE_BLOCK, MarkdownElementTypes.CODE_SPAN ->
                    add(node.startOffset until node.endOffset)
                else -> node.children.forEach(::visit)
            }
        }
        val source = text.replace("\r\n", " \n").replace('\r', '\n')
        visit(parseReviewMarkdownTree(markdown = source))
    }
}

internal fun reviewManagedMediaMatches(
    line: String,
    lineStart: Int,
    codeRanges: List<IntRange>
): Sequence<MatchResult> {
    if ("\\]" !in line) return reviewManagedMediaReferenceRegex.findAll(line)
    return sequence {
        var offset = 0
        while (offset < line.length) {
            val match = reviewManagedMediaReferenceRegex.find(line, offset) ?: break
            val label = requireNotNull(match.groups[2])
            val escapedClose = label.value.indexOf("\\]")
            if (escapedClose >= 0) {
                val start = lineStart + match.range.first
                val close = lineStart + label.range.first + escapedClose
                val code = codeRanges.firstOrNull { start in it || close in it }
                if (code != null) {
                    // Keep later, independently recognized references in the same span.
                    offset = minOf(code.last + 1, close + 2) - lineStart
                    continue
                }
                // A plain link following an escaped closing bracket has its own opener.
                val nextLink = label.value.indexOf('[', escapedClose)
                if (match.groups[1] == null && nextLink >= 0) {
                    offset = label.range.first + nextLink
                    continue
                }
            }
            yield(match)
            offset = match.range.last + 1
        }
    }
}

internal fun reviewManagedMediaLabel(match: MatchResult): String? {
    return match.groupValues[2].replace(reviewManagedLabelEscapeRegex, "$1").trim().ifEmpty { null }
}

private fun findReviewManagedMediaMatches(
    text: String,
    mediaAssetsById: Map<String, MediaAsset>
): List<ReviewManagedMediaMatch> {
    val codeRanges = reviewMediaCodeRanges(text)
    return buildList {
        var activeFenceMarker: String? = null
        var lineStart: Int = 0

        while (lineStart <= text.length) {
            val lineEnd: Int = text.indexOfAny(
                chars = charArrayOf('\r', '\n'),
                startIndex = lineStart
            ).let { index ->
                if (index < 0) text.length else index
            }
            val line: String = text.substring(startIndex = lineStart, endIndex = lineEnd)
            val fenceMarker: String? = markdownFenceMarker(line = line)
            val currentFenceMarker: String? = activeFenceMarker

            if (currentFenceMarker != null) {
                if (isMarkdownFenceClosingLine(line = line, openingMarker = currentFenceMarker)) {
                    activeFenceMarker = null
                }
            } else if (fenceMarker != null) {
                activeFenceMarker = fenceMarker
            } else {
                reviewManagedMediaMatches(line, lineStart, codeRanges).forEach { match ->
                    val rawReference: String = match.groups[3]?.value ?: return@forEach
                    val parsedReference: ManagedMediaReference = parseManagedMediaReference(
                        reference = rawReference
                    ) ?: return@forEach
                    add(
                        ReviewManagedMediaMatch(
                            range = (lineStart + match.range.first)..(lineStart + match.range.last),
                            reference = ReviewManagedMediaReference(
                                mediaAssetId = parsedReference.mediaAssetId,
                                state = parsedReference.state,
                                label = reviewManagedMediaLabel(match),
                                isImageSyntax = match.groups[1] != null,
                                mediaAsset = mediaAssetsById[parsedReference.mediaAssetId]
                            )
                        )
                    )
                }
            }

            if (lineEnd == text.length) {
                break
            }
            lineStart = if (text[lineEnd] == '\r' &&
                lineEnd + 1 < text.length &&
                text[lineEnd + 1] == '\n'
            ) {
                lineEnd + 2
            } else {
                lineEnd + 1
            }
        }
    }
}
