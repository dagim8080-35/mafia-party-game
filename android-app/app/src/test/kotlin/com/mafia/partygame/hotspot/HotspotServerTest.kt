package com.mafia.partygame.hotspot

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class HotspotServerTest {

  @Test
  fun hotspotCodeEncodesDecodesAndBlocksPublicIps() {
    val groupCode = HotspotCode.formatGroupCode("192.168.43.1", 8080, "ABCD2345")
    val parsedGroup = HotspotCode.parseTarget(groupCode)
    assertNotNull(parsedGroup)
    assertEquals("192.168.43.1", parsedGroup!!.ip)
    assertEquals(8080, parsedGroup.port)
    assertEquals("ABCD2345", parsedGroup.roomCode)

    val parsedUrl = HotspotCode.parseTarget("http://192.168.137.1:8080/?room=WXYZ9876")
    assertNotNull(parsedUrl)
    assertEquals("192.168.137.1", parsedUrl!!.ip)
    assertEquals(8080, parsedUrl.port)
    assertEquals("WXYZ9876", parsedUrl.roomCode)

    val parsedIpOnly = HotspotCode.parseTarget("10.0.0.5:3001")
    assertNotNull(parsedIpOnly)
    assertEquals("10.0.0.5", parsedIpOnly!!.ip)
    assertEquals(3001, parsedIpOnly.port)

    assertNull(HotspotCode.parseTarget("http://8.8.8.8:8080/?room=TEST1234"))
    assertNull(HotspotCode.parseTarget("https://mafia.example.com/?room=TEST1234"))
  }

  @Test
  fun engineSupports4To21PlayersWithMafiaKillAndRolePrivacy() {
    for (n in 4..21) {
      val engine = HotspotGameEngine()
      try {
        val conns = (1..n).map { "c$it" }
        val createRes = engine.handleAction(
          conns[0],
          "room:create",
          JSONObject()
            .put("name", "Host")
            .put("settings", JSONObject().put("discussionSeconds", 0).put("votingSeconds", 0).put("nightSeconds", 0))
        )
        assertTrue(createRes.ack.getBoolean("ok"))
        val code = createRes.ack.getString("code")

        for (i in 1 until n) {
          val joinRes = engine.handleAction(conns[i], "room:join", JSONObject().put("code", code).put("name", "P${i + 1}"))
          assertTrue(joinRes.ack.getBoolean("ok"))
        }

        if (n == 21) {
          val overflow = engine.handleAction("extra", "room:join", JSONObject().put("code", code).put("name", "P22"))
          assertFalse(overflow.ack.getBoolean("ok"))
        }

        val startRes = engine.handleAction(conns[0], "game:start", null)
        assertTrue(startRes.ack.getBoolean("ok"))

        // Collect roles per connection from start broadcast
        val roleByConn = mutableMapOf<String, String>()
        val idByConn = mutableMapOf<String, String>()
        for (ev in startRes.outbound) {
          if (ev.event == "room:state") {
            roleByConn[ev.connectionId] = ev.payload.getString("myRole")
            idByConn[ev.connectionId] = ev.payload.getString("myPlayerId")
          }
        }

        val mafiaConns = conns.filter { roleByConn[it] == MafiaConstants.ROLE_MAFIA }
        val civConns = conns.filter { roleByConn[it] == MafiaConstants.ROLE_CIVILIAN }
        assertEquals(HotspotGameEngine.getRecommendedMafiaCount(n), mafiaConns.size)
        assertEquals(n - mafiaConns.size, civConns.size)

        // All ready -> NIGHT
        for (c in conns) engine.handleAction(c, "game:readyNext", null)

        // All Mafia vote for first civilian -> DAWN with eliminated civilian
        val targetId = idByConn[civConns[0]]!!
        var lastOutbound = emptyList<OutboundEvent>()
        for (mc in mafiaConns) {
          lastOutbound = engine.handleAction(mc, "game:nightVote", JSONObject().put("targetId", targetId)).outbound
        }
        val dawnState = lastOutbound.first { it.event == "room:state" }.payload
        assertEquals(MafiaConstants.PHASE_DAWN, dawnState.getString("phase"))
        assertEquals(targetId, dawnState.getJSONObject("lastEvent").getString("eliminatedId"))
      } finally {
        engine.shutdown()
      }
    }
  }

  @Test
  fun lanServerAndWebSocketClientConnectCreateAndJoinRoom() {
    val server = HotspotLanServer(port = 0, udpPort = 0) { path ->
      if (path == "web/index.html") StaticAssetResult("<html><body>MAFIA</body></html>".toByteArray(), "text/html") else null
    }
    val port = server.start()
    val clients = mutableListOf<HotspotSocketClient>()
    try {
      val probe = HotspotSocketClient.probeHotspotInfo("127.0.0.1", port)
      assertNotNull(probe)
      assertEquals("hotspot", probe!!.getString("mode"))

      val hostMessages = CopyOnWriteArrayList<String>()
      val hostConnected = CountDownLatch(1)
      val hostAckLatch = CountDownLatch(1)
      val hostClient = HotspotSocketClient(
        onConnected = { hostConnected.countDown() },
        onDisconnected = {},
        onMessage = { msg ->
          hostMessages.add(msg)
          val obj = JSONObject(msg)
          if (obj.optString("type") == "ack" && obj.optInt("id") == 1) {
            hostAckLatch.countDown()
          }
        },
      )
      clients.add(hostClient)
      hostClient.connect("127.0.0.1", port)
      assertTrue(hostConnected.await(5, TimeUnit.SECONDS))

      hostClient.sendText(
        JSONObject()
          .put("id", 1)
          .put("event", "room:create")
          .put("payload", JSONObject().put("name", "HotspotHost"))
          .toString()
      )
      assertTrue(hostAckLatch.await(5, TimeUnit.SECONDS))
      val createAck = hostMessages
        .map { JSONObject(it) }
        .first { it.optString("type") == "ack" && it.optInt("id") == 1 }
        .getJSONObject("res")
      assertTrue(createAck.getBoolean("ok"))
      val roomCode = createAck.getString("code")
      assertEquals(8, roomCode.length)

      // Guest connects via WebSocket and joins room
      val guestAckLatch = CountDownLatch(1)
      val guestConnected = CountDownLatch(1)
      val guestMsgs = CopyOnWriteArrayList<String>()
      val guestSeq = AtomicInteger(10)
      val guestClient = HotspotSocketClient(
        onConnected = { guestConnected.countDown() },
        onDisconnected = {},
        onMessage = { msg ->
          guestMsgs.add(msg)
          val obj = JSONObject(msg)
          if (obj.optString("type") == "ack" && obj.optInt("id") == 10) {
            guestAckLatch.countDown()
          }
        },
      )
      clients.add(guestClient)
      guestClient.connect("127.0.0.1", port)
      assertTrue(guestConnected.await(5, TimeUnit.SECONDS))

      guestClient.sendText(
        JSONObject()
          .put("id", guestSeq.get())
          .put("event", "room:join")
          .put("payload", JSONObject().put("code", roomCode).put("name", "GuestPhone"))
          .toString()
      )
      assertTrue(guestAckLatch.await(5, TimeUnit.SECONDS))
      val joinAck = guestMsgs
        .map { JSONObject(it) }
        .first { it.optString("type") == "ack" && it.optInt("id") == 10 }
        .getJSONObject("res")
      assertTrue(joinAck.getBoolean("ok"))
      assertEquals(roomCode, joinAck.getString("code"))
    } finally {
      for (c in clients) c.shutdown()
      server.stop()
    }
  }
}
