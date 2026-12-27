package com.flashcardsopensourceapp.feature.ai

import com.flashcardsopensourceapp.feature.ai.strings.AiTextProvider

sealed interface AiEntryPrefill {
    data class CreateCard(val promptPrefix: String) : AiEntryPrefill
    data class CatalogDeck(val topic: String) : AiEntryPrefill
}

fun aiEntryPrefillPrompt(
    prefill: AiEntryPrefill,
    textProvider: AiTextProvider
): String {
    return when (prefill) {
        is AiEntryPrefill.CreateCard -> prefill.promptPrefix.trimEnd() + " "
        is AiEntryPrefill.CatalogDeck -> textProvider.entryPrefillCreateCatalogDeckFormat.format(prefill.topic)
    }
}
