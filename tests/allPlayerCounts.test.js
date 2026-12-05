import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { io } from '../client/node_modules/socket.io-client/build/esm/index.js';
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
} from '../shared/gameEngine.js';

function makePlayers(count) {
  return Array.from({ length: count }, (_, i) => ({
    id: `p${i + 1}`,
    name: `Player ${i + 1}`,
  }));
}

function simulateFullEngineMatch(playerCount, mafiaCount, targetWinner) {
  let players = assignRoles(makePlayers(playerCount), mafiaCount, () => 0.37);
  let round = 1;
  let winnerInfo = null;

  while (!winnerInfo && round <= playerCount + 2) {
    const livingMafia = players.filter((p) => p.alive && p.role === ROLES.MAFIA);
    const livingCivilians = players.filter((p) => p.alive && p.role === ROLES.CIVILIAN);
    assert.ok(livingMafia.length > 0, `N=${playerCount}: expected living mafia in round ${round}`);
    assert.ok(livingCivilians.length > 0, `N=${playerCount}: expected living civilians in round ${round}`);

    // All living Mafia vote for the same living Civilian (no tie)
    const nightTarget = livingCivilians[0];
    const nightVotes = Object.fromEntries(livingMafia.map((m) => [m.id, nightTarget.id]));
    const nightRes = resolveNightVotes(players, nightVotes);
    assert.equal(
      nightRes.eliminatedId,
      nightTarget.id,
      `N=${playerCount} R${round}: unanimous mafia vote must target ${nightTarget.id}`
    );

    const nightApplied = applyElimination(players, nightRes.eliminatedId, round, 'mafia');
    players = nightApplied.players;
    assert.equal(nightApplied.eliminatedPlayer?.id, nightTarget.id);
    assert.equal(players.find((p) => p.id === nightTarget.id)?.alive, false);

    winnerInfo = checkWinner(players);
    if (winnerInfo) break;

    // Day voting: Civilians either vote out a Mafia (to test Civilian win) or skip (to test Mafia win)
    const stillAlive = players.filter((p) => p.alive);
    const dayVotes = {};
    if (targetWinner === ROLES.CIVILIAN) {
      const targetMafia = stillAlive.find((p) => p.role === ROLES.MAFIA);
      for (const p of stillAlive) {
        dayVotes[p.id] = p.role === ROLES.CIVILIAN ? targetMafia.id : stillAlive.find((x) => x.role === ROLES.CIVILIAN).id;
      }
      const dayRes = resolveDayVotes(players, dayVotes);
      if (stillAlive.filter((p) => p.role === ROLES.CIVILIAN).length > stillAlive.filter((p) => p.role === ROLES.MAFIA).length) {
        assert.equal(dayRes.eliminatedId, targetMafia.id);
        const dayApplied = applyElimination(players, dayRes.eliminatedId, round, 'town');
        players = dayApplied.players;
        assert.equal(players.find((p) => p.id === targetMafia.id)?.alive, false);
      }
    } else {
      for (const p of stillAlive) {
        dayVotes[p.id] = 'skip';
      }
      const dayRes = resolveDayVotes(players, dayVotes);
      assert.equal(dayRes.eliminatedId, null);
      assert.equal(dayRes.wasSkipped, true);
    }

    winnerInfo = checkWinner(players);
    round += 1;
  }

  assert.ok(winnerInfo, `N=${playerCount} (${mafiaCount} Mafia): match failed to terminate`);
  assert.equal(winnerInfo.winner, targetWinner);
}

test('gameEngine full match simulation for every player count from 4 to 21', async (t) => {
  for (let count = MIN_PLAYERS; count <= MAX_PLAYERS; count += 1) {
    await t.test(`engine N=${count} players`, () => {
      const recMafia = getRecommendedMafiaCount(count);
      const maxMafia = getMaxMafiaCount(count);
      assert.ok(recMafia >= 1 && recMafia <= maxMafia);
      assert.ok(count - maxMafia > maxMafia, `Civilians must outnumber max mafia at N=${count}`);

      // Test recommended mafia count -> Mafia win path & Civilian win path
      simulateFullEngineMatch(count, recMafia, ROLES.MAFIA);
      simulateFullEngineMatch(count, recMafia, ROLES.CIVILIAN);

      // Test single Mafia and max Mafia bounds as well
      simulateFullEngineMatch(count, 1, ROLES.CIVILIAN);
      simulateFullEngineMatch(count, maxMafia, ROLES.MAFIA);
    });
  }
});

function startTestServer(port, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server/index.js'], {
      env: { ...process.env, PORT: String(port), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Server failed to start within timeout'));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('listening')) {
        clearTimeout(timeout);
        resolve(child);
      }
    });

    child.stderr.on('data', (chunk) => {
      process.stderr.write(chunk);
    });
  });
}

function connectClient(port, forwardedIp) {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}`, {
      transports: ['polling', 'websocket'],
      reconnection: false,
      extraHeaders: forwardedIp ? { 'x-forwarded-for': forwardedIp } : {},
    });

    const waiters = [];
    socket.on('room:state', (state) => {
      socket.latestState = state;
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        const w = waiters[i];
        if (w.predicate(state)) {
          waiters.splice(i, 1);
          clearTimeout(w.timer);
          w.resolve(state);
        }
      }
    });

    socket.waitForPhase = (phase, predicate = () => true) =>
      new Promise((res, rej) => {
        const checkFn = (state) => state?.phase === phase && predicate(state);
        if (socket.latestState && checkFn(socket.latestState)) {
          return res(socket.latestState);
        }
        const timer = setTimeout(
          () => rej(new Error(`Timed out waiting for phase ${phase} (current: ${socket.latestState?.phase})`)),
          8000
        );
        waiters.push({ predicate: checkFn, resolve: res, timer });
      });

    socket.emitAck = (event, payload = {}) =>
      new Promise((res) => socket.emit(event, payload, res));

    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

test('full multiplayer room cycle for every player count from 4 to 21', async (t) => {
  const port = 3096;
  const serverProc = await startTestServer(port, { TRUST_PROXY: 'true' });

  try {
    for (let count = MIN_PLAYERS; count <= MAX_PLAYERS; count += 1) {
      await t.test(`multiplayer N=${count} players`, async () => {
        const clients = [];
        try {
          const roomIpBase = `198.51.100.${count}`;
          for (let i = 0; i < count; i += 1) {
            const clientIp = count === MAX_PLAYERS ? '203.0.113.210' : `${roomIpBase}`;
            clients.push(await connectClient(port, i === 0 ? clientIp : `${clientIp}`));
          }
          // Actually give each player distinct x-forwarded-for on N < 21 and shared Wi-Fi IP on N === 21
          // (Note: room create happens once per room, so clientIp doesn't hit create limit either way)
          const host = clients[0];
          const created = await host.emitAck('room:create', {
            name: `Host_${count}`,
            settings: {
              discussionSeconds: 0,
              votingSeconds: 0,
              nightSeconds: 0,
              anonymousVotes: false,
            },
          });
          assert.equal(created.ok, true);
          const code = created.code;

          for (let i = 1; i < count; i += 1) {
            const joined = await clients[i].emitAck('room:join', {
              code,
              name: `P${i + 1}`,
            });
            assert.equal(joined.ok, true, `N=${count}: P${i + 1} failed to join: ${joined.error}`);
          }

          const lobbyState = await host.waitForPhase(PHASES.LOBBY, (s) => s.players.length === count);
          assert.equal(lobbyState.players.length, count);
          assert.equal(lobbyState.settings.mafiaCount, getRecommendedMafiaCount(count));

          if (count === MAX_PLAYERS) {
            const extra = await connectClient(port, '203.0.113.210');
            clients.push(extra);
            const overflow = await extra.emitAck('room:join', { code, name: 'Extra22' });
            assert.equal(overflow.ok, false);
            assert.match(overflow.error, /max 21 players/i);
            extra.disconnect();
            clients.pop();
          }

          const started = await host.emitAck('game:start');
          assert.equal(started.ok, true, `N=${count}: game:start failed: ${started.error}`);

          await Promise.all(clients.map((c) => c.waitForPhase(PHASES.ROLE_REVEAL)));

          const mafiaClients = clients.filter((c) => c.latestState.myRole === ROLES.MAFIA);
          const civilianClients = clients.filter((c) => c.latestState.myRole === ROLES.CIVILIAN);
          assert.equal(mafiaClients.length, getRecommendedMafiaCount(count));
          assert.equal(civilianClients.length, count - mafiaClients.length);

          // Ready up all N players -> NIGHT
          await Promise.all(clients.map((c) => c.emitAck('game:readyNext')));
          await Promise.all(clients.map((c) => c.waitForPhase(PHASES.NIGHT)));

          // All Mafia vote for the same Civilian -> DAWN
          const nightVictim = civilianClients[0];
          const nightVictimId = nightVictim.latestState.myPlayerId;
          for (const mc of mafiaClients) {
            const voteRes = await mc.emitAck('game:nightVote', { targetId: nightVictimId });
            assert.equal(voteRes.ok, true, `N=${count}: nightVote failed: ${voteRes.error}`);
          }

          const dawnStates = await Promise.all(clients.map((c) => c.waitForPhase(PHASES.DAWN)));
          assert.equal(dawnStates[0].lastEvent.eliminatedId, nightVictimId);
          assert.equal(
            dawnStates[0].players.find((p) => p.id === nightVictimId)?.alive,
            false,
            `N=${count}: voted civilian must be dead at Dawn`
          );
          assert.equal(dawnStates[0].players.filter((p) => p.alive).length, count - 1);

          // Dead player cannot advance phase or vote later
          const deadReady = await nightVictim.emitAck('game:readyNext');
          assert.equal(deadReady.ok, false);

          // Advance DAWN -> DAY_DISCUSSION -> DAY_VOTING
          await host.emitAck('game:hostAdvance');
          await host.waitForPhase(PHASES.DAY_DISCUSSION);
          await host.emitAck('game:hostAdvance');
          await Promise.all(clients.map((c) => c.waitForPhase(PHASES.DAY_VOTING)));

          // Town votes out one Mafia
          const dayTargetMafia = mafiaClients[0];
          const dayTargetId = dayTargetMafia.latestState.myPlayerId;
          const livingAfterNight = clients.filter((c) => c !== nightVictim);
          const expectedPhaseAfterDay =
            mafiaClients.length === 1 ? PHASES.GAME_OVER : PHASES.DAY_RESULT;

          for (const lc of livingAfterNight) {
            const dayRes = await lc.emitAck('game:dayVote', { targetId: dayTargetId });
            assert.equal(dayRes.ok, true, `N=${count}: dayVote failed: ${dayRes.error}`);
          }

          const afterDayStates = await Promise.all(
            clients.map((c) => c.waitForPhase(expectedPhaseAfterDay))
          );
          assert.equal(afterDayStates[0].lastEvent.eliminatedId, dayTargetId);
          assert.equal(
            afterDayStates[0].players.find((p) => p.id === dayTargetId)?.alive,
            false,
            `N=${count}: voted mafia must be dead after day vote`
          );

          if (expectedPhaseAfterDay === PHASES.GAME_OVER) {
            assert.equal(afterDayStates[0].winnerInfo.winner, ROLES.CIVILIAN);
          }

          await Promise.all(clients.map((c) => c.emitAck('room:leave')));
        } finally {
          for (const c of clients) c.disconnect();
        }
      });
    }
  } finally {
    serverProc.kill();
  }
});
