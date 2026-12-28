plugins {
    alias(libs.plugins.android.library)
    alias(libs.plugins.ksp)
    alias(libs.plugins.kotlin.serialization)
}

val playInternalSandboxOffers: Boolean = rootProject.extra["playInternalSandboxOffers"] as Boolean

android {
    namespace = "com.flashcardsopensourceapp.data.local"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        minSdk = 30
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildFeatures {
        buildConfig = true
    }

    buildTypes.configureEach {
        val sandboxOffers = when (name) {
            "debug" -> providers.gradleProperty("NIBOMO_SANDBOX_OFFERS").orNull == "true"
            "release" -> playInternalSandboxOffers
            else -> false
        }
        buildConfigField("boolean", "NIBOMO_SANDBOX_OFFERS", sandboxOffers.toString())
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlin {
        jvmToolchain(17)
    }

    sourceSets {
        getByName("test") {
            resources.directories.clear()
            resources.directories.add("../../../../tests")
        }
    }
}

dependencies {
    api(project(":core:observability"))

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.security.crypto)
    implementation(libs.androidx.room.runtime)
    implementation(libs.androidx.room.ktx)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.org.jetbrains.kotlinx.coroutines.android)
    implementation(libs.org.jetbrains.kotlinx.serialization.json)
    implementation(libs.markdown.parser)
    api(libs.okhttp)
    ksp(libs.androidx.room.compiler)

    testImplementation(libs.junit4)
    testImplementation(libs.org.json)
    testImplementation(libs.org.jetbrains.kotlinx.coroutines.test)

    androidTestImplementation(libs.androidx.test.ext.junit)
    androidTestImplementation(libs.androidx.test.espresso.core)
}
