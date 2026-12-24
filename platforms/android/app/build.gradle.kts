plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "ai.pig.mobile"
    compileSdk = 34

    defaultConfig {
        applicationId = "ai.pig.mobile"
        minSdk = 26
        targetSdk = 34
        versionCode = 2
        versionName = "0.2.0"
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}

dependencies {
    // Pure Android framework + kotlin stdlib + org.json (built into Android SDK); NO local general LLM bundling per ADR-0040.
    // Activity / Service / WebView / AlertDialog 均为 Android 原生 SDK 组件，无需额外 UI 依赖。
}
