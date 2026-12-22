package com.flashcardsopensourceapp.feature.review.reaction

import android.animation.ValueAnimator
import androidx.annotation.RawRes
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import com.airbnb.lottie.LottieComposition
import com.airbnb.lottie.compose.LottieCompositionResult
import com.airbnb.lottie.compose.LottieCompositionSpec
import com.airbnb.lottie.compose.rememberLottieComposition
import com.flashcardsopensourceapp.core.observability.AndroidBreadcrumbEvent
import com.flashcardsopensourceapp.core.observability.AndroidExceptionIssueEvent
import com.flashcardsopensourceapp.core.observability.AndroidReviewReactionDiagnostic
import com.flashcardsopensourceapp.core.observability.AndroidReviewReactionSource
import com.flashcardsopensourceapp.core.observability.AndroidReviewReactionStage
import com.flashcardsopensourceapp.core.observability.AppObservability
import com.flashcardsopensourceapp.data.local.model.review.ReviewRating
import com.flashcardsopensourceapp.feature.review.R
import kotlinx.coroutines.CancellationException

class ReviewReactionLottieConfigurationStore internal constructor(
    internal val configurations: Map<ReviewReactionVariant, ReviewReactionLottieConfiguration>,
    private val observability: AppObservability,
    private val source: AndroidReviewReactionSource
) {
    internal var isPowerSaveMode: Boolean = false
    private val reportedFailures: MutableSet<ReviewReactionVariant> = mutableSetOf()
    private val recordedStages: MutableSet<AndroidReviewReactionStage> = mutableSetOf()

    internal fun updateReadiness(variant: ReviewReactionVariant, readiness: ReviewReactionLottieReadiness) {
        val configuration = configurations[variant]
        if (configuration == null) {
            fail(
                variant = variant,
                stage = AndroidReviewReactionStage.CONFIGURATION_MISSING,
                error = IllegalStateException("Review reaction configuration is missing: ${variant.debugIdentifier}")
            )
            return
        }
        // A presentation failure stays disabled even while the composition loader recomposes.
        if (configuration.readiness !is ReviewReactionLottieReadiness.Failed) {
            configuration.readiness = readiness
        }
    }

    internal fun fail(variant: ReviewReactionVariant, stage: AndroidReviewReactionStage, error: Throwable) {
        if (error is Error) throw error
        if (error is CancellationException) {
            record(stage = AndroidReviewReactionStage.CANCELLED, variant = variant)
            return
        }
        val diagnostic = diagnostic(stage = stage, variant = variant)
        configurations[variant]?.readiness = ReviewReactionLottieReadiness.Failed(error = error)
        if (reportedFailures.add(variant)) {
            observability.captureException(
                event = AndroidExceptionIssueEvent.ReviewReactionFailure(throwable = error, diagnostic = diagnostic)
            )
        }
    }

    internal fun record(stage: AndroidReviewReactionStage, variant: ReviewReactionVariant?) {
        // Keep ordinary lifecycle evidence bounded independently of review and frame counts.
        if (recordedStages.add(stage)) {
            observability.addBreadcrumb(
                event = AndroidBreadcrumbEvent.ReviewReactionLifecycle(diagnostic = diagnostic(stage, variant))
            )
        }
    }

    private fun diagnostic(
        stage: AndroidReviewReactionStage,
        variant: ReviewReactionVariant?
    ): AndroidReviewReactionDiagnostic {
        val readiness = variant?.let { configurations[it]?.readiness }
        val states = configurations.values.map { it.readiness }
        return AndroidReviewReactionDiagnostic(
            source = source,
            stage = stage,
            variant = variant?.debugIdentifier,
            asset = reviewReactionLottieAssetConfigurations.firstOrNull { it.variant == variant }?.assetName,
            readiness = when (readiness) {
                is ReviewReactionLottieReadiness.Ready -> "ready"
                is ReviewReactionLottieReadiness.Failed -> "failed"
                ReviewReactionLottieReadiness.Pending -> "pending"
                null -> "missing"
            },
            readyCount = states.count { it is ReviewReactionLottieReadiness.Ready },
            pendingCount = states.count { it is ReviewReactionLottieReadiness.Pending },
            failedCount = states.count { it is ReviewReactionLottieReadiness.Failed },
            isPowerSaveMode = isPowerSaveMode,
            areAnimatorsEnabled = ValueAnimator.areAnimatorsEnabled()
        )
    }
}

internal sealed interface ReviewReactionLottieReadiness {
    data class Ready(
        val composition: LottieComposition
    ) : ReviewReactionLottieReadiness

    data object Pending : ReviewReactionLottieReadiness

    data class Failed(
        val error: Throwable
    ) : ReviewReactionLottieReadiness
}

internal class ReviewReactionLottieConfiguration(
    initialReadiness: ReviewReactionLottieReadiness,
    val frameScale: Float
) {
    var readiness: ReviewReactionLottieReadiness by mutableStateOf(value = initialReadiness)
        internal set
}

private data class ReviewReactionLottieAssetConfiguration(
    val variant: ReviewReactionVariant,
    @RawRes val rawResourceId: Int,
    val assetName: String,
    val frameScale: Float
)

private val reviewReactionLottieAssetConfigurations: List<ReviewReactionLottieAssetConfiguration> = listOf(
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.AGAIN_SNAIL,
        rawResourceId = R.raw.review_again_snail,
        assetName = "review_again_snail",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.AGAIN_HEDGEHOG,
        rawResourceId = R.raw.review_again_hedgehog,
        assetName = "review_again_hedgehog",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.AGAIN_GHOST,
        rawResourceId = R.raw.review_again_ghost,
        assetName = "review_again_ghost",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.AGAIN_SPROUT,
        rawResourceId = R.raw.review_again_sprout,
        assetName = "review_again_sprout",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.HARD_DRAGON,
        rawResourceId = R.raw.review_hard_dragon,
        assetName = "review_hard_dragon",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.HARD_CRAB,
        rawResourceId = R.raw.review_hard_crab,
        assetName = "review_hard_crab",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.HARD_MOLE,
        rawResourceId = R.raw.review_hard_mole,
        assetName = "review_hard_mole",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.HARD_YETI,
        rawResourceId = R.raw.review_hard_yeti,
        assetName = "review_hard_yeti",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.GOOD_CAT,
        rawResourceId = R.raw.review_good_cat,
        assetName = "review_good_cat",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.GOOD_FROG,
        rawResourceId = R.raw.review_good_frog,
        assetName = "review_good_frog",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.GOOD_PENGUIN,
        rawResourceId = R.raw.review_good_penguin,
        assetName = "review_good_penguin",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.GOOD_FOX,
        rawResourceId = R.raw.review_good_fox,
        assetName = "review_good_fox",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.EASY_AXOLOTL,
        rawResourceId = R.raw.review_easy_axolotl,
        assetName = "review_easy_axolotl",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.EASY_JACKALOPE,
        rawResourceId = R.raw.review_easy_jackalope,
        assetName = "review_easy_jackalope",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.EASY_MOTH,
        rawResourceId = R.raw.review_easy_moth,
        assetName = "review_easy_moth",
        frameScale = 0.62f
    ),
    ReviewReactionLottieAssetConfiguration(
        variant = ReviewReactionVariant.EASY_PHOENIX,
        rawResourceId = R.raw.review_easy_phoenix,
        assetName = "review_easy_phoenix",
        frameScale = 0.62f
    )
)

@Composable
fun rememberReviewReactionLottieConfigurationStore(
    loadLottieCompositions: Boolean,
    isPowerSaveMode: Boolean,
    source: AndroidReviewReactionSource,
    observability: AppObservability
): ReviewReactionLottieConfigurationStore {
    val configurationStore: ReviewReactionLottieConfigurationStore =
        remember(observability, source) {
            createReviewReactionLottieConfigurationStore(observability = observability, source = source)
        }
    SideEffect { configurationStore.isPowerSaveMode = isPowerSaveMode }
    LaunchedEffect(loadLottieCompositions) {
        if (loadLottieCompositions.not()) {
            configurationStore.record(stage = AndroidReviewReactionStage.DISABLED, variant = null)
        }
    }

    if (loadLottieCompositions) {
        reviewReactionLottieAssetConfigurations.forEach { assetConfiguration: ReviewReactionLottieAssetConfiguration ->
            key(assetConfiguration.variant) {
                val readiness = rememberReviewReactionLottieReadiness(
                    assetConfiguration = assetConfiguration,
                    configurationStore = configurationStore
                )
                SideEffect {
                    configurationStore.updateReadiness(variant = assetConfiguration.variant, readiness = readiness)
                }
            }
        }
    }

    return configurationStore
}

private fun createReviewReactionLottieConfigurationStore(
    observability: AppObservability,
    source: AndroidReviewReactionSource
): ReviewReactionLottieConfigurationStore {
    val configurations: Map<ReviewReactionVariant, ReviewReactionLottieConfiguration> =
        reviewReactionLottieAssetConfigurations.associate { assetConfiguration: ReviewReactionLottieAssetConfiguration ->
            assetConfiguration.variant to ReviewReactionLottieConfiguration(
                initialReadiness = ReviewReactionLottieReadiness.Pending,
                frameScale = assetConfiguration.frameScale
            )
        }

    return ReviewReactionLottieConfigurationStore(configurations = configurations, observability = observability, source = source)
}

@Composable
private fun rememberReviewReactionLottieReadiness(
    assetConfiguration: ReviewReactionLottieAssetConfiguration,
    configurationStore: ReviewReactionLottieConfigurationStore
): ReviewReactionLottieReadiness {
    val compositionResult: LottieCompositionResult = rememberLottieComposition(
        spec = LottieCompositionSpec.RawRes(assetConfiguration.rawResourceId)
    )
    val composition: LottieComposition? = compositionResult.value
    if (composition != null) {
        return ReviewReactionLottieReadiness.Ready(composition = composition)
    }

    val compositionFailure: Throwable? = compositionResult.error
    if (compositionFailure != null) {
        LaunchedEffect(assetConfiguration.assetName, compositionFailure) {
            configurationStore.fail(
                variant = assetConfiguration.variant,
                stage = AndroidReviewReactionStage.LOAD_FAILED,
                error = compositionFailure
            )
        }
        if (compositionFailure is Error) throw compositionFailure
        if (compositionFailure is CancellationException) return ReviewReactionLottieReadiness.Pending
        return ReviewReactionLottieReadiness.Failed(error = compositionFailure)
    }

    return ReviewReactionLottieReadiness.Pending
}

internal fun reviewReactionLottieConfiguration(
    variant: ReviewReactionVariant,
    configurationStore: ReviewReactionLottieConfigurationStore
): ReviewReactionLottieConfiguration? {
    return configurationStore.configurations[variant]
}

internal fun reviewReactionHasPendingVariants(
    rating: ReviewRating,
    configurationStore: ReviewReactionLottieConfigurationStore
): Boolean {
    return reviewReactionVariantDistributionEntries(rating = rating).any { entry: ReviewReactionVariantDistributionEntry ->
        configurationStore.configurations[entry.variant]?.readiness == ReviewReactionLottieReadiness.Pending
    }
}

internal fun reviewReactionReadyVariants(
    rating: ReviewRating,
    configurationStore: ReviewReactionLottieConfigurationStore
): Set<ReviewReactionVariant> {
    return reviewReactionVariantDistributionEntries(rating = rating)
        .mapNotNull { entry: ReviewReactionVariantDistributionEntry ->
            val readiness: ReviewReactionLottieReadiness? =
                configurationStore.configurations[entry.variant]?.readiness
            if (readiness is ReviewReactionLottieReadiness.Ready) {
                entry.variant
            } else {
                null
            }
        }
        .toSet()
}

