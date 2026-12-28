plugins {
    alias(libs.plugins.android.application) apply false
    alias(libs.plugins.android.library) apply false
    alias(libs.plugins.android.test) apply false
    alias(libs.plugins.androidx.baselineprofile) apply false
    alias(libs.plugins.kotlin.compose) apply false
    alias(libs.plugins.ksp) apply false
    alias(libs.plugins.sentry.android) apply false
}

// Only an explicit -P on this invocation may opt a signed bundle into sandbox quotes.
val playInternalSandboxOffers: Boolean =
    gradle.startParameter.projectProperties["NIBOMO_PLAY_INTERNAL_SANDBOX_OFFERS"] == "true"
extra["playInternalSandboxOffers"] = playInternalSandboxOffers
if (playInternalSandboxOffers) {
    if (gradle.startParameter.taskNames != listOf(":app:bundleRelease") ||
        providers.environmentVariable("CI").isPresent || providers.environmentVariable("GITHUB_ACTIONS").isPresent
    ) {
        throw GradleException("NIBOMO_PLAY_INTERNAL_SANDBOX_OFFERS requires :app:bundleRelease alone outside CI.")
    }
    project(":app") {
        layout.buildDirectory.set(layout.projectDirectory.dir("build/playInternal"))
    }
}
