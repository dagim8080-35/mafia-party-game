package com.mafia.partygame.hotspot

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.webkit.MimeTypeMap
import androidx.core.app.NotificationCompat
import com.mafia.partygame.MainActivity
import com.mafia.partygame.R
import org.json.JSONObject
import java.io.IOException

class HotspotGameService : Service() {

  companion object {
    const val CHANNEL_ID = "mafia_hotspot_server"
    const val NOTIFICATION_ID = 4101
    const val ACTION_START = "com.mafia.partygame.action.START_HOTSPOT"
    const val ACTION_STOP = "com.mafia.partygame.action.STOP_HOTSPOT"

    @Volatile
    private var activeServer: HotspotLanServer? = null

    fun isRunning(): Boolean = activeServer != null

    fun getStatusJson(): JSONObject {
      val server = activeServer ?: return JSONObject().put("ok", false).put("running", false)
      return server.getInfoJson().put("running", true)
    }

    fun startBlocking(context: Context): JSONObject {
      val intent = Intent(context, HotspotGameService::class.java).apply { action = ACTION_START }
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        context.startForegroundService(intent)
      } else {
        context.startService(intent)
      }
      // Wait briefly for server bind if invoked synchronously from JS bridge
      val deadline = System.currentTimeMillis() + 3000L
      while (activeServer == null && System.currentTimeMillis() < deadline) {
        Thread.sleep(30)
      }
      val server = activeServer
      return if (server != null) {
        server.getInfoJson().put("running", true)
      } else {
        JSONObject().put("ok", false).put("error", "Could not start local hotspot server.")
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, HotspotGameService::class.java))
    }
  }

  private var wakeLock: PowerManager.WakeLock? = null
  private var wifiLock: WifiManager.WifiLock? = null

  override fun onCreate() {
    super.onCreate()
    ensureNotificationChannel()
    startForeground(NOTIFICATION_ID, buildNotification())
    acquireLocks()
    ensureServerStarted()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopSelf()
      return START_NOT_STICKY
    }
    ensureServerStarted()
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    activeServer?.stop()
    activeServer = null
    releaseLocks()
    super.onDestroy()
  }

  override fun onBind(intent: Intent?): IBinder? = null

  private fun ensureServerStarted() {
    if (activeServer != null) return
    val server = HotspotLanServer(port = HotspotCode.DEFAULT_PORT) { assetPath ->
      loadWebAsset(assetPath)
    }
    server.start()
    activeServer = server
  }

  private fun loadWebAsset(assetPath: String): StaticAssetResult? {
    return try {
      val bytes = assets.open(assetPath).use { it.readBytes() }
      StaticAssetResult(bytes = bytes, contentType = guessMimeType(assetPath))
    } catch (_: IOException) {
      null
    }
  }

  private fun guessMimeType(path: String): String {
    val ext = path.substringAfterLast('.', "").lowercase()
    return when (ext) {
      "html" -> "text/html; charset=utf-8"
      "js", "mjs" -> "application/javascript; charset=utf-8"
      "css" -> "text/css; charset=utf-8"
      "json", "webmanifest" -> "application/json; charset=utf-8"
      "svg" -> "image/svg+xml"
      "png" -> "image/png"
      "jpg", "jpeg" -> "image/jpeg"
      "m4a" -> "audio/mp4"
      "txt" -> "text/plain; charset=utf-8"
      "xml" -> "application/xml; charset=utf-8"
      else -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) ?: "application/octet-stream"
    }
  }

  private fun acquireLocks() {
    try {
      val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
      wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Mafia:HotspotHostLock")?.apply {
        setReferenceCounted(false)
        acquire(4 * 60 * 60 * 1000L) // 4h max safety timeout
      }
    } catch (_: Exception) {}

    try {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      @Suppress("DEPRECATION")
      val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        WifiManager.WIFI_MODE_FULL_LOW_LATENCY
      } else {
        WifiManager.WIFI_MODE_FULL_HIGH_PERF
      }
      wifiLock = wm?.createWifiLock(mode, "Mafia:HotspotWifiLock")?.apply {
        setReferenceCounted(false)
        acquire()
      }
    } catch (_: Exception) {}
  }

  private fun releaseLocks() {
    try {
      if (wakeLock?.isHeld == true) wakeLock?.release()
    } catch (_: Exception) {}
    wakeLock = null
    try {
      if (wifiLock?.isHeld == true) wifiLock?.release()
    } catch (_: Exception) {}
    wifiLock = null
  }

  private fun ensureNotificationChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val nm = getSystemService(NotificationManager::class.java) ?: return
      val existing = nm.getNotificationChannel(CHANNEL_ID)
      if (existing == null) {
        nm.createNotificationChannel(
          NotificationChannel(
            CHANNEL_ID,
            "Hotspot Multiplayer Server",
            NotificationManager.IMPORTANCE_LOW
          ).apply {
            description = "Keeps offline Hotspot Mafia games running while playing"
          }
        )
      }
    }
  }

  private fun buildNotification(): Notification {
    val openIntent = PendingIntent.getActivity(
      this,
      0,
      Intent(this, MainActivity::class.java).apply {
        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
      },
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

    val stopIntent = PendingIntent.getService(
      this,
      1,
      Intent(this, HotspotGameService::class.java).apply { action = ACTION_STOP },
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )

    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setContentTitle("MAFIA Hotspot Host Active")
      .setContentText("Players on your hotspot can join offline.")
      .setSmallIcon(R.mipmap.ic_launcher)
      .setContentIntent(openIntent)
      .setOngoing(true)
      .addAction(0, "Stop Server", stopIntent)
      .build()
  }
}
