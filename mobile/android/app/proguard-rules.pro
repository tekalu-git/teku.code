# Nothing here is reached reflectively, so the default rules plus these keep the
# app small without risking a stripped entry point.
-keepattributes SourceFile,LineNumberTable
# org.json is part of the platform; nothing to keep.
-dontwarn org.json.**
# The WebView client and service are referenced from the manifest.
-keep class sh.tekucode.mobile.MainActivity { *; }
-keep class sh.tekucode.mobile.AppService { *; }
