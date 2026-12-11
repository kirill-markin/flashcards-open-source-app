package com.flashcardsopensourceapp.core.ui.content

private const val reviewShortPlainWordLimit: Int = 4
private const val reviewShortPlainVisibleCharacterLimit: Int = 48
private val reviewWordSeparator: Regex = Regex(pattern = """\s+""")

fun hasShortReviewTextShape(text: String): Boolean {
    if (text.contains('\n') || text.contains('\r')) {
        return false
    }

    val trimmedText: String = text.trim()
    return trimmedText.length in 1..reviewShortPlainVisibleCharacterLimit &&
        trimmedText.split(reviewWordSeparator).size in 1..reviewShortPlainWordLimit
}
