import express from 'express';
import http from 'node:http';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Server } from 'socket.io';
import cors from 'cors';

import {
  ROLES,
  PHASES,
  MIN_PLAYERS,
  MAX_PLAYERS,
  getMaxMafiaCount,
  getRecommendedMafiaCount,
  assignRoles,
  checkWinner,
  resolveNightVotes,
  resolveDayVotes,
  applyElimination,
  sanitizeText,
} from '../shared/gameEngine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3001;
const ROOM_IDLE_TTL_MS = 1000 * 60 * 60 * 4; // 4 hours
const MAX_ROOMS = 500;
const MAX_SOCKETS_PER_IP = 60;
const ROOM_CODE_LENGTH = 8;
const TRUST_PROXY =
  process.env.TRUST_PROXY === 'true' ||
  Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PUBLIC_DOMAIN || process.env.RENDER);

const ALLOWED_ORIGINS_ENV = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

function isOriginAllowed(origin, hostHeader) {
  // Non-browser clients (e.g., curl / Node test clients) or same-origin requests without Origin header
  if (!origin) return true;

  if (ALLOWED_ORIGINS_ENV.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (hostHeader && parsed.host === hostHeader) {
      return true;
    }
    // Allow requests from the packaged Android WebView app origin
    if (origin === 'https://appassets.androidplatform.net') {
      return true;
    }
    if (process.env.NODE_ENV !== 'production') {
      if (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') {
        return true;
      }
      // Allow private LAN / mDNS origins in local development on the server port
      const isPrivateLan =
        /^192\.168\.\d{1,3}\.\d{1,3}$/.test(parsed.hostname) ||
        /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(parsed.hostname) ||
        /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(parsed.hostname) ||
        parsed.hostname.endsWith('.local');
      if (isPrivateLan && parsed.port === String(PORT)) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(num)));
}

function sanitizeSettings(input, playerCount, current = null) {
  const base = current || {
    mafiaCount: 1,
    discussionSeconds: 90,
    votingSeconds: 60,
    nightSeconds: 45,
    anonymousVotes: false,
    revealRoleOnDeath: true,
  };
  const safeInput = input && typeof input === 'object' ? input : {};
  const maxMafia = getMaxMafiaCount(Math.max(MIN_PLAYERS, playerCount));

  return {
    mafiaCount:
      safeInput.mafiaCount !== undefined
        ? clampInt(safeInput.mafiaCount, 1, maxMafia, base.mafiaCount)
        : clampInt(base.mafiaCount, 1, maxMafia, 1),
    discussionSeconds:
      safeInput.discussionSeconds !== undefined
        ? clampInt(safeInput.discussionSeconds, 0, 600, base.discussionSeconds)
        : base.discussionSeconds,
    votingSeconds:
      safeInput.votingSeconds !== undefined
        ? clampInt(safeInput.votingSeconds, 0, 300, base.votingSeconds)
        : base.votingSeconds,
    nightSeconds:
      safeInput.nightSeconds !== undefined
        ? clampInt(safeInput.nightSeconds, 0, 300, base.nightSeconds)
        : base.nightSeconds,
    anonymousVotes:
      safeInput.anonymousVotes !== undefined
        ? Boolean(safeInput.anonymousVotes)
        : base.anonymousVotes,
    revealRoleOnDeath:
      safeInput.revealRoleOnDeath !== undefined
        ? Boolean(safeInput.revealRoleOnDeath)
        : base.revealRoleOnDeath,
  };
}

function safeTokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

const APP_ACCESS_CODE = sanitizeText(process.env.APP_ACCESS_CODE || '', 64);

function hasAccessCodeGate() {
  return APP_ACCESS_CODE.length > 0;
}

function isAuthorizedAccessCode(candidate) {
  if (!hasAccessCodeGate()) return true;
  if (typeof candidate !== 'string') return false;
  const normalized = sanitizeText(candidate, 64);
  if (!normalized) return false;
  return safeTokenEquals(APP_ACCESS_CODE, normalized);
}

function createSlidingRateLimiter(limit, windowMs) {
  const buckets = new Map();
  return {
    consume(key) {
      const now = Date.now();
      const cutoff = now - windowMs;
      const entries = (buckets.get(key) || []).filter((ts) => ts > cutoff);
      if (entries.length >= limit) {
        buckets.set(key, entries);
        return false;
      }
      entries.push(now);
      buckets.set(key, entries);
      return true;
    },
    clear(key) {
      buckets.delete(key);
    },
    prune() {
      const cutoff = Date.now() - windowMs;
      for (const [k, entries] of buckets.entries()) {
        const fresh = entries.filter((ts) => ts > cutoff);
        if (fresh.length === 0) buckets.delete(k);
        else buckets.set(k, fresh);
      }
    },
  };
}

const app = express();
app.disable('x-powered-by');
if (TRUST_PROXY) {
  app.set('trust proxy', 1);
}

const httpApiLimiter = createSlidingRateLimiter(120, 60_000);
const httpPageLimiter = createSlidingRateLimiter(600, 60_000);

function getHttpClientIp(req) {
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "font-src 'self'",
      "img-src 'self' data:",
      "media-src 'self'",
      "connect-src 'self' ws: wss:",
      "manifest-src 'self'",
      "worker-src 'self'",
      "object-src 'none'",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
});

app.use((req, res, next) => {
  if (!httpPageLimiter.consume(getHttpClientIp(req))) {
    return res.status(429).json({ ok: false, error: 'Too many requests.' });
  }
  next();
});

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  if (!httpApiLimiter.consume(getHttpClientIp(req))) {
    return res.status(429).json({ ok: false, error: 'Too many API requests.' });
  }
  next();
});

app.use((req, res, next) => {
  cors({
    origin(origin, callback) {
      if (isOriginAllowed(origin, req.headers.host)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed by CORS'));
    },
    methods: ['GET', 'POST'],
  })(req, res, (err) => {
    if (err) {
      return res.status(403).json({ ok: false, error: 'Forbidden origin' });
    }
    next();
  });
});

app.use(express.json({ limit: '16kb' }));

function isPrivateOrLoopbackHost(host) {
  const clean = String(host || '')
    .trim()
    .replace(/^::ffff:/, '')
    .toLowerCase();
  if (!clean) return false;
  if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(clean)) return true;
  return false;
}

function getPreferredLanIpv4() {
  const interfaces = os.networkInterfaces();
  const candidates = [];
  for (const entries of Object.values(interfaces)) {
    for (const info of entries || []) {
      if (info && info.family === 'IPv4' && !info.internal && isPrivateOrLoopbackHost(info.address)) {
        candidates.push(info.address);
      }
    }
  }
  return (
    candidates.find((ip) => ip.startsWith('192.168.137.') || ip.startsWith('192.168.43.')) ||
    candidates.find((ip) => ip.startsWith('192.168.')) ||
    candidates[0] ||
    '127.0.0.1'
  );
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, accessRequired: hasAccessCodeGate() });
});

app.get('/api/hotspot-info', (req, res) => {
  const clientIp = getHttpClientIp(req);
  const reqHost = String(req.hostname || '');
  const isLocalRequest =
    process.env.NODE_ENV !== 'production' &&
    isPrivateOrLoopbackHost(clientIp) &&
    (isPrivateOrLoopbackHost(reqHost) || reqHost.endsWith('.local'));

  if (!isLocalRequest) {
    return res.json({ ok: false, mode: 'cloud' });
  }

  const hostIp = getPreferredLanIpv4();
  return res.json({
    ok: true,
    mode: 'node-lan',
    hostIp,
    port: PORT,
    joinUrl: `http://${hostIp}:${PORT}`,
  });
});

app.get('/privacy', (_req, res) => {
  res
    .status(200)
    .type('html')
    .send(`<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Privacy Policy — MAFIA</title>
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
    <p>MAFIA is a social deduction party game with no ads, no third-party analytics, and no user accounts.</p>
    <ul>
      <li><strong>Multiplayer Rooms:</strong> Display names, room codes, chat messages, and game votes exist only in server memory during your active game session and are deleted automatically when the room closes or expires.</li>
      <li><strong>Local Storage:</strong> Your device stores only your audio mute setting, optional reconnect tokens for your current room, and an access code if configured.</li>
      <li><strong>Local Pass &amp; Play:</strong> Runs completely offline on your device without sending player data to a server.</li>
    </ul>
    <p><a href="/">Back to MAFIA</a></p>
  </main>
</body>
</html>`);
});

const clientDistDir = path.resolve(__dirname, '../client/dist');
if (fs.existsSync(clientDistDir)) {
  app.use(express.static(clientDistDir));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/socket.io') || req.path.startsWith('/api')) {
      return next();
    }
    res.sendFile(path.join(clientDistDir, 'index.html'));
  });
}

app.use('/api', (_req, res) => {
  res.status(404).json({ ok: false, error: 'API endpoint not found.' });
});

app.use((err, _req, res, _next) => {
  if (err?.type === 'entity.parse.failed' || err?.status === 400) {
    return res.status(400).json({ ok: false, error: 'Invalid JSON payload.' });
  }
  if (err?.type === 'entity.too.large' || err?.status === 413) {
    return res.status(413).json({ ok: false, error: 'Payload too large.' });
  }
  return res.status(500).json({ ok: false, error: 'Internal server error.' });
});

const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 16 * 1024,
  cors: {
    origin(origin, callback) {
      if (isOriginAllowed(origin, null)) {
        return callback(null, true);
      }
      return callback(new Error('Origin not allowed'));
    },
    methods: ['GET', 'POST'],
  },
  allowRequest(req, callback) {
    const origin = req.headers.origin;
    const allowed = isOriginAllowed(origin, req.headers.host);
    callback(allowed ? null : 'Forbidden origin', allowed);
  },
});

const rooms = new Map();
const socketToSeat = new Map(); // socket.id -> { roomCode, playerId }
const ipConnectionCounts = new Map();

const socketEventLimiter = createSlidingRateLimiter(40, 10_000);
const chatRateLimiter = createSlidingRateLimiter(10, 10_000);
const createRoomIpLimiter = createSlidingRateLimiter(8, 60_000);
const failedJoinIpLimiter = createSlidingRateLimiter(12, 60_000);
const failedAccessIpLimiter = createSlidingRateLimiter(10, 60_000);
const connectIpLimiter = createSlidingRateLimiter(60, 60_000);

function getClientIp(socket) {
  if (TRUST_PROXY) {
    const forwarded = socket.handshake.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      const firstIp = forwarded.split(',')[0].trim();
      if (firstIp) return firstIp;
    }
  }
  return socket.handshake.address || 'unknown';
}

function generateRoomCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 25; attempt += 1) {
    let code = '';
    for (let i = 0; i < ROOM_CODE_LENGTH; i += 1) {
      code += alphabet[crypto.randomInt(alphabet.length)];
    }
    if (!rooms.has(code)) return code;
  }
  return crypto.randomBytes(6).toString('hex').toUpperCase();
}

function generateId(prefix = 'id') {
  return `${prefix}_${crypto.randomBytes(8).toString('hex')}`;
}

function generateToken() {
  return `tok_${crypto.randomBytes(24).toString('base64url')}`;
}

function addPublicLog(room, text, system = true, sender = null) {
  room.publicMessages.push({
    id: generateId('msg'),
    senderId: sender?.id || null,
    senderName: sender?.name || 'Narrator',
    text,
    system,
    timestamp: Date.now(),
  });
  if (room.publicMessages.length > 150) {
    room.publicMessages.shift();
  }
}

function addMafiaLog(room, sender, text) {
  room.mafiaMessages.push({
    id: generateId('mmsg'),
    senderId: sender.id,
    senderName: sender.name,
    text,
    timestamp: Date.now(),
  });
  if (room.mafiaMessages.length > 100) {
    room.mafiaMessages.shift();
  }
}

function clearPhaseTimer(room) {
  if (room.phaseTimer) {
    clearTimeout(room.phaseTimer);
    room.phaseTimer = null;
  }
  room.phaseEndsAt = null;
}

function schedulePhaseTimer(room, seconds, onTimeout) {
  clearPhaseTimer(room);
  if (!seconds || seconds <= 0) return;
  room.phaseEndsAt = Date.now() + seconds * 1000;
  room.phaseTimer = setTimeout(() => {
    room.phaseTimer = null;
    room.phaseEndsAt = null;
    onTimeout();
  }, seconds * 1000);
}

function serializeRoomForPlayer(room, viewerId) {
  const viewer = room.players.find((p) => p.id === viewerId) || null;
  const isGameOver = room.phase === PHASES.GAME_OVER;
  const viewerIsMafia = viewer?.role === ROLES.MAFIA;

  const players = room.players.map((p) => {
    const canSeeRole =
      isGameOver ||
      p.id === viewerId ||
      (viewerIsMafia && p.role === ROLES.MAFIA) ||
      (!p.alive && room.settings.revealRoleOnDeath);

    return {
      id: p.id,
      name: p.name,
      connected: p.connected,
      alive: p.alive,
      role: canSeeRole ? p.role : null,
      eliminatedOnRound: p.eliminatedOnRound,
      eliminatedBy: p.eliminatedBy,
      readyNext: room.readyNextIds.has(p.id),
      hasVotedDay: Object.hasOwn(room.dayVotes, p.id),
      hasVotedNight: viewerIsMafia || isGameOver ? Object.hasOwn(room.nightVotes, p.id) : false,
    };
  });

  // Never leak individual voter identities when anonymousVotes is enabled unless the game has ended
  const dayVotesPublic =
    !room.settings.anonymousVotes || isGameOver
      ? { ...room.dayVotes }
      : {};

  return {
    code: room.code,
    hostId: room.hostId,
    phase: room.phase,
    round: room.round,
    settings: room.settings,
    phaseEndsAt: room.phaseEndsAt,
    myPlayerId: viewerId,
    myRole: viewer?.role || null,
    myDayVote: Object.hasOwn(room.dayVotes, viewerId) ? room.dayVotes[viewerId] : null,
    myNightVote:
      viewerIsMafia && Object.hasOwn(room.nightVotes, viewerId)
        ? room.nightVotes[viewerId]
        : null,
    players,
    dayVotes: dayVotesPublic,
    nightVotes: viewerIsMafia || isGameOver ? { ...room.nightVotes } : {},
    lastEvent: room.lastEvent,
    winnerInfo: room.winnerInfo,
    publicMessages: room.publicMessages,
    mafiaMessages: viewerIsMafia || isGameOver ? room.mafiaMessages : [],
    history: room.history,
  };
}

function broadcastRoom(room) {
  room.updatedAt = Date.now();
  for (const player of room.players) {
    if (player.socketId) {
      io.to(player.socketId).emit('room:state', serializeRoomForPlayer(room, player.id));
    }
  }
}

function enterNightPhase(room) {
  clearPhaseTimer(room);
  room.phase = PHASES.NIGHT;
  room.nightVotes = Object.create(null);
  room.dayVotes = Object.create(null);
  room.readyNextIds.clear();
  addPublicLog(room, `Night ${room.round} has fallen. The town sleeps while the Mafia conspire.`);

  schedulePhaseTimer(room, room.settings.nightSeconds, () => {
    finishNightPhase(room);
  });
  broadcastRoom(room);
}

function finishNightPhase(room) {
  if (room.phase !== PHASES.NIGHT) return;
  clearPhaseTimer(room);

  const { eliminatedId, voteCounts } = resolveNightVotes(room.players, room.nightVotes);
  const { players: nextPlayers, eliminatedPlayer } = applyElimination(
    room.players,
    eliminatedId,
    room.round,
    'mafia'
  );
  room.players = nextPlayers;

  const message = eliminatedPlayer
    ? `${eliminatedPlayer.name} was eliminated during the night.`
    : 'Dawn breaks — miraculously, nobody was eliminated during the night.';

  room.lastEvent = {
    type: 'night',
    eliminatedId: eliminatedPlayer?.id || null,
    eliminatedName: eliminatedPlayer?.name || null,
    eliminatedRole: room.settings.revealRoleOnDeath ? eliminatedPlayer?.role || null : null,
    voteCounts,
    message,
  };
  room.history.push({ round: room.round, phase: 'night', text: message });
  addPublicLog(room, message);

  const winnerInfo = checkWinner(room.players);
  if (winnerInfo) {
    room.winnerInfo = winnerInfo;
    room.phase = PHASES.GAME_OVER;
    addPublicLog(room, `${winnerInfo.winner === ROLES.MAFIA ? 'Mafia' : 'Civilians'} win! ${winnerInfo.reason}`);
    broadcastRoom(room);
    return;
  }

  room.phase = PHASES.DAWN;
  room.readyNextIds.clear();
  broadcastRoom(room);
}

function enterDayDiscussion(room) {
  clearPhaseTimer(room);
  room.phase = PHASES.DAY_DISCUSSION;
  room.readyNextIds.clear();
  addPublicLog(room, `Day ${room.round} discussion has begun. Find the Mafia!`);

  schedulePhaseTimer(room, room.settings.discussionSeconds, () => {
    enterDayVoting(room);
  });
  broadcastRoom(room);
}

function enterDayVoting(room) {
  clearPhaseTimer(room);
  room.phase = PHASES.DAY_VOTING;
  room.dayVotes = Object.create(null);
  room.readyNextIds.clear();
  addPublicLog(room, `Voting is open for Day ${room.round}. Cast your ballot!`);

  schedulePhaseTimer(room, room.settings.votingSeconds, () => {
    finishDayVoting(room);
  });
  broadcastRoom(room);
}

function finishDayVoting(room) {
  if (room.phase !== PHASES.DAY_VOTING) return;
  clearPhaseTimer(room);

  const resolution = resolveDayVotes(room.players, room.dayVotes);
  const { players: nextPlayers, eliminatedPlayer } = applyElimination(
    room.players,
    resolution.eliminatedId,
    room.round,
    'town'
  );
  room.players = nextPlayers;

  const message = eliminatedPlayer
    ? `${eliminatedPlayer.name} was voted out by the town.`
    : resolution.reason;

  room.lastEvent = {
    type: 'day',
    eliminatedId: eliminatedPlayer?.id || null,
    eliminatedName: eliminatedPlayer?.name || null,
    eliminatedRole: room.settings.revealRoleOnDeath ? eliminatedPlayer?.role || null : null,
    voteCounts: resolution.voteCounts,
    wasTie: resolution.wasTie,
    wasSkipped: resolution.wasSkipped,
    message,
  };
  room.history.push({ round: room.round, phase: 'day', text: message });
  addPublicLog(room, message);

  const winnerInfo = checkWinner(room.players);
  if (winnerInfo) {
    room.winnerInfo = winnerInfo;
    room.phase = PHASES.GAME_OVER;
    addPublicLog(room, `${winnerInfo.winner === ROLES.MAFIA ? 'Mafia' : 'Civilians'} win! ${winnerInfo.reason}`);
    broadcastRoom(room);
    return;
  }

  room.phase = PHASES.DAY_RESULT;
  room.readyNextIds.clear();
  broadcastRoom(room);
}

function startNewGame(room) {
  if (room.players.length < MIN_PLAYERS) {
    return `Need at least ${MIN_PLAYERS} players to start.`;
  }

  clearPhaseTimer(room);
  const clampedMafia = clampInt(
    room.settings.mafiaCount,
    1,
    getMaxMafiaCount(room.players.length),
    1
  );
  room.settings.mafiaCount = clampedMafia;

  room.players = assignRoles(room.players, clampedMafia);
  room.round = 1;
  room.nightVotes = Object.create(null);
  room.dayVotes = Object.create(null);
  room.readyNextIds.clear();
  room.lastEvent = null;
  room.winnerInfo = null;
  room.mafiaMessages = [];
  room.history = [];
  room.phase = PHASES.ROLE_REVEAL;

  addPublicLog(
    room,
    `Game started with ${room.players.length} players (${clampedMafia} Mafia, ${room.players.length - clampedMafia} Civilians). Check your secret role!`
  );
  broadcastRoom(room);
  return null;
}

function getSeat(socket) {
  const seat = socketToSeat.get(socket.id);
  if (!seat) return null;
  const room = rooms.get(seat.roomCode);
  if (!room) return null;
  const player = room.players.find((p) => p.id === seat.playerId);
  if (!player) return null;
  return { room, player };
}

function detachSocketSeat(socket, reason = 'left') {
  const seat = getSeat(socket);
  socketToSeat.delete(socket.id);
  if (!seat) return;
  const { room, player } = seat;

  if (room.phase === PHASES.LOBBY && reason === 'left') {
    room.players = room.players.filter((p) => p.id !== player.id);
    room.settings.mafiaCount = Math.min(
      getMaxMafiaCount(Math.max(MIN_PLAYERS, room.players.length)),
      room.settings.mafiaCount
    );
    addPublicLog(room, `${player.name} left the room.`);
  } else {
    player.connected = false;
    player.socketId = null;
    if (reason === 'left') {
      addPublicLog(room, `${player.name} disconnected.`);
    }
  }

  if (room.hostId === player.id) {
    const nextHost = room.players.find((p) => p.connected) || room.players[0];
    if (nextHost) {
      room.hostId = nextHost.id;
      addPublicLog(room, `${nextHost.name} is now the host.`);
    }
  }

  if (room.players.length === 0) {
    clearPhaseTimer(room);
    rooms.delete(room.code);
  } else {
    broadcastRoom(room);
  }
}

io.use((socket, next) => {
  const ip = getClientIp(socket);
  if (!connectIpLimiter.consume(ip)) {
    return next(new Error('RATE_LIMITED'));
  }
  if (!hasAccessCodeGate()) {
    return next();
  }
  const candidate = socket.handshake.auth?.accessCode;
  if (isAuthorizedAccessCode(candidate)) {
    return next();
  }
  if (!failedAccessIpLimiter.consume(ip)) {
    return next(new Error('ACCESS_RATE_LIMITED'));
  }
  return next(new Error('ACCESS_CODE_REQUIRED'));
});

io.on('connection', (socket) => {
  const ip = getClientIp(socket);
  const currentConnections = ipConnectionCounts.get(ip) || 0;
  if (currentConnections >= MAX_SOCKETS_PER_IP) {
    socket.disconnect(true);
    return;
  }
  ipConnectionCounts.set(ip, currentConnections + 1);

  socket.use(([_event, _payload, ack], next) => {
    if (!socketEventLimiter.consume(socket.id)) {
      if (typeof ack === 'function') {
        ack({ ok: false, error: 'Too many requests. Please slow down.' });
      }
      return;
    }
    next();
  });

  socket.on('room:create', (payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    if (!payload || typeof payload !== 'object') {
      return cb({ ok: false, error: 'Invalid request.' });
    }
    if (!createRoomIpLimiter.consume(ip)) {
      return cb({ ok: false, error: 'Room creation limit reached. Please wait a minute.' });
    }
    if (rooms.size >= MAX_ROOMS) {
      return cb({ ok: false, error: 'Server is at capacity. Please try again later.' });
    }

    const cleanName = sanitizeText(payload.name, 24);
    if (!cleanName) {
      return cb({ ok: false, error: 'Please enter your name.' });
    }

    detachSocketSeat(socket, 'left');

    const code = generateRoomCode();
    const playerId = generateId('p');
    const token = generateToken();

    const room = {
      code,
      hostId: playerId,
      phase: PHASES.LOBBY,
      round: 0,
      settings: sanitizeSettings(payload.settings, MIN_PLAYERS),
      players: [
        {
          id: playerId,
          token,
          name: cleanName,
          socketId: socket.id,
          connected: true,
          role: null,
          alive: true,
          eliminatedOnRound: null,
          eliminatedBy: null,
        },
      ],
      nightVotes: Object.create(null),
      dayVotes: Object.create(null),
      readyNextIds: new Set(),
      lastEvent: null,
      winnerInfo: null,
      publicMessages: [],
      mafiaMessages: [],
      history: [],
      phaseTimer: null,
      phaseEndsAt: null,
      updatedAt: Date.now(),
    };

    addPublicLog(room, `${cleanName} created room ${code}.`);
    rooms.set(code, room);
    socketToSeat.set(socket.id, { roomCode: code, playerId });

    cb({ ok: true, code, playerId, token });
    broadcastRoom(room);
  });

  socket.on('room:join', (payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    if (!payload || typeof payload !== 'object') {
      return cb({ ok: false, error: 'Invalid request.' });
    }

    const cleanCode = sanitizeText(payload.code, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
    const room = rooms.get(cleanCode);
    if (!room) {
      if (!failedJoinIpLimiter.consume(ip)) {
        return cb({ ok: false, error: 'Too many failed join attempts. Please wait.' });
      }
      return cb({ ok: false, error: `Room "${cleanCode}" was not found.` });
    }

    // Reconnect existing player by high-entropy token (constant-time comparison)
    if (typeof payload.token === 'string' && payload.token.length > 0) {
      const existing = room.players.find((p) => safeTokenEquals(p.token, payload.token));
      if (existing) {
        detachSocketSeat(socket, 'left');
        if (existing.socketId && existing.socketId !== socket.id) {
          const oldSocket = io.sockets.sockets.get(existing.socketId);
          socketToSeat.delete(existing.socketId);
          oldSocket?.disconnect(true);
        }
        existing.socketId = socket.id;
        existing.connected = true;
        socketToSeat.set(socket.id, { roomCode: room.code, playerId: existing.id });
        cb({ ok: true, code: room.code, playerId: existing.id, token: existing.token, reconnected: true });
        broadcastRoom(room);
        return;
      }
      if (!failedJoinIpLimiter.consume(ip)) {
        return cb({ ok: false, error: 'Too many failed join attempts. Please wait.' });
      }
      return cb({ ok: false, error: 'Session expired or invalid.' });
    }

    if (room.phase !== PHASES.LOBBY) {
      return cb({ ok: false, error: 'Game already in progress in this room.' });
    }

    const cleanName = sanitizeText(payload.name, 24);
    if (!cleanName) {
      return cb({ ok: false, error: 'Please enter your name.' });
    }
    if (room.players.length >= MAX_PLAYERS) {
      return cb({ ok: false, error: `Room is full (max ${MAX_PLAYERS} players).` });
    }
    if (room.players.some((p) => p.name.toLowerCase() === cleanName.toLowerCase())) {
      return cb({ ok: false, error: 'That name is already taken in this room.' });
    }

    detachSocketSeat(socket, 'left');

    const playerId = generateId('p');
    const newToken = generateToken();
    room.players.push({
      id: playerId,
      token: newToken,
      name: cleanName,
      socketId: socket.id,
      connected: true,
      role: null,
      alive: true,
      eliminatedOnRound: null,
      eliminatedBy: null,
    });

    room.settings.mafiaCount = Math.min(
      getMaxMafiaCount(room.players.length),
      Math.max(room.settings.mafiaCount, getRecommendedMafiaCount(room.players.length))
    );

    socketToSeat.set(socket.id, { roomCode: room.code, playerId });
    addPublicLog(room, `${cleanName} joined the room.`);
    cb({ ok: true, code: room.code, playerId, token: newToken });
    broadcastRoom(room);
  });

  socket.on('room:updateSettings', (patch, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.hostId !== player.id) return cb({ ok: false, error: 'Only host can change settings.' });
    if (room.phase !== PHASES.LOBBY) return cb({ ok: false, error: 'Settings can only change in lobby.' });
    if (!patch || typeof patch !== 'object') return cb({ ok: false, error: 'Invalid settings.' });

    room.settings = sanitizeSettings(patch, room.players.length, room.settings);
    broadcastRoom(room);
    cb({ ok: true });
  });

  socket.on('room:kick', (payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.hostId !== player.id) return cb({ ok: false, error: 'Only host can remove players.' });
    if (room.phase !== PHASES.LOBBY) return cb({ ok: false, error: 'Can only remove players in lobby.' });

    const targetId = typeof payload?.targetId === 'string' ? payload.targetId : '';
    if (!targetId || targetId === player.id) return cb({ ok: false, error: 'Invalid player target.' });

    const target = room.players.find((p) => p.id === targetId);
    if (!target) return cb({ ok: false, error: 'Player not found.' });

    room.players = room.players.filter((p) => p.id !== targetId);
    room.settings.mafiaCount = Math.min(
      getMaxMafiaCount(Math.max(MIN_PLAYERS, room.players.length)),
      room.settings.mafiaCount
    );
    if (target.socketId) {
      socketToSeat.delete(target.socketId);
      io.to(target.socketId).emit('room:kicked', { message: 'You were removed from the room by the host.' });
    }
    addPublicLog(room, `${target.name} was removed from the lobby.`);
    broadcastRoom(room);
    cb({ ok: true });
  });

  socket.on('game:start', (_payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.hostId !== player.id) return cb({ ok: false, error: 'Only host can start the game.' });
    if (room.phase !== PHASES.LOBBY) return cb({ ok: false, error: 'Game has already started.' });

    const error = startNewGame(room);
    if (error) return cb({ ok: false, error });
    cb({ ok: true });
  });

  socket.on('game:returnToLobby', (_payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.hostId !== player.id) return cb({ ok: false, error: 'Only host can return to lobby.' });

    clearPhaseTimer(room);
    room.phase = PHASES.LOBBY;
    room.round = 0;
    room.nightVotes = Object.create(null);
    room.dayVotes = Object.create(null);
    room.readyNextIds.clear();
    room.lastEvent = null;
    room.winnerInfo = null;
    room.mafiaMessages = [];
    room.players = room.players.map((p) => ({
      ...p,
      role: null,
      alive: true,
      eliminatedOnRound: null,
      eliminatedBy: null,
    }));
    addPublicLog(room, 'Returned to lobby for a new round.');
    broadcastRoom(room);
    cb({ ok: true });
  });

  socket.on('game:readyNext', (_payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;

    if (room.phase === PHASES.ROLE_REVEAL) {
      room.readyNextIds.add(player.id);
      const connectedPlayers = room.players.filter((p) => p.connected);
      if (connectedPlayers.length > 0 && connectedPlayers.every((p) => room.readyNextIds.has(p.id))) {
        enterNightPhase(room);
      } else {
        broadcastRoom(room);
      }
      return cb({ ok: true });
    }

    if (!player.alive) {
      return cb({ ok: false, error: 'Eliminated players cannot advance the phase.' });
    }

    if (room.phase === PHASES.DAWN) {
      room.readyNextIds.add(player.id);
      const activeLiving = room.players.filter((p) => p.alive && p.connected);
      if (activeLiving.length > 0 && activeLiving.every((p) => room.readyNextIds.has(p.id))) {
        enterDayDiscussion(room);
      } else {
        broadcastRoom(room);
      }
      return cb({ ok: true });
    }

    if (room.phase === PHASES.DAY_DISCUSSION) {
      room.readyNextIds.add(player.id);
      const activeLiving = room.players.filter((p) => p.alive && p.connected);
      const majority = Math.floor(activeLiving.length / 2) + 1;
      if (room.readyNextIds.size >= majority) {
        enterDayVoting(room);
      } else {
        broadcastRoom(room);
      }
      return cb({ ok: true });
    }

    if (room.phase === PHASES.DAY_RESULT) {
      room.readyNextIds.add(player.id);
      const activeLiving = room.players.filter((p) => p.alive && p.connected);
      if (activeLiving.length > 0 && activeLiving.every((p) => room.readyNextIds.has(p.id))) {
        room.round += 1;
        enterNightPhase(room);
      } else {
        broadcastRoom(room);
      }
      return cb({ ok: true });
    }

    cb({ ok: false, error: 'Nothing to advance right now.' });
  });

  socket.on('game:hostAdvance', (_payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.hostId !== player.id) return cb({ ok: false, error: 'Only host can force advance.' });

    if (room.phase === PHASES.ROLE_REVEAL) {
      enterNightPhase(room);
    } else if (room.phase === PHASES.NIGHT) {
      finishNightPhase(room);
    } else if (room.phase === PHASES.DAWN) {
      enterDayDiscussion(room);
    } else if (room.phase === PHASES.DAY_DISCUSSION) {
      enterDayVoting(room);
    } else if (room.phase === PHASES.DAY_VOTING) {
      finishDayVoting(room);
    } else if (room.phase === PHASES.DAY_RESULT) {
      room.round += 1;
      enterNightPhase(room);
    }
    cb({ ok: true });
  });

  socket.on('game:nightVote', (payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.phase !== PHASES.NIGHT) return cb({ ok: false, error: 'Not night phase.' });
    if (!player.alive || player.role !== ROLES.MAFIA) {
      return cb({ ok: false, error: 'Only living Mafia can select a night target.' });
    }

    const targetId = typeof payload?.targetId === 'string' ? payload.targetId : '';
    const target = room.players.find((p) => p.id === targetId && p.alive && p.role === ROLES.CIVILIAN);
    if (!target) {
      return cb({ ok: false, error: 'Invalid night target.' });
    }

    room.nightVotes[player.id] = target.id;

    const livingMafia = room.players.filter((p) => p.alive && p.role === ROLES.MAFIA);
    if (livingMafia.every((m) => Object.hasOwn(room.nightVotes, m.id))) {
      finishNightPhase(room);
    } else {
      broadcastRoom(room);
    }
    cb({ ok: true });
  });

  socket.on('game:dayVote', (payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;
    if (room.phase !== PHASES.DAY_VOTING) return cb({ ok: false, error: 'Voting is not open.' });
    if (!player.alive) return cb({ ok: false, error: 'Eliminated players cannot vote.' });

    const targetId = typeof payload?.targetId === 'string' ? payload.targetId : '';
    if (!targetId) return cb({ ok: false, error: 'Invalid vote target.' });

    if (targetId !== 'skip') {
      const target = room.players.find((p) => p.id === targetId && p.alive);
      if (!target) return cb({ ok: false, error: 'Invalid vote target.' });
    }

    room.dayVotes[player.id] = targetId;

    const livingPlayers = room.players.filter((p) => p.alive);
    if (livingPlayers.every((p) => Object.hasOwn(room.dayVotes, p.id))) {
      finishDayVoting(room);
    } else {
      broadcastRoom(room);
    }
    cb({ ok: true });
  });

  socket.on('chat:send', (payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    const seat = getSeat(socket);
    if (!seat) return cb({ ok: false, error: 'Not in a room.' });
    const { room, player } = seat;

    if (!chatRateLimiter.consume(socket.id)) {
      return cb({ ok: false, error: 'Sending messages too fast. Please wait a moment.' });
    }

    const cleanText = sanitizeText(payload?.text, 280);
    if (!cleanText) return cb({ ok: false, error: 'Empty message.' });

    if (payload?.channel === 'mafia') {
      if (player.role !== ROLES.MAFIA || !player.alive) {
        return cb({ ok: false, error: 'Only living Mafia can use Mafia chat.' });
      }
      addMafiaLog(room, player, cleanText);
      broadcastRoom(room);
      return cb({ ok: true });
    }

    if (room.phase !== PHASES.LOBBY && room.phase !== PHASES.GAME_OVER && !player.alive) {
      return cb({ ok: false, error: 'Eliminated players cannot chat during active rounds.' });
    }

    addPublicLog(room, cleanText, false, player);
    broadcastRoom(room);
    cb({ ok: true });
  });

  socket.on('room:leave', (_payload, ack) => {
    const cb = typeof ack === 'function' ? ack : () => {};
    detachSocketSeat(socket, 'left');
    cb({ ok: true });
  });

  socket.on('disconnect', () => {
    const count = ipConnectionCounts.get(ip) || 1;
    if (count <= 1) ipConnectionCounts.delete(ip);
    else ipConnectionCounts.set(ip, count - 1);

    socketEventLimiter.clear(socket.id);
    chatRateLimiter.clear(socket.id);
    detachSocketSeat(socket, 'disconnect');
  });
});

const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms.entries()) {
    const anyConnected = room.players.some((p) => p.connected);
    if (!anyConnected && now - room.updatedAt > ROOM_IDLE_TTL_MS) {
      clearPhaseTimer(room);
      rooms.delete(code);
    }
  }
  socketEventLimiter.prune();
  chatRateLimiter.prune();
  createRoomIpLimiter.prune();
  failedJoinIpLimiter.prune();
  failedAccessIpLimiter.prune();
  connectIpLimiter.prune();
  httpApiLimiter.prune();
  httpPageLimiter.prune();
}, 1000 * 60 * 15).unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Mafia server listening on http://localhost:${PORT}`);
});

function shutdownGracefully(signal) {
  console.log(`Received ${signal}, shutting down Mafia server...`);
  clearInterval(cleanupInterval);
  for (const room of rooms.values()) {
    clearPhaseTimer(room);
  }
  io.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}

process.on('SIGTERM', () => shutdownGracefully('SIGTERM'));
process.on('SIGINT', () => shutdownGracefully('SIGINT'));
