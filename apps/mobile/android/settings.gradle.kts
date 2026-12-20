pluginManagement {
    val flutterSdkPath =
        run {
            val properties = java.util.Properties()
            file("local.properties").inputStream().use { properties.load(it) }
            val flutterSdkPath = properties.getProperty("flutter.sdk")
            require(flutterSdkPath != null) { "flutter.sdk not set in local.properties" }
            flutterSdkPath
        }

    includeBuild("$flutterSdkPath/packages/flutter_tools/gradle")

    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}

plugins {
    id("dev.flutter.flutter-plugin-loader") version "1.0.0"
    id("com.android.application") version "9.1.0" apply false
    id("org.jetbrains.kotlin.android") version "2.4.0" apply false
    id("com.google.gms.google-services") version "4.6.0" apply false
}

include(":app")

// Isolate the pinned native package and disable diagnostics that can include patient text.
val llama = project(":llama_flutter_android")
val upstream = llama.projectDir
require(upstream.parentFile.name == "llama_flutter_android-0.2.6") { "Review local inference logging before updating llama_flutter_android" }
val wrapper = "src/main/cpp/jni_wrapper.cpp"
val source = upstream.resolve(wrapper).readText()
val diagnostics = Regex("(?m)^#define LOG[IE]\\(\\.\\.\\.\\) __android_log_print[^\\r\\n]*")
val loadMarker = "    LOGI(\"Loading model: %s\", model_path);"
require(diagnostics.findAll(source).count() == 2 && source.indexOf(loadMarker) >= 0 &&
    source.indexOf(loadMarker) == source.lastIndexOf(loadMarker)) { "Unexpected native inference source" }
val quietSource = source.replace(loadMarker, "    llama_log_set([](ggml_log_level, const char*, void*) {}, nullptr);")
    .replace(diagnostics) { "#define ${it.value.substring(8, 12)}(...) ((void)0)" }
val privateBuild = file(".gradle/private-llama-0.2.6")
if (!privateBuild.resolve(".prepared").isFile) {
    require(upstream.resolve("src").copyRecursively(privateBuild.resolve("src"), overwrite = true))
    for (name in listOf("CMakeLists.txt", "build.gradle.kts")) upstream.resolve(name).copyTo(privateBuild.resolve(name), overwrite = true)
    privateBuild.resolve(".prepared").writeText("0.2.6")
}
if (privateBuild.resolve(wrapper).readText() != quietSource) privateBuild.resolve(wrapper).writeText(quietSource)
llama.projectDir = privateBuild
