# ARENA X

**TACTICAL COMBAT. PURE SKILL. GLOBAL DOMINATION.**
Developer: **SRS / Sairah Labs** — an original browser-native 3v3 tactical FPS.

ARENA X is a real, playable FPS built with TypeScript + Three.js: first-person movement
(pointer-lock aiming, sprint/crouch/jump), six original weapons, AI squadmates/opponents,
a finished underground facility map (**BLACKSITE**, 72m × 64m), the **X-Core** objective mode
(best of 13, plant/defuse, side switch, overtime), operator abilities, and **Live Terrain
Warfare** — power terminals that move security doors, raise barriers, cut facility lights
(and its motion sensors), plus breachable panels.

The online stack is real too: an authoritative **Colyseus** game server
(`apps/game-server`) that owns movement, shooting, terrain and match outcomes, and an
account **API** (`apps/api`) with scrypt-hashed passwords and server-computed rank rating.
See "Honest status" below for exactly what is integrated in the browser client today.

---

## Quick start (playable FPS, zero backend required)

```bash
npm install
npm run dev
```

Open **http://127.0.0.1:5173** (use `127.0.0.1`, not `localhost`, if you run other dev
servers). Click **PLAY X-CORE** (or Practice Range / Training / Elimination / Custom),
then **DEPLOY**. Everything in the offline modes — menus, loadout, operators, ranked
ladder, tournaments, career, store, settings — works with no server running.

### Optional online services

```bash
npm run dev:server   # authoritative Colyseus game server on ws://localhost:2567
npm run dev:api      # account API on http://localhost:3001 (admin console at /admin)
```

### Production build / other commands

| Command | What it does |
|---|---|
| `npm run dev` | Vite dev server for the client (5173) |
| `npm run build` | Type-check + production build → `dist/` |
| `npm run preview` | Serve the production build |
| `npm run dev:server` / `start:server` | Colyseus game server (2567) |
| `npm run dev:api` / `start:api` | Account API (3001) |
| `npm test` | Headless validation suite (57 checks) |
| `npx tsx tests/online-smoke.ts` | Live-server smoke test (needs `dev:server`) |

Environment variables are documented in `.env.example`. Copy it to `.env` and set real
secrets before any public deployment — never commit `.env`.

## Controls

| Input | Action |
|---|---|
| `W A S D` | Move (Shift = sprint, Ctrl/C = crouch, Space = jump) |
| Mouse | Aim (pointer lock). Left click = fire, Right click = ADS |
| `R` | Reload · `1` / `2` = primary / sidearm |
| `Q` | Operator ability (Breach charge / Aegis Barrier / Motion Sensor) |
| `E` | Interact — hold at terminals, and hold at the X-Core to plant (4s) / defuse (5s) |
| `Esc` | Pause (resume, settings, leave match) |

## Game modes

- **Practice Range** — holographic target dummies, weapon/recoil testing.
- **Training Ground** — timed ordered-target course with a beacon.
- **Elimination** — 3v3 respawn combat, first team to 20 kills.
- **X-Core Competitive** — 3v3 best-of-13 rounds (first to 7), 100s rounds, side switch
  after round 6, overtime = first to 2 consecutive round wins. Attackers activate the
  X-Core at Alpha or Bravo (4s) and defend it through the 35s detonation; defenders retake
  and defuse (5s).
- **Custom Match** — configurable rounds-to-win, round/detonation timers.
- **Quick Match (online prototype)** — wakes the authoritative server if it slept
  (free hosts), joins the live `xcore` room with your loadout, and plays real 3v3:
  remote players stream from server snapshots, your shots/damage/terrain are
  server-validated, and disconnects auto-recover (reconnection token → token rebind →
  fresh room). Needs the game server running (`npm run dev:server`) or the Render
  deployment below; if unreachable you get an honest offline-practice fallback.

**Live Terrain Warfare:** six power terminals control the Security Corridor door, both
site doors, two lane barriers and facility lighting. Breacher blows marked panels (loud,
telegraphed). Fixed motion-sensor zones need facility power and only ever report an
*area*, never an exact position.

**Weapons** (`packages/shared/src/weapons.ts` — the single balance source): AR-01 assault
rifle, SMG-02, DMR-03 marksman, SR-04 sniper (real scope overlay), SG-05 shotgun (8 pellets),
P-01 sidearm. Damage falloff, headshots, armour (absorbs 50% until depleted), recoil/bloom,
ADS speed/zoom and reloads are all enforced by shared code. **No paid advantages** — the
store sells viewmodel finishes only, earned with credits from playing.

**Operators:** BREACHER (shaped breach charge), SENTINEL (deployable ballistic barrier),
SCOUT (motion-sensor puck). Cooldowns and counterplay are built in.

## Architecture

```
apps/client        Vite + Three.js FPS (menus, HUD, offline AI simulation)
apps/game-server   Colyseus authoritative server (xcore + xcore_lobby rooms)
apps/api           Account/service API (Node stdlib; scrypt auth, server-side RR)
apps/admin         Admin dashboard (served by the API at /admin)
packages/shared    Canonical types, weapons, operators, ranks, BLACKSITE data,
                   X-Core state machine, wire protocol, physics/raycast
packages/protocol  Re-export of the shared wire protocol
packages/game-config  Re-export of shared balance/map config
database/          PostgreSQL schema + migration 001 (production target)
docs/              Architecture, multiplayer, deployment, testing
tests/             Headless validation + live online smoke test
```

Key design rule: **one source of truth per system.** Map colliders are rendered *and*
collided from the same data; physics/raycasts live in `packages/shared` and are used by
both the offline client and the server; match scoring (`applyRoundWin`) is a pure shared
function used by tests, the offline sim and the server.

## Honest status (no fake features)

| System | Status |
|---|---|
| Offline FPS (movement, shooting, weapons, BLACKSITE, bots, X-Core, Elimination, Practice, Training) | ✅ Fully playable |
| Menus, loadout, operators, settings, store (cosmetics), career, local ranked ladder, local tournaments, pause | ✅ Fully functional (local persistence) |
| Accounts/API (register/login, scrypt, tokens, profiles, friends, clans, tournaments API, reports, admin dashboard) | ✅ Working server; client uses it when reachable, else labelled local accounts |
| Authoritative game server (movement/fire/terrain/match validation, RR computation, reconnection) | ✅ Working + smoke-tested incl. session recovery (`tests/online-smoke.ts`) |
| Browser online netplay (Quick Match: wake sleeping server → join room, remote players from snapshots, input streaming, reconnect/room-recovery ladder) | ✅ Playable prototype integrated (`docs/MULTIPLAYER.md`) — free hosts sleep ~15 min idle; first join wakes them (~50s) and disconnects auto-recover |
| PostgreSQL persistence | Schema + migration provided; local dev uses the API JSON store (`DATABASE_URL` seam documented) |
| Redis scaling for Colyseus presence/driver | Documented injection point in `apps/game-server/src/index.ts` |

Physics note: movement uses a deterministic custom AABB capsule solver shared by client
and server (chosen over Rapier for bundle size/startup and exact client/server parity on
this axis-aligned facility). The solver surface (`moveBody`, `raycastWorld`,
`raycastCapsule`) is the adapter point if Rapier is adopted later — see
`docs/ARCHITECTURE.md`.

## Testing

```bash
npm test                      # 57 headless checks: weapons, ranks (+API parity),
                              # X-Core state machine incl. overtime, map integrity,
                              # waypoint connectivity, protocol validators, physics
npm run dev:server &          # then:
npx tsx tests/online-smoke.ts # live authoritative-server test (2 clients)
npm run build                 # type-check + production build
```

Manual playtest checklist: see `docs/TESTING.md`.

## Deployment

Client is a static Vite build (`dist/`). Game server and API are plain Node processes
behind your platform's process manager / container runtime; set secrets from
`.env.example`. 

**Render (free) + GitHub Actions:** `render.yaml` provisions game/API/client services
with `/health` checks; free services spin down when idle (first hit wakes them, ~50s —
the client and the scheduled health-check workflow handle this). GitHub Actions runs CI
on push/PR, a 10-minute health/wake probe, and Render deploy hooks on push to `main`.
For a 24/7 competitive server, raise the Node services to an always-on plan — no code
changes needed. Full notes in `docs/DEPLOYMENT.md`.

---
*ARENA X — SRS / Sairah Labs. Original game, original map, original weapons. No copyrighted assets are used.*
