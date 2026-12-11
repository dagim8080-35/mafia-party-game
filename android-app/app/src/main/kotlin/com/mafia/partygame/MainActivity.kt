package com.mafia.partygame

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.view.ViewGroup
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import com.mafia.partygame.hotspot.HotspotCode
import com.mafia.partygame.hotspot.HotspotGameService
import com.mafia.partygame.hotspot.HotspotSocketClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.Socket
import java.util.Locale
import java.util.concurrent.Executors

class MainActivity : ComponentActivity() {

  private lateinit var webView: WebView
  private val bgExecutor = Executors.newCachedThreadPool { r ->
    Thread(r, "mafia-bridge-bg").apply { isDaemon = true }
  }

  private val hotspotClient = HotspotSocketClient(
    onConnected = {
      dispatchJs("try{window.__onHotspotEvent&&window.__onHotspotEvent('connected',{});}catch(e){}")
    },
    onDisconnected = { reason ->
      dispatchJs(
        "try{window.__onHotspotEvent&&window.__onHotspotEvent('disconnected',{reason:${JSONObject.quote(reason)}});}catch(e){}"
      )
    },
    onMessage = { rawJson ->
      dispatchJs("try{window.__onHotspotMessage&&window.__onHotspotMessage(${JSONObject.quote(rawJson)});}catch(e){}")
    },
    socketOpener = ::openHotspotSocket,
  )

  private val qrScanLauncher = registerForActivityResult(ScanContract()) { result ->
    val contents = result.contents?.trim() ?: ""
    if (contents.isNotEmpty()) {
      dispatchJs(
        "try{window.__onHotspotQrScanned&&window.__onHotspotQrScanned(${JSONObject.quote(contents)});}catch(e){}"
      )
    } else {
      dispatchJs("try{window.__onHotspotQrScanned&&window.__onHotspotQrScanned('');}catch(e){}")
    }
  }

  private val cameraPermissionLauncher = registerForActivityResult(
    ActivityResultContracts.RequestPermission()
  ) { granted ->
    if (granted) {
      launchQrScanner()
    } else {
      dispatchJs(
        "try{window.__onHotspotEvent&&window.__onHotspotEvent('qrError',{error:'Camera permission is required to scan a QR code.'});}catch(e){}"
      )
    }
  }

  @SuppressLint("SetJavaScriptEnabled")
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    enableEdgeToEdge(
      statusBarStyle = SystemBarStyle.dark(Color.parseColor("#09090D")),
      navigationBarStyle = SystemBarStyle.dark(Color.parseColor("#09090D"))
    )

    val container = FrameLayout(this).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT
      )
      setBackgroundColor(Color.parseColor("#09090D"))
    }

    webView = WebView(this).apply {
      layoutParams = FrameLayout.LayoutParams(
        FrameLayout.LayoutParams.MATCH_PARENT,
        FrameLayout.LayoutParams.MATCH_PARENT
      )
      setBackgroundColor(Color.parseColor("#09090D"))
      setInitialScale(0)
      overScrollMode = WebView.OVER_SCROLL_NEVER

      settings.apply {
        javaScriptEnabled = true
        domStorageEnabled = true
        useWideViewPort = true
        loadWithOverviewMode = true
        setSupportZoom(false)
        builtInZoomControls = false
        displayZoomControls = false
        mediaPlaybackRequiresUserGesture = false
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        allowFileAccess = false
        allowContentAccess = false
      }

      addJavascriptInterface(MafiaHotspotBridge(), "MafiaHotspot")

      webViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(
          view: WebView,
          request: WebResourceRequest
        ): WebResourceResponse? {
          val url = request.url
          if (url.host != APP_HOST) {
            return super.shouldInterceptRequest(view, request)
          }

          val rawPath = (url.path ?: "/").trimStart('/')
          val assetPath = when {
            rawPath.isEmpty() || rawPath.equals("M", ignoreCase = true) || !rawPath.contains('.') -> "web/index.html"
            else -> "web/$rawPath"
          }

          return try {
            val stream = assets.open(assetPath)
            val mime = guessMimeType(assetPath)
            val encoding = if (mime.startsWith("text/") || mime == "application/javascript" || mime == "application/json") "UTF-8" else null
            WebResourceResponse(mime, encoding, stream)
          } catch (_: IOException) {
            try {
              WebResourceResponse("text/html", "UTF-8", assets.open("web/index.html"))
            } catch (_: IOException) {
              null
            }
          }
        }
      }
    }

    container.addView(webView)

    ViewCompat.setOnApplyWindowInsetsListener(container) { v, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }

    setContentView(container)

    onBackPressedDispatcher.addCallback(
      this,
      object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
          if (webView.canGoBack()) {
            webView.goBack()
          } else {
            pauseWebAudio()
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
          }
        }
      }
    )

    if (savedInstanceState != null) {
      webView.restoreState(savedInstanceState)
    } else {
      webView.loadUrl("https://$APP_HOST/M")
    }
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    webView.saveState(outState)
  }

  override fun onUserLeaveHint() {
    pauseWebAudio()
    super.onUserLeaveHint()
  }

  override fun onPause() {
    pauseWebAudio()
    webView.onPause()
    super.onPause()
  }

  override fun onStop() {
    pauseWebAudio()
    super.onStop()
  }

  override fun onResume() {
    super.onResume()
    webView.onResume()
    resumeWebAudio()
  }

  override fun onDestroy() {
    pauseWebAudio()
    hotspotClient.shutdown()
    bgExecutor.shutdownNow()
    webView.stopLoading()
    webView.loadUrl("about:blank")
    webView.destroy()
    super.onDestroy()
  }

  private fun dispatchJs(script: String) {
    if (!::webView.isInitialized) return
    webView.post {
      try {
        webView.evaluateJavascript(script, null)
      } catch (_: Exception) {
        // ignore if destroyed
      }
    }
  }

  private fun launchQrScanner() {
    val options = ScanOptions().apply {
      setDesiredBarcodeFormats(ScanOptions.QR_CODE)
      setPrompt("Scan the Host phone's Mafia QR code")
      setBeepEnabled(false)
      setOrientationLocked(false)
    }
    qrScanLauncher.launch(options)
  }

  @Suppress("DEPRECATION")
  private fun findWifiNetworks(): List<Network> {
    return try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return emptyList()
      cm.allNetworks.filter { net ->
        cm.getNetworkCapabilities(net)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
      }
    } catch (_: Exception) {
      emptyList()
    }
  }

  private fun openHotspotSocket(targetIp: String): Socket {
    if (targetIp == "127.0.0.1") return Socket()
    for (net in findWifiNetworks()) {
      try {
        return net.socketFactory.createSocket()
      } catch (_: Exception) {
        // try next Wi-Fi network or plain Socket fallback
      }
    }
    return Socket()
  }

  private fun collectCandidateHotspotIps(): List<String> {
    val out = linkedSetOf<String>()
    try {
      val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
      val nets = findWifiNetworks() + listOfNotNull(cm?.activeNetwork)
      for (net in nets.distinct()) {
        val props = cm?.getLinkProperties(net)
        props?.routes?.forEach { route ->
          val gw = route.gateway
          if (gw is Inet4Address) {
            val ip = gw.hostAddress
            if (HotspotCode.isLoopbackOrPrivateIpv4(ip)) out.add(ip!!)
          }
        }
        props?.linkAddresses?.forEach { la ->
          val addr = la.address
          if (addr is Inet4Address && !addr.isLoopbackAddress) {
            val host = addr.hostAddress ?: return@forEach
            if (HotspotCode.isLoopbackOrPrivateIpv4(host)) {
              val dot = host.lastIndexOf('.')
              if (dot > 0) out.add(host.substring(0, dot) + ".1")
            }
          }
        }
      }
    } catch (_: Exception) {}

    try {
      val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
      @Suppress("DEPRECATION")
      val gwInt = wm?.dhcpInfo?.gateway ?: 0
      if (gwInt != 0) {
        val gwIp = String.format(
          Locale.US,
          "%d.%d.%d.%d",
          gwInt and 0xFF,
          (gwInt ushr 8) and 0xFF,
          (gwInt ushr 16) and 0xFF,
          (gwInt ushr 24) and 0xFF
        )
        if (HotspotCode.isLoopbackOrPrivateIpv4(gwIp)) out.add(gwIp)
      }
    } catch (_: Exception) {}

    // Also infer .1 gateway from local Wi-Fi interfaces
    try {
      val nifs = NetworkInterface.getNetworkInterfaces()
      while (nifs != null && nifs.hasMoreElements()) {
        val nif = nifs.nextElement()
        if (!nif.isUp || nif.isLoopback) continue
        val nName = nif.name.lowercase(Locale.US)
        if (nName.contains("rmnet") || nName.contains("ccmni") || nName.contains("tun") || nName.contains("iwlan")) continue
        val addrs = nif.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement()
          if (addr is Inet4Address && !addr.isLoopbackAddress) {
            val host = addr.hostAddress ?: continue
            if (HotspotCode.isLoopbackOrPrivateIpv4(host)) {
              val dot = host.lastIndexOf('.')
              if (dot > 0) out.add(host.substring(0, dot) + ".1")
            }
          }
        }
      }
    } catch (_: Exception) {}

    // Common hotspot default gateways
    out.add("192.168.43.1")
    out.add("192.168.49.1")
    out.add("192.168.137.1")
    if (HotspotGameService.isRunning()) {
      out.add("127.0.0.1")
    }
    return out.toList()
  }

  private inner class MafiaHotspotBridge {
    @JavascriptInterface
    fun isAvailable(): Boolean = true

    @JavascriptInterface
    fun startHost(): String {
      return try {
        HotspotGameService.startBlocking(this@MainActivity).toString()
      } catch (e: Exception) {
        JSONObject().put("ok", false).put("error", e.message ?: "Failed to start hotspot host.").toString()
      }
    }

    @JavascriptInterface
    fun stopHost() {
      HotspotGameService.stop(this@MainActivity)
    }

    @JavascriptInterface
    fun getHostStatus(): String = HotspotGameService.getStatusJson().toString()

    @JavascriptInterface
    fun discoverGamesAsync() {
      bgExecutor.execute {
        val list: JSONArray = HotspotSocketClient.discoverNearbyGames(
          candidateIps = collectCandidateHotspotIps(),
          socketOpener = ::openHotspotSocket,
        )
        dispatchJs(
          "try{window.__onHotspotGames&&window.__onHotspotGames(${JSONObject.quote(list.toString())});}catch(e){}"
        )
      }
    }

    @JavascriptInterface
    fun resolveTargetAsync(rawInput: String) {
      bgExecutor.execute {
        val parsed = HotspotCode.parseTarget(rawInput)
        val result = if (parsed != null) {
          val directInfo = HotspotSocketClient.probeHotspotInfo(
            ip = parsed.ip,
            port = parsed.port,
            connectTimeoutMs = 450,
            socketOpener = ::openHotspotSocket,
          )
          if (directInfo != null) {
            val effectiveRoom = parsed.roomCode ?: directInfo.optString("roomCode", "").takeIf { it.isNotEmpty() }
            JSONObject()
              .put("ok", true)
              .put("ip", parsed.ip)
              .put("port", parsed.port)
              .put("roomCode", effectiveRoom ?: "")
          } else {
            // Host QR may have listed an alternate local interface; check actual hotspot gateway IPs in parallel
            val nearby = HotspotSocketClient.discoverNearbyGames(
              candidateIps = collectCandidateHotspotIps(),
              udpListenMs = 600,
              socketOpener = ::openHotspotSocket,
            )
            var matched: JSONObject? = null
            val wantedRoom = parsed.roomCode ?: ""
            for (i in 0 until nearby.length()) {
              val item = nearby.optJSONObject(i) ?: continue
              val rc = item.optString("roomCode", "")
              if (wantedRoom.isEmpty() || rc.equals(wantedRoom, ignoreCase = true)) {
                matched = JSONObject()
                  .put("ok", true)
                  .put("ip", item.getString("hostIp"))
                  .put("port", item.optInt("port", parsed.port))
                  .put("roomCode", rc.ifEmpty { wantedRoom })
                break
              }
            }
            matched ?: JSONObject()
              .put("ok", true)
              .put("ip", parsed.ip)
              .put("port", parsed.port)
              .put("roomCode", wantedRoom)
          }
        } else {
          // Try matching a bare room code against nearby discovered hotspot hosts
          val cleanRoom = rawInput.trim().uppercase(Locale.US).replace(Regex("[^A-Z0-9]"), "")
          val nearby = HotspotSocketClient.discoverNearbyGames(
            candidateIps = collectCandidateHotspotIps(),
            udpListenMs = 700,
            socketOpener = ::openHotspotSocket,
          )
          var matched: JSONObject? = null
          for (i in 0 until nearby.length()) {
            val item = nearby.optJSONObject(i) ?: continue
            val rc = item.optString("roomCode", "")
            if (cleanRoom.isEmpty() || rc.equals(cleanRoom, ignoreCase = true)) {
              matched = JSONObject()
                .put("ok", true)
                .put("ip", item.getString("hostIp"))
                .put("port", item.optInt("port", HotspotCode.DEFAULT_PORT))
                .put("roomCode", rc)
              break
            }
          }
          matched ?: JSONObject()
            .put("ok", false)
            .put("error", "Could not find a hotspot host for \"$rawInput\". Connect to the host's hotspot Wi-Fi and enter their Group Code or scan their QR code.")
        }
        dispatchJs(
          "try{window.__onHotspotTargetResolved&&window.__onHotspotTargetResolved(${JSONObject.quote(result.toString())});}catch(e){}"
        )
      }
    }

    @JavascriptInterface
    fun scanQrCode() {
      runOnUiThread {
        val perm = Manifest.permission.CAMERA
        if (ContextCompat.checkSelfPermission(this@MainActivity, perm) == PackageManager.PERMISSION_GRANTED) {
          launchQrScanner()
        } else {
          cameraPermissionLauncher.launch(perm)
        }
      }
    }

    @JavascriptInterface
    fun connect(hostIp: String, port: Int) {
      hotspotClient.connect(hostIp, port)
    }

    @JavascriptInterface
    fun send(jsonStr: String) {
      hotspotClient.sendText(jsonStr)
    }

    @JavascriptInterface
    fun disconnect() {
      hotspotClient.disconnect(silent = true)
    }
  }

  private fun pauseWebAudio() {
    if (!::webView.isInitialized) return
    webView.evaluateJavascript(
      "try{if(window.__mafiaAppLifecycle){window.__mafiaAppLifecycle.pause();}document.querySelectorAll('audio,video').forEach(function(m){m.pause();});}catch(e){}",
      null
    )
  }

  private fun resumeWebAudio() {
    if (!::webView.isInitialized) return
    webView.evaluateJavascript(
      "try{if(window.__mafiaAppLifecycle){window.__mafiaAppLifecycle.resume();}}catch(e){}",
      null
    )
  }

  private fun guessMimeType(path: String): String =
    when (path.substringAfterLast('.', "").lowercase()) {
      "html" -> "text/html"
      "js", "mjs" -> "application/javascript"
      "css" -> "text/css"
      "json" -> "application/json"
      "svg" -> "image/svg+xml"
      "png" -> "image/png"
      "jpg", "jpeg" -> "image/jpeg"
      "webp" -> "image/webp"
      "m4a" -> "audio/mp4"
      "mp3" -> "audio/mpeg"
      "ogg" -> "audio/ogg"
      "wav" -> "audio/wav"
      "woff2" -> "font/woff2"
      else -> "application/octet-stream"
    }

  companion object {
    private const val APP_HOST = "appassets.androidplatform.net"
  }
}
