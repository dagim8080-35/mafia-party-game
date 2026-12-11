package com.mafia.partygame.hotspot

import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.Collections
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Pure Socket RFC-6455 WebSocket client + LAN discovery helpers for Mafia.apk.
 * Strictly validates that targets are private RFC-1918 / loopback IPs (never public HTTP).
 */
class HotspotSocketClient(
  private val onConnected: () -> Unit,
  private val onDisconnected: (String) -> Unit,
  private val onMessage: (String) -> Unit,
  private val socketOpener: (String) -> Socket = { Socket() },
) {
  private val executor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "mafia-ws-client").apply { isDaemon = true }
  }
  private val sendExecutor = Executors.newSingleThreadExecutor { r ->
    Thread(r, "mafia-ws-send").apply { isDaemon = true }
  }

  @Volatile private var socket: Socket? = null
  @Volatile private var output: OutputStream? = null
  @Volatile private var active = false

  fun connect(hostIp: String, port: Int) {
    disconnect(silent = true)
    if (!HotspotCode.isLoopbackOrPrivateIpv4(hostIp) || port !in 1..65535) {
      onDisconnected("Invalid local hotspot address.")
      return
    }
    active = true
    executor.execute {
      try {
        val sock = if (hostIp == "127.0.0.1") Socket() else socketOpener(hostIp)
        sock.connect(InetSocketAddress(hostIp, port), 2200)
        sock.tcpNoDelay = true
        sock.soTimeout = 0
        socket = sock

        val out = sock.getOutputStream()
        val input = sock.getInputStream()
        val key = WebSocketCodec.randomClientKey()
        val req = (
          "GET /hotspot-ws HTTP/1.1\r\n" +
            "Host: $hostIp:$port\r\n" +
            "Upgrade: websocket\r\n" +
            "Connection: Upgrade\r\n" +
            "Sec-WebSocket-Key: $key\r\n" +
            "Sec-WebSocket-Version: 13\r\n\r\n"
          ).toByteArray(Charsets.US_ASCII)
        out.write(req)
        out.flush()

        val statusLine = readLine(input) ?: throw IllegalStateException("No response from hotspot host.")
        if (!statusLine.contains("101")) {
          throw IllegalStateException("Hotspot WebSocket handshake rejected: $statusLine")
        }
        val headers = linkedMapOf<String, String>()
        while (true) {
          val line = readLine(input) ?: break
          if (line.isEmpty()) break
          val idx = line.indexOf(':')
          if (idx > 0) {
            headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
          }
        }
        val expectedAccept = WebSocketCodec.computeAcceptKey(key)
        if (headers["sec-websocket-accept"] != expectedAccept) {
          throw IllegalStateException("Invalid hotspot WebSocket accept key.")
        }

        output = out
        onConnected()

        val accumulator = ByteArrayOutputStream()
        while (active && !sock.isClosed) {
          val frame = WebSocketCodec.readFrame(input, requireMasked = false) ?: break
          when (frame.opcode) {
            WebSocketCodec.OP_PING -> {
              WebSocketCodec.writeFrame(out, WebSocketCodec.OP_PONG, frame.payload, mask = true)
            }
            WebSocketCodec.OP_CLOSE -> {
              break
            }
            WebSocketCodec.OP_TEXT, WebSocketCodec.OP_CONTINUATION -> {
              accumulator.write(frame.payload)
              if (frame.fin) {
                val json = accumulator.toString("UTF-8")
                accumulator.reset()
                onMessage(json)
              }
            }
          }
        }
        if (active) {
          active = false
          onDisconnected("Disconnected from hotspot host.")
        }
      } catch (e: Exception) {
        if (active) {
          active = false
          onDisconnected(e.message ?: "Could not reach hotspot host.")
        }
      } finally {
        closeQuietly()
      }
    }
  }

  fun sendText(text: String) {
    val out = output ?: return
    if (!active) return
    sendExecutor.execute {
      try {
        WebSocketCodec.writeFrame(out, WebSocketCodec.OP_TEXT, text.toByteArray(Charsets.UTF_8), mask = true)
      } catch (_: Exception) {
        disconnect(silent = false)
      }
    }
  }

  fun disconnect(silent: Boolean = false) {
    val wasActive = active
    active = false
    val out = output
    if (out != null) {
      try {
        WebSocketCodec.writeFrame(out, WebSocketCodec.OP_CLOSE, ByteArray(0), mask = true)
      } catch (_: Exception) {}
    }
    closeQuietly()
    if (!silent && wasActive) {
      onDisconnected("Disconnected.")
    }
  }

  fun shutdown() {
    disconnect(silent = true)
    executor.shutdownNow()
    sendExecutor.shutdownNow()
  }

  private fun closeQuietly() {
    output = null
    try { socket?.close() } catch (_: Exception) {}
    socket = null
  }

  companion object {
    fun probeHotspotInfo(
      ip: String,
      port: Int = HotspotCode.DEFAULT_PORT,
      connectTimeoutMs: Int = 600,
      socketOpener: (String) -> Socket = { Socket() },
    ): JSONObject? {
      if (!HotspotCode.isLoopbackOrPrivateIpv4(ip) || port !in 1..65535) return null
      var sock: Socket? = null
      return try {
        sock = if (ip == "127.0.0.1") Socket() else socketOpener(ip)
        sock.connect(InetSocketAddress(ip, port), connectTimeoutMs)
        sock.soTimeout = 1500
        val out = sock.getOutputStream()
        out.write(
          ("GET /api/hotspot-info HTTP/1.1\r\nHost: $ip:$port\r\nConnection: close\r\n\r\n")
            .toByteArray(Charsets.US_ASCII)
        )
        out.flush()
        val input = sock.getInputStream()
        val status = readLine(input) ?: return null
        if (!status.contains("200")) return null
        var contentLength = -1
        while (true) {
          val line = readLine(input) ?: break
          if (line.isEmpty()) break
          val idx = line.indexOf(':')
          if (idx > 0 && line.substring(0, idx).trim().equals("content-length", ignoreCase = true)) {
            contentLength = line.substring(idx + 1).trim().toIntOrNull() ?: -1
          }
        }
        val bodyBytes = if (contentLength in 1..(1024 * 1024)) {
          val buf = ByteArray(contentLength)
          var read = 0
          while (read < contentLength) {
            val n = input.read(buf, read, contentLength - read)
            if (n < 0) break
            read += n
          }
          if (read == contentLength) buf else buf.copyOf(read)
        } else {
          input.readBytes()
        }
        val json = JSONObject(String(bodyBytes, Charsets.UTF_8))
        if (json.optBoolean("ok", false)) json else null
      } catch (_: Exception) {
        null
      } finally {
        try { sock?.close() } catch (_: Exception) {}
      }
    }

    fun discoverNearbyGames(
      candidateIps: List<String>,
      udpListenMs: Int = 750,
      udpPort: Int = HotspotLanServer.DISCOVERY_UDP_PORT,
      socketOpener: (String) -> Socket = { Socket() },
    ): JSONArray {
      val foundByKey = Collections.synchronizedMap(linkedMapOf<String, JSONObject>())

      // 1. Parallel direct TCP probes to likely gateway / hotspot IPs first (fast, ~450ms max)
      val uniqueCandidates = candidateIps.filter { HotspotCode.isLoopbackOrPrivateIpv4(it) }.distinct()
      if (uniqueCandidates.isNotEmpty()) {
        val pool = Executors.newFixedThreadPool(minOf(uniqueCandidates.size, 8))
        try {
          val tasks = uniqueCandidates.map { ip ->
            Callable {
              val info = probeHotspotInfo(ip, HotspotCode.DEFAULT_PORT, connectTimeoutMs = 450, socketOpener = socketOpener)
              if (info != null && info.has("roomCode") && !info.isNull("roomCode")) {
                val key = "${info.optString("hostIp", ip)}:${info.optInt("port", HotspotCode.DEFAULT_PORT)}"
                foundByKey[key] = info
              }
            }
          }
          pool.invokeAll(tasks, 1200, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
          // ignore interrupted batch
        } finally {
          pool.shutdownNow()
        }
      }

      // 2. Listen briefly for UDP discovery beacons on the hotspot LAN if needed
      if (foundByKey.isEmpty() && udpListenMs > 0) {
        var udp: DatagramSocket? = null
        try {
          udp = DatagramSocket(null).apply {
            reuseAddress = true
            bind(InetSocketAddress(udpPort))
            soTimeout = 300
          }
          val deadline = System.currentTimeMillis() + udpListenMs
          val buf = ByteArray(2048)
          while (System.currentTimeMillis() < deadline && foundByKey.isEmpty()) {
            try {
              val pkt = DatagramPacket(buf, buf.size)
              udp.receive(pkt)
              val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8)
              val obj = JSONObject(text)
              if (obj.optString("app") == "mafia-hotspot") {
                val senderIp = pkt.address?.hostAddress
                val hostIp = obj.optString("hostIp", senderIp ?: "")
                if (HotspotCode.isLoopbackOrPrivateIpv4(hostIp)) {
                  val port = obj.optInt("port", HotspotCode.DEFAULT_PORT)
                  val key = "$hostIp:$port"
                  foundByKey[key] = obj
                }
              }
            } catch (_: SocketTimeoutException) {
              // continue until deadline
            } catch (_: Exception) {
              break
            }
          }
        } catch (_: Exception) {
          // port might be busy if also hosting locally
        } finally {
          try { udp?.close() } catch (_: Exception) {}
        }
      }

      val arr = JSONArray()
      synchronized(foundByKey) {
        for (item in foundByKey.values) {
          arr.put(item)
        }
      }
      return arr
    }

    private fun readLine(input: InputStream): String? {
      val buf = ByteArrayOutputStream()
      while (true) {
        val b = input.read()
        if (b < 0) return if (buf.size() == 0) null else buf.toString("US-ASCII")
        if (b == '\n'.code) break
        if (b != '\r'.code) buf.write(b)
      }
      return buf.toString("US-ASCII")
    }
  }
}
