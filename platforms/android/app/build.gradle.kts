import java.util.Properties

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// Release 签名来源（不入库的密钥配置）：
// 1) 环境变量 PIG_STORE_FILE / PIG_STORE_PASSWORD / PIG_KEY_ALIAS / PIG_KEY_PASSWORD
// 2) keystore.properties（platforms/android/ 或 platforms/android/app/ 下，不入库）
// 3) 已 gitignore 的 local.properties 或用户级 ~/.gradle/gradle.properties
fun loadSigningProperties(): Properties {
    val props = Properties()
    val files = listOf(
        rootProject.file("keystore.properties"),
        project.file("keystore.properties"),
        rootProject.file("local.properties")
    )
    for (f in files) {
        if (f.isFile) f.inputStream().use { props.load(it) }
    }
    val userGradleProps = gradle.gradleUserHomeDir.resolve("gradle.properties")
    if (userGradleProps.isFile) userGradleProps.inputStream().use { props.load(it) }
    return props
}

fun signingProp(key: String, envName: String, props: Properties): String? =
    System.getenv(envName)?.takeIf { it.isNotBlank() }
        ?: (project.findProperty(key) as? String)?.takeIf { it.isNotBlank() }
        ?: props.getProperty(key)?.takeIf { it.isNotBlank() }

val signingProps = loadSigningProperties()
val releaseStoreFilePath = signingProp("storeFile", "PIG_STORE_FILE", signingProps)
val releaseStorePassword = signingProp("storePassword", "PIG_STORE_PASSWORD", signingProps)
val releaseKeyAlias = signingProp("keyAlias", "PIG_KEY_ALIAS", signingProps)
val releaseKeyPassword = signingProp("keyPassword", "PIG_KEY_PASSWORD", signingProps)
val releaseStoreFile = releaseStoreFilePath?.let { rootProject.file(it) }
val hasCompleteReleaseSigning = listOf(releaseStoreFilePath, releaseStorePassword, releaseKeyAlias, releaseKeyPassword).all { !it.isNullOrBlank() }

if (hasCompleteReleaseSigning && releaseStoreFile?.isFile != true) {
    throw GradleException("Release signing configured but storeFile does not exist: ${releaseStoreFile?.absolutePath}")
}

android {
    namespace = "ai.pig.mobile"
    compileSdk = 35

    defaultConfig {
        applicationId = "ai.pig.mobile"
        minSdk = 26
        targetSdk = 34
        versionCode = 2
        versionName = "0.2.0"
        ndk { abiFilters += listOf("arm64-v8a") }
    }

    signingConfigs {
        if (hasCompleteReleaseSigning) {
            create("releaseSigning") {
                storeFile = releaseStoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            // 未配置完整签名时不挂 signingConfig：产出未签名 release APK，不伪造已签名、不写死密码。
            if (hasCompleteReleaseSigning) {
                signingConfig = signingConfigs.getByName("releaseSigning")
            }
        }
    }

    // 本机离线 Gradle 缓存未预置 lint-gradle 等 lint 工具依赖；关闭 release 打包强制 lintVital 以便离线出包。
    lint {
        checkReleaseBuilds = false
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
}
