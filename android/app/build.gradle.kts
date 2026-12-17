import org.jetbrains.kotlin.gradle.dsl.JvmTarget

plugins {
    id("com.android.application")
    kotlin("android")
    kotlin("plugin.serialization")
    id("org.jetbrains.kotlin.plugin.compose")
}

android {
    namespace = "dev.notesapp.app"
    compileSdk = 36

    defaultConfig {
        applicationId = "dev.notesapp.notes"
        minSdk = 29
        targetSdk = 36
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        // CI passes a number that only grows (the commit count), so each release installs over the last.
        versionCode = (project.findProperty("versionCode") as String?)?.toInt() ?: 1
        versionName = project.findProperty("versionName") as String? ?: "1.0"
        // The local dev server, from the emulator: `adb reverse tcp:5191 tcp:5191`, then
        // `./gradlew installDebug -Pserver=http://localhost:5191` (Vite serves the demo's photos and files; the API alone can't).
        buildConfigField("String", "SERVER", "\"${project.findProperty("server") ?: "https://notes-app.yuncheng-dev.workers.dev"}\"")
        // How long open vaults stay open with nothing done in the app: five minutes, or `-PvaultIdleSeconds=20` to try it.
        buildConfigField("long", "VAULT_IDLE_SECONDS", "${project.findProperty("vaultIdleSeconds") ?: 300}L")
        // Where the app looks for a newer release (Updates.kt): the release build's own, below, or `-Pupdates=` to try it.
        buildConfigField("String", "UPDATES", "\"${project.findProperty("updates") ?: ""}\"")
        val tgApiId = (project.findProperty("telegramApiId") as String? ?: System.getenv("VITE_TELEGRAM_API_ID") ?: "0").toIntOrNull() ?: 0
        val tgApiHash = (project.findProperty("telegramApiHash") as String? ?: System.getenv("VITE_TELEGRAM_API_HASH") ?: "").replace("\"", "")
        buildConfigField("int", "TELEGRAM_API_ID", "$tgApiId")
        buildConfigField("String", "TELEGRAM_API_HASH", "\"$tgApiHash\"")
        manifestPlaceholders["appName"] = "Notes"
        manifestPlaceholders["appScheme"] = "notesapp"
        buildConfigField("String", "APP_SCHEME", "\"notesapp\"")
    }

    // The world's towns, to name places on the device: the web's own list.
    sourceSets["main"].assets.srcDir("../../public/places")

    buildFeatures {
        compose = true
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
            all {
                it.jvmArgs(
                    "--add-opens", "java.base/java.net=ALL-UNNAMED",
                    "--add-opens", "java.base/sun.net.www.protocol.http=ALL-UNNAMED",
                )
                // Avoid GitHub Actions HTTP 429 rate limits when Robolectric fetches android-all jars.
                it.systemProperty("robolectric.dependency.repo.url", "https://maven-central.storage-download.googleapis.com/maven2")
                System.getProperty("captureScreenshotsDir")?.let { dir ->
                    it.systemProperty("captureScreenshotsDir", dir)
                }
                System.getProperty("captureScreens")?.let { screens ->
                    it.systemProperty("captureScreens", screens)
                }
                System.getProperty("demoServerUrl")?.let { url ->
                    it.systemProperty("demoServerUrl", url)
                }
            }
        }
    }

    // The release key, when the environment names it (the GitHub workflow does, from its secrets). Without it, a
    // release build here is signed with this machine's debug key, to try it out.
    val keystore = System.getenv("ANDROID_KEYSTORE_FILE")?.let(::file)?.takeIf { it.exists() }
    signingConfigs {
        if (keystore != null) create("release") {
            storeFile = keystore
            storePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            keyAlias = System.getenv("ANDROID_KEY_ALIAS")
            keyPassword = System.getenv("ANDROID_KEY_PASSWORD")
        }
    }

    buildTypes {
        // A build from here is its own app, "Notes Dev" on an amber icon (src/debug/res), installed beside the
        // released one with its own data, sign-in and link scheme (notesapp-dev://). Google sign-in knows it by its
        // own Android OAuth client: package dev.notesapp.notes.dev with this Mac's debug key.
        debug {
            applicationIdSuffix = ".dev"
            manifestPlaceholders["appName"] = "Notes Dev"
            manifestPlaceholders["appScheme"] = "notesapp-dev"
            buildConfigField("String", "APP_SCHEME", "\"notesapp-dev\"")
        }
        release {
            buildConfigField("String", "UPDATES", "\"${project.findProperty("updates") ?: "https://github.com/yun-cheng/notes-app/releases/download/app-updates/android.json"}\"")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.getByName(if (keystore != null) "release" else "debug")
        }
        // A release build to measure speed with (PERFORMANCE.md): optimized and not debuggable, as a debug build runs
        // most code in the interpreter and is many times slower, but its own app, "Notes Bench", signed with this
        // Mac's debug key and open to a profiler (src/bench). `./gradlew installBench -Pserver=http://localhost:5191`.
        create("bench") {
            initWith(getByName("release"))
            applicationIdSuffix = ".bench"
            buildConfigField("String", "UPDATES", "\"${project.findProperty("updates") ?: ""}\"")
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += listOf("release")
            manifestPlaceholders["appName"] = "Notes Bench"
            manifestPlaceholders["appScheme"] = "notesapp-bench"
            buildConfigField("String", "APP_SCHEME", "\"notesapp-bench\"")
        }
    }

    // Separate per-ABI release APKs shrink phone downloads roughly in half while keeping a universal APK for compatibility.
    splits {
        abi {
            isEnable = true
            reset()
            include("arm64-v8a", "armeabi-v7a", "x86_64")
            isUniversalApk = true
        }
    }

    packaging {
        jniLibs {
            // 32-bit x86 libraries would bloat the universal APK (~30 MB) for no supported device.
            excludes += "lib/x86/**"
        }
    }
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    implementation(project(":core"))
    implementation(platform("androidx.compose:compose-bom:2025.09.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.foundation:foundation")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")
    implementation("androidx.compose.ui:ui-tooling-preview")
    debugImplementation("androidx.compose.ui:ui-tooling")
    implementation("androidx.activity:activity-compose:1.10.1")
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.9.2")
    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    // Sign-in with the Google accounts on the device, through Android's own account picker.
    implementation("androidx.credentials:credentials:1.5.0")
    implementation("androidx.credentials:credentials-play-services-auth:1.5.0")
    implementation("com.google.android.libraries.identity.googleid:googleid:1.1.1")
    // Opening a private vault with the fingerprint; its sheet needs a FragmentActivity.
    implementation("androidx.biometric:biometric:1.1.0")
    implementation("androidx.fragment:fragment-ktx:1.8.5")
    // A sync now and then with the app closed, so reminders know of todos made elsewhere.
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    // Translation on the device, where the server can't: offline, the day's translations used up, or an encrypted vault.
    implementation("com.google.mlkit:translate:17.0.3")
    implementation("com.google.mlkit:language-id:17.0.6")
    // The Map, over the web's own tiles (OpenFreeMap, no key). Drawn with OpenGL ES, as every phone has it.
    implementation("org.maplibre.gl:android-sdk-opengl:13.8.0")
    // Animated Telegram `.tgs` (gzipped Lottie) stickers, played over their still while on screen.
    implementation("com.airbnb.android:lottie-compose:6.6.6")
    // On-device face detection for People clustering (100% local, works offline and in unlocked encrypted spaces).
    implementation("com.google.mlkit:face-detection:16.1.7")
    // Crisp QR code generation for on-device Telegram QR sign-in.
    implementation("com.google.zxing:core:3.5.3")
    // Native WebRTC peer-to-peer mesh for voice, video, and group calls (compatible with Web & guest links).
    implementation("io.getstream:stream-webrtc-android:1.3.8")
    // WebSocket client for real-time streaming call captions (Deepgram Nova-3 proxy).
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    debugImplementation("androidx.compose.ui:ui-test-manifest")

    testImplementation("junit:junit:4.13.2")
    testImplementation(kotlin("test-junit"))
    testImplementation("org.robolectric:robolectric:4.14.1")
    testImplementation("androidx.test:core-ktx:1.6.1")
    testImplementation(platform("androidx.compose:compose-bom:2025.09.00"))
    testImplementation("androidx.compose.ui:ui-test-junit4")

    androidTestImplementation(platform("androidx.compose:compose-bom:2025.09.00"))
    androidTestImplementation("androidx.compose.ui:ui-test-junit4")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test:runner:1.6.2")
}
