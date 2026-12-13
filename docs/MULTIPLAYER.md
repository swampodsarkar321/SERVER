# ARENA X — Multiplayer (Colyseus authoritative server)

## Status

| Piece | State |
|---|---|
| `apps/game-server` (`xcore`, `xcore_lobby` rooms) | ✅ Complete, boots, smoke-tested live |
| Wire protocol (`packages/shared/src/protocol.ts`) | ✅ Complete, validator helpers tested |
| Server movement/fire/terrain/channel/sensor validation | ✅ Enforced server-side (see trust model) |
| Match lifecycle + per-player RR at match end | ✅ Server-computed, broadcast in `matchEnd` |
| Browser client online rendering (remote players, prediction/reconciliation) | ✅ Prototype integrated — Quick Match wakes + joins the authoritative room; remote players render from snapshots with interpolation, local movement is predicted and reconciled against server snapshots |
| Reconnect / room recovery (sleep, restart, drops) | ✅ Implemented both ends (details below) |

The server code is the specification for that milestone: snapshot shape, message names
and validation semantics below are exactly what the server implements today.

## Rooms

- **`xcore`** — 6-player authoritative X-Core match. Options: `{ name, primary, secondary, operator, placement, roundsToWin, maxRounds, allowPartialStart }`.
  Teams are assigned alternately on join (balanced 3v3 at 6). Match starts at 6 players,
  or earlier with `allowPartialStart` (used by tests/development). Reconnection is allowed
  for 30s (`allowReconnection`).
- **`xcore_lobby`** — presence probe: broadcasts `roster` on join/leave. Used by the
  client's Quick Match check.

## Tick & snapshot rates

Simulation interval 50 ms (20 Hz). Every tick the server broadcasts `snapshot`
(configurable in `room.ts` via `setSimulationInterval`):

```jsonc
{ "phase": "pre_round|active|planted|round_end|match_end", "timer": 97.4,
  "match": { "round": 1, "atkScore": 0, "defScore": 0, "inOvertime": false, "winner": null },
  "plantedSite": "ALPHA" | null,
  "players": [{ "id", "name", "side", "x", "y", "z", "yaw", "pitch", "hp", "armor", "alive",
                "crouching", "slot", "mag", "reserve", "reloading", "abilityReadyIn",
                "channelProgress", "kills", "deaths" }],
  "terrain": { "doorsOpen": {...}, "breachIntact": {...}, "coverRaised": {...}, "lightsOn": true } }
```

Look convention in `input`: **yaw = compass radians** (0 = facing −Z/north, +π/2 = +X/east),
**pitch = radians up**, moveZ = forward+, moveX = right+.

## Client → server messages

| Message | Payload | Server validation |
|---|---|---|
| `input` | `{seq, moveX, moveZ, yaw, pitch, jump, sprint, crouch, fire, ads}` | `isValidInput`, monotonic seq (replays rejected), pitch clamp |
| `reload` | — | mag/reserve rules, server-timed completion |
| `weaponSwitch` | `{slot}` | slot enum; cancels reload |
| `interact` | `{action:'plant'|'defuse'|'terminal', targetId}` | role, phase, distance to site/terminal, hold-to-channel progress server-side |
| `ability` | `{operatorId}` | cooldown, proximity to breach panel/door for BREACHER |
| `chat` | `{text}` | sanitized (no markup/control chars), 800 ms rate limit |

## Server → client events

`snapshot` (above), `hit {victimId, shooterId, damage, headshot}`, `kill {...}`,
`damageTaken {fromId, amount, fromYaw}` (to victim only), `roundEnd {winner, reason,
atkScore, defScore, matchFinished, sideSwitch}`, `matchEnd {winner, atkScore, defScore,
players:[{..., rrDelta}]}` (RR computed by `computeRRDelta` on the server),
`terrainSync` (doors/covers/lights/breaches/barriers/pucks/objective state),
`sensorPing {zoneLabel, x, z}` (zone centre only — never an exact enemy position),
`chat`, `system`.

## Anti-cheat properties (by construction)

- Position is integrated by the server from inputs through shared physics — teleporting
  is impossible; inputs faster than the simulation are clamped by the tick.
- Fire rate, magazine and reload timing are enforced against `packages/shared` weapon
  defs; shot resolution (spread, raycast, falloff, headshots, armour) is server-side.
- Clients never submit kills, damage, scores or RR — verified in the smoke test by
  sending a bogus terminal toggle from spawn distance (rejected) and by ammo telemetry.
- Suspicious-input counters are logged server-side (`[anticheat]`), the seam for the
  `anti_cheat_events` table in `database/schema.sql`.

## Client integration (implemented prototype)

`apps/client/src/game/net.ts` (`NetClient`) owns the session; `Game` consumes it in
`mode: 'online'`:

1. **Join:** wake (`GET /health`) → session-restore ladder (below) → `joinOrCreate('xcore')`
   with loadout + `recoverToken` options.
2. **Remote players:** `SoldierModel` avatars per session, positions/yaw/hp interpolated
   from 20 Hz snapshots (dead → death animation, alive again → revive).
3. **Local player:** predicted movement through the same shared physics; each snapshot
   reconciles (soft nudge ≤2.5m error, snap teleport beyond that), and hp/armor/ammo/
   cooldown/stats are server-owned in the snapshot.
4. **Events → presentation:** `hit` (own shots → hitmarker), `kill` → killfeed,
   `damageTaken` → directional indicator, `terrainSync`/snapshot terrain → doors,
   barriers, breaches, lights, `sensorPing` → area toast + minimap blip,
   `roundEnd`/`matchEnd` → banners/results. Local tracers stop at remote capsules
   visually while damage stays server-decided.
5. **Inputs:** `PlayerController` state streamed at 20 Hz with monotonic `seq`;
   `interact` streamed while holding E near a site/terminal; `ability`/`reload`/
   `weaponSwitch` forwarded for server validation.
6. **Match end:** server `matchEnd` payload (winner + per-player RR) ends the match;
   the client records the result locally exactly like X-Core, and can additionally
   persist it via API `POST /matches/report` with the room id in `matches.room_id`.

## Reconnect & room recovery (sleep / restart resilience)

Free-tier hosts (Render) spin down idle processes. The recovery ladder, in order:

1. **In-room session recovery (primary):** server `allowReconnection(client, 120)`
   holds the player's slot/stats/position for 120s. Client calls
   `client.reconnect(reconnectionToken)` (token persisted in localStorage).
2. **Token rebind:** if that window expired but the room is still joinable, the client
   rejoins (`joinById` / `joinOrCreate` with the stable `recoverToken`); the server
   rebinds the disconnected player record — same side, stats and position — to the new
   session and broadcasts the recovery.
3. **Fresh-room recovery:** if the process restarted (sleep + deploy/restart) and the
   room is gone, the ladder ends in `joinOrCreate('xcore')` — a new room where the
   returning player is re-placed. In-room state from before the restart is unrecoverable
   by definition; the client announces the recovery and play continues seamlessly.

Client side (`NetClient`): disconnects trigger a backoff loop (0/2/4/8/12/20/30s)
that also re-pings `GET /health` each attempt (the wake trigger on sleeping hosts),
updates the in-game reconnect overlay, and only gives up to the menu after all attempts.
The stable player token lives in `localStorage['arena-x-recover-token']`; the last room
id + reconnection token in `localStorage['arena-x-online-session']` (cleared on
intentional leave). Health-driven wake also covers the very first Quick Match:
`wakeServer()` waits up to 60s for `/health` before joining, with progress messaging.

## Tests

```bash
npm run dev:server &
npx tsx tests/online-smoke.ts   # two live clients: lobby, join, teams, round start,
                                # server movement, fire-rate/ammo cap, chat,
                                # duplicate-seq rejection, remote-terminal rejection,
                                # abrupt-drop → reconnect(token) session recovery
```

## Scaling notes

Colyseus presence/driver are injectable in `apps/game-server/src/index.ts`
(`RedisPresence`/`RedisDriver` from the `colyseus` package) for multi-process
deployments. Tick/snapshot rates are constants at the top of `room.ts`'s interval
setup. Matchmaking queues (ranked MMR bands) belong in the API/matchmaker layer and
consume the same room options above.
