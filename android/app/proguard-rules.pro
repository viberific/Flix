# What R8 must keep in the release builds (minifyEnabled, see build.gradle). R8 drops what nothing calls and renames
# the rest, so everything called BY NAME from outside the Java code is kept here. android.yml checks the built APK for
# these names (dexdump), so a rule that stops matching fails the pull request's Android check instead of a TV.
#
# The libraries' own rules come with them and are applied too: androidx.webkit, media3 (its reflection on the optional
# renderer and source modules), Play's app-update, and the AndroidX annotations (@Keep). The app's activity, service and
# receiver are kept from the manifest.

# Readable stack traces in crash reports (the mapping file turns them back into names).
-keepattributes SourceFile,LineNumberTable
-renamesourcefileattribute SourceFile

# The WebView finds a JavaScript interface's methods by name and by this annotation, at run time: NativeVideo (FlixNative),
# FlixMedia and the car screen's Bridge (FlixCar), for WebViews without message listeners (PageBridge). Their PageBridge
# calls are plain Java and need nothing.
-keepattributes RuntimeVisibleAnnotations,AnnotationDefault
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}
-keep class com.viberific.flix.NativeVideo { @android.webkit.JavascriptInterface <methods>; }
-keep class com.viberific.flix.FlixMedia { @android.webkit.JavascriptInterface <methods>; }
-keep class com.viberific.flix.car.FlixScreen$Bridge { @android.webkit.JavascriptInterface <methods>; }

# Android Auto: the car host and the app exchange the Car App Library's models (templates, actions, the car's speed
# readings) as Bundles that its Bundler builds and reads by reflection on their fields, and the host is a separate
# app with its own copy of the library. Renaming or dropping any of it breaks the car screen without a build error.
-keep class androidx.car.app.** { *; }
-keep interface androidx.car.app.** { *; }

# media3: DefaultMediaSourceFactory, DefaultRenderersFactory and DefaultExtractorsFactory look up optional modules by
# class name. Their own rules keep those lookups; these say the same for the ones this app's build has, in case a future
# media3 version moves them, and silence the notes for the modules it does not have.
-keepclassmembers class androidx.media3.exoplayer.source.DefaultMediaSourceFactory { <init>(...); }
-keepclassmembers class androidx.media3.exoplayer.DefaultRenderersFactory { <init>(...); }
-keepclassmembers class androidx.media3.extractor.DefaultExtractorsFactory { <init>(...); }
-dontnote androidx.media3.**

# Annotations used only at compile time by the libraries above (Guava under media3, error-prone, checker framework).
-dontwarn com.google.errorprone.annotations.**
-dontwarn com.google.j2objc.annotations.**
-dontwarn javax.annotation.**
-dontwarn org.checkerframework.**
-dontwarn kotlin.annotations.jvm.**
