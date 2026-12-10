package io.mijiadesktop.monitor

import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.LayoutInflater
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.ui.PlayerView
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

/**
 * Android 11 的 WebView 92 没有 HEVC/H.265 的 MSE 解码能力，摄像头又是 H.265。
 * 这里用系统 MediaCodec（ExoPlayer + MPEG-TS extractor）把每一路画到原生
 * SurfaceView 上，再按 WebView 里 video 元素的位置盖上去；九宫格、标题、
 * 清晰度、重试等 UI 仍然由 WebView 负责。
 */
@UnstableApi
class NativeVideoOverlay(private val activity: MainActivity) {
  private val main = Handler(Looper.getMainLooper())
  private val density = activity.resources.displayMetrics.density
  private val container = FrameLayout(activity)
  private val players = ConcurrentHashMap<String, TilePlayer>()

  fun attach() {
    val root = activity.findViewById<ViewGroup>(android.R.id.content) ?: return
    container.layoutParams = FrameLayout.LayoutParams(
      ViewGroup.LayoutParams.MATCH_PARENT,
      ViewGroup.LayoutParams.MATCH_PARENT,
    )
    container.isClickable = false
    container.isFocusable = false
    // WebView 可能是在 MainActivity.super.onCreate() 之后才真正挂进 content 的；
    // 这里先抬高并置顶，bounds/feed 时还会再次 bringToFront，避免原生层被 WebView 盖住。
    container.elevation = 100f
    root.addView(container)
    container.bringToFront()
  }

  /** left/top/width/height 使用 WebView 的 CSS 像素。 */
  fun bounds(id: String, left: Float, top: Float, width: Float, height: Float, visible: Boolean) {
    if (id.isEmpty()) return
    main.post {
      if (!visible) {
        players[id]?.view?.visibility = View.GONE
        return@post
      }
      val tile = players.getOrPut(id) { TilePlayer(id) }
      tile.view.visibility = View.VISIBLE
      container.bringToFront()
      tile.view.bringToFront()
      val params = tile.view.layoutParams as FrameLayout.LayoutParams
      params.leftMargin = (left * density).toInt()
      params.topMargin = (top * density).toInt()
      params.width = (width * density).toInt().coerceAtLeast(1)
      params.height = (height * density).toInt().coerceAtLeast(1)
      tile.view.layoutParams = params
      tile.view.bringToFront()
      tile.view.post { tile.ensurePlayer() }
    }
  }

  fun feed(id: String, data: ByteArray, revision: Long) {
    if (id.isEmpty() || data.isEmpty()) return
    // feed 是从 Rust 的读取线程经 JNI 进来的，创建 View/Player 必须回主线程，
    // 否则会触发“Only the original thread that created a view hierarchy can touch its views”。
    main.post {
      players.getOrPut(id) { TilePlayer(id) }.feed(data, revision)
    }
  }

  fun close(id: String) {
    val tile = players.remove(id) ?: return
    main.post { tile.release() }
  }

  fun destroy() {
    for (tile in players.values) main.post { tile.release() }
    players.clear()
    main.post {
      (container.parent as? ViewGroup)?.removeView(container)
    }
  }

  private inner class TilePlayer(private val id: String) {
    val view: View = LayoutInflater.from(activity)
      .inflate(R.layout.native_player, container, false)
    private val playerView = view.findViewById<PlayerView>(R.id.native_video)
    private val videoSurface = playerView.videoSurfaceView as? TextureView
    private val errorView = view.findViewById<View>(R.id.native_error)
    private val queue = LinkedBlockingQueue<ByteArray>()
    private var player: ExoPlayer? = null
    private var revision = Long.MIN_VALUE
    private var firstFrame = false
    @Volatile private var released = false
    private val watchdog = Runnable {
      if (!released && !firstFrame && player != null) {
        Log.e("MijiaNative", "$id no rendered frame within 8s")
        videoSurface?.visibility = View.GONE
        playerView.visibility = View.GONE
        errorView.visibility = View.VISIBLE
      }
    }

    init {
      view.visibility = View.GONE
      playerView.isClickable = false
      playerView.isFocusable = false
      view.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> ensurePlayer() }
      view.findViewById<View>(R.id.native_retry).setOnClickListener {
        errorView.visibility = View.GONE
        playerView.visibility = View.VISIBLE
        resetPlayer()
      }
      container.addView(
        view,
        FrameLayout.LayoutParams(1, 1),
      )
    }

    fun feed(data: ByteArray, incomingRevision: Long) {
      if (released) return
      if (incomingRevision != revision) {
        revision = incomingRevision
        // feed 已经在主线程执行，必须同步清空旧队列再放入这一帧；
        // 如果 post 到后面再 reset，会把刚到的关键帧一起 clear 掉，
        // ExoPlayer 只能从非关键帧开始，表现就是一直黑屏/解码失败。
        resetPlayer()
      }
      // 只保留最近约 8 MB，解码器跟不上时丢掉最旧的 TS 分片，避免内存涨爆。
      while (queue.size > 240) queue.poll()
      queue.offer(data)
      main.post { ensurePlayer() }
    }

    fun ensurePlayer() {
      if (released || player != null) return
      // 原生格子先按 1x1 创建；布局尺寸和 Surface 尚未就绪时不能提前 prepare。
      // 否则 MediaCodec 会绑定一个不可绘制的 Surface，后续首帧一直被丢弃。
      if (view.width <= 1 || view.height <= 1 || playerView.videoSurfaceView == null) {
        main.postDelayed({ ensurePlayer() }, 100)
        return
      }
      errorView.visibility = View.GONE
      playerView.visibility = View.VISIBLE
      val instance = ExoPlayer.Builder(activity).build()
      player = instance
      playerView.player = instance
      firstFrame = false
      main.removeCallbacks(watchdog)
      main.postDelayed(watchdog, 8000)
      instance.addListener(object : Player.Listener {
        override fun onRenderedFirstFrame() {
          firstFrame = true
          main.removeCallbacks(watchdog)
          videoSurface?.visibility = View.VISIBLE
          Log.d("MijiaNative", "$id first frame rendered")
        }
        override fun onPlayerError(error: PlaybackException) {
          Log.e("MijiaNative", "$id ${error.errorCodeName}: ${error.message}", error)
          main.removeCallbacks(watchdog)
          videoSurface?.visibility = View.GONE
          playerView.visibility = View.GONE
          errorView.visibility = View.VISIBLE
        }
      })
      val source = ProgressiveMediaSource.Factory(
        QueueDataSource.Factory(id, queue),
        DefaultExtractorsFactory(),
      ).createMediaSource(MediaItem.fromUri("ts://$id"))
      instance.setMediaSource(source)
      instance.prepare()
      instance.playWhenReady = true
    }

    private fun resetPlayer() {
      if (released) return
      main.removeCallbacks(watchdog)
      firstFrame = false
      queue.clear()
      val old = player
      player = null
      playerView.player = null
      try {
        old?.release()
      } catch (_: Exception) {
        // 播放器可能已经在错误的线程释放
      }
      errorView.visibility = View.GONE
      playerView.visibility = View.VISIBLE
      ensurePlayer()
    }

    fun release() {
      released = true
      main.removeCallbacks(watchdog)
      queue.clear()
      playerView.player = null
      try {
        player?.release()
      } catch (_: Exception) {
        // 已经释放
      }
      player = null
      (view.parent as? ViewGroup)?.removeView(view)
    }
  }

  private class QueueDataSource(
    private val id: String,
    private val queue: LinkedBlockingQueue<ByteArray>,
  ) : BaseDataSource(false) {
    private var current: ByteArray? = null
    private var currentOffset = 0
    @Volatile private var closed = false

    override fun open(dataSpec: DataSpec): Long {
      closed = false
      current = null
      currentOffset = 0
      transferStarted(dataSpec)
      return C.LENGTH_UNSET.toLong()
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
      while (!closed) {
        val chunk = current
        if (chunk != null && currentOffset < chunk.size) {
          val count = minOf(length, chunk.size - currentOffset)
          System.arraycopy(chunk, currentOffset, buffer, offset, count)
          currentOffset += count
          bytesTransferred(count)
          return count
        }
        current = queue.poll(250, TimeUnit.MILLISECONDS) ?: continue
        currentOffset = 0
      }
      return C.RESULT_END_OF_INPUT
    }

    override fun getUri(): Uri = Uri.parse("ts://$id")

    override fun close() {
      closed = true
      current = null
      transferEnded()
    }

    class Factory(
      private val id: String,
      private val queue: LinkedBlockingQueue<ByteArray>,
    ) : DataSource.Factory {
      override fun createDataSource(): DataSource = QueueDataSource(id, queue)
    }
  }
}
