package com.mafia.partygame.hotspot

import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketException
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

data class StaticAssetResult(
  val bytes: ByteArray,
  val contentType: String,
)

/**
 * Embedded HTTP/1.1 + RFC-6455 WebSocket + UDP discovery beacon server for offline Personal Hotspot games.
 */
class HotspotLanServer(
  private val port: Int = HotspotCode.DEFAULT_PORT,
  private val udpPort: Int = DISCOVERY_UDP_PORT,
  private val assetLoader: (String) -> StaticAssetResult?,
) {
  companion object {
    const val DISCOVERY_UDP_PORT = 41234
    private const val PRIVACY_HTML = """<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Privacy Policy — MAFIA (Hotspot Mode)</title>
  <style>
    body{margin:0;padding:32px 20px;background:#09090d;color:#f3f4f6;font-family:system-ui,-apple-system,sans-serif;line-height:1.6}
    main{max-width:680px;margin:0 auto;background:#13131b;border:1px solid #262636;border-radius:14px;padding:24px}
    h1{margin-top:0;color:#fda4af}
    a{color:#7dd3fc}
  </style>
</head>
<body>
  <main>
    <h1>MAFIA — Privacy Policy</h1>
    <p>Hotspot Multiplayer runs completely offline on your local Personal Hotspot network with zero analytics and zero data sent to remote servers.</p>
    <p><a href="/">Back to MAFIA</a></p>
  </main>
</body>
</html>"""
  }

  private val clientSeq = AtomicInteger(1)
  private val wsOutputs = ConcurrentHashMap<String, OutputStream>()
  private val sockets = ConcurrentHashMap<String, Socket>()
  private val workerPool = Executors.newCachedThreadPool { r ->
    Thread(r, "mafia-hotspot-client").apply { isDaemon = true }
  }
  private val beaconScheduler = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "mafia-hotspot-beacon").apply { isDaemon = true }
  }

  private lateinit var engine: HotspotGameEngine
  @Volatile private var serverSocket: ServerSocket? = null
  @Volatile private var acceptThread: Thread? = null
  @Volatile private var beaconTask: ScheduledFuture<*>? = null
  @Volatile private var udpSocket: DatagramSocket? = null
  @Volatile private var running = false
  @Volatile var boundPort: Int = port
    private set

  fun start(): Int {
    if (running) return boundPort

    engine = HotspotGameEngine { outbound ->
      sendOutbound(outbound)
    }

    val ss = try {
      ServerSocket(port).also { it.reuseAddress = true }
    } catch (_: Exception) {
      ServerSocket(0).also { it.reuseAddress = true }
    }
    serverSocket = ss
    boundPort = ss.localPort
    running = true

    acceptThread = Thread({
      while (running) {
        try {
          val sock = ss.accept()
          sock.tcpNoDelay = true
          workerPool.execute { handleClientSocket(sock) }
        } catch (_: SocketException) {
          break
        } catch (_: Exception) {
          if (!running) break
        }
      }
    }, "mafia-hotspot-accept").apply {
      isDaemon = true
      start()
    }

    startDiscoveryBeacon()
    return boundPort
  }

  fun stop() {
    running = false
    beaconTask?.cancel(false)
    beaconTask = null
    try { udpSocket?.close() } catch (_: Exception) {}
    udpSocket = null
    try { serverSocket?.close() } catch (_: Exception) {}
    serverSocket = null
    for (s in sockets.values) {
      try { s.close() } catch (_: Exception) {}
    }
    sockets.clear()
    wsOutputs.clear()
    if (::engine.isInitialized) {
      engine.shutdown()
    }
    beaconScheduler.shutdownNow()
    workerPool.shutdownNow()
  }

  fun getInfoJson(requestHostHeader: String? = null): JSONObject {
    val detectedIp = HotspotCode.detectHotspotIpAddress()
      ?: requestHostHeader?.substringBefore(':')?.takeIf { HotspotCode.isLoopbackOrPrivateIpv4(it) }
      ?: "192.168.43.1"
    val summary = if (::engine.isInitialized) engine.getActiveRoomSummary() else null
    val roomCode = summary?.optString("roomCode", "")?.takeIf { it.isNotEmpty() }
    val groupCode = HotspotCode.formatGroupCode(detectedIp, boundPort, roomCode)
    val joinUrl = if (roomCode != null) {
      "http://$detectedIp:$boundPort/?room=$roomCode"
    } else {
      "http://$detectedIp:$boundPort/"
    }

    return JSONObject()
      .put("ok", true)
      .put("mode", "hotspot")
      .put("hostIp", detectedIp)
      .put("port", boundPort)
      .put("hotspotCode", groupCode)
      .put("ipCode", HotspotCode.encodeIpCode(detectedIp, boundPort) ?: "")
      .put("joinUrl", joinUrl)
      .put("roomCode", roomCode ?: JSONObject.NULL)
      .put("hostName", summary?.optString("hostName", "Host") ?: JSONObject.NULL)
      .put("phase", summary?.optString("phase", "") ?: JSONObject.NULL)
      .put("playerCount", summary?.optInt("playerCount", 0) ?: 0)
      .put("maxPlayers", MafiaConstants.MAX_PLAYERS)
  }

  private fun startDiscoveryBeacon() {
    if (udpPort <= 0) return
    try {
      udpSocket = DatagramSocket().apply { broadcast = true }
    } catch (_: Exception) {
      udpSocket = null
      return
    }
    beaconTask = beaconScheduler.scheduleWithFixedDelay({
      if (!running) return@scheduleWithFixedDelay
      try {
        val summary = engine.getActiveRoomSummary() ?: return@scheduleWithFixedDelay
        val hostIp = HotspotCode.detectHotspotIpAddress() ?: return@scheduleWithFixedDelay
        val roomCode = summary.optString("roomCode", "")
        val payload = JSONObject()
          .put("app", "mafia-hotspot")
          .put("hostIp", hostIp)
          .put("port", boundPort)
          .put("hotspotCode", HotspotCode.formatGroupCode(hostIp, boundPort, roomCode))
          .put("roomCode", roomCode)
          .put("hostName", summary.optString("hostName", "Host"))
          .put("phase", summary.optString("phase", "lobby"))
          .put("playerCount", summary.optInt("playerCount", 0))
          .put("maxPlayers", MafiaConstants.MAX_PLAYERS)
          .toString()
          .toByteArray(Charsets.UTF_8)

        val sock = udpSocket ?: return@scheduleWithFixedDelay
        for (addr: InetAddress in HotspotCode.listBroadcastAddresses()) {
          try {
            sock.send(DatagramPacket(payload, payload.size, addr, udpPort))
          } catch (_: Exception) {
            // ignore individual interface broadcast errors
          }
        }
      } catch (_: Exception) {
        // ignore beacon cycle error
      }
    }, 300, 1500, TimeUnit.MILLISECONDS)
  }

  private fun handleClientSocket(sock: Socket) {
    val connId = "hs_${clientSeq.getAndIncrement()}"
    try {
      val input = sock.getInputStream()
      val out = sock.getOutputStream()
      val requestLine = readHttpLine(input) ?: run {
        sock.close()
        return
      }
      val parts = requestLine.split(' ')
      if (parts.size < 2) {
        sock.close()
        return
      }
      val method = parts[0].uppercase(Locale.US)
      val rawTarget = parts[1]
      val pathOnly = rawTarget.substringBefore('?')

      val headers = linkedMapOf<String, String>()
      while (true) {
        val line = readHttpLine(input) ?: break
        if (line.isEmpty()) break
        val idx = line.indexOf(':')
        if (idx > 0) {
          headers[line.substring(0, idx).trim().lowercase(Locale.US)] =
            line.substring(idx + 1).trim()
        }
      }

      if (pathOnly == "/hotspot-ws" &&
        headers["upgrade"]?.equals("websocket", ignoreCase = true) == true
      ) {
        val wsKey = headers["sec-websocket-key"]
        if (wsKey.isNullOrBlank()) {
          writeHttpResponse(out, 400, "Bad Request", "text/plain; charset=utf-8", "Missing WebSocket key".toByteArray())
          sock.close()
          return
        }
        val accept = WebSocketCodec.computeAcceptKey(wsKey)
        val handshake = (
          "HTTP/1.1 101 Switching Protocols\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Accept: $accept\r\n\r\n"
          ).toByteArray(Charsets.US_ASCII)
        synchronized(out) {
          out.write(handshake)
          out.flush()
        }
        sockets[connId] = sock
        wsOutputs[connId] = out
        runWebSocketLoop(connId, sock, input, out)
        return
      }

      if (method != "GET" && method != "HEAD") {
        writeHttpResponse(out, 405, "Method Not Allowed", "application/json", """{"ok":false,"error":"Method not allowed."}""".toByteArray())
        sock.close()
        return
      }

      when (pathOnly) {
        "/api/health" -> {
          val body = JSONObject()
            .put("ok", true)
            .put("accessRequired", false)
            .put("mode", "hotspot")
            .toString()
            .toByteArray(Charsets.UTF_8)
          writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", body, headOnly = method == "HEAD")
        }
        "/api/hotspot-info" -> {
          val body = getInfoJson(headers["host"]).toString().toByteArray(Charsets.UTF_8)
          writeHttpResponse(out, 200, "OK", "application/json; charset=utf-8", body, headOnly = method == "HEAD")
        }
        "/privacy" -> {
          writeHttpResponse(out, 200, "OK", "text/html; charset=utf-8", PRIVACY_HTML.toByteArray(Charsets.UTF_8), headOnly = method == "HEAD")
        }
        else -> {
          if (pathOnly.startsWith("/socket.io") || pathOnly.startsWith("/api/")) {
            writeHttpResponse(
              out,
              404,
              "Not Found",
              "application/json; charset=utf-8",
              """{"ok":false,"error":"Not found on hotspot server."}""".toByteArray(Charsets.UTF_8),
              headOnly = method == "HEAD",
            )
            sock.close()
            return
          }
          val cleanPath = pathOnly.trimStart('/').replace("..", "")
          val assetPath = when {
            cleanPath.isEmpty() || cleanPath.equals("M", ignoreCase = true) || !cleanPath.contains('.') -> "web/index.html"
            else -> "web/$cleanPath"
          }
          val asset = assetLoader(assetPath) ?: assetLoader("web/index.html")
          if (asset == null) {
            writeHttpResponse(out, 404, "Not Found", "text/plain", "Not Found".toByteArray())
          } else {
            val rangeHeader = headers["range"]
            if (rangeHeader != null && rangeHeader.startsWith("bytes=") && asset.bytes.isNotEmpty()) {
              val spec = rangeHeader.removePrefix("bytes=").split('-')
              val start = spec.getOrNull(0)?.toIntOrNull()?.coerceIn(0, asset.bytes.lastIndex) ?: 0
              val end = spec.getOrNull(1)?.toIntOrNull()?.coerceIn(start, asset.bytes.lastIndex) ?: asset.bytes.lastIndex
              val slice = asset.bytes.copyOfRange(start, end + 1)
              val extraHeaders = mapOf(
                "Accept-Ranges" to "bytes",
                "Content-Range" to "bytes $start-$end/${asset.bytes.size}",
              )
              writeHttpResponse(out, 206, "Partial Content", asset.contentType, slice, extraHeaders, headOnly = method == "HEAD")
            } else {
              writeHttpResponse(out, 200, "OK", asset.contentType, asset.bytes, mapOf("Accept-Ranges" to "bytes"), headOnly = method == "HEAD")
            }
          }
        }
      }
      sock.close()
    } catch (_: Exception) {
      try { sock.close() } catch (_: Exception) {}
    } finally {
      if (wsOutputs.remove(connId) != null) {
        sockets.remove(connId)
        val outbound = engine.onDisconnect(connId)
        if (outbound.isNotEmpty()) sendOutbound(outbound)
      }
    }
  }

  private fun runWebSocketLoop(
    connId: String,
    sock: Socket,
    input: InputStream,
    out: OutputStream,
  ) {
    sock.soTimeout = 0
    val textAccumulator = ByteArrayOutputStream()
    while (running && !sock.isClosed) {
      val frame = WebSocketCodec.readFrame(input, requireMasked = true) ?: break
      when (frame.opcode) {
        WebSocketCodec.OP_PING -> {
          WebSocketCodec.writeFrame(out, WebSocketCodec.OP_PONG, frame.payload, mask = false)
        }
        WebSocketCodec.OP_CLOSE -> {
          WebSocketCodec.writeFrame(out, WebSocketCodec.OP_CLOSE, ByteArray(0), mask = false)
          break
        }
        WebSocketCodec.OP_TEXT, WebSocketCodec.OP_CONTINUATION -> {
          textAccumulator.write(frame.payload)
          if (frame.fin) {
            val raw = textAccumulator.toString("UTF-8")
            textAccumulator.reset()
            handleIncomingJson(connId, out, raw)
          }
        }
      }
    }
  }

  private fun handleIncomingJson(connId: String, out: OutputStream, rawJson: String) {
    val msg = try {
      JSONObject(rawJson)
    } catch (_: Exception) {
      return
    }
    val reqId = if (msg.has("id") && !msg.isNull("id")) msg.optLong("id", -1L) else -1L
    val event = msg.optString("event", "")
    val payload = msg.optJSONObject("payload")

    val result = engine.handleAction(connId, event, payload)
    if (reqId >= 0) {
      val ackEnvelope = JSONObject()
        .put("type", "ack")
        .put("id", reqId)
        .put("res", result.ack)
        .toString()
        .toByteArray(Charsets.UTF_8)
      try {
        WebSocketCodec.writeFrame(out, WebSocketCodec.OP_TEXT, ackEnvelope, mask = false)
      } catch (_: Exception) {
        // connection closed
      }
    }
    if (result.outbound.isNotEmpty()) {
      sendOutbound(result.outbound)
    }
  }

  private fun sendOutbound(outbound: List<OutboundEvent>) {
    for (ev in outbound) {
      val out = wsOutputs[ev.connectionId] ?: continue
      val frameJson = JSONObject()
        .put("type", "event")
        .put("event", ev.event)
        .put("payload", ev.payload)
        .toString()
        .toByteArray(Charsets.UTF_8)
      try {
        WebSocketCodec.writeFrame(out, WebSocketCodec.OP_TEXT, frameJson, mask = false)
      } catch (_: Exception) {
        wsOutputs.remove(ev.connectionId)
      }
    }
  }

  private fun writeHttpResponse(
    out: OutputStream,
    status: Int,
    reason: String,
    contentType: String,
    body: ByteArray,
    extraHeaders: Map<String, String> = emptyMap(),
    headOnly: Boolean = false,
  ) {
    val sb = StringBuilder()
    sb.append("HTTP/1.1 ").append(status).append(' ').append(reason).append("\r\n")
    sb.append("Content-Type: ").append(contentType).append("\r\n")
    sb.append("Content-Length: ").append(body.size).append("\r\n")
    sb.append("Cache-Control: no-store\r\n")
    sb.append("X-Content-Type-Options: nosniff\r\n")
    sb.append("Access-Control-Allow-Origin: *\r\n")
    sb.append("Connection: close\r\n")
    for ((k, v) in extraHeaders) {
      sb.append(k).append(": ").append(v).append("\r\n")
    }
    sb.append("\r\n")
    out.write(sb.toString().toByteArray(Charsets.US_ASCII))
    if (!headOnly && body.isNotEmpty()) {
      out.write(body)
    }
    out.flush()
  }

  private fun readHttpLine(input: InputStream): String? {
    val buf = ByteArrayOutputStream()
    while (true) {
      val b = input.read()
      if (b < 0) {
        return if (buf.size() == 0) null else buf.toString("US-ASCII")
      }
      if (b == '\n'.code) break
      if (b != '\r'.code) buf.write(b)
    }
    return buf.toString("US-ASCII")
  }
}
