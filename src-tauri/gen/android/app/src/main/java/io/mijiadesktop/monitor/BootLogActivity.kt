package io.mijiadesktop.monitor

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.util.TypedValue
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.io.File

/// 诊断入口：读取上一次启动留下的 boot.log。
/// 没有崩溃记录时立刻转进 MainActivity；有记录时把日志直接显示出来，
/// 避免"每次启动都闪退、什么都看不到"的死循环。
class BootLogActivity : Activity() {
  private val logFile: File by lazy { File(filesDir, "boot.log") }

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    val text = runCatching { logFile.readText() }.getOrDefault("")
    if (!text.contains("[PANIC]") && !text.contains("FATAL ")) {
      openMain()
      return
    }
    // 只拦一次：清掉日志，之后无论用户是否点了按钮都正常进入 App。
    runCatching { logFile.writeText("") }
    showLog(text)
  }

  private fun openMain() {
    startActivity(Intent(this, MainActivity::class.java))
    finish()
  }

  private fun showLog(log: String) {
    val padding = TypedValue.applyDimension(
      TypedValue.COMPLEX_UNIT_DIP,
      14f,
      resources.displayMetrics,
    ).toInt()

    val body = TextView(this).apply {
      setTextIsSelectable(true)
      textSize = 9f
      setPadding(padding, padding, padding, padding)
      setText(log.takeLast(6000))
    }

    val clear = Button(this).apply {
      text = "继续进入 App"
      setOnClickListener {
        runCatching { logFile.writeText("") }
        openMain()
      }
    }

    val column = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      setPadding(0, padding * 3, 0, 0)
      addView(
        ScrollView(this@BootLogActivity).apply { addView(body) },
        LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f),
      )
      addView(
        clear,
        LinearLayout.LayoutParams(
          ViewGroup.LayoutParams.MATCH_PARENT,
          ViewGroup.LayoutParams.WRAP_CONTENT,
        ),
      )
    }
    setContentView(column)
  }
}