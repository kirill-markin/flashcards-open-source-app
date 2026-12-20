package com.flashcardsopensourceapp.data.local.model.media

import org.intellij.markdown.MarkdownElementTypes
import org.intellij.markdown.ast.ASTNode
import org.intellij.markdown.flavours.gfm.GFMFlavourDescriptor
import org.intellij.markdown.parser.CancellationToken
import org.intellij.markdown.parser.MarkdownParser

private const val managedMediaAssetSchemePrefix: String = "fcasset:"
private const val managedImageFallbackAltText: String = "Image"
private val managedMediaAssetReferenceRegex: Regex = Regex("""fcasset:([^\s)]+)""")

enum class ManagedMediaReferenceState {
    READY,
    PENDING,
    FAILED
}

data class ManagedMediaReference(
    val mediaAssetId: String,
    val state: ManagedMediaReferenceState
)

private val managedAngleDestinationSchemeRegex = Regex(
    """<fcasset:(?=[^\s<>]+>)""", RegexOption.IGNORE_CASE
)

data class ManagedImageMarkdownMatch(
    val reference: ManagedMediaReference,
    val label: String,
    val markdownRange: IntRange,
    val destination: String,
    val destinationRange: IntRange
)

fun findManagedImageMarkdownMatches(text: String): List<ManagedImageMarkdownMatch> {
    if ('!' !in text || !text.contains(managedMediaAssetSchemePrefix, ignoreCase = true)) return emptyList()

    val root = managedMarkdownTree(text)
    return buildList { collectManagedImages(node = root, text = text, matches = this) }
}

private val managedLabelEscape = Regex("""\\[\\\]]""")

internal fun managedAttachmentReferences(text: String): Set<ManagedMediaReference> {
    if (!text.contains(managedMediaAssetSchemePrefix, ignoreCase = true)) return emptySet()
    return buildSet {
        fun visit(node: ASTNode) {
            if (node.type == MarkdownElementTypes.LINK_DESTINATION) {
                val destination = text.substring(node.startOffset, node.endOffset).removeSurrounding("<", ">")
                parseManagedMediaReference(destination)?.let(::add)
            } else {
                node.children.forEach(::visit)
            }
        }
        // GFM can tokenize an escaped closing bracket as a delimiter after multiline code.
        // Keep destination offsets intact so identifiers still come from the original text.
        val parserText = managedLabelEscape.replace(text) { escape ->
            if (escape.value == "\\]") "xx" else escape.value
        }
        visit(managedMarkdownTree(parserText))
    }
}

private fun managedMarkdownTree(text: String): ASTNode {
    // Prevent autolink tokenization of angle-wrapped destinations without shifting source offsets.
    val parserText: CharSequence = managedAngleDestinationSchemeRegex.replace(text) { it.value.dropLast(1) + "§" }
    return MarkdownParser(
        flavour = GFMFlavourDescriptor(),
        assertionsEnabled = true,
        cancellationToken = CancellationToken.NonCancellable
    ).buildMarkdownTreeFromString(parserText)
}

private fun collectManagedImages(
    node: ASTNode,
    text: String,
    matches: MutableList<ManagedImageMarkdownMatch>
) {
    if (node.type != MarkdownElementTypes.IMAGE) {
        for (child in node.children) {
            collectManagedImages(node = child, text = text, matches = matches)
        }
        return
    }

    val link = node.children.firstOrNull { it.type == MarkdownElementTypes.INLINE_LINK } ?: return
    val label = link.children.firstOrNull { it.type == MarkdownElementTypes.LINK_TEXT } ?: return
    val destinationNode = link.children.firstOrNull { it.type == MarkdownElementTypes.LINK_DESTINATION } ?: return
    val isAngleWrapped = text[destinationNode.startOffset] == '<' && text[destinationNode.endOffset - 1] == '>'
    val angleOffset = if (isAngleWrapped) 1 else 0
    val destinationRange = (destinationNode.startOffset + angleOffset) until (destinationNode.endOffset - angleOffset)
    val destination = text.substring(destinationRange)
    val reference = parseManagedMediaReference(reference = destination) ?: return
    matches.add(
        ManagedImageMarkdownMatch(
            reference = reference,
            label = text.substring(label.startOffset + 1, label.endOffset - 1),
            markdownRange = node.startOffset until node.endOffset,
            destination = destination,
            destinationRange = destinationRange
        )
    )
}

fun managedImageStateReplacements(
    savedText: String,
    draftText: String,
    currentText: String
): List<Pair<IntRange, String>> {
    if (savedText == currentText) return emptyList()

    val savedDestinations = findManagedImageMarkdownMatches(savedText)
        .map(ManagedImageMarkdownMatch::destination).toSet()
    val currentDestinationsByAssetId = findManagedImageMarkdownMatches(currentText)
        .groupBy { match -> match.reference.mediaAssetId }

    return findManagedImageMarkdownMatches(draftText).asReversed().mapNotNull { draft ->
        if (draft.destination !in savedDestinations || draft.reference.state == ManagedMediaReferenceState.READY) {
            return@mapNotNull null
        }
        val readyDestination = "$managedMediaAssetSchemePrefix${draft.reference.mediaAssetId}"
        val pendingDestination = "$readyDestination?state=pending"
        val failedDestination = "$readyDestination?state=failed"
        val lifecycleDestinations = setOf(readyDestination, pendingDestination, failedDestination)
        if (draft.destination !in lifecycleDestinations) return@mapNotNull null

        val currentDestination = currentDestinationsByAssetId[draft.reference.mediaAssetId]
            ?.map(ManagedImageMarkdownMatch::destination)?.distinct()?.singleOrNull()
        if (currentDestination == null || currentDestination == draft.destination ||
            currentDestination !in lifecycleDestinations
        ) {
            return@mapNotNull null
        }
        draft.destinationRange to currentDestination
    }
}

internal fun mergeManagedImageStates(savedText: String?, draftText: String, currentText: String): String {
    if (savedText == null) return draftText
    return managedImageStateReplacements(savedText = savedText, draftText = draftText, currentText = currentText)
        .fold(draftText) { text, (range, replacement) -> text.replaceRange(range, replacement) }
}

fun managedImageMarkdownReference(
    mediaAssetId: String,
    altText: String
): String {
    val normalizedMediaAssetId: String = normalizeManagedMediaAssetId(mediaAssetId = mediaAssetId)
    val normalizedAltText: String = normalizeManagedMediaLabel(label = altText)
    return "![$normalizedAltText]($managedMediaAssetSchemePrefix$normalizedMediaAssetId)"
}

fun extractManagedMediaAssetReferences(markdown: String): Set<String> {
    return managedMediaAssetReferenceRegex
        .findAll(input = markdown)
        .mapNotNull { matchResult ->
            parseManagedMediaReference(reference = matchResult.value)?.mediaAssetId
        }
        .toSet()
}

/**
 * A card can reference managed media from either face, so every flow that needs
 * the assets a card depends on — sync bootstrap upload preparation and local
 * sync diagnostics — reads them through this one helper instead of repeating the
 * `fcasset:` scan.
 */
fun managedMediaAssetIdsReferencedByCardText(
    frontText: String,
    backText: String
): Set<String> {
    return extractManagedMediaAssetReferences(markdown = frontText) +
        extractManagedMediaAssetReferences(markdown = backText)
}

/**
 * Card text points at managed media through `fcasset:` links, so any flow that
 * re-identifies media assets, such as the workspace identity fork, must carry
 * the card bodies onto the new asset ids. References without a mapping are left
 * untouched.
 */
fun rewriteManagedMediaAssetReferences(
    markdown: String,
    mediaAssetIdsBySourceId: Map<String, String>
): String {
    if (mediaAssetIdsBySourceId.isEmpty()) {
        return markdown
    }

    return managedMediaAssetReferenceRegex.replace(input = markdown) { matchResult ->
        val rawReference: String = matchResult.groupValues[1]
        val mediaAssetId: String? = parseManagedMediaReference(reference = matchResult.value)?.mediaAssetId
        val rewrittenMediaAssetId: String? = mediaAssetId?.let(mediaAssetIdsBySourceId::get)
        if (mediaAssetId == null || rewrittenMediaAssetId == null) {
            matchResult.value
        } else {
            managedMediaAssetSchemePrefix + rawReference.replaceFirst(
                oldValue = mediaAssetId,
                newValue = rewrittenMediaAssetId
            )
        }
    }
}

fun parseManagedMediaReference(reference: String): ManagedMediaReference? {
    val normalizedReference: String = reference.trim()
    if (normalizedReference.startsWith(prefix = managedMediaAssetSchemePrefix, ignoreCase = true).not()) {
        return null
    }

    val rawReference: String = normalizedReference
        .drop(n = managedMediaAssetSchemePrefix.length)
        .trimStart('/')
        .substringBefore(delimiter = "#")
    val mediaAssetId: String = rawReference.substringBefore(delimiter = "?").trim()
    if (mediaAssetId.isEmpty()) {
        return null
    }

    val state: ManagedMediaReferenceState = parseManagedMediaReferenceState(
        query = rawReference.substringAfter(delimiter = "?", missingDelimiterValue = "")
    )
    return ManagedMediaReference(
        mediaAssetId = mediaAssetId,
        state = state
    )
}

private fun parseManagedMediaReferenceState(query: String): ManagedMediaReferenceState {
    val stateValues: List<String> = query
        .split("&")
        .mapNotNull { queryPart ->
            val parameterName: String = queryPart.substringBefore(delimiter = "=")
            if (parameterName != "state") {
                return@mapNotNull null
            }
            queryPart.substringAfter(delimiter = "=", missingDelimiterValue = "")
        }
    return when (stateValues.singleOrNull()) {
        "pending" -> ManagedMediaReferenceState.PENDING
        "failed" -> ManagedMediaReferenceState.FAILED
        else -> ManagedMediaReferenceState.READY
    }
}

private fun normalizeManagedMediaAssetId(mediaAssetId: String): String {
    val normalizedMediaAssetId: String = mediaAssetId.trim()
    require(normalizedMediaAssetId.isNotBlank()) {
        "Managed media asset id must not be blank."
    }
    require(normalizedMediaAssetId.none { character -> character.isWhitespace() }) {
        "Managed media asset id must not contain whitespace."
    }
    require(normalizedMediaAssetId.contains(')').not()) {
        "Managed media asset id must not contain a closing parenthesis."
    }
    return normalizedMediaAssetId
}

private fun normalizeManagedMediaLabel(label: String): String {
    val normalizedLabel: String = label
        .replace(oldChar = '[', newChar = '(')
        .replace(oldChar = ']', newChar = ')')
        .lineSequence()
        .joinToString(separator = " ") { line -> line.trim() }
        .trim()
    return normalizedLabel.ifBlank { managedImageFallbackAltText }
}
