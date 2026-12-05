/**
 * Shared pure game engine for Mafia (Mafia vs Civilian).
 * Used by both the multiplayer Socket.IO server and the local Pass-and-Play client.
 */

export const ROLES = {
  MAFIA: 'mafia',
  CIVILIAN: 'civilian',
};

export const PHASES = {
  LOBBY: 'lobby',
  ROLE_REVEAL: 'role_reveal',
  NIGHT: 'night',
  DAWN: 'dawn',
  DAY_DISCUSSION: 'day_discussion',
  DAY_VOTING: 'day_voting',
  DAY_RESULT: 'day_result',
  GAME_OVER: 'game_over',
};

export const MIN_PLAYERS = 4;
export const MAX_PLAYERS = 21;

/**
 * Strips ASCII control chars, zero-width chars, and Unicode bidi override chars,
 * trims whitespace, and clamps length for safe plain-text display.
 */
export function sanitizeText(value, maxLength) {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim()
    .slice(0, maxLength);
}

/**
 * Returns the recommended Mafia count for a given number of players.
 * Keeps Civilians strictly outnumbering Mafia while staying balanced.
 */
export function getRecommendedMafiaCount(playerCount) {
  if (playerCount < MIN_PLAYERS) return 1;
  return Math.max(1, Math.min(getMaxMafiaCount(playerCount), Math.floor(playerCount / 4)));
}

/**
 * Returns the maximum allowed Mafia count so Civilians strictly outnumber Mafia at start.
 */
export function getMaxMafiaCount(playerCount) {
  return Math.max(1, Math.floor((playerCount - 1) / 2));
}

/**
 * Fisher-Yates shuffle returning a new array.
 */
export function shuffleArray(items, rng = Math.random) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Assigns Mafia and Civilian roles to a list of player descriptors.
 * Each input player only needs `{ id, name }`, and any extra fields are preserved.
 */
export function assignRoles(players, requestedMafiaCount, rng = Math.random) {
  if (!Array.isArray(players) || players.length < MIN_PLAYERS) {
    throw new Error(`At least ${MIN_PLAYERS} players are required to start.`);
  }
  if (players.length > MAX_PLAYERS) {
    throw new Error(`Maximum ${MAX_PLAYERS} players supported.`);
  }

  const maxMafia = getMaxMafiaCount(players.length);
  const mafiaCount = Math.max(1, Math.min(maxMafia, Number(requestedMafiaCount) || 1));

  const rolePool = [
    ...Array(mafiaCount).fill(ROLES.MAFIA),
    ...Array(players.length - mafiaCount).fill(ROLES.CIVILIAN),
  ];
  const shuffledRoles = shuffleArray(rolePool, rng);

  return players.map((player, index) => ({
    ...player,
    role: shuffledRoles[index],
    alive: true,
    eliminatedOnRound: null,
    eliminatedBy: null, // 'mafia' | 'town' | null
  }));
}

/**
 * Evaluates whether either faction has won based on living players.
 * Returns null if the game continues, or `{ winner, reason, mafiaAlive, civilianAlive }`.
 */
export function checkWinner(players) {
  const living = players.filter((p) => p.alive);
  const mafiaAlive = living.filter((p) => p.role === ROLES.MAFIA).length;
  const civilianAlive = living.filter((p) => p.role === ROLES.CIVILIAN).length;

  if (mafiaAlive === 0) {
    return {
      winner: ROLES.CIVILIAN,
      reason: 'All Mafia members have been eliminated.',
      mafiaAlive,
      civilianAlive,
    };
  }

  if (mafiaAlive >= civilianAlive) {
    return {
      winner: ROLES.MAFIA,
      reason: 'Mafia now equal or outnumber the Civilians.',
      mafiaAlive,
      civilianAlive,
    };
  }

  return null;
}

/**
 * Resolves night Mafia votes (`{ [mafiaPlayerId]: targetPlayerId }`).
 * Only votes from living Mafia targeting living Civilians count.
 * Ties among top-voted targets break randomly (via `rng`).
 */
export function resolveNightVotes(players, nightVotes, rng = Math.random) {
  const livingMafiaIds = new Set(
    players.filter((p) => p.alive && p.role === ROLES.MAFIA).map((p) => p.id)
  );
  const livingCivilianIds = new Set(
    players.filter((p) => p.alive && p.role === ROLES.CIVILIAN).map((p) => p.id)
  );

  const counts = new Map();
  for (const [voterId, targetId] of Object.entries(nightVotes || {})) {
    if (!livingMafiaIds.has(voterId)) continue;
    if (!livingCivilianIds.has(targetId)) continue;
    counts.set(targetId, (counts.get(targetId) || 0) + 1);
  }

  if (counts.size === 0) {
    return { eliminatedId: null, voteCounts: {} };
  }

  let maxVotes = 0;
  for (const count of counts.values()) {
    if (count > maxVotes) maxVotes = count;
  }

  const topTargets = [...counts.entries()]
    .filter(([, count]) => count === maxVotes)
    .map(([targetId]) => targetId);

  const chosenIndex = Math.floor(rng() * topTargets.length);
  const eliminatedId = topTargets[chosenIndex];

  return {
    eliminatedId,
    voteCounts: Object.fromEntries(counts),
  };
}

/**
 * Resolves Day voting (`{ [voterId]: targetPlayerId | 'skip' }`).
 * Only votes from living players count.
 * If 'skip' has the most votes or ties for most votes, or if two players tie for most votes,
 * nobody is eliminated.
 */
export function resolveDayVotes(players, dayVotes) {
  const livingIds = new Set(players.filter((p) => p.alive).map((p) => p.id));
  const counts = new Map();

  for (const [voterId, targetId] of Object.entries(dayVotes || {})) {
    if (!livingIds.has(voterId)) continue;
    if (targetId !== 'skip' && !livingIds.has(targetId)) continue;
    counts.set(targetId, (counts.get(targetId) || 0) + 1);
  }

  if (counts.size === 0) {
    return {
      eliminatedId: null,
      reason: 'No votes were cast. Nobody was eliminated.',
      voteCounts: {},
      wasTie: false,
      wasSkipped: true,
    };
  }

  let maxVotes = 0;
  for (const count of counts.values()) {
    if (count > maxVotes) maxVotes = count;
  }

  const leaders = [...counts.entries()]
    .filter(([, count]) => count === maxVotes)
    .map(([targetId]) => targetId);

  if (leaders.length > 1) {
    return {
      eliminatedId: null,
      reason: 'The town vote ended in a tie. Nobody was eliminated.',
      voteCounts: Object.fromEntries(counts),
      wasTie: true,
      wasSkipped: false,
    };
  }

  const winnerTarget = leaders[0];
  if (winnerTarget === 'skip') {
    return {
      eliminatedId: null,
      reason: 'The town voted to skip elimination today.',
      voteCounts: Object.fromEntries(counts),
      wasTie: false,
      wasSkipped: true,
    };
  }

  return {
    eliminatedId: winnerTarget,
    reason: null,
    voteCounts: Object.fromEntries(counts),
    wasTie: false,
    wasSkipped: false,
  };
}

/**
 * Marks a player eliminated if `targetId` is valid and living.
 * Returns `{ players, eliminatedPlayer }`.
 */
export function applyElimination(players, targetId, round, eliminatedBy) {
  if (!targetId) {
    return { players, eliminatedPlayer: null };
  }

  let eliminatedPlayer = null;
  const nextPlayers = players.map((p) => {
    if (p.id === targetId && p.alive) {
      eliminatedPlayer = {
        ...p,
        alive: false,
        eliminatedOnRound: round,
        eliminatedBy,
      };
      return eliminatedPlayer;
    }
    return p;
  });

  return { players: nextPlayers, eliminatedPlayer };
}
