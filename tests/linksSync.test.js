import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

test('APP_LINKS.md and qr-codes PNGs stay in sync with app-links.json', () => {
  const links = JSON.parse(fs.readFileSync(path.join(ROOT, 'app-links.json'), 'utf8'));
  const md = fs.readFileSync(path.join(ROOT, 'APP_LINKS.md'), 'utf8');

  assert.ok(Array.isArray(links) && links.length > 0);
  for (const item of links) {
    assert.ok(md.includes(item.url), `APP_LINKS.md missing ${item.url}`);
    const qrFile = path.join(ROOT, 'qr-codes', `${item.id}.png`);
    assert.ok(fs.existsSync(qrFile), `Missing QR code PNG: ${qrFile}`);
    const buf = fs.readFileSync(qrFile);
    assert.ok(buf.length > 500, `QR code PNG unexpectedly small: ${qrFile}`);
    // PNG magic bytes 89 50 4E 47
    assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  }
});
