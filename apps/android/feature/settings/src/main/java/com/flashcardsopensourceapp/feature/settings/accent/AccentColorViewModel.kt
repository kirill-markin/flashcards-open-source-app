package com.flashcardsopensourceapp.feature.settings.accent

import android.content.Context
import androidx.annotation.StringRes
import androidx.lifecycle.ViewModel
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.viewModelScope
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import com.flashcardsopensourceapp.core.ui.TransientMessageController
import com.flashcardsopensourceapp.data.local.cloud.CloudPreferencesStore
import com.flashcardsopensourceapp.data.local.model.cloud.CloudAccountState
import com.flashcardsopensourceapp.data.local.model.cloud.canUseLocalPremiumFeatures
import com.flashcardsopensourceapp.data.local.model.sync.AccentTextColor
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferences
import com.flashcardsopensourceapp.data.local.model.sync.AccountPreferencesUpdate
import com.flashcardsopensourceapp.data.local.repository.CloudAccountRepository
import com.flashcardsopensourceapp.data.local.repository.cloudsync.runtime.CloudOperationCoordinator
import com.flashcardsopensourceapp.feature.settings.R
import com.flashcardsopensourceapp.feature.settings.SettingsStringResolver
import com.flashcardsopensourceapp.feature.settings.accountPreferencesIdentityKey
import com.flashcardsopensourceapp.feature.settings.createSettingsStringResolver
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch

data class AccentColorUiState<T>(
    val selectedColor: T,
    val identityKey: String,
    val canManagePreferences: Boolean,
    val isSaving: Boolean,
    val errorMessage: String?
)

private data class PendingAccentColor<T>(val color: T, val identityKey: String)
private data class AccentColorSaveError(val message: String, val identityKey: String)

class AccentColorViewModel(
    private val cloudAccountRepository: CloudAccountRepository,
    private val preferencesStore: CloudPreferencesStore,
    private val operationCoordinator: CloudOperationCoordinator,
    private val messageController: TransientMessageController,
    private val strings: SettingsStringResolver
) : ViewModel() {
    private val accent = AccentPreference<String>(
        saved = AccountPreferences::accentColor,
        update = { accentUpdate(color = it, textColor = null) },
        errorId = R.string.settings_accent_update_failed
    )
    private val text = AccentPreference<AccentTextColor>(
        saved = AccountPreferences::accentTextColor,
        update = { accentUpdate(color = null, textColor = it) },
        errorId = R.string.settings_accent_text_error
    )
    val uiState = accent.state
    val textUiState = text.state

    fun selectColor(color: String, identityKey: String, purchaseColor: String?) {
        require(Regex("^#[0-9A-F]{6}$").matches(color)) { "Accent color must be uppercase #RRGGBB." }
        accent.select(color, identityKey, purchaseColor)
    }

    fun selectTextColor(color: AccentTextColor, identityKey: String, purchaseColor: AccentTextColor?) {
        text.select(color, identityKey, purchaseColor)
    }

    private inner class AccentPreference<T : Any>(
        private val saved: (AccountPreferences) -> T,
        private val update: (T) -> AccountPreferencesUpdate,
        @StringRes private val errorId: Int
    ) {
        private val pendingColor = MutableStateFlow<PendingAccentColor<T>?>(null)
        private val saveError = MutableStateFlow<AccentColorSaveError?>(null)
        private var saveJob: Job? = null

        val state: StateFlow<AccentColorUiState<T>> = combine(
            cloudAccountRepository.observeAccountPreferences(),
            cloudAccountRepository.observeCloudSettings(),
            pendingColor,
            saveError
        ) { _, cloudSettings, pending, error ->
            val identityKey = accountPreferencesIdentityKey(settings = cloudSettings)
            val activePending = pending?.takeIf { it.identityKey == identityKey }
            AccentColorUiState(
                selectedColor = activePending?.color ?: saved(preferencesStore.currentAccountPreferences()),
                identityKey = identityKey,
                canManagePreferences = cloudSettings.cloudState == CloudAccountState.GUEST ||
                    cloudSettings.cloudState == CloudAccountState.LINKED,
                isSaving = activePending != null,
                errorMessage = error?.takeIf { it.identityKey == identityKey }?.message
            )
        }.stateIn(
            scope = viewModelScope,
            started = SharingStarted.Eagerly,
            initialValue = AccentColorUiState(
                selectedColor = saved(preferencesStore.currentAccountPreferences()),
                identityKey = accountPreferencesIdentityKey(settings = preferencesStore.currentCloudSettings()),
                canManagePreferences = false,
                isSaving = false,
                errorMessage = null
            )
        )

        fun select(color: T, identityKey: String, purchaseColor: T?) {
            val settings = preferencesStore.currentCloudSettings()
            if (identityKey != accountPreferencesIdentityKey(settings = settings) ||
                (settings.cloudState != CloudAccountState.GUEST && settings.cloudState != CloudAccountState.LINKED)
            ) return
            saveError.value = null
            if (pendingColor.value == null && (purchaseColor == null || color == purchaseColor) &&
                color == saved(preferencesStore.currentAccountPreferences())
            ) return
            pendingColor.value = PendingAccentColor(color, identityKey)
            if (saveJob?.isActive == true) return
            saveJob = viewModelScope.launch {
                while (pendingColor.value != null) {
                    // Coalesce rapid slider edits without cancelling a save on navigation.
                    delay(250L)
                    val requested = pendingColor.value ?: break
                    try {
                        operationCoordinator.runExclusive {
                            check(requested.identityKey == currentIdentity()) {
                                "Account changed before the accent preference could be saved."
                            }
                            check(canUseLocalPremiumFeatures(preferencesStore.observeEntitlement().value)) {
                                "Style access changed before the accent preference could be saved."
                            }
                            cloudAccountRepository.updateAccountPreferences(update(requested.color))
                        }
                        pendingColor.compareAndSet(requested, null)
                    } catch (error: CancellationException) {
                        throw error
                    } catch (error: Exception) {
                        if (pendingColor.compareAndSet(requested, null) && requested.identityKey == currentIdentity()) {
                            val message = strings.get(errorId)
                            saveError.value = AccentColorSaveError(message, requested.identityKey)
                            messageController.showMessage(message = message)
                        }
                    }
                }
            }
        }

        private fun currentIdentity(): String =
            accountPreferencesIdentityKey(settings = preferencesStore.currentCloudSettings())
    }
}

private fun accentUpdate(color: String?, textColor: AccentTextColor?): AccountPreferencesUpdate =
    AccountPreferencesUpdate(
        accentColor = color,
        accentTextColor = textColor,
        theme = null,
        followSystemAppearance = null,
        reviewReactionAnimationsEnabled = null,
        aiChatSuggestionsEnabled = null,
        productAnalyticsEnabled = null,
        locale = null,
        firstReviewOnboardingCompleted = null,
        firstCardAdditionOnboardingCompleted = null
    )

fun createAccentColorViewModelFactory(
    cloudAccountRepository: CloudAccountRepository,
    preferencesStore: CloudPreferencesStore,
    operationCoordinator: CloudOperationCoordinator,
    messageController: TransientMessageController,
    applicationContext: Context
): ViewModelProvider.Factory {
    return viewModelFactory {
        initializer {
            AccentColorViewModel(
                cloudAccountRepository = cloudAccountRepository,
                preferencesStore = preferencesStore,
                operationCoordinator = operationCoordinator,
                messageController = messageController,
                strings = createSettingsStringResolver(context = applicationContext)
            )
        }
    }
}
