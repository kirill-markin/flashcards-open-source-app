package com.flashcardsopensourceapp.data.local.appicon

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

const val appIconPreferencesName: String = "flashcards-app-icon-preferences"
private const val appIconKey: String = "app-icon"
private const val appIconRevisionKey = "app-icon-revision"

enum class AppIcon(val storageValue: String) {
    DEFAULT(storageValue = "default"),
    LIGHT(storageValue = "light")
}

fun effectiveAppIcon(storedAppIcon: AppIcon, canCustomizeStyle: Boolean): AppIcon {
    return if (canCustomizeStyle) {
        storedAppIcon
    } else {
        AppIcon.DEFAULT
    }
}

/** The per-device App icon choice, kept independently of entitlement. */
class AppIconPreferencesStore(
    context: Context
) {
    private val preferences =
        context.getSharedPreferences(appIconPreferencesName, Context.MODE_PRIVATE)
    private val appIconState = MutableStateFlow(loadAppIcon())
    private val revision = MutableStateFlow(preferences.getLong(appIconRevisionKey, 0L))
    val appIconRevision = revision.asStateFlow()

    fun observeAppIcon(): StateFlow<AppIcon> {
        return appIconState.asStateFlow()
    }

    @Synchronized
    fun updateAppIcon(appIcon: AppIcon) {
        val next = revision.value + 1
        val saved = preferences.edit().putString(appIconKey, appIcon.storageValue)
            .putLong(appIconRevisionKey, next).commit()
        if (!saved) {
            // A failed commit still changes the in-memory SharedPreferences map.
            preferences.edit().putString(appIconKey, appIconState.value.storageValue)
                .putLong(appIconRevisionKey, revision.value).apply()
            error("Could not save the selected launcher icon on this device.")
        }
        appIconState.value = appIcon
        revision.value = next
    }

    @Synchronized
    fun applyPreviewIcon(appIcon: AppIcon, expectedRevision: Long) {
        if (revision.value == expectedRevision) updateAppIcon(appIcon)
    }

    private fun loadAppIcon(): AppIcon {
        val storedValue: String = preferences.getString(appIconKey, null) ?: return AppIcon.DEFAULT
        return AppIcon.entries.firstOrNull { appIcon -> appIcon.storageValue == storedValue }
            ?: throw IllegalStateException(
                "Stored app icon '$storedValue' in '$appIconPreferencesName' is not one of " +
                    AppIcon.entries.joinToString(separator = ", ") { appIcon -> appIcon.storageValue } + "."
            )
    }
}
