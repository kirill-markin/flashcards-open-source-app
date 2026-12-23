package com.flashcardsopensourceapp.wear

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.viewModels
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.graphics.Color
import androidx.core.graphics.toColorInt
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.wear.compose.material3.AppScaffold
import androidx.wear.compose.material3.ColorScheme
import androidx.wear.compose.material3.MaterialTheme
import com.flashcardsopensourceapp.core.ui.theme.accentContentColor
import com.flashcardsopensourceapp.wear.handoff.WearHandoffClient
import com.flashcardsopensourceapp.wear.review.WearReviewViewModel
import com.flashcardsopensourceapp.wear.session.WearSessionViewModel
import com.flashcardsopensourceapp.wear.ui.WearRootScreen

class WearMainActivity : ComponentActivity() {
    private val sessionViewModel: WearSessionViewModel by viewModels {
        WearSessionViewModel.factory(
            appGraph = (application as WearApplication).appGraph,
            handoffClient = WearHandoffClient(context = applicationContext)
        )
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContent {
            LifecycleResumeEffect(sessionViewModel) {
                sessionViewModel.refreshFromPhone()
                onPauseOrDispose {}
            }
            val accent by sessionViewModel.accent.collectAsStateWithLifecycle()
            val wearColorScheme = remember(accent) {
                val fill = Color(accent.color.toColorInt())
                ColorScheme(primary = fill, onPrimary = accentContentColor(fill, accent.textColor.overrideArgb))
            }
            MaterialTheme(colorScheme = wearColorScheme) {
                AppScaffold {
                    WearRootScreen(
                        viewModel = sessionViewModel,
                        reviewViewModelFactory = WearReviewViewModel.factory(
                            appGraph = (application as WearApplication).appGraph,
                            sessionViewModel = sessionViewModel
                        )
                    )
                }
            }
        }
    }
}
