package com.flashcardsopensourceapp.core.ui.content

import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.MarkdownTokenTypes
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.flavours.gfm.GFMTokenTypes
import org.intellij.markdown.parser.CancellationToken
import org.intellij.markdown.parser.MarkdownParser

fun parseReviewMarkdownTree(markdown: CharSequence): ASTNode {
    return MarkdownParser(
        flavour = GFMFlavourDescriptor(),
        assertionsEnabled = true,
        cancellationToken = CancellationToken.NonCancellable
    ).buildMarkdownTreeFromString(markdown)
}

fun hasPlainReviewMarkdownStructure(markdown: String): Boolean {
    val paragraph: ASTNode = parseReviewMarkdownTree(markdown = markdown).children.singleOrNull()
        ?: return false
    return paragraph.type == MarkdownElementTypes.PARAGRAPH &&
        paragraph.children.all(::isPlainReviewInlineNode)
}

private fun isPlainReviewInlineNode(node: ASTNode): Boolean {
    return when (node.type) {
        // With only one paragraph and no definitions, reference candidates are literal brackets.
        MarkdownElementTypes.SHORT_REFERENCE_LINK,
        MarkdownElementTypes.FULL_REFERENCE_LINK,
        MarkdownElementTypes.LINK_LABEL,
        MarkdownElementTypes.LINK_TEXT -> node.children.all(::isPlainReviewInlineNode)
        MarkdownTokenTypes.EMAIL_AUTOLINK,
        MarkdownTokenTypes.HTML_TAG,
        MarkdownTokenTypes.HARD_LINE_BREAK,
        GFMTokenTypes.GFM_AUTOLINK -> false
        else -> node.children.isEmpty()
    }
}
