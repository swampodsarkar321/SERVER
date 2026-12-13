# ARENA X — Architecture

## Principles

1. **Shared rules, one implementation.** Balance data, map geometry, physics and match
   scoring live in `packages/shared` and are imported by the browser client, the Colyseus
   server, and the tests. The offline simulation and the authoritative server therefore
   cannot disagree about damage, collision or round outcomes.
2. **The server is the referee (online).** Clients submit inputs only. Movement is
   integrated server-side, shots are raycast server-side, terrain/match state is owned
   server-side, and rank rating is computed server-side (game server / API).
3. **Offline honesty.** When no server is configured, the client runs the identical
   ruleset against AI and labels it "Offline Practice vs AI". No fake players, no
   decorative buttons.

## Repository map

| Path | Role |
|---|---|
| `apps/client/src/main.ts` | Browser entry point |
| `apps/client/src/ui/MenuApp.ts` | All menus/lobby screens, account modal, tournament bracket UI |
| `apps/client/src/game/Game.ts` | Renderer, round/mode state machine, combat resolution, bot missions, abilities, channels, sensors |
| `apps/client/src/game/MapBuilder.ts` | BLACKSITE meshes generated from shared collider data (+ procedural PBR-style canvas textures) |
| `apps/client/src/game/PlayerController.ts` | Pointer-lock FPS controller (compass-yaw convention documented in file) |
| `apps/client/src/game/Bots.ts` | AI combatants: waypoint navigation, burst/reaction fire control |
| `apps/client/src/game/Soldier.ts` | Procedural soldier/dummy models with walk/crouch/aim/death animation |
| `apps/client/src/game/WeaponView.ts` | First-person viewmodels per weapon (cosmetic tint only) |
| `apps/client/src/game/HUD.ts` | Crosshair, vitals, killfeed, minimap, prompts, announcements |
| `apps/client/src/game/AudioEngine.ts` | Fully synthesized WebAudio sound (no media assets) |
| `apps/client/src/game/Effects.ts` | Pooled tracers / sparks / smoke |
| `apps/client/src/storage/ProfileStore.ts` | Local profile, settings, career, local accounts, tournament state |
| `apps/game-server/src/room.ts` | Authoritative X-Core room (see MULTIPLAYER.md) |
| `apps/game-server/src/index.ts` | Server bootstrap, room registry |
| `apps/api/src/server.js` | Account/service API (Node stdlib HTTP, scrypt auth) |
| `apps/api/src/rank.js` | JS port of shared rank math (parity-tested) |
| `apps/admin/index.html` | Admin dashboard (served by API at `/admin`) |
| `packages/shared/src/*` | Types, weapons, operators, ranks, map data, match FSM, protocol, physics |
| `database/` | PostgreSQL schema + migration 001 |

## Data flow

- **BLACKSITE**: `packages/shared/src/mapConfig.ts` defines every collider, door, breach
  panel, dynamic cover, terminal, sensor zone, spawn and the bot waypoint graph.
  `MapBuilder` renders meshes from exactly those boxes; `physics.ts` collides/raycasts
  against exactly those boxes (doors/breaches/covers/barriers injected dynamically).
- **Match rules**: `packages/shared/src/match.ts` (`createXCoreState`, `applyRoundWin`)
  implements regulation (first to 7 of 13), the round-6 side switch, and overtime
  (6–6 → first to 2 consecutive round wins). Client and server both call it.
- **Combat**: weapon defs (`weapons.ts`) → `falloffDamage` + headshot multipliers →
  armour absorbs 50% of incoming damage until depleted (then full HP damage).
  Hits are resolved by `raycastCapsule` vs `raycastWorld` (nearest wins).

## Physics choice (Rapier note)

The master spec listed Rapier. The shipped solver is a deterministic custom
axis-separated AABB capsule solver in `packages/shared/src/physics.ts`, chosen because:
(a) BLACKSITE is axis-aligned by design, (b) the identical code runs on client and
server for parity, and (c) it avoids a multi-megabyte WASM payload on the critical path.
The module surface (`moveBody`, `collidesAt`, `raycastWorld`, `raycastCapsule`,
`hasLineOfSight`) is the adapter boundary: a Rapier-backed implementation can replace
it behind the same signatures if a future map needs arbitrary rotated bodies.

## Graphics profiles & rendering pipeline

Realism pass (all procedural — no external texture/model assets):

- **Tone mapping + IBL:** ACES filmic tone mapping, sRGB output, and a PMREM room
  environment for image-based lighting (`scene.environmentIntensity` per profile), so
  metals pick up believable ambient reflections instead of flat grey.
- **Selective bloom** (MEDIUM/HIGH): HalfFloat composer with `UnrealBloomPass`
  (threshold 0.82) + `OutputPass` — only the reactor core, objective cores, screens and
  muzzle flashes bloom; the scene stays crisp.
- **PBR surfaces:** 512px procedural canvas maps (concrete with panel variation, rust
  streaks, cracks, scuffs; tread-plate metal floor with scratches/oil; plank crates;
  hazard panels) used as colour + bump, with **world-scaled box UVs** so texture density
  is constant per metre on walls of any size. Soldier/weapon materials share cached
  fabric/brushed-metal bump textures.
- **Atmosphere:** exponential fog (density per profile), gradient-alpha light shafts
  under ceiling fittings, ~800 drifting dust motes, a faulty flickering south-lane
  fitting, grime decals at wall bases, oil stains, floor cables, vents, junction boxes,
  extinguishers and sandbag stacks as set dressing.

`LOW` (pixel ratio 1, shadows off, no bloom/dust/shafts) / `MEDIUM` (≤1.5× PR, shadows,
bloom 0.38, shafts+dust) / `HIGH` (≤2× PR, MSAA composer target, fuller shadows, bloom
0.5). Settings apply live from the pause menu and persist. The 60 FPS target is for
mid-range PCs; it is not promised identically across devices.

## Audio

All sound is synthesized with WebAudio (`AudioEngine`): per-class weapon reports with
distance attenuation, footsteps (sprint/crouch variants), reload foley, hitmarkers,
objective beeps, breach explosions, door servos, sensor pings, round stingers and a
low facility hum. No audio assets ship with the project.
