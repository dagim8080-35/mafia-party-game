import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function getBaseUrl() {
  if (process.env.LIVE_URL) {
    return process.env.LIVE_URL.replace(/\/+$/, '');
  }
  try {
    const links = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'app-links.json'), 'utf8'));
    const webEntry = links.find((item) => item.id === '01-web-app');
    if (webEntry?.url) return webEntry.url.replace(/\/+$/, '');
  } catch {
    // fallback below
  }
  return 'https://mafia-app-production-9f26330d.up.railway.app';
}

async function checkEndpoint(baseUrl, routePath) {
  const started = Date.now();
  const res = await fetch(`${baseUrl}${routePath}`);
  const ms = Date.now() - started;
  if (!res.ok) {
    throw new Error(`${routePath} returned HTTP ${res.status} (${ms}ms)`);
  }
  return { routePath, status: res.status, ms, body: routePath === '/api/health' ? await res.text() : '' };
}

async function main() {
  const baseUrl = getBaseUrl();
  const routes = ['/api/health', '/', '/M', '/manifest.webmanifest', '/sw.js', '/privacy', '/robots.txt', '/sitemap.xml'];
  const results = await Promise.all(routes.map((r) => checkEndpoint(baseUrl, r)));
  for (const r of results) {
    console.log(`OK ${r.status} ${r.routePath} (${r.ms}ms)${r.body ? ` -> ${r.body}` : ''}`);
  }
}

main().catch((err) => {
  console.error('Health check failed:', err.message);
  process.exit(1);
});
