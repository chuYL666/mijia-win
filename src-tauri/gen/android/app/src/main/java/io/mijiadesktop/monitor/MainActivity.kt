package io.mijiadesktop.monitor

import android.Manifest
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.pm.PackageManager
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Toast
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File

class MainActivity : TauriActivity() {
  private var nativeVideo: NativeVideoOverlay? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    installCrashLogger()
    bootLog("KT onCreate 开始（android ${Build.VERSION.SDK_INT}）")
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    bootLog("KT super.onCreate 返回")
    current = this
    nativeVideo = NativeVideoOverlay(this).also { it.attach() }
    bootLog("KT 原生视频层就绪")
    // WebView 的 getUserMedia 只有在应用本身已拿到 RECORD_AUDIO 时才能被授予。
    // 缺少运行时权限时，WebView 的权限授予会抛异常直接把进程带崩（表现为闪退），
    // 所以在启动时先申请一次，用户点麦克风时就不再触发系统弹窗。
    if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
      != PackageManager.PERMISSION_GRANTED
    ) {
      ActivityCompat.requestPermissions(
        this,
        arrayOf(Manifest.permission.RECORD_AUDIO),
        MIC_PERMISSION_REQUEST,
      )
    }
  }


  private fun bootLog(text: String) {
    runCatching {
      java.io.File(filesDir, "boot.log").appendText(
        "[" + java.text.SimpleDateFormat("HH:mm:ss", java.util.Locale.US).format(java.util.Date()) + "] " + text + "\n",
      )
    }
  }

  private fun installCrashLogger() {
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      bootLog("FATAL ${thread.name}\n" + android.util.Log.getStackTraceString(error))
      previous?.uncaughtException(thread, error)
    }
  }

  override fun onDestroy() {
    nativeVideo?.destroy()
    nativeVideo = null
    if (current === this) current = null
    super.onDestroy()
  }

  companion object {
    private var current: MainActivity? = null
    private const val MIC_PERMISSION_REQUEST = 4101

    /// 由 Rust 通过 JNI 调用，必须在主线程执行。
    @JvmStatic
    fun setLandscape(landscape: Boolean) {
      current?.requestedOrientation = if (landscape) {
        ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
      } else {
        ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
      }
    }

    /// Rust 收到的 HEVC MPEG-TS 分片，转给原生 ExoPlayer 解码。
    @JvmStatic
    fun nativeFeed(id: String, data: ByteArray, revision: Long) {
      current?.nativeVideo?.feed(id, data, revision)
    }

    /// WebView 里 video 元素的位置（CSS px），由 Rust 透传给原生层。
    @JvmStatic
    fun nativeBounds(
      id: String,
      left: Float,
      top: Float,
      width: Float,
      height: Float,
      visible: Boolean,
    ) {
      current?.nativeVideo?.bounds(id, left, top, width, height, visible)
    }

    @JvmStatic
    fun nativeClose(id: String) {
      current?.nativeVideo?.close(id)
    }

    /// 对讲时进入通话音频模式，让手机麦克风走系统硬件回声消除；结束后恢复普通媒体模式。
    @JvmStatic
    fun setCallAudio(enabled: Boolean) {
      val activity = current ?: return
      val audioManager = activity.getSystemService(AudioManager::class.java) ?: return
      audioManager.mode = if (enabled) AudioManager.MODE_IN_COMMUNICATION else AudioManager.MODE_NORMAL
    }

    /// Rust 下载完 APK 后通过 JNI 调这里，拉起系统安装器。
    /// Android 8+ 需要“安装未知应用”权限，没有时先跳到本应用的授权页。
    @JvmStatic
    fun installApk(path: String): Boolean {
      val activity = current ?: return false
      activity.runOnUiThread {
        try {
          if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()
          ) {
            Toast.makeText(activity, "请允许本应用安装未知应用后重试", Toast.LENGTH_LONG).show()
            activity.startActivity(
              Intent(
                Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:${activity.packageName}"),
              ),
            )
            return@runOnUiThread
          }
          val file = File(path)
          if (!file.exists()) {
            Toast.makeText(activity, "安装包不存在，请重新下载", Toast.LENGTH_LONG).show()
            return@runOnUiThread
          }
          val uri = FileProvider.getUriForFile(
            activity,
            "${activity.packageName}.fileprovider",
            file,
          )
          val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
          }
          activity.startActivity(intent)
        } catch (error: Exception) {
          Toast.makeText(activity, "打开安装器失败：${error.message}", Toast.LENGTH_LONG).show()
        }
      }
      return true
    }
  }
}
