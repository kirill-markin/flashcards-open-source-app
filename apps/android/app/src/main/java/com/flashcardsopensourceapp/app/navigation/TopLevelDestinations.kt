package com.flashcardsopensourceapp.app.navigation

import androidx.annotation.DrawableRes
import androidx.annotation.StringRes
import com.flashcardsopensourceapp.app.R

/*
 Keep Android navigation destinations aligned with:
 - apps/web/src/routes.ts
 - apps/ios/Flashcards/Flashcards/App/Navigation/AppTab.swift
 */

sealed interface TopLevelDestination {
    val route: String
    @get:StringRes
    val labelResId: Int
    @get:DrawableRes
    val iconResId: Int
    @get:DrawableRes
    val selectedIconResId: Int
    val testTag: String
        get() = topLevelDestinationTestTag(route = route)
}

fun topLevelDestinationTestTag(route: String): String {
    return "top_level_destination_$route"
}

const val reviewDueBadgeTag: String = "top_level_destination_review_due_badge"

data object ReviewDestination : TopLevelDestination {
    override val route: String = "review"
    override val labelResId: Int = R.string.top_level_review
    override val iconResId: Int = R.drawable.nav_review_rounded
    override val selectedIconResId: Int = R.drawable.nav_review_rounded_filled
}

data object LibraryDestination : TopLevelDestination {
    override val route: String = "library"
    override val labelResId: Int = R.string.top_level_library
    override val iconResId: Int = R.drawable.nav_library_rounded
    override val selectedIconResId: Int = R.drawable.nav_library_rounded_filled
}

data object AiDestination : TopLevelDestination {
    override val route: String = "ai"
    override val labelResId: Int = R.string.top_level_ai
    override val iconResId: Int = R.drawable.nav_ai_rounded
    override val selectedIconResId: Int = R.drawable.nav_ai_rounded_filled
}

data object ProgressDestination : TopLevelDestination {
    override val route: String = "progress"
    override val labelResId: Int = R.string.top_level_progress
    override val iconResId: Int = R.drawable.nav_progress_rounded
    override val selectedIconResId: Int = R.drawable.nav_progress_rounded
}

data object SettingsDestination : TopLevelDestination {
    override val route: String = "settings"
    override val labelResId: Int = R.string.top_level_settings
    override val iconResId: Int = R.drawable.nav_settings_rounded
    override val selectedIconResId: Int = R.drawable.nav_settings_rounded_filled
}

val topLevelDestinations: List<TopLevelDestination> = listOf(
    ReviewDestination,
    ProgressDestination,
    AiDestination,
    LibraryDestination,
    SettingsDestination
)
