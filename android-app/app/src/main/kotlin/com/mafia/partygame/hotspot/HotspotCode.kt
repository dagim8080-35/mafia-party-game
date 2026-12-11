package com.mafia.partygame.hotspot

import java.net.Inet4Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.Locale

data class HotspotTarget(
  val ip: String,
  val port: Int,
  val roomCode: String? = null,
)

object HotspotCode {
  const val DEFAULT_PORT = 8080

  @Volatile private var cachedHotspotIp: String? = null
  @Volatile private var cachedHotspotIpAtMs: Long = 0L
  private const val HOTSPOT_IP_CACHE_TTL_MS = 2000L

  fun isLoopbackOrPrivateIpv4(ip: String?): Boolean {
    if (ip.isNullOrBlank()) return false
    val parts = ip.trim().split('.')
    if (parts.size != 4) return false
    val octets = parts.mapNotNull { it.toIntOrNull() }
    if (octets.size != 4 || octets.any { it !in 0..255 }) return false
    val a = octets[0]
    val b = octets[1]
    return a == 127 ||
      a == 10 ||
      (a == 192 && b == 168) ||
      (a == 172 && b in 16..31)
  }

  fun encodeIpCode(ip: String, port: Int = DEFAULT_PORT): String? {
    val parts = ip.trim().split('.')
    if (parts.size != 4) return null
    var packed = 0L
    for (p in parts) {
      val octet = p.toLongOrNull() ?: return null
      if (octet !in 0L..255L) return null
      packed = (packed shl 8) or octet
    }
    val base = packed.toString(36).uppercase(Locale.US)
    return if (port == DEFAULT_PORT) base else "$base:${port.toString(36).uppercase(Locale.US)}"
  }

  fun decodeIpCode(rawCode: String): Pair<String, Int>? {
    val cleaned = rawCode.trim().uppercase(Locale.US)
    if (cleaned.isEmpty()) return null
    val colonIdx = cleaned.indexOf(':')
    val ipPart = if (colonIdx >= 0) cleaned.substring(0, colonIdx) else cleaned
    val portPart = if (colonIdx >= 0) cleaned.substring(colonIdx + 1) else null

    if (ipPart.length !in 1..8 || !ipPart.all { it in '0'..'9' || it in 'A'..'Z' }) {
      return null
    }
    val packed = ipPart.toLongOrNull(36) ?: return null
    if (packed < 0L || packed > 0xFFFFFFFFL) return null
    val ip = "${(packed ushr 24) and 0xFF}.${(packed ushr 16) and 0xFF}.${(packed ushr 8) and 0xFF}.${packed and 0xFF}"
    if (!isLoopbackOrPrivateIpv4(ip)) return null

    val port = if (portPart != null) {
      val p = portPart.toIntOrNull(36) ?: return null
      if (p !in 1..65535) return null
      p
    } else {
      DEFAULT_PORT
    }
    return ip to port
  }

  fun formatGroupCode(ip: String, port: Int = DEFAULT_PORT, roomCode: String? = null): String {
    val ipCode = encodeIpCode(ip, port) ?: return roomCode ?: ""
    return if (!roomCode.isNullOrBlank()) "$ipCode-${roomCode.trim().uppercase(Locale.US)}" else ipCode
  }

  fun parseTarget(rawInput: String): HotspotTarget? {
    val trimmed = rawInput.trim()
    if (trimmed.isEmpty()) return null

    // 1. URL form (e.g. from QR code: http://192.168.43.1:8080/?room=ABCDEF12)
    if (trimmed.startsWith("http://", ignoreCase = true) || trimmed.startsWith("ws://", ignoreCase = true)) {
      return try {
        val uri = java.net.URI(trimmed)
        val host = uri.host ?: return null
        if (!isLoopbackOrPrivateIpv4(host)) return null
        val port = if (uri.port in 1..65535) uri.port else DEFAULT_PORT
        var roomCode: String? = null
        val query = uri.rawQuery
        if (!query.isNullOrBlank()) {
          for (pair in query.split('&')) {
            val eq = pair.indexOf('=')
            val key = if (eq >= 0) pair.substring(0, eq) else pair
            val value = if (eq >= 0) pair.substring(eq + 1) else ""
            if (key.equals("room", ignoreCase = true)) {
              val cleanRoom = value.uppercase(Locale.US).replace(Regex("[^A-Z0-9]"), "")
              if (cleanRoom.length in 4..12) roomCode = cleanRoom
            }
          }
        }
        HotspotTarget(host, port, roomCode)
      } catch (_: Exception) {
        null
      }
    }

    // 2. Direct IP[:PORT] (with optional /?room= or -ROOM)
    val ipRegex = Regex("""^(\d{1,3}(?:\.\d{1,3}){3})(?::(\d{1,5}))?(?:[-/]([A-Za-z0-9]{4,12}))?$""")
    ipRegex.matchEntire(trimmed)?.let { m ->
      val ip = m.groupValues[1]
      if (!isLoopbackOrPrivateIpv4(ip)) return null
      val port = m.groupValues[2].takeIf { it.isNotEmpty() }?.toIntOrNull()?.takeIf { it in 1..65535 } ?: DEFAULT_PORT
      val room = m.groupValues[3].takeIf { it.isNotEmpty() }?.uppercase(Locale.US)
      return HotspotTarget(ip, port, room)
    }

    // 3. Group Code form: <IP_BASE36>[-<ROOMCODE>] or <IP_BASE36>:<PORT_BASE36>-<ROOMCODE>
    val upper = trimmed.uppercase(Locale.US).replace(" ", "")
    val dashIdx = upper.indexOf('-')
    if (dashIdx > 0) {
      val left = upper.substring(0, dashIdx)
      val right = upper.substring(dashIdx + 1).replace(Regex("[^A-Z0-9]"), "")
      val decoded = decodeIpCode(left) ?: return null
      val room = right.takeIf { it.length in 4..12 }
      return HotspotTarget(decoded.first, decoded.second, room)
    }

    // 4. Bare encoded IP code (5..8 chars) if it decodes cleanly to a private 192.168/10/172 IP
    decodeIpCode(upper)?.let { (ip, port) ->
      if (ip.startsWith("192.168.") || ip.startsWith("10.") || ip.startsWith("172.")) {
        return HotspotTarget(ip, port, null)
      }
    }

    return null
  }

  fun detectHotspotIpAddress(forceRefresh: Boolean = false): String? {
    val now = System.currentTimeMillis()
    val existing = cachedHotspotIp
    if (!forceRefresh && existing != null && (now - cachedHotspotIpAtMs) < HOTSPOT_IP_CACHE_TTL_MS) {
      return existing
    }
    val candidates = mutableListOf<Pair<Int, String>>()
    try {
      val interfaces = NetworkInterface.getNetworkInterfaces() ?: return null
      while (interfaces.hasMoreElements()) {
        val nif = interfaces.nextElement()
        if (!nif.isUp || nif.isLoopback) continue
        val name = nif.name.lowercase(Locale.US)
        val priority = when {
          name.contains("tun") ||
            name.contains("rmnet") ||
            name.contains("ccmni") ||
            name.contains("epdg") ||
            name.contains("iwlan") ||
            name.contains("clat") ||
            name.contains("dummy") ||
            name.contains("pdp") -> -10
          name.startsWith("ap") || name.contains("softap") || name.startsWith("swlan") || name.contains("tether") -> 120
          name.startsWith("wlan") -> 70
          name.startsWith("rndis") || name.startsWith("usb") -> 60
          name.startsWith("eth") -> 50
          else -> 20
        }
        if (priority < 0) continue

        val addrs = nif.inetAddresses
        while (addrs.hasMoreElements()) {
          val addr = addrs.nextElement()
          if (addr is Inet4Address && !addr.isLoopbackAddress) {
            val host = addr.hostAddress ?: continue
            if (isLoopbackOrPrivateIpv4(host)) {
              val apBonus = if (host.endsWith(".1")) 15 else 0
              candidates.add((priority + apBonus) to host)
            }
          }
        }
      }
    } catch (_: Exception) {
      // ignore enumeration errors
    }

    val best = candidates.maxByOrNull { it.first }?.second
    if (best != null) {
      cachedHotspotIp = best
      cachedHotspotIpAtMs = System.currentTimeMillis()
    }
    return best
  }

  fun listBroadcastAddresses(): List<InetAddress> {
    val out = linkedSetOf<InetAddress>()
    try {
      val interfaces = NetworkInterface.getNetworkInterfaces()
      while (interfaces != null && interfaces.hasMoreElements()) {
        val nif = interfaces.nextElement()
        if (!nif.isUp || nif.isLoopback) continue
        for (ifaceAddr in nif.interfaceAddresses) {
          val bcast = ifaceAddr.broadcast
          if (bcast is Inet4Address) {
            out.add(bcast)
          }
        }
      }
    } catch (_: Exception) {
      // ignore
    }
    try {
      out.add(InetAddress.getByName("255.255.255.255"))
    } catch (_: Exception) {
      // ignore
    }
    return out.toList()
  }
}
