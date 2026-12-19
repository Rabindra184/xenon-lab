plugins { id("com.android.application") }
// Two apps from one source: "base" belongs on the phone, "session" is installed by the first user.
// Neither id starts with dev.xenon., which cleanup never touches.
android {
    namespace = "iso.probe"
    compileSdk = 34
    defaultConfig {
        minSdk = 24
        targetSdk = 34
        versionCode = 1
        versionName = "1"
    }
    flavorDimensions += "role"
    productFlavors {
        create("base") { dimension = "role"; applicationId = "iso.probe.base" }
        create("session") { dimension = "role"; applicationId = "iso.probe.session" }
    }
}
