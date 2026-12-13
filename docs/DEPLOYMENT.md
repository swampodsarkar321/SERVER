# ARENA X — Deployment

## Topology

```
Browser ──HTTPS──> Static client (dist/)            [any static host / CDN]
Browser ──WSS────> Game server (apps/game-server)   [Node process, PORT=2567]
Browser ──HTTPS──> API (apps/api)                   [Node process, API_PORT=3001]
API ─────────────> PostgreSQL (optional, DATABASE_URL) / JSON store (dev default)
Game server ─────> Redis presence/driver (optional, multi-process scaling)
```

## Client

```bash
npm install
npm run build          # → dist/
```

Serve `dist/` from any static host. `base: './'` in `vite.config.ts` means the build also
works under a sub-path. Set `VITE_API_URL` / `VITE_GAME_SERVER_URL` at **build time** for
non-localhost backends.

## Game server

```bash
npm run start:server   # tsx apps/game-server/src/index.ts, PORT env (default 2567)
```

Run under your platform's process supervisor/container with WSS termination at the load
balancer. For multiple processes, inject `RedisPresence` + `RedisDriver` in
`apps/game-server/src/index.ts` (documented seam) and keep rooms sticky by room id.
Logs: stdout (`[xcore]`, `[anticheat]`) — ship to your log aggregator; wire the
`[anticheat]` events into the `anti_cheat_events` table for long-term retention.

## API

```bash
npm run start:api      # node apps/api/src/server.js, API_PORT env (default 3001)
```

**Required environment in production:** `API_SECRET` (long random), `ADMIN_TOKEN`
(long random). The server warns loudly at boot if defaults are in use.

Persistence: with no `DATABASE_URL`, the API uses `apps/api/data/db.json` (single-process
dev only — back it up, don't scale horizontally on it). For PostgreSQL: apply
`database/schema.sql` (or `database/migrations/001_init.sql`), provision `DATABASE_URL`,
and swap the load/save seam at the top of `apps/api/src/server.js` for a pg-backed store
keeping the same JSON document shape per table. The schema is the contract.

## Admin dashboard

Served by the API at `GET /admin` (static file from `apps/admin/index.html`). Operators
enter the API URL + `ADMIN_TOKEN`; the token is kept in that browser's localStorage only.
Protect the dashboard route at your edge (auth proxy / IP allow-list) in production —
the token check protects the stats API, defence in depth is still recommended.

## Secrets checklist

- [ ] `.env` created from `.env.example`, never committed (`.gitignore` covers it)
- [ ] `API_SECRET`, `ADMIN_TOKEN` rotated to long random values
- [ ] TLS/WSS terminated in front of 2567/3001; CORS origins tightened if required
- [ ] Backups for the chosen persistence store; restore tested once
- [ ] Game-server logs flowing; `[anticheat]` alerts reviewed

## Render (free tier) + GitHub Actions

The repo ships a Render Blueprint (`render.yaml`) with three free web services —
`arena-x-game` (Colyseus, `startCommand: npm run start:server`, health `/health`),
`arena-x-api` (`startCommand: npm run start:api`, health `/health`), and
`arena-x-client` (static build of `dist/`, SPA rewrite). Both Node services read
`PORT` from the environment and bind `0.0.0.0`, so no code changes are needed for Render.

**Free-tier reality:** free web services spin down after ~15 minutes idle. The first
request wakes them (~50s). Both servers therefore expose `GET /health` (CORS-enabled),
the game client wakes the server over HTTP before connecting (`NetClient.wakeServer`),
and the in-game reconnect/recovery loop keeps the room slot while the wake completes.
For a **24/7 competitive server**, raise the game/API services to a paid always-on plan
in the Render dashboard — same image, no spin-down, sub-second joins.

**One-time setup**

1. Push this repo to GitHub.
2. Render → New → Blueprint → pick the repo. It reads `render.yaml`.
3. Set `API_SECRET` and `ADMIN_TOKEN` on `arena-x-api` (Dashboard → Environment).
4. (Deployment automation) In each service's settings, create a **Deploy Hook** and add
   them as GitHub repo secrets: `RENDER_GAME_DEPLOY_HOOK`, `RENDER_API_DEPLOY_HOOK`,
   `RENDER_CLIENT_DEPLOY_HOOK`. Optionally set repo variables `GAME_HEALTH_URL` /
   `API_HEALTH_URL` if your service names differ.
5. GitHub Actions then provides:
   - `.github/workflows/ci.yml` — install, unit tests, client build, server type-checks on push/PR.
   - `.github/workflows/health-check.yml` — every 10 minutes (and on demand): probes both
     `/health` endpoints with wake-tolerant timeouts; doubles as keep-alive/wake automation.
   - `.github/workflows/render-deploy.yml` — on push to `main` (touching server/client/shared)
     or manually: fires the Render deploy hooks, then health-checks the services.

## Local-full-stack smoke checklist

```bash
npm run dev:server &  npm run dev:api &  npm run dev
# client: http://127.0.0.1:5173  → Quick Match probes ws://localhost:2567
# API: register/login works (top-right status pills turn green)
# Admin: http://localhost:3001/admin
npx tsx tests/online-smoke.ts   # authoritative-server verification
```
