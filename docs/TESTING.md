# ARENA X — Testing

## Automated

```bash
npm test                        # 57 headless checks (tests/validate.ts)
npm run build                   # tsc --noEmit + vite build must pass clean
npm run dev:server &            # terminal 1
npx tsx tests/online-smoke.ts   # live authoritative-server test (2 Colyseus clients)
npm run dev:api &               # terminal 2 — then exercise auth/profile/leaderboard/admin
```

`tests/validate.ts` covers: weapon stat sanity + RPM intervals, damage falloff,
rank thresholds, RR/MMR math **including parity with the API's JS port**, the X-Core
state machine (regulation win, round-6 side switch, 6–6 overtime entry, split-streak
reset, two-consecutive-wins finish), map bounds/spawn clearance/objective reachability,
waypoint-graph connectivity (doors open *and* closed), protocol validators
(overspeed axes, impossible pitch, teleport movement), and shared physics
(wall blocking, raycast hits, line-of-sight through gaps vs blocks).

`tests/online-smoke.ts` covers, against the live server: lobby join, 3v3 team
assignment, round activation after pre-round, server-integrated movement, server-side
fire-rate/ammo enforcement (600 RPM cap), chat broadcast, duplicate-sequence input
rejection, and rejection of a remote terminal toggle (distance validation).

## Manual playtest checklist (client)

- [ ] Menu: every nav screen opens; mode tiles deploy; PLAY X-CORE starts a round.
- [ ] Briefing → DEPLOY locks pointer; mouse look, Esc pause/resume, settings apply live.
- [ ] Movement: WASD directions correct vs facing; sprint only forward; crouch lowers
      eye + quieter steps; jump lands with sound; no wall clipping at sprint into corners.
- [ ] Weapons: each primary fires at its cadence; ADS zooms (SR-04 scope overlay);
      reload takes the stated time and animates; 1/2 swap cancels reload; shotgun pellets
      pattern; empty mag auto-reloads.
- [ ] Combat feedback: hitmarker on hit, orange on kill, damage direction arc, killfeed,
      headshot damage visibly higher; armour bar drains before HP.
- [ ] X-Core round: plant channel (hold E 4s), detonation countdown/beeps, defuse channel
      (5s), round-win banners, side switch after round 6, death → spectate teammates (T).
- [ ] Terrain warfare: terminals toggle doors/barriers/lights (sensors die with lights),
      Breacher Q breaches a panel/door with stun, Sentinel barrier blocks shots and can
      be destroyed, Scout puck pings movement, sensors ping areas on the minimap only.
- [ ] Bots: allies/enemies navigate lanes, take cover positions, plant/defuse, and the
      match ends with a correct victory/defeat screen + stats recorded.
- [ ] Practice/Training: dummies fall/respawn; training beacon sequence + clear time.
- [ ] Elimination: respawn after death; match ends at 20 team kills.
- [ ] Persistence: reload page — profile, settings, career, loadout, store ownership kept.
- [ ] Graphics: LOW/MEDIUM/HIGH switch in pause without restart; FPS remains smooth.

## Browser note

Pointer lock requires a normal top-level http(s) page (some embedded preview iframes
reject it). Use `npm run dev` (127.0.0.1:5173) or the production build served over http.

## Known limitations (tracked, not hidden)

- Browser online netplay rendering is the next milestone (server + protocol complete) —
  see `docs/MULTIPLAYER.md`.
- Mobile touch controls are not shipped in this build (desktop keyboard/mouse target);
  the layout degrades gracefully with a notice under 900px width.
