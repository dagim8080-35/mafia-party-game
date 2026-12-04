# MAFIA — Social Deduction Team Game

A full-stack **Mafia (Mafia vs Civilian)** party game supporting both **Live Multiplayer Rooms** (every player on their own phone/browser) and **Local Pass & Play** (single shared device around the table).

## Features

- **Classic 2-Role Balance (Mafia vs Civilian)**
  - **Mafia**: See your fellow Mafia allies, conspire in a private Mafia-only night chat, and eliminate Civilians at night.
  - **Civilian**: Discuss, spot tells, and vote out all Mafia members during the day.
- **Live Multiplayer Mode**
  - Create or join rooms with a 4-character room code or shareable `?room=CODE` link.
  - Real-time Socket.IO sync with automatic session reconnection on refresh.
  - Configurable Mafia count, Night/Discussion/Voting timers, public vs anonymous ballots, and role reveal on elimination.
  - Server-side role privacy, rate limiting, origin allowlisting, and HTTP security headers.
- **Local Pass & Play Mode**
  - Runs offline on a single device for 4–21 players.
  - Privacy curtains and interactive 3D flip dossier cards (role content stays unmounted until flipped).
  - Masked night turns for every living player (Civilians get a decoy screen so timing doesn't leak roles).
  - Choice between **Quick Group Vote** (out loud) and **Secret Ballot** (pass the device).
- **Audio & Visual Polish**
  - Color-coded player initial avatars and phase-aware Noir lighting.
  - Synthesized Web Audio cues for Night, Dawn, Voting, and Victory with a mute toggle in the top bar.

## Running Locally

1. Install dependencies:
   ```bash
   npm install
   npm --prefix client install
   ```
2. Build and start in production mode (single server on `:3001`):
   ```bash
   npm run build
   npm start
   ```
   Or run in development mode (Express + Socket.IO on `:3001`, Vite React on `:5173`):
   ```bash
   npm run dev
   ```

## Deployment

### Environment Variables
See `.env.example`:
- `PORT`: HTTP/WebSocket port (defaults to `3001`).
- `ALLOWED_ORIGINS`: Comma-separated list of public HTTPS/HTTP origins allowed to connect via CORS and Socket.IO when hosted behind a domain (e.g. `https://mafia.example.com`). Localhost and same-host origins are allowed automatically.

### Render (`render.yaml`)
Push this repository to GitHub and create a **Blueprint** or **Web Service** on Render using `render.yaml` (`npm install && npm --prefix client install && npm run build` and `npm start`, health check `/api/health`). Set `ALLOWED_ORIGINS` to your Render URL.

### Docker (`Dockerfile`)
```bash
docker build -t mafia-game .
docker run -p 3001:3001 -e ALLOWED_ORIGINS=https://your-domain.example mafia-game
```

## Running Tests

```bash
npm test
```
