import org.jetbrains.kotlin.gradle.dsl.JvmTarget

// NotesKit in Kotlin: the web app's rules, sync and crypto, plain JVM code with no Android, so it's tested on the JVM
// and the app depends on it as is.
plugins {
    kotlin("jvm")
    kotlin("plugin.serialization")
}

java {
    sourceCompatibility = JavaVersion.VERSION_17
    targetCompatibility = JavaVersion.VERSION_17
}

kotlin {
    compilerOptions { jvmTarget.set(JvmTarget.JVM_17) }
}

dependencies {
    api("org.jetbrains.kotlinx:kotlinx-serialization-json:1.9.0")
    api("org.jetbrains.kotlinx:kotlinx-coroutines-core:1.9.0")
    testImplementation(kotlin("test"))
}

tasks.test {
    useJUnitPlatform()
    // `SpecVectorsTest` reads `<repo>/spec/vectors/*.json` directly; declare it as an input so vector edits never skip `:core:test` as UP-TO-DATE.
    inputs.dir(rootProject.file("../spec/vectors"))
        .withPropertyName("specVectors")
        .withPathSensitivity(PathSensitivity.RELATIVE)
    // `-Pout=file` has a test write values made here, for the web code to check.
    if (project.hasProperty("out")) systemProperty("out", project.property("out")!!)
    outputs.upToDateWhen { !project.hasProperty("out") }
}
