package com.mafia.partygame

import android.annotation.SuppressLint
import android.graphics.Color
import android.os.Bundle
import android.view.ViewGroup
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
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import java.io.IOException

class MainActivity : ComponentActivity() {

  private lateinit var webView: WebView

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
    webView.stopLoading()
    webView.loadUrl("about:blank")
    webView.destroy()
    super.onDestroy()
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
