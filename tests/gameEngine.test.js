import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ROLES,
  MIN_PLAYERS,
  MAX_PLAYERS,
  getMaxMafiaCount,
  getRecommendedMafiaCount,
  assignRoles,
  checkWinner,
  resolveNightVotes,
  resolveDayVotes,
  applyElimination,
} from '../shared/gameEngine.js';

function makePlayers(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    name: `Player ${i + 1}`,
  }));
}

test('getMaxMafiaCount and getRecommendedMafiaCount enforce civilian majority', () => {
  assert.equal(getMaxMafiaCount(4), 1);
  assert.equal(getMaxMafiaCount(5), 2);
  assert.equal(getMaxMafiaCount(6), 2);
  assert.equal(getMaxMafiaCount(7), 3);

  assert.equal(getRecommendedMafiaCount(4), 1);
  assert.equal(getRecommendedMafiaCount(8), 2);
});

test('assignRoles requires at least MIN_PLAYERS and assigns exact counts', () => {
  assert.throws(() => assignRoles(makePlayers(MIN_PLAYERS - 1), 1));

  const assigned = assignRoles(makePlayers(7), 2);
  assert.equal(assigned.length, 7);
  const mafia = assigned.filter((p) => p.role === ROLES.MAFIA);
  const civilians = assigned.filter((p) => p.role === ROLES.CIVILIAN);
  assert.equal(mafia.length, 2);
  assert.equal(civilians.length, 5);
  assert.ok(assigned.every((p) => p.alive === true));
});

test('assignRoles clamps excessive mafia count so civilians strictly outnumber mafia', () => {
  const assigned = assignRoles(makePlayers(6), 5);
  const mafia = assigned.filter((p) => p.role === ROLES.MAFIA);
  assert.equal(mafia.length, 2);
});

test('checkWinner detects civilian victory, mafia parity victory, and ongoing state', () => {
  const ongoing = [
    { id: '1', role: ROLES.MAFIA, alive: true },
    { id: '2', role: ROLES.CIVILIAN, alive: true },
    { id: '3', role: ROLES.CIVILIAN, alive: true },
  ];
  assert.equal(checkWinner(ongoing), null);

  const civilianWin = [
    { id: '1', role: ROLES.MAFIA, alive: false },
    { id: '2', role: ROLES.CIVILIAN, alive: true },
    { id: '3', role: ROLES.CIVILIAN, alive: true },
  ];
  assert.equal(checkWinner(civilianWin).winner, ROLES.CIVILIAN);

  const mafiaParityWin = [
    { id: '1', role: ROLES.MAFIA, alive: true },
    { id: '2', role: ROLES.CIVILIAN, alive: true },
    { id: '3', role: ROLES.CIVILIAN, alive: false },
  ];
  assert.equal(checkWinner(mafiaParityWin).winner, ROLES.MAFIA);
});

test('resolveNightVotes picks majority civilian target and ignores invalid voters/targets', () => {
  const players = [
    { id: 'm1', role: ROLES.MAFIA, alive: true },
    { id: 'm2', role: ROLES.MAFIA, alive: true },
    { id: 'm3', role: ROLES.MAFIA, alive: false },
    { id: 'c1', role: ROLES.CIVILIAN, alive: true },
    { id: 'c2', role: ROLES.CIVILIAN, alive: true },
  ];

  const result = resolveNightVotes(players, {
    m1: 'c2',
    m2: 'c2',
    m3: 'c1', // dead mafia ignored
    c1: 'c2', // civilian ignored
  });

  assert.equal(result.eliminatedId, 'c2');
  assert.deepEqual(result.voteCounts, { c2: 2 });
});

test('resolveNightVotes breaks ties deterministically via rng', () => {
  const players = [
    { id: 'm1', role: ROLES.MAFIA, alive: true },
    { id: 'm2', role: ROLES.MAFIA, alive: true },
    { id: 'c1', role: ROLES.CIVILIAN, alive: true },
    { id: 'c2', role: ROLES.CIVILIAN, alive: true },
  ];

  const first = resolveNightVotes(players, { m1: 'c1', m2: 'c2' }, () => 0.0);
  assert.equal(first.eliminatedId, 'c1');

  const second = resolveNightVotes(players, { m1: 'c1', m2: 'c2' }, () => 0.99);
  assert.equal(second.eliminatedId, 'c2');
});

test('resolveDayVotes handles clear majority, ties, and skip votes', () => {
  const players = [
    { id: 'p1', role: ROLES.MAFIA, alive: true },
    { id: 'p2', role: ROLES.CIVILIAN, alive: true },
    { id: 'p3', role: ROLES.CIVILIAN, alive: true },
    { id: 'p4', role: ROLES.CIVILIAN, alive: true },
    { id: 'p5', role: ROLES.CIVILIAN, alive: false },
  ];

  const eliminated = resolveDayVotes(players, {
    p1: 'p2',
    p2: 'p1',
    p3: 'p1',
    p4: 'skip',
    p5: 'p2', // dead player ignored
  });
  assert.equal(eliminated.eliminatedId, 'p1');
  assert.equal(eliminated.wasTie, false);

  const tied = resolveDayVotes(players, {
    p1: 'p2',
    p2: 'p1',
    p3: 'p1',
    p4: 'p2',
  });
  assert.equal(tied.eliminatedId, null);
  assert.equal(tied.wasTie, true);

  const skipped = resolveDayVotes(players, {
    p1: 'skip',
    p2: 'skip',
    p3: 'p1',
    p4: 'skip',
  });
  assert.equal(skipped.eliminatedId, null);
  assert.equal(skipped.wasSkipped, true);
});

test('applyElimination updates alive status and round metadata', () => {
  const players = [
    { id: 'p1', role: ROLES.MAFIA, alive: true, eliminatedOnRound: null, eliminatedBy: null },
    { id: 'p2', role: ROLES.CIVILIAN, alive: true, eliminatedOnRound: null, eliminatedBy: null },
  ];
  const { players: updated, eliminatedPlayer } = applyElimination(players, 'p2', 2, 'mafia');
  assert.equal(eliminatedPlayer.id, 'p2');
  assert.equal(updated.find((p) => p.id === 'p2').alive, false);
  assert.equal(updated.find((p) => p.id === 'p2').eliminatedOnRound, 2);
  assert.equal(updated.find((p) => p.id === 'p2').eliminatedBy, 'mafia');
});

test('supports up to 21 players with balanced mafia counts and night resolution', () => {
  assert.equal(MAX_PLAYERS, 21);
  assert.equal(getMaxMafiaCount(21), 10);
  assert.equal(getRecommendedMafiaCount(21), 5);

  const assigned = assignRoles(makePlayers(21), 5);
  const mafia = assigned.filter((p) => p.role === ROLES.MAFIA);
  const civilians = assigned.filter((p) => p.role === ROLES.CIVILIAN);
  assert.equal(assigned.length, 21);
  assert.equal(mafia.length, 5);
  assert.equal(civilians.length, 16);

  assert.throws(() => assignRoles(makePlayers(22), 5));

  const target = civilians[0];
  const nightVotes = Object.fromEntries(mafia.map((m) => [m.id, target.id]));
  const result = resolveNightVotes(assigned, nightVotes);
  assert.equal(result.eliminatedId, target.id);
  assert.equal(result.voteCounts[target.id], 5);
});
