package com.mafia.partygame.hotspot

import java.io.EOFException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.security.SecureRandom

data class WsFrame(
  val fin: Boolean,
  val opcode: Int,
  val payload: ByteArray,
)

object WebSocketCodec {
  const val OP_CONTINUATION = 0x0
  const val OP_TEXT = 0x1
  const val OP_BINARY = 0x2
  const val OP_CLOSE = 0x8
  const val OP_PING = 0x9
  const val OP_PONG = 0xA

  private const val WS_MAGIC = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
  private const val MAX_FRAME_BYTES = 1024 * 1024 // 1 MB safety limit
  private val rng = SecureRandom()

  fun computeAcceptKey(clientKey: String): String {
    val digest = MessageDigest.getInstance("SHA-1")
    val hash = digest.digest((clientKey.trim() + WS_MAGIC).toByteArray(Charsets.US_ASCII))
    return encodeBase64(hash)
  }

  fun randomClientKey(): String {
    val bytes = ByteArray(16)
    rng.nextBytes(bytes)
    return encodeBase64(bytes)
  }

  fun encodeBase64(data: ByteArray, urlSafe: Boolean = false, padding: Boolean = true): String {
    val alphabet = if (urlSafe) {
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
    } else {
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
    }
    val out = StringBuilder(((data.size + 2) / 3) * 4)
    var i = 0
    while (i < data.size) {
      val b0 = data[i].toInt() and 0xFF
      val hasB1 = i + 1 < data.size
      val hasB2 = i + 2 < data.size
      val b1 = if (hasB1) data[i + 1].toInt() and 0xFF else 0
      val b2 = if (hasB2) data[i + 2].toInt() and 0xFF else 0
      val triple = (b0 shl 16) or (b1 shl 8) or b2
      out.append(alphabet[(triple ushr 18) and 0x3F])
      out.append(alphabet[(triple ushr 12) and 0x3F])
      if (hasB1) out.append(alphabet[(triple ushr 6) and 0x3F]) else if (padding) out.append('=')
      if (hasB2) out.append(alphabet[triple and 0x3F]) else if (padding) out.append('=')
      i += 3
    }
    return out.toString()
  }

  fun readFrame(input: InputStream, requireMasked: Boolean): WsFrame? {
    val b1 = input.read()
    if (b1 < 0) return null
    val b2 = input.read()
    if (b2 < 0) throw EOFException("Unexpected EOF in WebSocket header")

    val fin = (b1 and 0x80) != 0
    val opcode = b1 and 0x0F
    val masked = (b2 and 0x80) != 0
    if (requireMasked && !masked) {
      throw IllegalStateException("Client WebSocket frames must be masked")
    }

    var len = (b2 and 0x7F).toLong()
    if (len == 126L) {
      val ext = readFully(input, 2)
      len = (((ext[0].toInt() and 0xFF) shl 8) or (ext[1].toInt() and 0xFF)).toLong()
    } else if (len == 127L) {
      val ext = readFully(input, 8)
      var v = 0L
      for (i in 0 until 8) {
        v = (v shl 8) or (ext[i].toInt() and 0xFF).toLong()
      }
      len = v
    }

    if (len < 0 || len > MAX_FRAME_BYTES) {
      throw IllegalStateException("WebSocket frame too large: $len")
    }

    val maskKey = if (masked) readFully(input, 4) else null
    val payload = readFully(input, len.toInt())
    if (maskKey != null) {
      for (i in payload.indices) {
        payload[i] = (payload[i].toInt() xor (maskKey[i % 4].toInt() and 0xFF)).toByte()
      }
    }
    return WsFrame(fin = fin, opcode = opcode, payload = payload)
  }

  fun writeFrame(out: OutputStream, opcode: Int, payload: ByteArray, mask: Boolean) {
    val frame = buildFrame(opcode, payload, mask)
    synchronized(out) {
      out.write(frame)
      out.flush()
    }
  }

  fun buildFrame(opcode: Int, payload: ByteArray, mask: Boolean): ByteArray {
    val headerLen = when {
      payload.size <= 125 -> 2
      payload.size <= 65535 -> 4
      else -> 10
    } + if (mask) 4 else 0

    val buf = ByteArray(headerLen + payload.size)
    buf[0] = (0x80 or (opcode and 0x0F)).toByte()
    val maskBit = if (mask) 0x80 else 0x00
    var pos = 2

    when {
      payload.size <= 125 -> {
        buf[1] = (maskBit or payload.size).toByte()
      }
      payload.size <= 65535 -> {
        buf[1] = (maskBit or 126).toByte()
        buf[2] = ((payload.size ushr 8) and 0xFF).toByte()
        buf[3] = (payload.size and 0xFF).toByte()
        pos = 4
      }
      else -> {
        buf[1] = (maskBit or 127).toByte()
        val l = payload.size.toLong()
        for (i in 0 until 8) {
          buf[2 + i] = ((l ushr ((7 - i) * 8)) and 0xFF).toByte()
        }
        pos = 10
      }
    }

    if (mask) {
      val maskKey = ByteArray(4)
      rng.nextBytes(maskKey)
      System.arraycopy(maskKey, 0, buf, pos, 4)
      pos += 4
      for (i in payload.indices) {
        buf[pos + i] = (payload[i].toInt() xor (maskKey[i % 4].toInt() and 0xFF)).toByte()
      }
    } else {
      System.arraycopy(payload, 0, buf, pos, payload.size)
    }
    return buf
  }

  private fun readFully(input: InputStream, count: Int): ByteArray {
    val buf = ByteArray(count)
    var read = 0
    while (read < count) {
      val n = input.read(buf, read, count - read)
      if (n < 0) throw EOFException("Unexpected EOF reading $count bytes")
      read += n
    }
    return buf
  }
}
