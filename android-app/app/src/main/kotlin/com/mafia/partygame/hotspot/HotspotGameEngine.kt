package com.mafia.partygame.hotspot

import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

object MafiaConstants {
  const val ROLE_MAFIA = "mafia"
  const val ROLE_CIVILIAN = "civilian"

  const val PHASE_LOBBY = "lobby"
  const val PHASE_ROLE_REVEAL = "role_reveal"
  const val PHASE_NIGHT = "night"
  const val PHASE_DAWN = "dawn"
  const val PHASE_DAY_DISCUSSION = "day_discussion"
  const val PHASE_DAY_VOTING = "day_voting"
  const val PHASE_DAY_RESULT = "day_result"
  const val PHASE_GAME_OVER = "game_over"

  const val MIN_PLAYERS = 4
  const val MAX_PLAYERS = 21
  const val ROOM_CODE_LENGTH = 8
}

data class RoomSettings(
  var mafiaCount: Int = 1,
  var discussionSeconds: Int = 90,
  var votingSeconds: Int = 60,
  var nightSeconds: Int = 45,
  var anonymousVotes: Boolean = false,
  var revealRoleOnDeath: Boolean = true,
)

data class Player(
  val id: String,
  val token: String,
  val name: String,
  var connectionId: String? = null,
  var connected: Boolean = true,
  var role: String? = null,
  var alive: Boolean = true,
  var eliminatedOnRound: Int? = null,
  var eliminatedBy: String? = null,
)

data class ChatMessage(
  val id: String,
  val senderId: String?,
  val senderName: String,
  val text: String,
  val system: Boolean,
  val timestamp: Long,
)

data class LastEvent(
  val type: String,
  val eliminatedId: String?,
  val eliminatedName: String?,
  val eliminatedRole: String?,
  val voteCounts: Map<String, Int>,
  val wasTie: Boolean = false,
  val wasSkipped: Boolean = false,
  val message: String,
)

data class WinnerInfo(
  val winner: String,
  val reason: String,
  val mafiaAlive: Int,
  val civilianAlive: Int,
)

data class HistoryEntry(
  val round: Int,
  val phase: String,
  val text: String,
)

class Room(
  val code: String,
  var hostId: String,
  var settings: RoomSettings,
) {
  var phase: String = MafiaConstants.PHASE_LOBBY
  var round: Int = 0
  val players: MutableList<Player> = mutableListOf()
  val nightVotes: MutableMap<String, String> = linkedMapOf()
  val dayVotes: MutableMap<String, String> = linkedMapOf()
  val readyNextIds: MutableSet<String> = linkedSetOf()
  var lastEvent: LastEvent? = null
  var winnerInfo: WinnerInfo? = null
  val publicMessages: MutableList<ChatMessage> = mutableListOf()
  val mafiaMessages: MutableList<ChatMessage> = mutableListOf()
  val history: MutableList<HistoryEntry> = mutableListOf()
  var phaseTimer: ScheduledFuture<*>? = null
  var phaseEndsAt: Long? = null
  var updatedAt: Long = System.currentTimeMillis()
}

data class OutboundEvent(
  val connectionId: String,
  val event: String,
  val payload: JSONObject,
)

data class EngineActionResult(
  val ack: JSONObject,
  val outbound: List<OutboundEvent> = emptyList(),
)

/**
 * Pure thread-safe Kotlin port of shared/gameEngine.js + server/index.js room state machine.
 */
class HotspotGameEngine(
  private val emitAsync: (List<OutboundEvent>) -> Unit = {},
) {
  private val lock = Any()
  private val rng = SecureRandom()
  private val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
    Thread(r, "mafia-hotspot-timers").apply { isDaemon = true }
  }

  private val rooms = linkedMapOf<String, Room>()
  private val connToSeat = linkedMapOf<String, Pair<String, String>>() // connId -> (roomCode, playerId)

  fun shutdown() {
    synchronized(lock) {
      for (room in rooms.values) {
        clearPhaseTimerLocked(room)
      }
      rooms.clear()
      connToSeat.clear()
    }
    scheduler.shutdownNow()
  }

  fun getActiveRoomSummary(): JSONObject? = synchronized(lock) {
    val room = rooms.values.lastOrNull() ?: return null
    val hostName = room.players.firstOrNull { it.id == room.hostId }?.name ?: "Host"
    JSONObject()
      .put("roomCode", room.code)
      .put("hostName", hostName)
      .put("phase", room.phase)
      .put("playerCount", room.players.size)
      .put("maxPlayers", MafiaConstants.MAX_PLAYERS)
  }

  fun handleAction(connectionId: String, event: String, payload: JSONObject?): EngineActionResult {
    synchronized(lock) {
      val safePayload = payload ?: JSONObject()
      return when (event) {
        "room:create" -> handleRoomCreateLocked(connectionId, safePayload)
        "room:join" -> handleRoomJoinLocked(connectionId, safePayload)
        "room:updateSettings" -> handleUpdateSettingsLocked(connectionId, safePayload)
        "room:kick" -> handleKickLocked(connectionId, safePayload)
        "game:start" -> handleStartLocked(connectionId)
        "game:returnToLobby" -> handleReturnToLobbyLocked(connectionId)
        "game:readyNext" -> handleReadyNextLocked(connectionId)
        "game:hostAdvance" -> handleHostAdvanceLocked(connectionId)
        "game:nightVote" -> handleNightVoteLocked(connectionId, safePayload)
        "game:dayVote" -> handleDayVoteLocked(connectionId, safePayload)
        "chat:send" -> handleChatSendLocked(connectionId, safePayload)
        "room:leave" -> {
          val outbound = detachSocketLocked(connectionId, "left")
          EngineActionResult(JSONObject().put("ok", true), outbound)
        }
        else -> EngineActionResult(errorAck("Unknown action."))
      }
    }
  }

  fun onDisconnect(connectionId: String): List<OutboundEvent> = synchronized(lock) {
    detachSocketLocked(connectionId, "disconnect")
  }

  private fun handleRoomCreateLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val cleanName = sanitizeText(payload.optString("name", ""), 24)
    if (cleanName.isEmpty()) return EngineActionResult(errorAck("Please enter your name."))

    val outbound = detachSocketLocked(connectionId, "left").toMutableList()

    val code = generateRoomCodeLocked()
    val playerId = generateId("p")
    val token = generateToken()
    val settings = sanitizeSettings(payload.optJSONObject("settings"), MafiaConstants.MIN_PLAYERS, null)

    val room = Room(code = code, hostId = playerId, settings = settings)
    room.players.add(
      Player(
        id = playerId,
        token = token,
        name = cleanName,
        connectionId = connectionId,
        connected = true,
      )
    )
    addPublicLogLocked(room, "$cleanName created hotspot room $code.")
    rooms[code] = room
    connToSeat[connectionId] = code to playerId

    outbound.addAll(buildRoomBroadcastLocked(room))
    val ack = JSONObject()
      .put("ok", true)
      .put("code", code)
      .put("playerId", playerId)
      .put("token", token)
    return EngineActionResult(ack, outbound)
  }

  private fun handleRoomJoinLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val cleanCode = sanitizeText(payload.optString("code", ""), 20)
      .uppercase(Locale.US)
      .replace(Regex("[^A-Z0-9]"), "")
    val room = if (cleanCode.isEmpty() && rooms.size == 1) {
      rooms.values.first()
    } else {
      rooms[cleanCode]
    } ?: return EngineActionResult(errorAck("Room \"$cleanCode\" was not found."))

    val token = payload.optString("token", "")
    if (token.isNotEmpty()) {
      val existing = room.players.firstOrNull { safeTokenEquals(it.token, token) }
        ?: return EngineActionResult(errorAck("Session expired or invalid."))

      val outbound = detachSocketLocked(connectionId, "left").toMutableList()
      val prevConn = existing.connectionId
      if (prevConn != null && prevConn != connectionId) {
        connToSeat.remove(prevConn)
      }
      existing.connectionId = connectionId
      existing.connected = true
      connToSeat[connectionId] = room.code to existing.id
      outbound.addAll(buildRoomBroadcastLocked(room))

      val ack = JSONObject()
        .put("ok", true)
        .put("code", room.code)
        .put("playerId", existing.id)
        .put("token", existing.token)
        .put("reconnected", true)
      return EngineActionResult(ack, outbound)
    }

    if (room.phase != MafiaConstants.PHASE_LOBBY) {
      return EngineActionResult(errorAck("Game already in progress in this room."))
    }

    val cleanName = sanitizeText(payload.optString("name", ""), 24)
    if (cleanName.isEmpty()) return EngineActionResult(errorAck("Please enter your name."))
    if (room.players.size >= MafiaConstants.MAX_PLAYERS) {
      return EngineActionResult(errorAck("Room is full (max ${MafiaConstants.MAX_PLAYERS} players)."))
    }
    if (room.players.any { it.name.equals(cleanName, ignoreCase = true) }) {
      return EngineActionResult(errorAck("That name is already taken in this room."))
    }

    val outbound = detachSocketLocked(connectionId, "left").toMutableList()
    val playerId = generateId("p")
    val newToken = generateToken()
    room.players.add(
      Player(
        id = playerId,
        token = newToken,
        name = cleanName,
        connectionId = connectionId,
        connected = true,
      )
    )
    room.settings.mafiaCount = min(
      getMaxMafiaCount(room.players.size),
      max(room.settings.mafiaCount, getRecommendedMafiaCount(room.players.size))
    )
    connToSeat[connectionId] = room.code to playerId
    addPublicLogLocked(room, "$cleanName joined the room.")
    outbound.addAll(buildRoomBroadcastLocked(room))

    val ack = JSONObject()
      .put("ok", true)
      .put("code", room.code)
      .put("playerId", playerId)
      .put("token", newToken)
    return EngineActionResult(ack, outbound)
  }

  private fun handleUpdateSettingsLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.hostId != player.id) return EngineActionResult(errorAck("Only host can change settings."))
    if (room.phase != MafiaConstants.PHASE_LOBBY) return EngineActionResult(errorAck("Settings can only change in lobby."))

    room.settings = sanitizeSettings(payload, room.players.size, room.settings)
    return EngineActionResult(JSONObject().put("ok", true), buildRoomBroadcastLocked(room))
  }

  private fun handleKickLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.hostId != player.id) return EngineActionResult(errorAck("Only host can remove players."))
    if (room.phase != MafiaConstants.PHASE_LOBBY) return EngineActionResult(errorAck("Can only remove players in lobby."))

    val targetId = payload.optString("targetId", "")
    if (targetId.isEmpty() || targetId == player.id) return EngineActionResult(errorAck("Invalid player target."))
    val target = room.players.firstOrNull { it.id == targetId } ?: return EngineActionResult(errorAck("Player not found."))

    room.players.removeAll { it.id == targetId }
    room.settings.mafiaCount = min(
      getMaxMafiaCount(max(MafiaConstants.MIN_PLAYERS, room.players.size)),
      room.settings.mafiaCount
    )

    val outbound = mutableListOf<OutboundEvent>()
    target.connectionId?.let { targetConn ->
      connToSeat.remove(targetConn)
      outbound.add(
        OutboundEvent(
          targetConn,
          "room:kicked",
          JSONObject().put("message", "You were removed from the room by the host.")
        )
      )
    }
    addPublicLogLocked(room, "${target.name} was removed from the lobby.")
    outbound.addAll(buildRoomBroadcastLocked(room))
    return EngineActionResult(JSONObject().put("ok", true), outbound)
  }

  private fun handleStartLocked(connectionId: String): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.hostId != player.id) return EngineActionResult(errorAck("Only host can start the game."))
    if (room.phase != MafiaConstants.PHASE_LOBBY) return EngineActionResult(errorAck("Game has already started."))
    if (room.players.size < MafiaConstants.MIN_PLAYERS) {
      return EngineActionResult(errorAck("Need at least ${MafiaConstants.MIN_PLAYERS} players to start."))
    }

    clearPhaseTimerLocked(room)
    val clampedMafia = clampInt(room.settings.mafiaCount, 1, getMaxMafiaCount(room.players.size), 1)
    room.settings.mafiaCount = clampedMafia

    val rolePool = mutableListOf<String>()
    repeat(clampedMafia) { rolePool.add(MafiaConstants.ROLE_MAFIA) }
    repeat(room.players.size - clampedMafia) { rolePool.add(MafiaConstants.ROLE_CIVILIAN) }
    for (i in rolePool.lastIndex downTo 1) {
      val j = rng.nextInt(i + 1)
      val tmp = rolePool[i]
      rolePool[i] = rolePool[j]
      rolePool[j] = tmp
    }

    room.players.forEachIndexed { idx, p ->
      p.role = rolePool[idx]
      p.alive = true
      p.eliminatedOnRound = null
      p.eliminatedBy = null
    }
    room.round = 1
    room.nightVotes.clear()
    room.dayVotes.clear()
    room.readyNextIds.clear()
    room.lastEvent = null
    room.winnerInfo = null
    room.mafiaMessages.clear()
    room.history.clear()
    room.phase = MafiaConstants.PHASE_ROLE_REVEAL

    addPublicLogLocked(
      room,
      "Game started with ${room.players.size} players ($clampedMafia Mafia, ${room.players.size - clampedMafia} Civilians). Check your secret role!"
    )
    return EngineActionResult(JSONObject().put("ok", true), buildRoomBroadcastLocked(room))
  }

  private fun handleReturnToLobbyLocked(connectionId: String): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.hostId != player.id) return EngineActionResult(errorAck("Only host can return to lobby."))

    clearPhaseTimerLocked(room)
    room.phase = MafiaConstants.PHASE_LOBBY
    room.round = 0
    room.nightVotes.clear()
    room.dayVotes.clear()
    room.readyNextIds.clear()
    room.lastEvent = null
    room.winnerInfo = null
    room.mafiaMessages.clear()
    for (p in room.players) {
      p.role = null
      p.alive = true
      p.eliminatedOnRound = null
      p.eliminatedBy = null
    }
    addPublicLogLocked(room, "Returned to lobby for a new round.")
    return EngineActionResult(JSONObject().put("ok", true), buildRoomBroadcastLocked(room))
  }

  private fun handleReadyNextLocked(connectionId: String): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))

    if (room.phase == MafiaConstants.PHASE_ROLE_REVEAL) {
      room.readyNextIds.add(player.id)
      val connected = room.players.filter { it.connected }
      val outbound = if (connected.isNotEmpty() && connected.all { it.id in room.readyNextIds }) {
        enterNightPhaseLocked(room)
      } else {
        buildRoomBroadcastLocked(room)
      }
      return EngineActionResult(JSONObject().put("ok", true), outbound)
    }

    if (!player.alive) return EngineActionResult(errorAck("Eliminated players cannot advance the phase."))

    when (room.phase) {
      MafiaConstants.PHASE_DAWN -> {
        room.readyNextIds.add(player.id)
        val activeLiving = room.players.filter { it.alive && it.connected }
        val outbound = if (activeLiving.isNotEmpty() && activeLiving.all { it.id in room.readyNextIds }) {
          enterDayDiscussionLocked(room)
        } else {
          buildRoomBroadcastLocked(room)
        }
        return EngineActionResult(JSONObject().put("ok", true), outbound)
      }
      MafiaConstants.PHASE_DAY_DISCUSSION -> {
        room.readyNextIds.add(player.id)
        val activeLiving = room.players.filter { it.alive && it.connected }
        val majority = (activeLiving.size / 2) + 1
        val outbound = if (room.readyNextIds.size >= majority) {
          enterDayVotingLocked(room)
        } else {
          buildRoomBroadcastLocked(room)
        }
        return EngineActionResult(JSONObject().put("ok", true), outbound)
      }
      MafiaConstants.PHASE_DAY_RESULT -> {
        room.readyNextIds.add(player.id)
        val activeLiving = room.players.filter { it.alive && it.connected }
        val outbound = if (activeLiving.isNotEmpty() && activeLiving.all { it.id in room.readyNextIds }) {
          room.round += 1
          enterNightPhaseLocked(room)
        } else {
          buildRoomBroadcastLocked(room)
        }
        return EngineActionResult(JSONObject().put("ok", true), outbound)
      }
    }
    return EngineActionResult(errorAck("Nothing to advance right now."))
  }

  private fun handleHostAdvanceLocked(connectionId: String): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.hostId != player.id) return EngineActionResult(errorAck("Only host can force advance."))

    val outbound = when (room.phase) {
      MafiaConstants.PHASE_ROLE_REVEAL -> enterNightPhaseLocked(room)
      MafiaConstants.PHASE_NIGHT -> finishNightPhaseLocked(room)
      MafiaConstants.PHASE_DAWN -> enterDayDiscussionLocked(room)
      MafiaConstants.PHASE_DAY_DISCUSSION -> enterDayVotingLocked(room)
      MafiaConstants.PHASE_DAY_VOTING -> finishDayVotingLocked(room)
      MafiaConstants.PHASE_DAY_RESULT -> {
        room.round += 1
        enterNightPhaseLocked(room)
      }
      else -> emptyList()
    }
    return EngineActionResult(JSONObject().put("ok", true), outbound)
  }

  private fun handleNightVoteLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.phase != MafiaConstants.PHASE_NIGHT) return EngineActionResult(errorAck("Not night phase."))
    if (!player.alive || player.role != MafiaConstants.ROLE_MAFIA) {
      return EngineActionResult(errorAck("Only living Mafia can select a night target."))
    }

    val targetId = payload.optString("targetId", "")
    val target = room.players.firstOrNull {
      it.id == targetId && it.alive && it.role == MafiaConstants.ROLE_CIVILIAN
    } ?: return EngineActionResult(errorAck("Invalid night target."))

    room.nightVotes[player.id] = target.id
    val livingMafia = room.players.filter { it.alive && it.role == MafiaConstants.ROLE_MAFIA }
    val outbound = if (livingMafia.all { it.id in room.nightVotes }) {
      finishNightPhaseLocked(room)
    } else {
      buildRoomBroadcastLocked(room)
    }
    return EngineActionResult(JSONObject().put("ok", true), outbound)
  }

  private fun handleDayVoteLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    if (room.phase != MafiaConstants.PHASE_DAY_VOTING) return EngineActionResult(errorAck("Voting is not open."))
    if (!player.alive) return EngineActionResult(errorAck("Eliminated players cannot vote."))

    val targetId = payload.optString("targetId", "")
    if (targetId.isEmpty()) return EngineActionResult(errorAck("Invalid vote target."))
    if (targetId != "skip") {
      val target = room.players.firstOrNull { it.id == targetId && it.alive }
        ?: return EngineActionResult(errorAck("Invalid vote target."))
      room.dayVotes[player.id] = target.id
    } else {
      room.dayVotes[player.id] = "skip"
    }

    val living = room.players.filter { it.alive }
    val outbound = if (living.all { it.id in room.dayVotes }) {
      finishDayVotingLocked(room)
    } else {
      buildRoomBroadcastLocked(room)
    }
    return EngineActionResult(JSONObject().put("ok", true), outbound)
  }

  private fun handleChatSendLocked(connectionId: String, payload: JSONObject): EngineActionResult {
    val (room, player) = getSeatLocked(connectionId) ?: return EngineActionResult(errorAck("Not in a room."))
    val cleanText = sanitizeText(payload.optString("text", ""), 280)
    if (cleanText.isEmpty()) return EngineActionResult(errorAck("Empty message."))

    val channel = payload.optString("channel", "public")
    if (channel == "mafia") {
      if (player.role != MafiaConstants.ROLE_MAFIA || !player.alive) {
        return EngineActionResult(errorAck("Only living Mafia can use Mafia chat."))
      }
      addMafiaLogLocked(room, player, cleanText)
      return EngineActionResult(JSONObject().put("ok", true), buildRoomBroadcastLocked(room))
    }

    if (room.phase != MafiaConstants.PHASE_LOBBY &&
      room.phase != MafiaConstants.PHASE_GAME_OVER &&
      !player.alive
    ) {
      return EngineActionResult(errorAck("Eliminated players cannot chat during active rounds."))
    }

    addPublicLogLocked(room, cleanText, system = false, sender = player)
    return EngineActionResult(JSONObject().put("ok", true), buildRoomBroadcastLocked(room))
  }

  private fun enterNightPhaseLocked(room: Room): List<OutboundEvent> {
    clearPhaseTimerLocked(room)
    room.phase = MafiaConstants.PHASE_NIGHT
    room.nightVotes.clear()
    room.dayVotes.clear()
    room.readyNextIds.clear()
    addPublicLogLocked(room, "Night ${room.round} has fallen. The town sleeps while the Mafia conspire.")
    schedulePhaseTimerLocked(room, room.settings.nightSeconds) {
      val outbound = synchronized(lock) { finishNightPhaseLocked(room) }
      if (outbound.isNotEmpty()) emitAsync(outbound)
    }
    return buildRoomBroadcastLocked(room)
  }

  private fun finishNightPhaseLocked(room: Room): List<OutboundEvent> {
    if (room.phase != MafiaConstants.PHASE_NIGHT) return emptyList()
    clearPhaseTimerLocked(room)

    val (eliminatedId, voteCounts) = resolveNightVotes(room)
    val victim = applyElimination(room, eliminatedId, "mafia")
    val message = if (victim != null) {
      "${victim.name} was eliminated during the night."
    } else {
      "Dawn breaks — miraculously, nobody was eliminated during the night."
    }

    room.lastEvent = LastEvent(
      type = "night",
      eliminatedId = victim?.id,
      eliminatedName = victim?.name,
      eliminatedRole = if (room.settings.revealRoleOnDeath) victim?.role else null,
      voteCounts = voteCounts,
      message = message,
    )
    room.history.add(HistoryEntry(room.round, "night", message))
    addPublicLogLocked(room, message)

    val winnerInfo = checkWinner(room.players)
    if (winnerInfo != null) {
      room.winnerInfo = winnerInfo
      room.phase = MafiaConstants.PHASE_GAME_OVER
      addPublicLogLocked(
        room,
        "${if (winnerInfo.winner == MafiaConstants.ROLE_MAFIA) "Mafia" else "Civilians"} win! ${winnerInfo.reason}"
      )
      return buildRoomBroadcastLocked(room)
    }

    room.phase = MafiaConstants.PHASE_DAWN
    room.readyNextIds.clear()
    return buildRoomBroadcastLocked(room)
  }

  private fun enterDayDiscussionLocked(room: Room): List<OutboundEvent> {
    clearPhaseTimerLocked(room)
    room.phase = MafiaConstants.PHASE_DAY_DISCUSSION
    room.readyNextIds.clear()
    addPublicLogLocked(room, "Day ${room.round} discussion has begun. Find the Mafia!")
    schedulePhaseTimerLocked(room, room.settings.discussionSeconds) {
      val outbound = synchronized(lock) { enterDayVotingLocked(room) }
      if (outbound.isNotEmpty()) emitAsync(outbound)
    }
    return buildRoomBroadcastLocked(room)
  }

  private fun enterDayVotingLocked(room: Room): List<OutboundEvent> {
    clearPhaseTimerLocked(room)
    room.phase = MafiaConstants.PHASE_DAY_VOTING
    room.dayVotes.clear()
    room.readyNextIds.clear()
    addPublicLogLocked(room, "Voting is open for Day ${room.round}. Cast your ballot!")
    schedulePhaseTimerLocked(room, room.settings.votingSeconds) {
      val outbound = synchronized(lock) { finishDayVotingLocked(room) }
      if (outbound.isNotEmpty()) emitAsync(outbound)
    }
    return buildRoomBroadcastLocked(room)
  }

  private fun finishDayVotingLocked(room: Room): List<OutboundEvent> {
    if (room.phase != MafiaConstants.PHASE_DAY_VOTING) return emptyList()
    clearPhaseTimerLocked(room)

    val res = resolveDayVotes(room)
    val victim = applyElimination(room, res.eliminatedId, "town")
    val message = if (victim != null) {
      "${victim.name} was voted out by the town."
    } else {
      res.reason ?: "Nobody was eliminated."
    }

    room.lastEvent = LastEvent(
      type = "day",
      eliminatedId = victim?.id,
      eliminatedName = victim?.name,
      eliminatedRole = if (room.settings.revealRoleOnDeath) victim?.role else null,
      voteCounts = res.voteCounts,
      wasTie = res.wasTie,
      wasSkipped = res.wasSkipped,
      message = message,
    )
    room.history.add(HistoryEntry(room.round, "day", message))
    addPublicLogLocked(room, message)

    val winnerInfo = checkWinner(room.players)
    if (winnerInfo != null) {
      room.winnerInfo = winnerInfo
      room.phase = MafiaConstants.PHASE_GAME_OVER
      addPublicLogLocked(
        room,
        "${if (winnerInfo.winner == MafiaConstants.ROLE_MAFIA) "Mafia" else "Civilians"} win! ${winnerInfo.reason}"
      )
      return buildRoomBroadcastLocked(room)
    }

    room.phase = MafiaConstants.PHASE_DAY_RESULT
    room.readyNextIds.clear()
    return buildRoomBroadcastLocked(room)
  }

  private fun resolveNightVotes(room: Room): Pair<String?, Map<String, Int>> {
    val livingMafiaIds = room.players.filter { it.alive && it.role == MafiaConstants.ROLE_MAFIA }.map { it.id }.toSet()
    val livingCivilianIds = room.players.filter { it.alive && it.role == MafiaConstants.ROLE_CIVILIAN }.map { it.id }.toSet()

    val counts = linkedMapOf<String, Int>()
    for ((voterId, targetId) in room.nightVotes) {
      if (voterId !in livingMafiaIds || targetId !in livingCivilianIds) continue
      counts[targetId] = (counts[targetId] ?: 0) + 1
    }
    if (counts.isEmpty()) return null to emptyMap()

    val maxVotes = counts.values.max()
    val topTargets = counts.filterValues { it == maxVotes }.keys.toList()
    val chosen = topTargets[rng.nextInt(topTargets.size)]
    return chosen to counts
  }

  private data class DayResolution(
    val eliminatedId: String?,
    val reason: String?,
    val voteCounts: Map<String, Int>,
    val wasTie: Boolean,
    val wasSkipped: Boolean,
  )

  private fun resolveDayVotes(room: Room): DayResolution {
    val livingIds = room.players.filter { it.alive }.map { it.id }.toSet()
    val counts = linkedMapOf<String, Int>()
    for ((voterId, targetId) in room.dayVotes) {
      if (voterId !in livingIds) continue
      if (targetId != "skip" && targetId !in livingIds) continue
      counts[targetId] = (counts[targetId] ?: 0) + 1
    }
    if (counts.isEmpty()) {
      return DayResolution(null, "No votes were cast. Nobody was eliminated.", emptyMap(), wasTie = false, wasSkipped = true)
    }
    val maxVotes = counts.values.max()
    val leaders = counts.filterValues { it == maxVotes }.keys.toList()
    if (leaders.size > 1) {
      return DayResolution(null, "The town vote ended in a tie. Nobody was eliminated.", counts, wasTie = true, wasSkipped = false)
    }
    val top = leaders.first()
    if (top == "skip") {
      return DayResolution(null, "The town voted to skip elimination today.", counts, wasTie = false, wasSkipped = true)
    }
    return DayResolution(top, null, counts, wasTie = false, wasSkipped = false)
  }

  private fun applyElimination(room: Room, targetId: String?, eliminatedBy: String): Player? {
    if (targetId.isNullOrEmpty()) return null
    val p = room.players.firstOrNull { it.id == targetId && it.alive } ?: return null
    p.alive = false
    p.eliminatedOnRound = room.round
    p.eliminatedBy = eliminatedBy
    return p
  }

  private fun checkWinner(players: List<Player>): WinnerInfo? {
    val living = players.filter { it.alive }
    val mafiaAlive = living.count { it.role == MafiaConstants.ROLE_MAFIA }
    val civilianAlive = living.count { it.role == MafiaConstants.ROLE_CIVILIAN }
    if (mafiaAlive == 0) {
      return WinnerInfo(MafiaConstants.ROLE_CIVILIAN, "All Mafia members have been eliminated.", mafiaAlive, civilianAlive)
    }
    if (mafiaAlive >= civilianAlive) {
      return WinnerInfo(MafiaConstants.ROLE_MAFIA, "Mafia now equal or outnumber the Civilians.", mafiaAlive, civilianAlive)
    }
    return null
  }

  private fun getSeatLocked(connectionId: String): Pair<Room, Player>? {
    val (roomCode, playerId) = connToSeat[connectionId] ?: return null
    val room = rooms[roomCode] ?: return null
    val player = room.players.firstOrNull { it.id == playerId } ?: return null
    return room to player
  }

  private fun detachSocketLocked(connectionId: String, reason: String): List<OutboundEvent> {
    val seat = getSeatLocked(connectionId)
    connToSeat.remove(connectionId)
    if (seat == null) return emptyList()
    val (room, player) = seat

    if (room.phase == MafiaConstants.PHASE_LOBBY && reason == "left") {
      room.players.removeAll { it.id == player.id }
      room.settings.mafiaCount = min(
        getMaxMafiaCount(max(MafiaConstants.MIN_PLAYERS, room.players.size)),
        room.settings.mafiaCount
      )
      addPublicLogLocked(room, "${player.name} left the room.")
    } else {
      player.connected = false
      player.connectionId = null
      if (reason == "left") {
        addPublicLogLocked(room, "${player.name} disconnected.")
      }
    }

    if (room.hostId == player.id) {
      val nextHost = room.players.firstOrNull { it.connected } ?: room.players.firstOrNull()
      if (nextHost != null) {
        room.hostId = nextHost.id
        addPublicLogLocked(room, "${nextHost.name} is now the host.")
      }
    }

    if (room.players.isEmpty()) {
      clearPhaseTimerLocked(room)
      rooms.remove(room.code)
      return emptyList()
    }
    return buildRoomBroadcastLocked(room)
  }

  private fun buildRoomBroadcastLocked(room: Room): List<OutboundEvent> {
    room.updatedAt = System.currentTimeMillis()
    val list = mutableListOf<OutboundEvent>()
    for (p in room.players) {
      val cid = p.connectionId ?: continue
      list.add(OutboundEvent(cid, "room:state", serializeRoomForPlayer(room, p.id)))
    }
    return list
  }

  private fun serializeRoomForPlayer(room: Room, viewerId: String): JSONObject {
    val viewer = room.players.firstOrNull { it.id == viewerId }
    val isGameOver = room.phase == MafiaConstants.PHASE_GAME_OVER
    val viewerIsMafia = viewer?.role == MafiaConstants.ROLE_MAFIA

    val playersArr = JSONArray()
    for (p in room.players) {
      val canSeeRole = isGameOver ||
        p.id == viewerId ||
        (viewerIsMafia && p.role == MafiaConstants.ROLE_MAFIA) ||
        (!p.alive && room.settings.revealRoleOnDeath)

      playersArr.put(
        JSONObject()
          .put("id", p.id)
          .put("name", p.name)
          .put("connected", p.connected)
          .put("alive", p.alive)
          .put("role", if (canSeeRole) p.role else JSONObject.NULL)
          .put("eliminatedOnRound", p.eliminatedOnRound ?: JSONObject.NULL)
          .put("eliminatedBy", p.eliminatedBy ?: JSONObject.NULL)
          .put("readyNext", p.id in room.readyNextIds)
          .put("hasVotedDay", p.id in room.dayVotes)
          .put("hasVotedNight", if (viewerIsMafia || isGameOver) p.id in room.nightVotes else false)
      )
    }

    val dayVotesObj = JSONObject()
    if (!room.settings.anonymousVotes || isGameOver) {
      for ((k, v) in room.dayVotes) dayVotesObj.put(k, v)
    }

    val nightVotesObj = JSONObject()
    if (viewerIsMafia || isGameOver) {
      for ((k, v) in room.nightVotes) nightVotesObj.put(k, v)
    }

    val settingsObj = JSONObject()
      .put("mafiaCount", room.settings.mafiaCount)
      .put("discussionSeconds", room.settings.discussionSeconds)
      .put("votingSeconds", room.settings.votingSeconds)
      .put("nightSeconds", room.settings.nightSeconds)
      .put("anonymousVotes", room.settings.anonymousVotes)
      .put("revealRoleOnDeath", room.settings.revealRoleOnDeath)

    val lastEventObj: Any = room.lastEvent?.let { ev ->
      val countsObj = JSONObject()
      for ((k, v) in ev.voteCounts) countsObj.put(k, v)
      JSONObject()
        .put("type", ev.type)
        .put("eliminatedId", ev.eliminatedId ?: JSONObject.NULL)
        .put("eliminatedName", ev.eliminatedName ?: JSONObject.NULL)
        .put("eliminatedRole", ev.eliminatedRole ?: JSONObject.NULL)
        .put("voteCounts", countsObj)
        .put("wasTie", ev.wasTie)
        .put("wasSkipped", ev.wasSkipped)
        .put("message", ev.message)
    } ?: JSONObject.NULL

    val winnerObj: Any = room.winnerInfo?.let { w ->
      JSONObject()
        .put("winner", w.winner)
        .put("reason", w.reason)
        .put("mafiaAlive", w.mafiaAlive)
        .put("civilianAlive", w.civilianAlive)
    } ?: JSONObject.NULL

    val pubArr = JSONArray()
    for (m in room.publicMessages) {
      pubArr.put(
        JSONObject()
          .put("id", m.id)
          .put("senderId", m.senderId ?: JSONObject.NULL)
          .put("senderName", m.senderName)
          .put("text", m.text)
          .put("system", m.system)
          .put("timestamp", m.timestamp)
      )
    }

    val mafArr = JSONArray()
    if (viewerIsMafia || isGameOver) {
      for (m in room.mafiaMessages) {
        mafArr.put(
          JSONObject()
            .put("id", m.id)
            .put("senderId", m.senderId ?: JSONObject.NULL)
            .put("senderName", m.senderName)
            .put("text", m.text)
            .put("timestamp", m.timestamp)
        )
      }
    }

    val histArr = JSONArray()
    for (h in room.history) {
      histArr.put(
        JSONObject()
          .put("round", h.round)
          .put("phase", h.phase)
          .put("text", h.text)
      )
    }

    return JSONObject()
      .put("code", room.code)
      .put("hostId", room.hostId)
      .put("phase", room.phase)
      .put("round", room.round)
      .put("settings", settingsObj)
      .put("phaseEndsAt", room.phaseEndsAt ?: JSONObject.NULL)
      .put("myPlayerId", viewerId)
      .put("myRole", viewer?.role ?: JSONObject.NULL)
      .put("myDayVote", room.dayVotes[viewerId] ?: JSONObject.NULL)
      .put("myNightVote", if (viewerIsMafia) (room.nightVotes[viewerId] ?: JSONObject.NULL) else JSONObject.NULL)
      .put("players", playersArr)
      .put("dayVotes", dayVotesObj)
      .put("nightVotes", nightVotesObj)
      .put("lastEvent", lastEventObj)
      .put("winnerInfo", winnerObj)
      .put("publicMessages", pubArr)
      .put("mafiaMessages", mafArr)
      .put("history", histArr)
  }

  private fun clearPhaseTimerLocked(room: Room) {
    room.phaseTimer?.cancel(false)
    room.phaseTimer = null
    room.phaseEndsAt = null
  }

  private fun schedulePhaseTimerLocked(room: Room, seconds: Int, onTimeout: () -> Unit) {
    clearPhaseTimerLocked(room)
    if (seconds <= 0) return
    room.phaseEndsAt = System.currentTimeMillis() + seconds * 1000L
    room.phaseTimer = scheduler.schedule({
      synchronized(lock) {
        room.phaseTimer = null
        room.phaseEndsAt = null
      }
      onTimeout()
    }, seconds.toLong(), TimeUnit.SECONDS)
  }

  private fun addPublicLogLocked(room: Room, text: String, system: Boolean = true, sender: Player? = null) {
    room.publicMessages.add(
      ChatMessage(
        id = generateId("msg"),
        senderId = sender?.id,
        senderName = sender?.name ?: "Narrator",
        text = text,
        system = system,
        timestamp = System.currentTimeMillis(),
      )
    )
    if (room.publicMessages.size > 150) room.publicMessages.removeAt(0)
  }

  private fun addMafiaLogLocked(room: Room, sender: Player, text: String) {
    room.mafiaMessages.add(
      ChatMessage(
        id = generateId("mmsg"),
        senderId = sender.id,
        senderName = sender.name,
        text = text,
        system = false,
        timestamp = System.currentTimeMillis(),
      )
    )
    if (room.mafiaMessages.size > 100) room.mafiaMessages.removeAt(0)
  }

  private fun generateRoomCodeLocked(): String {
    val alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
    repeat(25) {
      val sb = StringBuilder(MafiaConstants.ROOM_CODE_LENGTH)
      repeat(MafiaConstants.ROOM_CODE_LENGTH) {
        sb.append(alphabet[rng.nextInt(alphabet.length)])
      }
      val candidate = sb.toString()
      if (candidate !in rooms) return candidate
    }
    return generateId("R").uppercase(Locale.US).take(12)
  }

  private fun generateId(prefix: String): String {
    val bytes = ByteArray(8)
    rng.nextBytes(bytes)
    return "${prefix}_" + bytes.joinToString("") { "%02x".format(it) }
  }

  private fun generateToken(): String {
    val bytes = ByteArray(24)
    rng.nextBytes(bytes)
    return "tok_" + Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
  }

  companion object {
    fun getMaxMafiaCount(playerCount: Int): Int = max(1, floor((playerCount - 1) / 2.0).toInt())

    fun getRecommendedMafiaCount(playerCount: Int): Int {
      if (playerCount < MafiaConstants.MIN_PLAYERS) return 1
      return max(1, min(getMaxMafiaCount(playerCount), floor(playerCount / 4.0).toInt()))
    }

    fun sanitizeText(value: String?, maxLength: Int): String {
      if (value == null) return ""
      val cleaned = value
        .replace(Regex("[\\u0000-\\u001F\\u007F\\u200B-\\u200F\\u202A-\\u202E\\u2066-\\u2069]"), "")
        .trim()
      return if (cleaned.length <= maxLength) cleaned else cleaned.substring(0, maxLength)
    }

    private fun clampInt(value: Int, minVal: Int, maxVal: Int, fallback: Int): Int {
      return if (value < minVal || value > maxVal) max(minVal, min(maxVal, value)) else value
    }

    private fun sanitizeSettings(input: JSONObject?, playerCount: Int, current: RoomSettings?): RoomSettings {
      val base = current ?: RoomSettings()
      val maxMafia = getMaxMafiaCount(max(MafiaConstants.MIN_PLAYERS, playerCount))
      val safeInput = input ?: JSONObject()
      return RoomSettings(
        mafiaCount = if (safeInput.has("mafiaCount")) {
          safeInput.optInt("mafiaCount", base.mafiaCount).coerceIn(1, maxMafia)
        } else {
          base.mafiaCount.coerceIn(1, maxMafia)
        },
        discussionSeconds = if (safeInput.has("discussionSeconds")) {
          safeInput.optInt("discussionSeconds", base.discussionSeconds).coerceIn(0, 600)
        } else base.discussionSeconds,
        votingSeconds = if (safeInput.has("votingSeconds")) {
          safeInput.optInt("votingSeconds", base.votingSeconds).coerceIn(0, 300)
        } else base.votingSeconds,
        nightSeconds = if (safeInput.has("nightSeconds")) {
          safeInput.optInt("nightSeconds", base.nightSeconds).coerceIn(0, 300)
        } else base.nightSeconds,
        anonymousVotes = if (safeInput.has("anonymousVotes")) {
          safeInput.optBoolean("anonymousVotes", base.anonymousVotes)
        } else base.anonymousVotes,
        revealRoleOnDeath = if (safeInput.has("revealRoleOnDeath")) {
          safeInput.optBoolean("revealRoleOnDeath", base.revealRoleOnDeath)
        } else base.revealRoleOnDeath,
      )
    }

    private fun safeTokenEquals(a: String, b: String): Boolean {
      val digest = MessageDigest.getInstance("SHA-256")
      val hashA = digest.digest(a.toByteArray(Charsets.UTF_8))
      val hashB = digest.digest(b.toByteArray(Charsets.UTF_8))
      return MessageDigest.isEqual(hashA, hashB)
    }

    private fun errorAck(msg: String): JSONObject =
      JSONObject().put("ok", false).put("error", msg)
  }
}
