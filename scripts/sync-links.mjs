import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const LINKS_JSON_PATH = path.join(ROOT_DIR, 'app-links.json');
const QR_DIR = path.join(ROOT_DIR, 'qr-codes');
const MD_PATH = path.join(ROOT_DIR, 'APP_LINKS.md');

async function main() {
  const raw = fs.readFileSync(LINKS_JSON_PATH, 'utf8');
  const links = JSON.parse(raw);
  if (!Array.isArray(links) || links.length === 0) {
    throw new Error('app-links.json must contain a non-empty array of link entries.');
  }

  fs.mkdirSync(QR_DIR, { recursive: true });

  const expectedFiles = new Set();
  for (const item of links) {
    if (!item.id || !item.label || !item.url) {
      throw new Error(`Invalid link entry in app-links.json: ${JSON.stringify(item)}`);
    }
    const fileName = `${item.id}.png`;
    expectedFiles.add(fileName);
    const outPath = path.join(QR_DIR, fileName);
    await QRCode.toFile(outPath, item.url, {
      type: 'png',
      width: 512,
      margin: 3,
      errorCorrectionLevel: 'M',
      color: {
        dark: '#09090D',
        light: '#FFFFFF',
      },
    });
  }

  // Remove stale QR PNGs if links were removed or renamed
  for (const existing of fs.readdirSync(QR_DIR)) {
    if (existing.endsWith('.png') && !expectedFiles.has(existing)) {
      fs.unlinkSync(path.join(QR_DIR, existing));
    }
  }

  const lines = [
    '# MAFIA — Access Links & QR Codes',
    '',
    'All public access links for **MAFIA — Social Deduction** and their scannable QR codes.',
    '',
    '> **Keeping links & QR codes in sync:** Edit `app-links.json` whenever a URL changes or a new store link is added, then run `npm run links:sync` to regenerate `qr-codes/*.png` and this file automatically.',
    '',
    '## Quick Copy List',
    '',
    '```text',
    ...links.map((item) => `${item.label}: ${item.url}`),
    '```',
    '',
    '## Links & QR Codes',
    '',
    '| Access Point | Link | QR Code |',
    '| --- | --- | --- |',
    ...links.map(
      (item) =>
        `| **${item.label}**<br>${item.description || ''} | ${item.url} | <img src="qr-codes/${item.id}.png" alt="QR code for ${item.label}" width="160" /> |`
    ),
    '',
    '## Individual QR Code Files',
    '',
    ...links.map(
      (item) => `- **${item.label}** — [${item.id}.png](qr-codes/${item.id}.png) (\`${item.url}\`)`
    ),
    '',
  ];

  fs.writeFileSync(MD_PATH, lines.join('\n'), 'utf8');
  console.log(`Synced ${links.length} links -> APP_LINKS.md and qr-codes/*.png`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
