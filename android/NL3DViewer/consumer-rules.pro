# JNI resolves these exact class and native method names/signatures.
-keep class com.itensoft.nl3dviewer.NL3DNativeBridge { *; }
-keep class com.itensoft.nl3dviewer.NL3DViewerActivity { *; }
-keep class com.itensoft.nl3dviewer.NL3DViewerView { public *; }
-keep interface com.itensoft.nl3dviewer.NL3DViewerView$Listener { *; }
-keep interface com.itensoft.nl3dviewer.NL3DViewerView$SnapshotCallback { *; }
-keep interface com.itensoft.nl3dviewer.NL3DViewerView$OnlineGrantProvider { *; }
