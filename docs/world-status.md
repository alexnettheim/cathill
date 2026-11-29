# CATHILL World — overnight work log and resume point

Any agent (or a fresh session) picking this up: read this file first, then `git log --oneline -15`.

## Goal (from the owner)
1. **Hardware functionality**: the KICKR Core, through Auuki (`vendor/auuki`), drives the 3D world.
   Auuki stays the source of truth (Bluetooth, ERG, workout clock, speed model, recording).
2. **The best graphics a standard MacBook (M1/M2 integrated GPU, Retina) can run at ~60 fps in Chrome.**
   BeamNG.Earth-style real buildings are wanted. CC0/permissive 3D assets from online sources are OK
   (record source and licence in `vendor/auuki/src/world/assets/LICENSES.md`).

Work window: until **2026-11-29 20:00 UTC (3 pm ET)**. After that, stop and leave a summary here.

## Architecture (done)
- `scripts/build-route.js` — route pack builder (OSRM route, Terrarium DEM corridor 8 m + backdrop
  50 m, landcover raster, buildings/roads/rivers from an Overpass-format JSON). `--osm-file=` loads
  features from disk; `--no-osm` uses procedural landcover. Output `vendor/auuki/src/world/routes/<id>.pack`.
- `vendor/auuki/src/world/route.js` — pack parsing + route maths (pure). `bridge.js` — Auuki ⇄ world
  (position from `db.distance`, grade → `ui:slope-target-set`, optional GPS `course:position`).
- `world.js` — Three.js renderer (lazy-loaded chunk). `index.js` — "3D world" toggle, settings in
  localStorage `cathill-world:v1`; flag class lives on `<html>` (Auuki rewrites `body.className`).
- `devsim.js` — `?world-sim` feeds fake `power`/`cadence`/`heartRate` events (same path as BLE).

## Verify before every commit
```
npm run build:ride          # Parcel build into dist/ride (commit dist/ride too, per AGENTS.md)
npm test                    # maintained tests incl. vendor/auuki/test/world
npm run test:world          # browser end-to-end data path (Playwright + software WebGL, ~75 s)
```
Screenshots: `node scripts/world-screenshot.js <out_dir> "<distance_m>:<camera 0-3>:<name>" ...` (UI=1 keeps the Ride page; BASE_URL for another port) (serve `dist` on :4173 first:
`python3 -m http.server 4173 --bind 127.0.0.1 --directory dist`). Software WebGL runs ~1 fps here, so
fps must be judged by budgets (draw calls < ~400, triangles < ~1.5 M visible, shadows near rider only).

## Network notes (this cloud environment)
- Works: npm/PyPI registries, `raw.githubusercontent.com`, `router.project-osrm.org`,
  `s3.amazonaws.com` (Terrarium tiles), `s3.us-west-2.amazonaws.com` (Overture Maps bucket,
  path-style: `https://s3.us-west-2.amazonaws.com/overturemaps-us-west-2/release/2026-11-18.0/...`).
- Blocked: overpass-api.de (allowed but never connects), jsdelivr/unpkg, polyhaven, ambientcg, OSM API.
- Node `fetch` needs `NODE_USE_ENV_PROXY=1`.
- git push works again (since ~04:30 UTC). Push after each verified commit.

## Backlog (update as you go)
- [x] Bridge + route maths + tests; e2e data-path test (10 checks pass)
- [x] Auuki weight→speed-model fix; Parcel core pin
- [x] Real features from Overture Maps → Overpass-format JSON → pack (buildings with height/floors/roof,
      land cover, water, roads incl. bridges)
- [x] CC0 assets (assets/LICENSES.md): PBR textures (grass, forest floor, rock, asphalt, snow), tree models/impostors, rider
- [x] Split `world.js` into modules (terrain, vegetation, buildings, road, rider, sky, hud)
- [x] BeamNG-style buildings: proper roofs (gabled/hipped from footprint), facade textures with
      windows, alpine chalet materials, LOD/merging per chunk
- [x] Terrain: textured splatting + triplanar rock, better far-field (z12 backdrop), atmosphere/haze
- [x] Trees avoid building footprints and side roads (vegetation.js)
- [x] Quality levels High/Medium/Low with auto downgrade + stats overlay (?world-stats); terrain/sky still to register ctx.onQuality
- [x] SIM road feel: HUD "Road feel" (free rides only) + difficulty 50/75/100 %; bridge unit-tested (needs KICKR check)
- [x] Real-hardware checklist: docs/world-hardware-test.md
- [ ] Real-hardware checklist for the owner (KICKR Core ERG workout, then SIM free ride)

## GPU cost per level (fragment shaders, estimated per covered pixel)
Fetches = texture lookups; ALU = rough arithmetic instruction count. Only ground and sky fill most of
the screen; the rest is partial. Quality switches recompile the affected programs once (defines),
never per frame. Hooks: terrain/road/overlays/sky register on `ctx.onQuality`; buildings swap to a
Lambert twin on Low through `buildings.setQuality`.

| Shader (coverage) | High | Medium | Low |
|---|---|---|---|
| Terrain (40–70 %) | 5 fetches typical (2 landcover, 1 noise, 1 near + 1 far albedo), +1 second layer at class borders, +1 normal ≤ 120 m; steep rock +2 (+2 normal); road walls +2 (+2 normal); water +2. ~200 ALU | same, normals ≤ 80 m | 5 fetches, one layer only, normals ≤ 50 m, rock 1 top-down, walls ≤ 15 m without normals, flat water (0 extra). ~150 ALU |
| Road + side roads (5–25 %) | 2 albedo + 2 normal (anti-repeat pair), derivative tangent frame, paint ~60 ALU | same | 1 albedo, no normal map |
| Sky + clouds (10–40 %) | scattering ~120 ALU + 4+2 noise octaves (≈ 25 hashes); only pixels not covered by geometry (drawn last at the far plane) | 3+1 octaves | 3+0 octaves |
| Fog / height haze (all) | ~25 ALU, no fetches | same | same |
| Horizon ring (0–15 %) | Lambert, vertex colours, 0 fetches | same | same |
| Water ribbons (< 2 %) | 2 noise fetches, Fresnel + glint | same | 0 fetches, Fresnel only |
| Buildings (0–50 % in towns) | Standard (GGX), 3 array fetches + derivative TBN, procedural windows ≤ 2500 m | windows ≤ 1000 m | Lambert twin, 2 fetches, no normal map, windows ≤ 450 m |
| Vegetation (not reviewed in detail, rider agent) | Lambert, 1–2 fetches, alpha-tested impostors (overdraw) | fewer trees / shorter ranges (quality.js) | fewest |

Savings made in this pass (2026-11-29): the sky dome now renders after all opaque geometry
(renderOrder 10, z = w), so the scattering + cloud noise no longer runs under terrain; cloud noise
from 5+5 to 4+2 octaves on High (visually identical), 3+1 / 3+0 below; terrain normal maps end at
120 m on High (was 160); Low drops the road's anti-repeat second sample and normal maps, river and
lake ripples, wall normals and walls beyond 15 m, and lights buildings with Lambert.
Watch: Ventoux summit on High measured 1.27–1.33 M triangles and 367–409 draw calls in this
environment (before and after this pass), above the shared 350-call / 1.2 M budget — mostly
vegetation and buildings; worth a look by their owners.

## Log
- 2026-11-29 03:20 UTC — world integrated, e2e passing, first commit (local only; push blocked).
- 04:40 UTC — Overture features (3.5k buildings), CC0 assets, module split, startup-state fix; pushed.
- 04:45 UTC — launched parallel graphics agents in worktrees: terrain/road, buildings, vegetation/rider.
- 05:22 UTC — usage limit paused all agents 04:55–05:20; resumed terrain/road, buildings and vegetation/rider agents in their worktrees.
- 05:58 UTC — merged BeamNG-style buildings (roof types, shader windows/balconies, 121k tris total); tracked vendor/auuki/package-lock.json (fresh-clone build fix).
- 06:11 UTC — merged trees (glb spruce/larch + 8-view impostors), verge plants, posed rider on drop-bar bike; e2e 10/10 (808k tris, 172 calls). Next: terrain/road/lighting merge (too dark now), trees off building footprints/side roads, rider arm shape.
- 06:17 UTC — merged terrain/road/sky (textured splat, per-vertex sky visibility + terrain shadow, asphalt + shader lines, height haze). e2e 10/10. Next: tonal balance (scene too dark from above), asphalt crack repetition, side-road look.
- 06:20 UTC — merged trees-off-buildings/roads, slimmer rider arms, grey bark, pointerup start in screenshot helper. e2e 10/10 (782k tris, 167 calls).
- 06:23 UTC — check-in: tone/road polish and quality-levels agents running. (Earlier log times corrected to commit times.)
- 06:35 UTC — merged quality levels + auto downgrade + stats overlay; 138 tests, e2e 10/10.
- 06:46 UTC — merged tone/asphalt/side-road polish; sun raised to 50°. Bright summer look. Notes: slate roofs read near-black; small sawtooth on road shoulder at a bend.
- 10:22 UTC — usage limit paused work ~07:00–10:20; resumed routes (Ventoux, Stelvio, picker) and terrain finishing (quality hooks, roof tone, shoulder notch) agents.
- 10:25 UTC — merged terrain quality levels, lighter slate/metal roofs, road fold fix at tight bends. TODO after routes merge: smooth route centreline in build-route.js (2 m samples have 30° kinks).
- 10:40 UTC — merged routes: Mont Ventoux (21.5 km, +1577 m), Stelvio (25.1 km, +1842 m, 49 hairpins), HUD route picker, destroy/remount, optional routeId in handoff, gzip+delta packs (v2). 149 tests, e2e 10/10.
- 10:53 UTC — merged terrain LOD-below-road, per-route palette (Ventoux limestone), snowline 3050 m, no duplicate OSM strip over the route.
- 11:03 UTC — merged centreline smoothing (round hairpins, min radius 4–8 m), steady Ventoux top, Stelvio hairpinMinKm, all packs v2 (Alpe 0.88 MB). Fixed terrain LOD placed at y=0 (camera altitude counted as distance → coarse terrain over the road at altitude).
- 11:19 UTC — hardware review fixes: world stays out of Auuki-owned SIM (workout end/slope steps), grade/GPS on a 4 Hz timer (not rAF), re-sync with db.slopeTarget + SIM re-send for dropped FTMS writes, trainer-only difficulty in Auuki, GPS cleared when off, no stale grade after route switch/mount failure, bridge disabled until active, yields during build. 156 tests, e2e 10/10 (position check made frame-rate independent).
- 11:32 UTC — merged horizon panorama ring (≈60k tris, 1 call; Ventoux summit view), retaining-wall material near road, water shading, sky-shader cumulus, urban lawn fix. 157 tests, e2e 10/10.
- 15:23 UTC — usage limit paused work ~11:40–15:20. Owner: wrap by 20:00 UTC, may run to 21:30 UTC for final functionality; add Central Park + Prospect Park loops and Palomar Mountain South Grade; more realistic rider.
- 15:48 UTC — merged GPU-cost pass (sky drawn last, fewer cloud octaves, shorter normal-map range, Low strips heavy features, Lambert buildings on Low; cost table in this file). High impostors tightened: Ventoux summit 1.3M/409 → 0.94M/206.
- 15:52 UTC — merged Central Park (9.8 km loop), Prospect Park (5.4 km loop), Palomar South Grade (18.4 km, +1249 m); loop support (wrap, laps, HUD), followRoads routing on Overture roads for car-free drives, building height cap 600 m. 165 tests, e2e 10/10. Next: per-route tree species (parks deciduous, Palomar oak/chaparral), flush road on flat urban drives.
- 16:02 UTC — merged realistic rider: MakeHuman athletic body (CC0 assets; npm package metadata says AGPL — compatible with the AGPL Auuki fork; see assets/LICENSES.md), shader kit, helmet/glasses/shoes, aero bike with clear coat and deep rims, ankling/hip rock/standing on steep high-power efforts; ~18.6k tris, 7 calls. 165 tests, e2e 10/10.
- 16:10 UTC — merged per-route tree biomes (NYC parks broadleaf, Palomar oak/chaparral + conifers above 1400 m) and flush urban roads for the NYC loops. 165 tests, e2e 10/10. Palomar: raised road embankment at ~9 km being fixed in the builder.

## Final summary (2026-11-29 20:25 UTC)
Branch `claude/gracious-hypatia-rm95qk`, all work pushed. Verification at the last merge: `npm test`
165 tests (163 pass, 2 skipped pre-existing), `npm run test:world` 10/10 browser end-to-end checks.

**Hardware path (Auuki stays the source of truth):** the rider's position is Auuki's distance; road grade
goes back as `slopeTarget` on a 4 Hz timer (ERG: speed model only; SIM via Road feel on free rides,
trainer-only difficulty); the world stays out of SIM Auuki chose itself; safe resets on world off /
route switch / build failure; optional GPS track in the FIT. Auuki fixes: rider weight now reaches the
speed model; Parcel build reproducible (lockfile tracked). Not yet verified on a real KICKR —
see docs/world-hardware-test.md.

**Routes (7):** Alpe d'Huez, Mont Ventoux (Bédoin), Stelvio (Prato), Palomar South Grade, Central Park
loop, Prospect Park loop — real elevation (AWS Terrarium), Overture/OSM buildings, land cover, roads and
water; smoothed centrelines; loops with lap counting; HUD route picker; optional routeId in the handoff.

**Graphics:** textured terrain with slope/altitude rules, sky visibility and ridge shadows, retaining
walls, water, height haze, cumulus, 120 km horizon panorama; BeamNG-style buildings (roof types,
shader windows/balconies); glb trees with impostors and per-route biomes; MakeHuman rider with shader
kit and power-driven motion on a detailed aero bike; quality levels with auto downgrade and a stats
overlay. Budgets met in software-rendered tests (≤ ~1.07 M tris, ≤ ~210 calls on High in checked views);
real MacBook fps unmeasured.

**Known issues / next:**
- Palomar: profile drift from the DEM reduced 6.4 m → 3.2 m (new opt-in `profileTolM`, set to 2 for
  Palomar; every build now logs the worst drift). A switchback leg seen from ~9 km still sits on a
  narrow ridge with wall faces: no bridge there — it is the stacked-hairpin carving (the cut that keeps
  terrain clear of the lower leg drops the slope steeply beside the upper leg, build-route.js step 5).
  Next: soften the cap between legs that are >~15 m apart horizontally, then rebuild packs.
- Palomar near summit on High ≈ 330 draw calls (close to the 350 budget).
- Calendar-side route picker deferred (Ride page Route ▾ and handoff routeId work).
- Thin dark line at the kerb edge on NYC flush roads; Central Park lawns sparse-tree rule is generic.
- Rider: no skin/fabric textures or face detail; MakeHuman npm package metadata says AGPL (assets CC0
  per MakeHuman; compatible with the AGPL Auuki fork either way).
- First real-hardware session: run docs/world-hardware-test.md and note Quality: Auto's chosen level.
