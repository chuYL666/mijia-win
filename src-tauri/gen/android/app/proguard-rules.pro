# ProGuard rules

# --- 横屏 JNI ---
# Rust 通过 JNI 反射调用 MainActivity.setLandscape 切换横屏。
# 这个方法没有任何 Kotlin/Java 调用点，R8 会直接删掉，导致点击全屏毫无反应。
-keep class io.mijiadesktop.monitor.MainActivity { *; }
-keepclassmembers class io.mijiadesktop.monitor.MainActivity {
    public static void setLandscape(boolean);
}
