# ARENA X — Game Server

Authoritative multiplayer server for **ARENA X** (3v3 X-Core tactical FPS) by
**SRS / Sairah Labs**, built with Colyseus. This repo contains **only the server**:
the browser game client is developed separately and connects to this server over
WebSocket.

## Run locally

```bash
npm install
npm start          # tsx src/index.ts — ws://localhost:2567, health at /health
```

Environment: `PORT` (default `2567`). The server binds `0.0.0.0:$PORT` and serves:

- `GET /health` → `{ ok, service, uptimeSec }` (Render/GitHub Actions probe + wake)
- `GET /` → service info
- WebSocket rooms: `xcore` (3v3 authoritative match), `xcore_lobby` (presence probe)

## Deploy on Render (free tier)

1. Render Dashboard → **New → Blueprint** → select this repo. `render.yaml` provisions
   the `arena-x-game` web service automatically (`npm install --include=dev` →
   `npm start`, health check `/health`).
2. Free services spin down after ~15 min idle. The first connection wakes the instance
   (~50s); the game client handles this with a health wake + reconnect/recovery flow,
   and the included GitHub Actions health-check workflow (every 10 min) also wakes it.
3. **24/7 competitive server:** raise the service plan to always-on in the dashboard.
   No code changes needed.

GitHub Actions in this repo: CI (type-check + boot/health smoke) on push/PR, scheduled
health-check/wake probes, and an optional Render deploy-hook workflow
(`RENDER_GAME_DEPLOY_HOOK` secret).

## How it works

- Clients send **inputs only** (move axes, look, fire/reload/switch/interact intents).
- The server integrates movement through shared physics (`src/shared/physics.ts`),
  enforces fire-rate/magazine/reload/cooldowns, raycasts shots itself, owns terrain
  state (doors, barriers, breaches, lights) and the X-Core match state machine
  (`src/shared/match.ts`), and computes rank-point deltas at match end.
- Reconnection: `allowReconnection` holds a player's slot for 120s; a stable
  per-player `recoverToken` rebinds side/stats/position if the session changes.
- Snapshots broadcast at 20 Hz: player states, match phase/score/timer, terrain,
  barriers and sensor pucks.

## Test

```bash
npm start &                 # terminal 1
npm run test:online         # two headless clients: join, teams, round start,
                            # server movement, ammo cap, chat, session recovery
```

Connect a game client with `VITE_GAME_SERVER_URL=wss://<your-render-host>`
(or `ws://localhost:2567` locally).
