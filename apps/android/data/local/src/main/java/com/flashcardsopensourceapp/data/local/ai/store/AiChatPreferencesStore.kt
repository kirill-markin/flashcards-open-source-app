package com.flashcardsopensourceapp.data.local.ai.store

import android.content.Context
import androidx.core.content.edit
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine

private const val aiChatPreferencesName: String = "flashcards-ai-chat-preferences"
private const val aiChatConsentKey: String = "external-provider-consent"
private const val aiChatComposerSuggestionsEnabledKey: String = "composer-suggestions-enabled"
private const val suggestionsRevisionKey = "composer-suggestions-revision"

class AiChatPreferencesStore(
    context: Context
) {
    private val preferences =
        context.getSharedPreferences(aiChatPreferencesName, Context.MODE_PRIVATE)
    private val consentState = MutableStateFlow(loadConsent())
    private val composerSuggestionsEnabledState = MutableStateFlow(loadComposerSuggestionsEnabled())
    private val suggestionsOverride = MutableStateFlow<Boolean?>(null)
    private val revision = MutableStateFlow(preferences.getLong(suggestionsRevisionKey, 0L))
    val suggestionsRevision = revision.asStateFlow()

    fun observeConsent(): StateFlow<Boolean> {
        return consentState.asStateFlow()
    }

    fun hasConsent(): Boolean {
        return consentState.value
    }

    fun updateConsent(hasConsent: Boolean) {
        preferences.edit(commit = true) {
            putBoolean(aiChatConsentKey, hasConsent)
        }
        consentState.value = hasConsent
    }

    fun clearConsent() {
        preferences.edit(commit = true) {
            remove(aiChatConsentKey)
        }
        consentState.value = false
    }

    fun observeComposerSuggestionsEnabled(): Flow<Boolean> =
        combine(composerSuggestionsEnabledState, suggestionsOverride) { saved, temporary -> temporary ?: saved }

    fun areComposerSuggestionsEnabled(): Boolean {
        return suggestionsOverride.value ?: composerSuggestionsEnabledState.value
    }

    fun setComposerSuggestionsOverride(isEnabled: Boolean?) {
        suggestionsOverride.value = isEnabled
    }

    @Synchronized
    fun updateComposerSuggestionsEnabled(isEnabled: Boolean) {
        val next = revision.value + 1
        val saved = preferences.edit().putBoolean(aiChatComposerSuggestionsEnabledKey, isEnabled)
            .putLong(suggestionsRevisionKey, next).commit()
        if (!saved) {
            preferences.edit().putBoolean(aiChatComposerSuggestionsEnabledKey, composerSuggestionsEnabledState.value)
                .putLong(suggestionsRevisionKey, revision.value).apply()
            error("Could not save AI chat suggestions on this device.")
        }
        composerSuggestionsEnabledState.value = isEnabled
        revision.value = next
    }

    @Synchronized
    fun applyPreviewSuggestions(isEnabled: Boolean, expectedRevision: Long) {
        if (revision.value == expectedRevision) updateComposerSuggestionsEnabled(isEnabled)
    }

    private fun loadConsent(): Boolean {
        return preferences.getBoolean(aiChatConsentKey, false)
    }

    private fun loadComposerSuggestionsEnabled(): Boolean {
        return preferences.getBoolean(aiChatComposerSuggestionsEnabledKey, true)
    }
}
