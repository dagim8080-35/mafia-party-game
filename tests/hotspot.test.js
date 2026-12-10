import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import QRCode from 'qrcode';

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

test('GET /api/hotspot-info exposes LAN URL on local server and hides IPs in production', async () => {
  const localPort = 3981;
  const localProc = await startTestServer(localPort, { NODE_ENV: 'development' });
  try {
    const res = await fetch(`http://127.0.0.1:${localPort}/api/hotspot-info`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.mode, 'node-lan');
    assert.equal(data.port, localPort);
    assert.ok(typeof data.hostIp === 'string' && data.hostIp.length >= 7);
    assert.equal(data.joinUrl, `http://${data.hostIp}:${localPort}`);
  } finally {
    localProc.kill('SIGTERM');
  }

  const prodPort = 3982;
  const prodProc = await startTestServer(prodPort, { NODE_ENV: 'production' });
  try {
    const res = await fetch(`http://127.0.0.1:${prodPort}/api/hotspot-info`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, false);
    assert.equal(data.mode, 'cloud');
    assert.equal(data.hostIp, undefined);
    assert.equal(data.joinUrl, undefined);
  } finally {
    prodProc.kill('SIGTERM');
  }
});

test('offline QR invite encodes hotspot join URL as PNG data URL', async () => {
  const qrDataUrl = await QRCode.toDataURL('http://192.168.43.1:38471/?room=ABCD1234', {
    width: 176,
    margin: 1,
    errorCorrectionLevel: 'M',
  });
  assert.ok(qrDataUrl.startsWith('data:image/png;base64,'));
});
