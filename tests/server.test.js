import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { io } from '../client/node_modules/socket.io-client/build/esm/index.js';
import { PHASES, ROLES } from '../shared/gameEngine.js';

function startTestServer(port, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['server/index.js'], {
      env: { ...process.env, PORT: String(port), ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error('Server failed to start within timeout'));
    }, 15000);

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

function connectClient(port, extraOptions = {}) {
  return new Promise((resolve, reject) => {
    const socket = io(`http://127.0.0.1:${port}`, {
      transports: ['polling', 'websocket'],
      reconnection: false,
      ...extraOptions,
    });
    const stateQueue = [];
    socket.on('room:state', (state) => {
      socket.latestState = state;
      while (stateQueue.length > 0) {
        const resolver = stateQueue.shift();
        resolver(state);
      }
    });
    socket.waitForPhase = (phase, predicate = () => true) =>
      new Promise((res, rej) => {
        if (socket.latestState?.phase === phase && predicate(socket.latestState)) {
          return res(socket.latestState);
        }
        const timer = setTimeout(() => rej(new Error(`Timed out waiting for phase ${phase}`)), 5000);
        const check = () => {
          if (socket.latestState?.phase === phase && predicate(socket.latestState)) {
            clearTimeout(timer);
            res(socket.latestState);
          } else {
            stateQueue.push(check);
          }
        };
        stateQueue.push(check);
      });

    socket.emitAck = (event, payload = {}) =>
      new Promise((res) => socket.emit(event, payload, res));

    socket.on('connect', () => resolve(socket));
    socket.on('connect_error', reject);
  });
}

test('full multiplayer Mafia game flow with role privacy and win detection', async () => {
  const port = 3099;
  const serverProc = await startTestServer(port);
  const clients = [];

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(healthRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(healthRes.headers.get('cross-origin-resource-policy'), 'same-origin');
    assert.equal(healthRes.headers.get('x-dns-prefetch-control'), 'off');
    assert.equal(healthRes.headers.get('cache-control'), 'no-store');
    assert.equal(healthRes.headers.get('x-powered-by'), null);
    assert.match(healthRes.headers.get('content-security-policy'), /object-src 'none'/);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);

    const unknownApiRes = await fetch(`http://127.0.0.1:${port}/api/does-not-exist`);
    assert.equal(unknownApiRes.status, 404);
    const unknownApiJson = await unknownApiRes.json();
    assert.equal(unknownApiJson.ok, false);

    const badJsonRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"broken":',
    });
    assert.equal(badJsonRes.status, 400);
    const badJsonBody = await badJsonRes.json();
    assert.equal(badJsonBody.ok, false);

    const indexRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(indexRes.status, 200);
    const indexHtml = await indexRes.text();
    assert.match(indexHtml, /MAFIA/);

    const mobileRes = await fetch(`http://127.0.0.1:${port}/M`);
    assert.equal(mobileRes.status, 200);
    assert.match(await mobileRes.text(), /MAFIA/);

    const privacyRes = await fetch(`http://127.0.0.1:${port}/privacy`);
    assert.equal(privacyRes.status, 200);
    assert.match(await privacyRes.text(), /Privacy Policy/);

    const bgmRes = await fetch(`http://127.0.0.1:${port}/audio/The-Godfather-Inspired-Mafia-Music-for-Gentlemen.m4a`, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(bgmRes.status, 206);
    assert.ok(bgmRes.headers.get('content-range'));

    // Cross-origin requests from untrusted origins must be rejected
    const badCorsRes = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(badCorsRes.status, 403);

    await assert.rejects(
      () => connectClient(port, { extraHeaders: { Origin: 'https://evil.example' } })
    );

    const [host, p2, p3, p4] = await Promise.all([
      connectClient(port),
      connectClient(port),
      connectClient(port),
      connectClient(port),
    ]);
    clients.push(host, p2, p3, p4);

    // Control characters and extreme timer values must be sanitized/clamped
    const created = await host.emitAck('room:create', {
      name: 'Ali\u202Ece\u0007',
      settings: {
        mafiaCount: 99,
        discussionSeconds: 999999,
        votingSeconds: -50,
        nightSeconds: 0,
        anonymousVotes: true,
      },
    });
    assert.equal(created.ok, true);
    const code = created.code;
    assert.equal(code.length, 8);
    assert.match(created.token, /^tok_/);
    assert.ok(created.token.length >= 32);

    const hostLobby = await host.waitForPhase(PHASES.LOBBY);
    assert.equal(hostLobby.players[0].name, 'Alice');
    assert.equal(hostLobby.settings.discussionSeconds, 600);
    assert.equal(hostLobby.settings.votingSeconds, 0);

    // Fix timers to unlimited for deterministic test progression
    await host.emitAck('room:updateSettings', { discussionSeconds: 0, mafiaCount: 1 });

    assert.equal((await p2.emitAck('room:join', { code, name: 'Bob' })).ok, true);
    assert.equal((await p3.emitAck('room:join', { code, name: 'Cara' })).ok, true);
    assert.equal((await p4.emitAck('room:join', { code, name: 'Dan' })).ok, true);

    // Invalid reconnect token must be rejected
    const badReconnect = await connectClient(port);
    clients.push(badReconnect);
    const badRes = await badReconnect.emitAck('room:join', { code, token: 'tok_wrong' });
    assert.equal(badRes.ok, false);

    const started = await host.emitAck('game:start');
    assert.equal(started.ok, true);

    await Promise.all(clients.slice(0, 4).map((c) => c.waitForPhase(PHASES.ROLE_REVEAL)));

    const activePlayers = clients.slice(0, 4);
    const mafiaClient = activePlayers.find((c) => c.latestState.myRole === ROLES.MAFIA);
    const civilianClients = activePlayers.filter((c) => c.latestState.myRole === ROLES.CIVILIAN);
    assert.ok(mafiaClient);
    assert.equal(civilianClients.length, 3);

    // Verify role privacy: each Civilian sees only their own role
    for (const civ of civilianClients) {
      const visibleRoles = civ.latestState.players.filter((p) => p.role !== null);
      assert.equal(visibleRoles.length, 1);
      assert.equal(visibleRoles[0].id, civ.latestState.myPlayerId);
    }

    // All players mark ready -> transitions to NIGHT
    await Promise.all(activePlayers.map((c) => c.emitAck('game:readyNext')));
    await Promise.all(activePlayers.map((c) => c.waitForPhase(PHASES.NIGHT)));

    // Mafia eliminates one civilian -> transitions to DAWN
    const victimId = civilianClients[0].latestState.myPlayerId;
    const nightRes = await mafiaClient.emitAck('game:nightVote', { targetId: victimId });
    assert.equal(nightRes.ok, true);

    const dawnState = await mafiaClient.waitForPhase(PHASES.DAWN);
    assert.equal(dawnState.lastEvent.eliminatedId, victimId);

    // Host advances to discussion & voting
    await host.emitAck('game:hostAdvance');
    await host.waitForPhase(PHASES.DAY_DISCUSSION);
    await host.emitAck('game:hostAdvance');
    await Promise.all(activePlayers.map((c) => c.waitForPhase(PHASES.DAY_VOTING)));

    // Skip vote with anonymousVotes enabled -> verifies voter identities stay hidden in DAY_RESULT
    const livingClients = [mafiaClient, civilianClients[1], civilianClients[2]];
    await Promise.all(livingClients.map((c) => c.emitAck('game:dayVote', { targetId: 'skip' })));
    const resultStates = await Promise.all(activePlayers.map((c) => c.waitForPhase(PHASES.DAY_RESULT)));
    assert.deepEqual(resultStates[0].dayVotes, {});
    assert.equal(resultStates[0].lastEvent.voteCounts.skip, 3);

    // Advance to Night 2 -> Mafia eliminates second civilian -> Mafia wins at parity (1v1)
    await host.emitAck('game:hostAdvance');
    await Promise.all(activePlayers.map((c) => c.waitForPhase(PHASES.NIGHT)));
    const secondVictimId = civilianClients[1].latestState.myPlayerId;
    await mafiaClient.emitAck('game:nightVote', { targetId: secondVictimId });

    const gameOverStates = await Promise.all(activePlayers.map((c) => c.waitForPhase(PHASES.GAME_OVER)));
    assert.equal(gameOverStates[0].winnerInfo.winner, ROLES.MAFIA);
    assert.ok(gameOverStates[0].players.every((p) => p.role !== null));
  } finally {
    for (const c of clients) c.disconnect();
    serverProc.kill();
  }
});

test('APP_ACCESS_CODE blocks unauthorized socket connections and admits valid access code', async () => {
  const port = 3098;
  const secret = 'MAFIA-TEST-SECRET-99';
  const serverProc = await startTestServer(port, { APP_ACCESS_CODE: secret });
  const clients = [];

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    const healthJson = await healthRes.json();
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.accessRequired, true);

    await assert.rejects(
      () => connectClient(port),
      (err) => err?.message === 'ACCESS_CODE_REQUIRED'
    );

    await assert.rejects(
      () => connectClient(port, { auth: { accessCode: 'WRONG' } }),
      (err) => err?.message === 'ACCESS_CODE_REQUIRED'
    );

    const authorized = await connectClient(port, { auth: { accessCode: secret } });
    clients.push(authorized);
    const created = await authorized.emitAck('room:create', { name: 'Host' });
    assert.equal(created.ok, true);
    assert.equal(created.code.length, 8);
  } finally {
    for (const c of clients) c.disconnect();
    serverProc.kill();
  }
});

test('TRUST_PROXY isolates rate-limit buckets by X-Forwarded-For client IP', async () => {
  const port = 3097;
  const serverProc = await startTestServer(port, { TRUST_PROXY: 'true' });
  const clients = [];

  try {
    const clientA = await connectClient(port, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.10, 10.0.0.1' },
    });
    const clientB = await connectClient(port, {
      extraHeaders: { 'x-forwarded-for': '203.0.113.20, 10.0.0.1' },
    });
    clients.push(clientA, clientB);

    for (let i = 0; i < 8; i += 1) {
      const res = await clientA.emitAck('room:create', { name: `A${i}` });
      assert.equal(res.ok, true);
    }

    const blockedA = await clientA.emitAck('room:create', { name: 'A9' });
    assert.equal(blockedA.ok, false);

    const allowedB = await clientB.emitAck('room:create', { name: 'B1' });
    assert.equal(allowedB.ok, true);
  } finally {
    for (const c of clients) c.disconnect();
    serverProc.kill();
  }
});

test('production CORS blocks cross-origin localhost while allowing APK origin', async () => {
  const port = 3095;
  const serverProc = await startTestServer(port, {
    NODE_ENV: 'production',
    ALLOWED_ORIGINS: 'https://mafia.example.com',
  });

  try {
    const blockedLocalhost = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'http://localhost:5173' },
    });
    assert.equal(blockedLocalhost.status, 403);

    const allowedApk = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://appassets.androidplatform.net' },
    });
    assert.equal(allowedApk.status, 200);

    const allowedConfigured = await fetch(`http://127.0.0.1:${port}/api/health`, {
      headers: { Origin: 'https://mafia.example.com' },
    });
    assert.equal(allowedConfigured.status, 200);
  } finally {
    serverProc.kill();
  }
});
